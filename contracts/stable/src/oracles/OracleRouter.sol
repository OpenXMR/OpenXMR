// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IOracleRouter} from "../interfaces/IOracleRouter.sol";
import {IPriceOracle} from "../interfaces/IPriceOracle.sol";
import {StableMath} from "../libraries/StableMath.sol";

/// @title OracleRouter
/// @notice Primary oracle with a fallback and a cross-check. See `IOracleRouter` for the rules.
/// @dev Never reports `valid == true` with a zero price. A reverting or misbehaving oracle is "not valid".
///      The fallback replaces the primary only when the primary has no valid price; it never overrides a
///      valid primary, it can only veto it when the two disagree.
contract OracleRouter is IOracleRouter {
    /// @inheritdoc IOracleRouter
    uint256 public constant MIN_DEVIATION_BPS = 50;

    /// @inheritdoc IOracleRouter
    uint256 public constant MAX_DEVIATION_BPS = 5_000;

    /// @inheritdoc IOracleRouter
    IPriceOracle public immutable primary;

    /// @inheritdoc IOracleRouter
    IPriceOracle public immutable fallbackOracle;

    /// @inheritdoc IOracleRouter
    uint256 public immutable maxDeviationBps;

    /// @notice Deploys the router. Nothing can be changed afterwards.
    /// @dev Callable by anyone (deployment).
    /// @param primary_ Preferred oracle (Chainlink where a feed exists).
    /// @param fallback_ Second oracle (pool TWAP).
    /// @param maxDeviationBps_ Largest accepted gap, `[MIN_DEVIATION_BPS, MAX_DEVIATION_BPS]`.
    constructor(address primary_, address fallback_, uint256 maxDeviationBps_) {
        if (primary_.code.length == 0) revert InvalidOracle(primary_);
        if (fallback_.code.length == 0 || fallback_ == primary_) revert InvalidOracle(fallback_);
        if (maxDeviationBps_ < MIN_DEVIATION_BPS || maxDeviationBps_ > MAX_DEVIATION_BPS) {
            revert DeviationOutOfRange(maxDeviationBps_);
        }
        primary = IPriceOracle(primary_);
        fallbackOracle = IPriceOracle(fallback_);
        maxDeviationBps = maxDeviationBps_;
    }

    /// @inheritdoc IPriceOracle
    function price() external view returns (uint256 priceE18, bool valid) {
        (uint256 p, bool pValid) = _read(primary);
        (uint256 f, bool fValid) = _read(fallbackOracle);

        if (pValid && fValid) {
            if (StableMath.movedMoreThan(p, f, maxDeviationBps)) return (0, false);
            return (p, true);
        }
        if (pValid) return (p, true);
        if (fValid) return (f, true);
        return (0, false);
    }

    /// @dev Reads one oracle; a revert, an invalid flag or a zero price all become `(0, false)`.
    function _read(IPriceOracle source) private view returns (uint256 p, bool ok) {
        try source.price() returns (uint256 value, bool valid_) {
            if (valid_ && value != 0) return (value, true);
        } catch {}
        return (0, false);
    }
}
