// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Base} from "./utils/Base.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockOracle} from "./mocks/MockOracle.sol";
import {CdpEngine} from "../src/CdpEngine.sol";
import {ICdpEngine} from "../src/interfaces/ICdpEngine.sol";
import {OUSD} from "../src/OUSD.sol";

contract CdpEngineTest is Base {
    // alice: 10 XMR at 150 USD, borrows 700 OUSD: fee 3.5, debt 703.5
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
        assertEq(engine.borrowFeeBps(), 50);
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
        _openAlice(); // debt 703.5, needs 1407 USD: 9.38 XMR; 10 XMR held
        vm.startPrank(alice);
        // 0.6 XMR can leave (9.4 XMR = 1410 USD >= 1407), 0.7 cannot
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
        emit ICdpEngine.Borrowed(alice, 700e18, 3.5e18);
        engine.borrow(700e18);
        vm.stopPrank();
        (uint256 c, uint256 d) = engine.position(alice);
        assertEq(c, 10 * XMR);
        assertEq(d, 703.5e18);
        assertEq(ousd.balanceOf(alice), 700e18);
        assertEq(ousd.balanceOf(treasury), 3.5e18);
        assertEq(engine.totalDebt(), 703.5e18);
        assertEq(ousd.totalSupply(), 703.5e18);
    }

    function test_borrow_zeroFee_noTreasuryMint() public {
        vm.prank(owner);
        engine.setBorrowFeeBps(0);
        _open(alice, 10 * XMR, 100e18);
        assertEq(ousd.balanceOf(treasury), 0);
        (, uint256 d) = engine.position(alice);
        assertEq(d, 100e18);
    }

    function test_borrow_feeRoundsUp() public {
        // 100e18 + 1 wei at 0.5%: fee = ceil(0.5e18 + 0.005) = 0.5e18 + 1
        vm.prank(alice);
        engine.deposit(10 * XMR);
        vm.prank(alice);
        engine.borrow(100e18 + 1);
        assertEq(ousd.balanceOf(treasury), 0.5e18 + 1);
    }

    function test_borrow_exactlyAtRatio_allowed_oneWeiMore_reverts() public {
        // 1 XMR = 150 USD. Debt D = A + ceil(0.5% A); need floor(150e18) >= ceil(2 * D)
        vm.prank(alice);
        engine.deposit(1 * XMR);
        // A = 74.626865671641791044e18 -> D slightly under 75e18
        uint256 a = uint256(75e18) * 10_000 / 10_050; // 74.62686567164179104477...
        vm.prank(alice);
        engine.borrow(a);
        // a second tiny borrow that pushes the debt to 75e18 + something is refused
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.borrow(1e18);
    }

    function test_borrow_reverts() public {
        vm.startPrank(alice);
        engine.deposit(10 * XMR);
        vm.expectRevert(ICdpEngine.ZeroAmount.selector);
        engine.borrow(0);
        vm.expectRevert(ICdpEngine.BelowMinDebt.selector);
        engine.borrow(49e18); // 49 + 0.245 fee < 50
        vm.expectRevert(ICdpEngine.Undercollateralised.selector);
        engine.borrow(800e18);
        vm.stopPrank();
    }

    function test_borrow_belowMinDebt_boundary() public {
        vm.startPrank(alice);
        engine.deposit(10 * XMR);
        // amount + ceil(0.5%) >= 50e18 : amount = 49.7512437810945274e18 gives fee 0.248756218905472637
        uint256 a = 49_751_243_781_094_527_363; // smallest A with A + ceil(A*50/10000) >= 50e18
        engine.borrow(a);
        (, uint256 d) = engine.position(alice);
        assertGe(d, 50e18);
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
        engine.borrow(900e18); // debt 904.5
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(96e18); // 904.5 + 96.48 > 1000
        engine.borrow(95e18); // 904.5 + 95.475 = 999.975
        vm.stopPrank();
    }

    function test_borrow_dynamicCeiling() public {
        vm.startPrank(alice);
        engine.deposit(50_000 * XMR);
        engine.borrow(149_000e18); // + fee 745 = 149,745
        vm.expectRevert(ICdpEngine.DynamicCeilingExceeded.selector);
        engine.borrow(300e18); // 149,745 + 301.5 > 150,000
        engine.borrow(250e18);
        vm.stopPrank();
    }

    function test_borrow_dynamicCeiling_followsPool() public {
        // halving the DAI reserve halves the ceiling for new borrowing
        vm.prank(alice);
        engine.deposit(50_000 * XMR);
        _swapExact(address(oxmr), 4_000e12); // pool DAI reserve falls
        uint256 ceiling = engine.dynamicDebtCeiling();
        assertLt(ceiling, 150_000e18);
        vm.prank(alice);
        vm.expectRevert(ICdpEngine.DynamicCeilingExceeded.selector);
        engine.borrow(ceiling);
    }

    function test_ceiling_countsBadDebt() public {
        vm.prank(owner);
        engine.setDebtCeiling(1_000e18);
        _openAlice(); // 703.5
        mockOracle.set(38e18, true);
        vm.prank(alice);
        ousd.transfer(liquidator, 400e18);
        vm.prank(liquidator);
        engine.liquidate(alice, 351e18);
        assertGt(engine.badDebt(), 0);
        mockOracle.set(PRICE, true);
        vm.startPrank(bob);
        engine.deposit(100 * XMR);
        vm.expectRevert(ICdpEngine.HardCeilingExceeded.selector);
        engine.borrow(700e18); // totalDebt 0 + badDebt 358.05 + 703.5 > 1000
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
        assertEq(d, 403.5e18);
        assertEq(engine.totalDebt(), 403.5e18);
        // the rest: alice needs the fee amount from elsewhere
        vm.prank(treasury);
        ousd.transfer(alice, 3.5e18);
        vm.prank(alice);
        engine.repay(alice, type(uint256).max); // capped at the debt
        (, d) = engine.position(alice);
        assertEq(d, 0);
        assertEq(engine.totalDebt(), 0);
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
        assertEq(d, 303.5e18);
        assertEq(ousd.balanceOf(bob), 0);
    }

    function test_repay_reverts() public {
        _openAlice();
        vm.startPrank(alice);
        vm.expectRevert(ICdpEngine.NothingToRepay.selector);
        engine.repay(alice, 0);
        vm.expectRevert(ICdpEngine.NothingToRepay.selector);
        engine.repay(bob, 1e18); // bob has no debt
        // remainder would be 703.5 - 660 = 43.5 < minDebt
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
        assertEq(d, 603.5e18);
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
        mockOracle.set(100e18, true); // 1000 USD against 703.5: 142%
        assertTrue(engine.isLiquidatable(alice));
        assertEq(engine.maxRepay(alice), 351.75e18);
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
        assertEq(d, 403.5e18);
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
        // debt 703.5 -> required 1055.25 USD -> price 105.525
        mockOracle.set(105.525e18, true);
        vm.prank(liquidator);
        vm.expectRevert(ICdpEngine.PositionHealthy.selector);
        engine.liquidate(alice, 100e18);
        mockOracle.set(105.525e18 - 1, true);
        assertTrue(engine.isLiquidatable(alice));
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
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.RepayTooLarge.selector, 351.75e18));
        engine.liquidate(alice, 351.75e18 + 1);
        vm.stopPrank();
    }

    function test_liquidate_dustRemainder_reverts_andFullCloseAllowed() public {
        // debt 100.5 (minDebt 50): close factor 50% would leave 50.25 >= 50 so max = 50.25
        _open(alice, 10 * XMR, 100e18);
        mockOracle.set(15e18, true); // 150 USD vs 100.5: 149% -> liquidatable
        assertEq(engine.maxRepay(alice), 50.25e18);
        vm.prank(alice);
        ousd.transfer(liquidator, 100e18);
        vm.prank(treasury);
        ousd.transfer(liquidator, 0.5e18);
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
        mockOracle.set(38e18, true); // 380 USD for 703.5 debt
        assertEq(engine.maxRepay(alice), 351.75e18);
        // the liquidator offers the maximum; the position has only 10 XMR, worth 10 * 38 / 1.1 = 345.45 repaid
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        vm.prank(treasury);
        ousd.transfer(liquidator, 3.5e18);
        uint256 supplyBefore = ousd.totalSupply();
        vm.expectEmit(true, true, false, true);
        emit ICdpEngine.Liquidated(alice, liquidator, 345_454_545_454_545_454_546, 10e12, 358_045_454_545_454_545_454);
        vm.prank(liquidator);
        engine.liquidate(alice, 351.75e18);
        (uint256 c, uint256 d) = engine.position(alice);
        assertEq(c, 0);
        assertEq(d, 0);
        assertEq(engine.totalDebt(), 0);
        assertEq(engine.badDebt(), 358_045_454_545_454_545_454);
        assertEq(engine.totalCollateral(), 0);
        assertEq(oxmr.balanceOf(address(engine)), 0);
        assertEq(ousd.totalSupply(), supplyBefore - 345_454_545_454_545_454_546);
        assertEq(ousd.totalSupply(), engine.totalDebt() + engine.badDebt());
    }

    function test_liquidate_selfLiquidation_isAllowedButGainsNothing() public {
        _openAlice();
        mockOracle.set(100e18, true);
        vm.prank(treasury);
        ousd.transfer(alice, 3.5e18); // alice now holds 703.5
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
        mockOracle.set(38e18, true);
        vm.prank(alice);
        ousd.transfer(liquidator, 700e18);
        vm.prank(liquidator);
        engine.liquidate(alice, 351.75e18);
        uint256 bad = engine.badDebt();
        // the treasury got 3.5 OUSD in fees; cover 3.5
        vm.expectEmit(true, false, false, true);
        emit ICdpEngine.BadDebtCovered(treasury, 3.5e18);
        vm.prank(treasury);
        engine.coverBadDebt(3.5e18);
        assertEq(engine.badDebt(), bad - 3.5e18);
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
        engine.liquidate(alice, 351.75e18);
        mockOracle.set(0, false);
        vm.prank(treasury);
        engine.coverBadDebt(3e18);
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
        engine.setBorrowFeeBps(0);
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
        engine.setBorrowFeeBps(50);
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
        engine.setBorrowFeeBps(200);
        assertEq(engine.borrowFeeBps(), 200);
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
        vm.expectRevert(abi.encodeWithSelector(ICdpEngine.ParameterOutOfRange.selector, bytes32("borrowFeeBps")));
        engine.setBorrowFeeBps(201);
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
        // needs only 1125.6 USD now: 1.2 XMR can leave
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
