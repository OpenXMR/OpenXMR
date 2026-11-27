// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ILpVotes} from "../src/interfaces/ILpVotes.sol";
import {LpVotes} from "../src/LpVotes.sol";
import {ERC20Mock} from "./mocks/ERC20Mock.sol";
import {GatedFactoryMock} from "./mocks/GatedFactoryMock.sol";
import {IGatedFactory, IUniswapV2PairLike} from "./interfaces/IUniswapV2.sol";
import {LpVotesFixture} from "./utils/LpVotesFixture.sol";

/// @dev Claims to be the pair of two tokens. Mintable at will by anybody.
contract ImpostorPair is ERC20Mock("Impostor", "IMP", 18) {
    address public token0;
    address public token1;

    constructor(address token0_, address token1_) {
        token0 = token0_;
        token1 = token1_;
    }
}

/// @dev Answers `token0()` with something that is not one ABI-encoded address.
contract BadAnswerPair {
    uint256 internal immutable MODE;

    constructor(uint256 mode) {
        MODE = mode;
    }

    fallback() external {
        uint256 mode = MODE;
        assembly ("memory-safe") {
            switch mode
            case 0 { revert(0, 0) }
            case 1 { return(0, 0) }
            case 2 {
                // 64 bytes
                return(0, 64)
            }
            default {
                // 32 bytes with dirty upper bits: not an address
                mstore(0, not(0))
                return(0, 32)
            }
        }
    }
}

/// @notice Review finding G-2: only real pairs of the project's factory can be listed, and anybody can re-rate
///         anybody's stake to the current weight.
contract LpVotesListingTest is LpVotesFixture {
    address internal stranger = makeAddr("stranger");

    // ---------------------------------------------------------------- setPair: only pairs of the factory

    function test_setPair_rejectsATokenThatIsNotAPair() public {
        ERC20Mock fake = new ERC20Mock("Fake LP", "FLP", 18);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, address(fake)));
        lpVotes.setPair(address(fake), 1e18);
        assertEq(lpVotes.weight(address(fake)), 0);
    }

    function test_setPair_rejectsAnImpostorThatNamesTheTokensOfARealPair() public {
        // token0/token1 of the real OXMR/DAI pair: the factory answers with the real pair, not with the impostor.
        ImpostorPair impostor = new ImpostorPair(pairDai.token0(), pairDai.token1());
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, address(impostor)));
        lpVotes.setPair(address(impostor), 1e18);
    }

    function test_setPair_rejectsAnImpostorThatNamesTokensWithoutAPair() public {
        ImpostorPair impostor = new ImpostorPair(address(dai), address(wbtc));
        assertEq(factory.getPair(address(dai), address(wbtc)), address(0));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, address(impostor)));
        lpVotes.setPair(address(impostor), 1e18);
    }

    function test_setPair_rejectsARealPairOfAnotherFactory() public {
        IGatedFactory other = IGatedFactory(address(new GatedFactoryMock(feeToSetter, address(this))));
        address foreign = other.createPair(address(oxmr), address(dai));
        assertTrue(foreign.code.length > 0);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, foreign));
        lpVotes.setPair(foreign, 1e18);
    }

    function test_setPair_rejectsContractsThatAnswerToken0Badly() public {
        for (uint256 mode = 0; mode < 4; ++mode) {
            address bad = address(new BadAnswerPair(mode));
            vm.prank(owner);
            vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, bad));
            lpVotes.setPair(bad, 1e18);
        }
    }

    function test_setPair_rejectsTheFactoryItselfAndLpVotesItself() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, address(factory)));
        lpVotes.setPair(address(factory), 1e18);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, address(lpVotes)));
        lpVotes.setPair(address(lpVotes), 1e18);
        vm.stopPrank();
    }

    function test_setPair_acceptsANewPairOfTheFactory() public {
        address created = factory.createPair(address(dai), address(wbtc));
        vm.prank(owner);
        lpVotes.setPair(created, 3e18);
        assertEq(lpVotes.weight(created), 3e18);
    }

    function test_setPair_aListedPairCanStillBeDelistedAndRelisted() public {
        _setWeight(pairBtc, 0);
        assertEq(lpVotes.weight(address(pairBtc)), 0);
        _setWeight(pairBtc, 2e18);
        assertEq(lpVotes.weight(address(pairBtc)), 2e18);
    }

    function test_constructor_rejectsAnImpostorAndAFactoryWithoutCode() public {
        address[] memory pairs = new address[](1);
        pairs[0] = address(new ImpostorPair(pairDai.token0(), pairDai.token1()));
        uint256[] memory weights = new uint256[](1);
        weights[0] = 1e18;
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, pairs[0]));
        new LpVotes(owner, address(factory), pairs, weights);

        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidFactory.selector, stranger));
        new LpVotes(owner, stranger, new address[](0), new uint256[](0));
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidFactory.selector, address(0)));
        new LpVotes(owner, address(0), new address[](0), new uint256[](0));
    }

    function test_factory_isReadable() public view {
        assertEq(lpVotes.factory(), address(factory));
    }

    // ---------------------------------------------------------------- resync by anyone

    function test_resyncByAnyone_afterADelistingRemovesTheVotes() public {
        _stake(bob, pairBtc, 1_000e18);
        _assertStake(bob, pairBtc, 1_000e18, 2_500e18);
        _setWeight(pairBtc, 0);
        assertEq(lpVotes.votingUnits(bob), 2_500e18, "a de-listing alone changes nothing");

        vm.expectEmit(address(lpVotes));
        emit ILpVotes.Resynced(bob, address(pairBtc), 2_500e18, 0);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));

        _assertStake(bob, pairBtc, 1_000e18, 0);
        assertEq(lpVotes.votingUnits(bob), 0);
        assertEq(lpVotes.getVotes(bob), 0);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }

    function test_resyncByAnyone_afterAWeightCutLowersTheVotes() public {
        _stake(bob, pairBtc, 1_000e18);
        _setWeight(pairBtc, 1e18);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        _assertStake(bob, pairBtc, 1_000e18, 1_000e18);
        assertEq(lpVotes.getVotes(bob), 1_000e18);
    }

    function test_resyncByAnyone_afterAWeightRaiseRaisesTheVotes() public {
        _stake(bob, pairBtc, 1_000e18);
        _setWeight(pairBtc, 4e18);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        assertEq(lpVotes.getVotes(bob), 4_000e18);
    }

    function test_resyncByAnyone_withAnUnchangedWeightTakesNothingAway() public {
        _stake(bob, pairBtc, 1_000e18);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        _assertStake(bob, pairBtc, 1_000e18, 2_500e18);
    }

    function test_resyncByAnyone_touchesOnlyTheNamedStake() public {
        _stake(bob, pairBtc, 1_000e18);
        _stake(bob, pairDai, 10e18);
        _stake(alice, pairBtc, 4e18);
        _setWeight(pairBtc, 0);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        _assertStake(bob, pairDai, 10e18, 10e18);
        _assertStake(alice, pairBtc, 4e18, 10e18);
        assertEq(lpVotes.votingUnits(bob), 10e18);
    }

    function test_resyncByAnyone_revertsWithoutAStake() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesNothingStaked.selector, bob, address(pairBtc)));
        lpVotes.resync(bob, address(pairBtc));
    }

    function test_resyncByAnyone_theStakerCanAlwaysWithdrawEverything() public {
        _stake(bob, pairBtc, 1_000e18);
        _setWeight(pairBtc, 0);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));

        // Partial withdrawals with zero units left, then the rest.
        _unstake(bob, pairBtc, 1);
        _unstake(bob, pairBtc, 499e18);
        _unstake(bob, pairBtc, 1_000e18 - 499e18 - 1);
        assertEq(pairBtc.balanceOf(bob), 1_000e18);
        _assertStake(bob, pairBtc, 0, 0);
        assertEq(lpVotes.totalStaked(address(pairBtc)), 0);
    }

    function test_resyncByAnyone_takesTheVotesFromTheDelegate() public {
        _stake(bob, pairBtc, 1_000e18);
        vm.prank(bob);
        lpVotes.delegate(carol);
        assertEq(lpVotes.getVotes(carol), 2_500e18);
        _setWeight(pairBtc, 1e18);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        assertEq(lpVotes.getVotes(carol), 1_000e18);
        assertEq(lpVotes.getVotes(bob), 0);
        assertEq(lpVotes.delegates(bob), carol, "the delegation itself is untouched");
    }

    function test_resyncByAnyone_worksForUnitsDelegatedToNobody() public {
        _stake(bob, pairBtc, 1_000e18);
        vm.prank(bob);
        lpVotes.delegate(address(0));
        assertEq(lpVotes.totalVotingUnits(), 2_500e18, "hidden from voting, still in the supply");
        _setWeight(pairBtc, 0);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        assertEq(lpVotes.totalVotingUnits(), 0, "and now gone from the supply (and from the quorum)");
        _unstake(bob, pairBtc, 1_000e18);
        assertEq(pairBtc.balanceOf(bob), 1_000e18);
    }

    function test_resyncByAnyone_doesNotRewriteThePast() public {
        _stake(bob, pairBtc, 1_000e18);
        vm.warp(block.timestamp + 10);
        uint256 before = block.timestamp - 1;
        _setWeight(pairBtc, 0);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        vm.warp(block.timestamp + 10);
        assertEq(lpVotes.getPastVotes(bob, before), 2_500e18, "earlier snapshots keep their votes");
        assertEq(lpVotes.getPastTotalSupply(before), 2_500e18);
        assertEq(lpVotes.getPastVotes(bob, block.timestamp - 1), 0);
        assertEq(lpVotes.getPastTotalSupply(block.timestamp - 1), 0);
    }

    function test_resyncByAnyone_aRelistedPairCanBeResyncedBackUp() public {
        _stake(bob, pairBtc, 1_000e18);
        _setWeight(pairBtc, 0);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        _setWeight(pairBtc, 2.5e18);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairBtc));
        _assertStake(bob, pairBtc, 1_000e18, 2_500e18);
    }

    /// @dev At an unchanged weight a stranger's resync can only add the dust that rounding took at staking time;
    ///      it never lowers a stake, whatever the amounts and however the stake was built up.
    function testFuzz_resyncByAnyone_neverLowersAStakeAtAnUnchangedWeight(
        uint96 first,
        uint96 second,
        uint64 weight,
        address caller
    ) public {
        first = uint96(bound(first, 1, 1e27));
        second = uint96(bound(second, 1, 1e27));
        weight = uint64(bound(weight, 1, type(uint64).max));
        vm.assume(caller != address(0));
        _setWeight(pairDai, weight);
        _stake(bob, pairDai, first);
        _stake(bob, pairDai, second);
        (, uint256 unitsBefore) = lpVotes.stakeOf(bob, address(pairDai));

        vm.prank(caller);
        lpVotes.resync(bob, address(pairDai));

        (uint256 amount, uint256 unitsAfter) = lpVotes.stakeOf(bob, address(pairDai));
        assertGe(unitsAfter, unitsBefore);
        assertLe(unitsAfter - unitsBefore, 1, "at most the rounding dust of two stakes");
        assertEq(unitsAfter, (uint256(amount) * weight) / 1e18);
        assertEq(lpVotes.votingUnits(bob), unitsAfter);
        assertEq(lpVotes.totalVotingUnits(), unitsAfter);
    }

    /// @dev Whatever the weights and whoever resyncs in between, every withdrawal succeeds and the stake ends at
    ///      zero tokens and zero units.
    function testFuzz_resyncByAnyone_neverBlocksAWithdrawal(uint96 amount, uint64 w1, uint64 w2, uint96 part) public {
        amount = uint96(bound(amount, 2, 1e27));
        w1 = uint64(bound(w1, 1, type(uint64).max));
        w2 = uint64(bound(w2, 0, type(uint64).max));
        part = uint96(bound(part, 1, amount - 1));
        _setWeight(pairDai, w1);
        _stake(bob, pairDai, amount);
        _stake(alice, pairDai, amount);
        _setWeight(pairDai, w2);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairDai));

        _unstake(bob, pairDai, part);
        vm.prank(stranger);
        lpVotes.resync(bob, address(pairDai));
        _unstake(bob, pairDai, amount - part);

        _assertStake(bob, pairDai, 0, 0);
        assertEq(lpVotes.votingUnits(bob), 0);
        assertEq(pairDai.balanceOf(bob), amount);
        // alice was not resynced: she still holds the units of the old weight and can leave too.
        _unstake(alice, pairDai, amount);
        assertEq(lpVotes.totalVotingUnits(), 0);
    }
}

/// @notice The same tests against the factory and pairs built by `contracts/amm` (skipped if not built).
contract LpVotesListingRealAmmTest is LpVotesListingTest {
    string internal constant FACTORY_ARTIFACT = "../amm/out/UniswapV2Factory.sol/UniswapV2Factory.json";

    function setUp() public override {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (!vm.exists(FACTORY_ARTIFACT) || !vm.contains(vm.readFile(FACTORY_ARTIFACT), "setPairCreator")) {
            vm.skip(true);
        }
        super.setUp();
    }

    function _deployFactory(address feeToSetter_, address pairCreator_) internal override returns (IGatedFactory) {
        bytes memory code = bytes.concat(vm.getCode(FACTORY_ARTIFACT), abi.encode(feeToSetter_, pairCreator_));
        address deployed;
        assembly ("memory-safe") {
            deployed := create(0, add(code, 0x20), mload(code))
        }
        require(deployed != address(0), "real factory deployment failed");
        return IGatedFactory(deployed);
    }
}
