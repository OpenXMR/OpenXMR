# Signer runbook

For the person who operates one vault signer. Configuration and API shapes are in [README.md](README.md).
Commands are given for the Rust signer `oxmr-signer` (`signer-rs/`, the signer of the testnet and of
mainnet) in a container named `signer1`; without containers run `oxmr-signer ...` with the daemon's
environment. The TypeScript signer (`signer/`, still the devnet default) has the same commands as
`node dist/cli.js ...`.

```
docker compose exec signer1 oxmr-signer admin status
```

Rules that hold in every situation:

- **Never copy a key.** The signer key (`SIGNER_EVM_KEY`) and the vault key share stay on your machine:
  the vault daemon's `keys.json` (oxide backend; it is **not encrypted**, so the volume it lives on is the
  secret) or the wallet file `<WALLET_NAME>.keys` (wallet-RPC backend). Nobody else needs them, not even
  another signer. With a single signer that one file is the whole vault: there is no second signer to
  stop a thief, and no copy to recover from unless you keep one offline yourself.
- **Never call `query_key` with `spend_key` or `mnemonic`, `sweep_*` or `transfer` on the vault wallet by
  hand** while the daemon runs. The daemon is the only user of its wallet RPC.
- **When in doubt, pause.** `admin pause` needs one signer. Unpausing needs M.
- Everything logged at level `error` needs a human. The list is in "What to watch".

---

## 1. Setup

Each signer needs: its own `monerod` (synchronised); its own vault backend, reachable only by the signer
(oxide: the vault daemon of `vault/` with a persistent data volume and an API token; wallet-RPC:
`monero-wallet-rpc` started with `--wallet-dir`, `--trusted-daemon`); an EVM RPC endpoint; a funded
account for `SIGNER_EVM_KEY` (gas for `pause`, `cancelQueuedMint` and relaying); a persistent `DATA_DIR`.

On the oxide backend a vault can have a single signer (`THRESHOLD=1`, no `PEERS`): its ceremony is one
local step. With more signers the ceremony is a distributed key generation: all N must be online, and a
vault daemon that restarts before the ceremony has finished makes it fail on every signer ("the vault
daemon has no key ceremony at the expected stage"). Then stop everything, empty the signer's `DATA_DIR`
and the vault daemon's data volume on **every** signer, and start again. Nothing is lost: a vault that
was never completed has no address anybody could have paid to.

Going from one signer to several (or changing the set) is a new vault: section 9.
Two machines with a recovery key on paper: section 1a.

1. Agree on the signer set: every signer's EVM address and URL, and the threshold (a majority). Put the
   others into `PEERS`. The set and the threshold cannot be changed later without a new vault (section 9).
2. All signers start the daemon (`start`, or `setup` to run only the ceremony). All N must be online; the
   order does not matter. The ceremony takes seconds once everybody is up.
3. It is complete when `GET /v1/status` shows `phase: "waiting-for-bridge"` (or `run`) and a `vault` object.
   **Compare `vault.address`, `vault.spendPub` and `vault.viewPriv` with the other signers over a second
   channel** before the bridge is deployed with these keys. The daemon checks that all peers report the
   same address, but the comparison by humans is what protects against a mistaken peer list.
4. **Back up `<WALLET_NAME>.keys` now**, offline. Losing N-M+1 of these files loses the vault. The store
   (`DATA_DIR/signer.sqlite`) is not a secret but back it up too: it holds the record of what you signed.
5. The deployer deploys the bridge with the vault keys and the signer addresses. Set `BRIDGE_ADDRESS` (or
   provide `DEPLOYMENTS_FILE`); the daemon enters `phase: "run"`.

If the daemon stops with "the wallet and the ceremony record disagree", a step was lost in a crash in the
middle of the ceremony. The vault holds nothing at that point: on **every** signer remove the wallet files
(`<WALLET_NAME>` and `<WALLET_NAME>.keys`) and the data directory, and start again.

If it halts with "the bridge holds vault keys that are not the keys of this signer's vault", the bridge was
deployed with other keys or your wallet is not the one from the ceremony. Sign nothing; find out which.

## 1a. Setup with a recovery key on paper (two machines, 2-of-3)

Read `README.md`, "Two machines and an offline recovery key", and `infra/docs/two-servers.md` first.
Machines A and B are prepared as in section 1. Key C is made on a third, temporary machine **T** that
the owner controls for the duration (a laptop joined to the tunnel): a vault daemon whose data directory
is a tmpfs, and a signer in `setup` mode with a throwaway `SIGNER_EVM_KEY` generated for this hour.

1. **Ceremony configuration** (all three; `<T>` is the throwaway address):
   - A: `PEERS=<B>@<url B>,<T>@<url T>`, `OFFLINE_SIGNERS=<T>`, `THRESHOLD=2`. B alike.
   - T: `PEERS=<A>@<url A>,<B>@<url B>`, `OFFLINE_SIGNERS=<T>`, `THRESHOLD=2`, command `setup`.
   Start all three. The ceremony ends when A and B show `phase: "waiting-for-bridge"` and T's `setup`
   prints the vault keys. Compare the three outputs.
2. **Write the phrase down**, on T, at a terminal (the command refuses to print into a pipe or a file):
   ```
   docker compose exec vault-t oxmr-vault recovery-export
   ```
   24 words. They are C's share of the vault key and, through the standard Ethereum derivation, C's
   bridge key. Nothing else shows them again.
3. **Prove the paper**: type the words back from the paper, not from the screen.
   ```
   docker compose exec -T vault-t oxmr-vault recovery-verify > vault-public-package.json
   ```
   It succeeds only if the typed phrase restores exactly the share in that daemon, and prints the vault's
   public package. The package is not secret: keep copies on A, on B and with the paper.
4. **C's bridge address** (type the phrase once more; only the address is printed):
   ```
   oxmr-signer recover address
   ```
5. **Wipe T**: stop its containers and remove them (`docker compose down -v`); the share was only in the
   tmpfs. Destroy the throwaway signer key with it.
6. **Run configuration** on A and B: `PEERS` without T (`PEERS=<B>@<url B>` on A), `OFFLINE_SIGNERS=<C>`.
   Restart both. The vault numbers machines first and offline keys last, so nothing changes for the
   key shares. Deploy the bridge with signers `[A, B, C]`, threshold 2, and the vault keys.
7. `GET /v1/status` on both: `phase: "run"`, `bridge.signerSetMatches: true`, `offlineSigners: [<C>]`.

No paper backup of A's or B's share exists or is wanted: the 2-of-3 replaces it. `recovery-export`
refuses on A and B (`not-a-recovery-key`): it only shows a share that the ceremony made for a signer
listed in its own `OFFLINE_SIGNERS`, which is T alone.

## 2. Start, stop, restart

- **Stop** with SIGTERM (`docker compose stop signer1`). A round in progress is abandoned safely: what was
  signed is on disk before it leaves the process.
- **Start**: the daemon opens the wallet (`open_wallet`) itself, also after the wallet RPC was restarted
  (it answers "no wallet file" until then). Nothing else is needed.
- **Restart of `monero-wallet-rpc`**: stop it gracefully (it stores the wallet file on exit). After a kill
  the nonces of the last info exchange may be lost; the next signing attempt fails with "stale data" and
  the next round's info exchange repairs it. No action needed.
- **Clock**: leaders are chosen by time. Keep the clock synchronised (NTP); more than `LEADER_SKEW_SECONDS`
  off and your proposals are refused and you refuse others'.
- After any restart check `admin status` and `GET /v1/status`: `phase: "run"`, `synced: true`,
  `bridge.signerSetMatches: true`.

## 3. What to watch

| Signal | Meaning | Action |
|---|---|---|
| `/health` is 503, `phase: "halted"` | A check that must hold failed at start (`haltReason`) | Fix the cause, restart |
| `synced: false` for long | Wallet behind the node, node behind the network, or EVM RPC stale | Check `monerod`, the wallet RPC, the EVM endpoint |
| `bridge.signerSetMatches: false` | On-chain signers or threshold differ from your `PEERS` / `THRESHOLD` | Nothing is signed. After a rotation: section 9 |
| log `VETO: queued mint ...` | You cancelled a queued mint and paused the bridge | Section 7 |
| log `admin proposal pending; it is cancelled unless the operator approves it` | Somebody proposed an admin action on the bridge | Section 7: review it, then `admin approve <id>` or let it be cancelled |
| log `admin proposal not approved by this operator: cancelling it` | Your signer cancelled a proposal at half the delay | Section 7 |
| log `RECOVERY ROTATION is pending ...`, `admin.recoveryAlert` in the status | A recovery rotation of the signer set is pending that you did not approve | **Section 7a, at once** |
| `solvencyAlarm: true` in the status | Your signer's solvency check fails; it signs no payout | Section 8 |
| log `PARKED DEPOSIT: ...`, `parkedDeposits` in the status | A deposit your signer holds as valid was vetoed `MAX_MINT_ATTEMPTS` times in this epoch | Section 7, "After a veto" |
| log `a peer keeps objecting to planned withdrawals`, `signingFailures.<peer>.objections` in the status | One signer holds back payouts in your rounds without any event on the bridge | Section 4 |
| log `SOLVENCY ...` | Vault balance below supply plus pending withdrawals | Section 8 |
| log `second output with a known output key` | Somebody reused a deposit's one-time key | The deposit is rejected; section 6 |
| log `an input of a signed payout set was spent by a different transaction` | A payout you signed can no longer be mined | Section 5 |
| log `payout set is incomplete and stays bound` | A signing round ended with unknown state | Section 4 |
| log `signing rounds with this peer keep failing` | A peer refuses or does not answer (`signingFailures` in status) | Talk to that operator; see section 4 |
| log `pause() FAILED` | You tried to pause and the transaction did not go through | Pause by hand: `admin pause`; check gas |
| `payoutSets.signed` stays above 0 | Payouts not settled | Sections 4 and 5 |
| `monero.importNeeded: true` for many slots | Info exchanges do not complete | Section 4 |

## 4. A failed signing round

A round can fail for harmless reasons: a block arrived in the middle (heights differ), a peer was not
reachable, a peer's view of the bridge was behind. The leader of a later slot simply tries again. Look at
it only when it repeats.

1. `admin status` on each signer; compare `openPayoutSets`.
2. Read the refusal in the leader's log (`signing round with a peer failed`, field `detail`):
   - `height`, `outputs-differ`: the wallets do not see the same chain or outputs. Check that all nodes
     are synchronised. If one wallet misses an output, section 6 (rescan) on that signer.
   - `plan` / `bound`: that peer cannot pay those withdrawals now (not confirmed there yet, or bound to
     another payout set there). The leader leaves them out for a few slots. If `bound` persists, that
     peer has an open payout set for them: section 5 on that peer.
   - `fee-too-high`: the network fee per payout is above the peer's `MAX_FEE_PER_PAYOUT`. Agree on a value.
   - `settings`: that peer runs with other values for settings that must be equal on all signers; the
     message names them (for example `maxFeePerPayout: 5000000000 here, 9000000000 at the leader`).
     Nothing is exchanged or paid with that peer until the operators agree and restart with equal values.
   - `too-many`, `duplicate-id`: the leader sent a list longer than a batch or with a repeated id; a
     correct leader never does.
   - `extra-recipient`, `wrong-amount`, `change-not-to-vault`, `unlock-time`, `tx-count`: **the leader
     proposed a transaction that does not match its plan.** The peer paused the bridge
     (`PAUSE_ON_BAD_PROPOSAL`). Treat the leader's machine as compromised until explained.
   - `sign-failed` ("stale data"): the wallet's nonces were used or lost. The next info exchange fixes it.
   - oxide backend, `unbuildable`: that peer's vault daemon cannot build the proposal from its own outputs
     (the message names the reason: an input it does not know, has no key image for, sees as spent, or
     keeps reserved for another proposal). `commit-failed` / `sign-failed` with `no-session`: that peer's
     vault daemon was restarted between the two signing rounds, so its nonces are gone; nothing was
     signed and the round is simply repeated. `not-prepared`: the share was asked for in another slot
     than the commitment.
   - oxide backend, leader log `payout signing did not finish; the same proposal is tried again in this
     signer's next slot`: a co-signer was asked for its signature share and the round did not complete.
     The leader ended its own attempt (so that attempt can never produce a transaction) and repeats both
     rounds for the same proposal whenever it is leader again; until that works it proposes nothing new.
     Nothing to do unless it repeats for long: then section 5, case C.
   A peer that **objects** to planned withdrawals (`a peer objects to planned withdrawals`) takes part in
   the exchange but keeps those withdrawals out of the round. Once is normal (it has not read the request
   yet, or holds a payout set for it). `a peer keeps objecting ...` at error level means the same peer
   did so `SIGNING_FAILURE_THRESHOLD` rounds in a row: ask its operator for `admin status` (an open
   payout set there: section 5) and for its view of those withdrawals. One signer can hold back
   withdrawals this way; if it is not a fault, treat that key as hostile (section 9).
3. A set that every asked co-signer refused is abandoned by the leader automatically
   (`payout set abandoned`), and its withdrawals are free again.
4. `payout set is incomplete and stays bound`: at least one co-signer did not answer, so it may hold a
   signed copy. The withdrawals stay bound on the leader. Ask that operator for `admin status`:
   - it lists the set as `signed`: it holds the completed set and its daemon submits it; wait.
   - it does not know the set: nothing was signed there. The set cannot be completed without a new
     signature, and every other signer refuses to sign for bound withdrawals. Release it on the leader as
     described in section 5, case C.

## 5. A stuck payout (manual recovery of "never pay twice")

`admin status` lists `openPayoutSets` with `state`, `withdrawals`, `txid`, `conflictTxid`. A withdrawal
bound to a set is never paid by another set by this signer until the set is released. Releasing is the
only manual step that can cause a double payment, so do it only in the cases below, and agree with the
other operators first.

A payout counts as paid only when its transaction is `PAYOUT_CONFIRMATIONS` deep (default: the same depth
as a deposit). Until then its set stays `signed`, the withdrawals stay Pending on the bridge, and nothing
has to be done. If a reorganisation removes the transaction, the daemon submits the same signed set again.

**A. `signed`, complete, transaction not mined.** The daemon submits the set again by itself once per
slot. Check your node's connectivity and the transaction pool. Nothing to release.

**B. `confirmed`, but the withdrawals stay Pending on the bridge.** The Monero payment is done; the
`WithdrawalsPaid` signatures are missing. M signers of the set must be online (`sigs/paid` in the logs);
the leader submits, another signer of the set takes over after two slots. Do not release: the users were
paid.

**C. `signed`, incomplete, and no signer holds a completed copy.** Confirm with every signer of the round
that none lists the set as `signed` with a `txid`. Then wait for one more info exchange in which all
signers of the round took part (`info exchange done` in the leader's log): it discards the nonces the
incomplete set depends on, so honest wallets can no longer complete it. Then, on each signer that lists it:

```
docker compose exec signer1 oxmr-signer admin release-payout <setId> --force
```

A set in state `signing` belongs here too: the daemon stopped between recording the set and returning its
signature, so the signature never left the machine. After the restart it stays listed and bound; release
it with `--force` once the leader of that round confirms it holds no completed copy.

**C on the oxide backend.** The states mean something slightly different there:

- a co-signer's set in `signing` was verified and committed to, but no signature share was given. The
  daemon releases it by itself when its slot is over. Nothing to do.
- a co-signer's set in `signed` without a `txid`: this signer gave a share. It will sign the same proposal
  again for the leader, and nothing else for those withdrawals or those inputs (its vault daemon keeps
  the inputs reserved, also across restarts).
- a leader's set in `signing`: the rounds did not finish; the leader repeats them in its slots (section 4).
  If the log says `an unfinished payout set can no longer be signed ... operator review needed`, the
  proposal cannot be built any more (for example one of its inputs was spent by another payout).

To give such a set up: every signer that lists it must be sure no transaction of it exists or can still
be completed. That is the case when the leader's set is not `complete` and the leader's vault daemon was
restarted since the last attempt (its nonces are gone, and no other signer can complete: only the
proposer combines the shares). Then, on each signer that lists the set:

```
docker compose exec signer1 oxmr-signer admin release-payout <setId> --force
```

On the oxide backend the command also tells the vault daemon to stop reserving the set's inputs. If a
payout keeps failing with `reserved-input` although no signer lists a set for those inputs any more, the
reservation is left over in one vault daemon: run the command above on that signer for the set named in
the refusal.

A leader's set that is `signed` and `complete` without a `txid` (log: `payout could not be completed by
the backend`) means the signer process lost the answer of its vault daemon. The daemon either has the
finished transaction, and the tracker broadcasts it within a slot, or it has nothing
(`unknown-proposal` in the log every slot): then it is case C.

**D. `conflicted`.** An input of the set was spent by another transaction, so the set can never be mined.
First find out what the other transaction (`conflictTxid`) paid: if it paid the same withdrawals (a
replacement built by another leader), they will be marked Paid and nothing must be released. If the
withdrawals are still Pending after that transaction has `DEPOSIT_CONFIRMATIONS` confirmations and no
signer has another open set for them:

```
docker compose exec signer1 oxmr-signer admin release-payout <setId>
```

The command refuses while the conflicting transaction is not deep enough.

**Never** release a set whose transaction is in the pool or in the chain, and never delete the store to
"unstick" something: the store is the only memory of what you signed.

A request whose amount does not exceed `MAX_FEE_PER_PAYOUT` is refunded automatically (the fee could
consume it). Every signer must use the same value, or the refund does not reach M signatures.

## 6. A missed or rejected deposit

- **Missed** (a user sent to a route before your wallet covered it; the deposit shows on other signers
  but not on yours): `POST /v1/rescan {"txid": "<deposit txid>"}` on your API (rate-limited), or wait for
  a queued mint, which triggers the same rescan. The output appears in `GET /v1/deposits?route=<index>`
  after the next scan and is attested once it has its confirmations.
- **Rejected** (`state: "rejected"` with a `reason`): time-locked, below the minimum, unknown route,
  "deposit predates route" (its block is older than the moment your signer first saw the route), sent to
  the vault's primary address, or "duplicate output key" (another output with the same one-time key was
  larger, or was credited first). Rejection is final in this build. The XMR is in the vault and not
  credited. Refunding it is a manual, M-signer decision outside the daemon.
- **Vetoed** (`note: "vetoed N times ..."`): section 7, "After a veto".
- **"waiting for capacity under the supply cap"**: the bridge's `supplyCap` is reached (supply + queued
  mints + pending withdrawals). The relayer submits when there is room.

## 7. Pause, veto and admin actions (bridge v2)

**Pause** (one signer, immediately):

```
docker compose exec signer1 oxmr-signer admin pause
```

A pause stops `mint`, `executeQueuedMint` and `requestWithdrawal`. While paused the daemons attest
nothing and pay nothing; refunds, recording of payouts that already happened, and vetoes continue.

**After a veto** (`VETO: queued mint ...` then `BRIDGE PAUSED`): a mint was queued with M valid signatures
for a deposit your signer does not have, or has with other data. Either M signer keys were used by
somebody else, or M signers saw a deposit that your node, fully synchronised and with the route covered,
does not see.

1. Do not unpause. Collect from every operator: `GET /v1/deposits?route=<route>` for that route and the
   veto log line (output key, txid, amount).
2. If the transaction does not exist on any honest node: **signer keys are compromised.** Rotate the
   signer set (section 9) before unpausing.
3. If it exists and only your signer missed it, find out why (node on a fork, wallet restored from an old
   backup) and fix that first. A veto raises the deposit's attempt number: the signers that hold the
   deposit as valid sign it again by themselves, at most `MAX_MINT_ATTEMPTS` times (default 3). After
   that the deposit is **parked** (`parkedDeposits` in the status, `PARKED DEPOSIT` in the log): the XMR
   is in the vault and not credited, and there is no way yet to send it back on Monero. It is signed
   again by itself when the epoch changes, so the remedy for a signer that keeps vetoing a valid deposit
   is a rotation without it (section 9).

**How admin actions work.** Unpause, signer rotation, new vault keys and looser limits are *proposed* with
M signatures, wait `adminDelay` (see `admin status`), and are then *executed* by anyone. Every signer's
daemon watches the proposals: one that its operator has not approved is cancelled by that signer once
`ADMIN_VETO_AFTER` (default half) of the delay has passed. So for every proposal, every operator either
approves it in time or lets it die.

```
admin list                      # pending proposals: id, kind, executableAt, approvedHere
admin approve <id>              # after you checked what it does: your signer will not cancel it
admin cancel <id>               # cancel it now (one signer is enough)
admin execute <id>              # after executableAt; anyone may do this
```

Before you approve: compare the proposal (`admin list`: new signers and threshold, new vault keys, the
pause it ends) with what the operators agreed on over a second channel. An executed rotation voids every
other pending proposal.

**Unpause.** The message names the pause (`pauseCount`) and carries a deadline. It is signed only while
the bridge is paused.

1. One operator proposes. The command signs, asks the other signers' daemons, and submits the proposal:
   ```
   docker compose exec signer1 oxmr-signer admin propose-unpause --wait 600
   ```
   It prints the digest of the Unpause message and, once M signatures are in, the proposal id.
2. A daemon signs only after its own operator approved that digest (`admin status` shows it under
   `requestedByPeers`):
   ```
   docker compose exec signer2 oxmr-signer admin approve 0x<digest>
   ```
   An operator who approved the digest has approved the proposal made from it. **Every other operator**
   must approve the proposal id within half the delay, or their signer cancels it:
   ```
   docker compose exec signer3 oxmr-signer admin approve <id>
   ```
3. After `adminDelay`: `admin execute <id>`. Queued mints become executable `largeMintDelay` after the
   unpause; use that time to look at the queue (`queuedTotal`, the queue watcher's log).

On the devnet `AUTO_APPROVE_ADMIN=1` replaces every approval. The daemon refuses to start with it on any
chain but the local devnet (chain id 31337).

## 7a. `RecoveryRotationProposed`: a recovery rotation is pending

The recovery rotation replaces the signer set after `recoveryDelay`. It exists so that one stolen key
cannot block a rotation for ever; for the same reason **one signer cannot cancel it**. Your daemon logs
`RECOVERY ROTATION is pending ...` at error level on every pass and `GET /v1/status` shows
`admin.recoveryAlert` until you have approved it or it is gone.

1. Look at it: `admin list` (new signers, threshold, `executableAt`). Call the other operators now.
2. **It is the rotation you agreed on** (for example to remove a compromised key): `admin approve <id>`
   silences the alarm. After `recoveryDelay`: `admin execute <id>`, then continue with section 9.
3. **Nobody among you proposed it: M signer keys are in other hands.** Pause (`admin pause`) and cancel it
   before `executableAt`. Cancelling needs M signatures:
   ```
   docker compose exec signer1 oxmr-signer admin cancel-recovery <id> --wait 600
   ```
   The command prints the digest of the `CancelRecovery` message; every other operator who agrees runs
   `admin approve 0x<digest>` on their signer, and the command submits once M signatures are in. If the
   attacker holds M keys he can propose again: plan the move to a new signer set and a new vault with the
   honest operators immediately, and keep the bridge paused.
4. If fewer than M honest signers can be reached before `executableAt`, the rotation will execute. Warn
   users; the vault's XMR is safe only as long as fewer than M Monero key shares are compromised.

## 8. Solvency alarm

`SOLVENCY: ...` means: vault balance + payouts in flight < OXMR supply + pending withdrawals, on a balance
your wallet reports as complete. If it lasts `AUDIT_GRACE_SECONDS` your signer pauses the bridge.

1. Compare `GET /v1/reserves` across signers: `vaultBalance`, `inFlight`, `supply`, `pendingWithdrawals`,
   `trusted`.
2. Only your signer is short: your wallet misses an output (section 6) or your store was reset (a fresh
   store rebuilds its view from the chain and the wallet; wait for `withdrawals` to catch up).
3. All signers are short by the same amount: OXMR exists that no deposit backs, or XMR left the vault
   without a withdrawal. Keep the bridge paused. Check recent `Minted` events against
   `GET /v1/deposits` on every signer (a mint none of you attested means stolen keys: section 9), and the
   vault's spent outputs in `GET /v1/reserves` against the payouts you know.

## 9. A machine is lost or compromised: recovery with the paper key

A vault's signer set cannot be changed. One dead or compromised machine means: a new vault with a new
ceremony, the old vault swept into it by the surviving machine and the paper key, and the bridge moved
to the new keys and signers. The automated drill (`npm run drill:recovery` in the repo root, or
`npm run test:oxide` here; `test/oxide/recovery.itest.ts`) runs these steps on regtest with the commands
below, once with A lost and once with B lost; nothing else has rehearsed them. Not drilled: a lost machine
that is compromised and cancels proposals (the `recovery-rotation` path of step 6), an open payout set at
the moment of the loss (step 2), and a sweep that needs more than one transaction. Below, **S** is the surviving machine.

1. **Pause**: `admin pause` on S. If the other machine is compromised it may have paused already.
2. **Stop S's signer daemon** (its vault daemon stays up). Look at `admin status`: an open payout set
   whose share S gave keeps its inputs reserved in S's vault daemon; the sweep then stops with
   `reserved-input`. If the proposer of that set is dead its transaction can never be completed:
   `admin release-payout <setId> --force`. If the proposer is compromised and alive it may still publish
   that payout (it pays a real withdrawal); release, sweep, and expect the sweep to be refused by the
   network if the payout lands first. Then run the sweep again.
3. **New vault**: new machines (or S with new data directories) run the ceremony of section 1a. A new
   phrase is written down; the old one stays valid for the old vault only.
4. **Restore C** on a machine you control: a fresh vault daemon, data on tmpfs, `VAULT_SCAN_FROM` as the
   package says, no key yet:
   ```
   docker compose exec -T vault-c oxmr-vault recovery-restore --package /run/package.json     # phrase on stdin
   docker compose restart vault-c
   ```
   It refuses a phrase that does not fit the package, and a package that is not consistent in itself.
5. **Sweep** (tokens in `RECOVER_VAULT_TOKEN_<n>`; `<n>` is the participant number shown by `/v1/keys`):
   ```
   MONERO_NETWORK=mainnet oxmr-signer recover sweep --to <new vault primary address> \
     --daemon <S number>@http://<S vault daemon>:7400 --daemon <C number>@http://<restored daemon>:7400 --record
   ```
   It checks that both daemons hold the same vault, list the same outputs and know every key image; that
   each describes the proposal, from its own rebuild, as one payment to the new vault with no change and
   a fee under `--max-fee`; then signs and broadcasts. The report names the transaction, what was swept,
   the fee, and every output left behind because it can never be spent. If XMR is still locked (change of
   a recent payout) it stops: wait ten blocks and run it again. Exit code 3 means a partial sweep (too
   many inputs for one transaction): run it again after ten blocks. Wipe the restored daemon afterwards.
6. **Move the bridge**, signed by S and the paper (each command reads the phrase from stdin):
   ```
   oxmr-signer recover propose set-vault-keys '{"spendPub":"0x..","viewPriv":"0x.."}' --phrase-stdin
   oxmr-signer admin execute <id>          # after adminDelay
   oxmr-signer recover propose rotate-signers '{"signers":["0x..","0x..","0x.."],"threshold":2}' --phrase-stdin
   oxmr-signer admin execute <id>          # after adminDelay
   ```
   The vault keys go first: an executed rotation voids every other pending proposal. **If the lost
   machine is compromised** it can cancel both (`cancelAdmin` needs one signer): then use
   `recover propose recovery-rotation ...` first (it waits `recoveryDelay` and cannot be cancelled by one
   signer), and let the NEW set propose the vault keys (`admin sign set-vault-keys` on each new machine,
   then `recover propose set-vault-keys ... --sig <the other's signature>`).
7. **Start the new signers** with the bridge address. Each new machine's signer address needs gas before
   it goes into service: the machine that led a payout is the one that marks it paid on the bridge, and a
   leader without gas leaves a paid withdrawal `Pending` (never paid twice, but stuck until it has gas;
   the drill hit exactly this with an unfunded replacement key). On each, once the sweep has the slow lane's
   confirmations: `admin ledger-fund <sweep txid>`. Their ledgers then hold what arrived, which is the
   old balance minus the sweep fee.
8. **Replace the fee**: the supply is unchanged and the vault is short by the sweep fee. Send that amount
   to the new vault's primary address and `admin ledger-fund <txid>` on each signer. Without it the
   solvency auditors pause again.
9. **Unpause** with the new set (section 7). Deposit addresses changed with the vault keys; a deposit
   sent to an old address lands in the old vault, which only S's old share and the old phrase can move.
   Keep S's old vault volume and the old paper until you are sure nothing arrives there any more.

## 10. Lost or damaged state

- **Store lost** (`DATA_DIR`): the daemon rebuilds deposits, withdrawals and reserves from the wallet and
  the chain. What is lost is the record of payout sets you signed. Before starting with an empty store,
  make sure with the other operators that no payout is open (all withdrawals you could have signed for are
  Paid, or the bridge is paused); then start. Do not attest or co-sign in between: keep the daemon stopped.
- **Conservation ledger after a lost store**: a new store has an empty ledger and signs no payout. With
  the daemon running and the vault's books complete (`monero.importNeeded: false`): `admin ledger-rebuild`,
  then `admin ledger-fund <txid>` for every transfer that funded the vault through its primary address.
  The rebuild reads this signer's own vault daemon and nodes only. It cannot know a payout the lost store
  had signed that is not on the chain yet: rebuild only when no payout is open (see above).
- **Wallet cache lost, keys file intact**: restore the `.keys` file, let the wallet rescan, extend routes
  (automatic) and wait for an info exchange.
- **Keys file lost**: the vault still works while M signers remain. Plan a rotation (section 9) at once.
- **Signer key leaked**: pause, then rotate. A single key cannot mint or pay, but it can pause, cancel
  queued mints and take part in peer traffic.
