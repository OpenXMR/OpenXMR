// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Votes} from "@openzeppelin/contracts/governance/utils/Votes.sol";
import {IERC6372} from "@openzeppelin/contracts/interfaces/IERC6372.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Time} from "@openzeppelin/contracts/utils/types/Time.sol";

import {ILpVotes} from "./interfaces/ILpVotes.sol";
import {IPairFactory} from "./interfaces/IPairFactory.sol";

/// @title LpVotes
/// @notice Liquidity providers stake the LP tokens of registered AMM pairs here and get voting power for
///         `PoolGovernor`.
/// @dev Vote accounting (delegation, checkpoints, signatures) is OpenZeppelin `Votes`, with the block timestamp
///      as the ERC-6372 clock. This contract only decides how many voting units a stake is worth:
///      `amount * weight[pair] / 1e18` at the moment of staking, recorded per (staker, pair), so that a
///      withdrawal removes the units the stake really holds whatever the pair's weight is by then.
///
///      The owner (the timelock) can only set pair weights, and only for real pairs of the project's factory
///      (`factory.getPair(token0, token1) == pair`): a token somebody can mint at will can never be listed.
///      A weight change or de-listing reaches existing stakes through `resync(staker, pair)`, which anyone may
///      call for any staker: it applies the weight governance voted for and gives the caller no discretion.
///      Nobody, the owner included, can move staked LP tokens: the only function that sends tokens out is
///      `unstake`, and it only pays the caller's own stake. There is no pause and `unstake` does not depend on
///      the weight or on the units a resync left, so a stake can always be withdrawn.
contract LpVotes is ILpVotes, Votes, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @inheritdoc ILpVotes
    uint256 public constant override WEIGHT_SCALE = 1e18;

    /// @inheritdoc ILpVotes
    /// @dev A multiplier of 1e18. Uniswap v2 LP supplies stay below 2^112, so one pair at this weight adds less
    ///      than 2^112 * 1e18 < 2^172 units: the uint208 vote checkpoints cannot overflow with real pairs.
    uint256 public constant override MAX_WEIGHT = 1e36;

    /// @dev One stake per (staker, pair). `units` is what the stake currently adds to the staker's voting units.
    struct Stake {
        uint256 amount;
        uint256 units;
    }

    /// @inheritdoc ILpVotes
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    address public immutable override factory;

    /// @inheritdoc ILpVotes
    mapping(address pair => uint256) public override weight;

    /// @inheritdoc ILpVotes
    mapping(address pair => uint256) public override totalStaked;

    mapping(address staker => mapping(address pair => Stake)) private _stakes;
    mapping(address account => uint256) private _votingUnits;
    mapping(address account => bool) private _hasStaked;

    /// @notice Deploys the contract with its launch pairs already registered.
    /// @dev Callable by anyone (deployment). The launch pairs must be given here: afterwards only the owner can
    ///      register pairs, the owner acts only on votes, and votes exist only once a pair is registered.
    /// @param initialOwner The timelock. It is the owner from the first block; the deployer gets no rights.
    /// @param factory_ The project's AMM factory. Only its pairs can ever be registered.
    /// @param pairs LP tokens (AMM pairs) accepted from the start.
    /// @param weights Their weights, same order and length as `pairs`.
    constructor(address initialOwner, address factory_, address[] memory pairs, uint256[] memory weights)
        EIP712("LpVotes", "1")
        Ownable(initialOwner)
    {
        if (factory_.code.length == 0) revert LpVotesInvalidFactory(factory_);
        factory = factory_;
        if (pairs.length != weights.length) {
            revert LpVotesLengthMismatch(pairs.length, weights.length);
        }
        for (uint256 i = 0; i < pairs.length; ++i) {
            _setPair(pairs[i], weights[i]);
        }
    }

    /// @inheritdoc ILpVotes
    function stake(address pair, uint256 amount) external override nonReentrant {
        if (amount == 0) revert LpVotesZeroAmount();
        uint256 pairWeight = weight[pair];
        if (pairWeight == 0) revert LpVotesPairNotAccepted(pair);

        address staker = _msgSender();
        uint256 units = Math.mulDiv(amount, pairWeight, WEIGHT_SCALE);
        uint256 balanceBefore = IERC20(pair).balanceOf(address(this));

        if (!_hasStaked[staker]) {
            _hasStaked[staker] = true;
            if (delegates(staker) == address(0)) _delegate(staker, staker);
        }
        Stake storage position = _stakes[staker][pair];
        position.amount += amount;
        position.units += units;
        totalStaked[pair] += amount;
        _mintUnits(staker, units);
        emit Staked(staker, pair, amount, units);

        IERC20(pair).safeTransferFrom(staker, address(this), amount);
        uint256 received = Math.saturatingSub(IERC20(pair).balanceOf(address(this)), balanceBefore);
        if (received != amount) revert LpVotesTransferMismatch(pair, amount, received);
    }

    /// @inheritdoc ILpVotes
    function unstake(address pair, uint256 amount) external override nonReentrant {
        if (amount == 0) revert LpVotesZeroAmount();
        address staker = _msgSender();
        Stake storage position = _stakes[staker][pair];
        uint256 staked = position.amount;
        if (amount > staked) revert LpVotesInsufficientStake(staker, pair, staked, amount);

        // Rounded up, and equal to `position.units` when everything is withdrawn: a stake never keeps units
        // without tokens, and a partial withdrawal never raises the units per token of what is left.
        uint256 units = Math.mulDiv(position.units, amount, staked, Math.Rounding.Ceil);
        position.amount = staked - amount;
        position.units -= units;
        totalStaked[pair] -= amount;
        _burnUnits(staker, units);
        emit Unstaked(staker, pair, amount, units);

        IERC20(pair).safeTransfer(staker, amount);
    }

    /// @inheritdoc ILpVotes
    function resync(address pair) external override nonReentrant {
        _resync(_msgSender(), pair);
    }

    /// @inheritdoc ILpVotes
    function resync(address staker, address pair) external override nonReentrant {
        _resync(staker, pair);
    }

    /// @dev Sets the units of one stake to `amount * weight / 1e18` at the current weight. It moves no tokens and
    ///      does not touch `amount`, so `unstake` works the same before and after.
    function _resync(address staker, address pair) private {
        Stake storage position = _stakes[staker][pair];
        uint256 staked = position.amount;
        if (staked == 0) revert LpVotesNothingStaked(staker, pair);

        uint256 oldUnits = position.units;
        uint256 newUnits = Math.mulDiv(staked, weight[pair], WEIGHT_SCALE);
        position.units = newUnits;
        if (newUnits > oldUnits) {
            _mintUnits(staker, newUnits - oldUnits);
        } else {
            _burnUnits(staker, oldUnits - newUnits);
        }
        emit Resynced(staker, pair, oldUnits, newUnits);
    }

    /// @inheritdoc ILpVotes
    function setPair(address pair, uint256 newWeight) external override onlyOwner {
        _setPair(pair, newWeight);
    }

    /// @inheritdoc ILpVotes
    function stakeOf(address staker, address pair) external view override returns (uint256 amount, uint256 units) {
        Stake storage position = _stakes[staker][pair];
        return (position.amount, position.units);
    }

    /// @inheritdoc ILpVotes
    function votingUnits(address account) external view override returns (uint256) {
        return _votingUnits[account];
    }

    /// @inheritdoc ILpVotes
    function totalVotingUnits() external view override returns (uint256) {
        return _getTotalSupply();
    }

    /// @inheritdoc ILpVotes
    function nonces(address account) public view override(ILpVotes, Nonces) returns (uint256) {
        return super.nonces(account);
    }

    /// @inheritdoc IERC6372
    /// @dev The block timestamp. `PoolGovernor` takes its clock from here, so its delays are in seconds.
    function clock() public view override(Votes, IERC6372) returns (uint48) {
        return Time.timestamp();
    }

    /// @inheritdoc IERC6372
    // forge-lint: disable-next-line(mixed-case-function)
    function CLOCK_MODE() public pure override(Votes, IERC6372) returns (string memory) {
        return "mode=timestamp";
    }

    /// @dev Voting units of `account`, as `Votes` needs them when the account changes its delegate.
    function _getVotingUnits(address account) internal view override returns (uint256) {
        return _votingUnits[account];
    }

    /// @dev True when `pair` is the pair the factory itself created for the two tokens it reports. Virtual only
    ///      so that the test suite can keep exercising hostile LP tokens (which can no longer be listed) as a
    ///      second line of defence; nothing deployed overrides it.
    function _isFactoryPair(address pair) internal view virtual returns (bool) {
        if (pair.code.length == 0) return false;
        (bool ok0, address token0) = _readAddress(pair, 0x0dfe1681); // token0()
        (bool ok1, address token1) = _readAddress(pair, 0xd21220a7); // token1()
        if (!ok0 || !ok1) return false;
        return IPairFactory(factory).getPair(token0, token1) == pair;
    }

    /// @dev A static call that expects exactly one ABI-encoded address; anything else counts as a failure.
    function _readAddress(address target, bytes4 selector) private view returns (bool ok, address value) {
        (bool success, bytes memory data) = target.staticcall(abi.encodeWithSelector(selector));
        if (!success || data.length != 32) return (false, address(0));
        uint256 word = abi.decode(data, (uint256));
        if (word > type(uint160).max) return (false, address(0));
        // forge-lint: disable-next-line(unsafe-typecast)
        return (true, address(uint160(word)));
    }

    function _setPair(address pair, uint256 newWeight) private {
        if (!_isFactoryPair(pair)) revert LpVotesInvalidPair(pair);
        if (newWeight > MAX_WEIGHT) revert LpVotesWeightTooHigh(newWeight, MAX_WEIGHT);
        uint256 oldWeight = weight[pair];
        weight[pair] = newWeight;
        emit PairSet(pair, oldWeight, newWeight);
    }

    /// @dev Adds `units` to `account` and to the vote checkpoints (its delegate's votes and the total supply).
    function _mintUnits(address account, uint256 units) private {
        if (units == 0) return;
        _votingUnits[account] += units;
        _transferVotingUnits(address(0), account, units);
    }

    /// @dev Removes `units` from `account` and from the vote checkpoints.
    function _burnUnits(address account, uint256 units) private {
        if (units == 0) return;
        _votingUnits[account] -= units;
        _transferVotingUnits(account, address(0), units);
    }
}
