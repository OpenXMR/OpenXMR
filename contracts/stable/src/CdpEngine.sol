// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ICdpEngine} from "./interfaces/ICdpEngine.sol";
import {IPriceOracle} from "./interfaces/IPriceOracle.sol";
import {IOUSD} from "./interfaces/IOUSD.sol";
import {IUniswapV2PairMinimal} from "./interfaces/external/IUniswapV2PairMinimal.sol";
import {StableMath} from "./libraries/StableMath.sol";
import {InterestMath} from "./libraries/InterestMath.sol";

/// @title CdpEngine
/// @notice OXMR-backed debt positions that mint OUSD. See `ICdpEngine` for the behaviour of each function.
/// @dev Interest: a global index grows every second at `borrowRatePerSecond` (`InterestMath`, MakerDAO's
///      `rpow` formulation). A position stores normalised debt; its debt is
///      `ceil(normalisedDebt * index / 1e27)`. There is no fee on borrowing.
///
///      Accounting statement (checked by the invariant tests). `totalMinted` and `totalBurned` are the
///      sums of all OUSD this engine ever minted or burned, and
///      `totalDebt() = ceil(totalNormalisedDebt * index / 1e27)`. Then, exactly,
///      `totalMinted - totalBurned == totalDebt() + badDebt - pendingInterest()`,
///      where `pendingInterest()` is the interest (and rounding dust) that accrued and has not been minted
///      to the treasury yet; `collectInterest()` mints it. Together with the PSM:
///      `OUSD.totalSupply() == totalDebt() + badDebt + psm.ousdOutstanding() - pendingInterest()`.
///      `pendingInterest()` can never be negative: every operation changes
///      `totalDebt() + badDebt + totalBurned - totalMinted` by zero or more (borrowing adds normalised debt
///      rounded up, repaying removes it rounded down, the index only grows).
///      Position debts are rounded up one by one, so `totalDebt() <= Σ position debt <= totalDebt() + n - 1`
///      for `n` positions with debt: OUSD supply is never above the debts that back it.
///
///      Safety notes: every state-changing function is `nonReentrant`; collateral and OUSD move after the
///      accounting is updated; a fee-on-transfer collateral is rejected on deposit.
///      The owner is a timelock. It can change parameters only inside the ranges below and replace the oracle
///      only after `ORACLE_DELAY`. No function lets anybody mint OUSD or move collateral freely.
contract CdpEngine is ICdpEngine, Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------------------------------------
    // Hard-coded ranges (see README for the reasoning)
    // ------------------------------------------------------------------------------------------------

    uint256 public constant MIN_BORROW_RATIO_BPS = 15_000;
    uint256 public constant MAX_BORROW_RATIO_BPS = 40_000;
    uint256 public constant MIN_LIQUIDATION_RATIO_BPS = 12_000;
    uint256 public constant MAX_LIQUIDATION_RATIO_BPS = 17_500;
    /// @dev Minimum distance between the borrow ratio and the liquidation threshold.
    uint256 public constant MIN_RATIO_GAP_BPS = 1_000;
    /// @dev `liquidationRatio >= 100% + bonus + this`: a position at the threshold can pay its bonus.
    uint256 public constant SOLVENCY_MARGIN_BPS = 500;
    uint256 public constant MIN_BONUS_BPS = 200;
    uint256 public constant MAX_BONUS_BPS = 2_000;
    uint256 public constant MIN_CLOSE_FACTOR_BPS = 2_000;
    /// @dev Lowest per-second rate: `1e27`, no interest.
    uint256 public constant MIN_BORROW_RATE_PER_SECOND = InterestMath.RAY;
    /// @dev Highest per-second rate: 20% a year compounded (`rate ** 365 days = 1.20`).
    uint256 public constant MAX_BORROW_RATE_PER_SECOND = 1_000000005781378656804591712;
    uint256 public constant MIN_MIN_DEBT = 10e18;
    uint256 public constant MAX_MIN_DEBT = 5_000e18;
    uint256 public constant MIN_CEILING_BPS = 100;
    uint256 public constant MAX_CEILING_BPS = 3_000;
    /// @dev The hard ceiling can never be set above one million OUSD (experimental system).
    uint256 public constant ABSOLUTE_MAX_DEBT_CEILING = 1_000_000e18;
    /// @dev Delay between `proposeOracle` and the earliest `executeOracle`.
    uint256 public constant ORACLE_DELAY = 2 days;
    /// @dev How long after the delay a proposal can still be executed.
    uint256 public constant ORACLE_PROPOSAL_LIFETIME = 7 days;

    // Defaults.
    uint256 public constant DEFAULT_BORROW_RATIO_BPS = 20_000;
    uint256 public constant DEFAULT_LIQUIDATION_RATIO_BPS = 15_000;
    uint256 public constant DEFAULT_BONUS_BPS = 1_000;
    uint256 public constant DEFAULT_CLOSE_FACTOR_BPS = 5_000;
    /// @dev 3% a year compounded (`rate ** 365 days = 1.03`).
    uint256 public constant DEFAULT_BORROW_RATE_PER_SECOND = 1_000000000937303470807876289;
    uint256 public constant DEFAULT_MIN_DEBT = 50e18;
    uint256 public constant DEFAULT_CEILING_BPS = 1_000;

    bytes32 private constant N_BORROW_RATIO = "borrowRatioBps";
    bytes32 private constant N_LIQ_RATIO = "liquidationRatioBps";
    bytes32 private constant N_BONUS = "liquidationBonusBps";
    bytes32 private constant N_CLOSE = "closeFactorBps";
    bytes32 private constant N_RATE = "borrowRatePerSecond";
    bytes32 private constant N_MIN_DEBT = "minDebt";
    bytes32 private constant N_CEILING_BPS = "ceilingBps";
    bytes32 private constant N_HARD_CEILING = "debtCeiling";

    // ------------------------------------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------------------------------------

    struct Position {
        uint256 collateral;
        /// @dev Debt divided by the index: the debt is `ceil(normalisedDebt * index / 1e27)`.
        uint256 normalisedDebt;
    }

    /// @notice The stablecoin.
    IOUSD public immutable ousd;

    /// @notice The collateral token (OXMR, 12 decimals).
    IERC20 public immutable collateralToken;

    /// @notice The OXMR/DAI Uniswap v2 pair whose DAI reserve sets the dynamic ceiling.
    IUniswapV2PairMinimal public immutable pair;

    /// @dev True iff DAI is `token0` of the pair.
    bool private immutable _daiIsToken0;

    /// @dev Factor that turns DAI base units into 18 decimals.
    uint256 private immutable _daiScale;

    /// @inheritdoc ICdpEngine
    address public immutable treasury;

    /// @inheritdoc ICdpEngine
    IPriceOracle public oracle;

    /// @inheritdoc ICdpEngine
    address public guardian;

    /// @inheritdoc ICdpEngine
    bool public borrowingPaused;

    /// @inheritdoc ICdpEngine
    uint256 public totalNormalisedDebt;

    /// @inheritdoc ICdpEngine
    uint256 public totalMinted;

    /// @inheritdoc ICdpEngine
    uint256 public totalBurned;

    /// @inheritdoc ICdpEngine
    uint256 public borrowRatePerSecond = DEFAULT_BORROW_RATE_PER_SECOND;

    /// @inheritdoc ICdpEngine
    uint256 public lastAccrual;

    /// @dev The index as of `lastAccrual`, in ray. Starts at 1e27 and never decreases.
    uint256 private _borrowIndex = InterestMath.RAY;

    /// @inheritdoc ICdpEngine
    uint256 public totalCollateral;

    /// @inheritdoc ICdpEngine
    uint256 public badDebt;

    /// @inheritdoc ICdpEngine
    uint256 public hardDebtCeiling;

    /// @inheritdoc ICdpEngine
    uint256 public borrowRatioBps = DEFAULT_BORROW_RATIO_BPS;

    /// @inheritdoc ICdpEngine
    uint256 public liquidationRatioBps = DEFAULT_LIQUIDATION_RATIO_BPS;

    /// @inheritdoc ICdpEngine
    uint256 public liquidationBonusBps = DEFAULT_BONUS_BPS;

    /// @inheritdoc ICdpEngine
    uint256 public closeFactorBps = DEFAULT_CLOSE_FACTOR_BPS;

    /// @inheritdoc ICdpEngine
    uint256 public minDebt = DEFAULT_MIN_DEBT;

    /// @inheritdoc ICdpEngine
    uint256 public ceilingBps = DEFAULT_CEILING_BPS;

    address private _pendingOracle;
    uint256 private _pendingOracleEta;

    mapping(address owner => Position) private _positions;

    // ------------------------------------------------------------------------------------------------
    // Construction
    // ------------------------------------------------------------------------------------------------

    /// @notice Deploys the engine with the default parameters. `ousd_` must already list this address as a minter.
    /// @dev Callable by anyone (deployment). Reverts if the collateral does not have 12 decimals, OUSD does
    ///      not have 18, DAI has more than 18, the pair is not a collateral/DAI pair, or the oracle gives no
    ///      valid price.
    /// @param ousd_ The OUSD token.
    /// @param collateral_ OXMR (12 decimals).
    /// @param pair_ Uniswap v2 pair of OXMR and DAI.
    /// @param oracle_ Price source (usually an `OracleRouter` or a `ChainlinkOracle`).
    /// @param owner_ Owner (the timelock).
    /// @param guardian_ Address that may pause borrowing (may be zero).
    /// @param treasury_ Receiver of the interest.
    /// @param hardDebtCeiling_ Initial hard ceiling, at most `ABSOLUTE_MAX_DEBT_CEILING`.
    constructor(
        address ousd_,
        address collateral_,
        address pair_,
        address oracle_,
        address owner_,
        address guardian_,
        address treasury_,
        uint256 hardDebtCeiling_
    ) Ownable(owner_) {
        if (treasury_ == address(0) || treasury_ == address(this)) revert InvalidConfig();
        if (ousd_.code.length == 0 || collateral_.code.length == 0 || pair_.code.length == 0) revert InvalidConfig();
        if (oracle_.code.length == 0) revert InvalidConfig();
        if (IERC20Metadata(ousd_).decimals() != 18) revert InvalidConfig();
        if (IERC20Metadata(collateral_).decimals() != 12) revert InvalidConfig();
        if (!IOUSD(ousd_).isMinter(address(this))) revert InvalidConfig();
        if (hardDebtCeiling_ > ABSOLUTE_MAX_DEBT_CEILING) revert ParameterOutOfRange(N_HARD_CEILING);

        address token0 = IUniswapV2PairMinimal(pair_).token0();
        address token1 = IUniswapV2PairMinimal(pair_).token1();
        if (token0 != collateral_ && token1 != collateral_) revert InvalidConfig();
        bool daiIsToken0 = token1 == collateral_;
        address dai = daiIsToken0 ? token0 : token1;
        uint8 daiDecimals = IERC20Metadata(dai).decimals();
        if (dai == collateral_ || daiDecimals > 18) revert InvalidConfig();
        (uint256 p, bool ok) = IPriceOracle(oracle_).price();
        if (!ok || p == 0) revert InvalidConfig();

        ousd = IOUSD(ousd_);
        collateralToken = IERC20(collateral_);
        pair = IUniswapV2PairMinimal(pair_);
        _daiIsToken0 = daiIsToken0;
        _daiScale = StableMath.scaleTo18(daiDecimals);
        oracle = IPriceOracle(oracle_);
        guardian = guardian_;
        treasury = treasury_;
        hardDebtCeiling = hardDebtCeiling_;
        lastAccrual = block.timestamp;
    }

    // ------------------------------------------------------------------------------------------------
    // User actions
    // ------------------------------------------------------------------------------------------------

    /// @inheritdoc ICdpEngine
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _positions[msg.sender].collateral += amount;
        totalCollateral += amount;

        uint256 balanceBefore = collateralToken.balanceOf(address(this));
        collateralToken.safeTransferFrom(msg.sender, address(this), amount);
        if (collateralToken.balanceOf(address(this)) - balanceBefore != amount) revert UnexpectedTransferAmount();
        emit Deposited(msg.sender, amount);
    }

    /// @inheritdoc ICdpEngine
    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Position storage pos = _positions[msg.sender];
        if (amount > pos.collateral) revert InsufficientCollateral();
        pos.collateral -= amount;
        totalCollateral -= amount;

        if (pos.normalisedDebt != 0) {
            uint256 p = _validPrice();
            uint256 debt = InterestMath.toDebt(pos.normalisedDebt, _accrue());
            if (!StableMath.isCollateralised(pos.collateral, debt, p, borrowRatioBps)) {
                revert Undercollateralised();
            }
        }
        collateralToken.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// @inheritdoc ICdpEngine
    function borrow(uint256 amount) external nonReentrant {
        if (borrowingPaused) revert BorrowingPaused();
        if (amount == 0) revert ZeroAmount();
        uint256 p = _validPrice();
        uint256 index = _accrue();

        Position storage pos = _positions[msg.sender];
        uint256 added = InterestMath.toNormalisedUp(amount, index);
        uint256 newNormalised = pos.normalisedDebt + added;
        uint256 newDebt = InterestMath.toDebt(newNormalised, index);
        if (newDebt < minDebt) revert BelowMinDebt();
        uint256 newTotalNormalised = totalNormalisedDebt + added;
        uint256 newOutstanding = InterestMath.toDebt(newTotalNormalised, index) + badDebt;
        if (newOutstanding > hardDebtCeiling) revert HardCeilingExceeded();
        if (newOutstanding > dynamicDebtCeiling()) revert DynamicCeilingExceeded();
        if (!StableMath.isCollateralised(pos.collateral, newDebt, p, borrowRatioBps)) revert Undercollateralised();

        pos.normalisedDebt = newNormalised;
        totalNormalisedDebt = newTotalNormalised;
        totalMinted += amount;
        ousd.mint(msg.sender, amount);
        emit Borrowed(msg.sender, amount);
    }

    /// @inheritdoc ICdpEngine
    function repay(address owner, uint256 amount) external nonReentrant {
        uint256 index = _accrue();
        Position storage pos = _positions[owner];
        uint256 normalised = pos.normalisedDebt;
        uint256 debt = InterestMath.toDebt(normalised, index);
        uint256 pay = amount < debt ? amount : debt;
        if (pay == 0) revert NothingToRepay();
        uint256 newNormalised = _normalisedAfterRepay(normalised, debt, pay, index);
        uint256 remaining = InterestMath.toDebt(newNormalised, index);
        if (remaining != 0 && remaining < minDebt) revert BelowMinDebt();

        pos.normalisedDebt = newNormalised;
        totalNormalisedDebt -= normalised - newNormalised;
        totalBurned += pay;
        ousd.burn(msg.sender, pay);
        emit Repaid(owner, msg.sender, pay);
    }

    /// @inheritdoc ICdpEngine
    function liquidate(address owner, uint256 repayAmount) external nonReentrant {
        uint256 p = _validPrice();
        uint256 index = _accrue();
        Position storage pos = _positions[owner];
        uint256 normalised = pos.normalisedDebt;
        uint256 debt = InterestMath.toDebt(normalised, index);
        uint256 collateral = pos.collateral;
        if (debt == 0 || StableMath.isCollateralised(collateral, debt, p, liquidationRatioBps)) {
            revert PositionHealthy();
        }
        if (repayAmount == 0) revert ZeroAmount();
        uint256 limit = _maxRepay(debt);
        // The debt grows every second: `type(uint256).max` asks for the limit of this block (see ICdpEngine).
        if (repayAmount == type(uint256).max) repayAmount = limit;
        if (repayAmount > limit) revert RepayTooLarge(limit);

        uint256 repaid = repayAmount;
        uint256 seized = StableMath.seizedCollateral(repaid, liquidationBonusBps, p);
        uint256 newBadDebt;
        if (seized >= collateral) {
            // Not enough collateral for the bonus price: the liquidator takes all of it and pays only what
            // it is worth (rounded up, never more than offered). The rest of the debt is bad debt.
            seized = collateral;
            uint256 needed = StableMath.repayForCollateral(collateral, liquidationBonusBps, p);
            if (needed < repaid) repaid = needed;
            newBadDebt = debt - repaid;
            pos.collateral = 0;
            pos.normalisedDebt = 0;
            totalNormalisedDebt -= normalised;
            badDebt += newBadDebt;
        } else {
            if (seized == 0) revert ZeroSeize();
            uint256 newNormalised = _normalisedAfterRepay(normalised, debt, repaid, index);
            uint256 remaining = InterestMath.toDebt(newNormalised, index);
            if (remaining != 0 && remaining < minDebt) revert DustRemainder();
            pos.collateral = collateral - seized;
            pos.normalisedDebt = newNormalised;
            totalNormalisedDebt -= normalised - newNormalised;
        }
        totalCollateral -= seized;
        totalBurned += repaid;

        ousd.burn(msg.sender, repaid);
        collateralToken.safeTransfer(msg.sender, seized);
        emit Liquidated(owner, msg.sender, repaid, seized, newBadDebt);
    }

    /// @inheritdoc ICdpEngine
    function coverBadDebt(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (amount > badDebt) revert ExceedsBadDebt(badDebt);
        badDebt -= amount;
        totalBurned += amount;
        ousd.burn(msg.sender, amount);
        emit BadDebtCovered(msg.sender, amount);
    }

    /// @inheritdoc ICdpEngine
    function accrue() external nonReentrant returns (uint256) {
        return _accrue();
    }

    /// @inheritdoc ICdpEngine
    function collectInterest() external nonReentrant returns (uint256 amount) {
        amount = _pendingInterest(_accrue());
        if (amount != 0) {
            totalMinted += amount;
            ousd.mint(treasury, amount);
            emit InterestCollected(treasury, amount);
        }
    }

    // ------------------------------------------------------------------------------------------------
    // Guardian and owner
    // ------------------------------------------------------------------------------------------------

    /// @inheritdoc ICdpEngine
    function pauseBorrowing() external {
        _checkGuardianOrOwner();
        borrowingPaused = true;
        emit BorrowingPausedSet(true, msg.sender);
    }

    /// @inheritdoc ICdpEngine
    function unpauseBorrowing() external {
        _checkGuardianOrOwner();
        borrowingPaused = false;
        emit BorrowingPausedSet(false, msg.sender);
    }

    /// @inheritdoc ICdpEngine
    function setGuardian(address newGuardian) external onlyOwner {
        emit GuardianSet(guardian, newGuardian);
        guardian = newGuardian;
    }

    /// @inheritdoc ICdpEngine
    function setBorrowRatioBps(uint256 newValue) external onlyOwner {
        if (
            newValue < MIN_BORROW_RATIO_BPS || newValue > MAX_BORROW_RATIO_BPS
                || newValue < liquidationRatioBps + MIN_RATIO_GAP_BPS
        ) revert ParameterOutOfRange(N_BORROW_RATIO);
        emit ParameterSet(N_BORROW_RATIO, borrowRatioBps, newValue);
        borrowRatioBps = newValue;
    }

    /// @inheritdoc ICdpEngine
    function setLiquidationRatioBps(uint256 newValue) external onlyOwner {
        if (
            newValue < MIN_LIQUIDATION_RATIO_BPS || newValue > MAX_LIQUIDATION_RATIO_BPS
                || newValue + MIN_RATIO_GAP_BPS > borrowRatioBps
                || newValue < StableMath.BPS + liquidationBonusBps + SOLVENCY_MARGIN_BPS
        ) revert ParameterOutOfRange(N_LIQ_RATIO);
        emit ParameterSet(N_LIQ_RATIO, liquidationRatioBps, newValue);
        liquidationRatioBps = newValue;
    }

    /// @inheritdoc ICdpEngine
    function setLiquidationBonusBps(uint256 newValue) external onlyOwner {
        if (
            newValue < MIN_BONUS_BPS || newValue > MAX_BONUS_BPS
                || StableMath.BPS + newValue + SOLVENCY_MARGIN_BPS > liquidationRatioBps
        ) revert ParameterOutOfRange(N_BONUS);
        emit ParameterSet(N_BONUS, liquidationBonusBps, newValue);
        liquidationBonusBps = newValue;
    }

    /// @inheritdoc ICdpEngine
    function setCloseFactorBps(uint256 newValue) external onlyOwner {
        if (newValue < MIN_CLOSE_FACTOR_BPS || newValue > StableMath.BPS) revert ParameterOutOfRange(N_CLOSE);
        emit ParameterSet(N_CLOSE, closeFactorBps, newValue);
        closeFactorBps = newValue;
    }

    /// @inheritdoc ICdpEngine
    function setBorrowRatePerSecond(uint256 newValue) external onlyOwner {
        if (newValue < MIN_BORROW_RATE_PER_SECOND || newValue > MAX_BORROW_RATE_PER_SECOND) {
            revert ParameterOutOfRange(N_RATE);
        }
        // Interest up to this moment is charged at the old rate.
        _accrue();
        emit ParameterSet(N_RATE, borrowRatePerSecond, newValue);
        borrowRatePerSecond = newValue;
    }

    /// @inheritdoc ICdpEngine
    function setMinDebt(uint256 newValue) external onlyOwner {
        if (newValue < MIN_MIN_DEBT || newValue > MAX_MIN_DEBT) revert ParameterOutOfRange(N_MIN_DEBT);
        emit ParameterSet(N_MIN_DEBT, minDebt, newValue);
        minDebt = newValue;
    }

    /// @inheritdoc ICdpEngine
    function setDebtCeiling(uint256 newValue) external onlyOwner {
        if (newValue > ABSOLUTE_MAX_DEBT_CEILING) revert ParameterOutOfRange(N_HARD_CEILING);
        emit ParameterSet(N_HARD_CEILING, hardDebtCeiling, newValue);
        hardDebtCeiling = newValue;
    }

    /// @inheritdoc ICdpEngine
    function setCeilingBps(uint256 newValue) external onlyOwner {
        if (newValue < MIN_CEILING_BPS || newValue > MAX_CEILING_BPS) revert ParameterOutOfRange(N_CEILING_BPS);
        emit ParameterSet(N_CEILING_BPS, ceilingBps, newValue);
        ceilingBps = newValue;
    }

    /// @inheritdoc ICdpEngine
    function proposeOracle(address newOracle) external onlyOwner {
        if (newOracle.code.length == 0 || newOracle == address(oracle)) revert InvalidOracle(newOracle);
        _pendingOracle = newOracle;
        _pendingOracleEta = block.timestamp + ORACLE_DELAY;
        emit OracleProposed(newOracle, _pendingOracleEta);
    }

    /// @inheritdoc ICdpEngine
    function executeOracle() external onlyOwner {
        address next = _pendingOracle;
        uint256 eta = _pendingOracleEta;
        if (next == address(0)) revert NoPendingOracle();
        if (block.timestamp < eta) revert OracleDelayNotPassed(eta);
        if (block.timestamp > eta + ORACLE_PROPOSAL_LIFETIME) revert OracleProposalExpired();
        (uint256 p, bool ok) = IPriceOracle(next).price();
        if (!ok || p == 0) revert InvalidOracle(next);

        delete _pendingOracle;
        delete _pendingOracleEta;
        emit OracleChanged(address(oracle), next);
        oracle = IPriceOracle(next);
    }

    /// @inheritdoc ICdpEngine
    function cancelOracleProposal() external onlyOwner {
        address next = _pendingOracle;
        if (next == address(0)) revert NoPendingOracle();
        delete _pendingOracle;
        delete _pendingOracleEta;
        emit OracleProposalCancelled(next);
    }

    // ------------------------------------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------------------------------------

    /// @inheritdoc ICdpEngine
    function position(address owner) external view returns (uint256 collateral, uint256 debt) {
        Position storage pos = _positions[owner];
        return (pos.collateral, InterestMath.toDebt(pos.normalisedDebt, borrowIndex()));
    }

    /// @inheritdoc ICdpEngine
    function normalisedDebtOf(address owner) external view returns (uint256) {
        return _positions[owner].normalisedDebt;
    }

    /// @inheritdoc ICdpEngine
    function isLiquidatable(address owner) external view returns (bool) {
        (uint256 p, bool ok) = oracle.price();
        if (!ok || p == 0) return false;
        Position storage pos = _positions[owner];
        uint256 debt = InterestMath.toDebt(pos.normalisedDebt, borrowIndex());
        return debt != 0 && !StableMath.isCollateralised(pos.collateral, debt, p, liquidationRatioBps);
    }

    /// @inheritdoc ICdpEngine
    function maxRepay(address owner) external view returns (uint256) {
        return _maxRepay(InterestMath.toDebt(_positions[owner].normalisedDebt, borrowIndex()));
    }

    /// @inheritdoc ICdpEngine
    function totalDebt() public view returns (uint256) {
        return InterestMath.toDebt(totalNormalisedDebt, borrowIndex());
    }

    /// @inheritdoc ICdpEngine
    function borrowIndex() public view returns (uint256) {
        return InterestMath.compound(_borrowIndex, borrowRatePerSecond, block.timestamp - lastAccrual);
    }

    /// @inheritdoc ICdpEngine
    function pendingInterest() external view returns (uint256) {
        return _pendingInterest(borrowIndex());
    }

    /// @inheritdoc ICdpEngine
    function borrowRatePerYear() external view returns (uint256) {
        return InterestMath.ratePerYear(borrowRatePerSecond);
    }

    /// @inheritdoc ICdpEngine
    function maxLtvBps() external view returns (uint256) {
        return StableMath.BPS * StableMath.BPS / borrowRatioBps;
    }

    /// @inheritdoc ICdpEngine
    function liquidationThresholdBps() external view returns (uint256) {
        return Math.ceilDiv(StableMath.BPS * StableMath.BPS, liquidationRatioBps);
    }

    /// @inheritdoc ICdpEngine
    function healthFactor(address owner) external view returns (uint256) {
        Position storage pos = _positions[owner];
        uint256 debt = InterestMath.toDebt(pos.normalisedDebt, borrowIndex());
        if (debt == 0) return type(uint256).max;
        return StableMath.healthFactor(pos.collateral, debt, _validPrice(), liquidationRatioBps);
    }

    /// @inheritdoc ICdpEngine
    function liquidationPrice(address owner) external view returns (uint256) {
        Position storage pos = _positions[owner];
        uint256 debt = InterestMath.toDebt(pos.normalisedDebt, borrowIndex());
        if (debt == 0) return 0;
        if (pos.collateral == 0) return type(uint256).max;
        return StableMath.liquidationPrice(pos.collateral, debt, liquidationRatioBps);
    }

    /// @inheritdoc ICdpEngine
    function maxBorrow(address owner) external view returns (uint256) {
        if (borrowingPaused) return 0;
        (uint256 p, bool ok) = oracle.price();
        if (!ok || p == 0) return 0;
        uint256 index = borrowIndex();
        Position storage pos = _positions[owner];

        // Largest normalised debt the collateral carries: ceil(n * index / RAY) <= maxDebt.
        uint256 room = InterestMath.toNormalisedDown(StableMath.maxDebt(pos.collateral, p, borrowRatioBps), index);
        if (room <= pos.normalisedDebt) return 0;
        room -= pos.normalisedDebt;

        // Largest normalised debt the two ceilings leave for everyone.
        uint256 ceiling = Math.min(hardDebtCeiling, dynamicDebtCeiling());
        if (ceiling <= badDebt) return 0;
        uint256 systemRoom = InterestMath.toNormalisedDown(ceiling - badDebt, index);
        if (systemRoom <= totalNormalisedDebt) return 0;
        room = Math.min(room, systemRoom - totalNormalisedDebt);

        // Largest amount whose normalised debt (rounded up) fits: floor(room * index / RAY).
        uint256 amount = Math.mulDiv(room, index, InterestMath.RAY);
        uint256 newDebt = InterestMath.toDebt(pos.normalisedDebt + InterestMath.toNormalisedUp(amount, index), index);
        return newDebt < minDebt ? 0 : amount;
    }

    /// @inheritdoc ICdpEngine
    function pendingOracle() external view returns (address oracleAddress, uint256 eta) {
        return (_pendingOracle, _pendingOracleEta);
    }

    /// @inheritdoc ICdpEngine
    function dynamicDebtCeiling() public view returns (uint256) {
        (uint112 reserve0, uint112 reserve1,) = pair.getReserves();
        uint256 daiReserve = _daiIsToken0 ? reserve0 : reserve1;
        return StableMath.ceilingFromReserve(daiReserve, _daiScale, ceilingBps);
    }

    // ------------------------------------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------------------------------------

    /// @dev Brings the index to the current block and returns it. Does nothing the second time in a block.
    function _accrue() private returns (uint256 index) {
        index = _borrowIndex;
        uint256 elapsed = block.timestamp - lastAccrual;
        if (elapsed == 0) return index;
        lastAccrual = block.timestamp;
        uint256 next = InterestMath.compound(index, borrowRatePerSecond, elapsed);
        if (next != index) {
            _borrowIndex = next;
            index = next;
            emit InterestAccrued(next);
        }
    }

    /// @dev Interest and rounding dust not yet minted to the treasury; see the accounting statement above.
    function _pendingInterest(uint256 index) private view returns (uint256) {
        return InterestMath.toDebt(totalNormalisedDebt, index) + badDebt + totalBurned - totalMinted;
    }

    /// @dev Normalised debt left after `pay` of `debt` is repaid. Paying the whole debt leaves exactly zero;
    ///      a smaller payment removes its normalised value rounded down, which is always less than
    ///      `normalised` (`floor(pay * RAY / index) >= normalised` would mean `pay >= debt`).
    function _normalisedAfterRepay(uint256 normalised, uint256 debt, uint256 pay, uint256 index)
        private
        pure
        returns (uint256)
    {
        if (pay >= debt) return 0;
        return normalised - InterestMath.toNormalisedDown(pay, index);
    }

    /// @dev Close factor with its 100% exception when the remainder would be below `minDebt`.
    function _maxRepay(uint256 debt) private view returns (uint256) {
        uint256 cap = StableMath.closeFactorCap(debt, closeFactorBps);
        return debt - cap < minDebt ? debt : cap;
    }

    /// @dev Price that may be used for a decision; reverts when the oracle has none.
    function _validPrice() private view returns (uint256) {
        (uint256 p, bool ok) = oracle.price();
        if (!ok || p == 0) revert OracleInvalid();
        return p;
    }

    function _checkGuardianOrOwner() private view {
        if (msg.sender != owner() && msg.sender != guardian) revert Unauthorized();
    }
}
