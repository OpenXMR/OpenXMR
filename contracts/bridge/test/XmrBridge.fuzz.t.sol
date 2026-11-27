// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {IXmrBridge} from "../src/interfaces/IXmrBridge.sol";
import {BridgeFixture} from "./utils/BridgeFixture.sol";
import {BridgeTypedData} from "./utils/BridgeTypedData.sol";

/// @notice Fuzz tests: signature-set handling, the mint-window limiter, supply-cap arithmetic and the
///         Monero address shape check. Expected results come from small reference rules written
///         here, never from the bridge.
contract XmrBridgeFuzzTest is BridgeFixture {
    bytes32 internal constant NEW_SPEND = keccak256("new spend key");
    bytes32 internal constant NEW_VIEW = keccak256("new view key");
    uint256 internal constant POOL_SIZE = 8;

    /// @dev Candidate keys, ordered by ascending address.
    uint256[] internal pool;

    function setUp() public override {
        super.setUp();
        pool = _newKeys("pool", POOL_SIZE);
    }

    // ------------------------------------------------------------------ signature sets

    /// @dev A random signer set and threshold, and a random list of signatures (any pool key, any
    ///      order, repeats allowed). The bridge must accept it exactly when: enough signatures, all by
    ///      current signers, strictly ascending signer addresses.
    function testFuzz_Signatures_AcceptedExactlyWhenTheSetIsValid(uint256 seed) public {
        // Signer set: a non-empty subset of the pool, as a bit mask.
        uint256 mask = (seed % 255) + 1;
        uint256 signerCount = 0;
        for (uint256 i = 0; i < POOL_SIZE; ++i) {
            if (mask >> i & 1 == 1) ++signerCount;
        }
        uint256[] memory keys = new uint256[](signerCount);
        uint256 next = 0;
        for (uint256 i = 0; i < POOL_SIZE; ++i) {
            if (mask >> i & 1 == 1) keys[next++] = pool[i];
        }
        uint256 threshold = 1 + ((seed >> 8) % signerCount);
        // forge-lint: disable-next-line(unsafe-typecast)
        _deploy(keys, uint8(threshold), _defaultLimits());

        // Signature list: pool indices, drawn in one of four ways.
        uint256[] memory picks = _picks(seed >> 16, mask);
        uint256[] memory signingKeys = new uint256[](picks.length);
        bool valid = picks.length >= threshold;
        for (uint256 i = 0; i < picks.length; ++i) {
            signingKeys[i] = pool[picks[i]];
            if (mask >> picks[i] & 1 == 0) valid = false; // not a signer
            if (i > 0 && picks[i] <= picks[i - 1]) valid = false; // pool is address-ordered
        }

        bytes[] memory sigs = _sign(signingKeys, _setVaultKeysHash(NEW_SPEND, NEW_VIEW));
        try bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, sigs) returns (uint256 id) {
            assertTrue(valid, "an invalid signature set was accepted");
            assertEq(id, 1);
            assertEq(bridge.adminNonce(), 1);
        } catch {
            assertFalse(valid, "a valid signature set was rejected");
            assertEq(bridge.nextAdminActionId(), 1);
            assertEq(bridge.adminNonce(), 0);
        }
    }

    /// @dev Four ways to draw the list: anything; an ascending subset of the pool; an ascending subset
    ///      of the signers; an ascending subset of the signers with one fault put in.
    function _picks(uint256 seed, uint256 mask) internal pure returns (uint256[] memory picks) {
        uint256 mode = seed % 4;
        seed >>= 2;
        if (mode == 0) {
            picks = new uint256[](seed % 10);
            for (uint256 i = 0; i < picks.length; ++i) {
                picks[i] = (seed >> (8 + 3 * i)) % POOL_SIZE;
            }
            return picks;
        }
        uint256 chosen = mode == 1 ? seed % 256 : (seed % 256) & mask;
        uint256 count = 0;
        for (uint256 i = 0; i < POOL_SIZE; ++i) {
            if (chosen >> i & 1 == 1) ++count;
        }
        picks = new uint256[](count);
        uint256 next = 0;
        for (uint256 i = 0; i < POOL_SIZE; ++i) {
            if (chosen >> i & 1 == 1) picks[next++] = i;
        }
        if (mode == 3 && count > 0) {
            uint256 at = (seed >> 8) % count;
            uint256 fault = (seed >> 16) % 3;
            if (fault == 0) picks[at] = (seed >> 24) % POOL_SIZE; // any key, possibly a non-signer
            if (fault == 1 && count > 1) picks[at] = picks[(at + 1) % count]; // a duplicate
            if (fault == 2 && count > 1) (picks[0], picks[count - 1]) = (picks[count - 1], picks[0]); // order
        }
    }

    /// @dev A threshold of real signers signs the right message for the wrong epoch, nonce, deadline,
    ///      chain or contract. `which` selects the one thing that is wrong.
    function testFuzz_Signatures_RejectedForAnotherEpochNonceDeadlineChainOrContract(
        uint256 which,
        uint64 epoch,
        uint256 nonce,
        uint64 deadline,
        uint256 chainId,
        address verifyingContract
    ) public {
        which = which % 5;
        if (which != 0) epoch = bridge.epoch();
        if (which != 1) nonce = bridge.adminNonce();
        if (which != 2) deadline = DEADLINE;
        if (which != 3) chainId = block.chainid;
        if (which != 4) verifyingContract = address(bridge);
        vm.assume(
            epoch != bridge.epoch() || nonce != bridge.adminNonce() || deadline != DEADLINE || chainId != block.chainid
                || verifyingContract != address(bridge)
        );

        bytes32 digest = BridgeTypedData.digest(
            BridgeTypedData.domainSeparator(chainId, verifyingContract),
            BridgeTypedData.setVaultKeysStructHash(NEW_SPEND, NEW_VIEW, nonce, deadline, epoch)
        );
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _signDigest(signerKeys[0], digest);
        sigs[1] = _signDigest(signerKeys[1], digest);

        vm.expectPartialRevert(IXmrBridge.SignatureNotFromSigner.selector);
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, sigs);
    }

    /// @dev Any single bit flipped in any signature of a valid set makes the call fail.
    function testFuzz_Signatures_AnyBitFlipIsRejected(uint256 which, uint256 bit) public {
        bytes[] memory sigs = _sigs(_setVaultKeysHash(NEW_SPEND, NEW_VIEW));
        which = which % sigs.length;
        bit = bit % (65 * 8);
        sigs[which][bit / 8] = sigs[which][bit / 8] ^ (bytes1(0x80) >> (bit % 8));

        vm.expectRevert();
        bridge.proposeSetVaultKeys(NEW_SPEND, NEW_VIEW, DEADLINE, sigs);
    }

    // ------------------------------------------------------------------ mint window

    /// @dev Forty mints at random times with random amounts. A reference limiter written here
    ///      predicts instant or queued for each one. Afterwards two properties are checked on the
    ///      list of instant mints alone: per window of the bridge at most `mintWindowCap`, and in any
    ///      stretch of time shorter than one window at most twice `mintWindowCap` (what a fixed
    ///      window can let through around a boundary, and never more).
    uint256 internal constant WINDOW = 1 hours;
    uint256 internal constant WINDOW_CAP = 500 * XMR;
    uint256 internal constant LIMITER_MINTS = 40;

    /// @dev The reference limiter and the log of what the bridge did.
    struct LimiterRun {
        uint32 route;
        uint256 start;
        uint256 used;
        uint256[] times;
        uint256[] amounts; // 0 when the mint was queued
    }

    function testFuzz_MintWindow_LimiterAcrossWindowBoundaries(uint256 seed) public {
        IXmrBridge.Limits memory l = _defaultLimits();
        l.supplyCap = type(uint64).max;
        _setLimits(l);
        LimiterRun memory run;
        run.route = _route(alice);
        run.times = new uint256[](LIMITER_MINTS);
        run.amounts = new uint256[](LIMITER_MINTS);

        for (uint256 i = 0; i < LIMITER_MINTS; ++i) {
            _limiterStep(run, uint256(keccak256(abi.encode(seed, i))), i);
        }

        // Model-free check on the observed instant mints.
        for (uint256 i = 0; i < LIMITER_MINTS; ++i) {
            uint256 sum = 0;
            for (uint256 j = i; j < LIMITER_MINTS && run.times[j] - run.times[i] < WINDOW; ++j) {
                sum += run.amounts[j];
            }
            assertLe(sum, 2 * WINDOW_CAP, "more than two window budgets within one window length");
        }
    }

    function _limiterStep(LimiterRun memory run, uint256 r, uint256 i) internal {
        // Mostly short steps, sometimes exactly up to the boundary, sometimes a long pause.
        uint256 step = (r >> 8) % 40 minutes;
        uint256 windowEnd = run.start + WINDOW;
        if (r % 5 == 0 && windowEnd > block.timestamp) step = windowEnd - block.timestamp;
        if (r % 11 == 0) step = (r >> 8) % 3 hours;
        vm.warp(block.timestamp + step);
        uint256 amount = bound(r >> 32, 1, 100 * XMR);

        // Reference rule: the first instant mint at or after the end of the window opens a new one.
        bool newWindow = block.timestamp >= run.start + WINDOW;
        uint256 used = newWindow ? 0 : run.used;
        assertEq(bridge.instantMintAvailable(), WINDOW_CAP - used, "available budget");

        _mint(_id(i), run.route, amount);
        run.times[i] = block.timestamp;
        if (used + amount <= WINDOW_CAP) {
            _assertDepositState(_id(i), IXmrBridge.DepositState.Minted);
            if (newWindow) run.start = block.timestamp;
            run.used = used + amount;
            run.amounts[i] = amount;
            assertEq(bridge.mintWindowStart(), run.start, "window start");
            assertEq(bridge.mintedInWindow(), run.used, "window usage");
        } else {
            _assertDepositState(_id(i), IXmrBridge.DepositState.Queued);
        }
    }

    // ------------------------------------------------------------------ supply cap

    /// @dev Builds a bridge with `supply` minted, `queued` in the delay queue and `pending` in
    ///      withdrawals, then tries to mint `amount`: it must revert exactly when the four together
    ///      exceed the cap. The queue and the refunds must then still go through without passing it.
    function testFuzz_SupplyCap_CountsSupplyQueueAndPendingWithdrawals(
        uint256 cap,
        uint256 supply,
        uint256 queued,
        uint256 pending,
        uint256 amount
    ) public {
        cap = bound(cap, 4, type(uint64).max);
        supply = bound(supply, 1, cap / 4);
        queued = bound(queued, 1, cap / 4);
        pending = bound(pending, 1, cap / 4);
        amount = bound(amount, 1, cap);

        // Everything instant first, so that `supply + pending` can be minted in one go.
        _setLimits(IXmrBridge.Limits(cap, cap, 1 hours, cap, 10 minutes, 0, 1));
        uint32 route = _route(alice);
        _mint(_id(1), route, supply + pending);
        _requestWithdrawal(alice, pending);
        // Then everything queued.
        _setLimits(IXmrBridge.Limits(cap, 0, 1 hours, 0, 10 minutes, 0, 1));
        _mint(_id(2), route, queued);

        uint256 committed = supply + queued + pending;
        assertEq(bridge.committedSupply(), committed);
        bytes[] memory sigs = _sigs(_mintHash(_id(3), _txid(_id(3)), route, amount));
        if (committed + amount > cap) {
            vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SupplyCapExceeded.selector, committed, amount, cap));
            bridge.mint(_id(3), _txid(_id(3)), route, amount, sigs);
        } else {
            bridge.mint(_id(3), _txid(_id(3)), route, amount, sigs);
            committed += amount;
            vm.warp(block.timestamp + 10 minutes);
            bridge.executeQueuedMint(_id(3));
        }

        // Whatever was committed can always be turned into supply, and never more than the cap.
        vm.warp(block.timestamp + 10 minutes);
        bridge.executeQueuedMint(_id(2));
        _refund(1);
        assertEq(oxmr.totalSupply(), committed);
        assertEq(bridge.committedSupply(), committed);
        assertLe(oxmr.totalSupply(), cap);
    }

    /// @dev Lowering the cap is possible down to exactly what is committed, and takes effect at once.
    function testFuzz_SetLimits_SupplyCapFloorIsTheCommittedSupply(uint256 minted, uint256 newCap) public {
        minted = bound(minted, 1, 100 * XMR);
        newCap = bound(newCap, 0, 200 * XMR);
        _fund(alice, minted);

        IXmrBridge.Limits memory l = _defaultLimits();
        l.supplyCap = newCap;
        if (l.mintWindowCap > newCap) l.mintWindowCap = newCap;
        if (l.instantMintMax > newCap) l.instantMintMax = newCap;
        bytes[] memory sigs = _sigs(_setLimitsHash(l));
        if (newCap < minted) {
            vm.expectRevert(abi.encodeWithSelector(IXmrBridge.SupplyCapBelowCommitted.selector, newCap, minted));
            bridge.setLimits(l, DEADLINE, sigs);
        } else {
            assertEq(bridge.setLimits(l, DEADLINE, sigs), 0, "a lower cap must not wait");
            (uint256 supplyCap,,,,,,) = bridge.limits();
            assertEq(supplyCap, newCap);
        }
    }

    /// @dev One step of a fuzzed limit: unchanged, tighter or looser, staying inside `[low, high]`.
    function _step(uint256 value, uint256 seed, uint256 low, uint256 high, bool higherIsTighter)
        internal
        pure
        returns (uint256)
    {
        if (value > high) value = high;
        if (value < low) value = low;
        uint256 mode = seed % 3;
        if (mode == 0) return value;
        bool up = (mode == 1) == higherIsTighter;
        if (up) return value == high ? value : bound(seed >> 2, value + 1, high);
        return value == low ? value : bound(seed >> 2, low, value - 1);
    }

    /// @dev Random valid limits in force, random valid new limits. The change must be applied at once
    ///      exactly when no rule is loosened (reference rule below), and must wait otherwise.
    function testFuzz_SetLimits_ImmediateExactlyWhenNothingIsLoosened(uint256 seed) public {
        IXmrBridge.Limits memory current;
        current.supplyCap = bound(seed, 3, 1_000_000 * XMR);
        current.mintWindowCap = bound(seed >> 8, 2, current.supplyCap);
        current.instantMintMax = bound(seed >> 16, 1, current.mintWindowCap);
        current.mintWindow = SafeCast.toUint64(bound(seed >> 24, 2, 30 days - 1));
        current.largeMintDelay = SafeCast.toUint64(bound(seed >> 32, 2, ADMIN_DELAY - 1));
        current.minDeposit = bound(seed >> 40, 1, 5);
        current.minWithdrawal = bound(seed >> 48, 2, 5);
        _deploy(signerKeys, 2, current);

        IXmrBridge.Limits memory next;
        next.supplyCap = _step(current.supplyCap, seed >> 60, 0, type(uint64).max, false);
        next.mintWindowCap = _step(current.mintWindowCap, seed >> 80, 0, next.supplyCap, false);
        if (next.mintWindowCap > next.supplyCap) next.mintWindowCap = next.supplyCap;
        next.instantMintMax = _step(current.instantMintMax, seed >> 100, 0, next.mintWindowCap, false);
        if (next.instantMintMax > next.mintWindowCap) next.instantMintMax = next.mintWindowCap;
        next.mintWindow = SafeCast.toUint64(_step(current.mintWindow, seed >> 120, 1, 30 days, true));
        next.largeMintDelay = SafeCast.toUint64(_step(current.largeMintDelay, seed >> 140, 1, ADMIN_DELAY, true));
        next.minDeposit = _step(current.minDeposit, seed >> 160, 0, 10, true);
        next.minWithdrawal = _step(current.minWithdrawal, seed >> 180, 1, 10, true);

        // Reference: caps not higher, window and delay not lower, minimums unchanged.
        bool tightening = next.supplyCap <= current.supplyCap && next.mintWindowCap <= current.mintWindowCap
            && next.instantMintMax <= current.instantMintMax && next.mintWindow >= current.mintWindow
            && next.largeMintDelay >= current.largeMintDelay && next.minDeposit == current.minDeposit
            && next.minWithdrawal == current.minWithdrawal;

        uint256 id = _submitLimits(next);
        if (tightening) {
            assertEq(id, 0, "a pure tightening was delayed");
            assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(next)));
        } else {
            assertEq(id, 1, "a loosening was applied without the delay");
            assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(current)), "limits changed early");
            vm.expectPartialRevert(IXmrBridge.AdminActionNotReady.selector);
            bridge.executeAdmin(id);
            _executeAfterDelay(id);
            assertEq(keccak256(abi.encode(_limits())), keccak256(abi.encode(next)));
        }
    }

    // ------------------------------------------------------------------ Monero address shape

    /// @dev Reference: length 95 or 106 and every byte found in the alphabet string of the Monero source.
    function _referenceAddressOk(bytes memory candidate) internal pure returns (bool) {
        if (candidate.length != 95 && candidate.length != 106) return false;
        bytes memory alphabet = bytes(XMR_ALPHABET);
        for (uint256 i = 0; i < candidate.length; ++i) {
            bool found = false;
            for (uint256 j = 0; j < alphabet.length; ++j) {
                if (candidate[i] == alphabet[j]) found = true;
            }
            if (!found) return false;
        }
        return true;
    }

    function testFuzz_XmrAddressFormat_MatchesTheReferenceCheck(uint256 seed) public {
        _fund(alice, XMR);
        uint256 mode = seed % 5;
        uint256 r = seed >> 3;
        bytes memory candidate;
        if (mode <= 1) {
            // A random string over the alphabet with a valid length.
            candidate = new bytes(mode == 0 ? 95 : 106);
            for (uint256 i = 0; i < candidate.length; ++i) {
                candidate[i] = bytes(XMR_ALPHABET)[uint256(keccak256(abi.encode(r, i))) % 58];
            }
        } else if (mode == 2) {
            // Valid, then one position replaced by an arbitrary byte.
            candidate = bytes(_xmrAddress(r % 2 == 0 ? 95 : 106));
            // Truncation intended: any byte value.
            // forge-lint: disable-next-line(unsafe-typecast)
            candidate[(r >> 1) % candidate.length] = bytes1(uint8(r >> 16));
        } else if (mode == 3) {
            // Any length, valid characters.
            candidate = bytes(_xmrAddress(r % 220));
        } else {
            // A valid length, arbitrary bytes.
            candidate = new bytes(r % 2 == 0 ? 95 : 106);
            for (uint256 i = 0; i < candidate.length; ++i) {
                // forge-lint: disable-next-line(unsafe-typecast)
                candidate[i] = bytes1(uint8(uint256(keccak256(abi.encode(r, i)))));
            }
        }

        bool expected = _referenceAddressOk(candidate);
        vm.prank(alice);
        try bridge.requestWithdrawal(XMR, string(candidate)) {
            assertTrue(expected, "a malformed address was accepted");
        } catch (bytes memory err) {
            assertFalse(expected, "a well-formed address was rejected");
            assertEq(keccak256(err), keccak256(abi.encodeWithSelector(IXmrBridge.InvalidXmrAddress.selector)));
        }
    }

    /// @dev Every one of the 256 byte values, at the first and last position.
    function test_XmrAddressFormat_EveryByteValue() public {
        _fund(alice, 100 * XMR);
        uint256 accepted = 0;
        vm.startPrank(alice);
        for (uint256 value = 0; value < 256; ++value) {
            bytes memory candidate = bytes(_xmrAddress(95));
            // forge-lint: disable-next-line(unsafe-typecast)
            candidate[value % 2 == 0 ? 0 : 94] = bytes1(uint8(value));
            bool expected = _referenceAddressOk(candidate);
            try bridge.requestWithdrawal(XMR / 100, string(candidate)) {
                assertTrue(expected, "a byte outside the alphabet was accepted");
                ++accepted;
            } catch {
                assertFalse(expected, "a byte of the alphabet was rejected");
            }
        }
        vm.stopPrank();
        assertEq(accepted, 58, "exactly the 58 alphabet characters must pass");
    }
}
