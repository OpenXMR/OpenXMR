// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IGatedFactory} from "./interfaces/IUniswapV2.sol";
import {PoolGovernorTest} from "./PoolGovernor.t.sol";

/// @notice The whole `PoolGovernorTest` suite again, with the factory and pairs built by `contracts/amm`.
/// @dev Needs `forge build` to have run in `../amm` (reads `../amm/out/UniswapV2Factory.sol/UniswapV2Factory.json`,
///      allowed by `fs_permissions`). If that artifact does not exist or is not the gated factory, every test of
///      this contract is reported as skipped by `vm.skip`; nothing is faked.
contract PoolGovernorRealAmmTest is PoolGovernorTest {
    string internal constant FACTORY_ARTIFACT = "../amm/out/UniswapV2Factory.sol/UniswapV2Factory.json";

    function setUp() public override {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        if (!vm.exists(FACTORY_ARTIFACT) || !vm.contains(vm.readFile(FACTORY_ARTIFACT), "setPairCreator")) {
            vm.skip(true);
        }
        super.setUp();
    }

    function _deployFactory(address feeToSetter_, address pairCreator_) internal override returns (IGatedFactory) {
        bytes memory code = bytes.concat(vm.getCode(FACTORY_ARTIFACT), abi.encode(feeToSetter_, pairCreator_));
        address deployed;
        assembly ("memory-safe") {
            deployed := create(0, add(code, 0x20), mload(code))
        }
        require(deployed != address(0), "real factory deployment failed");
        return IGatedFactory(deployed);
    }
}
