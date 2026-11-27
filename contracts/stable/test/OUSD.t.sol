// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {OUSD} from "../src/OUSD.sol";
import {IOUSD} from "../src/interfaces/IOUSD.sol";

contract OUSDTest is Test {
    OUSD internal ousd;
    address internal minterA = makeAddr("minterA");
    address internal minterB = makeAddr("minterB");
    address internal user = makeAddr("user");

    function setUp() public {
        address[] memory m = new address[](2);
        m[0] = minterA;
        m[1] = minterB;
        ousd = new OUSD(m);
    }

    function test_metadata() public view {
        assertEq(ousd.decimals(), 18);
        assertEq(ousd.name(), "Open USD");
        // the permit (EIP-712) domain carries the same name
        (, string memory domainName, string memory version, uint256 chainId, address verifying,,) = ousd.eip712Domain();
        assertEq(domainName, "Open USD");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifying, address(ousd));
        assertEq(
            ousd.DOMAIN_SEPARATOR(),
            keccak256(
                abi.encode(
                    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                    keccak256("Open USD"),
                    keccak256("1"),
                    block.chainid,
                    address(ousd)
                )
            )
        );
        assertEq(ousd.symbol(), "OUSD");
        assertEq(ousd.totalSupply(), 0);
    }

    function test_minters_fixed() public view {
        assertTrue(ousd.isMinter(minterA));
        assertTrue(ousd.isMinter(minterB));
        assertFalse(ousd.isMinter(user));
        address[] memory m = ousd.minters();
        assertEq(m.length, 2);
        assertEq(m[0], minterA);
        assertEq(m[1], minterB);
    }

    function test_constructor_emitsEvents() public {
        address[] memory m = new address[](1);
        m[0] = minterA;
        vm.expectEmit(true, false, false, false);
        emit IOUSD.MinterSet(minterA);
        new OUSD(m);
    }

    function test_constructor_reverts() public {
        address[] memory none = new address[](0);
        vm.expectRevert(IOUSD.NoMinters.selector);
        new OUSD(none);

        address[] memory zero = new address[](1);
        vm.expectRevert(IOUSD.ZeroAddress.selector);
        new OUSD(zero);

        address[] memory dup = new address[](2);
        dup[0] = minterA;
        dup[1] = minterA;
        vm.expectRevert(abi.encodeWithSelector(IOUSD.DuplicateMinter.selector, minterA));
        new OUSD(dup);
    }

    function test_mint_burn_byMinter() public {
        vm.prank(minterA);
        ousd.mint(user, 100e18);
        assertEq(ousd.balanceOf(user), 100e18);
        vm.prank(minterB);
        ousd.burn(user, 40e18);
        assertEq(ousd.balanceOf(user), 60e18);
        assertEq(ousd.totalSupply(), 60e18);
    }

    function test_mint_burn_revertForOthers() public {
        vm.expectRevert(abi.encodeWithSelector(IOUSD.NotMinter.selector, user));
        vm.prank(user);
        ousd.mint(user, 1);
        vm.expectRevert(abi.encodeWithSelector(IOUSD.NotMinter.selector, user));
        vm.prank(user);
        ousd.burn(user, 1);
    }

    function test_burn_moreThanBalance_reverts() public {
        vm.prank(minterA);
        vm.expectRevert();
        ousd.burn(user, 1);
    }

    function test_noWayToAddMinter() public {
        // The ABI has no function that changes the set: probe the usual names.
        bytes[5] memory probes = [
            abi.encodeWithSignature("addMinter(address)", user),
            abi.encodeWithSignature("setMinter(address,bool)", user, true),
            abi.encodeWithSignature("grantRole(bytes32,address)", bytes32(0), user),
            abi.encodeWithSignature("transferOwnership(address)", user),
            abi.encodeWithSignature("owner()")
        ];
        for (uint256 i = 0; i < probes.length; ++i) {
            (bool ok,) = address(ousd).call(probes[i]);
            assertFalse(ok);
        }
    }

    function test_permit() public {
        (address holder, uint256 pk) = makeAddrAndKey("holder");
        vm.prank(minterA);
        ousd.mint(holder, 10e18);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                holder,
                user,
                5e18,
                ousd.nonces(holder),
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", ousd.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        ousd.permit(holder, user, 5e18, deadline, v, r, s);
        assertEq(ousd.allowance(holder, user), 5e18);
        assertEq(ousd.nonces(holder), 1);
    }

    function testFuzz_mintBurn(uint128 a, uint128 b) public {
        b = uint128(bound(b, 0, a));
        vm.startPrank(minterA);
        ousd.mint(user, a);
        ousd.burn(user, b);
        vm.stopPrank();
        assertEq(ousd.totalSupply(), uint256(a) - b);
    }
}
