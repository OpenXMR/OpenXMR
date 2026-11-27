// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC5267} from "@openzeppelin/contracts/interfaces/IERC5267.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";

import {IOXMR} from "./IOXMR.sol";

/// @title IXmrBridge (v2)
/// @notice Complete external interface of the bridge between the Monero vault and OXMR.
/// @dev There is no owner and no admin key. Three kinds of callers exist:
///      - anyone (routes, withdrawal requests, executing a matured queued mint or admin action,
///        dropping a stale queued mint, and submitting a message that carries enough signatures);
///      - the signer set as a whole: `threshold` of the current signers sign an EIP-712 message and
///        anyone submits it;
///      - one current signer acting alone as `msg.sender`: `pause`, `cancelQueuedMint`, `cancelAdmin`.
///
///      Signatures (`bytes[] sigs`): each entry is a 65-byte `r || s || v` ECDSA signature (v 27 or 28,
///      low `s`) over the EIP-712 digest of the message. Every entry must recover to a current signer,
///      the recovered addresses must be strictly ascending (so no signer counts twice), and there must
///      be at least `threshold` entries. One bad entry rejects the whole call.
///
///      EIP-712 domain: name `XmrBridge`, version `1`, the chain id, this contract. Message types:
///      - `Mint(bytes32 outPubKey,bytes32 txid,uint32 routeIndex,address recipient,uint256 amount,uint32 attempt,uint64 epoch)`
///      - `WithdrawalsPaid(bytes32 requestsHash,bytes32 xmrTxid,uint64 epoch)`
///      - `Refund(uint256 id,bytes32 requestHash,uint64 epoch)`
///      - `RotateSigners(bytes32 signersHash,uint8 threshold,uint256 nonce,uint64 deadline,uint64 epoch)`
///      - `SetVaultKeys(bytes32 spendPub,bytes32 viewPriv,uint256 nonce,uint64 deadline,uint64 epoch)`
///      - `SetLimits(bytes32 limitsHash,uint256 nonce,uint64 deadline,uint64 epoch)`
///      - `Unpause(uint64 pauseCount,uint256 nonce,uint64 deadline,uint64 epoch)`
///      - `RecoveryRotation(bytes32 signersHash,uint8 threshold,uint256 nonce,uint64 deadline,uint64 epoch)`
///      - `CancelRecovery(uint256 id,uint256 nonce,uint64 deadline,uint64 epoch)`
///
///      Values the bridge already knows are never passed in: it puts its own into the digest, and a
///      signature made over any other value does not verify. These are `epoch = epoch()`,
///      `nonce = adminNonce()`, `pauseCount = pauseCount()`, `recipient = routes(routeIndex)`,
///      `attempt = mintAttempt(outPubKey)`, `requestHash = withdrawalRequestHash(id)`, and
///      - `requestsHash = keccak256(abi.encodePacked(id_1, requestHash_1, ..., id_n, requestHash_n))`
///        (64 bytes per withdrawal, in the order of `ids`);
///      - `signersHash = keccak256(abi.encodePacked(newSigners))` (32 bytes per address);
///      - `limitsHash = keccak256(abi.encode(limits))` (the seven fields, 32 bytes each).
///
///      While paused, `mint`, `executeQueuedMint` and `requestWithdrawal` revert; everything else works.
///
///      Errors: besides the errors declared here (and the ERC-20 errors of `IERC20Errors`, of which
///      `ERC20InsufficientBalance` reaches the caller of `requestWithdrawal`), the compiled contract
///      lists `ReentrancyGuardReentrantCall` from OpenZeppelin `ReentrancyGuard`. Solidity does not allow
///      declaring it a second time here, and no caller can receive it: the token has no callbacks.
interface IXmrBridge is IERC5267, IERC20Errors {
    // ------------------------------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------------------------------

    /// @notice Risk limits of the bridge. All amounts are in piconero (OXMR units).
    /// @param supplyCap Upper bound for `committedSupply()`: OXMR supply plus queued mints plus pending
    ///        withdrawals. At most 2^64 - 1 (Monero amounts are 64-bit).
    /// @param mintWindowCap Most OXMR that can be minted instantly inside one mint window.
    /// @param mintWindow Length of a mint window in seconds: 1 second to 30 days.
    /// @param instantMintMax Largest single mint (one Monero output) that can be instant.
    /// @param largeMintDelay Seconds a queued mint waits before anyone can execute it: 1 second to
    ///        `adminDelay()`.
    /// @param minDeposit Smallest deposit the signers credit. Informational: not enforced on-chain.
    /// @param minWithdrawal Smallest withdrawal request, enforced on-chain: 1 piconero to 10 XMR.
    struct Limits {
        uint256 supplyCap;
        uint256 mintWindowCap;
        uint64 mintWindow;
        uint256 instantMintMax;
        uint64 largeMintDelay;
        uint256 minDeposit;
        uint256 minWithdrawal;
    }

    /// @notice State of a deposit id (the Monero one-time output public key).
    /// @dev `None`: never credited, or queued and then vetoed or dropped. `Queued`: waiting in the delay
    ///      queue. `Minted`: OXMR was minted for it; final.
    enum DepositState {
        None,
        Queued,
        Minted
    }

    /// @notice State of a withdrawal request.
    /// @dev `None`: the id does not exist. `Pending`: OXMR burned, waiting for the signers.
    ///      `Paid`: the signers recorded the Monero transaction; final. `Refunded`: the OXMR was minted
    ///      back to the requester; final.
    enum WithdrawalStatus {
        None,
        Pending,
        Paid,
        Refunded
    }

    /// @notice Kind of a delayed admin action. `None`: the id is free, executed or cancelled.
    /// @dev `RecoveryRotation` is a rotation on the slow path: it waits `recoveryDelay()` instead of
    ///      `adminDelay()` and cannot be cancelled by a single signer.
    enum AdminKind {
        None,
        RotateSigners,
        SetVaultKeys,
        SetLimits,
        Unpause,
        RecoveryRotation
    }

    /// @notice A proposed admin action waiting for its delay. Only the fields of its kind are set.
    /// @param kind What will be done.
    /// @param executableAt First timestamp at which `executeAdmin` can run it: proposal time plus
    ///        `adminDelay()`, or plus `recoveryDelay()` for a recovery rotation.
    /// @param epoch Epoch that proposed it. It can only be executed while this is the current epoch.
    /// @param pauseCount `Unpause`: the pause it ends.
    /// @param threshold `RotateSigners` and `RecoveryRotation`: the new threshold.
    /// @param signers `RotateSigners` and `RecoveryRotation`: the new signer list.
    /// @param spendPub `SetVaultKeys`: the new public spend key.
    /// @param viewPriv `SetVaultKeys`: the new private view key.
    /// @param limits `SetLimits`: the new limits.
    struct AdminAction {
        AdminKind kind;
        uint64 executableAt;
        uint64 epoch;
        uint64 pauseCount;
        uint8 threshold;
        address[] signers;
        bytes32 spendPub;
        bytes32 viewPriv;
        Limits limits;
    }

    // ------------------------------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------------------------------

    /// @notice A deposit route was registered.
    /// @param index The new route index (Monero subaddress index of account 0).
    /// @param recipient The address that receives every mint of this route.
    /// @param registrant The caller of `registerRoute`.
    event RouteRegistered(uint32 indexed index, address indexed recipient, address indexed registrant);

    /// @notice OXMR was minted for a deposit, either instantly or by executing a queued mint.
    /// @param outPubKey The deposit id.
    /// @param routeIndex The route the deposit was sent to.
    /// @param recipient The route recipient that received the OXMR.
    /// @param amount Amount minted, in piconero.
    /// @param txid The Monero transaction that contains the output.
    event Minted(
        bytes32 indexed outPubKey, uint32 indexed routeIndex, address indexed recipient, uint256 amount, bytes32 txid
    );

    /// @notice A mint was accepted but put into the delay queue. It belongs to the current epoch.
    /// @param outPubKey The deposit id.
    /// @param routeIndex The route the deposit was sent to.
    /// @param amount Amount that will be minted, in piconero.
    /// @param txid The Monero transaction that contains the output.
    /// @param executableAt Earliest timestamp for `executeQueuedMint` (later after an unpause).
    event MintQueued(
        bytes32 indexed outPubKey, uint32 indexed routeIndex, uint256 amount, bytes32 txid, uint64 executableAt
    );

    /// @notice A signer vetoed a queued mint. Signatures for the deposit must now use `nextAttempt`.
    /// @param outPubKey The deposit id.
    /// @param signer The signer that cancelled.
    /// @param amount The queued amount that was released, in piconero.
    /// @param nextAttempt The new value of `mintAttempt(outPubKey)`.
    event QueuedMintCancelled(bytes32 indexed outPubKey, address indexed signer, uint256 amount, uint32 nextAttempt);

    /// @notice A queued mint of an earlier epoch was removed; the deposit can be attested again.
    /// @param outPubKey The deposit id.
    /// @param amount The queued amount that was released, in piconero.
    /// @param queuedEpoch The epoch that had queued it.
    event QueuedMintDropped(bytes32 indexed outPubKey, uint256 amount, uint64 queuedEpoch);

    /// @notice OXMR was burned and a payout to a Monero address was requested.
    /// @dev `withdrawalRequestHash(id)` is `keccak256(abi.encode(requester, amount,
    ///      keccak256(bytes(xmrAddress)), requestedAt))` with `requestedAt` the block timestamp.
    /// @param id The withdrawal id.
    /// @param requester The account whose OXMR was burned.
    /// @param amount Amount burned, in piconero.
    /// @param xmrAddress The Monero address to pay (only its length and alphabet were checked).
    event WithdrawalRequested(uint256 indexed id, address indexed requester, uint256 amount, string xmrAddress);

    /// @notice The signers recorded the Monero transaction that paid a withdrawal.
    /// @param id The withdrawal id.
    /// @param xmrTxid The Monero transaction id.
    event WithdrawalPaid(uint256 indexed id, bytes32 indexed xmrTxid);

    /// @notice A withdrawal that could not be paid was refunded in OXMR.
    /// @param id The withdrawal id.
    /// @param requester The account that received the OXMR back.
    /// @param amount Amount minted back, in piconero.
    event WithdrawalRefunded(uint256 indexed id, address indexed requester, uint256 amount);

    /// @notice The signer set was installed (at deployment) or replaced. Everything signed or queued
    ///         for an earlier epoch is void from now on: signatures, queued mints, admin actions.
    /// @param epoch The new epoch.
    /// @param signers The new signer list.
    /// @param threshold The new number of signatures required.
    event SignersRotated(uint64 indexed epoch, address[] signers, uint8 threshold);

    /// @notice The published vault keys were set (at deployment) or replaced.
    /// @param spendPub The vault's public spend key.
    /// @param viewPriv The vault's private view key (public by design).
    event VaultKeysSet(bytes32 spendPub, bytes32 viewPriv);

    /// @notice The limits were set (at deployment) or replaced.
    /// @param limits The new limits.
    event LimitsSet(Limits limits);

    /// @notice A signer paused the bridge.
    /// @param signer The signer that paused.
    /// @param pauseCount Number of this pause; an `Unpause` message must name it.
    event Paused(address indexed signer, uint64 pauseCount);

    /// @notice A delayed unpause was executed.
    /// @param pauseCount Number of the pause that ended.
    event Unpaused(uint64 pauseCount);

    /// @notice A signer rotation was proposed.
    event RotateSignersProposed(uint256 indexed id, address[] newSigners, uint8 newThreshold, uint64 executableAt);
    /// @notice New vault keys were proposed.
    event SetVaultKeysProposed(uint256 indexed id, bytes32 spendPub, bytes32 viewPriv, uint64 executableAt);
    /// @notice Limits that loosen at least one rule were proposed.
    event SetLimitsProposed(uint256 indexed id, Limits limits, uint64 executableAt);
    /// @notice The end of pause number `pauseCount` was proposed.
    event UnpauseProposed(uint256 indexed id, uint64 pauseCount, uint64 executableAt);
    /// @notice A proposed admin action was executed.
    event AdminExecuted(uint256 indexed id, AdminKind kind);
    /// @notice A recovery rotation was proposed. No single signer can cancel it.
    event RecoveryRotationProposed(uint256 indexed id, address[] newSigners, uint8 newThreshold, uint64 executableAt);
    /// @notice The signer set as a whole cancelled the pending recovery rotation.
    event RecoveryCancelled(uint256 indexed id);
    /// @notice A signer cancelled a proposed admin action.
    event AdminCancelled(uint256 indexed id, AdminKind kind, address indexed signer);

    // ------------------------------------------------------------------------------------------
    // Errors
    // ------------------------------------------------------------------------------------------

    /// @notice Fewer signatures than the threshold were supplied.
    error NotEnoughSignatures(uint256 supplied, uint256 required);
    /// @notice Signature `index` is not a valid 65-byte, low-`s`, v 27/28 ECDSA signature.
    error InvalidSignature(uint256 index);
    /// @notice Signature `index` recovers to `recovered`, which is not a current signer. This is also
    ///         what a signature over any other value looks like: another epoch, nonce, deadline, pause,
    ///         attempt, recipient, request, chain, contract or argument.
    error SignatureNotFromSigner(uint256 index, address recovered);
    /// @notice Signature `index` is from a signer that is not above the previous one (wrong order or a
    ///         signer used twice).
    error SignaturesNotAscending(uint256 index);
    /// @notice `msg.sender` is not a current signer.
    error CallerNotSigner(address caller);
    /// @notice The admin message was submitted after its `deadline`.
    error SignatureExpired(uint64 deadline);

    /// @notice The function is not available while the bridge is paused.
    error BridgePaused();
    /// @notice `pause` was called while already paused.
    error AlreadyPaused();
    /// @notice An unpause was proposed or executed while not paused.
    error NotPaused();

    /// @notice A zero address was given where a real address is required.
    error ZeroAddress();
    /// @notice A mint of zero OXMR was requested.
    error ZeroAmount();
    /// @notice No route with this index was registered.
    error RouteNotFound(uint32 routeIndex);
    /// @notice The deposit id is already queued or minted.
    error DepositAlreadyProcessed(bytes32 outPubKey, DepositState state);
    /// @notice The deposit id is not in the delay queue.
    error DepositNotQueued(bytes32 outPubKey, DepositState state);
    /// @notice Minting `amount` would push `committedSupply()` above `supplyCap`.
    error SupplyCapExceeded(uint256 committed, uint256 amount, uint256 supplyCap);
    /// @notice The queued mint cannot be executed before `readyAt`.
    error QueuedMintNotReady(bytes32 outPubKey, uint64 readyAt);
    /// @notice The queued mint belongs to an earlier epoch and can only be dropped.
    error QueuedMintStale(bytes32 outPubKey, uint64 queuedEpoch);
    /// @notice The queued mint belongs to the current epoch and cannot be dropped.
    error QueuedMintNotStale(bytes32 outPubKey);

    /// @notice The withdrawal amount is below `limits.minWithdrawal`.
    error WithdrawalTooSmall(uint256 amount, uint256 minWithdrawal);
    /// @notice The Monero address is not 95 or 106 characters of the Monero base58 alphabet.
    error InvalidXmrAddress();
    /// @notice The withdrawal is not `Pending` (unknown id, already paid or already refunded).
    error WithdrawalNotPending(uint256 id, WithdrawalStatus status);
    /// @notice `markWithdrawalsPaid` was called with an empty id list.
    error EmptyBatch();
    /// @notice An earlier `markWithdrawalsPaid` call already recorded this Monero transaction id.
    error XmrTxidAlreadyUsed(bytes32 xmrTxid);

    /// @notice No admin action is pending under this id.
    error AdminActionNotFound(uint256 id);
    /// @notice The admin action cannot be executed before `executableAt`.
    error AdminActionNotReady(uint256 id, uint64 executableAt);
    /// @notice The admin action was proposed in an earlier epoch, or it would end an earlier pause.
    error AdminActionStale(uint256 id);

    /// @notice The signer list is empty or longer than 32.
    error InvalidSignerCount(uint256 count);
    /// @notice The threshold is zero or larger than the number of signers.
    error InvalidThreshold(uint256 threshold, uint256 signerCount);
    /// @notice The same address appears twice in the signer list.
    error DuplicateSigner(address signer);
    /// @notice `moneroNetwork` is not 0 (mainnet), 1 (testnet) or 2 (stagenet).
    error InvalidMoneroNetwork(uint8 moneroNetwork);
    /// @notice A recovery rotation is already pending; cancel it with `cancelRecovery` first.
    error RecoveryAlreadyPending(uint256 id);
    /// @notice A recovery rotation cannot be cancelled by one signer; use `cancelRecovery`.
    error RecoveryNeedsThreshold(uint256 id);
    /// @notice `recoveryDelay` is shorter than `adminDelay` or longer than 90 days.
    error RecoveryDelayOutOfRange(uint64 recoveryDelay);
    /// @notice `adminDelay` is zero or longer than 30 days.
    error AdminDelayOutOfRange(uint64 adminDelay);
    /// @notice A vault key is zero.
    error InvalidVaultKeys();

    /// @notice `limits.mintWindow` is zero or longer than 30 days.
    error MintWindowOutOfRange(uint64 mintWindow);
    /// @notice `limits.instantMintMax` is larger than `limits.mintWindowCap`.
    error InstantMintMaxAboveWindowCap(uint256 instantMintMax, uint256 mintWindowCap);
    /// @notice `limits.mintWindowCap` is larger than `limits.supplyCap`.
    error MintWindowCapAboveSupplyCap(uint256 mintWindowCap, uint256 supplyCap);
    /// @notice `limits.supplyCap` is above 2^64 - 1 piconero.
    error SupplyCapTooHigh(uint256 supplyCap);
    /// @notice `limits.largeMintDelay` is zero or longer than `adminDelay()`.
    error LargeMintDelayOutOfRange(uint64 largeMintDelay);
    /// @notice `limits.minWithdrawal` is zero or above 10 XMR.
    error MinWithdrawalOutOfRange(uint256 minWithdrawal);
    /// @notice The new `supplyCap` is below what is already committed.
    error SupplyCapBelowCommitted(uint256 supplyCap, uint256 committed);

    /// @notice Never raised in practice (timestamps fit 64 bits); listed because the compiled contract
    ///         contains OpenZeppelin `SafeCast`.
    error SafeCastOverflowedUintDowncast(uint8 bits, uint256 value);
    /// @notice Never raised in practice; listed because the compiled contract contains OpenZeppelin
    ///         `ShortStrings` (EIP-712 domain name and version).
    error InvalidShortString();
    /// @notice Never raised in practice; see `InvalidShortString`.
    error StringTooLong(string str);

    // ------------------------------------------------------------------------------------------
    // Views (callable by anyone)
    // ------------------------------------------------------------------------------------------

    /// @notice The OXMR token deployed by this bridge. Callable by anyone.
    function oxmr() external view returns (IOXMR);

    /// @notice Signer at position `index` of the current signer list. Callable by anyone.
    /// @dev Reverts when `index` is out of range; use `getSigners` for the whole list.
    function signers(uint256 index) external view returns (address);

    /// @notice The current signer list, in the order it was installed. Callable by anyone.
    function getSigners() external view returns (address[] memory);

    /// @notice Whether `account` is a current signer. Callable by anyone.
    function isSigner(address account) external view returns (bool);

    /// @notice Number of signer signatures a signer-authorised call needs. Callable by anyone.
    function threshold() external view returns (uint8);

    /// @notice Number of the current signer set: 1 after deployment, plus one per executed rotation.
    ///         Part of every signed message. Callable by anyone.
    function epoch() external view returns (uint64);

    /// @notice Monero network of the vault: 0 mainnet (also regtest), 1 testnet, 2 stagenet. Callable
    ///         by anyone.
    function moneroNetwork() external view returns (uint8);

    /// @notice Seconds a proposed admin action waits before it can be executed. Fixed at deployment.
    ///         Callable by anyone.
    function adminDelay() external view returns (uint64);

    /// @notice Seconds a recovery rotation waits before it can be executed: at least `adminDelay()`.
    ///         Fixed at deployment. Callable by anyone.
    function recoveryDelay() external view returns (uint64);

    /// @notice Id of the recovery rotation pending in the current epoch, or 0. Callable by anyone.
    function pendingRecoveryId() external view returns (uint256);

    /// @notice Public spend key of the vault. Callable by anyone.
    function vaultSpendPub() external view returns (bytes32);

    /// @notice Private view key of the vault, public by design so that anyone can check deposits and
    ///         derive deposit addresses. Callable by anyone.
    function vaultViewPriv() external view returns (bytes32);

    /// @notice The current limits. Callable by anyone.
    function limits()
        external
        view
        returns (
            uint256 supplyCap,
            uint256 mintWindowCap,
            uint64 mintWindow,
            uint256 instantMintMax,
            uint64 largeMintDelay,
            uint256 minDeposit,
            uint256 minWithdrawal
        );

    /// @notice Recipient of route `index`, or the zero address if the route does not exist. A route
    ///         never changes. Callable by anyone.
    function routes(uint32 index) external view returns (address recipient);

    /// @notice The index the next registered route will get (starts at 1). Callable by anyone.
    function nextRouteIndex() external view returns (uint32);

    /// @notice Total OXMR minted so far for route `index`. Only grows, and only in the transaction that
    ///         really mints (a queued mint counts when it is executed). Callable by anyone.
    function mintedByRoute(uint32 index) external view returns (uint256);

    /// @notice State of deposit id `outPubKey`. Callable by anyone.
    function depositState(bytes32 outPubKey) external view returns (DepositState);

    /// @notice The queued mint of deposit id `outPubKey`; all zero unless the state is `Queued`.
    ///         `epoch` is the epoch that queued it. Callable by anyone.
    function queuedMints(bytes32 outPubKey)
        external
        view
        returns (uint32 routeIndex, uint256 amount, bytes32 txid, uint64 executableAt, uint64 epoch);

    /// @notice The attempt number a `Mint` message for `outPubKey` must carry: 0, plus one per veto.
    ///         Callable by anyone.
    function mintAttempt(bytes32 outPubKey) external view returns (uint32);

    /// @notice Sum of all queued mint amounts. Callable by anyone.
    function queuedTotal() external view returns (uint256);

    /// @notice Withdrawal request `id`; all zero if it does not exist. Callable by anyone.
    function withdrawals(uint256 id)
        external
        view
        returns (
            address requester,
            uint256 amount,
            uint64 requestedAt,
            WithdrawalStatus status,
            bytes32 xmrTxid,
            string memory xmrAddress
        );

    /// @notice `keccak256(abi.encode(requester, amount, keccak256(bytes(xmrAddress)), requestedAt))` of
    ///         withdrawal `id`, fixed when it was requested; zero if it does not exist. `Refund` and
    ///         `WithdrawalsPaid` messages are signed over it. Callable by anyone.
    function withdrawalRequestHash(uint256 id) external view returns (bytes32);

    /// @notice Whether a `markWithdrawalsPaid` call has recorded the Monero transaction `xmrTxid`. A
    ///         transaction id can be recorded once. Callable by anyone.
    function xmrTxidUsed(bytes32 xmrTxid) external view returns (bool);

    /// @notice The id the next withdrawal request will get (starts at 1). Callable by anyone.
    function nextWithdrawalId() external view returns (uint256);

    /// @notice Sum of the amounts of all `Pending` withdrawals. Callable by anyone.
    function pendingWithdrawalTotal() external view returns (uint256);

    /// @notice What counts against `limits.supplyCap`:
    ///         `oxmr.totalSupply() + queuedTotal() + pendingWithdrawalTotal()`. Callable by anyone.
    function committedSupply() external view returns (uint256);

    /// @notice Timestamp at which the latest mint window opened (0 before the first instant mint).
    ///         Callable by anyone.
    function mintWindowStart() external view returns (uint64);

    /// @notice Timestamp at which the latest mint window ends (exclusive). Fixed when the window
    ///         opens. Callable by anyone.
    function mintWindowEnd() external view returns (uint64);

    /// @notice OXMR minted instantly in the latest window. Stale once the window has ended; use
    ///         `instantMintAvailable` for the usable figure. Callable by anyone.
    function mintedInWindow() external view returns (uint256);

    /// @notice How much OXMR could be minted instantly right now, in total, before mints start to be
    ///         queued for lack of window budget. A single mint must also be at most
    ///         `limits.instantMintMax` and fit under the supply cap. Callable by anyone.
    function instantMintAvailable() external view returns (uint256);

    /// @notice Whether the bridge is paused. Callable by anyone.
    function paused() external view returns (bool);

    /// @notice Number of pauses so far; the current pause while paused. Part of `Unpause`. Callable by
    ///         anyone.
    function pauseCount() external view returns (uint64);

    /// @notice Timestamp of the last executed unpause (0 if never). A queued mint is executable from
    ///         `max(executableAt, lastUnpausedAt + limits.largeMintDelay)`. Callable by anyone.
    function lastUnpausedAt() external view returns (uint64);

    /// @notice Nonce the next `RotateSigners`, `SetVaultKeys`, `SetLimits` or `Unpause` message must
    ///         carry. Callable by anyone.
    function adminNonce() external view returns (uint256);

    /// @notice The id the next proposed admin action will get (starts at 1). Callable by anyone.
    function nextAdminActionId() external view returns (uint256);

    /// @notice The pending admin action `id`; `kind` is `None` if there is none (never proposed,
    ///         executed or cancelled). Callable by anyone.
    function adminAction(uint256 id) external view returns (AdminAction memory);

    // ------------------------------------------------------------------------------------------
    // Functions open to anyone
    // ------------------------------------------------------------------------------------------

    /// @notice Registers a deposit route. Callable by anyone, also while paused.
    /// @dev Deposits sent to Monero subaddress (account 0, index `index`) of the vault are minted to
    ///      `recipient`. Routes are never changed or removed.
    /// @param recipient Receiver of the OXMR; must not be the zero address.
    /// @return index The new route index; the first route is 1.
    function registerRoute(address recipient) external returns (uint32 index);

    /// @notice Burns `amount` OXMR of the caller and asks the signers to pay it out in XMR. Callable by
    ///         anyone who holds the OXMR; no allowance is needed. Not available while paused.
    /// @dev Only the shape of the address is checked on-chain (95 or 106 characters of the Monero
    ///      base58 alphabet). The signers validate it fully and refund the request if it cannot be paid.
    /// @param amount Amount in piconero; at least `limits.minWithdrawal`.
    /// @param xmrAddress Monero address to pay.
    /// @return id The id of the new withdrawal request.
    function requestWithdrawal(uint256 amount, string calldata xmrAddress) external returns (uint256 id);

    /// @notice Mints a queued deposit. Callable by anyone, once
    ///         `block.timestamp >= max(executableAt, lastUnpausedAt() + limits.largeMintDelay)`, while
    ///         not paused and only in the epoch that queued it.
    /// @param outPubKey The queued deposit id.
    function executeQueuedMint(bytes32 outPubKey) external;

    /// @notice Removes a queued mint that an earlier signer set queued, so that the current set can
    ///         attest the deposit again. Callable by anyone, also while paused.
    /// @param outPubKey The queued deposit id.
    function dropStaleQueuedMint(bytes32 outPubKey) external;

    /// @notice Executes a proposed admin action after its delay. Callable by anyone, also while
    ///         paused. The action is validated again; it must have been proposed in the current epoch.
    /// @param id The admin action id.
    function executeAdmin(uint256 id) external;

    // ------------------------------------------------------------------------------------------
    // Functions authorised by `threshold` signer signatures (anyone may submit)
    // ------------------------------------------------------------------------------------------

    /// @notice Credits a Monero deposit. Callable by anyone with signatures of `threshold` signers over
    ///         `Mint`. Not available while paused.
    /// @dev The digest is built with `recipient = routes(routeIndex)` and
    ///      `attempt = mintAttempt(outPubKey)`. Reverts if the deposit id is queued or minted, the route
    ///      does not exist, the amount is zero or the supply cap would be exceeded. Otherwise the OXMR
    ///      is minted at once if `amount <= limits.instantMintMax` and the mint window has room; if
    ///      not, the mint is queued for `limits.largeMintDelay` seconds.
    /// @param outPubKey Monero one-time output public key: the unique deposit id.
    /// @param txid Monero transaction id of the deposit.
    /// @param routeIndex Route (subaddress index) the deposit was sent to.
    /// @param amount Deposit amount in piconero.
    /// @param sigs Signer signatures, ascending by signer address.
    function mint(bytes32 outPubKey, bytes32 txid, uint32 routeIndex, uint256 amount, bytes[] calldata sigs) external;

    /// @notice Records that the withdrawals `ids` were paid by Monero transaction `xmrTxid`. All payouts
    ///         of one Monero transaction must be marked in a single call. Callable
    ///         by anyone with signatures of `threshold` signers over `WithdrawalsPaid`. Also while paused.
    /// @dev The digest covers every id together with its stored request hash, in the order of `ids`.
    ///      Every id must be `Pending`; one that is not reverts the whole call. A Monero transaction id
    ///      is accepted once: every withdrawal that one transaction paid must be in the same call.
    /// @param ids Withdrawal ids, in exactly the order that was signed. Must not be empty.
    /// @param xmrTxid Monero transaction id of the payout.
    /// @param sigs Signer signatures, ascending by signer address.
    function markWithdrawalsPaid(uint256[] calldata ids, bytes32 xmrTxid, bytes[] calldata sigs) external;

    /// @notice Refunds a pending withdrawal: mints its amount back to the requester. Callable by anyone
    ///         with signatures of `threshold` signers over `Refund`. Also while paused.
    /// @dev The digest covers the stored request hash. Not limited by the mint window and cannot hit
    ///      the supply cap: a pending withdrawal keeps its room under the cap reserved.
    /// @param id The withdrawal id.
    /// @param sigs Signer signatures, ascending by signer address.
    function refundWithdrawal(uint256 id, bytes[] calldata sigs) external;

    /// @notice Proposes a new signer set and threshold. Callable by anyone with signatures of
    ///         `threshold` current signers over `RotateSigners`, before `deadline`. Also while paused.
    /// @dev Executing it starts a new epoch, which voids every signature, queued mint and other admin
    ///      action of the old one.
    /// @param newSigners 1 to 32 distinct non-zero addresses.
    /// @param newThreshold Between 1 and `newSigners.length`.
    /// @param deadline Last timestamp at which the signatures may be submitted.
    /// @param sigs Signatures of current signers, ascending by signer address.
    /// @return id The id of the proposed admin action.
    function proposeRotateSigners(
        address[] calldata newSigners,
        uint8 newThreshold,
        uint64 deadline,
        bytes[] calldata sigs
    ) external returns (uint256 id);

    /// @notice Proposes a signer rotation on the slow path: it waits `recoveryDelay()` and **no single
    ///         signer can cancel it**. Callable by anyone with signatures of `threshold` current signers
    ///         over `RecoveryRotation`, before `deadline`. Also while paused.
    /// @dev The way to remove a signer that pauses and cancels every other proposal. Only one
    ///      recovery rotation can be pending. It is executed with `executeAdmin` and stopped only by
    ///      `cancelRecovery` or by another rotation that is executed first.
    /// @param newSigners 1 to 32 distinct non-zero addresses.
    /// @param newThreshold Between 1 and `newSigners.length`.
    /// @param deadline Last timestamp at which the signatures may be submitted.
    /// @param sigs Signatures of current signers, ascending by signer address.
    /// @return id The id of the proposed admin action.
    function proposeRecoveryRotation(
        address[] calldata newSigners,
        uint8 newThreshold,
        uint64 deadline,
        bytes[] calldata sigs
    ) external returns (uint256 id);

    /// @notice Cancels the pending recovery rotation. Callable by anyone with signatures of
    ///         `threshold` current signers over `CancelRecovery` naming `id` and the current
    ///         `adminNonce()`, before `deadline`. Also while paused.
    /// @param id The pending recovery rotation, `pendingRecoveryId()`.
    /// @param deadline Last timestamp at which the signatures may be submitted.
    /// @param sigs Signer signatures, ascending by signer address.
    function cancelRecovery(uint256 id, uint64 deadline, bytes[] calldata sigs) external;

    /// @notice Proposes new published vault keys. Callable by anyone with signatures of `threshold`
    ///         signers over `SetVaultKeys`, before `deadline`. Also while paused.
    /// @param spendPub New public spend key; not zero.
    /// @param viewPriv New private view key; not zero.
    /// @param deadline Last timestamp at which the signatures may be submitted.
    /// @param sigs Signer signatures, ascending by signer address.
    /// @return id The id of the proposed admin action.
    function proposeSetVaultKeys(bytes32 spendPub, bytes32 viewPriv, uint64 deadline, bytes[] calldata sigs)
        external
        returns (uint256 id);

    /// @notice Replaces the limits. Callable by anyone with signatures of `threshold` signers over
    ///         `SetLimits`, before `deadline`. Also while paused.
    /// @dev A pure tightening takes effect at once and returns 0: `supplyCap`, `mintWindowCap` and
    ///      `instantMintMax` not higher, `mintWindow` and `largeMintDelay` not lower, `minDeposit` and
    ///      `minWithdrawal` unchanged, all compared with the limits in force. Anything else is stored
    ///      as an admin action and waits `adminDelay()`. The new limits must be valid (see `Limits`,
    ///      `instantMintMax <= mintWindowCap <= supplyCap`, `supplyCap >= committedSupply()`); they are
    ///      checked now and again when a delayed change is executed.
    /// @param newLimits The new limits.
    /// @param deadline Last timestamp at which the signatures may be submitted.
    /// @param sigs Signer signatures, ascending by signer address.
    /// @return id 0 if the limits were applied at once, else the id of the proposed admin action.
    function setLimits(Limits calldata newLimits, uint64 deadline, bytes[] calldata sigs) external returns (uint256 id);

    /// @notice Proposes the end of the current pause. Callable by anyone with signatures of `threshold`
    ///         signers over `Unpause` naming the current `pauseCount()`, before `deadline`. Reverts
    ///         when not paused.
    /// @param deadline Last timestamp at which the signatures may be submitted.
    /// @param sigs Signer signatures, ascending by signer address.
    /// @return id The id of the proposed admin action.
    function proposeUnpause(uint64 deadline, bytes[] calldata sigs) external returns (uint256 id);

    // ------------------------------------------------------------------------------------------
    // Functions for one signer acting alone (`msg.sender` is a current signer)
    // ------------------------------------------------------------------------------------------

    /// @notice Pauses the bridge at once. Callable by any single current signer. Reverts when already
    ///         paused.
    function pause() external;

    /// @notice Vetoes a queued mint: removes it from the queue and raises `mintAttempt(outPubKey)`, so
    ///         that the signatures that queued it are void. Callable by any single current signer, also
    ///         while paused and also after the delay has passed, as long as the mint was not executed.
    /// @dev The deposit can be credited again, in the same epoch, with signatures over the new attempt.
    /// @param outPubKey The queued deposit id.
    function cancelQueuedMint(bytes32 outPubKey) external;

    /// @notice Cancels a proposed admin action: a rotation, vault keys, limits or an unpause. Callable
    ///         by any single current signer, also while paused. A recovery rotation is the one
    ///         exception (`RecoveryNeedsThreshold`).
    /// @param id The admin action id.
    function cancelAdmin(uint256 id) external;
}
