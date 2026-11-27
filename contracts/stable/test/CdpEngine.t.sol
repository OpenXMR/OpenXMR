// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Base} from "./utils/Base.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockOracle} from "./mocks/MockOracle.sol";
import {CdpEngine} from "../src/CdpEngine.sol";
import {ICdpEngine} from "../src/interfaces/ICdpEngine.sol";
import {OUSD} from "../src/OUSD.sol";
import {InterestMath} from "../src/libraries/InterestMath.sol";

contract CdpEngineTest is Base {
    uint256 internal constant RAY = 1e27;
    uint256 internal constant YEAR = 365 days;
    /// Index after one year at the default rate (3%): `rpow(DEFAULT_BORROW_RATE_PER_SECOND, 365 days)`.
    uint256 internal constant INDEX_1Y = 1029999999999999999948254152;

    // alice: 10 XMR at 150 USD, borrows 700 OUSD: debt 700, loan to value 46.7%
    function _openAlice() internal {
        _open(alice, 10 * XMR, 700e18);
    }

    function _unauth(address who) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, who);
    }

    // ---------------------------------------------------------------- constructor and views

    function test_constructor_state() public view {
        assertEq(address(engine.ousd()), address(ousd));
        assertEq(address(engine.collateralToken()), address(oxmr));
        assertEq(address(engine.pair()), address(pair));
        assertEq(engine.treasury(), treasury);
        assertEq(engine.owner(), owner);
        assertEq(engine.guardian(), guardian);
        assertEq(engine.borrowRatioBps(), 20_000);
        assertEq(engine.liquidationRatioBps(), 15_000);
        assertEq(engine.liquidationBonusBps(), 1_000);
        assertEq(engine.closeFactorBps(), 5_000);
        assertEq(engine.borrowRatePerSecond(), 1000000000937303470807876289);
        assertEq(engine.borrowRatePerSecond(), engine.DEFAULT_BORROW_RATE_PER_SECOND());
        assertEq(engine.borrowRatePerYear(), 0.03e18);
        assertEq(engine.MIN_BORROW_RATE_PER_SECOND(), RAY);
        assertEq(engine.MAX_BORROW_RATE_PER_SECOND(), 1000000005781378656804591712);
        assertEq(engine.borrowIndex(), RAY);
        assertEq(engine.lastAccrual(), START);
        assertEq(engine.maxLtvBps(), 5_000);
        assertEq(engine.liquidationThresholdBps(), 6_667);
        assertEq(engine.totalDebt(), 0);
        assertEq(engine.totalNormalisedDebt(), 0);
        assertEq(engine.pendingInterest(), 0);
        assertEq(engine.totalMinted(), 0);
        assertEq(engine.totalBurned(), 0);
        assertEq(engine.minDebt(), 50e18);
        assertEq(engine.ceilingBps(), 1_000);
        assertEq(engine.hardDebtCeiling(), 500_000e18);
        assertEq(engine.dynamicDebtCeiling(), 150_000e18);
        assertFalse(engine.borrowingPaused());
        assertEq(address(engine.oracle()), address(mockOracle));
        (address pend, uint256 eta) = engine.pendingOracle();
        assertEq(pend, address(0));
        assertEq(eta, 0);
    }

    function test_constructor_reverts() public {
        address x = address(ousd);
        address w = address(oxmr);
        address pr = address(pair);
        address o = address(mockOracle);
        uint64 n = vm.getNonce(address(this));

        // treasury zero / itself
        vm.expectRevert(ICdpEngine.InvalidConfig.selector);
        new CdpEngine(x, w, pr, o, owner, guardian, address(0), 1);

        // not a minter of this OUSD (the engine address is new)
        vm.expectRevert(ICdpEngine.InvalidConfig.selector);
        new CdpEngine(x, w, pr, o, owner, guardian, treasury, 1);

        // hard ceiling above the absolute maximum: deploy a fresh OUSD that lists the next engine
        // (each reverted deployment above still consumed a nonce)
        n = vm.getNonce(address(this));
        address[] memory minters = new address[](1);
        minters[0] = vm.computeCreateAddress(address(this), n + 1);
        OUSD x2 = new OUSD(minters);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("debtCeiling")));
        new CdpEngine(address(x2), w, pr, o, owner, guardian, treasury, 1_000_000e18 + 1);
    }

    function test_constructor_wrongDecimals_reverts() public {
        // 12 and 18 swapped: a collateral with 18 decimals is rejected
        MockERC20 bad = new MockERC20("bad", "bad", 18);
        address p = _createPair(address(bad), address(dai));
        uint64 n = vm.getNonce(address(this));
        address[] memory minters = new address[](1);
        minters[0] = vm.computeCreateAddress(address(this), n + 1);
        OUSD x2 = new OUSD(minters);
        vm.expectRevert(ICdpEngine.InvalidConfig.selector);
        new CdpEngine(address(x2), address(bad), p, address(mockOracle), owner, guardian, treasury, 1);
    }

    function test_constructor_pairMismatch_oracleInvalid_reverts() public {
        MockERC20 other = new MockERC20("o", "o", 12);
        address p = _createPair(address(other), address(dai));
        uint64 n = vm.getNonce(address(this));
        address[] memory minters = new address[](1);
        minters[0] = vm.computeCreateAddress(address(this), n + 1);
        OUSD x2 = new OUSD(minters);
        // the pair does not contain the collateral
        vm.expectRevert(ICdpEngine.InvalidConfig.selector);
        new CdpEngine(address(x2), address(oxmr), p, address(mockOracle), owner, guardian, treasury, 1);

        n = vm.getNonce(address(this));
        minters[0] = vm.computeCreateAddress(address(this), n + 1);
        OUSD x3 = new OUSD(minters);
        mockOracle.set(PRICE, false);
        vm.expectRevert(ICdpEngine.InvalidConfig.selector);
        new CdpEngine(address(x3), address(oxmr), address(pair), address(mockOracle), owner, guardian, treasury, 1);
    }

    function test_constructor_daiWithMoreThan18Decimals_reverts() public {
        MockERC20 weird = new MockERC20("w", "w", 24);
        address p = _createPair(address(oxmr), address(weird));
        uint64 n = vm.getNonce(address(this));
        address[] memory minters = new address[](1);
        minters[0] = vm.computeCreateAddress(address(this), n + 1);
        OUSD x2 = new OUSD(minters);
        vm.expectRevert(ICdpEngine.InvalidConfig.selector);
        new CdpEngine(address(x2), address(oxmr), p, address(mockOracle), owner, guardian, treasury, 1);
    }

    // ---------------------------------------------------------------- deposit / withdraw

    function test_deposit() public {
        vm.expectEmit(true, false, false, true);
        emit ICdpEngine.Deposited(alice, 5 * XMR);
        vm.prank(alice);
        engine.deposit(5 * XMR);
        (uint256 c, uint256 d) = engine.position(alice);
        assertEq(c, 5 * XMR);
        assertEq(d, 0);
        assertEq(engine.totalCollateral(), 5 * XMR);
        assertEq(oxmr.balanceOf(address(engine)), 5 * XMR);
    }

    function test_deposit_zero_reverts() public {
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.ZeroAmount.selector);
        engine.deposit(0);
    }

    function test_deposit_feeOnTransfer_reverts() public {
        oxmr.setFeeOnTransferBps(100);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.UnexpectedTransferAmount.selector);
        engine.deposit(5 * XMR);
    }

    function test_deposit_worksWhenPausedAndOracleInvalid() public {
        vm.prank(guardian);
        engine.pauseBorrowing();
        mockOracle.set(0, false);
        vm.prank(alice);
        engine.deposit(1 * XMR);
        (uint256 c,) = engine.position(alice);
        assertEq(c, XMR);
    }

    function test_withdraw_noDebt_alwaysWorks() public {
        vm.startPrank(alice);
        engine.deposit(5 * XMR);
        mockOracle.set(0, false);
        mockOracle.setReverts(true);
        vm.stopPrank();
        uint256 before_ = oxmr.balanceOf(alice);
        vm.prank(alice);
        engine.withdraw(5 * XMR);
        assertEq(oxmr.balanceOf(alice) - before_, 5 * XMR);
        assertEq(engine.totalCollateral(), 0);
    }

    function test_withdraw_withDebt_respectsBorrowRatio() public {
        _openAlice(); // debt 700, needs 1400 USD: 9.34 XMR; 10 XMR held
        vm.startPrank(alice);
        // 0.6 XMR can leave (9.4 XMR = 1410 USD >= 1400), 0.7 cannot (9.3 XMR = 1395 USD)
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.withdraw(7e11);
        engine.withdraw(6e11);
        vm.stopPrank();
    }

    function test_withdraw_withDebt_oracleInvalid_reverts() public {
        _openAlice();
        mockOracle.set(0, false);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.withdraw(1);
    }

    function test_withdraw_zero_and_tooMuch_revert() public {
        vm.startPrank(alice);
        engine.deposit(1 * XMR);
        vm.expectRevert(ICdpEngine.ZeroAmount.selector);
        engine.withdraw(0);
        vm.expectRevert(ICdpEngine.InsufficientCollateral.selector);
        engine.withdraw(XMR + 1);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- borrow

    function test_borrow() public {
        vm.startPrank(alice);
        engine.deposit(10 * XMR);
        vm.expectEmit(true, false, false, true);
        emit ICdpEngine.Borrowed(alice, 700e18);
        engine.borrow(700e18);
        vm.stopPrank();
        (uint256 c, uint256 d) = engine.position(alice);
        assertEq(c, 10 * XMR);
        // no fee: the debt is what was paid out, and nothing goes to the treasury at borrow time
        assertEq(d, 700e18);
        assertEq(ousd.balanceOf(alice), 700e18);
        assertEq(ousd.balanceOf(treasury), 0);
        assertEq(engine.totalDebt(), 700e18);
        assertEq(engine.normalisedDebtOf(alice), 700e18);
        assertEq(engine.totalNormalisedDebt(), 700e18);
        assertEq(engine.totalMinted(), 700e18);
        assertEq(ousd.totalSupply(), 700e18);

        // one year later the debt is 700 * 1.03 (rounded up) and the interest is the treasury's to collect
        vm.warp(START + YEAR);
        (, d) = engine.position(alice);
        assertEq(d, 720_999999999999999964);
        assertEq(engine.totalDebt(), 720_999999999999999964);
        assertEq(engine.pendingInterest(), 20_999999999999999964);
        assertEq(engine.collectInterest(), 20_999999999999999964);
        assertEq(ousd.balanceOf(treasury), 20_999999999999999964);
        assertEq(ousd.totalSupply(), 720_999999999999999964);
    }

    /// @dev Was "zero fee: no treasury mint". With a rate of zero the debt never grows and the treasury gets nothing.
    function test_borrow_zeroRate_noInterest_noTreasuryMint() public {
        vm.prank(owner);
        engine.setBorrowRatePerSecond(RAY);
        assertEq(engine.borrowRatePerYear(), 0);
        _open(alice, 10 * XMR, 100e18);
        vm.warp(START + 10 * YEAR);
        assertEq(engine.accrue(), RAY);
        assertEq(engine.pendingInterest(), 0);
        assertEq(engine.collectInterest(), 0);
        assertEq(ousd.balanceOf(treasury), 0);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 100e18);
    }

    /// @dev Was "fee rounds up". Interest rounds up: the debt is never below the exact product, and the
    ///      treasury's share is the whole difference between the debt and what was paid out.
    function test_interest_roundsUp() public {
        vm.prank(alice);
        engine.deposit(10 * XMR);
        vm.prank(alice);
        engine.borrow(100e18 + 1);
        vm.warp(START + 1);
        // one second at 3% a year: (100e18 + 1) * 1.000000000937303470807876289 = 100000000093730347081.7..
        (, uint256 d) = engine.position(alice);
        assertEq(d, 100_000000093730347082);
        assertEq(engine.pendingInterest(), 93730347081);
        engine.collectInterest();
        assertEq(ousd.balanceOf(treasury), 93730347081);
    }

    function test_borrow_exactlyAtRatio_allowed_oneWeiMore_reverts() public {
        // 1 XMR = 150 USD carries exactly 75 OUSD at 200% (a loan to value of 50%)
        vm.prank(alice);
        engine.deposit(1 * XMR);
        assertEq(engine.maxBorrow(alice), 75e18);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.borrow(75e18 + 1);
        vm.prank(alice);
        engine.borrow(75e18);
        assertEq(engine.maxBorrow(alice), 0);
        // one more wei is refused
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.borrow(1);
    }

    function test_borrow_reverts() public {
        vm.startPrank(alice);
        engine.deposit(10 * XMR);
        vm.expectRevert(ICdpEngine.ZeroAmount.selector);
        engine.borrow(0);
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.borrow(49e18); // 49 < 50
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.borrow(800e18);
        vm.stopPrank();
    }

    function test_borrow_belowMinDebt_boundary() public {
        vm.startPrank(alice);
        engine.deposit(10 * XMR);
        uint256 a = 50e18; // the smallest first borrow
        engine.borrow(a);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 50e18);
        vm.stopPrank();
        vm.prank(bob);
        engine.deposit(10 * XMR);
        vm.prank(bob);
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.borrow(a - 1);
    }

    function test_borrow_paused_reverts_unpause_restores() public {
        vm.prank(guardian);
        engine.pauseBorrowing();
        vm.startPrank(alice);
        engine.deposit(10 * XMR);
        vm.expectRevert(ICdpEngine.BorrowingPaused.selector);
        engine.borrow(100e18);
        vm.stopPrank();
        vm.prank(guardian);
        engine.unpauseBorrowing();
        vm.prank(alice);
        engine.borrow(100e18);
    }

    function test_borrow_oracleInvalid_reverts() public {
        vm.prank(alice);
        engine.deposit(10 * XMR);
        mockOracle.set(PRICE, false);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.borrow(100e18);
        // valid flag with a zero price is also refused
        mockOracle.set(0, true);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.borrow(100e18);
    }

    function test_borrow_hardCeiling() public {
        vm.prank(owner);
        engine.setDebtCeiling(1_000e18);
        vm.startPrank(alice);
        engine.deposit(100 * XMR);
        engine.borrow(900e18);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(100e18 + 1);
        assertEq(engine.maxBorrow(alice), 100e18);
        engine.borrow(100e18); // exactly at the ceiling
        assertEq(engine.maxBorrow(alice), 0);
        vm.stopPrank();
    }

    /// @dev The ceilings count the debt with its interest: room that the principal alone would leave is gone.
    function test_borrow_ceilings_countAccruedInterest() public {
        vm.prank(owner);
        engine.setDebtCeiling(1_000e18);
        vm.startPrank(alice);
        engine.deposit(100 * XMR);
        engine.borrow(900e18);
        vm.warp(START + YEAR); // debt 927, room 73
        assertEq(engine.totalDebt(), 926_999999999999999954);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(74e18);
        assertEq(engine.maxBorrow(alice), 73_000000000000000046); // 1000 - 926.999999999999999954
        engine.borrow(73e18);
        vm.stopPrank();

        // the same for the dynamic ceiling (150,000): 149,000 borrowed, a year of interest is 4,470
        vm.prank(owner);
        engine.setDebtCeiling(1_000_000e18);
        vm.startPrank(bob);
        engine.deposit(50_000 * XMR);
        engine.borrow(148_000e18);
        vm.warp(START + 2 * YEAR);
        assertGt(engine.totalDebt(), 150_000e18);
        vm.expectRevert(ICdpEngine.DynamicCeilingExceeded.selector);
        engine.borrow(50e18);
        assertEq(engine.maxBorrow(bob), 0);
        vm.stopPrank();
    }

    function test_borrow_dynamicCeiling() public {
        vm.startPrank(alice);
        engine.deposit(50_000 * XMR);
        engine.borrow(149_000e18);
        vm.expectRevert(ICdpEngine.DynamicCeilingExceeded.selector);
        engine.borrow(1_000e18 + 1);
        engine.borrow(1_000e18); // exactly 150,000
        vm.stopPrank();
    }

    function test_borrow_dynamicCeiling_followsPool() public {
        // halving the DAI reserve halves the ceiling for new borrowing
        vm.prank(alice);
        engine.deposit(50_000 * XMR);
        _swapExact(address(oxmr), 4_000e12); // pool DAI reserve falls
        uint256 ceiling = engine.dynamicDebtCeiling();
        assertLt(ceiling, 150_000e18);
        assertEq(engine.maxBorrow(alice), ceiling);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.DynamicCeilingExceeded.selector);
        engine.borrow(ceiling + 1);
        vm.prank(alice);
        engine.borrow(ceiling);
    }

    function test_ceiling_countsBadDebt() public {
        vm.prank(owner);
        engine.setDebtCeiling(1_000e18);
        _openAlice(); // 700
        mockOracle.set(38e18, true);
        vm.prank(alice);
        ousd.transfer(liquidator, 400e18);
        vm.prank(liquidator);
        engine.liquidate(alice, 350e18);
        assertGt(engine.badDebt(), 0);
        mockOracle.set(PRICE, true);
        vm.startPrank(bob);
        engine.deposit(100 * XMR);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(700e18); // totalDebt 0 + badDebt 354.55 + 700 > 1000
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- repay

    function test_repay_partial_full() public {
        _openAlice();
        vm.expectEmit(true, true, false, true);
        emit ICdpEngine.Repaid(alice, alice, 300e18);
        vm.prank(alice);
        engine.repay(alice, 300e18);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 400e18);
        assertEq(engine.totalDebt(), 400e18);
        // a year later she owes 400 * 1.03 = 412 and holds 400: the interest has to come from elsewhere.
        // Here the treasury collects it and hands it to her.
        vm.warp(START + YEAR);
        (, d) = engine.position(alice);
        assertEq(d, 411_999999999999999980);
        assertEq(engine.collectInterest(), 11_999999999999999980);
        vm.prank(treasury);
        ousd.transfer(alice, 11_999999999999999980);
        vm.expectEmit(true, true, false, true);
        emit ICdpEngine.Repaid(alice, alice, 411_999999999999999980);
        vm.prank(alice);
        engine.repay(alice, type(uint256).max); // capped at the debt
        (, d) = engine.position(alice);
        assertEq(d, 0);
        assertEq(engine.normalisedDebtOf(alice), 0);
        assertEq(engine.totalNormalisedDebt(), 0);
        assertEq(engine.totalDebt(), 0);
        assertEq(engine.pendingInterest(), 0);
        assertEq(ousd.totalSupply(), 0);
    }

    function test_repay_onBehalf() public {
        _openAlice();
        vm.prank(alice);
        ousd.transfer(bob, 400e18);
        vm.expectEmit(true, true, false, true);
        emit ICdpEngine.Repaid(alice, bob, 400e18);
        vm.prank(bob);
        engine.repay(alice, 400e18);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 300e18);
        assertEq(ousd.balanceOf(bob), 0);
    }

    function test_repay_reverts() public {
        _openAlice();
        vm.startPrank(alice);
        vm.expectRevert(ICdpEngine.NothingToRepay.selector);
        engine.repay(alice, 0);
        vm.expectRevert(ICdpEngine.NothingToRepay.selector);
        engine.repay(bob, 1e18); // bob has no debt
        // remainder would be 700 - 660 = 40 < minDebt
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.repay(alice, 660e18);
        vm.stopPrank();
    }

    function test_repay_worksWhenPausedAndOracleInvalid() public {
        _openAlice();
        vm.prank(guardian);
        engine.pauseBorrowing();
        mockOracle.set(0, false);
        vm.prank(alice);
        engine.repay(alice, 100e18);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 600e18);
    }

    function test_repay_moreThanBalance_reverts() public {
        _openAlice();
        vm.prank(bob);
        vm.expectRevert();
        engine.repay(alice, 100e18);
    }

    // ---------------------------------------------------------------- liquidate

    function test_liquidate_partial() public {
        _openAlice();
        mockOracle.set(100e18, true); // 1000 USD against 700: 142.9%, a loan to value of 70%
        assertTrue(engine.isLiquidatable(alice));
        assertLt(engine.healthFactor(alice), 1e18);
        assertEq(engine.maxRepay(alice), 350e18);
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        uint256 before_ = oxmr.balanceOf(liquidator);
        vm.expectEmit(true, true, false, true);
        emit ICdpEngine.Liquidated(alice, liquidator, 300e18, 3.3e12, 0);
        vm.prank(liquidator);
        engine.liquidate(alice, 300e18);
        assertEq(oxmr.balanceOf(liquidator) - before_, 3.3e12);
        (uint256 c, uint256 d) = engine.position(alice);
        assertEq(c, 10e12 - 3.3e12);
        assertEq(d, 400e18);
        assertEq(engine.badDebt(), 0);
        assertEq(engine.totalCollateral(), c);
        assertEq(ousd.balanceOf(liquidator), 400e18);
    }

    function test_liquidate_healthyPosition_reverts() public {
        _openAlice();
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.PositionHealthy.selector);
        engine.liquidate(alice, 100e18);
        // exactly at the threshold counts as healthy; one wei of price lower does not
        // debt 700 -> required 1050 USD -> price 105
        assertEq(engine.liquidationPrice(alice), 105e18);
        mockOracle.set(105e18, true);
        assertEq(engine.healthFactor(alice), 1e18);
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.PositionHealthy.selector);
        engine.liquidate(alice, 100e18);
        mockOracle.set(105e18 - 1, true);
        assertTrue(engine.isLiquidatable(alice));
        assertEq(engine.healthFactor(alice), 1e18 - 1);
    }

    function test_liquidate_noDebt_reverts() public {
        vm.prank(alice);
        engine.deposit(XMR);
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.PositionHealthy.selector);
        engine.liquidate(alice, 1e18);
        assertFalse(engine.isLiquidatable(alice));
    }

    function test_liquidate_oracleInvalid_reverts() public {
        _openAlice();
        mockOracle.set(100e18, false);
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.liquidate(alice, 100e18);
        assertFalse(engine.isLiquidatable(alice));
    }

    function test_liquidate_zero_tooLarge_dust_reverts() public {
        _openAlice();
        mockOracle.set(100e18, true);
        vm.startPrank(liquidator);
        vm.expectRevert(ICdpEngine.ZeroAmount.selector);
        engine.liquidate(alice, 0);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.RepayTooLarge.selector, 350e18));
        engine.liquidate(alice, 350e18 + 1);
        vm.stopPrank();
    }

    function test_liquidate_dustRemainder_reverts_andFullCloseAllowed() public {
        // debt 100.5 (minDebt 50): close factor 50% would leave 50.25 >= 50 so max = 50.25
        _open(alice, 10 * XMR, 100.5e18);
        mockOracle.set(15e18, true); // 150 USD vs 100.5: 149% -> liquidatable
        assertEq(engine.maxRepay(alice), 50.25e18);
        vm.prank(alice);
        ousd.transfer(liquidator, 100.5e18);
        // a repayment leaving 0 < remainder < minDebt is impossible within the cap here; raise minDebt
        vm.prank(owner);
        engine.setMinDebt(60e18);
        // now debt - 50% = 50.25 < 60: the close factor becomes 100%
        assertEq(engine.maxRepay(alice), 100.5e18);
        vm.startPrank(liquidator);
        vm.expectRevert(ICdpEngine.DustRemainder.selector);
        engine.liquidate(alice, 100.5e18 - 1); // remainder 1 wei
        engine.liquidate(alice, 100.5e18); // full close
        vm.stopPrank();
        (uint256 c, uint256 d) = engine.position(alice);
        assertEq(d, 0);
        // 100.5 * 1.1 / 15 = 7.37 XMR seized
        assertEq(c, 10e12 - 7_370_000_000_000);
    }

    function test_liquidate_zeroSeize_reverts() public {
        _openAlice();
        // absurdly high price: 1 wei of OUSD buys less than one piconero
        mockOracle.set(100e18, true);
        vm.prank(alice);
        ousd.transfer(liquidator, 1e18);
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.ZeroSeize.selector);
        engine.liquidate(alice, 1);
    }

    function test_liquidate_fullWithBadDebt() public {
        _openAlice();
        mockOracle.set(38e18, true); // 380 USD for 700 debt
        assertEq(engine.maxRepay(alice), 350e18);
        // the liquidator offers the maximum; the position has only 10 XMR, worth 10 * 38 / 1.1 = 345.45 repaid
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        uint256 supplyBefore = ousd.totalSupply();
        vm.expectEmit(true, true, false, true);
        emit ICdpEngine.Liquidated(alice, liquidator, 345_454_545_454_545_454_546, 10e12, 354_545_454_545_454_545_454);
        vm.prank(liquidator);
        engine.liquidate(alice, 350e18);
        (uint256 c, uint256 d) = engine.position(alice);
        assertEq(c, 0);
        assertEq(d, 0);
        assertEq(engine.totalDebt(), 0);
        assertEq(engine.badDebt(), 354_545_454_545_454_545_454);
        assertEq(engine.normalisedDebtOf(alice), 0);
        assertEq(engine.totalNormalisedDebt(), 0);
        assertEq(engine.totalCollateral(), 0);
        assertEq(oxmr.balanceOf(address(engine)), 0);
        assertEq(ousd.totalSupply(), supplyBefore - 345_454_545_454_545_454_546);
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt());
    }

    function test_liquidate_selfLiquidation_isAllowedButGainsNothing() public {
        _openAlice();
        mockOracle.set(100e18, true); // alice holds the 700 she borrowed
        uint256 wealthBefore = _wealth(alice, 100e18);
        vm.prank(alice);
        engine.liquidate(alice, 300e18);
        // she paid 300 OUSD and received 330 USD of her own collateral: net of the debt reduction of 300 she
        // holds 30 USD less equity than if she had simply repaid (the bonus left her position... to herself)
        uint256 wealthAfter = _wealth(alice, 100e18);
        assertLe(wealthAfter, wealthBefore);
    }

    function _wealth(address who, uint256 priceE18) internal view returns (uint256) {
        (uint256 c, uint256 d) = engine.position(who);
        uint256 equity = (c + oxmr.balanceOf(who)) * priceE18 / 1e12 + ousd.balanceOf(who) + dai.balanceOf(who);
        return equity - d;
    }

    // ---------------------------------------------------------------- coverBadDebt

    function test_coverBadDebt() public {
        _openAlice();
        _open(bob, 100 * XMR, 1_000e18);
        mockOracle.set(38e18, true);
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        vm.prank(liquidator);
        engine.liquidate(alice, 350e18);
        uint256 bad = engine.badDebt();
        assertEq(bad, 354_545_454_545_454_545_454);
        // nothing covers bad debt by itself: interest goes to the treasury, which has to call coverBadDebt.
        // A year of interest on bob's 1,000 is 30 OUSD; the treasury collects it and covers 20.
        vm.warp(START + YEAR);
        assertEq(engine.badDebt(), bad);
        assertEq(engine.collectInterest(), 29_999999999999999949);
        assertEq(engine.badDebt(), bad);
        vm.expectEmit(true, false, false, true);
        emit ICdpEngine.BadDebtCovered(treasury, 20e18);
        vm.prank(treasury);
        engine.coverBadDebt(20e18);
        assertEq(engine.badDebt(), bad - 20e18);
        assertEq(engine.pendingInterest(), 0);
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt());
    }

    function test_coverBadDebt_reverts() public {
        vm.prank(treasury);
        vm.expectRevert(ICdpEngine.ZeroAmount.selector);
        engine.coverBadDebt(0);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ExceedsBadDebt.selector, 0));
        vm.prank(treasury);
        engine.coverBadDebt(1);
    }

    function test_coverBadDebt_worksWithInvalidOracle() public {
        _openAlice();
        mockOracle.set(38e18, true);
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        vm.prank(liquidator);
        engine.liquidate(alice, 350e18);
        uint256 bad = engine.badDebt();
        mockOracle.set(0, false);
        // anyone may cover with their own OUSD; the liquidator still holds some
        vm.prank(liquidator);
        engine.coverBadDebt(3e18);
        assertEq(engine.badDebt(), bad - 3e18);
    }

    // ---------------------------------------------------------------- guardian and owner

    function test_pause_authorisation() public {
        vm.prank(bob);
        vm.expectRevert(ICdpEngine.Unauthorized.selector);
        engine.pauseBorrowing();
        vm.prank(owner);
        engine.pauseBorrowing();
        assertTrue(engine.borrowingPaused());
        vm.prank(bob);
        vm.expectRevert(ICdpEngine.Unauthorized.selector);
        engine.unpauseBorrowing();
        vm.prank(guardian);
        engine.unpauseBorrowing();
        assertFalse(engine.borrowingPaused());
    }

    function test_guardian_canDoNothingElse() public {
        vm.startPrank(guardian);
        vm.expectRevert(_unauth(guardian));
        engine.setBorrowRatePerSecond(RAY);
        vm.expectRevert(_unauth(guardian));
        engine.setGuardian(bob);
        vm.expectRevert(_unauth(guardian));
        engine.proposeOracle(address(twap));
        vm.expectRevert(_unauth(guardian));
        engine.setDebtCeiling(1);
        vm.stopPrank();
    }

    function test_setGuardian() public {
        vm.expectEmit(true, true, false, false);
        emit ICdpEngine.GuardianSet(guardian, bob);
        vm.prank(owner);
        engine.setGuardian(bob);
        assertEq(engine.guardian(), bob);
        // the old guardian lost the right; with guardian zero only the owner remains
        vm.prank(guardian);
        vm.expectRevert(ICdpEngine.Unauthorized.selector);
        engine.pauseBorrowing();
        vm.prank(owner);
        engine.setGuardian(address(0));
        vm.prank(bob);
        vm.expectRevert(ICdpEngine.Unauthorized.selector);
        engine.pauseBorrowing();
    }

    function test_setters_onlyOwner() public {
        vm.startPrank(bob);
        vm.expectRevert(_unauth(bob));
        engine.setBorrowRatioBps(20_000);
        vm.expectRevert(_unauth(bob));
        engine.setLiquidationRatioBps(15_000);
        vm.expectRevert(_unauth(bob));
        engine.setLiquidationBonusBps(1_000);
        vm.expectRevert(_unauth(bob));
        engine.setCloseFactorBps(5_000);
        vm.expectRevert(_unauth(bob));
        engine.setBorrowRatePerSecond(RAY);
        vm.expectRevert(_unauth(bob));
        engine.setMinDebt(50e18);
        vm.expectRevert(_unauth(bob));
        engine.setDebtCeiling(1);
        vm.expectRevert(_unauth(bob));
        engine.setCeilingBps(1_000);
        vm.expectRevert(_unauth(bob));
        engine.proposeOracle(address(twap));
        vm.expectRevert(_unauth(bob));
        engine.executeOracle();
        vm.expectRevert(_unauth(bob));
        engine.cancelOracleProposal();
        vm.stopPrank();
    }

    function test_setters_inRange() public {
        vm.startPrank(owner);
        engine.setBorrowRatioBps(30_000);
        assertEq(engine.borrowRatioBps(), 30_000);
        engine.setLiquidationRatioBps(17_500);
        assertEq(engine.liquidationRatioBps(), 17_500);
        engine.setLiquidationBonusBps(2_000);
        assertEq(engine.liquidationBonusBps(), 2_000);
        engine.setCloseFactorBps(10_000);
        assertEq(engine.closeFactorBps(), 10_000);
        engine.setBorrowRatePerSecond(1000000005781378656804591712);
        assertEq(engine.borrowRatePerSecond(), 1000000005781378656804591712);
        assertEq(engine.borrowRatePerYear(), 0.2e18);
        engine.setBorrowRatePerSecond(RAY);
        assertEq(engine.borrowRatePerSecond(), RAY);
        assertEq(engine.borrowRatePerYear(), 0);
        // the lending-market views follow the stored ratios (30,000 -> 33.33%, 17,500 -> 57.15%)
        assertEq(engine.maxLtvBps(), 3_333);
        assertEq(engine.liquidationThresholdBps(), 5_715);
        engine.setMinDebt(5_000e18);
        assertEq(engine.minDebt(), 5_000e18);
        engine.setDebtCeiling(1_000_000e18);
        assertEq(engine.hardDebtCeiling(), 1_000_000e18);
        engine.setCeilingBps(3_000);
        assertEq(engine.ceilingBps(), 3_000);
        vm.stopPrank();
    }

    function test_setters_outOfRange_revert() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("borrowRatioBps")));
        engine.setBorrowRatioBps(14_999);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("borrowRatioBps")));
        engine.setBorrowRatioBps(40_001);
        // below liquidation ratio + gap (15,000 + 1,000)
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("borrowRatioBps")));
        engine.setBorrowRatioBps(15_999);
        engine.setBorrowRatioBps(16_000);

        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("liquidationRatioBps")));
        engine.setLiquidationRatioBps(11_999);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("liquidationRatioBps")));
        engine.setLiquidationRatioBps(17_501);
        // above borrow ratio - gap (16,000 - 1,000)
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("liquidationRatioBps")));
        engine.setLiquidationRatioBps(15_001);
        // below 100% + bonus 10% + margin 5%
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("liquidationRatioBps")));
        engine.setLiquidationRatioBps(11_499);

        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("liquidationBonusBps")));
        engine.setLiquidationBonusBps(199);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("liquidationBonusBps")));
        engine.setLiquidationBonusBps(2_001);
        // at a threshold of 12,000 the bonus can be at most 1,500 (10,000 + bonus + 500 <= 12,000)
        engine.setLiquidationRatioBps(12_000);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("liquidationBonusBps")));
        engine.setLiquidationBonusBps(1_501);

        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("closeFactorBps")));
        engine.setCloseFactorBps(1_999);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("closeFactorBps")));
        engine.setCloseFactorBps(10_001);
        // interest rate: below 0% (a factor under 1 would shrink debts) and above 20% a year
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("borrowRatePerSecond")));
        engine.setBorrowRatePerSecond(RAY - 1);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("borrowRatePerSecond")));
        engine.setBorrowRatePerSecond(0);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("borrowRatePerSecond")));
        engine.setBorrowRatePerSecond(1000000005781378656804591712 + 1);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("minDebt")));
        engine.setMinDebt(10e18 - 1);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("minDebt")));
        engine.setMinDebt(5_000e18 + 1);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("debtCeiling")));
        engine.setDebtCeiling(1_000_000e18 + 1);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("ceilingBps")));
        engine.setCeilingBps(99);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("ceilingBps")));
        engine.setCeilingBps(3_001);
        vm.stopPrank();
    }

    function test_lowerBorrowRatio_changesWithdrawLimit() public {
        _openAlice();
        vm.prank(owner);
        engine.setBorrowRatioBps(16_000);
        // needs only 1120 USD now: 1.2 XMR can leave
        vm.prank(alice);
        engine.withdraw(12e11);
    }

    // ---------------------------------------------------------------- two-step oracle change

    function test_oracle_twoStep() public {
        MockOracle next = new MockOracle(140e18);
        vm.prank(owner);
        vm.expectEmit(true, false, false, true);
        emit ICdpEngine.OracleProposed(address(next), block.timestamp + 2 days);
        engine.proposeOracle(address(next));
        (address pend, uint256 eta) = engine.pendingOracle();
        assertEq(pend, address(next));
        assertEq(eta, block.timestamp + 2 days);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.OracleDelayNotPassed.selector, eta));
        engine.executeOracle();

        vm.warp(eta - 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.OracleDelayNotPassed.selector, eta));
        engine.executeOracle();

        vm.warp(eta);
        vm.prank(owner);
        vm.expectEmit(true, true, false, false);
        emit ICdpEngine.OracleChanged(address(mockOracle), address(next));
        engine.executeOracle();
        assertEq(address(engine.oracle()), address(next));
        (pend, eta) = engine.pendingOracle();
        assertEq(pend, address(0));
        assertEq(eta, 0);
    }

    function test_oracle_expires() public {
        MockOracle next = new MockOracle(140e18);
        vm.prank(owner);
        engine.proposeOracle(address(next));
        (, uint256 eta) = engine.pendingOracle();
        vm.warp(eta + 7 days + 1);
        vm.prank(owner);
        vm.expectRevert(ICdpEngine.OracleProposalExpired.selector);
        engine.executeOracle();
        vm.warp(eta + 7 days);
        vm.prank(owner);
        engine.executeOracle();
    }

    function test_oracle_invalidNewOracle_reverts() public {
        MockOracle next = new MockOracle(140e18);
        next.set(140e18, false);
        vm.startPrank(owner);
        engine.proposeOracle(address(next));
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.InvalidOracle.selector, address(next)));
        engine.executeOracle();
        vm.stopPrank();
    }

    function test_oracle_proposeReverts_cancel_noPending() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.InvalidOracle.selector, address(1)));
        engine.proposeOracle(address(1));
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.InvalidOracle.selector, address(mockOracle)));
        engine.proposeOracle(address(mockOracle));
        vm.expectRevert(ICdpEngine.NoPendingOracle.selector);
        engine.executeOracle();
        vm.expectRevert(ICdpEngine.NoPendingOracle.selector);
        engine.cancelOracleProposal();

        MockOracle next = new MockOracle(140e18);
        engine.proposeOracle(address(next));
        vm.expectEmit(true, false, false, false);
        emit ICdpEngine.OracleProposalCancelled(address(next));
        engine.cancelOracleProposal();
        vm.expectRevert(ICdpEngine.NoPendingOracle.selector);
        engine.executeOracle();
        vm.stopPrank();
    }

    function test_oracle_noSkippingTheDelay_viaSecondProposal() public {
        MockOracle a = new MockOracle(140e18);
        MockOracle b = new MockOracle(141e18);
        vm.startPrank(owner);
        engine.proposeOracle(address(a));
        vm.warp(block.timestamp + 1 days);
        engine.proposeOracle(address(b)); // restarts the clock
        vm.warp(block.timestamp + 1 days + 1);
        vm.expectRevert();
        engine.executeOracle();
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- ownership

    function test_ownership_twoStep() public {
        vm.prank(owner);
        engine.transferOwnership(bob);
        assertEq(engine.owner(), owner);
        vm.prank(bob);
        engine.acceptOwnership();
        assertEq(engine.owner(), bob);
    }

    // ---------------------------------------------------------------- interest

    /// @dev Buys at least `amount` OUSD for `who` from the PSM: interest is paid with OUSD from elsewhere.
    function _buyOusd(address who, uint256 amount) internal {
        vm.prank(who);
        psm.swapDaiForOusd(amount * 10_010 / 9_990 + 1e18, who);
    }

    function test_interest_accruesOverOneYear() public {
        _openAlice();
        _open(bob, 100 * XMR, 1_000e18);
        vm.warp(START + YEAR);
        // the views show the accrued debt before anybody touched the engine
        assertEq(engine.lastAccrual(), START);
        assertEq(engine.borrowIndex(), INDEX_1Y);
        (, uint256 dA) = engine.position(alice);
        (, uint256 dB) = engine.position(bob);
        assertEq(dA, 720_999999999999999964); // 700 * 1.03, rounded up
        assertEq(dB, 1029_999999999999999949); // 1000 * 1.03, rounded up
        assertEq(engine.totalDebt(), 1750_999999999999999913);
        assertEq(engine.pendingInterest(), 50_999999999999999913);
        assertEq(ousd.totalSupply(), 1_700e18);

        // accrue stores exactly what the views showed
        vm.expectEmit(false, false, false, true);
        emit ICdpEngine.InterestAccrued(INDEX_1Y);
        assertEq(engine.accrue(), INDEX_1Y);
        assertEq(engine.lastAccrual(), START + YEAR);
        assertEq(engine.borrowIndex(), INDEX_1Y);
        (, dA) = engine.position(alice);
        (, dB) = engine.position(bob);
        assertEq(dA, 720_999999999999999964);
        assertEq(dB, 1029_999999999999999949);
        assertEq(engine.totalDebt(), 1750_999999999999999913);
        assertEq(engine.pendingInterest(), 50_999999999999999913);
        // the stored numbers of the positions did not move
        assertEq(engine.normalisedDebtOf(alice), 700e18);
        assertEq(engine.normalisedDebtOf(bob), 1_000e18);
        assertEq(engine.totalNormalisedDebt(), 1_700e18);
    }

    function test_accrue_zeroTime_changesNothing() public {
        _openAlice();
        vm.warp(START + 1 days);
        uint256 index = engine.accrue();
        assertGt(index, RAY);
        vm.recordLogs();
        assertEq(engine.accrue(), index);
        assertEq(vm.getRecordedLogs().length, 0);
        // every operation of the same block sees the same index
        vm.prank(alice);
        engine.repay(alice, 100e18);
        assertEq(engine.borrowIndex(), index);
        assertEq(engine.lastAccrual(), START + 1 days);
    }

    function test_accrue_emptyEngine_byAnyone() public {
        vm.warp(START + YEAR);
        vm.prank(bob);
        assertEq(engine.accrue(), INDEX_1Y);
        assertEq(engine.totalDebt(), 0);
        assertEq(engine.pendingInterest(), 0);
        // a borrower who arrives later owes what was paid out (plus at most two base units of rounding)
        _openAlice();
        (, uint256 d) = engine.position(alice);
        assertGe(d, 700e18);
        assertLe(d, 700e18 + 2);
        assertEq(engine.pendingInterest(), d - 700e18);
    }

    function test_collectInterest() public {
        _openAlice();
        vm.warp(START + YEAR);
        vm.expectEmit(true, false, false, true);
        emit ICdpEngine.InterestCollected(treasury, 20_999999999999999964);
        vm.prank(bob); // anyone may call; the receiver is fixed
        assertEq(engine.collectInterest(), 20_999999999999999964);
        assertEq(ousd.balanceOf(treasury), 20_999999999999999964);
        assertEq(ousd.balanceOf(bob), 0);
        assertEq(engine.totalMinted(), 720_999999999999999964);
        assertEq(engine.pendingInterest(), 0);
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt());

        // nothing left: a second call mints nothing and emits nothing
        vm.recordLogs();
        assertEq(engine.collectInterest(), 0);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(ousd.balanceOf(treasury), 20_999999999999999964);

        // it does not depend on the pause or on the oracle
        vm.prank(guardian);
        engine.pauseBorrowing();
        mockOracle.set(0, false);
        vm.warp(START + 2 * YEAR);
        uint256 more = engine.collectInterest();
        assertApproxEqAbs(more, 21.63e18, 1e6); // 721 * 3%
        assertEq(ousd.balanceOf(treasury), 20_999999999999999964 + more);
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt());
    }

    /// @dev The supply statement with interest that nobody has collected yet, and after collecting it.
    function test_supplyStatement_withUnclaimedInterest() public {
        _openAlice();
        _open(bob, 100 * XMR, 1_000e18);
        vm.prank(alice);
        psm.swapDaiForOusd(1_000e18, alice);
        vm.warp(START + 200 days);
        vm.prank(alice);
        engine.repay(alice, 123e18);
        vm.warp(START + 400 days);

        assertGt(engine.pendingInterest(), 50e18);
        assertEq(
            ousd.totalSupply() + engine.pendingInterest(), engine.totalDebt() + engine.badDebt() + psm.ousdOutstanding()
        );
        assertEq(engine.totalMinted() - engine.totalBurned(), ousd.totalSupply() - psm.ousdOutstanding());

        engine.collectInterest();
        assertEq(engine.pendingInterest(), 0);
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt() + psm.ousdOutstanding());

        // positions are rounded up one by one: their sum is the total or one base unit more (two positions)
        (, uint256 dA) = engine.position(alice);
        (, uint256 dB) = engine.position(bob);
        assertGe(dA + dB, engine.totalDebt());
        assertLe(dA + dB, engine.totalDebt() + 1);
    }

    function test_setBorrowRate_accruesAtTheOldRateFirst() public {
        _openAlice();
        vm.warp(START + YEAR);
        uint256 oldRate = engine.DEFAULT_BORROW_RATE_PER_SECOND();
        uint256 newRate = engine.MAX_BORROW_RATE_PER_SECOND();
        vm.expectEmit(false, false, false, true);
        emit ICdpEngine.InterestAccrued(INDEX_1Y);
        vm.expectEmit(true, false, false, true);
        emit ICdpEngine.ParameterSet(bytes32("borrowRatePerSecond"), oldRate, newRate);
        vm.prank(owner);
        engine.setBorrowRatePerSecond(newRate);
        assertEq(engine.lastAccrual(), START + YEAR);
        assertEq(engine.borrowRatePerYear(), 0.2e18);
        // the first year stays at 3%
        (, uint256 d) = engine.position(alice);
        assertEq(d, 720_999999999999999964);
        // the second year costs 20%: 700 * 1.03 * 1.20 = 865.2
        vm.warp(START + 2 * YEAR);
        (, d) = engine.position(alice);
        assertApproxEqAbs(d, 865.2e18, 100);
        assertEq(engine.borrowIndex(), InterestMath.compound(INDEX_1Y, newRate, YEAR));
    }

    function test_interest_keepsAccruing_whenOracleInvalid_andPaused() public {
        _openAlice();
        mockOracle.set(0, false);
        vm.prank(guardian);
        engine.pauseBorrowing();
        vm.warp(START + YEAR);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 720_999999999999999964);
        assertEq(engine.accrue(), INDEX_1Y);

        // blocked: borrow, withdraw with debt, liquidate; the health factor has no price to use
        vm.startPrank(alice);
        vm.expectRevert(ICdpEngine.BorrowingPaused.selector);
        engine.borrow(10e18);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.withdraw(1);
        vm.stopPrank();
        vm.prank(guardian);
        engine.unpauseBorrowing();
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.borrow(10e18);
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.liquidate(alice, 1e18);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.healthFactor(alice);
        assertEq(engine.maxBorrow(alice), 0);
        assertFalse(engine.isLiquidatable(alice));
        // the liquidation price needs no oracle: ceil(721 * 1.5) / 10 XMR
        assertEq(engine.liquidationPrice(alice), 108_149999999999999995);

        // always available: deposit and repay, here the whole debt with its interest
        _buyOusd(alice, 21e18);
        vm.startPrank(alice);
        engine.deposit(XMR);
        engine.repay(alice, type(uint256).max);
        vm.stopPrank();
        (, d) = engine.position(alice);
        assertEq(d, 0);
        // without debt the collateral is free to leave even now
        vm.prank(alice);
        engine.withdraw(11 * XMR);
    }

    /// @dev Interest alone can take a position below the threshold; liquidation works on the debt of that block.
    function test_interest_makesPositionLiquidatable_liquidationUsesCurrentDebt() public {
        _open(alice, 10 * XMR, 750e18); // loan to value exactly 50%
        mockOracle.set(113e18, true); // 1130 USD against a need of 750 * 1.5 = 1125: healthy
        assertFalse(engine.isLiquidatable(alice));
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.PositionHealthy.selector);
        engine.liquidate(alice, 100e18);

        vm.warp(START + YEAR); // debt 772.5, need 1158.75
        assertTrue(engine.isLiquidatable(alice));
        assertLt(engine.healthFactor(alice), 1e18);
        (, uint256 debt) = engine.position(alice);
        assertEq(debt, 772_499999999999999962);
        assertEq(engine.maxRepay(alice), 386_249999999999999981); // close factor 50% of the current debt

        _buyOusd(liquidator, 400e18);
        uint256 before_ = oxmr.balanceOf(liquidator);
        vm.startPrank(liquidator);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.RepayTooLarge.selector, 386_249999999999999981));
        engine.liquidate(alice, 386_249999999999999982);
        engine.liquidate(alice, 386_249999999999999981);
        vm.stopPrank();
        // 386.25 * 1.1 / 113 = 3.759955752212 XMR
        assertEq(oxmr.balanceOf(liquidator) - before_, 3_759_955_752_212);
        (, uint256 left) = engine.position(alice);
        assertGe(left, debt - 386_249999999999999981);
        assertLe(left, debt - 386_249999999999999981 + 2);
        assertEq(engine.badDebt(), 0);
    }

    /// @dev The debt moves between a liquidator's quote and its transaction. When the close factor is 100%
    ///      (remainder below `minDebt`) a fixed amount read earlier leaves a few base units of interest and
    ///      reverts; `type(uint256).max` asks for the limit of the block of the call and closes the position.
    function test_liquidate_max_usesTheLimitOfTheBlockOfTheCall() public {
        _open(alice, 10 * XMR, 80e18);
        mockOracle.set(11e18, true); // 110 USD against a need of 120: liquidatable
        uint256 quoted = engine.maxRepay(alice);
        (, uint256 quotedDebt) = engine.position(alice);
        assertEq(quoted, quotedDebt); // 50% would leave 40 < minDebt: everything may be repaid
        _buyOusd(liquidator, 100e18);

        vm.warp(START + 12); // one block later the debt is a little higher
        (, uint256 debt) = engine.position(alice);
        assertGt(debt, quotedDebt);
        uint256 ousdBefore = ousd.balanceOf(liquidator);
        uint256 oxmrBefore = oxmr.balanceOf(liquidator);
        vm.startPrank(liquidator);
        vm.expectRevert(ICdpEngine.DustRemainder.selector);
        engine.liquidate(alice, quoted);
        // one base unit above the limit is still refused: only the exact maximum value means "the limit"
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.RepayTooLarge.selector, debt));
        engine.liquidate(alice, debt + 1);
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.RepayTooLarge.selector, debt));
        engine.liquidate(alice, type(uint256).max - 1);
        engine.liquidate(alice, type(uint256).max);
        vm.stopPrank();

        assertEq(ousdBefore - ousd.balanceOf(liquidator), debt); // paid the debt of this block, no more
        assertEq(oxmr.balanceOf(liquidator) - oxmrBefore, debt * 11_000 * 1e12 / (11e18 * 10_000)); // x 1.1 / 11
        (, uint256 left) = engine.position(alice);
        assertEq(left, 0);
        assertEq(engine.normalisedDebtOf(alice), 0);
        assertEq(engine.badDebt(), 0);
    }

    /// @dev `type(uint256).max` on a position with the usual close factor repays exactly `maxRepay`, not more.
    function test_liquidate_max_respectsTheCloseFactor() public {
        _openAlice();
        mockOracle.set(100e18, true);
        _buyOusd(liquidator, 400e18);
        vm.warp(START + 12);
        uint256 limit = engine.maxRepay(alice);
        (, uint256 debt) = engine.position(alice);
        assertEq(limit, debt / 2);
        uint256 ousdBefore = ousd.balanceOf(liquidator);
        vm.prank(liquidator);
        engine.liquidate(alice, type(uint256).max);
        assertEq(ousdBefore - ousd.balanceOf(liquidator), limit);
        (, uint256 left) = engine.position(alice);
        assertGe(left, debt - limit);
        assertLe(left, debt - limit + 2);
    }

    /// @dev A full liquidation after interest: the bad debt is the current debt minus what the collateral paid.
    function test_interest_badDebtIsRecordedOnCurrentDebt() public {
        _openAlice();
        vm.warp(START + YEAR);
        mockOracle.set(38e18, true);
        _buyOusd(liquidator, 400e18);
        (, uint256 debt) = engine.position(alice);
        uint256 limit = engine.maxRepay(alice);
        assertEq(limit, debt / 2);
        vm.prank(liquidator);
        engine.liquidate(alice, limit);
        // the collateral paid ceil(10 * 38 / 1.1) = 345.45
        assertEq(engine.badDebt(), debt - 345_454_545_454_545_454_546);
        assertEq(engine.totalDebt(), 0);
        assertEq(engine.totalNormalisedDebt(), 0);
        // the interest of that year is still the treasury's; the statement holds before and after collecting
        assertEq(engine.pendingInterest(), debt - 700e18);
        assertEq(
            ousd.totalSupply() + engine.pendingInterest(), engine.totalDebt() + engine.badDebt() + psm.ousdOutstanding()
        );
        engine.collectInterest();
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt() + psm.ousdOutstanding());
    }

    function test_withdraw_countsAccruedInterest() public {
        _openAlice();
        // today 0.6 XMR may leave (test_withdraw_withDebt_respectsBorrowRatio). A year later the debt of 721
        // needs 1442 USD = 9.62 XMR, so 0.38 XMR may leave and 0.39 may not
        vm.warp(START + YEAR);
        vm.startPrank(alice);
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.withdraw(6e11);
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.withdraw(39e10);
        engine.withdraw(38e10);
        vm.stopPrank();
    }

    /// @dev "Repay everything" pays the debt of the block it runs in, not the debt somebody quoted earlier.
    function test_repay_max_repaysTheDebtAsOfExecution() public {
        _openAlice();
        _buyOusd(alice, 100e18);
        vm.warp(START + 180 days);
        (, uint256 quoted) = engine.position(alice);
        vm.warp(START + 180 days + 1 hours);
        (, uint256 owed) = engine.position(alice);
        assertGt(owed, quoted);

        // paying the stale quote would leave the hour's interest as dust below minDebt: refused
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.repay(alice, quoted);

        uint256 balance = ousd.balanceOf(alice);
        vm.prank(alice);
        engine.repay(alice, type(uint256).max);
        assertEq(balance - ousd.balanceOf(alice), owed);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 0);
        assertEq(engine.normalisedDebtOf(alice), 0);
        assertEq(engine.totalNormalisedDebt(), 0);
    }

    function test_repay_partial_afterInterest_roundsForTheProtocol_andKeepsMinDebt() public {
        _openAlice();
        _buyOusd(alice, 100e18);
        vm.warp(START + YEAR);
        (, uint256 debt) = engine.position(alice); // 720.999999999999999964
        vm.startPrank(alice);
        // leaving a little less than minDebt (50) is refused
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.repay(alice, debt - 50e18 + 1e9);

        uint256 pay = 333_333333333333333333;
        engine.repay(alice, pay);
        (, uint256 left) = engine.position(alice);
        assertGe(left, debt - pay); // the credit is never above the payment
        assertLe(left, debt - pay + 2);

        // down to minDebt: allowed, and the remainder is not below it
        engine.repay(alice, left - 50e18);
        (, uint256 atMin) = engine.position(alice);
        assertGe(atMin, 50e18);
        assertLe(atMin, 50e18 + 2);

        engine.repay(alice, type(uint256).max);
        vm.stopPrank();
        assertEq(engine.totalNormalisedDebt(), 0);
        assertEq(engine.totalDebt(), 0);
    }

    /// @dev Nobody touches the engine for five centuries at the highest rate: nothing reverts.
    function test_longIdle_doesNotBrick() public {
        uint256 maxRate = engine.MAX_BORROW_RATE_PER_SECOND();
        vm.prank(owner);
        engine.setBorrowRatePerSecond(maxRate);
        _openAlice();
        vm.warp(START + 500 * YEAR);
        // one accrual counts at most 100 years: 1.2^100 = 8.28e7
        uint256 index = engine.borrowIndex();
        assertEq(index, InterestMath.compound(RAY, maxRate, 100 * YEAR));
        (, uint256 debt) = engine.position(alice);
        assertGt(debt, 5e10 * 1e18);
        assertEq(engine.accrue(), index);

        // deposit, partial repay, liquidation into bad debt, collecting the interest: all work
        vm.startPrank(alice);
        engine.deposit(XMR);
        engine.repay(alice, 100e18);
        vm.stopPrank();
        assertTrue(engine.isLiquidatable(alice));
        _buyOusd(liquidator, 2_000e18);
        uint256 limit = engine.maxRepay(alice);
        vm.prank(liquidator);
        engine.liquidate(alice, limit);
        (uint256 c, uint256 d) = engine.position(alice);
        assertEq(c, 0);
        assertEq(d, 0);
        assertGt(engine.badDebt(), 5e10 * 1e18);
        engine.collectInterest();
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt() + psm.ousdOutstanding());
    }

    /// @dev The index stops at one billion times its start; after that debts stay and everything works.
    function test_indexCap_interestStops_nothingReverts() public {
        uint256 maxRate = engine.MAX_BORROW_RATE_PER_SECOND();
        vm.prank(owner);
        engine.setBorrowRatePerSecond(maxRate);
        _openAlice();
        uint256 previous = RAY;
        for (uint256 i = 1; i <= 4; ++i) {
            vm.warp(START + i * 100 * YEAR);
            uint256 index = engine.accrue();
            assertGe(index, previous);
            previous = index;
        }
        assertEq(engine.borrowIndex(), 1e36);
        vm.warp(START + 500 * YEAR);
        assertEq(engine.accrue(), 1e36);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 700e27);
        vm.prank(alice);
        engine.repay(alice, 100e18);
        (, d) = engine.position(alice);
        assertEq(d, 700e27 - 100e18);
    }

    // ---------------------------------------------------------------- lending-market views

    function test_views_healthFactor_liquidationPrice_maxBorrow() public {
        // no position
        assertEq(engine.healthFactor(alice), type(uint256).max);
        assertEq(engine.liquidationPrice(alice), 0);
        assertEq(engine.maxBorrow(alice), 0);

        vm.prank(alice);
        engine.deposit(10 * XMR);
        assertEq(engine.healthFactor(alice), type(uint256).max);
        assertEq(engine.liquidationPrice(alice), 0);
        assertEq(engine.maxBorrow(alice), 750e18); // 50% of 1500 USD

        vm.prank(alice);
        engine.borrow(700e18);
        // 1500 USD against 700: 1500 / (700 * 1.5) = 1.428571...
        assertEq(engine.healthFactor(alice), 1_428571428571428571);
        assertEq(engine.liquidationPrice(alice), 105e18);
        assertEq(engine.maxBorrow(alice), 50e18);

        // invalid oracle: nothing can be borrowed, the health factor of a debtor cannot be computed
        mockOracle.set(PRICE, false);
        assertEq(engine.maxBorrow(alice), 0);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.healthFactor(alice);
        assertEq(engine.healthFactor(bob), type(uint256).max);
        assertEq(engine.liquidationPrice(alice), 105e18);
        mockOracle.set(0, true);
        assertEq(engine.maxBorrow(alice), 0);
        vm.expectRevert(ICdpEngine.OracleInvalid.selector);
        engine.healthFactor(alice);

        mockOracle.set(PRICE, true);
        vm.prank(guardian);
        engine.pauseBorrowing();
        assertEq(engine.maxBorrow(alice), 0);
        vm.prank(guardian);
        engine.unpauseBorrowing();
        assertEq(engine.maxBorrow(alice), 50e18);
    }

    function test_maxBorrow_minDebt_and_ceilings() public {
        // 0.5 XMR carries 37.5 OUSD, below minDebt: nothing can be borrowed
        vm.prank(alice);
        engine.deposit(5e11);
        assertEq(engine.maxBorrow(alice), 0);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.borrow(37.5e18);

        // the hard ceiling below the collateral limit, then at zero
        vm.prank(bob);
        engine.deposit(100 * XMR);
        assertEq(engine.maxBorrow(bob), 7_500e18);
        vm.prank(owner);
        engine.setDebtCeiling(1_000e18);
        assertEq(engine.maxBorrow(bob), 1_000e18);
        vm.prank(owner);
        engine.setDebtCeiling(0);
        assertEq(engine.maxBorrow(bob), 0);

        // the dynamic ceiling (150,000) below the collateral limit
        vm.prank(owner);
        engine.setDebtCeiling(1_000_000e18);
        vm.prank(bob);
        engine.deposit(49_900 * XMR);
        assertEq(engine.maxBorrow(bob), 150_000e18);
    }

    // ---------------------------------------------------------------- fuzz: interest

    /// @dev `healthFactor < 1`, `price < liquidationPrice`, `isLiquidatable` and `liquidate` are one rule; and
    ///      the rounded-up `liquidationThresholdBps` never calls a safe position liquidatable.
    function testFuzz_healthFactor_isTheLiquidationRule(uint96 collateral, uint96 amount, uint128 price, uint32 dt)
        public
    {
        collateral = uint96(bound(collateral, 1 * XMR, 1_000 * XMR));
        vm.prank(alice);
        engine.deposit(collateral);
        amount = uint96(bound(amount, 50e18, engine.maxBorrow(alice)));
        vm.prank(alice);
        engine.borrow(amount);
        vm.warp(START + bound(dt, 0, 20 * YEAR));
        price = uint128(bound(price, 1e15, 1_000e18));
        mockOracle.set(price, true);

        bool liquidatable = engine.isLiquidatable(alice);
        assertEq(engine.healthFactor(alice) < 1e18, liquidatable);
        assertEq(price < engine.liquidationPrice(alice), liquidatable);
        (uint256 c, uint256 d) = engine.position(alice);
        uint256 value = c * price / 1e12;
        assertEq(value * 10_000 < d * 15_000, liquidatable);
        if (!liquidatable) {
            assertLe(d * 10_000, value * engine.liquidationThresholdBps());
            vm.prank(liquidator);
            vm.expectRevert(ICdpEngine.PositionHealthy.selector);
            engine.liquidate(alice, 1e18);
        }
    }

    /// @dev `maxBorrow` is exact: that amount is accepted and one base unit more is refused, with interest
    ///      accrued, other debtors, a moved price and a moved ceiling.
    function testFuzz_maxBorrow_isExact(
        uint96 collateral,
        uint96 first,
        uint32 dt,
        uint128 price,
        uint96 ceiling,
        uint96 other
    ) public {
        _open(bob, 1_000 * XMR, bound(other, 50e18, 70_000e18));
        collateral = uint96(bound(collateral, 1, 2_000 * XMR));
        vm.startPrank(alice);
        engine.deposit(collateral);
        uint256 m0 = engine.maxBorrow(alice);
        if (m0 != 0) {
            try engine.borrow(bound(first, 1, m0)) {} catch {}
        }
        vm.stopPrank();
        vm.warp(START + bound(dt, 0, 5 * YEAR));
        mockOracle.set(bound(price, 10e18, 1_000e18), true);
        vm.prank(owner);
        engine.setDebtCeiling(bound(ceiling, 0, 1_000_000e18));

        uint256 m = engine.maxBorrow(alice);
        vm.startPrank(alice);
        vm.expectRevert();
        engine.borrow(m + 1);
        if (m == 0) {
            // nothing at all can be borrowed
            vm.expectRevert();
            engine.borrow(bound(first, 1, 1_000_000e18));
        } else {
            (, uint256 before_) = engine.position(alice);
            engine.borrow(m);
            (, uint256 after_) = engine.position(alice);
            assertGe(after_ - before_, m);
        }
        vm.stopPrank();
    }

    /// @dev Repaying never strands dust: a partial repayment leaves nothing or at least minDebt, credits no
    ///      more than was paid, and the whole debt can always be repaid to exactly zero.
    function testFuzz_repay_neverStrandsDust(uint96 amount, uint32 dt, uint96 pay, uint256 rate) public {
        rate = bound(rate, RAY, engine.MAX_BORROW_RATE_PER_SECOND());
        vm.prank(owner);
        engine.setBorrowRatePerSecond(rate);
        _open(alice, 100 * XMR, bound(amount, 50e18, 1_000e18));
        vm.warp(START + bound(dt, 0, 20 * YEAR));
        (, uint256 debt) = engine.position(alice);
        _buyOusd(alice, debt);
        uint256 paid = bound(pay, 1, debt);
        uint256 minDebt = engine.minDebt();
        uint256 index = engine.borrowIndex();

        vm.startPrank(alice);
        try engine.repay(alice, paid) {
            (, uint256 left) = engine.position(alice);
            assertTrue(left == 0 || left >= minDebt);
            assertGe(left, debt - paid);
            assertLe(left - (debt - paid), index / RAY + 1);
            if (paid == debt) assertEq(left, 0);
        } catch (bytes memory err) {
            assertEq(bytes4(err), ICdpEngine.BelowMinDebt.selector);
            assertLt(debt - paid, minDebt);
            assertGt(debt - paid, 0);
        }
        (, uint256 rest) = engine.position(alice);
        if (rest != 0) engine.repay(alice, type(uint256).max);
        assertEq(engine.normalisedDebtOf(alice), 0);
        assertEq(engine.totalNormalisedDebt(), 0);
        assertEq(engine.totalDebt(), 0);
        engine.withdraw(100 * XMR);
        vm.stopPrank();
    }

    /// @dev Path independence: accruing a period in one call or in up to eight calls gives debts that differ
    ///      by at most `4 * seconds / 1e27` of the debt (plus the rounding of the debt to a base unit).
    function testFuzz_accrual_pathIndependentWithinBound(uint32 total, uint256 seed, uint256 rate) public {
        rate = bound(rate, RAY, engine.MAX_BORROW_RATE_PER_SECOND());
        vm.prank(owner);
        engine.setBorrowRatePerSecond(rate);
        _openAlice();
        uint256 period = bound(total, 1, 30 * YEAR);

        uint256 snapshot = vm.snapshotState();
        vm.warp(START + period);
        engine.accrue();
        (, uint256 once) = engine.position(alice);
        vm.revertToState(snapshot);

        uint256 t = START;
        uint256 left = period;
        for (uint256 i = 0; i < 7 && left != 0; ++i) {
            seed = uint256(keccak256(abi.encode(seed)));
            uint256 step = bound(seed, 1, left);
            t += step;
            left -= step;
            vm.warp(t);
            engine.accrue();
        }
        vm.warp(START + period);
        engine.accrue();
        (, uint256 many) = engine.position(alice);

        uint256 larger = once > many ? once : many;
        assertApproxEqAbs(once, many, larger * 4 * period / 1e27 + 1);
    }

    /// @dev A debt only ever goes down through repay or liquidate: time, accruals, a rate change, interest
    ///      collection and other people's operations never reduce it.
    function testFuzz_debtNeverDecreases_withoutRepayment(uint32 dt1, uint32 dt2, uint256 rate, uint96 bobRepays)
        public
    {
        _openAlice();
        _open(bob, 100 * XMR, 1_000e18);
        uint256 t = START + bound(dt1, 0, 10 * YEAR);
        vm.warp(t);
        (, uint256 d0) = engine.position(alice);
        assertGe(d0, 700e18);
        uint256 index0 = engine.borrowIndex();

        engine.accrue();
        engine.collectInterest();
        rate = bound(rate, RAY, engine.MAX_BORROW_RATE_PER_SECOND());
        vm.prank(owner);
        engine.setBorrowRatePerSecond(rate);
        vm.prank(bob);
        engine.repay(bob, bound(bobRepays, 1, 900e18));
        vm.prank(bob);
        engine.deposit(XMR);
        (, uint256 d1) = engine.position(alice);
        assertEq(d1, d0); // same block: unchanged by anything others did
        assertEq(engine.borrowIndex(), index0);

        vm.warp(t + bound(dt2, 0, 10 * YEAR));
        (, uint256 d2) = engine.position(alice);
        assertGe(d2, d1);
        assertGe(engine.borrowIndex(), index0);
        engine.accrue();
        (, uint256 d3) = engine.position(alice);
        assertEq(d3, d2);
        assertEq(engine.normalisedDebtOf(alice), 700e18);
    }

    // ---------------------------------------------------------------- fuzz

    /// @dev Any borrow that succeeds leaves the position at or above the borrow ratio (by the library rule).
    function testFuzz_borrow_neverBelowBorrowRatio(uint96 collateral, uint96 amount, uint128 price) public {
        collateral = uint96(bound(collateral, 1, 100_000 * XMR));
        price = uint128(bound(price, 1e18, 1_000e18));
        amount = uint96(bound(amount, 1, 140_000e18));
        mockOracle.set(price, true);
        vm.startPrank(alice);
        engine.deposit(collateral);
        try engine.borrow(amount) {
            (uint256 c, uint256 d) = engine.position(alice);
            assertGe(c * price / 1e12 * 10_000, d * 20_000);
        } catch {}
        vm.stopPrank();
    }

    /// @dev Liquidation never gives more than the position holds and never more than repaid * (1 + bonus).
    function testFuzz_liquidate_boundedPayout(uint128 price, uint96 repayAmount) public {
        _openAlice();
        price = uint128(bound(price, 1e18, 105e18));
        mockOracle.set(price, true);
        repayAmount = uint96(bound(repayAmount, 1, engine.maxRepay(alice)));
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        (uint256 c0,) = engine.position(alice);
        uint256 before_ = oxmr.balanceOf(liquidator);
        vm.prank(liquidator);
        try engine.liquidate(alice, repayAmount) {
            uint256 got = oxmr.balanceOf(liquidator) - before_;
            assertLe(got, c0);
            uint256 paid = 700e18 - ousd.balanceOf(liquidator);
            assertLe(got * price / 1e12 * 10_000, paid * 11_000);
        } catch {}
    }
}
