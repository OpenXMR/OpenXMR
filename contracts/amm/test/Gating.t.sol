// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair, IFactory} from "./helpers/Interfaces.sol";

/// AM-05, AM-06, AM-08, AM-09, AM-10: the three changes, the test tokens, the smoke test, pair creation gating.
contract GatingTest is AmmBase {
    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    // ---- AM-09 smoke ----
    function test_smoke_addLiquidityAndSwap() public {
        uint256 liq = _seed(alice, address(oxmr), address(usdt), 1_000e12, 1_000e6);
        assertGt(liq, 0);
        uint256 out = _swapIn(bob, address(oxmr), address(usdt), 10e12);
        assertGt(out, 0);
        assertEq(_bal(address(usdt), bob), out);
    }

    // ---- AM-10 gating ----
    function test_constructorSetsRoles() public view {
        assertEq(factory.feeToSetter(), feeToSetter);
        assertEq(factory.pairCreator(), address(this));
        assertEq(factory.feeTo(), address(0));
    }

    function test_onlyPairCreatorCreates() public {
        vm.prank(alice);
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.createPair(address(oxmr), address(usdt));

        vm.prank(feeToSetter); // feeToSetter has no right to create either
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.createPair(address(oxmr), address(usdt));

        address p = factory.createPair(address(oxmr), address(usdt));
        assertEq(factory.getPair(address(oxmr), address(usdt)), p);
        assertEq(factory.getPair(address(usdt), address(oxmr)), p);
        assertEq(factory.allPairsLength(), 1);
        assertEq(factory.allPairs(0), p);
    }

    function test_routerCannotCreatePairs() public {
        // The router is not the pairCreator: addLiquidity on a missing pair reverts.
        _mint(address(oxmr), alice, 1e12);
        _mint(address(usdt), alice, 1e6);
        _approve(address(oxmr), alice, address(router), MAX);
        _approve(address(usdt), alice, address(router), MAX);
        vm.prank(alice);
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        router.addLiquidity(address(oxmr), address(usdt), 1e12, 1e6, 0, 0, alice, MAX);
    }

    function test_setPairCreatorTransfersTheRight() public {
        vm.prank(alice);
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.setPairCreator(alice);

        vm.prank(feeToSetter); // feeToSetter cannot change pairCreator
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.setPairCreator(feeToSetter);

        factory.setPairCreator(alice);
        assertEq(factory.pairCreator(), alice);

        // former pairCreator loses both rights
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.createPair(address(oxmr), address(usdt));
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.setPairCreator(address(this));

        vm.prank(alice);
        factory.createPair(address(oxmr), address(usdt));
        vm.prank(alice);
        factory.setPairCreator(bob);
        assertEq(factory.pairCreator(), bob);
    }

    function test_pairCreatorCanBeZeroToDisableCreation() public {
        factory.setPairCreator(address(0));
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.createPair(address(oxmr), address(usdt));
    }

    function test_createPairRevertsAsUpstream() public {
        vm.expectRevert(bytes("UniswapV2: IDENTICAL_ADDRESSES"));
        factory.createPair(address(oxmr), address(oxmr));
        vm.expectRevert(bytes("UniswapV2: ZERO_ADDRESS"));
        factory.createPair(address(0), address(oxmr));
        vm.expectRevert(bytes("UniswapV2: ZERO_ADDRESS"));
        factory.createPair(address(oxmr), address(0));
        factory.createPair(address(oxmr), address(usdt));
        vm.expectRevert(bytes("UniswapV2: PAIR_EXISTS"));
        factory.createPair(address(oxmr), address(usdt));
        vm.expectRevert(bytes("UniswapV2: PAIR_EXISTS"));
        factory.createPair(address(usdt), address(oxmr));
    }

    function test_feeToSetterRightsUnchanged() public {
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        factory.setFeeTo(alice);
        vm.startPrank(feeToSetter);
        factory.setFeeTo(alice);
        assertEq(factory.feeTo(), alice);
        factory.setFeeToSetter(bob);
        vm.stopPrank();
        assertEq(factory.feeToSetter(), bob);
    }

    function test_pairIsInitializedOnlyByFactory() public {
        IPair p = _create(address(oxmr), address(usdt));
        assertEq(p.factory(), address(factory));
        vm.expectRevert(bytes("UniswapV2: FORBIDDEN"));
        p.initialize(address(oxmr), address(dai));
    }

    // ---- AM-05 LP token name, symbol, permit ----
    function test_lpNameAndSymbol() public {
        IPair p = _create(address(oxmr), address(usdt));
        assertEq(p.name(), "OPEN XMR DEX LP");
        assertEq(p.symbol(), "OXD-LP");
        assertEq(p.decimals(), 18);
    }

    function test_permitUsesNewDomainSeparator() public {
        IPair p = _create(address(oxmr), address(usdt));
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes("OPEN XMR DEX LP")),
                keccak256(bytes("1")),
                block.chainid,
                address(p)
            )
        );
        assertEq(p.DOMAIN_SEPARATOR(), expected);

        (address owner, uint256 pk) = makeAddrAndKey("permitOwner");
        uint256 value = 123e18;
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, bob, value, p.nonces(owner), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", expected, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        p.permit(owner, bob, value, deadline, v, r, s);
        assertEq(p.allowance(owner, bob), value);
        assertEq(p.nonces(owner), 1);

        // replay fails
        vm.expectRevert(bytes("UniswapV2: INVALID_SIGNATURE"));
        p.permit(owner, bob, value, deadline, v, r, s);
        // a signature over the old name does not work
        bytes32 oldDomain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes("Uniswap V2")),
                keccak256(bytes("1")),
                block.chainid,
                address(p)
            )
        );
        structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, bob, value, p.nonces(owner), deadline));
        digest = keccak256(abi.encodePacked("\x19\x01", oldDomain, structHash));
        (v, r, s) = vm.sign(pk, digest);
        vm.expectRevert(bytes("UniswapV2: INVALID_SIGNATURE"));
        p.permit(owner, bob, value, deadline, v, r, s);
        // expired
        vm.warp(deadline + 1);
        vm.expectRevert(bytes("UniswapV2: EXPIRED"));
        p.permit(owner, bob, value, deadline, v, r, s);
    }

    // ---- AM-06 init-code hash ----
    function test_initCodeHashMatchesLibraryConstant() public view {
        bytes memory creation = vm.getCode("UniswapV2Pair.sol:UniswapV2Pair");
        bytes32 h = keccak256(creation);
        string memory src = vm.readFile("src/v2-periphery/libraries/UniswapV2Library.sol");
        string memory hexNoPrefix = vm.replace(vm.toString(h), "0x", "");
        assertTrue(
            vm.contains(src, string.concat("hex'", hexNoPrefix, "'")), "library constant != keccak(pair creation code)"
        );
    }

    function test_factoryCreatesPairAtCreate2AddressFromThatHash() public {
        bytes32 h = keccak256(vm.getCode("UniswapV2Pair.sol:UniswapV2Pair"));
        address t0 = address(oxmr) < address(usdt) ? address(oxmr) : address(usdt);
        address t1 = address(oxmr) < address(usdt) ? address(usdt) : address(oxmr);
        address predicted = address(
            uint160(
                uint256(
                    keccak256(abi.encodePacked(bytes1(0xff), address(factory), keccak256(abi.encodePacked(t0, t1)), h))
                )
            )
        );
        assertEq(address(_create(address(oxmr), address(usdt))), predicted);
    }

    // ---- AM-08 test tokens ----
    function test_tokenDecimalsAndOpenMint() public {
        assertEq(wbtc.decimals(), 8);
        assertEq(usdt.decimals(), 6);
        assertEq(usdc.decimals(), 6);
        assertEq(dai.decimals(), 18);
        vm.startPrank(alice);
        wbtc.mint(alice, 5);
        usdt.mint(alice, 5);
        usdc.mint(alice, 5);
        dai.mint(alice, 5);
        vm.stopPrank();
        assertEq(wbtc.balanceOf(alice), 5);
        assertEq(usdt.balanceOf(alice), 5);
        assertEq(usdc.balanceOf(alice), 5);
        assertEq(dai.balanceOf(alice), 5);
    }

    function test_usdtReturnsNothing() public {
        usdt.mint(alice, 100);
        vm.prank(alice);
        (bool ok, bytes memory ret) = address(usdt).call(abi.encodeWithSignature("transfer(address,uint256)", bob, 40));
        assertTrue(ok);
        assertEq(ret.length, 0);
        vm.prank(alice);
        (ok, ret) = address(usdt).call(abi.encodeWithSignature("approve(address,uint256)", bob, 10));
        assertTrue(ok);
        assertEq(ret.length, 0);
        vm.prank(bob);
        (ok, ret) = address(usdt).call(abi.encodeWithSignature("transferFrom(address,address,uint256)", alice, bob, 10));
        assertTrue(ok);
        assertEq(ret.length, 0);
        assertEq(usdt.balanceOf(bob), 50);
        // the other tokens do return a bool
        usdc.mint(alice, 100);
        vm.prank(alice);
        (ok, ret) = address(usdc).call(abi.encodeWithSignature("transfer(address,uint256)", bob, 1));
        assertEq(ret.length, 32);
    }
}
