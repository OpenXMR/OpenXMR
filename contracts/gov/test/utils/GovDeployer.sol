// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {LpVotes} from "../../src/LpVotes.sol";
import {PoolGovernor} from "../../src/PoolGovernor.sol";

/// @notice Deploys and wires timelock, `LpVotes` and `PoolGovernor` in the one order that works, then gives up
///         the temporary admin right. The README documents the same sequence for the real deployer
///         (`contracts/deploy/src/governance.ts`).
/// @dev Order, and why:
///      1. `TimelockController(minDelay, proposers = [], executors = [address(0)], admin = this)`. The governor
///         does not exist yet, so nobody is proposer; the zero executor means anyone can execute. This contract
///         is the temporary admin so that it can grant the roles in step 5.
///      2. `LpVotes(owner = timelock, factory, pairs, weights)`. The timelock owns the settings from the first
///         block.
///      3. `PoolGovernor(lpVotes, timelock, ...)`. It has no role yet: nothing it decides can be queued.
///      4. The bootstrap stake: the launch liquidity's LP tokens are staked and delegated NOW, between
///         `deployContracts` and `grantRoles`, so that there is never a moment in which the governor can queue
///         operations while no voting unit exists (review finding G-1).
///      5. `timelock.grantRole(PROPOSER_ROLE, governor)`, `grantRole(CANCELLER_ROLE, governor)` and
///         `grantRole(CANCELLER_ROLE, guardian)`. The guardian gets nothing else: it can cancel a queued
///         operation and can renounce its role, and that is all.
///      6. `timelock.renounceRole(DEFAULT_ADMIN_ROLE, this)`. From here only the timelock itself administers its
///         roles, through a proposal and its delay.
///      Setting the factory's `pairCreator` to the timelock is a step of the factory's owner, not of this helper.
contract GovDeployer {
    struct Params {
        uint256 timelockDelay;
        uint48 votingDelay;
        uint32 votingPeriod;
        uint256 proposalThreshold;
        uint256 quorumNumerator;
        uint256 quorumFloor;
        /// @dev Cancel-only guardian of the timelock; the zero address means none (local development only).
        address guardian;
        address factory;
        address[] pairs;
        uint256[] weights;
    }

    struct Deployed {
        TimelockController timelock;
        LpVotes lpVotes;
        PoolGovernor governor;
    }

    /// @notice Steps 1 to 3: the three contracts exist, the governor holds no role.
    function deployContracts(Params memory p) public returns (Deployed memory d) {
        address[] memory noProposers = new address[](0);
        address[] memory anyExecutor = new address[](1); // address(0): open executor role

        d.timelock = new TimelockController(p.timelockDelay, noProposers, anyExecutor, address(this));
        d.lpVotes = new LpVotes(address(d.timelock), p.factory, p.pairs, p.weights);
        d.governor = new PoolGovernor(
            d.lpVotes, d.timelock, p.votingDelay, p.votingPeriod, p.proposalThreshold, p.quorumNumerator, p.quorumFloor
        );
    }

    /// @notice Steps 5 and 6: roles to the governor and the guardian, temporary admin renounced.
    function grantRoles(Deployed memory d, address guardian) public {
        d.timelock.grantRole(d.timelock.PROPOSER_ROLE(), address(d.governor));
        d.timelock.grantRole(d.timelock.CANCELLER_ROLE(), address(d.governor));
        if (guardian != address(0)) d.timelock.grantRole(d.timelock.CANCELLER_ROLE(), guardian);
        d.timelock.renounceRole(d.timelock.DEFAULT_ADMIN_ROLE(), address(this));
    }

    /// @notice All steps at once, without a bootstrap stake (unit tests of the mechanics only).
    function deploy(Params memory p) external returns (Deployed memory d) {
        d = deployContracts(p);
        grantRoles(d, p.guardian);
    }
}
