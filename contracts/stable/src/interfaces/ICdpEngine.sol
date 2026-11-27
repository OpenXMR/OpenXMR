// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IPriceOracle} from "./IPriceOracle.sol";

/// @title ICdpEngine
/// @notice Over-collateralised debt positions: OXMR (12 decimals) in, OUSD (18 decimals) out.
/// @dev One position per address. All amounts are base units. Prices are USD per whole XMR, 18 decimals.
///      Debt grows with interest: a global index compounds every second at `borrowRatePerSecond` and the
///      debt of a position is its normalised debt times the index, rounded up. There is no fee on
///      borrowing. Accrued interest belongs to the treasury and is minted to it by `collectInterest`.
///      The same parameters are also readable in lending-market terms (`maxLtvBps`,
///      `liquidationThresholdBps`, `healthFactor`, `maxBorrow`, `liquidationPrice`, `borrowRatePerYear`);
///      these views describe the rules, they do not change them.
///      Nobody, including the owner, can move the collateral of a position except through `withdraw` (by its
///      owner) and `liquidate` (below the liquidation threshold, at the bonus price).
interface ICdpEngine {
    // ---------------------------------------------------------------- events

    /// @notice `owner` added collateral.
    event Deposited(address indexed owner, uint256 amount);
    /// @notice `owner` took collateral out.
    event Withdrawn(address indexed owner, uint256 amount);
    /// @notice `owner` borrowed `amount` OUSD.
    event Borrowed(address indexed owner, uint256 amount);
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
    /// @notice Interest was added to every debt: the index is now `borrowIndex` (27 decimals).
    event InterestAccrued(uint256 borrowIndex);
    /// @notice `amount` OUSD of accrued interest was minted to `treasury`.
    event InterestCollected(address indexed treasury, uint256 amount);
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
    ///      and the position must stay at or above the borrow ratio (200% by default, a loan to value of
    ///      50%), counting the interest accrued up to this block.
    /// @param amount OXMR base units (12 decimals).
    function withdraw(uint256 amount) external;

    /// @notice Mints `amount` OUSD to the caller and adds `amount` to the caller's debt.
    /// @dev Callable by anyone with collateral. Reverts if paused, oracle invalid, resulting debt below
    ///      `minDebt`, a ceiling would be exceeded or the position would be below the borrow ratio. Both
    ///      ceilings count `totalDebt() + badDebt`, interest included. The debt can rise by a few base units
    ///      more than `amount` (normalised debt rounds up). `maxBorrow` gives the largest accepted amount.
    /// @param amount OUSD base units (18 decimals).
    function borrow(uint256 amount) external;

    /// @notice Burns `amount` of the caller's OUSD against the debt of `owner` (the caller may be someone else).
    /// @dev Callable by anyone; always works (paused, oracle invalid). The debt is taken as of this block,
    ///      interest included. `amount` above the debt is capped at the debt, so `type(uint256).max` repays
    ///      everything and leaves exactly zero. A smaller amount is credited rounded down (the remaining debt
    ///      can be a few base units above `debt - amount`). Reverts if the remaining debt would be between 0
    ///      and `minDebt`, or if there is nothing to repay.
    /// @param owner Position whose debt is reduced.
    /// @param amount OUSD base units (18 decimals).
    function repay(address owner, uint256 amount) external;

    /// @notice Repays part of the debt of an unhealthy position and receives its collateral at a discount.
    /// @dev Callable by anyone while the position is below the liquidation threshold and the oracle is valid.
    ///      Debt, close factor, bonus and bad debt are computed on the debt as of this block, interest
    ///      included. The caller burns OUSD and receives OXMR worth at most `repayAmount * (1 + bonus)`. If that is more
    ///      than the position holds, the caller receives everything and pays only the matching amount; the
    ///      debt that remains is booked as `badDebt`. Interaction with `minDebt`: the close factor becomes
    ///      100% if the remainder would be below `minDebt`, and a result between 0 and `minDebt` reverts.
    ///      The debt grows between a quote and the transaction, so an amount read from `maxRepay` earlier
    ///      can leave a few base units when the close factor is 100%: `type(uint256).max` means
    ///      "`maxRepay(owner)` as of this block". Every other amount above that limit reverts.
    /// @param owner Position to liquidate.
    /// @param repayAmount OUSD the caller is willing to burn, or `type(uint256).max` for the limit of this block.
    function liquidate(address owner, uint256 repayAmount) external;

    /// @notice Burns `amount` of the caller's OUSD against the public bad debt.
    /// @dev Callable by anyone; meant for the treasury, which holds the interest income. Does not need the
    ///      oracle. Nothing covers bad debt automatically.
    /// @param amount OUSD base units (18 decimals), at most `badDebt()`.
    function coverBadDebt(uint256 amount) external;

    /// @notice Brings the interest index to the current block.
    /// @dev Callable by anyone; always works. Every function that reads a debt does this itself, so calling
    ///      it is never required. A second call in the same block changes nothing.
    /// @return index The index after the call, 27 decimals.
    function accrue() external returns (uint256 index);

    /// @notice Mints the accrued interest that has not been minted yet to the treasury.
    /// @dev Callable by anyone; always works; the receiver is fixed. Mints `pendingInterest()` (nothing when
    ///      it is zero). The interest is minted when it accrues to the debts, not when borrowers pay it,
    ///      exactly as the former borrow fee was minted when it was added to the debt. It is not used to
    ///      cover `badDebt`; the treasury does that with `coverBadDebt`.
    /// @return amount OUSD minted to the treasury.
    function collectInterest() external returns (uint256 amount);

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

    /// @notice Sets the interest rate as a per-second factor with 27 decimals (`1e27` = no interest).
    /// @dev Owner only. Range `[MIN_BORROW_RATE_PER_SECOND, MAX_BORROW_RATE_PER_SECOND]`: 0% to 20% a year
    ///      compounded. Interest up to this block is accrued at the old rate first; the new rate applies
    ///      from this block on, to every position.
    /// @param newValue New per-second factor, the 31,536,000th root of `1 + yearly rate`, in ray.
    function setBorrowRatePerSecond(uint256 newValue) external;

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
    /// @dev Callable by anyone (view). The debt includes the interest up to the current block, whether or
    ///      not anybody called `accrue`.
    /// @param owner Position owner.
    /// @return collateral OXMR base units.
    /// @return debt OUSD base units, `ceil(normalisedDebt * borrowIndex / 1e27)`.
    function position(address owner) external view returns (uint256 collateral, uint256 debt);

    /// @notice Normalised debt of `owner`: the stored number that the index turns into a debt.
    /// @dev Callable by anyone (view). Changes only when the debt of `owner` is borrowed, repaid or
    ///      liquidated.
    /// @param owner Position owner.
    function normalisedDebtOf(address owner) external view returns (uint256);

    /// @notice Sum of the normalised debts of all positions.
    /// @dev Callable by anyone (view).
    function totalNormalisedDebt() external view returns (uint256);

    /// @notice The interest index at the current block, 27 decimals. Starts at `1e27`, never decreases.
    /// @dev Callable by anyone (view). Capped at one billion times its start; one accrual compounds at
    ///      most 100 years (see `InterestMath`).
    function borrowIndex() external view returns (uint256);

    /// @notice Time of the last stored accrual.
    /// @dev Callable by anyone (view).
    function lastAccrual() external view returns (uint256);

    /// @notice Interest rate as a per-second factor, 27 decimals (`1e27` = no interest).
    /// @dev Callable by anyone (view).
    function borrowRatePerSecond() external view returns (uint256);

    /// @notice Interest rate per year, compounded, 18 decimals (`0.03e18` = 3% a year).
    /// @dev Callable by anyone (view). `borrowRatePerSecond ** 365 days - 1`, rounded to the nearest unit.
    function borrowRatePerYear() external view returns (uint256);

    /// @notice Accrued interest (and rounding dust) not yet minted to the treasury.
    /// @dev Callable by anyone (view). `totalDebt() + badDebt() + totalBurned() - totalMinted()`.
    function pendingInterest() external view returns (uint256);

    /// @notice All OUSD this engine ever minted: borrowed amounts and collected interest.
    /// @dev Callable by anyone (view).
    function totalMinted() external view returns (uint256);

    /// @notice All OUSD this engine ever burned: repayments, liquidation repayments, covered bad debt.
    /// @dev Callable by anyone (view).
    function totalBurned() external view returns (uint256);

    /// @notice Highest loan to value at which `borrow` and `withdraw` are allowed, basis points.
    /// @dev Callable by anyone (view). `floor(10_000 * 10_000 / borrowRatioBps)`: 5,000 (50%) for the default
    ///      ratio of 200%. A description of `borrowRatioBps`, which stays the stored parameter and the only
    ///      number used in checks.
    function maxLtvBps() external view returns (uint256);

    /// @notice Loan to value above which a position can be liquidated, basis points.
    /// @dev Callable by anyone (view). `ceil(10_000 * 10_000 / liquidationRatioBps)`: 6,667 (66.67%) for the
    ///      default ratio of 150%, whose exact value is 66.666...%. The checks use `liquidationRatioBps`
    ///      itself, never this number; it is rounded up so that reading it as the rule would not call any
    ///      position liquidatable that the exact rule calls safe.
    function liquidationThresholdBps() external view returns (uint256);

    /// @notice Health factor of `owner`, 18 decimals: below `1e18` the position can be liquidated.
    /// @dev Callable by anyone (view). `floor(collateral value * 10_000 * 1e18 / (debt * liquidationRatioBps))`
    ///      with the collateral value rounded down, exactly the rule of `liquidate`: the result is below
    ///      `1e18` iff `isLiquidatable(owner)`. `type(uint256).max` when there is no debt. Reverts with
    ///      `OracleInvalid` when there is debt and no valid price.
    /// @param owner Position owner.
    function healthFactor(address owner) external view returns (uint256);

    /// @notice Largest `amount` that `borrow` would accept from `owner` in this block.
    /// @dev Callable by anyone (view). Applies the borrow ratio, both ceilings and `minDebt`; 0 when
    ///      borrowing is paused, the oracle is invalid or nothing can be borrowed.
    /// @param owner Position owner.
    function maxBorrow(address owner) external view returns (uint256);

    /// @notice Price (USD per whole XMR, 18 decimals) below which `owner` can be liquidated.
    /// @dev Callable by anyone (view); does not read the oracle. The position can be liquidated at every
    ///      valid price below the result and at none from the result up. 0 when there is no debt;
    ///      `type(uint256).max` for debt without collateral.
    /// @param owner Position owner.
    function liquidationPrice(address owner) external view returns (uint256);

    /// @notice True iff the oracle is valid and the position of `owner` is below the liquidation threshold.
    /// @dev Callable by anyone (view).
    /// @param owner Position owner.
    function isLiquidatable(address owner) external view returns (bool);

    /// @notice Largest `repayAmount` that `liquidate` accepts for `owner` (before the collateral limit).
    /// @dev Callable by anyone (view). Applies the close factor and its 100% exception to the debt of the
    ///      current block; it grows with interest, see `liquidate` for sending "the limit" itself.
    /// @param owner Position owner.
    function maxRepay(address owner) external view returns (uint256);

    /// @notice Debt of all positions together at the current block, interest included.
    /// @dev Callable by anyone (view). `ceil(totalNormalisedDebt * borrowIndex / 1e27)`. Each position's debt
    ///      is rounded up on its own, so the sum of the position debts is between this number and this
    ///      number plus the count of positions with debt minus one.
    function totalDebt() external view returns (uint256);

    /// @notice Sum of all recorded collateral.
    /// @dev Callable by anyone (view). Equals the engine's OXMR balance unless someone donated.
    function totalCollateral() external view returns (uint256);

    /// @notice Debt left over from liquidations that emptied a position; OUSD that nothing backs.
    /// @dev Callable by anyone (view).
    function badDebt() external view returns (uint256);

    /// @notice The hard ceiling on `totalDebt() + badDebt` (interest included), applied to new borrowing.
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

    /// @notice Receiver of the interest; fixed at deployment.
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

    /// @notice Minimum non-zero debt.
    /// @dev Callable by anyone (view).
    function minDebt() external view returns (uint256);

    /// @notice Dynamic ceiling share, basis points of the DAI reserve.
    /// @dev Callable by anyone (view).
    function ceilingBps() external view returns (uint256);
}
