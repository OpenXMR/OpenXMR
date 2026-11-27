// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC5267} from "@openzeppelin/contracts/interfaces/IERC5267.sol";
import {IERC5805} from "@openzeppelin/contracts/interfaces/IERC5805.sol";

/// @title ILpVotes
/// @notice Staking of AMM liquidity-provider (LP) tokens for governance voting power.
/// @dev External surface of `LpVotes`, except for ownership, which is described by `IOwnable2Step`:
///      the deployed contract implements `ILpVotes` and `IOwnable2Step`, and nothing else.
///
///      Inherited parts:
///      - `IERC5805` (= `IVotes` + `IERC6372`): `getVotes`, `getPastVotes`, `getPastTotalSupply`, `delegates`,
///        `delegate`, `delegateBySig`, `clock`, `CLOCK_MODE`. `delegate` may be called by anyone for their own
///        voting units; `delegateBySig` may be called by anyone holding a valid signature of the delegator; the
///        rest are views. The clock is the block timestamp (`mode=timestamp`).
///      - `IERC5267`: `eip712Domain` (view). Domain: name `LpVotes`, version `1`.
///
///      Voting units and votes: staking credits *voting units* to the staker. Units only count as *votes* once
///      they are delegated; the first stake of an account delegates it to itself unless it already chose a
///      delegate. `getVotes(a)` is the sum of the units of every account that delegates to `a`.
interface ILpVotes is IERC5267, IERC5805 {
    /// @notice The weight of `pair` was set (registration, re-rating or de-listing with weight 0).
    /// @param pair LP token (AMM pair) address.
    /// @param oldWeight Weight before the call (0 if the pair was not registered).
    /// @param newWeight Weight after the call, voting units per LP token unit scaled by `WEIGHT_SCALE`.
    event PairSet(address indexed pair, uint256 oldWeight, uint256 newWeight);

    /// @notice `staker` deposited `amount` LP tokens of `pair` and received `units` voting units.
    event Staked(address indexed staker, address indexed pair, uint256 amount, uint256 units);

    /// @notice `staker` withdrew `amount` LP tokens of `pair`; `units` voting units were removed.
    event Unstaked(address indexed staker, address indexed pair, uint256 amount, uint256 units);

    /// @notice The stake of `staker` in `pair` was re-rated to the pair's current weight (by the staker or by
    ///         anybody else).
    event Resynced(address indexed staker, address indexed pair, uint256 oldUnits, uint256 newUnits);

    /// @notice The amount is zero.
    error LpVotesZeroAmount();

    /// @notice `pair` has weight 0 (never registered, or de-listed): it is not accepted for new stakes.
    error LpVotesPairNotAccepted(address pair);

    /// @notice `pair` is not a pair of the project's factory: it has no code (this includes the zero address), it
    ///         does not answer `token0()`/`token1()`, or `factory.getPair(token0, token1)` is another address.
    error LpVotesInvalidPair(address pair);

    /// @notice The factory given to the constructor is not a contract.
    error LpVotesInvalidFactory(address factory);

    /// @notice The weight is above `MAX_WEIGHT`.
    error LpVotesWeightTooHigh(uint256 weight, uint256 maxWeight);

    /// @notice The constructor arrays have different lengths.
    error LpVotesLengthMismatch(uint256 pairs, uint256 weights);

    /// @notice `staker` asked for more LP tokens of `pair` than it has staked.
    error LpVotesInsufficientStake(address staker, address pair, uint256 staked, uint256 requested);

    /// @notice `staker` has no LP tokens of `pair` staked.
    error LpVotesNothingStaked(address staker, address pair);

    /// @notice The LP token did not deliver exactly the staked amount (fee-on-transfer or dishonest token).
    error LpVotesTransferMismatch(address pair, uint256 expected, uint256 received);

    /// @notice Fixed-point scale of a weight: a weight of `WEIGHT_SCALE` gives 1 voting unit per LP token unit.
    /// @dev View. Callable by anyone.
    function WEIGHT_SCALE() external view returns (uint256);

    /// @notice Largest weight that `setPair` accepts.
    /// @dev View. Callable by anyone.
    function MAX_WEIGHT() external view returns (uint256);

    /// @notice The AMM factory whose pairs are the only LP tokens that can be registered.
    /// @dev View. Callable by anyone. Immutable.
    function factory() external view returns (address);

    /// @notice Current weight of `pair`; 0 means the pair is not accepted for new stakes.
    /// @dev View. Callable by anyone.
    function weight(address pair) external view returns (uint256);

    /// @notice LP tokens of `pair` currently staked by all stakers together.
    /// @dev View. Callable by anyone. Tokens sent to the contract without `stake` are not counted (and are lost).
    function totalStaked(address pair) external view returns (uint256);

    /// @notice The stake of `staker` in `pair`.
    /// @dev View. Callable by anyone.
    /// @return amount LP tokens staked; all of it can be withdrawn with `unstake` at any time.
    /// @return units Voting units this stake currently contributes.
    function stakeOf(address staker, address pair) external view returns (uint256 amount, uint256 units);

    /// @notice Voting units of `account`: the sum of the units of all its stakes.
    /// @dev View. Callable by anyone. Units count as votes of `delegates(account)`.
    function votingUnits(address account) external view returns (uint256);

    /// @notice Voting units of all stakers together (the current total supply of votes, delegated or not).
    /// @dev View. Callable by anyone.
    function totalVotingUnits() external view returns (uint256);

    /// @notice Next unused nonce of `account` for `delegateBySig`.
    /// @dev View. Callable by anyone.
    function nonces(address account) external view returns (uint256);

    /// @notice Stake `amount` LP tokens of `pair` and receive `amount * weight(pair) / WEIGHT_SCALE` voting units
    ///         (rounded down).
    /// @dev Callable by anyone, for the caller's own account. The caller must have approved this contract for
    ///      `amount` on the LP token. Reverts if the pair's weight is 0, if `amount` is 0, or if the token does
    ///      not deliver exactly `amount`. On the first stake of an account that has no delegate, the account is
    ///      delegated to itself. Emits `Staked`.
    /// @param pair LP token (AMM pair) to stake.
    /// @param amount LP token amount.
    function stake(address pair, uint256 amount) external;

    /// @notice Withdraw `amount` staked LP tokens of `pair`.
    /// @dev Callable by anyone, for the caller's own stake, at any time and whatever the weight of the pair is
    ///      (also while a vote is running: votes are counted from snapshots). Removes
    ///      `units * amount / stakedAmount` of the stake's voting units, rounded up, so a full withdrawal
    ///      removes exactly the units the stake holds. Emits `Unstaked`.
    /// @param pair LP token (AMM pair) to withdraw.
    /// @param amount LP token amount, at most the caller's staked amount.
    function unstake(address pair, uint256 amount) external;

    /// @notice Re-rate the caller's stake in `pair` to the pair's current weight:
    ///         `units = stakedAmount * weight(pair) / WEIGHT_SCALE` (rounded down).
    /// @dev Callable by anyone, for the caller's own stake only. This can lower the units (to 0 for a de-listed
    ///      pair). Reverts if the caller has nothing staked in `pair`. Emits `Resynced`.
    /// @param pair LP token (AMM pair) of the stake.
    function resync(address pair) external;

    /// @notice Re-rate the stake of `staker` in `pair` to the pair's current weight:
    ///         `units = stakedAmount * weight(pair) / WEIGHT_SCALE` (rounded down).
    /// @dev Callable by anyone, for any staker. The caller decides nothing: the result depends only on the stake
    ///      and on the weight the owner set, so after a weight cut or a de-listing anybody can remove the votes
    ///      the stake no longer deserves (and after a raise anybody can add them). It moves no tokens; the staker
    ///      can withdraw all LP tokens before and after. The change counts for proposals whose snapshot is taken
    ///      after the call; votes at earlier snapshots stay as they were. Reverts if `staker` has nothing staked
    ///      in `pair`. Emits `Resynced`.
    /// @param staker Account whose stake is re-rated.
    /// @param pair LP token (AMM pair) of the stake.
    function resync(address staker, address pair) external;

    /// @notice Register `pair`, change its weight, or de-list it (weight 0).
    /// @dev Callable only by the owner (the timelock). A new weight applies to stakes made from now on; existing
    ///      stakes keep their units until somebody calls `resync` for them, and can always be withdrawn. Reverts
    ///      if `pair` is not a pair of `factory()` or the weight is above `MAX_WEIGHT`. Emits `PairSet`.
    /// @param pair LP token (AMM pair) address.
    /// @param newWeight Voting units per LP token unit, scaled by `WEIGHT_SCALE`.
    function setPair(address pair, uint256 newWeight) external;
}
