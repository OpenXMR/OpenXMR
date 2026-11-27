// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IOUSD} from "./interfaces/IOUSD.sol";
import {IPegStabilityModule} from "./interfaces/IPegStabilityModule.sol";
import {StableMath} from "./libraries/StableMath.sol";

/// @title PegStabilityModule
/// @notice DAI <-> OUSD at 1:1 minus a fee, always fully backed by DAI held here.
/// @dev Backing rule: `ceil(ousdOutstanding / daiScale) <= DAI.balanceOf(this)` after every call.
///      - Minting: all received DAI stays; only `amountIn - fee` OUSD is minted, so the fee is DAI that is not
///        backing anything (surplus).
///      - Redeeming: `ousdIn - fee` (rounded down) leaves as DAI while `ousdIn` is deducted from the
///        outstanding amount, so the balance drops by less than the outstanding amount.
///      - `collectFees` sends only the surplus above the backing to the treasury.
///      Owner (a timelock) can change the fee and the cap inside fixed ranges, nothing else: it cannot take
///      DAI out. A DAI that depegs below one dollar is the module's main risk and is bounded by the cap.
contract PegStabilityModule is IPegStabilityModule, Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @dev Largest fee the owner can set: 5%.
    uint256 public constant MAX_FEE_BPS = 500;

    /// @dev Largest cap the owner can set, as an 18-decimal value: 5,000,000.
    uint256 public constant ABSOLUTE_MAX_CAP = 5_000_000e18;

    bytes32 private constant FEE = "feeBps";
    bytes32 private constant CAP = "daiCap";

    /// @notice The stablecoin.
    IOUSD public immutable ousd;

    /// @notice The DAI token (18 decimals, or fewer).
    IERC20 public immutable dai;

    /// @inheritdoc IPegStabilityModule
    uint256 public immutable daiScale;

    /// @inheritdoc IPegStabilityModule
    address public immutable treasury;

    /// @inheritdoc IPegStabilityModule
    uint256 public feeBps;

    /// @inheritdoc IPegStabilityModule
    uint256 public daiCap;

    /// @inheritdoc IPegStabilityModule
    uint256 public ousdOutstanding;

    /// @notice Deploys the module. `ousd_` must already list this address as a minter.
    /// @dev Callable by anyone (deployment).
    /// @param ousd_ The OUSD token (18 decimals).
    /// @param dai_ The DAI token.
    /// @param treasury_ Receiver of fees.
    /// @param owner_ Owner (the timelock).
    /// @param feeBps_ Initial fee, at most `MAX_FEE_BPS` (default 10 = 0.1%).
    /// @param daiCap_ Initial cap in DAI base units.
    constructor(address ousd_, address dai_, address treasury_, address owner_, uint256 feeBps_, uint256 daiCap_)
        Ownable(owner_)
    {
        if (treasury_ == address(0) || ousd_.code.length == 0 || dai_.code.length == 0) revert InvalidConfig();
        if (IERC20Metadata(ousd_).decimals() != 18) revert InvalidConfig();
        uint8 daiDecimals = IERC20Metadata(dai_).decimals();
        if (daiDecimals > 18) revert InvalidConfig();
        if (!IOUSD(ousd_).isMinter(address(this))) revert InvalidConfig();
        if (feeBps_ > MAX_FEE_BPS) revert ParameterOutOfRange(FEE);
        uint256 scale = StableMath.scaleTo18(daiDecimals);
        if (daiCap_ > ABSOLUTE_MAX_CAP / scale) revert ParameterOutOfRange(CAP);

        ousd = IOUSD(ousd_);
        dai = IERC20(dai_);
        daiScale = scale;
        treasury = treasury_;
        feeBps = feeBps_;
        daiCap = daiCap_;
    }

    /// @inheritdoc IPegStabilityModule
    function swapDaiForOusd(uint256 daiIn, address to) external nonReentrant returns (uint256 ousdOut) {
        if (daiIn == 0) revert ZeroAmount();
        uint256 gross = StableMath.to18(daiIn, daiScale);
        uint256 fee = StableMath.feeUp(gross, feeBps);
        ousdOut = gross - fee;
        if (ousdOut == 0) revert ZeroAmount();
        uint256 newOutstanding = ousdOutstanding + ousdOut;
        if (newOutstanding > StableMath.to18(daiCap, daiScale)) revert CapExceeded();

        ousdOutstanding = newOutstanding;
        uint256 balanceBefore = dai.balanceOf(address(this));
        dai.safeTransferFrom(msg.sender, address(this), daiIn);
        if (dai.balanceOf(address(this)) - balanceBefore != daiIn) revert UnexpectedTransferAmount();
        ousd.mint(to, ousdOut);
        emit DaiToOusd(msg.sender, to, daiIn, ousdOut, fee);
    }

    /// @inheritdoc IPegStabilityModule
    function swapOusdForDai(uint256 ousdIn, address to) external nonReentrant returns (uint256 daiOut) {
        if (ousdIn == 0) revert ZeroAmount();
        if (ousdIn > ousdOutstanding) revert InsufficientLiquidity();
        uint256 fee = StableMath.feeUp(ousdIn, feeBps);
        daiOut = StableMath.from18Down(ousdIn - fee, daiScale);
        if (daiOut == 0) revert ZeroAmount();

        ousdOutstanding -= ousdIn;
        ousd.burn(msg.sender, ousdIn);
        dai.safeTransfer(to, daiOut);
        emit OusdToDai(msg.sender, to, ousdIn, daiOut, fee);
    }

    /// @inheritdoc IPegStabilityModule
    function collectFees() external nonReentrant returns (uint256 amount) {
        amount = surplusDai();
        if (amount == 0) return 0;
        dai.safeTransfer(treasury, amount);
        emit FeesCollected(treasury, amount);
    }

    /// @inheritdoc IPegStabilityModule
    function setFeeBps(uint256 newValue) external onlyOwner {
        if (newValue > MAX_FEE_BPS) revert ParameterOutOfRange(FEE);
        emit ParameterSet(FEE, feeBps, newValue);
        feeBps = newValue;
    }

    /// @inheritdoc IPegStabilityModule
    function setDaiCap(uint256 newValue) external onlyOwner {
        if (newValue > ABSOLUTE_MAX_CAP / daiScale) revert ParameterOutOfRange(CAP);
        emit ParameterSet(CAP, daiCap, newValue);
        daiCap = newValue;
    }

    /// @inheritdoc IPegStabilityModule
    function surplusDai() public view returns (uint256) {
        uint256 required = _ceilDiv(ousdOutstanding, daiScale);
        uint256 balance = dai.balanceOf(address(this));
        return balance > required ? balance - required : 0;
    }

    /// @dev `ceil(a / b)` for `b > 0`.
    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }
}
