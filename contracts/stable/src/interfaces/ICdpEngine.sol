// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IPriceOracle} from "./IPriceOracle.sol";

/// @title ICdpEngine
/// @notice Over-collateralised debt positions: OXMR (12 decimals) in, OUSD (18 decimals) out.
/// @dev One position per address. All amounts are base units. Prices are USD per whole XMR, 18 decimals.
///      There is no interest. The one-time borrow fee is added to the debt and minted to the treasury.
///      Nobody, including the owner, can move the collateral of a position except through `withdraw` (by its
///      owner) and `liquidate` (below the liquidation threshold, at the bonus price).
interface ICdpEngine {
    // ---------------------------------------------------------------- events

    /// @notice `owner` added collateral.
    event Deposited(address indexed owner, uint256 amount);
    /// @notice `owner` took collateral out.
    event Withdrawn(address indexed owner, uint256 amount);
    /// @notice `owner` borrowed `amount` OUSD and `fee` was added to the debt and minted to the treasury.
    event Borrowed(address indexed owner, uint256 amount, uint256 fee);
    /// @notice `payer` repaid `amount` of the debt of `owner`.
    event Repaid(address indexed owner, address indexed payer, uint256 amount);
    /// @notice `liquidator` repaid `repaid` of the debt of `owner` and received `collateralSeized` OXMR;
    ///         `badDebtAdded` is the debt left over after the collateral ran out (0 in a normal liquidation).
    event Liquidated(
        address indexed owner,
        address indexed liquidator,
        uint256 repaid,
        uint256 collateralSeized,
        uint256 badDebtAdded
    );
    /// @notice `payer` burned `amount` OUSD against the public bad debt.
    event BadDebtCovered(address indexed payer, uint256 amount);
    /// @notice Borrowing was paused or unpaused.
    event BorrowingPausedSet(bool paused, address indexed by);
    /// @notice A parameter changed. `name` is the parameter's name.
    event ParameterSet(bytes32 indexed name, uint256 oldValue, uint256 newValue);
    /// @notice The guardian changed.
    event GuardianSet(address indexed oldGuardian, address indexed newGuardian);
    /// @notice An oracle replacement was proposed; it can be executed from `eta` on.
    event OracleProposed(address indexed oracle, uint256 eta);
    /// @notice The pending oracle replacement was cancelled.
    event OracleProposalCancelled(address indexed oracle);
    /// @notice The oracle was replaced.
    event OracleChanged(address indexed oldOracle, address indexed newOracle);

    // ---------------------------------------------------------------- errors

    /// @notice A constructor argument is invalid.
    error InvalidConfig();
    /// @notice The amount is zero.
    error ZeroAmount();
    /// @notice The oracle reports no valid price.
    error OracleInvalid();
    /// @notice Borrowing is paused.
    error BorrowingPaused();
    /// @notice The position would be below the required ratio after the operation.
    error Undercollateralised();
    /// @notice The resulting debt would be non-zero and below `minDebt`.
    error BelowMinDebt();
    /// @notice The hard debt ceiling would be exceeded.
    error HardCeilingExceeded();
    /// @notice The dynamic (pool depth) debt ceiling would be exceeded.
    error DynamicCeilingExceeded();
    /// @notice The position holds less collateral than requested.
    error InsufficientCollateral();
    /// @notice There is no debt to repay.
    error NothingToRepay();
    /// @notice The position is at or above the liquidation threshold (or has no debt).
    error PositionHealthy();
    /// @notice `repayAmount` is above the close factor limit.
    error RepayTooLarge(uint256 maxRepay);
    /// @notice The liquidation would leave a debt between 0 and `minDebt`; repay all of it or less.
    error DustRemainder();
    /// @notice The repayment would not yield a single base unit of collateral.
    error ZeroSeize();
    /// @notice More than the public bad debt was offered to `coverBadDebt`.
    error ExceedsBadDebt(uint256 badDebt);
    /// @notice The collateral token did not transfer exactly the requested amount (fee-on-transfer).
    error UnexpectedTransferAmount();
    /// @notice The caller is not allowed to call this function.
    error Unauthorized();
    /// @notice A parameter is outside its hard-coded range or breaks a relation with another parameter.
    error ParameterOutOfRange(bytes32 name);
    /// @notice There is no pending oracle proposal.
    error NoPendingOracle();
    /// @notice The delay of the pending oracle proposal has not passed.
    error OracleDelayNotPassed(uint256 eta);
    /// @notice The pending oracle proposal is older than its lifetime; propose again.
    error OracleProposalExpired();
    /// @notice The proposed oracle is not a contract, is the current oracle, or reports no valid price.
    error InvalidOracle(address oracle);

    // ---------------------------------------------------------------- user actions

    /// @notice Adds `amount` OXMR to the caller's position.
    /// @dev Callable by anyone; always works (paused or oracle invalid). Needs a prior ERC-20 allowance.
    ///      Reverts on zero or when the token transfers a different amount than requested.
    /// @param amount OXMR base units (12 decimals).
    function deposit(uint256 amount) external;

    /// @notice Takes `amount` OXMR out of the caller's position.
    /// @dev Callable by the position owner. With zero debt it always works. With debt it needs a valid oracle
    ///      and the position must stay at or above the borrow ratio (200% by default).
    /// @param amount OXMR base units (12 decimals).
    function withdraw(uint256 amount) external;

    /// @notice Mints `amount` OUSD to the caller and adds `amount` plus the borrow fee to the caller's debt.
    /// @dev Callable by anyone with collateral. Reverts if paused, oracle invalid, resulting debt below
    ///      `minDebt`, a ceiling would be exceeded or the position would be below the borrow ratio.
    /// @param amount OUSD base units (18 decimals), before the fee.
    function borrow(uint256 amount) external;

    /// @notice Burns `amount` of the caller's OUSD against the debt of `owner` (the caller may be someone else).
    /// @dev Callable by anyone; always works. `amount` above the debt is capped at the debt. Reverts if the
    ///      remaining debt would be between 0 and `minDebt`.
    /// @param owner Position whose debt is reduced.
    /// @param amount OUSD base units (18 decimals).
    function repay(address owner, uint256 amount) external;

    /// @notice Repays part of the debt of an unhealthy position and receives its collateral at a discount.
    /// @dev Callable by anyone while the position is below the liquidation threshold and the oracle is valid.
    ///      The caller burns OUSD and receives OXMR worth at most `repayAmount * (1 + bonus)`. If that is more
    ///      than the position holds, the caller receives everything and pays only the matching amount; the
    ///      debt that remains is booked as `badDebt`. Interaction with `minDebt`: the close factor becomes
    ///      100% if the remainder would be below `minDebt`, and a result between 0 and `minDebt` reverts.
    /// @param owner Position to liquidate.
    /// @param repayAmount OUSD the caller is willing to burn.
    function liquidate(address owner, uint256 repayAmount) external;

    /// @notice Burns `amount` of the caller's OUSD against the public bad debt.
    /// @dev Callable by anyone; meant for the treasury, which holds the fee income. Does not need the oracle.
    /// @param amount OUSD base units (18 decimals), at most `badDebt()`.
    function coverBadDebt(uint256 amount) external;

    // ---------------------------------------------------------------- guardian and owner

    /// @notice Stops new borrowing. Nothing else.
    /// @dev Callable by the owner or the guardian.
    function pauseBorrowing() external;

    /// @notice Allows new borrowing again.
    /// @dev Callable by the owner or the guardian.
    function unpauseBorrowing() external;

    /// @notice Sets the guardian (zero address removes it).
    /// @dev Callable by the owner only.
    /// @param newGuardian New guardian.
    function setGuardian(address newGuardian) external;

    /// @notice Sets the borrow/withdraw ratio in basis points.
    /// @dev Owner only. Range `[MIN_BORROW_RATIO_BPS, MAX_BORROW_RATIO_BPS]` and at least
    ///      `liquidationRatioBps + MIN_RATIO_GAP_BPS`.
    /// @param newValue New value.
    function setBorrowRatioBps(uint256 newValue) external;

    /// @notice Sets the liquidation threshold in basis points.
    /// @dev Owner only. Range `[MIN_LIQUIDATION_RATIO_BPS, MAX_LIQUIDATION_RATIO_BPS]`, at most
    ///      `borrowRatioBps - MIN_RATIO_GAP_BPS` and at least `10_000 + bonus + SOLVENCY_MARGIN_BPS`.
    /// @param newValue New value.
    function setLiquidationRatioBps(uint256 newValue) external;

    /// @notice Sets the liquidation bonus in basis points.
    /// @dev Owner only. Range `[MIN_BONUS_BPS, MAX_BONUS_BPS]`, and `10_000 + bonus + SOLVENCY_MARGIN_BPS`
    ///      must not exceed the liquidation threshold.
    /// @param newValue New value.
    function setLiquidationBonusBps(uint256 newValue) external;

    /// @notice Sets the close factor in basis points.
    /// @dev Owner only. Range `[MIN_CLOSE_FACTOR_BPS, 10_000]`.
    /// @param newValue New value.
    function setCloseFactorBps(uint256 newValue) external;

    /// @notice Sets the one-time borrow fee in basis points.
    /// @dev Owner only. Range `[0, MAX_BORROW_FEE_BPS]`.
    /// @param newValue New value.
    function setBorrowFeeBps(uint256 newValue) external;

    /// @notice Sets the minimum non-zero debt.
    /// @dev Owner only. Range `[MIN_MIN_DEBT, MAX_MIN_DEBT]`. Existing positions are not touched.
    /// @param newValue New value in OUSD base units.
    function setMinDebt(uint256 newValue) external;

    /// @notice Sets the hard debt ceiling.
    /// @dev Owner only. At most `ABSOLUTE_MAX_DEBT_CEILING`. Lowering it never forces repayment.
    /// @param newValue New value in OUSD base units.
    function setDebtCeiling(uint256 newValue) external;

    /// @notice Sets the dynamic ceiling as basis points of the DAI reserve of the oracle pair.
    /// @dev Owner only. Range `[MIN_CEILING_BPS, MAX_CEILING_BPS]`.
    /// @param newValue New value.
    function setCeilingBps(uint256 newValue) external;

    /// @notice Proposes a new oracle; it can be executed after `ORACLE_DELAY`.
    /// @dev Owner only. Replaces an earlier proposal.
    /// @param newOracle Address of the new `IPriceOracle`.
    function proposeOracle(address newOracle) external;

    /// @notice Installs the proposed oracle once the delay has passed and before the proposal expires.
    /// @dev Owner only. The new oracle must report a valid non-zero price at that moment.
    function executeOracle() external;

    /// @notice Drops the pending proposal.
    /// @dev Owner only.
    function cancelOracleProposal() external;

    // ---------------------------------------------------------------- views

    /// @notice Collateral and debt of `owner`.
    /// @dev Callable by anyone (view).
    /// @param owner Position owner.
    /// @return collateral OXMR base units.
    /// @return debt OUSD base units.
    function position(address owner) external view returns (uint256 collateral, uint256 debt);

    /// @notice True iff the oracle is valid and the position of `owner` is below the liquidation threshold.
    /// @dev Callable by anyone (view).
    /// @param owner Position owner.
    function isLiquidatable(address owner) external view returns (bool);

    /// @notice Largest `repayAmount` that `liquidate` accepts for `owner` (before the collateral limit).
    /// @dev Callable by anyone (view). Applies the close factor and its 100% exception.
    /// @param owner Position owner.
    function maxRepay(address owner) external view returns (uint256);

    /// @notice Sum of all position debts (borrowed amounts plus borrow fees, minus repayments).
    /// @dev Callable by anyone (view).
    function totalDebt() external view returns (uint256);

    /// @notice Sum of all recorded collateral.
    /// @dev Callable by anyone (view). Equals the engine's OXMR balance unless someone donated.
    function totalCollateral() external view returns (uint256);

    /// @notice Debt left over from liquidations that emptied a position; OUSD that nothing backs.
    /// @dev Callable by anyone (view).
    function badDebt() external view returns (uint256);

    /// @notice The hard ceiling on `totalDebt + badDebt`, applied to new borrowing.
    /// @dev Callable by anyone (view).
    function hardDebtCeiling() external view returns (uint256);

    /// @notice `ceilingBps` of the DAI reserve of the oracle pair, in OUSD units; applied to new borrowing.
    /// @dev Callable by anyone (view). Uses the spot reserve.
    function dynamicDebtCeiling() external view returns (uint256);

    /// @notice The price source.
    /// @dev Callable by anyone (view).
    function oracle() external view returns (IPriceOracle);

    /// @notice The proposed replacement oracle (zero if none) and the time from which it can be installed.
    /// @dev Callable by anyone (view).
    /// @return oracleAddress Proposed oracle.
    /// @return eta Earliest execution time.
    function pendingOracle() external view returns (address oracleAddress, uint256 eta);

    /// @notice Whether new borrowing is paused.
    /// @dev Callable by anyone (view).
    function borrowingPaused() external view returns (bool);

    /// @notice The address allowed to pause and unpause borrowing.
    /// @dev Callable by anyone (view).
    function guardian() external view returns (address);

    /// @notice Receiver of the borrow fees; fixed at deployment.
    /// @dev Callable by anyone (view).
    function treasury() external view returns (address);

    /// @notice Borrow/withdraw ratio, basis points.
    /// @dev Callable by anyone (view).
    function borrowRatioBps() external view returns (uint256);

    /// @notice Liquidation threshold, basis points.
    /// @dev Callable by anyone (view).
    function liquidationRatioBps() external view returns (uint256);

    /// @notice Liquidation bonus, basis points.
    /// @dev Callable by anyone (view).
    function liquidationBonusBps() external view returns (uint256);

    /// @notice Close factor, basis points.
    /// @dev Callable by anyone (view).
    function closeFactorBps() external view returns (uint256);

    /// @notice Borrow fee, basis points.
    /// @dev Callable by anyone (view).
    function borrowFeeBps() external view returns (uint256);

    /// @notice Minimum non-zero debt.
    /// @dev Callable by anyone (view).
    function minDebt() external view returns (uint256);

    /// @notice Dynamic ceiling share, basis points of the DAI reserve.
    /// @dev Callable by anyone (view).
    function ceilingBps() external view returns (uint256);
}
