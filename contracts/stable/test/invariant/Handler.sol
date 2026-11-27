// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockOracle} from "../mocks/MockOracle.sol";
import {OUSD} from "../../src/OUSD.sol";
import {CdpEngine} from "../../src/CdpEngine.sol";
import {PegStabilityModule} from "../../src/PegStabilityModule.sol";
import {StableMath} from "../../src/libraries/StableMath.sol";

/// @notice Drives the engine and the PSM with random but bounded calls while the oracle price moves, and
///         records ghost data that the invariants compare with the contracts' own state.
contract Handler is Test {
    MockERC20 public oxmr;
    MockERC20 public dai;
    MockOracle public oracle;
    OUSD public ousd;
    CdpEngine public engine;
    PegStabilityModule public psm;

    address[] public actors;

    // Ghost accounting of every OUSD mint and burn, by source.
    uint256 public engineMinted;
    uint256 public engineBurned;
    uint256 public psmMinted;
    uint256 public psmBurned;

    // Ghost bad debt: added only by liquidations that emptied a position, removed only by coverBadDebt.
    uint256 public ghostBadDebtAdded;
    uint256 public ghostBadDebtCovered;

    // Ghost interest: OUSD minted to the treasury by collectInterest (part of engineMinted).
    uint256 public ghostInterestCollected;

    // Interest index seen at the end of the previous handler call.
    uint256 public lastIndex = 1e27;

    // Violation flags (an invariant asserts they stay false).
    bool public belowBorrowRatioAfterOwnOp;
    bool public liquidatorProfitAboveBonus;
    bool public liquidatedMoreThanHeld;
    bool public badDebtWithoutEmptying;
    bool public debtBelowMinAfterOp;
    bool public indexDecreased;
    bool public debtDecreasedWithoutRepayment;
    bool public debtRoseLessThanBorrowed;
    bool public repaymentCreditedMoreThanPaid;
    bool public interestCollectionMismatch;

    // Actors whose debt may go down in the current call (the debtor of a repay, the victim of a liquidation).
    mapping(address => bool) internal _mayDecrease;

    // Call counters for the interest paths.
    uint256 public okRateChanges;
    uint256 public okCollections;

    // Call counters (to see that the run did something).
    uint256 public okBorrows;
    uint256 public okLiquidations;
    uint256 public okBadDebtLiquidations;
    uint256 public okPsm;

    constructor(
        MockERC20 oxmr_,
        MockERC20 dai_,
        MockOracle oracle_,
        OUSD ousd_,
        CdpEngine engine_,
        PegStabilityModule psm_
    ) {
        oxmr = oxmr_;
        dai = dai_;
        oracle = oracle_;
        ousd = ousd_;
        engine = engine_;
        psm = psm_;
        for (uint256 i = 0; i < 4; ++i) {
            address a = makeAddr(string.concat("actor", vm.toString(i)));
            actors.push(a);
            oxmr.mint(a, 10_000e12);
            dai.mint(a, 10_000_000e18);
            vm.startPrank(a);
            oxmr.approve(address(engine), type(uint256).max);
            ousd.approve(address(engine), type(uint256).max);
            ousd.approve(address(psm), type(uint256).max);
            dai.approve(address(psm), type(uint256).max);
            vm.stopPrank();
        }
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    /// @dev Wraps every handler call: the index never goes down, and no debt goes down unless the call
    ///      repaid or liquidated that position. Time passing inside the call (passTime) is covered too.
    modifier watched() {
        uint256 n = actors.length;
        uint256[] memory debts = new uint256[](n);
        for (uint256 i = 0; i < n; ++i) {
            (, debts[i]) = engine.position(actors[i]);
        }
        uint256 indexBefore = engine.borrowIndex();
        if (indexBefore < lastIndex) indexDecreased = true;
        _;
        uint256 indexAfter = engine.borrowIndex();
        if (indexAfter < indexBefore) indexDecreased = true;
        lastIndex = indexAfter;
        for (uint256 i = 0; i < n; ++i) {
            (, uint256 d) = engine.position(actors[i]);
            if (d < debts[i] && !_mayDecrease[actors[i]]) debtDecreasedWithoutRepayment = true;
            _mayDecrease[actors[i]] = false;
        }
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _checkMin(address who) internal {
        (, uint256 d) = engine.position(who);
        if (d != 0 && d < engine.minDebt()) debtBelowMinAfterOp = true;
    }

    function _checkRatio(address who) internal {
        (uint256 c, uint256 d) = engine.position(who);
        (uint256 p, bool ok) = oracle.price();
        if (d != 0 && ok && !StableMath.isCollateralised(c, d, p, engine.borrowRatioBps())) {
            belowBorrowRatioAfterOwnOp = true;
        }
    }

    // ---------------------------------------------------------------- price

    function movePrice(uint256 seed) external watched {
        uint256 p = bound(seed, 20e18, 400e18);
        oracle.set(p, true);
    }

    function crashPrice(uint256 seed) external watched {
        (uint256 cur,) = oracle.price();
        uint256 factor = bound(seed, 40, 99); // percent of the current price
        uint256 p = cur * factor / 100;
        oracle.set(p < 5e18 ? 5e18 : p, true);
    }

    function setValid(bool valid) external watched {
        (uint256 cur,) = oracle.price();
        oracle.set(cur, valid);
    }

    // ---------------------------------------------------------------- engine

    function deposit(uint256 seed, uint256 amount) external watched {
        address a = _actor(seed);
        amount = bound(amount, 1e12, 300e12);
        vm.prank(a);
        engine.deposit(amount);
    }

    /// @dev Deposit and borrow close to the limit in one step, so that positions exist for the liquidations.
    function openPosition(uint256 seed, uint256 collateral, uint256 aggressiveness) external watched {
        address a = _actor(seed);
        collateral = bound(collateral, 5e12, 200e12);
        vm.prank(a);
        engine.deposit(collateral);
        (uint256 c, uint256 d) = engine.position(a);
        (uint256 p, bool ok) = oracle.price();
        if (!ok) return;
        uint256 capacity = StableMath.collateralValue(c, p) * StableMath.BPS / engine.borrowRatioBps();
        if (capacity <= d + 60e18) return;
        uint256 amount = (capacity - d) * bound(aggressiveness, 50, 99) / 100;
        if (amount < 60e18) amount = 60e18;
        _borrow(a, amount);
    }

    /// @dev One borrow with its checks: the debt rises by at least what was paid out.
    function _borrow(address a, uint256 amount) internal {
        (, uint256 before_) = engine.position(a);
        vm.prank(a);
        try engine.borrow(amount) {
            engineMinted += amount;
            ++okBorrows;
            (, uint256 after_) = engine.position(a);
            if (after_ < before_ + amount) debtRoseLessThanBorrowed = true;
            _checkRatio(a);
            _checkMin(a);
        } catch {}
    }

    function withdraw(uint256 seed, uint256 amount) external watched {
        address a = _actor(seed);
        (uint256 c,) = engine.position(a);
        if (c == 0) return;
        amount = bound(amount, 1, c);
        vm.prank(a);
        try engine.withdraw(amount) {
            _checkRatio(a);
            _checkMin(a);
        } catch {}
    }

    function borrow(uint256 seed, uint256 amount) external watched {
        address a = _actor(seed);
        (uint256 c, uint256 d) = engine.position(a);
        (uint256 p,) = oracle.price();
        uint256 capacity = StableMath.collateralValue(c, p) * StableMath.BPS / engine.borrowRatioBps();
        if (capacity <= d + 60e18) return;
        // 60 OUSD or more, mostly inside the capacity, sometimes a little above it
        amount = bound(amount, 60e18, (capacity - d) * 105 / 100);
        _borrow(a, amount);
    }

    function repay(uint256 seed, uint256 ownerSeed, uint256 amount) external watched {
        address payer = _actor(seed);
        address debtor = _actor(ownerSeed);
        (, uint256 d) = engine.position(debtor);
        if (d == 0) return;
        uint256 bal = ousd.balanceOf(payer);
        if (bal == 0) return;
        amount = bound(amount, 1, d);
        if (amount > bal) amount = bal;
        _mayDecrease[debtor] = true;
        vm.prank(payer);
        try engine.repay(debtor, amount) {
            uint256 burned = bal - ousd.balanceOf(payer);
            engineBurned += burned;
            // the debt falls by no more than was paid (the credit is rounded down)
            (, uint256 left) = engine.position(debtor);
            if (left + burned < d) repaymentCreditedMoreThanPaid = true;
            _checkMin(debtor);
        } catch {}
    }

    function liquidate(uint256 seed, uint256 victimSeed, uint256 amount) external watched {
        _liquidate(seed, victimSeed, amount);
    }

    /// @dev The price falls to `percent` of its current value and every position is then offered to liquidators.
    function crashAndLiquidate(uint256 percent, uint256 seed, uint256 amount) external watched {
        (uint256 cur,) = oracle.price();
        uint256 p = cur * bound(percent, 25, 90) / 100;
        oracle.set(p < 5e18 ? 5e18 : p, true);
        for (uint256 i = 0; i < actors.length; ++i) {
            _liquidate(seed + 1, i, amount);
        }
    }

    function _liquidate(uint256 seed, uint256 victimSeed, uint256 amount) internal {
        address liq = _actor(seed);
        // pick the first actor (from a random start) whose position is liquidatable, else a random one
        address victim = _actor(victimSeed);
        for (uint256 i = 0; i < actors.length; ++i) {
            address cand = _actor(victimSeed + i);
            if (engine.isLiquidatable(cand)) {
                victim = cand;
                break;
            }
        }
        (uint256 c0, uint256 d0) = engine.position(victim);
        if (d0 == 0) return;
        uint256 limit = engine.maxRepay(victim);
        amount = bound(amount, 1, limit);
        // top the liquidator up through the PSM when it holds too little OUSD
        if (ousd.balanceOf(liq) < amount && psm.ousdOutstanding() + amount * 2 < psm.daiCap()) {
            vm.prank(liq);
            try psm.swapDaiForOusd(amount * 2, liq) returns (uint256 out) {
                psmMinted += out;
            } catch {}
        }
        uint256 bal = ousd.balanceOf(liq);
        if (bal == 0) return;
        if (amount > bal) amount = bal;
        uint256 badBefore = engine.badDebt();
        uint256 xBefore = ousd.balanceOf(liq);
        uint256 wBefore = oxmr.balanceOf(liq);
        (uint256 p,) = oracle.price();
        _mayDecrease[victim] = true;
        vm.prank(liq);
        try engine.liquidate(victim, amount) {
            uint256 repaid = xBefore - ousd.balanceOf(liq);
            uint256 got = oxmr.balanceOf(liq) - wBefore;
            engineBurned += repaid;
            ++okLiquidations;
            if (got > c0) liquidatedMoreThanHeld = true;
            // value of the seized collateral (rounded down) is at most repaid * (1 + bonus)
            if (
                StableMath.collateralValue(got, p) * StableMath.BPS
                    > repaid * (StableMath.BPS + engine.liquidationBonusBps())
            ) {
                liquidatorProfitAboveBonus = true;
            }
            uint256 badAfter = engine.badDebt();
            if (badAfter > badBefore) {
                ghostBadDebtAdded += badAfter - badBefore;
                ++okBadDebtLiquidations;
                (uint256 c1, uint256 d1) = engine.position(victim);
                if (c1 != 0 || d1 != 0) badDebtWithoutEmptying = true;
            }
            _checkMin(victim);
        } catch {}
    }

    function coverBadDebt(uint256 seed, uint256 amount) external watched {
        address a = _actor(seed);
        uint256 bad = engine.badDebt();
        uint256 bal = ousd.balanceOf(a);
        if (bad == 0 || bal == 0) return;
        amount = bound(amount, 1, bad);
        if (amount > bal) amount = bal;
        vm.prank(a);
        engine.coverBadDebt(amount);
        engineBurned += amount;
        ghostBadDebtCovered += amount;
    }

    // ---------------------------------------------------------------- PSM

    function psmMint(uint256 seed, uint256 amount) external watched {
        address a = _actor(seed);
        amount = bound(amount, 1e6, 200_000e18);
        vm.prank(a);
        try psm.swapDaiForOusd(amount, a) returns (uint256 out) {
            psmMinted += out;
            ++okPsm;
        } catch {}
    }

    function psmRedeem(uint256 seed, uint256 amount) external watched {
        address a = _actor(seed);
        uint256 bal = ousd.balanceOf(a);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(a);
        try psm.swapOusdForDai(amount, a) {
            psmBurned += amount;
            ++okPsm;
        } catch {}
    }

    function psmCollect() external watched {
        psm.collectFees();
    }

    // ---------------------------------------------------------------- time and interest

    function passTime(uint256 dt) external watched {
        vm.warp(block.timestamp + bound(dt, 1, 1 days));
    }

    /// @dev Months to more than a year at once, so that interest matters.
    function passLongTime(uint256 dt) external watched {
        vm.warp(block.timestamp + bound(dt, 1 days, 400 days));
    }

    function accrue() external watched {
        engine.accrue();
    }

    /// @dev The owner moves the rate anywhere inside its range (0% to 20% a year).
    function setRate(uint256 seed) external watched {
        uint256 rate = bound(seed, engine.MIN_BORROW_RATE_PER_SECOND(), engine.MAX_BORROW_RATE_PER_SECOND());
        vm.prank(engine.owner());
        engine.setBorrowRatePerSecond(rate);
        ++okRateChanges;
    }

    function collectInterest() external watched {
        uint256 expected = engine.pendingInterest();
        uint256 before_ = ousd.balanceOf(engine.treasury());
        uint256 amount = engine.collectInterest();
        if (amount != expected || ousd.balanceOf(engine.treasury()) - before_ != amount) {
            interestCollectionMismatch = true;
        }
        engineMinted += amount;
        ghostInterestCollected += amount;
        if (amount != 0) ++okCollections;
    }
}
