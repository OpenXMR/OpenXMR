// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {console} from "forge-std/console.sol";
import {IGovernor} from "@openzeppelin/contracts/governance/IGovernor.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {ILpVotes} from "../../src/interfaces/ILpVotes.sol";
import {ERC20Mock} from "../mocks/ERC20Mock.sol";
import {IGatedFactory, IUniswapV2PairLike} from "../interfaces/IUniswapV2.sol";
import {GovFixture} from "../utils/GovFixture.sol";
import {LaunchFixture} from "../utils/LaunchFixture.sol";

/// @notice The review's proofs of concept (see `contracts/gov/REVIEW.md`), turned around after the fixes: every
///         test keeps the attack's steps and now asserts that the attack FAILS. The original tests were named
///         `test_poc_...` and passed against the unfixed sources; these are named `test_fixed_...`.
/// @dev G-1 runs on the launch configuration (`LaunchFixture`: floor, threshold, guardian, bootstrap stake,
///      delays in days), because that configuration is the fix. G-2 to G-4 run on the plain fixture below.
contract GovReviewFixedG1 is LaunchFixture {
    function _captureProposal(string memory description) internal view returns (Proposal memory p) {
        p.targets = new address[](2);
        p.values = new uint256[](2);
        p.calldatas = new bytes[](2);
        p.targets[0] = address(timelock);
        p.calldatas[0] = abi.encodeCall(timelock.grantRole, (timelock.PROPOSER_ROLE(), mallory));
        p.targets[1] = address(factory);
        p.calldatas[1] = abi.encodeCall(IGatedFactory.setPairCreator, (mallory));
        p.description = description;
    }

    /// G-1 was: at launch nobody has staked, one wei of LP token is 100% of the supply and passes a proposal that
    /// hands the attacker the timelock's proposer role and the factory's pairCreator; nobody can cancel it.
    /// Now: (1) voting units exist before the governor has any role, (2) one unit cannot propose, (3) an attacker
    /// who buys in to the threshold cannot reach the quorum floor alone, (4) an attacker rich enough to pass the
    /// floor while everybody else sleeps is stopped by the guardian's cancel during the timelock delay.
    function test_fixed_G1_oneLpWeiCannotCaptureTheTimelockAtLaunch() public {
        // (1) The launch order.
        assertFalse(governorHadRoleBeforeTheStake, "no role before the bootstrap stake");
        assertGt(unitsWhenRolesWereGranted, 0, "FIXED: voting units existed when the governor got its roles");
        console.log("voting units when the governor received its roles:", unitsWhenRolesWereGranted);

        // (2) The original attack: one LP wei.
        _stake(mallory, pairDai, 1);
        vm.warp(block.timestamp + 1);
        console.log("mallory voting units:", lpVotes.getVotes(mallory));
        Proposal memory p = _captureProposal("routine maintenance");
        vm.expectRevert(
            abi.encodeWithSelector(IGovernor.GovernorInsufficientProposerVotes.selector, mallory, 1, LAUNCH_THRESHOLD)
        );
        _propose(mallory, p);

        // (3) She buys in to the threshold and votes alone: defeated by the quorum floor, although nobody voted
        // against.
        _stake(mallory, pairDai, LAUNCH_THRESHOLD);
        vm.warp(block.timestamp + 1);
        Proposal memory p2 = _captureProposal("routine maintenance");
        uint256 id = _propose(mallory, p2);
        _toVoting(id);
        vm.prank(mallory);
        governor.castVote(id, 1);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Defeated), "FIXED: the floor defeats it");
        console.log("quorum (voting units) the attacker needed:", governor.quorum(governor.proposalSnapshot(id)));
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _queue(p2);

        // (4) Worst case: she owns more than the floor and nobody else votes. The proposal passes and is queued.
        _stake(mallory, pairDai, LAUNCH_FLOOR);
        vm.warp(block.timestamp + 1);
        Proposal memory p3 = _captureProposal("routine maintenance, again");
        uint256 id3 = _propose(mallory, p3);
        _toVoting(id3);
        vm.prank(mallory);
        governor.castVote(id3, 1);
        _toEnd(id3);
        assertEq(uint8(_state(id3)), uint8(IGovernor.ProposalState.Succeeded));
        _queue(p3);

        // As before, an honest LP who notices now cannot stop it herself ...
        _stake(alice, pairDai, 1e24);
        vm.prank(alice);
        vm.expectRevert();
        governor.cancel(p3.targets, p3.values, p3.calldatas, keccak256(bytes(p3.description)));
        bytes32 opId = _operationId(p3);
        assertTrue(timelock.isOperationPending(opId), "the operation id is right");
        vm.prank(alice);
        vm.expectRevert();
        timelock.cancel(opId);

        // ... but there are two days of timelock delay, and the guardian cancels.
        assertEq(governor.proposalEta(id3), block.timestamp + 2 days, "two days to react");
        vm.prank(guardian);
        timelock.cancel(opId);
        assertEq(uint8(_state(id3)), uint8(IGovernor.ProposalState.Canceled));

        vm.warp(block.timestamp + 2 days + 1);
        vm.expectPartialRevert(IGovernor.GovernorUnexpectedProposalState.selector);
        _execute(p3);

        assertFalse(timelock.hasRole(timelock.PROPOSER_ROLE(), mallory), "FIXED: attacker is not a proposer");
        assertEq(factory.pairCreator(), address(timelock), "FIXED: the timelock still creates pairs");

        // The follow-up of the original attack (scheduling directly, cutting the governor out) is closed too.
        bytes memory revokeProposer = abi.encodeCall(timelock.revokeRole, (timelock.PROPOSER_ROLE(), address(governor)));
        vm.prank(mallory);
        vm.expectRevert();
        timelock.schedule(address(timelock), 0, revokeProposer, bytes32(0), bytes32("x"), LAUNCH_TIMELOCK_DELAY);
        assertTrue(timelock.hasRole(timelock.PROPOSER_ROLE(), address(governor)), "FIXED: the governor keeps its role");
    }
}

contract GovReviewFixed is GovFixture {
    /// G-2 was: a pair that governance de-lists or down-rates keeps every voting unit staked before, nobody but
    /// the staker can resync, and a listed token the attacker can mint gives unbounded, irremovable votes.
    /// Now: a token that is not a pair of the factory cannot be listed at all, and anybody can resync anybody.
    function test_fixed_G2_selfMintableTokenCannotBeListed_delistingRemovesVotes() public {
        // Honest LPs hold the majority.
        _stake(alice, pairDai, 1_000e18);
        _stake(bob, pairBtc, 1_000e18); // 2,500e18 units at weight 2.5

        // A proposal (passed by whatever means) tries to list a token the attacker can mint, at the maximum weight.
        ERC20Mock fake = new ERC20Mock("Fake LP", "FLP", 18);
        uint256 maxWeight = lpVotes.MAX_WEIGHT();
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesInvalidPair.selector, address(fake)));
        lpVotes.setPair(address(fake), maxWeight);
        fake.mint(mallory, 1e30);
        vm.startPrank(mallory);
        fake.approve(address(lpVotes), 1e30);
        vm.expectRevert(abi.encodeWithSelector(ILpVotes.LpVotesPairNotAccepted.selector, address(fake)));
        lpVotes.stake(address(fake), 1e30);
        vm.stopPrank();

        // Governance de-lists a real pair; a stranger applies the new weight to bob's stake.
        vm.prank(address(timelock));
        lpVotes.setPair(address(pairBtc), 0);
        vm.prank(carol);
        lpVotes.resync(bob, address(pairBtc));
        vm.warp(block.timestamp + 1);

        uint256 m = lpVotes.getVotes(mallory);
        uint256 total = lpVotes.totalVotingUnits();
        console.log("mallory units:", m);
        console.log("total units:", total);
        assertEq(m, 0, "FIXED: the fake stake gives no units");
        assertEq(lpVotes.getVotes(bob), 0, "FIXED: the de-listed pair's units are gone");
        assertEq(total, 1_000e18, "FIXED: only alice's units of a listed pair are left");

        // bob's LP tokens are untouched and withdrawable.
        vm.prank(bob);
        lpVotes.unstake(address(pairBtc), 1_000e18);
        assertEq(pairBtc.balanceOf(bob), 1_000e18);

        // And the attacker passes nothing: the proposal the honest LP votes against is defeated.
        Proposal memory p = _single(
            address(factory), abi.encodeCall(IGatedFactory.createPair, (address(fake), address(dai))), "list fake"
        );
        uint256 id = _propose(mallory, p);
        _toVoting(id);
        vm.prank(mallory);
        governor.castVote(id, 1);
        vm.prank(alice);
        governor.castVote(id, 0);
        vm.prank(bob);
        governor.castVote(id, 0);
        _toEnd(id);
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Defeated), "FIXED: the attacker's proposal fails");
    }

    /// G-4 was: the deployer's default `VOTE_WEIGHTS` was 1e18 for every launch pair, so the same dollars gave a
    /// million times the votes in OXMR/DAI as in OXMR/USDC. Now the deployer computes each weight from the pool
    /// (`contracts/deploy/src/weights.ts`, same formula as `_weightOf` here): one voting unit is one piconero of
    /// pool value, so the same dollars give the same votes in every pool.
    function test_fixed_G4_weightsFromReservesGiveTheSameVotesPerDollarInEveryPool() public {
        ERC20Mock usdc = new ERC20Mock("USDC", "USDC", 6);
        ERC20Mock dai18 = new ERC20Mock("DAI", "DAI", 18);
        vm.startPrank(address(timelock));
        address pUsdc = factory.createPair(address(oxmr), address(usdc));
        address pDai = factory.createPair(address(oxmr), address(dai18));
        vm.stopPrank();
        // Both pools: 1,000 XMR and 150,000 USD; each LP puts in 1 XMR + 150 USD (300 USD).
        _mintLp(pUsdc, address(this), 1_000e12, 150_000e6);
        _mintLp(pDai, address(this), 1_000e12, 150_000e18);
        // The weights the deployer computes from the reserves.
        uint256 wUsdc = _weightOf(pUsdc);
        uint256 wDai = _weightOf(pDai);
        console.log("weight OXMR/USDC:", wUsdc);
        console.log("weight OXMR/DAI :", wDai);
        vm.startPrank(address(timelock));
        lpVotes.setPair(pUsdc, wUsdc);
        lpVotes.setPair(pDai, wDai);
        vm.stopPrank();

        uint256 lpUsdc = _mintLp(pUsdc, alice, 1e12, 150e6);
        uint256 lpDai = _mintLp(pDai, bob, 1e12, 150e18);
        _stakeOwn(alice, pUsdc, lpUsdc);
        _stakeOwn(bob, pDai, lpDai);
        vm.warp(block.timestamp + 1);
        console.log("votes for 300 USD in OXMR/USDC:", lpVotes.getVotes(alice));
        console.log("votes for 300 USD in OXMR/DAI :", lpVotes.getVotes(bob));
        // The same votes within one part in a million (the pair's minimum liquidity and integer rounding) ...
        assertApproxEqRel(lpVotes.getVotes(alice), lpVotes.getVotes(bob), 1e12, "FIXED: same votes per dollar");
        // ... and one unit is one piconero of pool value: 300 USD is 2 XMR, 2e12 piconero.
        assertApproxEqRel(lpVotes.getVotes(alice), 2e12, 1e12);
        assertApproxEqRel(lpVotes.getVotes(bob), 2e12, 1e12);
    }

    /// @dev `weight = 2 * reserveOXMR * 1e18 / totalSupply`: the pool's value per LP token unit in piconero (the
    ///      OXMR side is half of the value), scaled by `WEIGHT_SCALE`.
    function _weightOf(address p) internal view returns (uint256) {
        IUniswapV2PairLike pair = IUniswapV2PairLike(p);
        (uint112 r0, uint112 r1,) = pair.getReserves();
        uint256 reserveOxmr = pair.token0() == address(oxmr) ? r0 : r1;
        return (2 * reserveOxmr * 1e18) / pair.totalSupply();
    }

    function _mintLp(address p, address to, uint256 a0, uint256 a1) internal returns (uint256) {
        IUniswapV2PairLike pair = IUniswapV2PairLike(p);
        (uint256 x, uint256 y) = pair.token0() == address(oxmr) ? (a0, a1) : (a1, a0);
        ERC20Mock(pair.token0()).mint(p, x);
        ERC20Mock(pair.token1()).mint(p, y);
        return pair.mint(to);
    }

    function _stakeOwn(address who, address p, uint256 amount) internal {
        vm.startPrank(who);
        IUniswapV2PairLike(p).approve(address(lpVotes), amount);
        lpVotes.stake(p, amount);
        vm.stopPrank();
    }

    /// G-3 was: proposal ids are a hash without the proposer, the web app built the "create pool" proposal with a
    /// fixed description, so anybody could propose the identical proposal first, cancel it while Pending, and
    /// block the id for ever. Now the governor refuses any description that does not end with
    /// `#proposer=<the caller>`, so a copy of alice's proposal cannot be submitted by anybody but alice.
    function test_fixed_G3_frontRunAndCancelCannotBlockAPoolProposal() public {
        _stake(alice, pairDai, 1_000e18);
        vm.warp(block.timestamp + 1);
        ERC20Mock usdc = new ERC20Mock("USDC", "USDC", 6);

        // Exactly what web/src/lib/governance.ts poolProposal() produces for alice.
        string memory base = string.concat("Create the OXMR/USDC pool (", vm.toString(address(usdc)), ")");
        string memory description = string.concat(base, "#proposer=", vm.toString(alice));
        Proposal memory p = _single(
            address(factory), abi.encodeCall(IGatedFactory.createPair, (address(oxmr), address(usdc))), description
        );

        assertEq(lpVotes.getVotes(mallory), 0, "the griefer has no votes");
        // The front-run: mallory submits alice's exact proposal first.
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorRestrictedProposer.selector, mallory));
        governor.propose(p.targets, p.values, p.calldatas, p.description);
        // The old, unsuffixed text is refused for everybody (no client can forget the suffix).
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorRestrictedProposer.selector, mallory));
        governor.propose(p.targets, p.values, p.calldatas, base);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IGovernor.GovernorRestrictedProposer.selector, alice));
        governor.propose(p.targets, p.values, p.calldatas, base);

        // mallory can propose the same action under her own name and cancel that: it is another id.
        string memory hers = string.concat(base, "#proposer=", vm.toString(mallory));
        vm.prank(mallory);
        uint256 herId = governor.propose(p.targets, p.values, p.calldatas, hers);
        vm.prank(mallory);
        governor.cancel(p.targets, p.values, p.calldatas, keccak256(bytes(hers)));
        assertEq(uint8(_state(herId)), uint8(IGovernor.ProposalState.Canceled));

        // alice's proposal goes through.
        vm.prank(alice);
        uint256 id = governor.propose(p.targets, p.values, p.calldatas, p.description);
        assertTrue(id != herId, "FIXED: the griefer's id is not alice's id");
        assertEq(uint8(_state(id)), uint8(IGovernor.ProposalState.Pending), "FIXED: the honest proposal exists");
        assertEq(governor.proposalProposer(id), alice);
        // And mallory cannot cancel alice's.
        vm.prank(mallory);
        vm.expectPartialRevert(IGovernor.GovernorUnableToCancel.selector);
        governor.cancel(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
    }
}
