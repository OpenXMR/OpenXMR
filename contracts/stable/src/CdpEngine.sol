// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ICdpEngine} from "./interfaces/ICdpEngine.sol";
import {IPriceOracle} from "./interfaces/IPriceOracle.sol";
import {IOUSD} from "./interfaces/IOUSD.sol";
import {IUniswapV2PairMinimal} from "./interfaces/external/IUniswapV2PairMinimal.sol";
import {StableMath} from "./libraries/StableMath.sol";

/// @title CdpEngine
/// @notice OXMR-backed debt positions that mint OUSD. See `ICdpEngine` for the behaviour of each function.
/// @dev Accounting statement (checked by the invariant tests): with `minted` and `burned` the sums of all
///      OUSD this engine ever minted or burned,
///      `minted - burned == totalDebt + badDebt`, and `totalDebt == Σ position.debt`.
///      Together with the PSM: `OUSD.totalSupply() == totalDebt + badDebt + psm.ousdOutstanding()`.
///      Borrow fees are part of the debt (minted to the treasury, repaid by the borrower), so there is no
///      separate fee term.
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
    uint256 public constant MAX_BORROW_FEE_BPS = 200;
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
    uint256 public constant DEFAULT_BORROW_FEE_BPS = 50;
    uint256 public constant DEFAULT_MIN_DEBT = 50e18;
    uint256 public constant DEFAULT_CEILING_BPS = 1_000;

    bytes32 private constant N_BORROW_RATIO = "borrowRatioBps";
    bytes32 private constant N_LIQ_RATIO = "liquidationRatioBps";
    bytes32 private constant N_BONUS = "liquidationBonusBps";
    bytes32 private constant N_CLOSE = "closeFactorBps";
    bytes32 private constant N_FEE = "borrowFeeBps";
    bytes32 private constant N_MIN_DEBT = "minDebt";
    bytes32 private constant N_CEILING_BPS = "ceilingBps";
    bytes32 private constant N_HARD_CEILING = "debtCeiling";

    // ------------------------------------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------------------------------------

    struct Position {
        uint256 collateral;
        uint256 debt;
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
    uint256 public totalDebt;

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
    uint256 public borrowFeeBps = DEFAULT_BORROW_FEE_BPS;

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
    /// @param treasury_ Receiver of borrow fees.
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

        if (pos.debt != 0) {
            uint256 p = _validPrice();
            if (!StableMath.isCollateralised(pos.collateral, pos.debt, p, borrowRatioBps)) {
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

        Position storage pos = _positions[msg.sender];
        uint256 fee = StableMath.feeUp(amount, borrowFeeBps);
        uint256 newDebt = pos.debt + amount + fee;
        if (newDebt < minDebt) revert BelowMinDebt();
        uint256 newOutstanding = totalDebt + badDebt + amount + fee;
        if (newOutstanding > hardDebtCeiling) revert HardCeilingExceeded();
        if (newOutstanding > dynamicDebtCeiling()) revert DynamicCeilingExceeded();
        if (!StableMath.isCollateralised(pos.collateral, newDebt, p, borrowRatioBps)) revert Undercollateralised();

        pos.debt = newDebt;
        totalDebt += amount + fee;
        ousd.mint(msg.sender, amount);
        if (fee != 0) ousd.mint(treasury, fee);
        emit Borrowed(msg.sender, amount, fee);
    }

    /// @inheritdoc ICdpEngine
    function repay(address owner, uint256 amount) external nonReentrant {
        Position storage pos = _positions[owner];
        uint256 debt = pos.debt;
        uint256 pay = amount < debt ? amount : debt;
        if (pay == 0) revert NothingToRepay();
        uint256 remaining = debt - pay;
        if (remaining != 0 && remaining < minDebt) revert BelowMinDebt();

        pos.debt = remaining;
        totalDebt -= pay;
        ousd.burn(msg.sender, pay);
        emit Repaid(owner, msg.sender, pay);
    }

    /// @inheritdoc ICdpEngine
    function liquidate(address owner, uint256 repayAmount) external nonReentrant {
        uint256 p = _validPrice();
        Position storage pos = _positions[owner];
        uint256 debt = pos.debt;
        uint256 collateral = pos.collateral;
        if (debt == 0 || StableMath.isCollateralised(collateral, debt, p, liquidationRatioBps)) {
            revert PositionHealthy();
        }
        if (repayAmount == 0) revert ZeroAmount();
        uint256 limit = _maxRepay(debt);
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
            pos.debt = 0;
            totalDebt -= debt;
            badDebt += newBadDebt;
        } else {
            if (seized == 0) revert ZeroSeize();
            uint256 remaining = debt - repaid;
            if (remaining != 0 && remaining < minDebt) revert DustRemainder();
            pos.collateral = collateral - seized;
            pos.debt = remaining;
            totalDebt -= repaid;
        }
        totalCollateral -= seized;

        ousd.burn(msg.sender, repaid);
        collateralToken.safeTransfer(msg.sender, seized);
        emit Liquidated(owner, msg.sender, repaid, seized, newBadDebt);
    }

    /// @inheritdoc ICdpEngine
    function coverBadDebt(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (amount > badDebt) revert ExceedsBadDebt(badDebt);
        badDebt -= amount;
        ousd.burn(msg.sender, amount);
        emit BadDebtCovered(msg.sender, amount);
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
    function setBorrowFeeBps(uint256 newValue) external onlyOwner {
        if (newValue > MAX_BORROW_FEE_BPS) revert ParameterOutOfRange(N_FEE);
        emit ParameterSet(N_FEE, borrowFeeBps, newValue);
        borrowFeeBps = newValue;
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
        return (pos.collateral, pos.debt);
    }

    /// @inheritdoc ICdpEngine
    function isLiquidatable(address owner) external view returns (bool) {
        (uint256 p, bool ok) = oracle.price();
        if (!ok || p == 0) return false;
        Position storage pos = _positions[owner];
        return pos.debt != 0 && !StableMath.isCollateralised(pos.collateral, pos.debt, p, liquidationRatioBps);
    }

    /// @inheritdoc ICdpEngine
    function maxRepay(address owner) external view returns (uint256) {
        return _maxRepay(_positions[owner].debt);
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
