// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IOXMR} from "./interfaces/IOXMR.sol";
import {IXmrBridge} from "./interfaces/IXmrBridge.sol";
import {OXMR} from "./OXMR.sol";

/// @title XmrBridge (v2)
/// @notice Mints OXMR against deposits into the Monero vault and burns it for withdrawals.
/// @dev There is no owner, no admin key, no proxy, no `receive`/fallback and no token rescue. Every
///      privileged action needs `threshold` EIP-712 signatures of the current signer set. Steps that
///      loosen the bridge (rotation, vault keys, unpause, any limit change that is not a pure
///      tightening) are only proposed by those signatures: they wait `adminDelay` and any single
///      signer can cancel them meanwhile. One signer alone can pause, veto a queued mint and cancel a
///      proposed admin action. `IXmrBridge` documents every external function, the message types and
///      who may call what; `README.md` explains the design decisions.
///
///      Accounting kept by this contract:
///      - `committedSupply() = oxmr.totalSupply() + queuedTotal + pendingWithdrawalTotal` never
///        exceeds `limits.supplyCap`;
///      - a deposit id moves None -> Minted, or None -> Queued -> Minted, or Queued -> None (veto or
///        stale drop); `Minted` is final, so an id is minted at most once;
///      - a withdrawal moves Pending -> Paid or Pending -> Refunded; both are final.
contract XmrBridge is IXmrBridge, EIP712, ReentrancyGuard {
    /// @dev A mint waiting in the delay queue. `epoch` is the epoch whose signers authorised it.
    struct QueuedMint {
        uint32 routeIndex;
        uint256 amount;
        bytes32 txid;
        uint64 executableAt;
        uint64 epoch;
    }

    /// @dev A withdrawal request.
    struct Withdrawal {
        address requester;
        uint256 amount;
        uint64 requestedAt;
        WithdrawalStatus status;
        bytes32 xmrTxid;
        string xmrAddress;
    }

    // ------------------------------------------------------------------------------------------
    // Constants
    // ------------------------------------------------------------------------------------------

    uint256 private constant MAX_SIGNERS = 32;
    uint64 private constant MAX_ADMIN_DELAY = 30 days;
    uint64 private constant MAX_RECOVERY_DELAY = 90 days;
    uint64 private constant MAX_MINT_WINDOW = 30 days;
    /// @dev Monero amounts are 64-bit; more OXMR than that can never be backed.
    uint256 private constant MAX_SUPPLY_CAP = type(uint64).max;
    /// @dev 10 XMR. Keeps a limit change from pricing ordinary holders out of withdrawing.
    uint256 private constant MAX_MIN_WITHDRAWAL = 10e12;
    uint8 private constant MAX_MONERO_NETWORK = 2;

    /// @dev One bit per ASCII code of the Monero base58 alphabet: 1-9, A-H, J-N, P-Z, a-k, m-z
    ///      (no 0, I, O, l). Bit `c` is set when the character with code `c` is allowed.
    uint256 private constant XMR_BASE58_CHARS =
        (0x1FF << 0x31) | (0xFF << 0x41) | (0x1F << 0x4A) | (0x7FF << 0x50) | (0x7FF << 0x61) | (0x3FFF << 0x6D);
    uint256 private constant XMR_ADDRESS_LENGTH = 95;
    uint256 private constant XMR_INTEGRATED_ADDRESS_LENGTH = 106;

    bytes32 private constant MINT_TYPEHASH = keccak256(
        "Mint(bytes32 outPubKey,bytes32 txid,uint32 routeIndex,address recipient,uint256 amount,uint32 attempt,uint64 epoch)"
    );
    bytes32 private constant WITHDRAWALS_PAID_TYPEHASH =
        keccak256("WithdrawalsPaid(bytes32 requestsHash,bytes32 xmrTxid,uint64 epoch)");
    bytes32 private constant REFUND_TYPEHASH = keccak256("Refund(uint256 id,bytes32 requestHash,uint64 epoch)");
    bytes32 private constant ROTATE_SIGNERS_TYPEHASH =
        keccak256("RotateSigners(bytes32 signersHash,uint8 threshold,uint256 nonce,uint64 deadline,uint64 epoch)");
    bytes32 private constant SET_VAULT_KEYS_TYPEHASH =
        keccak256("SetVaultKeys(bytes32 spendPub,bytes32 viewPriv,uint256 nonce,uint64 deadline,uint64 epoch)");
    bytes32 private constant SET_LIMITS_TYPEHASH =
        keccak256("SetLimits(bytes32 limitsHash,uint256 nonce,uint64 deadline,uint64 epoch)");
    bytes32 private constant UNPAUSE_TYPEHASH =
        keccak256("Unpause(uint64 pauseCount,uint256 nonce,uint64 deadline,uint64 epoch)");
    bytes32 private constant RECOVERY_ROTATION_TYPEHASH =
        keccak256("RecoveryRotation(bytes32 signersHash,uint8 threshold,uint256 nonce,uint64 deadline,uint64 epoch)");
    bytes32 private constant CANCEL_RECOVERY_TYPEHASH =
        keccak256("CancelRecovery(uint256 id,uint256 nonce,uint64 deadline,uint64 epoch)");

    // ------------------------------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------------------------------

    // The getter names of the three immutables are fixed by the specification.
    /// @inheritdoc IXmrBridge
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    IOXMR public immutable override oxmr;
    /// @inheritdoc IXmrBridge
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    uint8 public immutable override moneroNetwork;
    /// @inheritdoc IXmrBridge
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    uint64 public immutable override adminDelay;
    /// @inheritdoc IXmrBridge
    // forge-lint: disable-next-line(screaming-snake-case-immutable)
    uint64 public immutable override recoveryDelay;

    address[] private _signers;
    /// @inheritdoc IXmrBridge
    mapping(address account => bool) public override isSigner;
    /// @inheritdoc IXmrBridge
    uint8 public override threshold;
    /// @inheritdoc IXmrBridge
    uint64 public override epoch;
    /// @inheritdoc IXmrBridge
    bool public override paused;
    /// @inheritdoc IXmrBridge
    uint64 public override pauseCount;
    /// @inheritdoc IXmrBridge
    uint64 public override lastUnpausedAt;
    /// @inheritdoc IXmrBridge
    uint256 public override adminNonce;
    /// @inheritdoc IXmrBridge
    uint256 public override nextAdminActionId;
    /// @inheritdoc IXmrBridge
    uint256 public override pendingRecoveryId;
    mapping(uint256 id => AdminAction) private _adminActions;
    /// @dev Counts applied limit changes. A proposed limit change is void once another one was applied.
    uint64 private _limitsVersion;
    mapping(uint256 id => uint64 version) private _proposedAtLimitsVersion;

    /// @inheritdoc IXmrBridge
    bytes32 public override vaultSpendPub;
    /// @inheritdoc IXmrBridge
    bytes32 public override vaultViewPriv;
    /// @inheritdoc IXmrBridge
    Limits public override limits;

    /// @inheritdoc IXmrBridge
    mapping(uint32 index => address recipient) public override routes;
    /// @inheritdoc IXmrBridge
    uint32 public override nextRouteIndex;
    /// @inheritdoc IXmrBridge
    mapping(uint32 index => uint256 minted) public override mintedByRoute;

    /// @inheritdoc IXmrBridge
    mapping(bytes32 outPubKey => DepositState) public override depositState;
    /// @inheritdoc IXmrBridge
    mapping(bytes32 outPubKey => QueuedMint) public override queuedMints;
    /// @inheritdoc IXmrBridge
    mapping(bytes32 outPubKey => uint32 attempt) public override mintAttempt;
    /// @inheritdoc IXmrBridge
    uint256 public override queuedTotal;

    /// @inheritdoc IXmrBridge
    mapping(uint256 id => Withdrawal) public override withdrawals;
    /// @inheritdoc IXmrBridge
    mapping(uint256 id => bytes32 requestHash) public override withdrawalRequestHash;
    /// @inheritdoc IXmrBridge
    mapping(bytes32 xmrTxid => bool used) public override xmrTxidUsed;
    /// @inheritdoc IXmrBridge
    uint256 public override nextWithdrawalId;
    /// @inheritdoc IXmrBridge
    uint256 public override pendingWithdrawalTotal;

    /// @inheritdoc IXmrBridge
    uint64 public override mintWindowStart;
    /// @inheritdoc IXmrBridge
    uint64 public override mintWindowEnd;
    /// @inheritdoc IXmrBridge
    uint256 public override mintedInWindow;

    // ------------------------------------------------------------------------------------------
    // Modifiers
    // ------------------------------------------------------------------------------------------

    /// @dev Blocks the function while the bridge is paused.
    modifier whenNotPaused() {
        _checkNotPaused();
        _;
    }

    /// @dev Restricts the function to a current signer acting as `msg.sender`.
    modifier onlySigner() {
        _checkCallerIsSigner();
        _;
    }

    // ------------------------------------------------------------------------------------------
    // Constructor
    // ------------------------------------------------------------------------------------------

    /// @notice Deploys the bridge and its OXMR token. Whoever deploys keeps no role.
    /// @param signers_ The first signer set: 1 to 32 distinct non-zero addresses (epoch 1).
    /// @param threshold_ Signatures required: between 1 and `signers_.length`.
    /// @param moneroNetwork_ 0 mainnet (also regtest), 1 testnet, 2 stagenet.
    /// @param vaultSpendPub_ Public spend key of the vault; not zero.
    /// @param vaultViewPriv_ Private view key of the vault (public by design); not zero.
    /// @param limits_ The first limits; same rules as `setLimits`.
    /// @param adminDelay_ Delay of proposed admin actions in seconds: 1 second to 30 days and not
    ///        shorter than `limits_.largeMintDelay`. Cannot be changed later.
    /// @param recoveryDelay_ Delay of a recovery rotation in seconds: at least `adminDelay_`, at most
    ///        90 days. Cannot be changed later.
    constructor(
        address[] memory signers_,
        uint8 threshold_,
        uint8 moneroNetwork_,
        bytes32 vaultSpendPub_,
        bytes32 vaultViewPriv_,
        Limits memory limits_,
        uint64 adminDelay_,
        uint64 recoveryDelay_
    ) EIP712("XmrBridge", "1") {
        if (moneroNetwork_ > MAX_MONERO_NETWORK) revert InvalidMoneroNetwork(moneroNetwork_);
        if (adminDelay_ == 0 || adminDelay_ > MAX_ADMIN_DELAY) revert AdminDelayOutOfRange(adminDelay_);
        moneroNetwork = moneroNetwork_;
        if (recoveryDelay_ < adminDelay_ || recoveryDelay_ > MAX_RECOVERY_DELAY) {
            revert RecoveryDelayOutOfRange(recoveryDelay_);
        }
        adminDelay = adminDelay_;
        recoveryDelay = recoveryDelay_;
        oxmr = IOXMR(address(new OXMR()));
        nextRouteIndex = 1;
        nextWithdrawalId = 1;
        nextAdminActionId = 1;
        _setSigners(signers_, threshold_);
        _setVaultKeys(vaultSpendPub_, vaultViewPriv_);
        _validateLimits(limits_, 0, adminDelay_);
        _setLimits(limits_);
    }

    // ------------------------------------------------------------------------------------------
    // Functions open to anyone
    // ------------------------------------------------------------------------------------------

    /// @inheritdoc IXmrBridge
    function registerRoute(address recipient) external override returns (uint32 index) {
        if (recipient == address(0)) revert ZeroAddress();
        index = nextRouteIndex;
        nextRouteIndex = index + 1;
        routes[index] = recipient;
        emit RouteRegistered(index, recipient, msg.sender);
    }

    /// @inheritdoc IXmrBridge
    function requestWithdrawal(uint256 amount, string calldata xmrAddress)
        external
        override
        nonReentrant
        whenNotPaused
        returns (uint256 id)
    {
        uint256 minWithdrawal = limits.minWithdrawal;
        if (amount < minWithdrawal) revert WithdrawalTooSmall(amount, minWithdrawal);
        _checkXmrAddressFormat(xmrAddress);

        id = nextWithdrawalId;
        nextWithdrawalId = id + 1;
        uint64 requestedAt = SafeCast.toUint64(block.timestamp);
        withdrawals[id] = Withdrawal({
            requester: msg.sender,
            amount: amount,
            requestedAt: requestedAt,
            status: WithdrawalStatus.Pending,
            xmrTxid: bytes32(0),
            xmrAddress: xmrAddress
        });
        // What the signers sign for when they pay or refund this id. An id alone is only a position
        // in chain history; after a reorganisation it could name another request.
        withdrawalRequestHash[id] = keccak256(abi.encode(msg.sender, amount, keccak256(bytes(xmrAddress)), requestedAt));
        // The burned amount stays counted against the supply cap until the withdrawal is paid, so
        // that a refund can always be minted.
        pendingWithdrawalTotal += amount;
        emit WithdrawalRequested(id, msg.sender, amount, xmrAddress);

        oxmr.bridgeBurn(msg.sender, amount);
    }

    /// @inheritdoc IXmrBridge
    function executeQueuedMint(bytes32 outPubKey) external override nonReentrant whenNotPaused {
        DepositState state = depositState[outPubKey];
        if (state != DepositState.Queued) revert DepositNotQueued(outPubKey, state);
        QueuedMint memory queued = queuedMints[outPubKey];
        // Only the signer set that authorised a mint may have it executed.
        if (queued.epoch != epoch) revert QueuedMintStale(outPubKey, queued.epoch);
        // After an unpause every queued mint waits one more full delay: the veto window starts again.
        uint64 readyAt = lastUnpausedAt + limits.largeMintDelay;
        if (queued.executableAt > readyAt) readyAt = queued.executableAt;
        if (block.timestamp < readyAt) revert QueuedMintNotReady(outPubKey, readyAt);

        depositState[outPubKey] = DepositState.Minted;
        delete queuedMints[outPubKey];
        queuedTotal -= queued.amount;
        _mintDeposit(outPubKey, queued.txid, queued.routeIndex, routes[queued.routeIndex], queued.amount);
    }

    /// @inheritdoc IXmrBridge
    function dropStaleQueuedMint(bytes32 outPubKey) external override {
        DepositState state = depositState[outPubKey];
        if (state != DepositState.Queued) revert DepositNotQueued(outPubKey, state);
        uint64 queuedEpoch = queuedMints[outPubKey].epoch;
        if (queuedEpoch == epoch) revert QueuedMintNotStale(outPubKey);

        uint256 amount = queuedMints[outPubKey].amount;
        depositState[outPubKey] = DepositState.None;
        delete queuedMints[outPubKey];
        queuedTotal -= amount;
        emit QueuedMintDropped(outPubKey, amount, queuedEpoch);
    }

    /// @inheritdoc IXmrBridge
    function executeAdmin(uint256 id) external override {
        AdminAction storage action = _adminActions[id];
        AdminKind kind = action.kind;
        if (kind == AdminKind.None) revert AdminActionNotFound(id);
        if (action.epoch != epoch) revert AdminActionStale(id);
        if (block.timestamp < action.executableAt) revert AdminActionNotReady(id, action.executableAt);

        emit AdminExecuted(id, kind);
        if (kind == AdminKind.RotateSigners || kind == AdminKind.RecoveryRotation) {
            address[] memory newSigners = action.signers;
            uint8 newThreshold = action.threshold;
            delete _adminActions[id];
            _setSigners(newSigners, newThreshold);
        } else if (kind == AdminKind.SetVaultKeys) {
            (bytes32 spendPub, bytes32 viewPriv) = (action.spendPub, action.viewPriv);
            delete _adminActions[id];
            _setVaultKeys(spendPub, viewPriv);
        } else if (kind == AdminKind.SetLimits) {
            // Void if any other limit change was applied since the proposal: it was signed as a
            // change of limits that are no longer in force.
            if (_proposedAtLimitsVersion[id] != _limitsVersion) revert AdminActionStale(id);
            Limits memory newLimits = action.limits;
            delete _adminActions[id];
            _validateLimits(newLimits, committedSupply(), adminDelay);
            _setLimits(newLimits);
        } else {
            uint64 count = action.pauseCount;
            if (count != pauseCount) revert AdminActionStale(id);
            if (!paused) revert NotPaused();
            delete _adminActions[id];
            paused = false;
            lastUnpausedAt = SafeCast.toUint64(block.timestamp);
            emit Unpaused(count);
        }
    }

    // ------------------------------------------------------------------------------------------
    // Functions authorised by `threshold` signer signatures
    // ------------------------------------------------------------------------------------------

    /// @inheritdoc IXmrBridge
    function mint(bytes32 outPubKey, bytes32 txid, uint32 routeIndex, uint256 amount, bytes[] calldata sigs)
        external
        override
        nonReentrant
        whenNotPaused
    {
        if (amount == 0) revert ZeroAmount();
        address recipient = _checkMintable(outPubKey, routeIndex);
        _checkSignatures(_mintStructHash(outPubKey, txid, routeIndex, recipient, amount), sigs);

        // Hard cap, for instant and queued mints alike.
        uint256 supplyCap = limits.supplyCap;
        uint256 committed = committedSupply();
        if (amount > Math.saturatingSub(supplyCap, committed)) {
            revert SupplyCapExceeded(committed, amount, supplyCap);
        }

        if (amount <= limits.instantMintMax && _tryUseMintWindow(amount)) {
            depositState[outPubKey] = DepositState.Minted;
            _mintDeposit(outPubKey, txid, routeIndex, recipient, amount);
        } else {
            uint64 executableAt = SafeCast.toUint64(block.timestamp) + limits.largeMintDelay;
            depositState[outPubKey] = DepositState.Queued;
            queuedMints[outPubKey] = QueuedMint({
                routeIndex: routeIndex, amount: amount, txid: txid, executableAt: executableAt, epoch: epoch
            });
            queuedTotal += amount;
            emit MintQueued(outPubKey, routeIndex, amount, txid, executableAt);
        }
    }

    /// @inheritdoc IXmrBridge
    function markWithdrawalsPaid(uint256[] calldata ids, bytes32 xmrTxid, bytes[] calldata sigs) external override {
        uint256 count = ids.length;
        if (count == 0) revert EmptyBatch();
        // One Monero transaction is recorded once: all the withdrawals it paid go into one call.
        if (xmrTxidUsed[xmrTxid]) revert XmrTxidAlreadyUsed(xmrTxid);
        // Every id together with the stored hash of its request, in the order given.
        bytes32[] memory pairs = new bytes32[](2 * count);
        for (uint256 i = 0; i < count; ++i) {
            pairs[2 * i] = bytes32(ids[i]);
            pairs[2 * i + 1] = withdrawalRequestHash[ids[i]];
        }
        _checkSignatures(
            keccak256(abi.encode(WITHDRAWALS_PAID_TYPEHASH, keccak256(abi.encodePacked(pairs)), xmrTxid, epoch)), sigs
        );

        xmrTxidUsed[xmrTxid] = true;
        uint256 paidTotal = 0;
        for (uint256 i = 0; i < count; ++i) {
            uint256 id = ids[i];
            Withdrawal storage withdrawal = withdrawals[id];
            // An id listed twice is no longer Pending the second time.
            if (withdrawal.status != WithdrawalStatus.Pending) revert WithdrawalNotPending(id, withdrawal.status);
            withdrawal.status = WithdrawalStatus.Paid;
            withdrawal.xmrTxid = xmrTxid;
            paidTotal += withdrawal.amount;
            emit WithdrawalPaid(id, xmrTxid);
        }
        pendingWithdrawalTotal -= paidTotal;
    }

    /// @inheritdoc IXmrBridge
    function refundWithdrawal(uint256 id, bytes[] calldata sigs) external override nonReentrant {
        Withdrawal storage withdrawal = withdrawals[id];
        if (withdrawal.status != WithdrawalStatus.Pending) revert WithdrawalNotPending(id, withdrawal.status);
        _checkSignatures(keccak256(abi.encode(REFUND_TYPEHASH, id, withdrawalRequestHash[id], epoch)), sigs);

        address requester = withdrawal.requester;
        uint256 amount = withdrawal.amount;
        withdrawal.status = WithdrawalStatus.Refunded;
        // Moves the amount from "pending" back to "supply": the committed supply does not change, so
        // neither the supply cap nor the mint window can stop a refund.
        pendingWithdrawalTotal -= amount;
        emit WithdrawalRefunded(id, requester, amount);

        oxmr.mint(requester, amount);
    }

    /// @inheritdoc IXmrBridge
    function proposeRotateSigners(
        address[] calldata newSigners,
        uint8 newThreshold,
        uint64 deadline,
        bytes[] calldata sigs
    ) external override returns (uint256 id) {
        _validateSigners(newSigners, newThreshold);
        uint256 nonce = _useAdminNonce(deadline);
        _checkSignatures(
            keccak256(
                abi.encode(
                    ROTATE_SIGNERS_TYPEHASH,
                    keccak256(abi.encodePacked(newSigners)),
                    newThreshold,
                    nonce,
                    deadline,
                    epoch
                )
            ),
            sigs
        );

        uint64 executableAt;
        (id, executableAt) = _newAdminAction(AdminKind.RotateSigners, adminDelay);
        _adminActions[id].signers = newSigners;
        _adminActions[id].threshold = newThreshold;
        emit RotateSignersProposed(id, newSigners, newThreshold, executableAt);
    }

    /// @inheritdoc IXmrBridge
    function proposeSetVaultKeys(bytes32 spendPub, bytes32 viewPriv, uint64 deadline, bytes[] calldata sigs)
        external
        override
        returns (uint256 id)
    {
        _validateVaultKeys(spendPub, viewPriv);
        uint256 nonce = _useAdminNonce(deadline);
        _checkSignatures(
            keccak256(abi.encode(SET_VAULT_KEYS_TYPEHASH, spendPub, viewPriv, nonce, deadline, epoch)), sigs
        );

        uint64 executableAt;
        (id, executableAt) = _newAdminAction(AdminKind.SetVaultKeys, adminDelay);
        _adminActions[id].spendPub = spendPub;
        _adminActions[id].viewPriv = viewPriv;
        emit SetVaultKeysProposed(id, spendPub, viewPriv, executableAt);
    }

    /// @inheritdoc IXmrBridge
    function setLimits(Limits calldata newLimits, uint64 deadline, bytes[] calldata sigs)
        external
        override
        returns (uint256 id)
    {
        _validateLimits(newLimits, committedSupply(), adminDelay);
        uint256 nonce = _useAdminNonce(deadline);
        _checkSignatures(
            keccak256(abi.encode(SET_LIMITS_TYPEHASH, keccak256(abi.encode(newLimits)), nonce, deadline, epoch)), sigs
        );

        if (_isTightening(newLimits)) {
            _setLimits(newLimits);
            return 0;
        }
        uint64 executableAt;
        (id, executableAt) = _newAdminAction(AdminKind.SetLimits, adminDelay);
        _adminActions[id].limits = newLimits;
        _proposedAtLimitsVersion[id] = _limitsVersion;
        emit SetLimitsProposed(id, newLimits, executableAt);
    }

    /// @inheritdoc IXmrBridge
    function proposeRecoveryRotation(
        address[] calldata newSigners,
        uint8 newThreshold,
        uint64 deadline,
        bytes[] calldata sigs
    ) external override returns (uint256 id) {
        if (pendingRecoveryId != 0) revert RecoveryAlreadyPending(pendingRecoveryId);
        _validateSigners(newSigners, newThreshold);
        uint256 nonce = _useAdminNonce(deadline);
        _checkSignatures(
            keccak256(
                abi.encode(
                    RECOVERY_ROTATION_TYPEHASH,
                    keccak256(abi.encodePacked(newSigners)),
                    newThreshold,
                    nonce,
                    deadline,
                    epoch
                )
            ),
            sigs
        );

        uint64 executableAt;
        (id, executableAt) = _newAdminAction(AdminKind.RecoveryRotation, recoveryDelay);
        _adminActions[id].signers = newSigners;
        _adminActions[id].threshold = newThreshold;
        pendingRecoveryId = id;
        emit RecoveryRotationProposed(id, newSigners, newThreshold, executableAt);
    }

    /// @inheritdoc IXmrBridge
    function cancelRecovery(uint256 id, uint64 deadline, bytes[] calldata sigs) external override {
        if (id == 0 || id != pendingRecoveryId) revert AdminActionNotFound(id);
        uint256 nonce = _useAdminNonce(deadline);
        _checkSignatures(keccak256(abi.encode(CANCEL_RECOVERY_TYPEHASH, id, nonce, deadline, epoch)), sigs);

        delete _adminActions[id];
        pendingRecoveryId = 0;
        emit RecoveryCancelled(id);
    }

    /// @inheritdoc IXmrBridge
    function proposeUnpause(uint64 deadline, bytes[] calldata sigs) external override returns (uint256 id) {
        if (!paused) revert NotPaused();
        uint256 nonce = _useAdminNonce(deadline);
        uint64 count = pauseCount;
        _checkSignatures(keccak256(abi.encode(UNPAUSE_TYPEHASH, count, nonce, deadline, epoch)), sigs);

        uint64 executableAt;
        (id, executableAt) = _newAdminAction(AdminKind.Unpause, adminDelay);
        _adminActions[id].pauseCount = count;
        emit UnpauseProposed(id, count, executableAt);
    }

    // ------------------------------------------------------------------------------------------
    // Functions for one signer acting alone
    // ------------------------------------------------------------------------------------------

    /// @inheritdoc IXmrBridge
    function pause() external override onlySigner {
        if (paused) revert AlreadyPaused();
        uint64 count = pauseCount + 1;
        pauseCount = count;
        paused = true;
        emit Paused(msg.sender, count);
    }

    /// @inheritdoc IXmrBridge
    function cancelQueuedMint(bytes32 outPubKey) external override onlySigner {
        DepositState state = depositState[outPubKey];
        if (state != DepositState.Queued) revert DepositNotQueued(outPubKey, state);

        uint256 amount = queuedMints[outPubKey].amount;
        // The signatures that queued this mint name the current attempt. Raising it voids them, and
        // the deposit can only come back with fresh signatures over the new number.
        uint32 nextAttempt = mintAttempt[outPubKey] + 1;
        mintAttempt[outPubKey] = nextAttempt;
        depositState[outPubKey] = DepositState.None;
        delete queuedMints[outPubKey];
        queuedTotal -= amount;
        emit QueuedMintCancelled(outPubKey, msg.sender, amount, nextAttempt);
    }

    /// @inheritdoc IXmrBridge
    function cancelAdmin(uint256 id) external override onlySigner {
        AdminKind kind = _adminActions[id].kind;
        if (kind == AdminKind.None) revert AdminActionNotFound(id);
        // One signer must not be able to block its own removal for ever: the slow rotation can only
        // be stopped by the signer set as a whole.
        if (kind == AdminKind.RecoveryRotation) revert RecoveryNeedsThreshold(id);
        delete _adminActions[id];
        emit AdminCancelled(id, kind, msg.sender);
    }

    // ------------------------------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------------------------------

    /// @inheritdoc IXmrBridge
    function signers(uint256 index) external view override returns (address) {
        return _signers[index];
    }

    /// @inheritdoc IXmrBridge
    function getSigners() external view override returns (address[] memory) {
        return _signers;
    }

    /// @inheritdoc IXmrBridge
    function adminAction(uint256 id) external view override returns (AdminAction memory) {
        return _adminActions[id];
    }

    /// @inheritdoc IXmrBridge
    function instantMintAvailable() external view override returns (uint256) {
        (, uint256 used) = _mintWindowUsage();
        return Math.saturatingSub(limits.mintWindowCap, used);
    }

    /// @inheritdoc IXmrBridge
    function committedSupply() public view override returns (uint256) {
        return oxmr.totalSupply() + queuedTotal + pendingWithdrawalTotal;
    }

    // ------------------------------------------------------------------------------------------
    // Internal: signatures and admin actions
    // ------------------------------------------------------------------------------------------

    /// @dev The one place where signer signatures are checked. Reverts unless `sigs` holds at least
    ///      `threshold` valid signatures over the EIP-712 digest of `structHash`, every one of them by
    ///      a current signer, with strictly ascending signer addresses (which rules out duplicates).
    ///      `ECDSA.tryRecover` rejects any length but 65 bytes, high `s` values and `v` other than
    ///      27/28, so a signature cannot be re-encoded into a second valid form.
    function _checkSignatures(bytes32 structHash, bytes[] calldata sigs) private view {
        uint256 count = sigs.length;
        uint256 required = threshold;
        if (count < required) revert NotEnoughSignatures(count, required);

        bytes32 digest = _hashTypedDataV4(structHash);
        address previous = address(0);
        for (uint256 i = 0; i < count; ++i) {
            (address recovered, ECDSA.RecoverError recoverError,) = ECDSA.tryRecoverCalldata(digest, sigs[i]);
            if (recoverError != ECDSA.RecoverError.NoError) revert InvalidSignature(i);
            if (!isSigner[recovered]) revert SignatureNotFromSigner(i, recovered);
            if (recovered <= previous) revert SignaturesNotAscending(i);
            previous = recovered;
        }
    }

    /// @dev Rejects an expired admin message, then returns the current admin nonce and moves it on.
    ///      A failed signature check reverts the whole call, so the nonce is only consumed by a
    ///      message that was accepted.
    function _useAdminNonce(uint64 deadline) private returns (uint256 nonce) {
        if (block.timestamp > deadline) revert SignatureExpired(deadline);
        nonce = adminNonce;
        adminNonce = nonce + 1;
    }

    /// @dev Opens a new admin action of the current epoch that becomes executable after `delay`.
    function _newAdminAction(AdminKind kind, uint64 delay) private returns (uint256 id, uint64 executableAt) {
        id = nextAdminActionId;
        nextAdminActionId = id + 1;
        executableAt = SafeCast.toUint64(block.timestamp) + delay;
        AdminAction storage action = _adminActions[id];
        action.kind = kind;
        action.executableAt = executableAt;
        action.epoch = epoch;
    }

    function _checkNotPaused() private view {
        if (paused) revert BridgePaused();
    }

    function _checkCallerIsSigner() private view {
        if (!isSigner[msg.sender]) revert CallerNotSigner(msg.sender);
    }

    // ------------------------------------------------------------------------------------------
    // Internal: minting
    // ------------------------------------------------------------------------------------------

    /// @dev Reverts unless `outPubKey` may be credited now; returns the route recipient.
    function _checkMintable(bytes32 outPubKey, uint32 routeIndex) private view returns (address recipient) {
        DepositState state = depositState[outPubKey];
        if (state != DepositState.None) revert DepositAlreadyProcessed(outPubKey, state);
        recipient = routes[routeIndex];
        if (recipient == address(0)) revert RouteNotFound(routeIndex);
    }

    /// @dev The recipient is the one the route has now and the attempt is the deposit's current one:
    ///      signatures made for another recipient (the index meant someone else when they were made)
    ///      or for an attempt that was vetoed do not match this hash.
    function _mintStructHash(bytes32 outPubKey, bytes32 txid, uint32 routeIndex, address recipient, uint256 amount)
        private
        view
        returns (bytes32)
    {
        return
            _hash(
                abi.encode(MINT_TYPEHASH, outPubKey, txid, routeIndex, recipient, amount, mintAttempt[outPubKey], epoch)
            );
    }

    /// @dev Plain Solidity hashing on purpose: this is what a signature authorises.
    function _hash(bytes memory encoded) private pure returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(encoded);
    }

    /// @dev Mints `amount` for a deposit whose state was already set to `Minted`. The only external
    ///      call is to the OXMR token, which has no hooks: the recipient is never called.
    function _mintDeposit(bytes32 outPubKey, bytes32 txid, uint32 routeIndex, address recipient, uint256 amount)
        private
    {
        mintedByRoute[routeIndex] += amount;
        emit Minted(outPubKey, routeIndex, recipient, amount, txid);
        oxmr.mint(recipient, amount);
    }

    /// @dev Fixed-window limiter for instant mints. A window is `[mintWindowStart, mintWindowEnd)`; its
    ///      end is fixed when it opens. The first instant mint at or after the end opens a new window
    ///      that starts at its own timestamp with an empty budget.
    /// @return ended Whether the latest window is over at the current timestamp.
    /// @return used OXMR minted instantly in the window that contains the current timestamp.
    function _mintWindowUsage() private view returns (bool ended, uint256 used) {
        ended = block.timestamp >= mintWindowEnd;
        used = ended ? 0 : mintedInWindow;
    }

    /// @dev Takes `amount` out of the window budget if it fits. Returns false and changes nothing if
    ///      it does not (also when the cap was lowered below what the window already used).
    function _tryUseMintWindow(uint256 amount) private returns (bool) {
        (bool ended, uint256 used) = _mintWindowUsage();
        if (amount > Math.saturatingSub(limits.mintWindowCap, used)) return false;
        if (ended) {
            uint64 start = SafeCast.toUint64(block.timestamp);
            mintWindowStart = start;
            mintWindowEnd = start + limits.mintWindow;
        }
        mintedInWindow = used + amount;
        return true;
    }

    // ------------------------------------------------------------------------------------------
    // Internal: withdrawals
    // ------------------------------------------------------------------------------------------

    /// @dev Shape check only: 95 (standard address or subaddress) or 106 (integrated address)
    ///      characters, all from the Monero base58 alphabet. Network, checksum and key validity are
    ///      checked off-chain by the app and by every signer.
    function _checkXmrAddressFormat(string calldata xmrAddress) private pure {
        bytes calldata chars = bytes(xmrAddress);
        uint256 length = chars.length;
        if (length != XMR_ADDRESS_LENGTH && length != XMR_INTEGRATED_ADDRESS_LENGTH) revert InvalidXmrAddress();
        for (uint256 i = 0; i < length; ++i) {
            if ((XMR_BASE58_CHARS >> uint8(chars[i])) & 1 == 0) revert InvalidXmrAddress();
        }
    }

    // ------------------------------------------------------------------------------------------
    // Internal: configuration
    // ------------------------------------------------------------------------------------------

    function _validateSigners(address[] memory newSigners, uint8 newThreshold) private pure {
        uint256 count = newSigners.length;
        if (count == 0 || count > MAX_SIGNERS) revert InvalidSignerCount(count);
        if (newThreshold == 0 || newThreshold > count) revert InvalidThreshold(newThreshold, count);
        for (uint256 i = 0; i < count; ++i) {
            address signer = newSigners[i];
            if (signer == address(0)) revert ZeroAddress();
            for (uint256 j = 0; j < i; ++j) {
                if (newSigners[j] == signer) revert DuplicateSigner(signer);
            }
        }
    }

    /// @dev Replaces the signer set and starts the next epoch. Signatures, queued mints and admin
    ///      actions of earlier epochs are void from here on, because each of them carries its epoch.
    function _setSigners(address[] memory newSigners, uint8 newThreshold) private {
        _validateSigners(newSigners, newThreshold);
        for (uint256 i = _signers.length; i > 0; --i) {
            isSigner[_signers[i - 1]] = false;
            _signers.pop();
        }
        for (uint256 i = 0; i < newSigners.length; ++i) {
            isSigner[newSigners[i]] = true;
            _signers.push(newSigners[i]);
        }
        threshold = newThreshold;
        // Any executed rotation ends the recovery rotation of the old epoch, like every other
        // pending action.
        pendingRecoveryId = 0;
        uint64 newEpoch = epoch + 1;
        epoch = newEpoch;
        emit SignersRotated(newEpoch, newSigners, newThreshold);
    }

    function _validateVaultKeys(bytes32 spendPub, bytes32 viewPriv) private pure {
        if (spendPub == bytes32(0) || viewPriv == bytes32(0)) revert InvalidVaultKeys();
    }

    function _setVaultKeys(bytes32 spendPub, bytes32 viewPriv) private {
        _validateVaultKeys(spendPub, viewPriv);
        vaultSpendPub = spendPub;
        vaultViewPriv = viewPriv;
        emit VaultKeysSet(spendPub, viewPriv);
    }

    /// @dev `committed` and `maxLargeMintDelay` are passed in because the constructor cannot read the
    ///      token and its own immutables yet.
    function _validateLimits(Limits memory newLimits, uint256 committed, uint64 maxLargeMintDelay) private pure {
        if (newLimits.mintWindow == 0 || newLimits.mintWindow > MAX_MINT_WINDOW) {
            revert MintWindowOutOfRange(newLimits.mintWindow);
        }
        if (newLimits.instantMintMax > newLimits.mintWindowCap) {
            revert InstantMintMaxAboveWindowCap(newLimits.instantMintMax, newLimits.mintWindowCap);
        }
        if (newLimits.mintWindowCap > newLimits.supplyCap) {
            revert MintWindowCapAboveSupplyCap(newLimits.mintWindowCap, newLimits.supplyCap);
        }
        if (newLimits.supplyCap > MAX_SUPPLY_CAP) revert SupplyCapTooHigh(newLimits.supplyCap);
        if (newLimits.largeMintDelay == 0 || newLimits.largeMintDelay > maxLargeMintDelay) {
            revert LargeMintDelayOutOfRange(newLimits.largeMintDelay);
        }
        if (newLimits.minWithdrawal == 0 || newLimits.minWithdrawal > MAX_MIN_WITHDRAWAL) {
            revert MinWithdrawalOutOfRange(newLimits.minWithdrawal);
        }
        if (newLimits.supplyCap < committed) revert SupplyCapBelowCommitted(newLimits.supplyCap, committed);
    }

    /// @dev A pure tightening: no cap higher, no window or delay shorter, minimums untouched. Only
    ///      such a change may skip the admin delay.
    function _isTightening(Limits calldata newLimits) private view returns (bool) {
        Limits storage current = limits;
        return newLimits.supplyCap <= current.supplyCap && newLimits.mintWindowCap <= current.mintWindowCap
            && newLimits.instantMintMax <= current.instantMintMax && newLimits.mintWindow >= current.mintWindow
            && newLimits.largeMintDelay >= current.largeMintDelay && newLimits.minDeposit == current.minDeposit
            && newLimits.minWithdrawal == current.minWithdrawal;
    }

    function _setLimits(Limits memory newLimits) private {
        limits = newLimits;
        ++_limitsVersion;
        emit LimitsSet(newLimits);
    }
}
