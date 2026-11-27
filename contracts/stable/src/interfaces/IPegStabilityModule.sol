// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @title IPegStabilityModule
/// @notice Swaps DAI for OUSD and back at 1:1 minus a fee.
/// @dev Invariant: the DAI held (scaled to 18 decimals, rounded up) is never less than `ousdOutstanding`,
///      the OUSD this module minted and has not burned. Fees stay in the module as surplus DAI and can only
///      be sent to the treasury, and only the part above the backing.
interface IPegStabilityModule {
    /// @notice DAI was swapped for OUSD.
    event DaiToOusd(address indexed payer, address indexed to, uint256 daiIn, uint256 ousdOut, uint256 fee);
    /// @notice OUSD was swapped for DAI.
    event OusdToDai(address indexed payer, address indexed to, uint256 ousdIn, uint256 daiOut, uint256 fee);
    /// @notice Surplus DAI (fees and donations) was sent to the treasury.
    event FeesCollected(address indexed treasury, uint256 daiAmount);
    /// @notice A parameter changed.
    event ParameterSet(bytes32 indexed name, uint256 oldValue, uint256 newValue);

    /// @notice A constructor argument is invalid.
    error InvalidConfig();
    /// @notice The amount is zero, or small enough that the result rounds to zero.
    error ZeroAmount();
    /// @notice The mint would take the module above `daiCap`.
    error CapExceeded();
    /// @notice More OUSD was offered than this module has minted and still backs.
    error InsufficientLiquidity();
    /// @notice The DAI token did not transfer exactly the requested amount.
    error UnexpectedTransferAmount();
    /// @notice A parameter is outside its hard-coded range.
    error ParameterOutOfRange(bytes32 name);

    /// @notice Pays `daiIn` DAI and mints OUSD to `to`: `daiIn` (as 18 decimals) minus the fee.
    /// @dev Callable by anyone; needs a DAI allowance. The fee rounds up. Reverts above the cap.
    /// @param daiIn DAI base units to pay.
    /// @param to Receiver of the OUSD.
    /// @return ousdOut OUSD minted.
    function swapDaiForOusd(uint256 daiIn, address to) external returns (uint256 ousdOut);

    /// @notice Burns `ousdIn` OUSD of the caller and sends DAI to `to`: `ousdIn` minus the fee, rounded down.
    /// @dev Callable by anyone. At most `ousdOutstanding` can be redeemed in total.
    /// @param ousdIn OUSD base units to burn.
    /// @param to Receiver of the DAI.
    /// @return daiOut DAI sent, in DAI base units.
    function swapOusdForDai(uint256 ousdIn, address to) external returns (uint256 daiOut);

    /// @notice Sends the DAI above the backing to the treasury.
    /// @dev Callable by anyone; the destination is fixed.
    /// @return amount DAI sent.
    function collectFees() external returns (uint256 amount);

    /// @notice Sets the fee in basis points, same for both directions.
    /// @dev Owner only. Range `[0, MAX_FEE_BPS]`.
    /// @param newValue New fee.
    function setFeeBps(uint256 newValue) external;

    /// @notice Sets the cap on the OUSD outstanding, in DAI base units.
    /// @dev Owner only. At most `ABSOLUTE_MAX_CAP` (as 18 decimals). Lowering never blocks redemptions.
    /// @param newValue New cap.
    function setDaiCap(uint256 newValue) external;

    /// @notice DAI above the backing that `collectFees` would send.
    /// @dev Callable by anyone (view).
    function surplusDai() external view returns (uint256);

    /// @notice OUSD minted by this module and not yet burned by it.
    /// @dev Callable by anyone (view).
    function ousdOutstanding() external view returns (uint256);

    /// @notice Fee in basis points.
    /// @dev Callable by anyone (view).
    function feeBps() external view returns (uint256);

    /// @notice Cap on the OUSD outstanding, expressed in DAI base units.
    /// @dev Callable by anyone (view).
    function daiCap() external view returns (uint256);

    /// @notice Receiver of the fees; fixed at deployment.
    /// @dev Callable by anyone (view).
    function treasury() external view returns (address);

    /// @notice `10 ** (18 - daiDecimals)`.
    /// @dev Callable by anyone (view).
    function daiScale() external view returns (uint256);
}
