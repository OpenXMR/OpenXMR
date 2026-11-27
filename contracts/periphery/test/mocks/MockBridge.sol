// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IXmrBridge} from "../../src/interfaces/IXmrBridge.sol";

/// @dev Stand-in for OXMR (SPEC 4.1): 12 decimals, minted only by the bridge that deployed it. Test only.
contract MockOXMR is ERC20 {
    address public immutable BRIDGE = msg.sender;

    constructor() ERC20("Wrapped Monero", "OXMR") {}

    function decimals() public pure override returns (uint8) {
        return 12;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == BRIDGE, "MockOXMR: only bridge");
        _mint(to, amount);
    }
}

/// @dev Stand-in for XmrBridge (SPEC 4.1) with the parts `DepositSwapper` uses: routes and the
///      cumulative per-route mint counter. `mintTo` replaces the signer-authorised `mint`. Test only.
contract MockBridge is IXmrBridge {
    MockOXMR private immutable OXMR = new MockOXMR();

    uint32 public nextRouteIndex = 1;
    /// @dev When non-zero, `registerRoute` returns this index again instead of a fresh one. Models a
    ///      bridge that breaks the "every route index is new" property.
    uint32 public forcedRouteIndex;
    mapping(uint32 => address) public routes;
    mapping(uint32 => uint256) public mintedByRoute;

    event RouteRegistered(uint32 indexed index, address indexed recipient, address indexed registrant);

    function oxmr() external view returns (address) {
        return address(OXMR);
    }

    function registerRoute(address recipient) external returns (uint32 index) {
        require(recipient != address(0), "MockBridge: zero recipient");
        if (forcedRouteIndex != 0) return forcedRouteIndex;
        index = nextRouteIndex++;
        routes[index] = recipient;
        emit RouteRegistered(index, recipient, msg.sender);
    }

    function setForcedRouteIndex(uint32 index) external {
        forcedRouteIndex = index;
    }

    /// @dev Mints `amount` OXMR to the recipient of `routeIndex` and counts it, as a confirmed deposit does.
    function mintTo(uint32 routeIndex, uint256 amount) external {
        address recipient = routes[routeIndex];
        require(recipient != address(0), "MockBridge: unknown route");
        mintedByRoute[routeIndex] += amount;
        OXMR.mint(recipient, amount);
    }
}
