// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AmmBase} from "./helpers/AmmBase.sol";
import {IPair} from "./helpers/Interfaces.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TestToken} from "./helpers/Mocks.sol";

/// Random actor on two pairs (12/6 and 12/18 decimals). Records violations as ghost flags.
contract PairHandler is Test {
    IPair[2] public pairs;
    TestToken[2] public base; // 12-decimal token in each pair
    TestToken[2] public quote; // 6- and 18-decimal token

    bool public kDecreased; // k fell across swap, skim, sync, donate or mint
    bool public syncMismatch; // reserves != balances right after sync / skim
    bool public supplyChangedOutsideMintBurn;
    uint256[2] public ghostSupply;
    uint256 public calls;

    constructor(IPair[2] memory pairs_, TestToken[2] memory base_, TestToken[2] memory quote_) {
        for (uint256 i; i < 2; i++) {
            pairs[i] = pairs_[i];
            base[i] = base_[i];
            quote[i] = quote_[i];
            base_[i].mint(address(this), 1e33);
            quote_[i].mint(address(this), 1e33);
            ghostSupply[i] = pairs_[i].totalSupply();
        }
    }

    // ---- helpers ----
    function _k(uint256 i) internal view returns (uint256) {
        (uint112 r0, uint112 r1,) = pairs[i].getReserves();
        return uint256(r0) * r1;
    }

    function _tokens(uint256 i) internal view returns (TestToken t0, TestToken t1) {
        bool baseIs0 = pairs[i].token0() == address(base[i]);
        (t0, t1) = baseIs0 ? (base[i], quote[i]) : (quote[i], base[i]);
    }

    function _checkSupply(uint256 i) internal {
        if (pairs[i].totalSupply() != ghostSupply[i]) supplyChangedOutsideMintBurn = true;
    }

    /// Initial deposit into both pairs from the handler's own balances.
    function seed() external {
        for (uint256 i; i < 2; i++) {
            uint256 a = 1_000_000 * 10 ** 12;
            uint256 b = 150_000_000 * 10 ** quote[i].decimals();
            base[i].transfer(address(pairs[i]), a);
            quote[i].transfer(address(pairs[i]), b);
            pairs[i].mint(address(this));
            ghostSupply[i] = pairs[i].totalSupply();
        }
    }

    // ---- actions ----
    function swap(uint256 which, uint256 dir, uint256 amount) external {
        calls++;
        uint256 i = which % 2;
        IPair p = pairs[i];
        (uint112 r0, uint112 r1,) = p.getReserves();
        (TestToken t0, TestToken t1) = _tokens(i);
        bool zeroIn = dir % 2 == 0;
        (uint256 rin, uint256 rout) = zeroIn ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
        uint256 amtIn = bound(amount, 1, rin * 3);
        uint256 out = amtIn * 997 * rout / (rin * 1000 + amtIn * 997);
        if (out == 0 || out >= rout) return;
        uint256 kBefore = _k(i);
        (zeroIn ? t0 : t1).transfer(address(p), amtIn);
        p.swap(zeroIn ? 0 : out, zeroIn ? out : 0, address(this), "");
        if (_k(i) < kBefore) kDecreased = true;
        _checkSupply(i);
    }

    function mint(uint256 which, uint256 amount) external {
        calls++;
        uint256 i = which % 2;
        IPair p = pairs[i];
        (uint112 r0, uint112 r1,) = p.getReserves();
        (TestToken t0, TestToken t1) = _tokens(i);
        uint256 a0 = bound(amount, 1, uint256(r0));
        uint256 a1 = a0 * r1 / r0 + 1;
        uint256 kBefore = _k(i);
        t0.transfer(address(p), a0);
        t1.transfer(address(p), a1);
        try p.mint(address(this)) {} catch {}
        if (_k(i) < kBefore) kDecreased = true;
        ghostSupply[i] = p.totalSupply(); // mint is allowed to change the supply
    }

    function burn(uint256 which, uint256 share) external {
        calls++;
        uint256 i = which % 2;
        IPair p = pairs[i];
        uint256 bal = p.balanceOf(address(this));
        uint256 amt = bound(share, 0, bal * 9 / 10); // leave some, keep the pool alive
        if (amt == 0) return;
        p.transfer(address(p), amt);
        try p.burn(address(this)) {} catch {}
        ghostSupply[i] = p.totalSupply(); // burn is allowed to change the supply
    }

    function donate(uint256 which, uint256 tokenSel, uint256 amount) external {
        calls++;
        uint256 i = which % 2;
        uint256 kBefore = _k(i);
        (TestToken t0, TestToken t1) = _tokens(i);
        (tokenSel % 2 == 0 ? t0 : t1).transfer(address(pairs[i]), bound(amount, 1, 1e27));
        if (_k(i) < kBefore) kDecreased = true;
        _checkSupply(i);
    }

    function skim(uint256 which) external {
        calls++;
        uint256 i = which % 2;
        uint256 kBefore = _k(i);
        pairs[i].skim(address(this));
        (TestToken t0, TestToken t1) = _tokens(i);
        (uint112 r0, uint112 r1,) = pairs[i].getReserves();
        if (t0.balanceOf(address(pairs[i])) != r0 || t1.balanceOf(address(pairs[i])) != r1) syncMismatch = true;
        if (_k(i) < kBefore) kDecreased = true;
        _checkSupply(i);
    }

    function sync(uint256 which) external {
        calls++;
        uint256 i = which % 2;
        uint256 kBefore = _k(i);
        pairs[i].sync();
        (TestToken t0, TestToken t1) = _tokens(i);
        (uint112 r0, uint112 r1,) = pairs[i].getReserves();
        if (t0.balanceOf(address(pairs[i])) != r0 || t1.balanceOf(address(pairs[i])) != r1) syncMismatch = true;
        if (_k(i) < kBefore) kDecreased = true;
        _checkSupply(i);
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 1 days));
    }
}

/// AM-17: invariants over random sequences of swaps, mints, burns, skims, syncs and donations.
contract InvariantTest is AmmBase {
    PairHandler internal handler;
    IPair[2] internal pairs;
    TestToken[2] internal base;
    TestToken[2] internal quote;

    function setUp() public override {
        super.setUp();
        base[0] = oxmrToken("OXMR/6", 12);
        quote[0] = oxmrToken("USDT6", 6);
        base[1] = oxmrToken("OXMR/18", 12);
        quote[1] = oxmrToken("DAI18", 18);
        for (uint256 i; i < 2; i++) {
            pairs[i] = _create(address(base[i]), address(quote[i]));
        }
        handler = new PairHandler(pairs, base, quote);
        handler.seed();
        targetContract(address(handler));
        bytes4[] memory sel = new bytes4[](7);
        sel[0] = PairHandler.swap.selector;
        sel[1] = PairHandler.mint.selector;
        sel[2] = PairHandler.burn.selector;
        sel[3] = PairHandler.donate.selector;
        sel[4] = PairHandler.skim.selector;
        sel[5] = PairHandler.sync.selector;
        sel[6] = PairHandler.warp.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
    }

    function oxmrToken(string memory n, uint8 d) internal returns (TestToken) {
        return new TestToken(n, n, d);
    }

    function test_handlerActionsReallyExecute() public {
        uint256 lp0 = pairs[0].balanceOf(address(handler));
        assertGt(lp0, 0);
        handler.swap(0, 0, 1e12);
        handler.swap(0, 1, 1e6);
        (uint112 r0, uint112 r1,) = pairs[0].getReserves();
        handler.mint(0, 1e15);
        assertGt(pairs[0].balanceOf(address(handler)), lp0, "mint");
        uint256 beforeBurn = pairs[0].balanceOf(address(handler));
        handler.burn(0, 1e15);
        assertLt(pairs[0].balanceOf(address(handler)), beforeBurn, "burn");
        handler.donate(1, 0, 1e20);
        handler.skim(1);
        handler.sync(1);
        (uint112 q0, uint112 q1,) = pairs[0].getReserves();
        assertTrue(q0 != r0 || q1 != r1, "reserves moved");
        assertFalse(handler.kDecreased());
    }

    function invariant_kNeverDecreases() public view {
        assertFalse(handler.kDecreased());
    }

    function invariant_reservesEqualBalancesAfterSyncAndSkim() public view {
        assertFalse(handler.syncMismatch());
    }

    function invariant_lpSupplyChangesOnlyInMintAndBurn() public view {
        assertFalse(handler.supplyChangedOutsideMintBurn());
        for (uint256 i; i < 2; i++) {
            assertEq(pairs[i].totalSupply(), handler.ghostSupply(i));
        }
    }

    function invariant_reservesNeverExceedBalances() public view {
        for (uint256 i; i < 2; i++) {
            (uint112 r0, uint112 r1,) = pairs[i].getReserves();
            assertLe(r0, IERC20(pairs[i].token0()).balanceOf(address(pairs[i])));
            assertLe(r1, IERC20(pairs[i].token1()).balanceOf(address(pairs[i])));
        }
    }

    function invariant_lockedLiquidityIsNeverBurnedOrMoved() public view {
        for (uint256 i; i < 2; i++) {
            assertEq(pairs[i].balanceOf(address(0)), 1000);
            assertGe(pairs[i].totalSupply(), 1000);
        }
    }
}
