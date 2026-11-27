// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {GovDeployer} from "./GovDeployer.sol";
import {GovFixture} from "./GovFixture.sol";

/// @notice Governance as it is launched on a public chain (SPEC D26): timelock 2 days, voting delay 1 day, voting
///         period 4 days, an absolute quorum floor, a non-zero proposal threshold, a cancel-only guardian, and the
///         launch liquidity staked and delegated BEFORE the governor gets its roles.
/// @dev Numbers: the launch LP stakes 5,000e18 OXMR/DAI LP tokens (weight 1.0) = 5,000e18 voting units, delegated
///      to `launchDelegate`. 4% of that is 200e18; the floor is 1,000e18, so the floor is the quorum. Threshold
///      20e18.
abstract contract LaunchFixture is GovFixture {
    uint48 internal constant LAUNCH_VOTING_DELAY = 1 days;
    uint32 internal constant LAUNCH_VOTING_PERIOD = 4 days;
    uint256 internal constant LAUNCH_TIMELOCK_DELAY = 2 days;
    uint256 internal constant LAUNCH_THRESHOLD = 20e18;
    uint256 internal constant LAUNCH_FLOOR = 1_000e18;
    uint256 internal constant BOOTSTRAP_LP = 5_000e18;

    address internal launchLp = makeAddr("launchLp");
    address internal launchDelegate = makeAddr("launchDelegate");

    /// @dev Voting units that existed at the moment the governor received its roles.
    uint256 internal unitsWhenRolesWereGranted;
    /// @dev Whether the governor held the proposer role while the bootstrap stake was being made.
    bool internal governorHadRoleBeforeTheStake;

    function setUp() public virtual override {
        _deployPairs();

        address[] memory pairs = new address[](2);
        pairs[0] = address(pairDai);
        pairs[1] = address(pairBtc);
        uint256[] memory weights = new uint256[](2);
        weights[0] = 1e18;
        weights[1] = 2.5e18;
        deployer = new GovDeployer();
        GovDeployer.Deployed memory d = deployer.deployContracts(
            GovDeployer.Params({
                timelockDelay: LAUNCH_TIMELOCK_DELAY,
                votingDelay: LAUNCH_VOTING_DELAY,
                votingPeriod: LAUNCH_VOTING_PERIOD,
                proposalThreshold: LAUNCH_THRESHOLD,
                quorumNumerator: QUORUM_PERCENT,
                quorumFloor: LAUNCH_FLOOR,
                guardian: guardian,
                factory: address(factory),
                pairs: pairs,
                weights: weights
            })
        );
        timelock = d.timelock;
        lpVotes = d.lpVotes;
        governor = d.governor;

        // The bootstrap stake, before any role exists.
        governorHadRoleBeforeTheStake = timelock.hasRole(timelock.PROPOSER_ROLE(), address(governor));
        _stake(launchLp, pairDai, BOOTSTRAP_LP);
        vm.prank(launchLp);
        lpVotes.delegate(launchDelegate);

        unitsWhenRolesWereGranted = lpVotes.totalVotingUnits();
        deployer.grantRoles(d, guardian);
        factory.setPairCreator(address(timelock));

        // One second later the bootstrap stake is readable as past votes.
        vm.warp(block.timestamp + 1);
    }

    /// @dev Operation id the governor gives a proposal in the timelock (salt = governor address xor description
    ///      hash, as `GovernorTimelockControl` computes it).
    function _operationId(Proposal memory p) internal view returns (bytes32) {
        return timelock.hashOperationBatch(
            p.targets,
            p.values,
            p.calldatas,
            bytes32(0),
            bytes32(bytes20(address(governor))) ^ keccak256(bytes(p.description))
        );
    }
}
