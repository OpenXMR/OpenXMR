// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IGovernor} from "@openzeppelin/contracts/governance/IGovernor.sol";

import {LpVotes} from "../../src/LpVotes.sol";
import {PoolGovernor} from "../../src/PoolGovernor.sol";
import {IUniswapV2PairLike} from "../interfaces/IUniswapV2.sol";
import {GovDeployer} from "./GovDeployer.sol";
import {PairFixture} from "./PairFixture.sol";

/// @notice The whole system: two launch pairs, `LpVotes`, `PoolGovernor`, timelock, and the gated factory whose
///         `pairCreator` is the timelock.
/// @dev Devnet parameters of SPEC 4.4: voting delay 1 min, voting period 5 min, threshold 0, quorum 4%,
///      timelock delay 1 min. OXMR/DAI has weight 1.0 and OXMR/WBTC weight 2.5.
abstract contract GovFixture is PairFixture {
    uint48 internal constant VOTING_DELAY = 1 minutes;
    uint32 internal constant VOTING_PERIOD = 5 minutes;
    uint256 internal constant THRESHOLD = 0;
    uint256 internal constant QUORUM_PERCENT = 4;
    uint256 internal constant TIMELOCK_DELAY = 1 minutes;

    GovDeployer internal deployer;
    TimelockController internal timelock;
    LpVotes internal lpVotes;
    PoolGovernor internal governor;

    function setUp() public virtual {
        _deployPairs();
        _deployGov(THRESHOLD);
    }

    function _deployGov(uint256 threshold) internal {
        address[] memory pairs = new address[](2);
        pairs[0] = address(pairDai);
        pairs[1] = address(pairBtc);
        uint256[] memory weights = new uint256[](2);
        weights[0] = 1e18;
        weights[1] = 2.5e18;
        deployer = new GovDeployer();
        GovDeployer.Deployed memory d = deployer.deploy(
            GovDeployer.Params({
                timelockDelay: TIMELOCK_DELAY,
                votingDelay: VOTING_DELAY,
                votingPeriod: VOTING_PERIOD,
                proposalThreshold: threshold,
                quorumNumerator: QUORUM_PERCENT,
                pairs: pairs,
                weights: weights
            })
        );
        timelock = d.timelock;
        lpVotes = d.lpVotes;
        governor = d.governor;
        // The test contract is the factory's pairCreator: hand the right to the timelock.
        factory.setPairCreator(address(timelock));
    }

    /// @dev Gives `staker` LP tokens of `pair` and stakes them.
    function _stake(address staker, IUniswapV2PairLike pair, uint256 amount) internal {
        _giveLp(pair, staker, amount);
        vm.startPrank(staker);
        pair.approve(address(lpVotes), amount);
        lpVotes.stake(address(pair), amount);
        vm.stopPrank();
    }

    struct Proposal {
        address[] targets;
        uint256[] values;
        bytes[] calldatas;
        string description;
    }

    function _single(address target, bytes memory data, string memory description)
        internal
        pure
        returns (Proposal memory p)
    {
        p.targets = new address[](1);
        p.values = new uint256[](1);
        p.calldatas = new bytes[](1);
        p.targets[0] = target;
        p.calldatas[0] = data;
        p.description = description;
    }

    function _propose(address proposer, Proposal memory p) internal returns (uint256 id) {
        vm.prank(proposer);
        id = governor.propose(p.targets, p.values, p.calldatas, p.description);
    }

    function _id(Proposal memory p) internal view returns (uint256) {
        return governor.hashProposal(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
    }

    function _queue(Proposal memory p) internal {
        governor.queue(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
    }

    function _execute(Proposal memory p) internal {
        governor.execute(p.targets, p.values, p.calldatas, keccak256(bytes(p.description)));
    }

    function _state(uint256 id) internal view returns (IGovernor.ProposalState) {
        return governor.state(id);
    }

    /// @dev Moves time to the first second in which `id` is Active.
    function _toVoting(uint256 id) internal {
        vm.warp(governor.proposalSnapshot(id) + 1);
    }

    /// @dev Moves time to the first second after voting has ended.
    function _toEnd(uint256 id) internal {
        vm.warp(governor.proposalDeadline(id) + 1);
    }
}
