// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams, Position, Authorization} from "../src/morpho-blue/interfaces/IMorpho.sol";
import {MathLib} from "../src/morpho-blue/libraries/MathLib.sol";
import {AUTHORIZATION_TYPEHASH} from "../src/morpho-blue/libraries/ConstantsLib.sol";
import {OracleAdapter} from "../src/OracleAdapter.sol";
import {LendRouter} from "../src/LendRouter.sol";
import {MockToken} from "./mocks/MockToken.sol";
import {Base, IMintable} from "./utils/Base.sol";

contract LendRouterTest is Base {
    using MathLib for uint256;

    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    address internal alice;
    uint256 internal aliceKey;

    LendRouter.Permit internal noPermit;
    LendRouter.AuthorizationSig internal noAuth;

    function setUp() public override {
        super.setUp();
        (alice, aliceKey) = makeAddrAndKey("alice");
        for (uint256 i; i < MARKETS; ++i) {
            _supply(i, lender, 100_000 * units[i]);
        }
    }

    /* signing helpers */

    function _permit(address token, uint256 value, uint256 deadline)
        internal
        view
        returns (LendRouter.Permit memory p)
    {
        MockToken t = MockToken(token);
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, alice, address(router), value, t.nonces(alice), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", t.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aliceKey, digest);
        p = LendRouter.Permit(value, deadline, v, r, s);
    }

    function _authSig(uint256 deadline) internal view returns (LendRouter.AuthorizationSig memory a) {
        Authorization memory authz = Authorization(alice, address(router), true, morpho.nonce(alice), deadline);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01", morpho.DOMAIN_SEPARATOR(), keccak256(abi.encode(AUTHORIZATION_TYPEHASH, authz))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aliceKey, digest);
        a = LendRouter.AuthorizationSig(deadline, v, r, s);
    }

    function _authorise(address who) internal {
        vm.prank(who);
        morpho.setAuthorization(address(router), true);
    }

    /// Alice locks `collateral` and borrows `assets` through the router (allowance + on-chain authorisation).
    function _open(uint256 i, uint256 collateral, uint256 assets) internal {
        if (!morpho.isAuthorized(alice, address(router))) _authorise(alice);
        _fund(address(oxmr), alice, address(router), collateral);
        vm.prank(alice);
        router.supplyCollateralAndBorrow(mkts[i], collateral, assets, alice, noPermit, noAuth);
    }

    function _assertRouterEmpty() internal view {
        assertEq(oxmr.balanceOf(address(router)), 0);
        for (uint256 i; i < MARKETS; ++i) {
            assertEq(_bal(loanTokens[i], address(router)), 0);
            assertEq(IERC20(loanTokens[i]).allowance(address(router), address(morpho)), 0);
        }
        assertEq(oxmr.allowance(address(router), address(morpho)), 0);
    }

    /* constructor */

    function test_constructor() public {
        assertEq(address(router.morpho()), address(morpho));
        assertEq(router.borrowLtv(), BORROW_LTV);

        vm.expectRevert(LendRouter.ZeroAddress.selector);
        new LendRouter(IMorpho(address(0)), BORROW_LTV);
        vm.expectRevert(LendRouter.InvalidBorrowLtv.selector);
        new LendRouter(morpho, 0.01e18 - 1);
        vm.expectRevert(LendRouter.InvalidBorrowLtv.selector);
        new LendRouter(morpho, 0.9e18 + 1);
        new LendRouter(morpho, 0.01e18);
        new LendRouter(morpho, 0.9e18);
    }

    /* supply */

    function test_supply_withAllowance_everyToken() public {
        for (uint256 i; i < MARKETS; ++i) {
            // Twice in a row: the second call exercises the USDT allowance reset.
            for (uint256 n = 1; n <= 2; ++n) {
                _fund(loanTokens[i], alice, address(router), 500 * units[i]);
                vm.prank(alice);
                uint256 shares = router.supply(mkts[i], 500 * units[i], noPermit);
                assertEq(shares, 500 * units[i] * 1e6);
                assertEq(_supplied(i, alice), n * 500 * units[i]);
            }
            assertEq(_bal(loanTokens[i], alice), 0);
        }
        _assertRouterEmpty();
    }

    function test_supply_withPermit_inOneTransaction() public {
        for (uint256 i; i < 2; ++i) {
            // DAI and USDC mocks have ERC-2612 permit; mainnet USDT has none.
            IMintable(loanTokens[i]).mint(alice, 500 * units[i]);
            LendRouter.Permit memory p = _permit(loanTokens[i], 500 * units[i], block.timestamp + 1 hours);
            vm.prank(alice);
            router.supply(mkts[i], 500 * units[i], p);
            assertEq(_supplied(i, alice), 500 * units[i]);
        }
        _assertRouterEmpty();
    }

    /// Someone copies the permit from the mempool and submits it first: the router call still goes through.
    function test_supply_survivesAFrontRunPermit() public {
        IMintable(loanTokens[USDC]).mint(alice, 500e6);
        LendRouter.Permit memory p = _permit(loanTokens[USDC], 500e6, block.timestamp + 1 hours);
        vm.prank(stranger);
        MockToken(loanTokens[USDC]).permit(alice, address(router), p.value, p.deadline, p.v, p.r, p.s);

        vm.prank(alice);
        router.supply(mkts[USDC], 500e6, p);
        assertEq(_supplied(USDC, alice), 500e6);
    }

    function test_supply_revertsWithoutAllowanceOrOnZero() public {
        IMintable(loanTokens[DAI]).mint(alice, 1e18);
        vm.startPrank(alice);
        vm.expectRevert();
        router.supply(mkts[DAI], 1e18, noPermit);
        vm.expectRevert(LendRouter.NothingToDo.selector);
        router.supply(mkts[DAI], 0, noPermit);
        vm.stopPrank();
    }

    /* supply collateral and borrow */

    /// A new user holding only OXMR opens a loan with two signatures and one transaction.
    function test_openPosition_oneTransaction_withPermitAndAuthorisationSignature() public {
        for (uint256 i; i < MARKETS; ++i) {
            oxmr.mint(alice, 10 * XMR);
            LendRouter.Permit memory p = _permit(address(oxmr), 10 * XMR, block.timestamp + 1 hours);
            LendRouter.AuthorizationSig memory a =
                i == 0 ? _authSig(block.timestamp + 1 hours) : LendRouter.AuthorizationSig(0, 0, 0, 0);

            vm.prank(alice);
            router.supplyCollateralAndBorrow(mkts[i], 10 * XMR, 750 * units[i], alice, p, a);

            assertTrue(morpho.isAuthorized(alice, address(router)));
            assertEq(morpho.position(ids[i], alice).collateral, 10 * XMR);
            assertEq(_debt(i, alice), 750 * units[i]);
            assertEq(_bal(loanTokens[i], alice), 750 * units[i]);
        }
        assertEq(oxmr.balanceOf(alice), 0);
        _assertRouterEmpty();
    }

    /// 10 XMR at 150 USD: the router lends 750 (50%) and refuses 750.000001, although the market itself
    /// would go to 1000.5.
    function test_borrow_limitedToBorrowLtv() public {
        for (uint256 i; i < MARKETS; ++i) {
            uint256 limit = _value(i, 10 * XMR, PRICE).wMulDown(BORROW_LTV);
            assertEq(limit, 750 * units[i]);
            _authorise(alice);
            _fund(address(oxmr), alice, address(router), 20 * XMR);

            vm.startPrank(alice);
            vm.expectRevert(abi.encodeWithSelector(LendRouter.AboveBorrowLtv.selector, limit + 1, limit));
            router.supplyCollateralAndBorrow(mkts[i], 10 * XMR, limit + 1, alice, noPermit, noAuth);

            router.supplyCollateralAndBorrow(mkts[i], 10 * XMR, limit, alice, noPermit, noAuth);
            assertEq(_debt(i, alice), limit);

            // Nothing more without more collateral; more collateral buys more room.
            vm.expectRevert();
            router.supplyCollateralAndBorrow(mkts[i], 0, 1, alice, noPermit, noAuth);
            router.supplyCollateralAndBorrow(mkts[i], 10 * XMR, limit, alice, noPermit, noAuth);
            assertEq(_debt(i, alice), 2 * limit);
            morpho.setAuthorization(address(router), false);
            vm.stopPrank();
        }
        _assertRouterEmpty();
    }

    function test_borrow_needsAuthorisation_collateralOnlyDoesNot() public {
        _fund(address(oxmr), alice, address(router), 10 * XMR);
        vm.startPrank(alice);
        vm.expectRevert(bytes("unauthorized"));
        router.supplyCollateralAndBorrow(mkts[DAI], 10 * XMR, 100e18, alice, noPermit, noAuth);

        router.supplyCollateralAndBorrow(mkts[DAI], 10 * XMR, 0, alice, noPermit, noAuth);
        vm.stopPrank();
        assertEq(morpho.position(ids[DAI], alice).collateral, 10 * XMR);

        // A signature that is not Alice's does not authorise anything.
        LendRouter.AuthorizationSig memory bad = _authSig(block.timestamp + 1 hours);
        bad.s = bytes32(uint256(bad.s) ^ 1);
        vm.prank(alice);
        vm.expectRevert(bytes("unauthorized"));
        router.supplyCollateralAndBorrow(mkts[DAI], 0, 100e18, alice, noPermit, bad);
    }

    function test_borrow_sendsToReceiver() public {
        _authorise(alice);
        _fund(address(oxmr), alice, address(router), 10 * XMR);
        vm.prank(alice);
        router.supplyCollateralAndBorrow(mkts[USDT], 10 * XMR, 100e6, stranger, noPermit, noAuth);
        assertEq(_bal(loanTokens[USDT], stranger), 100e6);
        assertEq(_debt(USDT, alice), 100e6);
    }

    function test_nothingToDo() public {
        vm.startPrank(alice);
        vm.expectRevert(LendRouter.NothingToDo.selector);
        router.supplyCollateralAndBorrow(mkts[DAI], 0, 0, alice, noPermit, noAuth);
        vm.expectRevert(LendRouter.NothingToDo.selector);
        router.repayAndWithdrawCollateral(mkts[DAI], 0, 0, alice, noPermit, noAuth);
        vm.stopPrank();
    }

    function test_oracleInvalid_borrowReverts_repayAndAddCollateralWork() public {
        _open(DAI, 10 * XMR, 500e18);
        xmrUsd.set(0, false);

        _fund(address(oxmr), alice, address(router), 2 * XMR);
        vm.startPrank(alice);
        vm.expectRevert(OracleAdapter.OracleInvalid.selector);
        router.supplyCollateralAndBorrow(mkts[DAI], XMR, 1e18, alice, noPermit, noAuth);
        router.supplyCollateralAndBorrow(mkts[DAI], XMR, 0, alice, noPermit, noAuth);
        vm.expectRevert(OracleAdapter.OracleInvalid.selector);
        router.repayAndWithdrawCollateral(mkts[DAI], 0, XMR, alice, noPermit, noAuth);
        vm.stopPrank();

        _approve(loanTokens[DAI], alice, address(router), 500e18);
        vm.prank(alice);
        router.repayAndWithdrawCollateral(mkts[DAI], type(uint256).max, type(uint256).max, alice, noPermit, noAuth);
        assertEq(morpho.position(ids[DAI], alice).collateral, 0);
        assertEq(oxmr.balanceOf(alice), 12 * XMR);
    }

    /* repay and withdraw collateral */

    /// After a month of interest: "repay everything and give me my XMR back" in one transaction, exact to the unit.
    function test_closePosition_oneTransaction_noDust() public {
        for (uint256 i; i < MARKETS; ++i) {
            _open(i, 10 * XMR, 750 * units[i]);
        }
        skip(30 days);

        for (uint256 i; i < MARKETS; ++i) {
            uint256 debt = _debt(i, alice);
            assertGt(debt, 750 * units[i]);
            IMintable(loanTokens[i]).mint(alice, 100 * units[i]);
            _approve(loanTokens[i], alice, address(router), type(uint256).max);
            uint256 before = _bal(loanTokens[i], alice);

            vm.prank(alice);
            (uint256 repaid, uint256 withdrawn) = router.repayAndWithdrawCollateral(
                mkts[i], type(uint256).max, type(uint256).max, alice, noPermit, noAuth
            );

            assertEq(repaid, debt);
            assertEq(withdrawn, 10 * XMR);
            assertEq(before - _bal(loanTokens[i], alice), debt);
            Position memory p = morpho.position(ids[i], alice);
            assertEq(p.borrowShares, 0);
            assertEq(p.collateral, 0);
            assertEq(oxmr.balanceOf(alice), (i + 1) * 10 * XMR);
            _approve(loanTokens[i], alice, address(router), 0);
        }
        _assertRouterEmpty();
    }

    function test_repayAll_withPermit() public {
        _open(USDC, 10 * XMR, 750e6);
        skip(7 days);
        uint256 debt = _debt(USDC, alice);
        IMintable(loanTokens[USDC]).mint(alice, 10e6);
        // The exact debt is not known when signing: the permit covers a little more.
        LendRouter.Permit memory p = _permit(loanTokens[USDC], 760e6, block.timestamp + 1 hours);

        vm.prank(alice);
        (uint256 repaid,) = router.repayAndWithdrawCollateral(mkts[USDC], type(uint256).max, 0, alice, p, noAuth);
        assertEq(repaid, debt);
        assertEq(_debt(USDC, alice), 0);
        assertEq(morpho.position(ids[USDC], alice).collateral, 10 * XMR);
        assertEq(_bal(loanTokens[USDC], address(router)), 0);
    }

    function test_partialRepay_thenWithdrawOnlyWhatKeepsTheBorrowLimit() public {
        for (uint256 i; i < MARKETS; ++i) {
            _open(i, 10 * XMR, 750 * units[i]);
            _approve(loanTokens[i], alice, address(router), 450 * units[i]);

            // Repay 450 -> 300 of debt needs 300 / 0.5 / 150 = 4 XMR; 6 can leave, not 6.000000000001.
            vm.startPrank(alice);
            vm.expectRevert(
                abi.encodeWithSelector(
                    LendRouter.AboveBorrowLtv.selector,
                    300 * units[i],
                    _value(i, 4 * XMR - 1, PRICE).wMulDown(BORROW_LTV)
                )
            );
            router.repayAndWithdrawCollateral(mkts[i], 450 * units[i], 6 * XMR + 1, alice, noPermit, noAuth);

            (uint256 repaid, uint256 withdrawn) =
                router.repayAndWithdrawCollateral(mkts[i], 450 * units[i], 6 * XMR, stranger, noPermit, noAuth);
            vm.stopPrank();

            assertEq(repaid, 450 * units[i]);
            assertEq(withdrawn, 6 * XMR);
            assertEq(_debt(i, alice), 300 * units[i]);
            assertEq(morpho.position(ids[i], alice).collateral, 4 * XMR);
            assertEq(oxmr.balanceOf(stranger), (i + 1) * 6 * XMR);
        }
        _assertRouterEmpty();
    }

    function test_withdrawAllCollateral_withoutDebt_andRepayAllWithoutDebt() public {
        _open(DAI, 10 * XMR, 0);
        vm.startPrank(alice);
        // Nothing owed: "repay all" is a no-op and takes no tokens.
        (uint256 repaid, uint256 withdrawn) =
            router.repayAndWithdrawCollateral(mkts[DAI], type(uint256).max, 0, alice, noPermit, noAuth);
        assertEq(repaid, 0);
        assertEq(withdrawn, 0);

        (, withdrawn) = router.repayAndWithdrawCollateral(mkts[DAI], 0, type(uint256).max, alice, noPermit, noAuth);
        vm.stopPrank();
        assertEq(withdrawn, 10 * XMR);
        assertEq(oxmr.balanceOf(alice), 10 * XMR);
    }

    function test_withdrawCollateral_needsAuthorisation() public {
        _fund(address(oxmr), alice, address(router), 10 * XMR);
        vm.startPrank(alice);
        router.supplyCollateralAndBorrow(mkts[DAI], 10 * XMR, 0, alice, noPermit, noAuth);
        vm.expectRevert(bytes("unauthorized"));
        router.repayAndWithdrawCollateral(mkts[DAI], 0, XMR, alice, noPermit, noAuth);

        // The signature variant authorises and withdraws in the same transaction.
        router.repayAndWithdrawCollateral(mkts[DAI], 0, XMR, alice, noPermit, _authSig(block.timestamp + 1));
        vm.stopPrank();
        assertEq(oxmr.balanceOf(alice), XMR);
    }

    /// Alice has authorised the router. Nobody else can use that: every router call acts on the caller's
    /// own position.
    function test_routerOnlyEverActsForTheCaller() public {
        _open(DAI, 10 * XMR, 500e18);
        Position memory beforeP = morpho.position(ids[DAI], alice);

        _authorise(stranger);
        vm.startPrank(stranger);
        vm.expectRevert(bytes("insufficient collateral"));
        router.supplyCollateralAndBorrow(mkts[DAI], 0, 1e18, stranger, noPermit, noAuth);
        (uint256 repaid, uint256 withdrawn) = router.repayAndWithdrawCollateral(
            mkts[DAI], type(uint256).max, type(uint256).max, stranger, noPermit, noAuth
        );
        vm.stopPrank();

        assertEq(repaid, 0);
        assertEq(withdrawn, 0);
        assertEq(oxmr.balanceOf(stranger), 0);
        Position memory afterP = morpho.position(ids[DAI], alice);
        assertEq(afterP.collateral, beforeP.collateral);
        assertEq(afterP.borrowShares, beforeP.borrowShares);
    }

    /// Asking to repay more than is owed (for example because someone repaid a little first) repays exactly
    /// the debt instead of failing.
    function test_repayMoreThanOwed_repaysExactlyTheDebt() public {
        for (uint256 i; i < MARKETS; ++i) {
            _open(i, 10 * XMR, 750 * units[i]);
            // A stranger repays one unit for Alice just before her transaction.
            _fund(loanTokens[i], stranger, address(morpho), 1);
            vm.prank(stranger);
            morpho.repay(mkts[i], 1, 0, alice, "");

            _approve(loanTokens[i], alice, address(router), 750 * units[i]);
            vm.prank(alice);
            (uint256 repaid,) = router.repayAndWithdrawCollateral(mkts[i], 750 * units[i], 0, alice, noPermit, noAuth);
            assertEq(repaid, 750 * units[i] - 1);
            assertEq(_debt(i, alice), 0);
            assertEq(_bal(loanTokens[i], alice), 1);
            _approve(loanTokens[i], alice, address(router), 0);
        }
        _assertRouterEmpty();
    }

    function test_receiverCannotBeTheRouter() public {
        _open(DAI, 10 * XMR, 100e18);
        vm.startPrank(alice);
        vm.expectRevert(LendRouter.InvalidReceiver.selector);
        router.supplyCollateralAndBorrow(mkts[DAI], 0, 1e18, address(router), noPermit, noAuth);
        vm.expectRevert(LendRouter.InvalidReceiver.selector);
        router.repayAndWithdrawCollateral(mkts[DAI], 0, XMR, address(router), noPermit, noAuth);
        vm.stopPrank();
    }

    /* fuzz */

    /// Whatever is asked for, a borrow through the router ends at or below 50% at the oracle price, and
    /// any amount at or below 50% is granted.
    function testFuzz_borrowThroughRouterNeverExceedsBorrowLtv(
        uint256 marketSeed,
        uint256 collateral,
        uint256 priceE18,
        uint256 assets
    ) public {
        uint256 i = marketSeed % MARKETS;
        collateral = bound(collateral, XMR / 1000, 100 * XMR);
        priceE18 = bound(priceE18, 1e18, 1000e18);
        xmrUsd.set(priceE18, true);
        uint256 limit = _value(i, collateral, priceE18).wMulDown(BORROW_LTV);
        assets = bound(assets, 1, limit * 2 + 1); // at most 100 001 units; 100 000 are supplied in setUp
        _supply(i, lender, 10 * units[i]);

        _authorise(alice);
        _fund(address(oxmr), alice, address(router), collateral);
        vm.prank(alice);
        try router.supplyCollateralAndBorrow(mkts[i], collateral, assets, alice, noPermit, noAuth) {
            assertLe(assets, limit, "borrowed above the limit");
            assertLe(_debt(i, alice), limit);
            assertEq(_bal(loanTokens[i], alice), assets);
        } catch {
            assertGt(assets, limit, "a borrow inside the limit was refused");
        }
    }

    /// Repaying everything through the router always clears the debt exactly, for any loan and any time passed.
    function testFuzz_repayAllLeavesNoDebtAndNoDust(uint256 marketSeed, uint256 assets, uint256 elapsed) public {
        uint256 i = marketSeed % MARKETS;
        assets = bound(assets, 1, 750 * units[i]);
        elapsed = bound(elapsed, 0, 3 * 365 days);
        _open(i, 10 * XMR, assets);
        skip(elapsed);

        uint256 debt = _debt(i, alice);
        IMintable(loanTokens[i]).mint(alice, debt - assets);
        _approve(loanTokens[i], alice, address(router), debt);
        vm.prank(alice);
        (uint256 repaid, uint256 withdrawn) =
            router.repayAndWithdrawCollateral(mkts[i], type(uint256).max, type(uint256).max, alice, noPermit, noAuth);

        assertEq(repaid, debt);
        assertEq(withdrawn, 10 * XMR);
        assertEq(_bal(loanTokens[i], alice), 0);
        assertEq(morpho.position(ids[i], alice).borrowShares, 0);
        assertEq(_bal(loanTokens[i], address(router)), 0);
    }
}
