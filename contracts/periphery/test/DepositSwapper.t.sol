// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {DepositSwapperFixture} from "./utils/DepositSwapperFixture.sol";
import {Actor, EthAcceptor, EthRejecter} from "./mocks/Actors.sol";
import {HookToken} from "./mocks/HookToken.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {DepositSwapper} from "../src/DepositSwapper.sol";
import {IDepositSwapper} from "../src/interfaces/IDepositSwapper.sol";

/// @dev Unit tests, fuzz tests and attack-style tests for DepositSwapper. Pools (see the fixture):
///      1_000 OXMR against 150_000 DAI, 1.5 WBTC, 150_000 USDC / USDT / 12-decimal token, 50 WETH.
contract DepositSwapperTest is DepositSwapperFixture {
    bytes4 internal constant REENTRANT = 0x3ee5aeb5; // ReentrancyGuardReentrantCall()

    function setUp() public {
        _deploySwapper();
    }

    // ---------------------------------------------------------------- constructor

    function test_constructor_readsOxmrAndWethAndStoresTheDependencies() public view {
        assertEq(swapper.bridge(), address(bridge));
        assertEq(swapper.router(), address(router));
        assertEq(swapper.oxmr(), address(oxmr));
        assertEq(swapper.weth(), address(weth));
    }

    function test_constructor_revertsOnZeroBridgeOrRouter() public {
        vm.expectRevert(IDepositSwapper.ZeroAddress.selector);
        new DepositSwapper(address(0), address(router));
        vm.expectRevert(IDepositSwapper.ZeroAddress.selector);
        new DepositSwapper(address(bridge), address(0));
    }

    // ---------------------------------------------------------------- createIntent

    function test_createIntent_registersARouteWithTheSwapperAsRecipientAndStoresTheIntent() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        assertEq(route, 2); // 1 is the fixture's liquidity route
        assertEq(bridge.routes(route), address(swapper));
        IDepositSwapper.Intent memory intent = swapper.intents(route);
        assertEq(intent.beneficiary, beneficiary);
        assertEq(intent.tokenOut, address(dai));
        assertEq(intent.minOutPerXmr, 140e18);
        assertFalse(intent.unwrapEth);
        assertEq(swapper.settled(route), 0);
        assertEq(swapper.pending(route), 0);
    }

    function test_createIntent_emitsIntentCreated() public {
        vm.expectEmit(address(swapper));
        emit IDepositSwapper.IntentCreated(2, beneficiary, address(weth), 0.04e18, true, depositor);
        _intent(beneficiary, address(weth), 0.04e18, true);
    }

    function test_createIntent_givesEveryIntentItsOwnRoute() public {
        uint32 a = _intent(beneficiary, address(dai), 140e18, false);
        uint32 b = _intent(beneficiary, address(dai), 140e18, false);
        assertEq(b, a + 1);
        assertEq(swapper.intents(a).beneficiary, beneficiary);
        assertEq(swapper.intents(b).beneficiary, beneficiary);
    }

    function test_createIntent_acceptsWethWithAndWithoutUnwrap() public {
        _intent(beneficiary, address(weth), 0.04e18, true);
        _intent(beneficiary, address(weth), 0.04e18, false);
    }

    function test_createIntent_revertsOnZeroBeneficiary() public {
        vm.expectRevert(IDepositSwapper.ZeroAddress.selector);
        swapper.createIntent(address(0), address(dai), 1, false);
    }

    function test_createIntent_revertsOnZeroTokenOut() public {
        vm.expectRevert(IDepositSwapper.ZeroAddress.selector);
        swapper.createIntent(beneficiary, address(0), 1, false);
    }

    function test_createIntent_revertsOnZeroMinOut() public {
        vm.expectRevert(IDepositSwapper.ZeroMinOut.selector);
        swapper.createIntent(beneficiary, address(dai), 0, false);
    }

    function test_createIntent_revertsWhenTokenOutIsOxmr() public {
        vm.expectRevert(IDepositSwapper.TokenOutIsOxmr.selector);
        swapper.createIntent(beneficiary, address(oxmr), 1, false);
    }

    function test_createIntent_revertsWhenUnwrapIsAskedForANonWethToken() public {
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotWeth.selector, address(dai)));
        swapper.createIntent(beneficiary, address(dai), 1, true);
    }

    function test_createIntent_revertsWhenTheBridgeHandsOutRouteZero() public {
        ZeroRouteBridgeCaller caller = new ZeroRouteBridgeCaller();
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.InvalidRoute.selector, uint32(0)));
        caller.run();
    }

    function test_createIntent_revertsWhenTheBridgeReturnsAnIndexThatIsAlreadyAnIntent() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        bridge.setForcedRouteIndex(route);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.InvalidRoute.selector, route));
        swapper.createIntent(stranger, address(usdc), 1, false);
        assertEq(swapper.intents(route).beneficiary, beneficiary, "intents are immutable");
        assertEq(swapper.intents(route).tokenOut, address(dai));
    }

    function test_createIntent_anIntentCannotBeChangedByAnyFunction() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        swapper.execute(route);
        IDepositSwapper.Intent memory intent = swapper.intents(route);
        assertEq(intent.beneficiary, beneficiary);
        assertEq(intent.minOutPerXmr, 140e18);
        assertEq(intent.tokenOut, address(dai));
    }

    // ---------------------------------------------------------------- execute

    function test_execute_swapsThePendingOxmrToTheBeneficiary() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 2e12);
        uint256 quote = _quote(address(dai), 2e12);

        vm.prank(keeper);
        (uint256 amountIn, uint256 amountOut) = swapper.execute(route);

        assertEq(amountIn, 2e12);
        assertEq(amountOut, quote);
        assertEq(dai.balanceOf(beneficiary), quote);
        assertEq(dai.balanceOf(keeper), 0, "the caller earns nothing");
        assertEq(dai.balanceOf(address(swapper)), 0);
        assertEq(oxmr.balanceOf(address(swapper)), 0);
        assertEq(swapper.settled(route), 2e12);
        assertEq(swapper.pending(route), 0);
        assertEq(oxmr.allowance(address(swapper), address(router)), 0);
    }

    function test_execute_emitsExecuted() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 2e12);
        vm.expectEmit(address(swapper));
        emit IDepositSwapper.Executed(route, keeper, 2e12, _quote(address(dai), 2e12));
        vm.prank(keeper);
        swapper.execute(route);
    }

    function test_execute_swapsOnlyWhatWasMintedSinceTheLastExecution() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        swapper.execute(route);
        uint256 balanceAfterFirst = dai.balanceOf(beneficiary);
        _deposit(route, 3e12);
        assertEq(swapper.pending(route), 3e12);
        (uint256 amountIn,) = swapper.execute(route);
        assertEq(amountIn, 3e12);
        assertEq(swapper.settled(route), 4e12);
        assertGt(dai.balanceOf(beneficiary), balanceAfterFirst);
    }

    function test_execute_keepsRoutesApart() public {
        uint32 a = _intent(beneficiary, address(dai), 140e18, false);
        uint32 b = _intent(stranger, address(usdc), 140e6, false);
        _deposit(a, 1e12);
        _deposit(b, 5e12);
        swapper.execute(a);
        assertEq(swapper.pending(b), 5e12);
        assertEq(oxmr.balanceOf(address(swapper)), 5e12);
        assertEq(usdc.balanceOf(stranger), 0);
        swapper.execute(b);
        assertGt(usdc.balanceOf(stranger), 0);
    }

    function test_execute_paysNativeEtherWhenUnwrapIsSet() public {
        uint32 route = _intent(beneficiary, address(weth), 0.04e18, true);
        _deposit(route, 2e12);
        uint256 quote = _quote(address(weth), 2e12);
        uint256 before_ = beneficiary.balance;
        swapper.execute(route);
        assertEq(beneficiary.balance - before_, quote);
        assertEq(weth.balanceOf(beneficiary), 0);
        assertEq(address(swapper).balance, 0);
    }

    function test_execute_paysWethWhenUnwrapIsNotSet() public {
        uint32 route = _intent(beneficiary, address(weth), 0.04e18, false);
        _deposit(route, 2e12);
        uint256 quote = _quote(address(weth), 2e12);
        swapper.execute(route);
        assertEq(weth.balanceOf(beneficiary), quote);
        assertEq(beneficiary.balance, 0);
    }

    function test_execute_worksWithEveryTokenKind() public {
        address[5] memory outs = [address(dai), address(wbtc), address(usdc), address(usdt), address(tkn12)];
        uint256[5] memory mins = [uint256(140e18), 0.0014e8, 140e6, 140e6, 140e12];
        for (uint256 i; i < outs.length; ++i) {
            uint32 route = _intent(beneficiary, outs[i], mins[i], false);
            _deposit(route, 1e12);
            swapper.execute(route);
            assertGt(_balance(outs[i], beneficiary), 0);
        }
    }

    function test_execute_worksRightAtTheLimit() public {
        uint256 quote = _quote(address(dai), 2e12);
        // limit per XMR such that ceil(2e12 * limit / 1e12) == quote exactly
        uint256 perXmr = quote / 2;
        uint32 route = _intent(beneficiary, address(dai), perXmr, false);
        _deposit(route, 2e12);
        swapper.execute(route);
        assertGe(dai.balanceOf(beneficiary), 2 * perXmr);
    }

    function test_execute_revertsWhenThePoolPaysLessThanTheLimit() public {
        uint32 route = _intent(beneficiary, address(dai), 151e18, false); // pool pays at most ~150
        _deposit(route, 1e12);
        vm.prank(keeper);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        swapper.execute(route);
        assertEq(swapper.settled(route), 0, "a failed execution settles nothing");
        assertEq(swapper.pending(route), 1e12);
        assertEq(oxmr.balanceOf(address(swapper)), 1e12);
    }

    function test_execute_theLimitIsRoundedUpNotDown() public {
        // For 3 OXMR units the pool pays Q. Pick a price per XMR with 3 * price / 1e12 strictly between
        // Q and Q + 1: a floored limit would accept the swap, the ceiled limit (Q + 1) must refuse it.
        uint256 q = _quote(address(tkn12), 3);
        uint256 perXmr = q * 1e12 / 3 + 1;
        assertEq(3 * perXmr / 1e12, q, "floor equals the quote");
        uint32 route = _intent(beneficiary, address(tkn12), perXmr, false);
        _deposit(route, 3);
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        swapper.execute(route);
    }

    function test_execute_revertsOnAnUnknownRoute() public {
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, uint32(99)));
        swapper.execute(99);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, uint32(0)));
        swapper.execute(0);
    }

    function test_execute_revertsWhenNothingIsPending() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NothingPending.selector, route));
        swapper.execute(route);

        _deposit(route, 1e12);
        swapper.execute(route);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NothingPending.selector, route));
        swapper.execute(route);
    }

    function test_execute_revertsWhenThePairDoesNotExist() public {
        MockERC20 lonely = new MockERC20("Lonely", "LON", 18);
        uint32 route = _intent(beneficiary, address(lonely), 1, false);
        _deposit(route, 1e12);
        vm.expectRevert();
        swapper.execute(route);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), 1e12);
    }

    // ---------------------------------------------------------------- withdrawUnswapped

    function test_withdrawUnswapped_sendsThePendingOxmrToTheBeneficiary() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 3e12);
        vm.expectEmit(address(swapper));
        emit IDepositSwapper.Withdrawn(route, beneficiary, 3e12);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), 3e12);
        assertEq(oxmr.balanceOf(beneficiary), 3e12);
        assertEq(oxmr.balanceOf(address(swapper)), 0);
        assertEq(swapper.settled(route), 3e12);
        assertEq(swapper.pending(route), 0);
    }

    function test_withdrawUnswapped_onlyPaysWhatIsLeftAfterAnExecution() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        swapper.execute(route);
        _deposit(route, 2e12);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), 2e12);
    }

    function test_withdrawUnswapped_revertsForAnyoneButTheBeneficiary() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        vm.prank(depositor); // even the creator of the intent
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotBeneficiary.selector, route));
        swapper.withdrawUnswapped(route);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotBeneficiary.selector, route));
        swapper.withdrawUnswapped(route);
    }

    function test_withdrawUnswapped_revertsOnAnUnknownRoute() public {
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, uint32(77)));
        swapper.withdrawUnswapped(77);
    }

    function test_withdrawUnswapped_revertsWhenNothingIsPending() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        vm.startPrank(beneficiary);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NothingPending.selector, route));
        swapper.withdrawUnswapped(route);
        vm.stopPrank();

        _deposit(route, 1e12);
        vm.startPrank(beneficiary);
        swapper.withdrawUnswapped(route);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NothingPending.selector, route));
        swapper.withdrawUnswapped(route);
        vm.stopPrank();
    }

    function test_withdrawUnswapped_thenExecuteHasNothingLeft() public {
        uint32 route = _intent(beneficiary, address(dai), 140e18, false);
        _deposit(route, 1e12);
        vm.prank(beneficiary);
        swapper.withdrawUnswapped(route);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NothingPending.selector, route));
        swapper.execute(route);
    }

    // ---------------------------------------------------------------- views

    function test_views_areEmptyForUnknownRoutes() public view {
        assertEq(swapper.pending(5), 0);
        assertEq(swapper.settled(5), 0);
        IDepositSwapper.Intent memory intent = swapper.intents(5);
        assertEq(intent.beneficiary, address(0));
        assertEq(intent.minOutPerXmr, 0);
    }

    // ---------------------------------------------------------------- fuzz

    function _token(uint8 index) internal view returns (address) {
        index = index % 5;
        if (index == 0) return address(dai);
        if (index == 1) return address(wbtc);
        if (index == 2) return address(usdc);
        if (index == 3) return address(usdt);
        return address(tkn12);
    }

    /// @dev For 18-, 8-, 6-, 12-decimal tokens and a no-return-value token: the swap either pays at least
    ///      ceil(pending * minOutPerXmr / 1e12) to the beneficiary or reverts, and nothing stays behind.
    function testFuzz_executePaysAtLeastTheCeiledLimitOrReverts(uint8 tokenIndex, uint256 amount, uint256 minOutSeed)
        public
    {
        address tokenOut = _token(tokenIndex);
        amount = bound(amount, 1e9, 100e12);
        uint256 quote = _quote(tokenOut, amount);
        // a limit per XMR around the pool price: between 0.5x and 1.5x of the pool's price for `amount`
        uint256 perXmr = bound(minOutSeed, 1, quote * 1e12 / amount * 3 / 2 + 1);
        uint256 limit = Math.mulDiv(amount, perXmr, 1e12, Math.Rounding.Ceil);

        uint32 route = _intent(beneficiary, tokenOut, perXmr, false);
        _deposit(route, amount);
        vm.prank(keeper);
        if (quote < limit) {
            vm.expectRevert();
            swapper.execute(route);
            assertEq(swapper.pending(route), amount);
        } else {
            (uint256 amountIn, uint256 amountOut) = swapper.execute(route);
            assertEq(amountIn, amount);
            assertEq(amountOut, quote);
            assertGe(_balance(tokenOut, beneficiary), limit, "below the limit");
            assertEq(_balance(tokenOut, address(swapper)), 0);
            assertEq(oxmr.balanceOf(address(swapper)), 0);
            assertEq(swapper.settled(route), amount);
        }
    }

    function testFuzz_unwrapPaysNativeEther(uint256 amount) public {
        amount = bound(amount, 1e9, 100e12);
        uint256 quote = _quote(address(weth), amount);
        uint32 route = _intent(beneficiary, address(weth), 1, true);
        _deposit(route, amount);
        swapper.execute(route);
        assertEq(beneficiary.balance, quote);
    }

    function testFuzz_settledNeverExceedsMintedAcrossSequences(uint256[4] memory deposits, uint8 mask) public {
        uint32 route = _intent(beneficiary, address(dai), 1, false);
        uint256 minted;
        for (uint256 i; i < 4; ++i) {
            uint256 amount = bound(deposits[i], 1e9, 20e12);
            _deposit(route, amount);
            minted += amount;
            if (mask & (uint256(1) << i) != 0) {
                swapper.execute(route);
            } else if (mask & (uint256(1) << (i + 4)) != 0) {
                vm.prank(beneficiary);
                swapper.withdrawUnswapped(route);
            }
            assertLe(swapper.settled(route), bridge.mintedByRoute(route));
            assertEq(swapper.pending(route), minted - swapper.settled(route));
            assertGe(oxmr.balanceOf(address(swapper)), swapper.pending(route));
        }
    }

    // ---------------------------------------------------------------- attacks

    /// @dev Anyone can register a route for this contract at the bridge, or use another recipient.
    ///      Only intents created through createIntent are served.
    function test_attack_executeOnAForeignRouteIsRejected() public {
        // a route with another recipient
        vm.prank(stranger);
        uint32 other = bridge.registerRoute(stranger);
        _deposit(other, 5e12);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, other));
        swapper.execute(other);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, other));
        swapper.withdrawUnswapped(other);

        // a route registered directly at the bridge with this contract as recipient, but without an intent
        vm.prank(stranger);
        uint32 sneaky = bridge.registerRoute(address(swapper));
        _deposit(sneaky, 7e12);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, sneaky));
        swapper.execute(sneaky);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.UnknownRoute.selector, sneaky));
        swapper.withdrawUnswapped(sneaky);
        assertEq(swapper.pending(sneaky), 0);
        assertEq(swapper.settled(sneaky), 0);
        assertEq(oxmr.balanceOf(address(swapper)), 7e12, "nothing moved");
    }

    /// @dev OXMR of a foreign route that sits in the contract cannot be taken through another intent.
    function test_attack_anIntentCannotSpendOxmrThatBelongsToAnotherRoute() public {
        uint32 victim = _intent(beneficiary, address(dai), 140e18, false);
        uint32 mine = _intent(stranger, address(dai), 1, false);
        _deposit(victim, 10e12);
        _deposit(mine, 1e12);
        swapper.execute(mine);
        assertEq(oxmr.balanceOf(address(swapper)), 10e12);
        assertEq(swapper.pending(victim), 10e12);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NotBeneficiary.selector, victim));
        swapper.withdrawUnswapped(victim);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IDepositSwapper.NothingPending.selector, mine));
        swapper.withdrawUnswapped(mine);
    }

    /// @dev A beneficiary that cannot receive ether blocks only its own intent, and still recovers its OXMR.
    function test_attack_ethRejectingBeneficiaryBlocksOnlyItsOwnIntent() public {
        EthRejecter rejecter = new EthRejecter();
        uint32 bad = _intent(address(rejecter), address(weth), 0.04e18, true);
        uint32 good = _intent(beneficiary, address(weth), 0.04e18, true);
        _deposit(bad, 2e12);
        _deposit(good, 2e12);

        vm.expectRevert();
        swapper.execute(bad);
        assertEq(swapper.pending(bad), 2e12, "the failed execution settled nothing");

        swapper.execute(good); // not affected
        assertGt(beneficiary.balance, 0);

        // the rejecting beneficiary recovers its OXMR
        vm.prank(address(rejecter));
        assertEq(swapper.withdrawUnswapped(bad), 2e12);
        assertEq(oxmr.balanceOf(address(rejecter)), 2e12);
    }

    function test_attack_ethAcceptingContractBeneficiaryGetsEther() public {
        EthAcceptor acceptor = new EthAcceptor();
        uint32 route = _intent(address(acceptor), address(weth), 0.04e18, true);
        _deposit(route, 2e12);
        uint256 quote = _quote(address(weth), 2e12);
        swapper.execute(route);
        assertEq(address(acceptor).balance, quote);
    }

    /// @dev Moving the price against the intent before `execute` can only make it revert: the beneficiary
    ///      is never paid below the limit, and keeps the OXMR.
    function testFuzz_attack_sandwichBeforeExecuteCannotPushTheBeneficiaryBelowTheLimit(uint256 push) public {
        push = bound(push, 1e9, 500e12);
        uint32 route = _intent(beneficiary, address(dai), 145e18, false); // pool pays ~149.5 for 1 XMR
        _deposit(route, 1e12);
        _swapIn(address(oxmr), address(dai), push); // attacker sells OXMR, the price falls
        uint256 limit = 145e18;
        vm.prank(keeper);
        try swapper.execute(route) {
            assertGe(dai.balanceOf(beneficiary), limit, "paid below the limit");
        } catch {
            assertEq(dai.balanceOf(beneficiary), 0);
            assertEq(swapper.pending(route), 1e12);
        }
    }

    function test_attack_afterAFailedExecuteTheBeneficiaryCanStillWithdraw() public {
        uint32 route = _intent(beneficiary, address(dai), 145e18, false);
        _deposit(route, 1e12);
        _swapIn(address(oxmr), address(dai), 300e12);
        vm.expectRevert();
        swapper.execute(route);
        vm.prank(beneficiary);
        assertEq(swapper.withdrawUnswapped(route), 1e12);
    }

    /// @dev The output token calls back into the beneficiary while the swap runs. Reentering any function
    ///      is blocked; the outer call still completes and nothing is paid twice.
    function test_attack_hookTokenBeneficiaryCannotReenterExecute() public {
        HookToken hook = new HookToken();
        _addLiquidity(address(oxmr), address(hook), 1_000e12, 150_000e18);
        Actor attacker = new Actor();
        attacker.enableHooks(address(hook));
        uint32 route = _intent(address(attacker), address(hook), 1, false);
        _deposit(route, 2e12);
        _deposit(route, 1e12); // two deposits; the callback tries to run the second part again
        attacker.arm(address(swapper), abi.encodeCall(IDepositSwapper.execute, (route)), false, true);

        swapper.execute(route);

        assertTrue(attacker.hookFired());
        assertFalse(attacker.hookCallSucceeded());
        assertEq(bytes4(attacker.hookReturn()), REENTRANT);
        assertEq(swapper.settled(route), 3e12);
        assertEq(oxmr.balanceOf(address(swapper)), 0);
    }

    function test_attack_hookTokenBeneficiaryCannotReenterWithdraw() public {
        HookToken hook = new HookToken();
        _addLiquidity(address(oxmr), address(hook), 1_000e12, 150_000e18);
        Actor attacker = new Actor();
        attacker.enableHooks(address(hook));
        uint32 route = _intent(address(attacker), address(hook), 1, false);
        _deposit(route, 2e12);
        attacker.arm(address(swapper), abi.encodeCall(IDepositSwapper.withdrawUnswapped, (route)), false, true);
        swapper.execute(route);
        assertFalse(attacker.hookCallSucceeded());
        assertEq(oxmr.balanceOf(address(attacker)), 0);
    }

    function test_attack_rerunningExecuteAfterPartialMintOnlySwapsTheNewPart() public {
        uint32 route = _intent(beneficiary, address(dai), 1, false);
        _deposit(route, 1e12);
        swapper.execute(route);
        uint256 first = dai.balanceOf(beneficiary);
        _deposit(route, 1e12);
        swapper.execute(route);
        assertEq(swapper.settled(route), 2e12);
        assertGt(dai.balanceOf(beneficiary), first);
        assertEq(oxmr.balanceOf(address(swapper)), 0);
    }
}

/// @dev Calls createIntent against a bridge that returns route index 0.
contract ZeroRouteBridgeCaller {
    function run() external {
        ZeroRouteBridge b = new ZeroRouteBridge();
        DepositSwapper s = new DepositSwapper(address(b), address(b.router()));
        s.createIntent(address(1), address(2), 1, false);
    }
}

contract ZeroRouteBridge {
    ZeroRouter public router = new ZeroRouter();

    function oxmr() external pure returns (address) {
        return address(0xdead);
    }

    function registerRoute(address) external pure returns (uint32) {
        return 0;
    }
}

contract ZeroRouter {
    // forge-lint: disable-next-line(mixed-case-function)
    function WETH() external pure returns (address) {
        return address(0xbeef);
    }
}
