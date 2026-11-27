// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Base} from "./utils/Base.sol";
import {MockERC20, ITokenReceiver} from "./mocks/MockERC20.sol";
import {CdpEngine} from "../src/CdpEngine.sol";
import {PegStabilityModule} from "../src/PegStabilityModule.sol";
import {ICdpEngine} from "../src/interfaces/ICdpEngine.sol";
import {OUSD} from "../src/OUSD.sol";
import {OracleRouter} from "../src/oracles/OracleRouter.sol";
import {StableMath} from "../src/libraries/StableMath.sol";

/// @dev Receives tokens (hook) and tries to call back into the engine or the PSM.
contract ReentrantAttacker is ITokenReceiver {
    address public target;
    bytes[] public attempts;
    bool public armed;
    bool private _inHook;
    uint256 public attemptsMade;
    uint256 public attemptsSucceeded;

    function setTarget(address target_) external {
        target = target_;
    }

    function addAttempt(bytes calldata data) external {
        attempts.push(data);
    }

    function arm(bool on) external {
        armed = on;
    }

    function call_(address to, bytes calldata data) external {
        (bool ok, bytes memory ret) = to.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    function approveToken(address token, address spender) external {
        MockERC20(token).approve(spender, type(uint256).max);
    }

    function tokensReceived(address, uint256) external {
        if (!armed || _inHook) return;
        _inHook = true;
        for (uint256 i = 0; i < attempts.length; ++i) {
            ++attemptsMade;
            (bool ok,) = target.call(attempts[i]);
            if (ok) ++attemptsSucceeded;
        }
        _inHook = false;
    }
}

contract AttacksTest is Base {
    function _openAlice() internal {
        _open(alice, 10 * XMR, 700e18);
    }

    function _wealth(address who, uint256 priceE18) internal view returns (uint256) {
        (uint256 c, uint256 d) = engine.position(who);
        uint256 equity = (c + oxmr.balanceOf(who)) * priceE18 / 1e12 + ousd.balanceOf(who) + dai.balanceOf(who);
        return equity - d;
    }

    function _engineOn(address oracle_) internal returns (OUSD x, CdpEngine e) {
        uint64 n = vm.getNonce(address(this));
        address[] memory m = new address[](1);
        m[0] = vm.computeCreateAddress(address(this), n + 1);
        x = new OUSD(m);
        e = new CdpEngine(address(x), address(oxmr), address(pair), oracle_, owner, guardian, treasury, 500_000e18);
    }

    // ---------------------------------------------------------------- self-liquidation for profit

    /// @dev An owner who liquidates their own position receives collateral worth repay * 1.1 for repay OUSD of
    ///      their own debt, but that collateral was theirs already: equity (at a constant price) never rises.
    function testFuzz_attack_selfLiquidationForProfit(uint128 price, uint96 repay) public {
        _openAlice();
        // solvent range: with the collateral worth more than the debt a self-liquidation cannot gain; below it
        // the owner defaults on a loan that is worth more than the collateral (bad debt), see SECURITY.md
        price = uint128(bound(price, 70e18, 105e18));
        mockOracle.set(price, true);
        repay = uint96(bound(repay, 1e18, engine.maxRepay(alice)));
        uint256 before_ = _wealth(alice, price);
        vm.prank(alice);
        try engine.liquidate(alice, repay) {
            assertLe(_wealth(alice, price), before_);
        } catch {}
    }

    /// @dev Using a second address to liquidate yourself is the same thing: the pair of addresses cannot gain.
    function test_attack_selfLiquidationForProfit_viaSecondAddress() public {
        _openAlice();
        mockOracle.set(100e18, true);
        vm.prank(alice);
        ousd.transfer(bob, 300e18);
        uint256 total0 = _wealth(alice, 100e18) + _wealth(bob, 100e18);
        vm.prank(bob);
        engine.liquidate(alice, 300e18);
        uint256 total1 = _wealth(alice, 100e18) + _wealth(bob, 100e18);
        assertLe(total1, total0);
    }

    // ---------------------------------------------------------------- liquidation rounding dust

    function test_attack_liquidationRoundingDust_oneWeiReverts() public {
        _openAlice();
        mockOracle.set(100e18, true);
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.ZeroSeize.selector);
        engine.liquidate(alice, 1); // 1.1 wei of OUSD buys 0.011 piconero: nothing
    }

    /// @dev Many tiny liquidations: the sum of what is received never exceeds the sum paid times (1 + bonus),
    ///      and each call rounds in the protocol's favour.
    function testFuzz_attack_liquidationRoundingDust_noExtraction(uint128 price, uint32 chunk, uint8 rounds) public {
        _openAlice();
        price = uint128(bound(price, 60e18, 100e18));
        mockOracle.set(price, true);
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        // chunk big enough to seize at least one piconero, small enough to repeat
        uint256 minChunk = uint256(price) / 1e12 + 1;
        uint256 size = bound(chunk, minChunk, 1e17);
        rounds = uint8(bound(rounds, 1, 40));
        uint256 paid;
        uint256 got;
        for (uint256 i = 0; i < rounds; ++i) {
            uint256 b0 = oxmr.balanceOf(liquidator);
            uint256 x0 = ousd.balanceOf(liquidator);
            vm.prank(liquidator);
            try engine.liquidate(alice, size) {
                got += oxmr.balanceOf(liquidator) - b0;
                paid += x0 - ousd.balanceOf(liquidator);
            } catch {}
        }
        assertLe(got * price / 1e12 * 10_000, paid * 11_000);
        (uint256 c,) = engine.position(alice);
        assertEq(c + got, 10 * XMR);
    }

    // ---------------------------------------------------------------- ceiling edge

    function test_attack_ceilingEdge_hard() public {
        vm.prank(owner);
        engine.setDebtCeiling(1_005e18);
        vm.startPrank(alice);
        engine.deposit(100 * XMR);
        // 1005 hits the ceiling exactly
        engine.borrow(1_005e18);
        assertEq(engine.totalDebt(), 1_005e18);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(1);
        vm.stopPrank();
    }

    /// @dev Interest alone takes the debt over the ceiling: nothing is forced, but not one more wei is lent,
    ///      and repaying makes room again only below the ceiling.
    function test_attack_ceilingEdge_interestPushesDebtOverCeiling() public {
        vm.prank(owner);
        engine.setDebtCeiling(1_005e18);
        vm.startPrank(alice);
        engine.deposit(100 * XMR);
        engine.borrow(1_005e18);
        vm.warp(block.timestamp + 1);
        assertGt(engine.totalDebt(), 1_005e18);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(1);
        engine.repay(alice, 100e18);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(100e18);
        engine.borrow(99e18);
        vm.stopPrank();
    }

    function test_attack_ceilingEdge_oneWeiOver() public {
        vm.prank(owner);
        engine.setDebtCeiling(1_005e18);
        vm.startPrank(alice);
        engine.deposit(100 * XMR);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(1_005e18 + 1);
        vm.stopPrank();
    }

    function test_attack_ceilingEdge_dynamicShrinksAfterBorrow_noForcedRepay() public {
        vm.startPrank(alice);
        engine.deposit(50_000 * XMR);
        engine.borrow(100_000e18);
        vm.stopPrank();
        // the pool loses most of its DAI: the ceiling falls below the existing debt
        _swapExact(address(oxmr), 6_000e12);
        assertLt(engine.dynamicDebtCeiling(), engine.totalDebt());
        // nothing is forced; new borrowing is refused; repay and withdraw (within ratio) still work
        vm.startPrank(alice);
        vm.expectRevert(ICdpEngine.DynamicCeilingExceeded.selector);
        engine.borrow(100e18);
        engine.repay(alice, 50e18);
        vm.stopPrank();
    }

    /// @dev Donating DAI to the pair and syncing raises the dynamic ceiling; the hard ceiling still bounds it.
    function test_attack_ceilingEdge_donationToPairRaisesDynamicCeiling_hardCeilingHolds() public {
        vm.prank(owner);
        engine.setDebtCeiling(160_000e18);
        dai.mint(address(pair), 3_000_000e18);
        pair.sync();
        assertGt(engine.dynamicDebtCeiling(), 160_000e18);
        vm.startPrank(alice);
        engine.deposit(50_000 * XMR);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(200_000e18);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- oracle turns invalid mid-life

    function test_attack_oracleTurnsInvalidMidLife() public {
        _openAlice();
        _open(bob, 10 * XMR, 0);
        mockOracle.set(PRICE, false);

        // blocked
        vm.startPrank(alice);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.borrow(10e18);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.withdraw(1);
        vm.stopPrank();
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.liquidate(alice, 1e18);

        // always available
        vm.startPrank(alice);
        engine.deposit(XMR);
        engine.repay(alice, 100e18);
        vm.stopPrank();
        vm.prank(bob);
        engine.withdraw(10 * XMR); // no debt: free to leave

        // back to valid: everything works again
        mockOracle.set(PRICE, true);
        vm.prank(alice);
        engine.borrow(10e18);
    }

    function test_attack_oracleTurnsInvalidMidLife_twapGoesStale() public {
        (OUSD x, CdpEngine e) = _engineOnTrustedTwap();
        vm.startPrank(alice);
        oxmr.approve(address(e), type(uint256).max);
        e.deposit(10 * XMR);
        e.borrow(500e18);
        vm.stopPrank();
        vm.warp(block.timestamp + 3 hours + 1); // nobody calls update(): stale
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        e.borrow(10e18);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        e.withdraw(1);
        // update restores it after a normal window... first the window is a restart
        pair.sync();
        twap.update();
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        e.borrow(10e18);
        vm.warp(block.timestamp + 1 hours);
        pair.sync();
        twap.update();
        vm.prank(alice);
        e.borrow(10e18);
        assertGt(x.balanceOf(alice), 500e18);
    }

    function _engineOnTrustedTwap() internal returns (OUSD x, CdpEngine e) {
        vm.warp(block.timestamp + 1 hours);
        pair.sync();
        twap.update();
        vm.warp(block.timestamp + 1 hours);
        pair.sync();
        twap.update();
        (x, e) = _engineOn(address(twap));
    }

    // ---------------------------------------------------------------- TWAP manipulation against the engine

    /// @dev Pump the pool price in one block, then borrow against collateral at the pumped price. The engine
    ///      reads the TWAP, which does not move within the block.
    function test_attack_twapManipulation_oneBlock_borrowAtPumpedPrice() public {
        (OUSD x, CdpEngine e) = _engineOnTrustedTwap();
        vm.warp(block.timestamp + 2 hours);
        _swapExact(address(dai), 700_000e18); // spot price now about 2.1x
        twap.update();
        vm.startPrank(alice);
        oxmr.approve(address(e), type(uint256).max);
        e.deposit(1 * XMR);
        // at the pumped spot (~300 USD) 1 XMR would carry 150 OUSD; at the TWAP (150) only 75
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        e.borrow(120e18);
        e.borrow(74e18);
        vm.stopPrank();
        assertEq(x.balanceOf(alice), 74e18);
    }

    /// @dev The router rejects a fallback that disagrees with the primary after a pool move.
    function test_attack_twapManipulation_routerVetoesDisagreement() public {
        _trustTwapForRouter();
        OracleRouter router = new OracleRouter(address(mockOracle), address(twap), 500);
        (uint256 p, bool v) = router.price();
        assertTrue(v);
        assertEq(p, PRICE);
        // the pool is moved by 15% over a full period while the primary stays: disagreement -> invalid
        _swapExact(address(dai), 110_000e18);
        vm.warp(block.timestamp + 1 hours);
        pair.sync();
        twap.update();
        (p, v) = router.price();
        assertFalse(v);
        assertEq(p, 0);
    }

    function _trustTwapForRouter() internal {
        vm.warp(block.timestamp + 1 hours);
        pair.sync();
        twap.update();
        vm.warp(block.timestamp + 1 hours);
        pair.sync();
        twap.update();
    }

    // ---------------------------------------------------------------- direct donations

    function test_attack_directDonation_collateralToEngine() public {
        _openAlice();
        vm.prank(bob);
        oxmr.transfer(address(engine), 5 * XMR); // donation
        assertEq(engine.totalCollateral(), 10 * XMR);
        assertEq(oxmr.balanceOf(address(engine)), 15 * XMR);
        // nobody can withdraw it: bob has no recorded collateral
        vm.prank(bob);
        vm.expectRevert(ICdpEngine.InsufficientCollateral.selector);
        engine.withdraw(1);
        // and alice's position math is unaffected: 7e11 is still too much to withdraw
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.withdraw(7e11);
    }

    function test_attack_directDonation_ousdToEngine_and_dust() public {
        _openAlice();
        vm.prank(alice);
        ousd.transfer(address(engine), 10e18);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 700e18);
        assertEq(engine.totalDebt(), 700e18);
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt());
        // the donated OUSD is not interest: nothing can be collected and no accounting moved
        assertEq(engine.pendingInterest(), 0);
        assertEq(engine.collectInterest(), 0);
        assertEq(ousd.balanceOf(address(engine)), 10e18);
    }

    function test_attack_directDonation_daiToPsm_isSurplusOnly() public {
        vm.prank(alice);
        psm.swapDaiForOusd(1_000e18, alice);
        dai.mint(address(psm), 500e18);
        assertEq(psm.ousdOutstanding(), 999e18);
        assertEq(psm.surplusDai(), 501e18);
        // the donation cannot be minted against
        vm.prank(alice);
        psm.swapOusdForDai(999e18, alice);
        assertGe(dai.balanceOf(address(psm)) * 1, psm.ousdOutstanding());
        assertEq(ousd.totalSupply(), 0);
    }

    function test_attack_directDonation_ousdToPsm_doesNotChangeOutstanding() public {
        vm.prank(alice);
        psm.swapDaiForOusd(1_000e18, alice);
        vm.prank(alice);
        ousd.transfer(address(psm), 100e18);
        assertEq(psm.ousdOutstanding(), 999e18);
        assertEq(ousd.totalSupply(), 999e18);
    }

    // ---------------------------------------------------------------- hook-token reentrancy

    function _reentrantCalls(address victim) internal pure returns (bytes[] memory calls) {
        calls = new bytes[](8);
        calls[0] = abi.encodeCall(CdpEngine.withdraw, (1));
        calls[1] = abi.encodeCall(CdpEngine.borrow, (100e18));
        calls[2] = abi.encodeCall(CdpEngine.liquidate, (victim, 1e18));
        calls[3] = abi.encodeCall(CdpEngine.deposit, (1));
        calls[4] = abi.encodeCall(CdpEngine.repay, (victim, 1));
        calls[5] = abi.encodeCall(CdpEngine.coverBadDebt, (1));
        calls[6] = abi.encodeCall(CdpEngine.accrue, ());
        calls[7] = abi.encodeCall(CdpEngine.collectInterest, ());
    }

    function test_attack_hookTokenReentrancy_onWithdraw() public {
        oxmr.setHooks(true);
        ReentrantAttacker atk = new ReentrantAttacker();
        oxmr.mint(address(atk), 20 * XMR);
        atk.approveToken(address(oxmr), address(engine));
        atk.setTarget(address(engine));
        bytes[] memory calls = _reentrantCalls(address(atk));
        for (uint256 i = 0; i < calls.length; ++i) {
            atk.addAttempt(calls[i]);
        }
        atk.call_(address(engine), abi.encodeCall(CdpEngine.deposit, (20 * XMR)));
        atk.call_(address(engine), abi.encodeCall(CdpEngine.borrow, (500e18)));
        atk.arm(true);
        atk.call_(address(engine), abi.encodeCall(CdpEngine.withdraw, (5 * XMR)));
        assertEq(atk.attemptsMade(), 8);
        assertEq(atk.attemptsSucceeded(), 0);
        (uint256 c,) = engine.position(address(atk));
        assertEq(c, 15 * XMR);
        assertEq(engine.totalCollateral(), oxmr.balanceOf(address(engine)));
    }

    function test_attack_hookTokenReentrancy_onLiquidation() public {
        _openAlice();
        _open(bob, 10 * XMR, 700e18);
        mockOracle.set(100e18, true);
        oxmr.setHooks(true);
        ReentrantAttacker atk = new ReentrantAttacker();
        vm.prank(alice);
        ousd.transfer(address(atk), 600e18);
        atk.approveToken(address(ousd), address(engine));
        atk.setTarget(address(engine));
        // while receiving the seized collateral from alice's position it tries to liquidate bob too
        atk.addAttempt(abi.encodeCall(CdpEngine.liquidate, (bob, 100e18)));
        atk.addAttempt(abi.encodeCall(CdpEngine.liquidate, (alice, 100e18)));
        atk.addAttempt(abi.encodeCall(CdpEngine.collectInterest, ()));
        atk.arm(true);
        atk.call_(address(engine), abi.encodeCall(CdpEngine.liquidate, (alice, 100e18)));
        assertEq(atk.attemptsMade(), 3);
        assertEq(atk.attemptsSucceeded(), 0);
        (, uint256 dBob) = engine.position(bob);
        assertEq(dBob, 700e18);
    }

    function test_attack_hookTokenReentrancy_onPsm() public {
        dai.setHooks(true);
        ReentrantAttacker atk = new ReentrantAttacker();
        dai.mint(address(atk), 1_000e18);
        atk.approveToken(address(dai), address(psm));
        atk.approveToken(address(ousd), address(psm));
        atk.setTarget(address(psm));
        atk.addAttempt(abi.encodeCall(PegStabilityModule.swapOusdForDai, (1e18, address(atk))));
        atk.addAttempt(abi.encodeCall(PegStabilityModule.swapDaiForOusd, (1e18, address(atk))));
        atk.addAttempt(abi.encodeCall(PegStabilityModule.collectFees, ()));
        atk.call_(address(psm), abi.encodeCall(PegStabilityModule.swapDaiForOusd, (1_000e18, address(atk))));
        atk.arm(true);
        atk.call_(address(psm), abi.encodeCall(PegStabilityModule.swapOusdForDai, (500e18, address(atk))));
        assertEq(atk.attemptsMade(), 3);
        assertEq(atk.attemptsSucceeded(), 0);
        assertGe(dai.balanceOf(address(psm)), psm.ousdOutstanding());
    }

    // ---------------------------------------------------------------- first borrower / last repayer

    function test_attack_firstBorrowerLastRepayer_systemReturnsToZero() public {
        // empty system: views do not divide by zero
        assertEq(engine.totalDebt(), 0);
        assertEq(engine.maxRepay(alice), 0);
        assertFalse(engine.isLiquidatable(alice));

        _openAlice();
        // a year later alice owes 721 and holds 700: she buys the interest from the PSM
        vm.warp(block.timestamp + 365 days);
        vm.startPrank(alice);
        psm.swapDaiForOusd(30e18, alice);
        engine.repay(alice, type(uint256).max);
        engine.withdraw(10 * XMR);
        vm.stopPrank();
        assertEq(engine.totalDebt(), 0);
        assertEq(engine.totalNormalisedDebt(), 0);
        assertEq(engine.totalCollateral(), 0);
        assertEq(oxmr.balanceOf(address(engine)), 0);
        assertEq(engine.badDebt(), 0);
        // the interest she paid was burned and is still owed to the treasury: collecting mints it
        assertEq(ousd.balanceOf(treasury), 0);
        assertEq(engine.pendingInterest(), 20_999999999999999964);
        assertEq(ousd.totalSupply() + engine.pendingInterest(), psm.ousdOutstanding());
        engine.collectInterest();
        assertEq(engine.pendingInterest(), 0);
        // supply left: the treasury's interest + the PSM OUSD alice still holds
        assertEq(ousd.balanceOf(treasury), 20_999999999999999964);
        assertEq(ousd.totalSupply(), ousd.balanceOf(treasury) + ousd.balanceOf(alice) + 0);
        assertEq(ousd.totalSupply(), psm.ousdOutstanding() + engine.totalDebt() + engine.badDebt());
    }

    /// @dev The first borrower cannot push interest or rounding onto a later one: after any sequence of
    ///      borrow, time and repay by one account, the next account's debt starts at what it borrowed.
    function test_attack_firstBorrower_cannotInflateIndexForOthers() public {
        _openAlice();
        vm.warp(block.timestamp + 365 days);
        // tiny repayments and re-borrows around an index above one
        vm.startPrank(alice);
        for (uint256 i = 0; i < 20; ++i) {
            engine.repay(alice, 1e18 + i);
            engine.borrow(1e18 - i);
        }
        vm.stopPrank();
        uint256 indexBefore = engine.borrowIndex();
        _open(bob, 10 * XMR, 500e18);
        assertEq(engine.borrowIndex(), indexBefore);
        (, uint256 dBob) = engine.position(bob);
        assertGe(dBob, 500e18);
        assertLe(dBob, 500e18 + 2);
        // every rounding went to the protocol: alice repaid 380 base units more than she re-borrowed, and owes no less than that implies
        (, uint256 dAlice) = engine.position(alice);
        assertGe(dAlice, 720_999999999999999964 - 380);
        assertGe(engine.pendingInterest(), 20_999999999999999964);
    }

    function test_attack_lastRepayer_cannotLeaveDustForOthers() public {
        _openAlice();
        // a third party repays most of alice's debt, leaving dust below minDebt: refused
        vm.prank(alice);
        ousd.transfer(bob, 700e18);
        vm.prank(bob);
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.repay(alice, 651e18); // remaining 49
        // leaving exactly minDebt is fine
        vm.prank(bob);
        engine.repay(alice, 650e18);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 50e18);
    }

    function test_attack_firstBorrower_cannotBorrowDustPositions() public {
        vm.startPrank(alice);
        engine.deposit(10 * XMR);
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.borrow(1);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- decimals canary

    /// @dev Fails if 12 and 18 decimals are swapped anywhere in the value chain.
    function test_attack_decimalsSwapped_canary() public {
        // collateral value: 1 XMR = 1e12 units at 150 USD
        assertEq(StableMath.collateralValue(1e12, 150e18), 150e18);
        assertEq(oxmr.decimals(), 12);
        assertEq(dai.decimals(), 18);
        assertEq(ousd.decimals(), 18);

        // engine: 1 XMR carries at most 75 OUSD of debt at 200%
        vm.startPrank(alice);
        engine.deposit(1 * XMR);
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.borrow(75e18 + 1); // more than half of 150 USD
        engine.borrow(74e18);
        vm.stopPrank();

        // liquidation: 110 OUSD repaid at 100 USD with 10% bonus is 1.21 XMR = 1.21e12 units
        _open(bob, 10 * XMR, 700e18);
        mockOracle.set(60e18, true);
        vm.prank(bob);
        ousd.transfer(liquidator, 100e18);
        // alice (1 XMR, debt 74) is liquidatable at 60: 60 < 1.5 * 74
        vm.prank(alice);
        ousd.transfer(liquidator, 10e18);
        vm.prank(owner);
        engine.setMinDebt(10e18); // so that a 30 OUSD repayment leaves more than the minimum
        uint256 before_ = oxmr.balanceOf(liquidator);
        vm.prank(liquidator);
        engine.liquidate(alice, 30e18);
        assertEq(oxmr.balanceOf(liquidator) - before_, 0.55e12); // 30 * 1.1 / 60 XMR

        // PSM: 1 DAI = 1e18 units gives 0.999 OUSD = 0.999e18 units
        vm.prank(alice);
        assertEq(psm.swapDaiForOusd(1e18, alice), 0.999e18);

        // dynamic ceiling: 10% of 1.5M DAI
        assertEq(engine.dynamicDebtCeiling(), 150_000e18);
        // TWAP: scale 1e12
        assertEq(twap.priceScale(), 1e12);
    }
}
