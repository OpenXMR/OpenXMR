// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {IOXMR} from "../../src/interfaces/IOXMR.sol";
import {IXmrBridge} from "../../src/interfaces/IXmrBridge.sol";
import {XmrBridge} from "../../src/XmrBridge.sol";
import {BridgeTypedData} from "../utils/BridgeTypedData.sol";

/// @notice Drives the bridge (v2) with random sequences of every action, with valid and with broken
///         signatures, and keeps its own books.
/// @dev The handler is a second, deliberately plain implementation of the rules ("the model"). For
///      every call it predicts success or revert from its own books, compares, and measures what
///      really happened to the OXMR supply. The first disagreement is stored in `violation`; the
///      invariant tests assert that it stays empty and compare the books with the bridge.
///      Every bridge call is wrapped in try/catch, so the handler itself never reverts
///      (`fail_on_revert = true`).
///      To reach the second half of every life cycle, the handler keeps lists of the queued deposits,
///      pending withdrawals and proposed admin actions and draws from them most of the time; three
///      actions follow up on such an object directly (`matureAndExecute`, `settleWithdrawal`,
///      `executeAdmin` with a wait).
contract BridgeHandler is CommonBase, StdUtils {
    uint256 internal constant XMR = 1e12;
    uint256 internal constant ID_SPACE = 24;
    uint256 internal constant POOL_SIZE = 6;
    uint64 public constant ADMIN_DELAY = 2 hours;
    uint64 public constant RECOVERY_DELAY = 6 hours;
    uint64 internal constant DEADLINE = type(uint64).max;
    uint256 internal constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    string internal constant XMR_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

    struct ModelAction {
        uint8 kind; // 0 none, 1 rotation, 2 vault keys, 3 limits, 4 unpause, 5 recovery rotation
        uint256 executableAt;
        uint64 epoch;
        uint64 pauseCount;
        uint64 limitsVersion;
        uint8 threshold;
        uint256 keyMask;
        IXmrBridge.Limits limits;
    }

    XmrBridge public immutable BRIDGE;
    IOXMR public immutable TOKEN;

    /// @dev Candidate signer keys, ordered by ascending address; `current` is always a sub-sequence.
    uint256[] internal pool;
    uint256[] internal current;
    uint256 internal outsiderKey;
    address[4] public actors;
    string internal address95;
    string internal address106;

    // ---- the model's books -------------------------------------------------------------------
    uint256 public gMinted; // OXMR minted for deposits (instant + executed)
    uint256 public gBurned; // OXMR burned by withdrawal requests
    uint256 public gRefunded; // OXMR minted back by refunds
    uint256 public gQueued; // sum of queued mints
    uint256 public gPending; // sum of pending withdrawals
    mapping(bytes32 id => uint8) public gState; // 0 none, 1 queued, 2 minted
    mapping(bytes32 id => uint256) public gMintCount;
    mapping(bytes32 id => uint32) public gAttempt;
    mapping(bytes32 id => uint256) internal gAmount;
    mapping(bytes32 id => uint32) internal gRoute;
    mapping(bytes32 id => uint256) internal gExecutableAt;
    mapping(bytes32 id => uint64) public gQueuedEpoch;
    /// @notice Set if a queued mint was ever executed in another epoch than the one that queued it.
    bool public executedOutsideItsEpoch;
    bytes32[] internal queuedList;
    mapping(uint32 route => address) internal gRouteRecipient;
    mapping(uint32 route => uint256) public gMintedByRoute;
    uint256 public gWithdrawals; // number of requests
    mapping(uint256 id => uint8) public gWStatus; // 0 none, 1 pending, 2 paid, 3 refunded
    mapping(uint256 id => uint256) internal gWAmount;
    mapping(uint256 id => address) internal gWRequester;
    mapping(uint256 id => bytes32) public gRequestHash;
    mapping(uint256 id => uint256) public gPaidCount;
    mapping(uint256 id => uint256) public gRefundCount;
    uint256[] internal pendingList;
    mapping(bytes32 xmrTxid => bool) internal gTxidUsed;
    bytes32 internal lastTxid;
    uint64 public gEpoch = 1;
    uint8 public gThreshold;
    uint256 public gNonce;
    bool public gPaused;
    uint64 public gPauseCount;
    uint256 public gLastUnpausedAt;
    uint32 public gRoutes;
    IXmrBridge.Limits internal gLimits;
    uint64 internal gLimitsVersion = 1;
    uint256 internal gWindowEnd;
    uint256 internal gWindowUsed;
    mapping(uint256 windowStart => uint256) public gWindowSum;
    uint256 public gNextActionId = 1;
    uint256 public gPendingRecovery; // id of the pending recovery rotation, or 0
    mapping(uint256 id => ModelAction) internal gActions;
    uint256[] internal actionList;

    /// @notice First disagreement between the bridge and the model; empty when there is none.
    string public violation;
    /// @notice Successful calls per action, to show that the handler really exercises the bridge.
    mapping(string action => uint256) public successes;
    /// @notice Broken-signature calls per entry point (0 mint .. 6 unpause) that were rejected by the
    ///         signature check itself, in a state in which good signatures would have been accepted.
    mapping(uint256 fn => uint256) public rejectedBySignatureCheck;
    uint256 public skippedBadSignatureCalls;
    uint256 internal freshIdCounter;

    constructor() {
        pool = new uint256[](POOL_SIZE);
        for (uint256 i = 0; i < POOL_SIZE; ++i) {
            pool[i] = uint256(keccak256(abi.encode("invariant signer", i)));
        }
        for (uint256 i = 1; i < POOL_SIZE; ++i) {
            for (uint256 j = i; j > 0 && vm.addr(pool[j - 1]) > vm.addr(pool[j]); --j) {
                (pool[j - 1], pool[j]) = (pool[j], pool[j - 1]);
            }
        }
        outsiderKey = uint256(keccak256("invariant outsider"));
        current = _keysOfMask(0x15); // pool keys 0, 2 and 4
        gThreshold = 2;
        gLimits = IXmrBridge.Limits({
            supplyCap: 2_000 * XMR,
            mintWindowCap: 500 * XMR,
            mintWindow: 1 hours,
            instantMintMax: 100 * XMR,
            largeMintDelay: 10 minutes,
            minDeposit: 1,
            minWithdrawal: XMR / 100
        });
        BRIDGE = new XmrBridge(
            _addresses(current),
            gThreshold,
            2,
            keccak256("spend"),
            keccak256("view"),
            gLimits,
            ADMIN_DELAY,
            RECOVERY_DELAY
        );
        TOKEN = BRIDGE.oxmr();
        for (uint32 i = 0; i < 4; ++i) {
            actors[i] = address(uint160(uint256(keccak256(abi.encode("invariant actor", i)))));
            BRIDGE.registerRoute(actors[i]);
            gRouteRecipient[i + 1] = actors[i];
        }
        gRoutes = 4;
        address95 = _alphabetString(95);
        address106 = _alphabetString(106);
    }

    // =============================================================== views for the invariant tests

    /// @notice The deposit ids the handler works with: `depositId(0)` .. `depositId(23)`.
    function depositId(uint256 n) external pure returns (bytes32) {
        return _id(n);
    }

    /// @notice Address of pool key `i` (0..5); the signer set is always a subset of these.
    function poolAddress(uint256 i) external view returns (address) {
        return vm.addr(pool[i]);
    }

    /// @notice Hash of the limits the model has in force.
    function gLimitsHash() external view returns (bytes32) {
        return keccak256(abi.encode(gLimits));
    }

    /// @notice Kind the model expects for admin action `id` (0 when none is pending).
    function gActionKind(uint256 id) external view returns (uint8) {
        return gActions[id].kind;
    }

    // =============================================================== deposits

    function registerRoute(uint256 actorSeed) external {
        address recipient = actors[actorSeed % 4];
        try BRIDGE.registerRoute(recipient) returns (uint32 index) {
            if (index != gRoutes + 1) _fail("registerRoute: index");
            gRoutes = index;
            gRouteRecipient[index] = recipient;
            ++successes["registerRoute"];
        } catch {
            _fail("registerRoute: unexpected revert");
        }
    }

    /// @dev Anything goes: unknown routes, zero, queue-sized and cap-sized amounts.
    function mint(uint256 idSeed, uint256 routeSeed, uint256 amountSeed, uint256 sigSeed) external {
        uint32 route = SafeCast.toUint32(bound(routeSeed, 0, uint256(gRoutes) + 1)); // 0 and the last do not exist
        _mint(_id(idSeed % ID_SPACE), route, _mintAmount(amountSeed), sigSeed);
    }

    /// @dev A mint of instant size to an existing route.
    function mintSmall(uint256 idSeed, uint256 amountSeed, uint256 sigSeed) external {
        uint32 route = SafeCast.toUint32(1 + (idSeed % gRoutes));
        _mint(_id(idSeed % ID_SPACE), route, bound(amountSeed, 1, _max(gLimits.instantMintMax, 1)), sigSeed);
    }

    /// @dev A mint of queue size to an existing route.
    function mintLarge(uint256 idSeed, uint256 amountSeed, uint256 sigSeed) external {
        uint32 route = SafeCast.toUint32(1 + (idSeed % gRoutes));
        uint256 amount = bound(amountSeed, gLimits.instantMintMax + 1, 3 * gLimits.instantMintMax + XMR);
        _mint(_id(idSeed % ID_SPACE), route, amount, sigSeed);
    }

    function _mint(bytes32 id, uint32 route, uint256 amount, uint256 sigSeed) internal {
        bytes32 txid = keccak256(abi.encode(id, amount));
        bytes[] memory sigs = _signGood(
            sigSeed,
            BridgeTypedData.mintStructHash(id, txid, route, gRouteRecipient[route], amount, gAttempt[id], gEpoch)
        );

        bool expected =
            !gPaused && amount != 0 && gState[id] == 0 && route >= 1 && route <= gRoutes && amount <= _room();
        bool instant = amount <= gLimits.instantMintMax && amount <= _windowRoom();
        uint256 supplyBefore = TOKEN.totalSupply();
        bool ok;
        try BRIDGE.mint(id, txid, route, amount, sigs) {
            ok = true;
        } catch {}
        _check(ok, expected, "mint");
        if (!ok) return;

        uint256 minted = TOKEN.totalSupply() - supplyBefore;
        if (instant) {
            if (minted != amount) _fail("mint: an instant mint did not mint the amount");
            _bookInstantMint(amount);
            _bookMinted(id, route, amount);
            ++successes["mint instant"];
        } else {
            if (minted != 0) _fail("mint: a queued mint changed the supply");
            gState[id] = 1;
            gAmount[id] = amount;
            gRoute[id] = route;
            gExecutableAt[id] = block.timestamp + gLimits.largeMintDelay;
            gQueuedEpoch[id] = gEpoch;
            gQueued += amount;
            queuedList.push(id);
            ++successes["mint queued"];
        }
    }

    function executeQueuedMint(uint256 idSeed, address caller) external {
        _executeQueued(_pickQueued(idSeed), caller);
    }

    /// @dev Follow-up: waits until a queued mint of this epoch is ready (if that is soon) and executes it.
    function matureAndExecute(uint256 idSeed) external {
        if (queuedList.length == 0) return;
        bytes32 id = queuedList[idSeed % queuedList.length];
        uint256 readyAt = _readyAt(id);
        if (readyAt > block.timestamp && readyAt - block.timestamp <= ADMIN_DELAY) vm.warp(readyAt);
        _executeQueued(id, actors[idSeed % 4]);
    }

    function _executeQueued(bytes32 id, address caller) internal {
        bool expected = !gPaused && gState[id] == 1 && gQueuedEpoch[id] == gEpoch && block.timestamp >= _readyAt(id);
        uint256 supplyBefore = TOKEN.totalSupply();
        bool ok;
        vm.prank(caller);
        try BRIDGE.executeQueuedMint(id) {
            ok = true;
        } catch {}
        _check(ok, expected, "executeQueuedMint");
        if (!ok) return;

        if (TOKEN.totalSupply() - supplyBefore != gAmount[id]) _fail("executeQueuedMint: wrong amount minted");
        if (gQueuedEpoch[id] != BRIDGE.epoch()) executedOutsideItsEpoch = true;
        gQueued -= gAmount[id];
        _removeQueued(id);
        _bookMinted(id, gRoute[id], gAmount[id]);
        ++successes["executeQueuedMint"];
    }

    function cancelQueuedMint(uint256 idSeed, uint256 callerSeed) external {
        bool bySigner = callerSeed % 4 != 0;
        address caller = bySigner ? vm.addr(current[callerSeed % current.length]) : actors[callerSeed % 4];
        _cancel(_pickQueued(idSeed), caller, bySigner);
    }

    /// @dev Follow-up on one object: a queue-size mint, then a veto, its execution after the wait, or
    ///      nothing yet.
    function queueAndResolve(uint256 idSeed, uint256 amountSeed, uint256 seed) external {
        bytes32 id = _id(idSeed % ID_SPACE);
        uint32 route = SafeCast.toUint32(1 + (idSeed % gRoutes));
        _mint(id, route, bound(amountSeed, gLimits.instantMintMax + 1, 3 * gLimits.instantMintMax + XMR), seed);
        if (gState[id] != 1 || seed % 3 == 0) return;
        if (seed % 3 == 1) {
            _cancel(id, vm.addr(current[seed % current.length]), true);
        } else {
            uint256 readyAt = _readyAt(id);
            if (readyAt > block.timestamp) vm.warp(readyAt);
            _executeQueued(id, actors[seed % 4]);
        }
    }

    function _cancel(bytes32 id, address caller, bool bySigner) internal {
        bool expected = bySigner && gState[id] == 1;
        uint256 supplyBefore = TOKEN.totalSupply();
        bool ok;
        vm.prank(caller);
        try BRIDGE.cancelQueuedMint(id) {
            ok = true;
        } catch {}
        _check(ok, expected, "cancelQueuedMint");
        if (!ok) return;

        if (TOKEN.totalSupply() != supplyBefore) _fail("cancelQueuedMint: supply changed");
        gQueued -= gAmount[id];
        gState[id] = 0;
        ++gAttempt[id];
        _removeQueued(id);
        ++successes["cancelQueuedMint"];
    }

    function dropStaleQueuedMint(uint256 idSeed, address caller) external {
        bytes32 id = _pickQueued(idSeed);
        bool expected = gState[id] == 1 && gQueuedEpoch[id] != gEpoch;
        bool ok;
        vm.prank(caller);
        try BRIDGE.dropStaleQueuedMint(id) {
            ok = true;
        } catch {}
        _check(ok, expected, "dropStaleQueuedMint");
        if (!ok) return;

        gQueued -= gAmount[id];
        gState[id] = 0;
        _removeQueued(id);
        ++successes["dropStaleQueuedMint"];
    }

    // =============================================================== withdrawals

    function requestWithdrawal(uint256 actorSeed, uint256 amountSeed, uint256 addressSeed) external {
        address actor = _holder(actorSeed);
        _request(actor, bound(amountSeed, 0, TOKEN.balanceOf(actor) + 1), addressSeed);
    }

    /// @dev Follow-up on one object: a real request, then its payout, its refund, or nothing yet.
    function withdrawAndSettle(uint256 actorSeed, uint256 amountSeed, uint256 seed) external {
        uint256 id = _requestSomething(actorSeed, amountSeed);
        if (id == 0 || seed % 3 == 0) return;
        if (seed % 3 == 1) {
            uint256[] memory ids = new uint256[](1);
            ids[0] = id;
            _markPaid(ids, keccak256(abi.encode("direct settlement", seed, id)), seed >> 8);
        } else {
            _refund(id, seed >> 8);
        }
    }

    /// @dev An actor that holds OXMR if there is one, starting the search at a random actor.
    function _holder(uint256 actorSeed) internal view returns (address actor) {
        uint256 first = actorSeed % 4;
        actor = actors[first];
        for (uint256 i = 1; i < 4 && TOKEN.balanceOf(actor) == 0; ++i) {
            actor = actors[(first + i) % 4];
        }
    }

    /// @dev A request that should be accepted, if any actor holds enough; returns its id or 0.
    function _requestSomething(uint256 actorSeed, uint256 amountSeed) internal returns (uint256) {
        address actor = _holder(actorSeed);
        uint256 balance = TOKEN.balanceOf(actor);
        if (balance < gLimits.minWithdrawal) return 0;
        return _request(actor, bound(amountSeed, gLimits.minWithdrawal, balance), 1);
    }

    function _request(address actor, uint256 amount, uint256 addressSeed) internal returns (uint256 requested) {
        uint256 balance = TOKEN.balanceOf(actor);
        bool badAddress = addressSeed % 8 == 0;
        string memory xmrAddress =
            badAddress ? "0 is not in the Monero alphabet" : (addressSeed % 2 == 0 ? address95 : address106);
        bool expected = !gPaused && amount >= gLimits.minWithdrawal && amount <= balance && !badAddress;
        uint256 supplyBefore = TOKEN.totalSupply();
        vm.prank(actor);
        try BRIDGE.requestWithdrawal(amount, xmrAddress) returns (uint256 id) {
            _check(true, expected, "requestWithdrawal");
            if (id != gWithdrawals + 1) _fail("requestWithdrawal: id");
            if (supplyBefore - TOKEN.totalSupply() != amount) _fail("requestWithdrawal: wrong amount burned");
            if (balance - TOKEN.balanceOf(actor) != amount) _fail("requestWithdrawal: burned from someone else");
            gWithdrawals = id;
            gWStatus[id] = 1;
            gWAmount[id] = amount;
            gWRequester[id] = actor;
            gRequestHash[id] =
                BridgeTypedData.requestHash(actor, amount, xmrAddress, SafeCast.toUint64(block.timestamp));
            if (BRIDGE.withdrawalRequestHash(id) != gRequestHash[id]) _fail("requestWithdrawal: request hash");
            gBurned += amount;
            gPending += amount;
            pendingList.push(id);
            ++successes["requestWithdrawal"];
            requested = id;
        } catch {
            _check(false, expected, "requestWithdrawal");
        }
    }

    function markWithdrawalsPaid(uint256 seed, uint256 countSeed, uint256 sigSeed) external {
        uint256[] memory ids = new uint256[](bound(countSeed, 0, 3));
        for (uint256 i = 0; i < ids.length; ++i) {
            ids[i] = _pickWithdrawal(uint256(keccak256(abi.encode(seed, i))));
        }
        // Mostly a new Monero transaction, sometimes one that was recorded before.
        bytes32 xmrTxid = seed % 6 == 0 && lastTxid != bytes32(0) ? lastTxid : keccak256(abi.encode("payout", seed));
        _markPaid(ids, xmrTxid, sigSeed);
    }

    /// @dev Follow-up: pays or refunds one pending withdrawal.
    function settleWithdrawal(uint256 seed, uint256 sigSeed) external {
        if (pendingList.length == 0) return;
        uint256 id = pendingList[seed % pendingList.length];
        if (seed & (1 << 200) == 0) {
            uint256[] memory ids = new uint256[](1);
            ids[0] = id;
            _markPaid(ids, keccak256(abi.encode("settlement", seed)), sigSeed);
        } else {
            _refund(id, sigSeed);
        }
    }

    function _markPaid(uint256[] memory ids, bytes32 xmrTxid, uint256 sigSeed) internal {
        bool expected = ids.length != 0 && !gTxidUsed[xmrTxid];
        bytes32[] memory hashes = new bytes32[](ids.length);
        for (uint256 i = 0; i < ids.length; ++i) {
            hashes[i] = gRequestHash[ids[i]];
            if (gWStatus[ids[i]] != 1) expected = false;
            for (uint256 j = 0; j < i; ++j) {
                if (ids[j] == ids[i]) expected = false;
            }
        }
        bytes[] memory sigs = _signGood(
            sigSeed,
            BridgeTypedData.withdrawalsPaidStructHash(BridgeTypedData.requestsHash(ids, hashes), xmrTxid, gEpoch)
        );
        uint256 supplyBefore = TOKEN.totalSupply();
        bool ok;
        try BRIDGE.markWithdrawalsPaid(ids, xmrTxid, sigs) {
            ok = true;
        } catch {}
        _check(ok, expected, "markWithdrawalsPaid");
        if (!ok) return;

        if (TOKEN.totalSupply() != supplyBefore) _fail("markWithdrawalsPaid: supply changed");
        gTxidUsed[xmrTxid] = true;
        lastTxid = xmrTxid;
        for (uint256 i = 0; i < ids.length; ++i) {
            gWStatus[ids[i]] = 2;
            ++gPaidCount[ids[i]];
            gPending -= gWAmount[ids[i]];
            _removePending(ids[i]);
        }
        ++successes["markWithdrawalsPaid"];
    }

    function refundWithdrawal(uint256 idSeed, uint256 sigSeed) external {
        _refund(_pickWithdrawal(idSeed), sigSeed);
    }

    function _refund(uint256 id, uint256 sigSeed) internal {
        bool expected = gWStatus[id] == 1;
        bytes[] memory sigs = _signGood(sigSeed, BridgeTypedData.refundStructHash(id, gRequestHash[id], gEpoch));
        uint256 supplyBefore = TOKEN.totalSupply();
        uint256 balanceBefore = TOKEN.balanceOf(gWRequester[id]);
        bool ok;
        try BRIDGE.refundWithdrawal(id, sigs) {
            ok = true;
        } catch {}
        _check(ok, expected, "refundWithdrawal");
        if (!ok) return;

        if (TOKEN.totalSupply() - supplyBefore != gWAmount[id]) _fail("refundWithdrawal: wrong amount minted");
        if (TOKEN.balanceOf(gWRequester[id]) - balanceBefore != gWAmount[id]) {
            _fail("refundWithdrawal: wrong receiver");
        }
        gWStatus[id] = 3;
        ++gRefundCount[id];
        gRefunded += gWAmount[id];
        gPending -= gWAmount[id];
        _removePending(id);
        ++successes["refundWithdrawal"];
    }

    // =============================================================== admin: propose

    function proposeRotateSigners(uint256 seed, uint256 sigSeed) external {
        _proposeRotation(seed, sigSeed);
    }

    /// @dev Follow-up: a rotation carried through (propose, wait, execute). Queued mints and other
    ///      proposals of the old epoch become stale.
    function rotateNow(uint256 seed, uint256 sigSeed) external {
        if ((seed >> 16) % 3 != 0) return; // a rotation voids the queue and the proposals: not too often
        uint256 id = _proposeRotation(seed, sigSeed);
        if (id == 0) return;
        vm.warp(block.timestamp + ADMIN_DELAY);
        _executeAdmin(id, actors[seed % 4]);
    }

    function _proposeRotation(uint256 seed, uint256 sigSeed) internal returns (uint256 proposed) {
        uint256 mask = (seed % 63) + 1; // any non-empty subset of the six pool keys
        uint256[] memory keys = _keysOfMask(mask);
        uint8 newThreshold = SafeCast.toUint8(1 + ((seed >> 8) % keys.length));
        address[] memory addrs = _addresses(keys);
        bytes[] memory sigs =
            _signGood(sigSeed, BridgeTypedData.rotateSignersStructHash(addrs, newThreshold, gNonce, DEADLINE, gEpoch));
        try BRIDGE.proposeRotateSigners(addrs, newThreshold, DEADLINE, sigs) returns (uint256 id) {
            _bookAction(id, 1);
            gActions[id].keyMask = mask;
            gActions[id].threshold = newThreshold;
            ++successes["rotation proposed"];
            proposed = id;
        } catch {
            _fail("proposeRotateSigners: unexpected revert");
        }
    }

    function proposeSetVaultKeys(uint256 seed, uint256 sigSeed) external {
        bytes32 spendPub = keccak256(abi.encode("spend", seed));
        bytes32 viewPriv = keccak256(abi.encode("view", seed));
        bytes[] memory sigs =
            _signGood(sigSeed, BridgeTypedData.setVaultKeysStructHash(spendPub, viewPriv, gNonce, DEADLINE, gEpoch));
        try BRIDGE.proposeSetVaultKeys(spendPub, viewPriv, DEADLINE, sigs) returns (uint256 id) {
            _bookAction(id, 2);
            ++successes["vault keys proposed"];
        } catch {
            _fail("proposeSetVaultKeys: unexpected revert");
        }
    }

    function setLimits(uint256 seed, uint256 sigSeed) external {
        uint256 committed = _committed();
        IXmrBridge.Limits memory l = gLimits;
        uint256 mode = seed % 10;
        seed /= 10;
        if (mode < 4) {
            // Tighter or equal in every rule.
            l.supplyCap = bound(seed, committed, _max(committed, l.supplyCap));
            l.mintWindowCap = _min(bound(seed >> 16, 0, l.mintWindowCap), l.supplyCap);
            l.instantMintMax = bound(seed >> 32, 0, _min(l.instantMintMax, l.mintWindowCap));
            l.mintWindow =
                SafeCast.toUint64(bound(seed >> 48, l.mintWindow, _min(uint256(l.mintWindow) + 1 hours, 30 days)));
            l.largeMintDelay = SafeCast.toUint64(bound(seed >> 64, l.largeMintDelay, ADMIN_DELAY));
        } else if (mode < 9) {
            // Any valid limits; usually looser somewhere.
            l.supplyCap = bound(seed, committed, committed + 3_000 * XMR);
            l.mintWindowCap = _min(bound(seed >> 16, 0, l.supplyCap), 600 * XMR);
            l.instantMintMax = _min(bound(seed >> 32, 0, l.mintWindowCap), 150 * XMR);
            l.mintWindow = SafeCast.toUint64(bound(seed >> 48, 1, 3 hours));
            l.largeMintDelay = SafeCast.toUint64(bound(seed >> 64, 1, ADMIN_DELAY));
            l.minDeposit = (seed >> 72) % 3;
            l.minWithdrawal = bound(seed >> 80, 1, XMR);
        } else {
            // Exactly one rule broken.
            uint256 broken = seed % 6;
            if (broken == 0) l.mintWindow = seed & 16 == 0 ? 0 : 30 days + 1;
            if (broken == 1) l.instantMintMax = l.mintWindowCap + 1;
            if (broken == 2) l.mintWindowCap = l.supplyCap + 1;
            if (broken == 3) l.largeMintDelay = seed & 16 == 0 ? 0 : ADMIN_DELAY + 1;
            if (broken == 4) l.minWithdrawal = seed & 16 == 0 ? 0 : 10 * XMR + 1;
            if (broken == 5) l.supplyCap = uint256(type(uint64).max) + 1;
        }
        bool valid = _limitsValid(l, committed);
        bool tightening = _isTightening(l);

        bytes[] memory sigs = _signGood(sigSeed, BridgeTypedData.setLimitsStructHash(l, gNonce, DEADLINE, gEpoch));
        try BRIDGE.setLimits(l, DEADLINE, sigs) returns (uint256 id) {
            _check(true, valid, "setLimits");
            if (tightening) {
                if (id != 0) _fail("setLimits: a pure tightening was delayed");
                ++gNonce;
                gLimits = l;
                ++gLimitsVersion;
                ++successes["limits tightened"];
            } else {
                if (id == 0) _fail("setLimits: a loosening was applied without the delay");
                _bookAction(id, 3);
                gActions[id].limits = l;
                gActions[id].limitsVersion = gLimitsVersion;
                ++successes["limits proposed"];
            }
        } catch {
            _check(false, valid, "setLimits");
        }
    }

    function proposeUnpause(uint256 sigSeed) external {
        _proposeUnpause(sigSeed);
    }

    /// @dev Follow-up: ends a pause the proper way (propose, wait, execute), so that a paused bridge
    ///      does not swallow the rest of a run.
    function endPause(uint256 sigSeed) external {
        if (!gPaused) return;
        uint256 id = _proposeUnpause(sigSeed);
        if (id == 0) return;
        vm.warp(block.timestamp + ADMIN_DELAY);
        _executeAdmin(id, actors[sigSeed % 4]);
    }

    function _proposeUnpause(uint256 sigSeed) internal returns (uint256 proposed) {
        bytes[] memory sigs =
            _signGood(sigSeed, BridgeTypedData.unpauseStructHash(gPauseCount, gNonce, DEADLINE, gEpoch));
        try BRIDGE.proposeUnpause(DEADLINE, sigs) returns (uint256 id) {
            _check(true, gPaused, "proposeUnpause");
            _bookAction(id, 4);
            gActions[id].pauseCount = gPauseCount;
            ++successes["unpause proposed"];
            proposed = id;
        } catch {
            _check(false, gPaused, "proposeUnpause");
        }
    }

    /// @dev A rotation on the slow path. Only one can be pending.
    function proposeRecoveryRotation(uint256 seed, uint256 sigSeed) external {
        uint256 mask = (seed % 63) + 1;
        uint256[] memory keys = _keysOfMask(mask);
        uint8 newThreshold = SafeCast.toUint8(1 + ((seed >> 8) % keys.length));
        address[] memory addrs = _addresses(keys);
        bytes[] memory sigs = _signGood(
            sigSeed, BridgeTypedData.recoveryRotationStructHash(addrs, newThreshold, gNonce, DEADLINE, gEpoch)
        );
        bool expected = gPendingRecovery == 0;
        try BRIDGE.proposeRecoveryRotation(addrs, newThreshold, DEADLINE, sigs) returns (uint256 id) {
            _check(true, expected, "proposeRecoveryRotation");
            _bookAction(id, 5);
            gActions[id].keyMask = mask;
            gActions[id].threshold = newThreshold;
            gPendingRecovery = id;
            ++successes["recovery proposed"];
        } catch {
            _check(false, expected, "proposeRecoveryRotation");
        }
    }

    /// @dev The signer set as a whole cancels the pending recovery rotation; one call in three names
    ///      some other id instead.
    function cancelRecovery(uint256 idSeed, uint256 sigSeed) external {
        if ((idSeed >> 16) % 3 != 0) return; // two calls in three do nothing: let most recoveries mature
        uint256 id = idSeed % 3 == 0 ? _pickAction(idSeed >> 2) : gPendingRecovery;
        bool expected = id != 0 && id == gPendingRecovery;
        bytes[] memory sigs = _signGood(sigSeed, BridgeTypedData.cancelRecoveryStructHash(id, gNonce, DEADLINE, gEpoch));
        bool ok;
        try BRIDGE.cancelRecovery(id, DEADLINE, sigs) {
            ok = true;
        } catch {}
        _check(ok, expected, "cancelRecovery");
        if (!ok) return;
        ++gNonce;
        _removeAction(id);
        gPendingRecovery = 0;
        ++successes["recovery cancelled"];
    }

    // =============================================================== admin: execute, cancel, pause

    /// @dev Half of the time waits for the delay of the chosen action first (a follow-up on the object).
    function executeAdmin(uint256 idSeed, uint256 waitSeed, address caller) external {
        uint256 id = _pickAction(idSeed);
        if (gActions[id].kind != 0 && waitSeed % 2 == 0 && block.timestamp < gActions[id].executableAt) {
            vm.warp(gActions[id].executableAt);
        }
        _executeAdmin(id, caller);
    }

    function _executeAdmin(uint256 id, address caller) internal {
        ModelAction storage action = gActions[id];
        bool expected = action.kind != 0 && action.epoch == gEpoch && block.timestamp >= action.executableAt;
        if (expected && action.kind == 3) {
            expected = action.limitsVersion == gLimitsVersion && _limitsValid(action.limits, _committed());
        }
        if (expected && action.kind == 4) expected = action.pauseCount == gPauseCount && gPaused;

        uint256 supplyBefore = TOKEN.totalSupply();
        bool ok;
        vm.prank(caller);
        try BRIDGE.executeAdmin(id) {
            ok = true;
        } catch {}
        _check(ok, expected, "executeAdmin");
        if (!ok) return;

        if (TOKEN.totalSupply() != supplyBefore) _fail("executeAdmin: supply changed");
        if (action.kind == 1 || action.kind == 5) {
            current = _keysOfMask(action.keyMask);
            gThreshold = action.threshold;
            ++gEpoch;
            gPendingRecovery = 0; // any executed rotation ends the recovery rotation of the old epoch
            ++successes[action.kind == 1 ? "rotation executed" : "recovery executed"];
        } else if (action.kind == 2) {
            ++successes["vault keys executed"];
        } else if (action.kind == 3) {
            gLimits = action.limits;
            ++gLimitsVersion;
            ++successes["limits executed"];
        } else {
            gPaused = false;
            gLastUnpausedAt = block.timestamp;
            ++successes["unpause executed"];
        }
        _removeAction(id);
    }

    /// @dev Every second call does nothing, so that most proposals live long enough to be executed.
    function cancelAdmin(uint256 idSeed, uint256 callerSeed) external {
        if ((callerSeed >> 16) % 2 != 0) return;
        uint256 id = _pickAction(idSeed);
        bool bySigner = callerSeed % 4 != 0;
        address caller = bySigner ? vm.addr(current[callerSeed % current.length]) : actors[callerSeed % 4];
        bool expected = bySigner && gActions[id].kind != 0 && gActions[id].kind != 5; // not a recovery
        bool ok;
        vm.prank(caller);
        try BRIDGE.cancelAdmin(id) {
            ok = true;
        } catch {}
        _check(ok, expected, "cancelAdmin");
        if (!ok) return;
        _removeAction(id);
        ++successes["cancelAdmin"];
    }

    /// @dev Two calls out of three do nothing, so that the bridge is not paused most of the time.
    function pause(uint256 callerSeed) external {
        if ((callerSeed >> 16) % 3 != 0) return;
        bool bySigner = callerSeed % 4 != 0;
        _pause(bySigner ? vm.addr(current[callerSeed % current.length]) : actors[callerSeed % 4], bySigner);
    }

    function _pause(address caller, bool bySigner) internal {
        bool expected = bySigner && !gPaused;
        bool ok;
        vm.prank(caller);
        try BRIDGE.pause() {
            ok = true;
        } catch {}
        _check(ok, expected, "pause");
        if (!ok) return;
        gPaused = true;
        ++gPauseCount;
        ++successes["pause"];
    }

    function warp(uint256 secondsSeed) external {
        vm.warp(block.timestamp + bound(secondsSeed, 0, 2 hours));
    }

    function transfer(uint256 fromSeed, uint256 toSeed, uint256 amountSeed) external {
        address from = actors[fromSeed % 4];
        uint256 amount = bound(amountSeed, 0, TOKEN.balanceOf(from));
        vm.prank(from);
        try TOKEN.transfer(actors[toSeed % 4], amount) returns (bool moved) {
            if (!moved) _fail("transfer: returned false");
            ++successes["transfer"];
        } catch {
            _fail("transfer: unexpected revert");
        }
    }

    // =============================================================== calls with broken signatures

    /// @dev A call that correct signatures would carry in the current state.
    struct BadCall {
        uint256 fn; // 0 mint, 1 refund, 2 mark paid, 3 rotate, 4 vault keys, 5 limits, 6 unpause
        bytes32 id;
        uint256 withdrawalId;
        uint256 amount;
        IXmrBridge.Limits limits;
    }

    /// @dev Builds a call that correct signatures would carry in the current state (the call is
    ///      skipped when the state allows none), breaks only the signature set, in one of nine ways,
    ///      and requires a revert by the signature check itself. A success, or a revert for another
    ///      reason, is a violation. Mints are tried in instant size and in queue size.
    function callWithBadSignatures(uint256 fnSeed, uint256 modeSeed, uint256 seed) external {
        BadCall memory c;
        c.fn = fnSeed % 7;
        c.id = _id(1_000_000 + freshIdCounter++);
        // A refund or a payout needs a pending withdrawal: make one if there is none.
        if ((c.fn == 1 || c.fn == 2) && pendingList.length == 0 && !gPaused) _requestSomething(seed, seed >> 8);
        c.withdrawalId = pendingList.length == 0 ? 0 : pendingList[seed % pendingList.length];
        // An unpause needs a pause: one signer pauses, and the pause is ended properly afterwards.
        bool pausedForThis = c.fn == 6 && !gPaused;
        if (pausedForThis) _pause(vm.addr(current[0]), true);
        c.amount = seed & 1 == 0 ? 1 : gLimits.instantMintMax + 1;
        c.limits = gLimits;
        if (seed & 2 == 0 && c.limits.supplyCap < type(uint64).max) c.limits.supplyCap += 1; // a loosening

        bool possible = true;
        if (c.fn == 0) possible = !gPaused && c.amount <= _room();
        if (c.fn == 1 || c.fn == 2) possible = c.withdrawalId != 0;
        if (c.fn == 6) possible = gPaused;
        if (!possible) {
            ++skippedBadSignatureCalls;
            return;
        }

        bytes32 thisEpoch = _badHash(c, gEpoch);
        bytes32 nextEpoch = _badHash(c, gEpoch + 1);
        bytes[] memory sigs = _signBad(modeSeed % 9, seed, thisEpoch, nextEpoch);
        _expectSignatureRejection(c.fn, _badCall(c, sigs));
        if (pausedForThis) {
            uint256 unpauseId = _proposeUnpause(seed);
            vm.warp(block.timestamp + ADMIN_DELAY);
            _executeAdmin(unpauseId, actors[seed % 4]);
        }
    }

    function _expectSignatureRejection(uint256 fn, bytes memory data) internal {
        uint256 supplyBefore = TOKEN.totalSupply();
        (bool ok, bytes memory returned) = address(BRIDGE).call(data);
        if (ok) {
            _fail("a call with a broken signature set was accepted");
            return;
        }
        if (TOKEN.totalSupply() != supplyBefore) _fail("supply changed in a rejected call");
        // The first four bytes of the revert data are the error selector.
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes4 selector = bytes4(returned);
        if (
            selector != IXmrBridge.NotEnoughSignatures.selector && selector != IXmrBridge.InvalidSignature.selector
                && selector != IXmrBridge.SignatureNotFromSigner.selector
                && selector != IXmrBridge.SignaturesNotAscending.selector
        ) {
            _fail("a call with a broken signature set reverted for another reason");
            return;
        }
        ++rejectedBySignatureCheck[fn];
    }

    function _badHash(BadCall memory c, uint64 epoch) internal view returns (bytes32) {
        if (c.fn == 0) return BridgeTypedData.mintStructHash(c.id, c.id, 1, gRouteRecipient[1], c.amount, 0, epoch);
        if (c.fn == 1) return BridgeTypedData.refundStructHash(c.withdrawalId, gRequestHash[c.withdrawalId], epoch);
        if (c.fn == 2) {
            uint256[] memory ids = new uint256[](1);
            bytes32[] memory hashes = new bytes32[](1);
            (ids[0], hashes[0]) = (c.withdrawalId, gRequestHash[c.withdrawalId]);
            return BridgeTypedData.withdrawalsPaidStructHash(BridgeTypedData.requestsHash(ids, hashes), c.id, epoch);
        }
        if (c.fn == 3) return BridgeTypedData.rotateSignersStructHash(_outsiders(), 1, gNonce, DEADLINE, epoch);
        if (c.fn == 4) return BridgeTypedData.setVaultKeysStructHash(c.id, c.id, gNonce, DEADLINE, epoch);
        if (c.fn == 5) return BridgeTypedData.setLimitsStructHash(c.limits, gNonce, DEADLINE, epoch);
        return BridgeTypedData.unpauseStructHash(gPauseCount, gNonce, DEADLINE, epoch);
    }

    function _badCall(BadCall memory c, bytes[] memory sigs) internal view returns (bytes memory) {
        if (c.fn == 0) return abi.encodeCall(IXmrBridge.mint, (c.id, c.id, 1, c.amount, sigs));
        if (c.fn == 1) return abi.encodeCall(IXmrBridge.refundWithdrawal, (c.withdrawalId, sigs));
        if (c.fn == 2) {
            uint256[] memory ids = new uint256[](1);
            ids[0] = c.withdrawalId;
            return abi.encodeCall(IXmrBridge.markWithdrawalsPaid, (ids, c.id, sigs));
        }
        if (c.fn == 3) return abi.encodeCall(IXmrBridge.proposeRotateSigners, (_outsiders(), 1, DEADLINE, sigs));
        if (c.fn == 4) return abi.encodeCall(IXmrBridge.proposeSetVaultKeys, (c.id, c.id, DEADLINE, sigs));
        if (c.fn == 5) return abi.encodeCall(IXmrBridge.setLimits, (c.limits, DEADLINE, sigs));
        return abi.encodeCall(IXmrBridge.proposeUnpause, (DEADLINE, sigs));
    }

    function _outsiders() internal view returns (address[] memory list) {
        list = new address[](1);
        list[0] = vm.addr(outsiderKey);
    }

    // =============================================================== model helpers

    function _committed() internal view returns (uint256) {
        return gMinted + gRefunded - gBurned + gQueued + gPending;
    }

    function _room() internal view returns (uint256) {
        uint256 committed = _committed();
        return committed >= gLimits.supplyCap ? 0 : gLimits.supplyCap - committed;
    }

    function _windowRoom() internal view returns (uint256) {
        uint256 used = block.timestamp >= gWindowEnd ? 0 : gWindowUsed;
        return used >= gLimits.mintWindowCap ? 0 : gLimits.mintWindowCap - used;
    }

    /// @dev A queued mint is ready at its own time, and not before one full delay after an unpause.
    function _readyAt(bytes32 id) internal view returns (uint256) {
        return _max(gExecutableAt[id], gLastUnpausedAt + gLimits.largeMintDelay);
    }

    function _limitsValid(IXmrBridge.Limits memory l, uint256 committed) internal pure returns (bool) {
        return l.mintWindow >= 1 && l.mintWindow <= 30 days && l.instantMintMax <= l.mintWindowCap
            && l.mintWindowCap <= l.supplyCap && l.supplyCap <= type(uint64).max && l.largeMintDelay >= 1
            && l.largeMintDelay <= ADMIN_DELAY && l.minWithdrawal >= 1 && l.minWithdrawal <= 10 * XMR
            && l.supplyCap >= committed;
    }

    function _isTightening(IXmrBridge.Limits memory l) internal view returns (bool) {
        return l.supplyCap <= gLimits.supplyCap && l.mintWindowCap <= gLimits.mintWindowCap
            && l.instantMintMax <= gLimits.instantMintMax && l.mintWindow >= gLimits.mintWindow
            && l.largeMintDelay >= gLimits.largeMintDelay && l.minDeposit == gLimits.minDeposit
            && l.minWithdrawal == gLimits.minWithdrawal;
    }

    /// @dev Books an instant mint in the model's window and checks the bridge's window against it:
    ///      the mint lies inside its window, and the window never holds more than `mintWindowCap`.
    function _bookInstantMint(uint256 amount) internal {
        if (block.timestamp >= gWindowEnd) {
            gWindowEnd = block.timestamp + gLimits.mintWindow;
            gWindowUsed = 0;
        }
        gWindowUsed += amount;

        uint256 start = BRIDGE.mintWindowStart();
        if (BRIDGE.mintWindowEnd() != gWindowEnd) _fail("mint window: end differs from the model");
        if (block.timestamp < start || block.timestamp >= BRIDGE.mintWindowEnd()) {
            _fail("mint window: instant mint outside its window");
        }
        gWindowSum[start] += amount;
        if (gWindowSum[start] > gLimits.mintWindowCap) _fail("mint window: more than mintWindowCap in one window");
    }

    function _bookMinted(bytes32 id, uint32 route, uint256 amount) internal {
        gState[id] = 2;
        ++gMintCount[id];
        gMinted += amount;
        gMintedByRoute[route] += amount;
    }

    /// @dev A proposal consumed the admin nonce and got the next action id.
    function _bookAction(uint256 id, uint8 kind) internal {
        if (id != gNextActionId) _fail("admin action: unexpected id");
        gNextActionId = id + 1;
        ++gNonce;
        ModelAction storage action = gActions[id];
        action.kind = kind;
        action.executableAt = block.timestamp + (kind == 5 ? RECOVERY_DELAY : ADMIN_DELAY);
        action.epoch = gEpoch;
        actionList.push(id);
    }

    function _removeAction(uint256 id) internal {
        delete gActions[id];
        for (uint256 i = 0; i < actionList.length; ++i) {
            if (actionList[i] == id) {
                actionList[i] = actionList[actionList.length - 1];
                actionList.pop();
                return;
            }
        }
    }

    function _removeQueued(bytes32 id) internal {
        for (uint256 i = 0; i < queuedList.length; ++i) {
            if (queuedList[i] == id) {
                queuedList[i] = queuedList[queuedList.length - 1];
                queuedList.pop();
                return;
            }
        }
    }

    function _removePending(uint256 id) internal {
        for (uint256 i = 0; i < pendingList.length; ++i) {
            if (pendingList[i] == id) {
                pendingList[i] = pendingList[pendingList.length - 1];
                pendingList.pop();
                return;
            }
        }
    }

    /// @dev Three times out of four something that is queued, else any id.
    function _pickQueued(uint256 seed) internal view returns (bytes32) {
        if (queuedList.length != 0 && seed % 4 != 0) return queuedList[(seed >> 2) % queuedList.length];
        return _id((seed >> 2) % ID_SPACE);
    }

    /// @dev Three times out of four something that is pending, else any id (also 0 and one too many).
    function _pickWithdrawal(uint256 seed) internal view returns (uint256) {
        if (pendingList.length != 0 && seed % 4 != 0) return pendingList[(seed >> 2) % pendingList.length];
        return (seed >> 2) % (gWithdrawals + 2);
    }

    function _pickAction(uint256 seed) internal view returns (uint256) {
        if (actionList.length != 0 && seed % 4 != 0) return actionList[(seed >> 2) % actionList.length];
        return (seed >> 2) % (gNextActionId + 1);
    }

    /// @dev Zero, small (instant size), large (queue size) and near-the-cap amounts.
    function _mintAmount(uint256 seed) internal view returns (uint256) {
        uint256 kind = seed % 10;
        seed /= 10;
        if (kind == 0) return 0;
        if (kind <= 5) return bound(seed, 1, _max(gLimits.instantMintMax, 1));
        if (kind <= 8) return bound(seed, gLimits.instantMintMax + 1, 3 * gLimits.instantMintMax + XMR);
        return bound(seed, gLimits.supplyCap / 2, gLimits.supplyCap + XMR);
    }

    function _check(bool ok, bool expected, string memory action) internal {
        if (ok != expected) _fail(string.concat(action, ok ? ": unexpected success" : ": unexpected revert"));
    }

    function _fail(string memory what) internal {
        if (bytes(violation).length == 0) violation = what;
    }

    function _id(uint256 n) internal pure returns (bytes32) {
        return keccak256(abi.encode("invariant deposit", n));
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    function _max(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a : b;
    }

    function _alphabetString(uint256 length) internal pure returns (string memory) {
        bytes memory out = new bytes(length);
        for (uint256 i = 0; i < length; ++i) {
            out[i] = bytes(XMR_ALPHABET)[i % 58];
        }
        return string(out);
    }

    function _keysOfMask(uint256 mask) internal view returns (uint256[] memory keys) {
        uint256 count = 0;
        for (uint256 i = 0; i < POOL_SIZE; ++i) {
            if (mask >> i & 1 == 1) ++count;
        }
        keys = new uint256[](count);
        uint256 next = 0;
        for (uint256 i = 0; i < POOL_SIZE; ++i) {
            if (mask >> i & 1 == 1) keys[next++] = pool[i];
        }
    }

    function _addresses(uint256[] memory keys) internal pure returns (address[] memory addrs) {
        addrs = new address[](keys.length);
        for (uint256 i = 0; i < keys.length; ++i) {
            addrs[i] = vm.addr(keys[i]);
        }
    }

    // =============================================================== signing

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return BridgeTypedData.digest(BridgeTypedData.domainSeparator(block.chainid, address(BRIDGE)), structHash);
    }

    function _signDigest(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev A random valid choice of signers: between `threshold` and all of them, ascending.
    function _goodKeys(uint256 seed) internal view returns (uint256[] memory keys) {
        uint256 total = current.length;
        uint256 count = gThreshold + (seed % (total - gThreshold + 1));
        keys = new uint256[](count);
        uint256 chosen = 0;
        for (uint256 i = 0; i < total && chosen < count; ++i) {
            // Take key i with probability (still needed) / (still available).
            if (uint256(keccak256(abi.encode(seed, i))) % (total - i) < count - chosen) keys[chosen++] = current[i];
        }
    }

    function _signWith(uint256[] memory keys, bytes32 digest) internal pure returns (bytes[] memory sigs) {
        sigs = new bytes[](keys.length);
        for (uint256 i = 0; i < keys.length; ++i) {
            sigs[i] = _signDigest(keys[i], digest);
        }
    }

    function _signGood(uint256 seed, bytes32 structHash) internal view returns (bytes[] memory) {
        return _signWith(_goodKeys(seed), _digest(structHash));
    }

    /// @dev Nine ways to get it wrong. `nextEpochHash` is the same message signed for epoch + 1.
    function _signBad(uint256 mode, uint256 seed, bytes32 structHash, bytes32 nextEpochHash)
        internal
        view
        returns (bytes[] memory sigs)
    {
        uint256[] memory keys = _goodKeys(seed);
        bytes32 digest = _digest(structHash);
        if (mode == 2 && keys.length < 2) mode = 0;

        if (mode == 0) {
            // One signature short of the threshold.
            uint256[] memory fewer = new uint256[](gThreshold - 1);
            for (uint256 i = 0; i < fewer.length; ++i) {
                fewer[i] = keys[i];
            }
            return _signWith(fewer, digest);
        }
        if (mode == 1) {
            // The same signer twice.
            uint256[] memory doubled = new uint256[](keys.length + 1);
            for (uint256 i = 0; i < keys.length; ++i) {
                doubled[i] = keys[i];
            }
            doubled[keys.length] = keys[keys.length - 1];
            return _signWith(doubled, digest);
        }
        if (mode == 2) {
            // Descending instead of ascending.
            uint256[] memory reversed = new uint256[](keys.length);
            for (uint256 i = 0; i < keys.length; ++i) {
                reversed[i] = keys[keys.length - 1 - i];
            }
            return _signWith(reversed, digest);
        }
        if (mode == 3) {
            // Someone who is not a signer among them.
            sigs = _signWith(keys, digest);
            sigs[seed % sigs.length] = _signDigest(outsiderKey, digest);
            return sigs;
        }
        if (mode == 4) return _signWith(keys, _digest(nextEpochHash)); // another epoch
        if (mode == 5) {
            // Another chain.
            bytes32 separator = BridgeTypedData.domainSeparator(block.chainid + 1, address(BRIDGE));
            return _signWith(keys, BridgeTypedData.digest(separator, structHash));
        }
        if (mode == 6) {
            // Another contract.
            bytes32 separator = BridgeTypedData.domainSeparator(block.chainid, address(this));
            return _signWith(keys, BridgeTypedData.digest(separator, structHash));
        }
        sigs = _signWith(keys, digest);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[0], digest);
        if (mode == 7) {
            // The high-s twin of a good signature.
            sigs[0] = abi.encodePacked(r, bytes32(SECP256K1_N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        } else {
            // A 64-byte (compact) encoding.
            sigs[0] = abi.encodePacked(r, s);
        }
    }
}
