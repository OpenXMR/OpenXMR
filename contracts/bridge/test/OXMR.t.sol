// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

import {IOXMR} from "../src/interfaces/IOXMR.sol";
import {OXMR} from "../src/OXMR.sol";

/// @notice Unit and fuzz tests for OXMR on its own. The test contract deploys the token and therefore
///         plays the role of the bridge.
contract OXMRTest is Test {
    // Copied from EIP-712 / EIP-2612, not from the contract.
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    IOXMR private token;

    address private alice = makeAddr("alice");
    address private bob = makeAddr("bob");

    function setUp() public {
        token = IOXMR(address(new OXMR()));
    }

    // ------------------------------------------------------------------ metadata

    function test_Metadata_NameSymbolDecimals() public view {
        assertEq(token.name(), "Open Monero");
        assertEq(token.symbol(), "OXMR");
        assertEq(token.decimals(), 12);
    }

    function test_Bridge_IsTheDeployer() public view {
        assertEq(token.bridge(), address(this));
    }

    function test_InitialSupply_IsZero() public view {
        assertEq(token.totalSupply(), 0);
    }

    function test_Eip712Domain_DescribesThePermitDomain() public view {
        (
            bytes1 fields,
            string memory name,
            string memory version,
            uint256 chainId,
            address verifyingContract,
            bytes32 salt,
            uint256[] memory extensions
        ) = token.eip712Domain();
        assertEq(fields, hex"0f");
        assertEq(name, "Open Monero");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifyingContract, address(token));
        assertEq(salt, bytes32(0));
        assertEq(extensions.length, 0);
        assertEq(token.DOMAIN_SEPARATOR(), _domainSeparator());
    }

    // ------------------------------------------------------------------ mint

    function test_Mint_ByBridge_CreditsRecipientAndSupply() public {
        vm.expectEmit(address(token));
        emit IERC20.Transfer(address(0), alice, 5e12);
        token.mint(alice, 5e12);

        assertEq(token.balanceOf(alice), 5e12);
        assertEq(token.totalSupply(), 5e12);
    }

    function test_RevertWhen_Mint_CallerIsNotBridge() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, alice));
        token.mint(alice, 1);
    }

    function testFuzz_RevertWhen_Mint_CallerIsNotBridge(address caller, address to, uint256 amount) public {
        vm.assume(caller != address(this));
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, caller));
        token.mint(to, amount);
        assertEq(token.totalSupply(), 0);
    }

    function test_RevertWhen_Mint_ToZeroAddress() public {
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InvalidReceiver.selector, address(0)));
        token.mint(address(0), 1);
    }

    // ------------------------------------------------------------------ bridgeBurn

    function test_BridgeBurn_ByBridge_NeedsNoAllowance() public {
        token.mint(alice, 5e12);
        assertEq(token.allowance(alice, address(this)), 0);

        vm.expectEmit(address(token));
        emit IERC20.Transfer(alice, address(0), 2e12);
        token.bridgeBurn(alice, 2e12);

        assertEq(token.balanceOf(alice), 3e12);
        assertEq(token.totalSupply(), 3e12);
    }

    function test_RevertWhen_BridgeBurn_CallerIsNotBridge() public {
        token.mint(alice, 5e12);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, bob));
        token.bridgeBurn(alice, 1);
    }

    function test_RevertWhen_BridgeBurn_HolderBurnsOwnTokensDirectly() public {
        token.mint(alice, 5e12);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, alice));
        token.bridgeBurn(alice, 1);
    }

    function testFuzz_RevertWhen_BridgeBurn_CallerIsNotBridge(address caller, uint256 amount) public {
        vm.assume(caller != address(this));
        token.mint(alice, 5e12);

        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(IOXMR.NotBridge.selector, caller));
        token.bridgeBurn(alice, amount);
        assertEq(token.balanceOf(alice), 5e12);
    }

    function test_RevertWhen_BridgeBurn_MoreThanBalance() public {
        token.mint(alice, 5e12);

        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, alice, 5e12, 5e12 + 1));
        token.bridgeBurn(alice, 5e12 + 1);
    }

    function testFuzz_MintThenBurn_SupplyArithmetic(uint256 minted, uint256 burned) public {
        burned = bound(burned, 0, minted);
        token.mint(alice, minted);
        token.bridgeBurn(alice, burned);

        assertEq(token.totalSupply(), minted - burned);
        assertEq(token.balanceOf(alice), minted - burned);
    }

    // ------------------------------------------------------------------ plain ERC-20 behaviour

    function test_Transfer_MovesBalance() public {
        token.mint(alice, 5e12);

        vm.prank(alice);
        assertTrue(token.transfer(bob, 2e12));

        assertEq(token.balanceOf(alice), 3e12);
        assertEq(token.balanceOf(bob), 2e12);
        assertEq(token.totalSupply(), 5e12);
    }

    function test_TransferFrom_UsesAllowance() public {
        token.mint(alice, 5e12);

        vm.prank(alice);
        assertTrue(token.approve(bob, 2e12));
        vm.prank(bob);
        assertTrue(token.transferFrom(alice, bob, 2e12));

        assertEq(token.balanceOf(bob), 2e12);
        assertEq(token.allowance(alice, bob), 0);
    }

    function test_RevertWhen_TransferFrom_WithoutAllowance() public {
        token.mint(alice, 5e12);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, bob, 0, 1));
        // The call reverts, so there is no return value to check.
        // forge-lint: disable-next-line(erc20-unchecked-transfer)
        token.transferFrom(alice, bob, 1);
    }

    // ------------------------------------------------------------------ permit

    function test_Permit_SetsAllowanceAndUsesNonce() public {
        (address owner, uint256 ownerKey) = makeAddrAndKey("permit owner");
        uint256 deadline = block.timestamp + 1 hours;

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, _permitDigest(owner, bob, 7e12, 0, deadline));
        token.permit(owner, bob, 7e12, deadline, v, r, s);

        assertEq(token.allowance(owner, bob), 7e12);
        assertEq(token.nonces(owner), 1);
    }

    function test_RevertWhen_Permit_Replayed() public {
        (address owner, uint256 ownerKey) = makeAddrAndKey("permit owner");
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, _permitDigest(owner, bob, 7e12, 0, deadline));
        token.permit(owner, bob, 7e12, deadline, v, r, s);

        // The nonce moved on, so the same signature now recovers to some other address.
        vm.expectPartialRevert(ERC20Permit.ERC2612InvalidSigner.selector);
        token.permit(owner, bob, 7e12, deadline, v, r, s);
    }

    function test_RevertWhen_Permit_Expired() public {
        (address owner, uint256 ownerKey) = makeAddrAndKey("permit owner");
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, _permitDigest(owner, bob, 7e12, 0, deadline));

        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(ERC20Permit.ERC2612ExpiredSignature.selector, deadline));
        token.permit(owner, bob, 7e12, deadline, v, r, s);
    }

    function test_RevertWhen_Permit_SignedBySomeoneElse() public {
        (address owner,) = makeAddrAndKey("permit owner");
        (address other, uint256 otherKey) = makeAddrAndKey("someone else");
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(otherKey, _permitDigest(owner, bob, 7e12, 0, deadline));

        vm.expectRevert(abi.encodeWithSelector(ERC20Permit.ERC2612InvalidSigner.selector, other, owner));
        token.permit(owner, bob, 7e12, deadline, v, r, s);
    }

    // ------------------------------------------------------------------ nothing else

    function test_RevertWhen_EtherIsSent() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(token).call{value: 1 ether}("");
        assertFalse(ok, "token accepted ether");
        assertEq(address(token).balance, 0);
    }

    function test_RevertWhen_UnknownFunctionIsCalled() public {
        // No fallback: the usual public burn entry points and an owner hand-over do not exist.
        bytes[4] memory calls = [
            abi.encodeWithSignature("burn(uint256)", 1),
            abi.encodeWithSignature("burnFrom(address,uint256)", alice, 1),
            abi.encodeWithSignature("transferOwnership(address)", alice),
            abi.encodeWithSignature("setBridge(address)", alice)
        ];
        for (uint256 i = 0; i < calls.length; ++i) {
            (bool ok,) = address(token).call(calls[i]);
            assertFalse(ok, "unknown function did not revert");
        }
    }

    // ------------------------------------------------------------------ helpers

    function _domainSeparator() private view returns (bytes32) {
        return
            keccak256(
                abi.encode(DOMAIN_TYPEHASH, keccak256("Open Monero"), keccak256("1"), block.chainid, address(token))
            );
    }

    function _permitDigest(address owner, address spender, uint256 value, uint256 nonce, uint256 deadline)
        private
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonce, deadline));
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator(), structHash));
    }
}
