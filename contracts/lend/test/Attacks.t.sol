// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IMorpho, Market} from "../src/morpho-blue/interfaces/IMorpho.sol";
import {MathLib} from "../src/morpho-blue/libraries/MathLib.sol";
import {Base, IMintable} from "./utils/Base.sol";

/// @dev Takes a flash loan and gives it back (or not).
contract FlashBorrower {
    using SafeERC20 for IERC20;

    IMorpho internal immutable MORPHO;
    bool public repay = true;
    uint256 public seenBalance;

    constructor(IMorpho morpho_) {
        MORPHO = morpho_;
    }

    function setRepay(bool on) external {
        repay = on;
    }

    function go(address token, uint256 assets) external {
        MORPHO.flashLoan(token, assets, abi.encode(token));
    }

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        address token = abi.decode(data, (address));
        seenBalance = IERC20(token).balanceOf(address(this));
        if (repay) IERC20(token).forceApprove(address(MORPHO), assets);
    }
}

/// @notice The known attack classes on lending markets, written as attacks against this deployment.
contract AttacksTest is Base {
    using MathLib for uint256;

    address internal attacker = makeAddr("attacker");
    address internal victim = makeAddr("victim");

    /// The Compound-v2 "empty market" attack: be the first depositor with one unit, donate a large amount
    /// to the pool so that one share is worth a fortune, and let the next depositor's shares round to zero.
    /// Here the pool's token balance plays no part in the share price, so the donation is simply lost by the
    /// attacker and the victim's deposit is intact.
    function test_firstDepositorDonation_doesNotStealFromTheNextDepositor() public {
        for (uint256 i; i < MARKETS; ++i) {
            uint256 u = units[i];
            _supply(i, attacker, 1);
            IMintable(loanTokens[i]).mint(attacker, 10_000 * u);
            vm.startPrank(attacker);
            SafeERC20.safeTransfer(IERC20(loanTokens[i]), address(morpho), 10_000 * u);
            vm.stopPrank();

            // The donation changed nothing in the books.
            Market memory m = morpho.market(ids[i]);
            assertEq(m.totalSupplyAssets, 1);
            assertEq(m.totalSupplyShares, 1e6);

            uint256 shares = _supply(i, victim, 5000 * u);
            assertEq(shares, 5000 * u * 1e6, "victim gets full-precision shares");
            assertEq(_supplied(i, victim), 5000 * u);

            // The attacker can take out the one unit and nothing else.
            vm.startPrank(attacker);
            vm.expectRevert();
            morpho.withdraw(mkts[i], 2, 0, attacker, attacker);
            morpho.withdraw(mkts[i], 1, 0, attacker, attacker);
            vm.stopPrank();
            assertEq(_bal(loanTokens[i], attacker), 1);

            vm.prank(victim);
            (uint256 out,) = morpho.withdraw(mkts[i], 0, shares, victim, victim);
            assertEq(out, 5000 * u);
            assertEq(_bal(loanTokens[i], address(morpho)), 10_000 * u, "the donation stays behind, owned by nobody");
        }
    }

    function testFuzz_firstDepositorDonation(uint256 marketSeed, uint256 first, uint256 donation, uint256 deposit)
        public
    {
        uint256 i = marketSeed % MARKETS;
        first = bound(first, 1, 1000 * units[i]);
        donation = bound(donation, 0, 1e12 * units[i]);
        deposit = bound(deposit, 1, 1e9 * units[i]);

        _supply(i, attacker, first);
        IMintable(loanTokens[i]).mint(attacker, donation);
        vm.startPrank(attacker);
        SafeERC20.safeTransfer(IERC20(loanTokens[i]), address(morpho), donation);
        vm.stopPrank();
        uint256 victimShares = _supply(i, victim, deposit);

        // The attacker cannot take more than was supplied, and the victim gets the deposit back in full.
        uint256 attackerShares = morpho.position(ids[i], attacker).supplyShares;
        vm.prank(attacker);
        (uint256 attackerOut,) = morpho.withdraw(mkts[i], 0, attackerShares, attacker, attacker);
        assertLe(attackerOut, first);
        vm.prank(victim);
        (uint256 victimOut,) = morpho.withdraw(mkts[i], 0, victimShares, victim, victim);
        assertEq(victimOut, deposit);
    }

    /// The other way to inflate the share price without a donation: be the only supplier of a dust amount,
    /// borrow it yourself and let interest pile up for years at 100% utilisation. The virtual shares keep the
    /// price low enough that the next depositor loses at most one base unit to rounding.
    function testFuzz_shareInflationThroughInterest_costsTheNextDepositorAtMostOneUnit(
        uint256 marketSeed,
        uint256 dust,
        uint256 elapsed,
        uint256 deposit
    ) public {
        uint256 i = marketSeed % MARKETS;
        dust = bound(dust, 1, 1000);
        elapsed = bound(elapsed, 1 days, 10 * 365 days);
        deposit = bound(deposit, units[i] / 100, 1e9 * units[i]);

        _supply(i, attacker, dust);
        _supplyCollateral(i, attacker, 10 * XMR);
        _borrow(i, attacker, dust);
        skip(elapsed);
        morpho.accrueInterest(mkts[i]);

        uint256 victimShares = _supply(i, victim, deposit);
        assertGe(_supplied(i, victim) + 1, deposit, "at most one base unit lost to rounding");

        // Once the attacker has repaid, the victim can really withdraw that much.
        uint256 debt = _debt(i, attacker);
        uint256 borrowShares = morpho.position(ids[i], attacker).borrowShares;
        _fund(loanTokens[i], attacker, address(morpho), debt);
        vm.prank(attacker);
        morpho.repay(mkts[i], 0, borrowShares, attacker, "");
        vm.prank(victim);
        (uint256 out,) = morpho.withdraw(mkts[i], 0, victimShares, victim, victim);
        assertGe(out + 1, deposit);
    }

    /// The real risk of this market, shown plainly. If the price source can be pushed up (a thin pool behind
    /// a TWAP), an attacker deposits OXMR at the inflated price, borrows against it and walks away; when the
    /// price returns, suppliers are left with collateral worth less than the debt. Nothing in the market
    /// stops this: the only defences are the oracle's own checks and how little is supplied.
    /// The loss can never exceed what was supplied to that one market.
    function test_oraclePump_losesSupplierFundsUpToTheMarketLiquidity() public {
        uint256 i = USDC;
        uint256 u = units[i];
        _supply(i, lender, 50_000 * u);

        xmrUsd.set(PRICE * 10, true); // the manipulated price: 1500 USD instead of 150
        _supplyCollateral(i, attacker, 50 * XMR); // really worth 7 500
        _borrow(i, attacker, 50_000 * u); // 66.7% of 75 000: everything there is
        vm.prank(attacker);
        vm.expectRevert(bytes("insufficient liquidity"));
        morpho.borrow(mkts[i], 1, 0, attacker, attacker);

        xmrUsd.set(PRICE, true); // price returns
        assertFalse(_isHealthy(i, attacker));
        assertEq(_bal(loanTokens[i], attacker), 50_000 * u);

        // Liquidators recover what the collateral is worth minus their bonus; the rest is the suppliers' loss.
        _fund(loanTokens[i], liquidator, address(morpho), 50_000 * u);
        vm.prank(liquidator);
        (, uint256 repaid) = morpho.liquidate(mkts[i], attacker, 50 * XMR, 0, "");
        assertApproxEqAbs(repaid, (7500 * u).wDivUp(_lif(LLTV)), 1);
        assertApproxEqAbs(_supplied(i, lender), repaid, 1);
        assertLt(_supplied(i, lender), 7000 * u, "suppliers keep under 14% of their money");

        // The other markets hold other tokens and are untouched by this position.
        assertEq(morpho.market(ids[DAI]).totalBorrowAssets, 0);
    }

    /// Flash loans are free and can use every token the contract holds (liquidity and collateral of all
    /// markets). They are safe for the market because the amount must be back before the call returns.
    function test_flashLoanIsFreeAndMustBeRepaid() public {
        _supply(USDC, lender, 1000 * units[USDC]);
        _supplyCollateral(USDC, borrower, 10 * XMR);
        FlashBorrower fb = new FlashBorrower(morpho);

        fb.go(loanTokens[USDC], 1000 * units[USDC]);
        assertEq(fb.seenBalance(), 1000 * units[USDC]);
        assertEq(_bal(loanTokens[USDC], address(morpho)), 1000 * units[USDC]);
        fb.go(address(oxmr), 10 * XMR);
        assertEq(oxmr.balanceOf(address(morpho)), 10 * XMR);

        fb.setRepay(false);
        vm.expectRevert(bytes("transferFrom reverted"));
        fb.go(loanTokens[USDC], 1000 * units[USDC]);
        vm.expectRevert(bytes("zero assets"));
        fb.go(loanTokens[USDC], 0);
    }
}
