# Monero multisig over wallet RPC: reference for the signer

What the vault signer needs to know about `monero-wallet-rpc` multisig, taken from real runs of
`infra/scripts/multisig-spike.mjs` against the devnet (Monero v0.18.5.4, regtest) on 2026-11-27.

- Everything marked **observed** was returned by the RPC in those runs. The full transcripts are next
  to this file: [`transcript-2of3.txt`](transcript-2of3.txt) (117 checks, all ok) and
  [`transcript-3of5.txt`](transcript-3of5.txt) (137 checks, all ok). Both configurations work.
- **From source** means read in the v0.18.5.4 source (`src/wallet/wallet2.cpp`,
  `src/wallet/wallet_rpc_server.cpp`, `src/multisig/`), not exercised.
- **By hand** means probed with single RPC calls (the script's `rpc` mode); the commands are given.

Reproduce (from the repo root, devnet up):

```
docker compose -f infra/docker-compose.devnet.yml run --rm -T spike --threshold 2 --signers 3
docker compose -f infra/docker-compose.devnet.yml --profile signers5 up -d
docker compose -f infra/docker-compose.devnet.yml --profile signers5 run --rm -T spike --threshold 3 --signers 5
```

Monero's own multisig is still labelled experimental by its developers. Nothing here makes it
production-ready; this document only records how it behaves.

---

## 1. Ground rules

| Topic | Fact |
|---|---|
| Endpoint | `POST http://<host>:<port>/json_rpc`, body `{"jsonrpc":"2.0","id":"0","method":…,"params":{…}}`. Errors come back as HTTP 200 with `{"error":{"code","message"}}`. |
| One wallet per process | A `monero-wallet-rpc` started with `--wallet-dir` has **no wallet open**. Call `create_wallet` or `open_wallet` first, and again after every restart; until then every call answers `-13 "No wallet file"` (observed). |
| Integers | Send JSON numbers. Observed in v0.18.5.4: a 32-bit field sent as a string (`"account_index":"0"`) is rejected with `-32602 "Invalid params"`; a 64-bit field as a string (`"start_height":"0"`, `"amount":"1000000000000"`) is still accepted. v0.19 removes the conversion entirely. |
| 64-bit amounts | Amounts are unsigned 64-bit piconero. 2^53 piconero is 9007.199254740992 XMR, below the 10,000 XMR supply cap, so `JSON.parse` silently rounds large balances and `JSON.stringify` cannot write a `bigint`. Node 24 solves both without a library: `JSON.parse(text, (k, v, ctx) => …BigInt(ctx.source)…)` and `JSON.rawJSON(value.toString())`. See `parseJson` / `toJson` in the spike script. |
| Refresh | The wallet scans by itself every 20 s. Call `refresh` before reading state you act on, and compare `get_height` with the daemon's `get_info.height`. |
| Trusted daemon | Start the wallet RPC with `--trusted-daemon` (the signer's own node). `import_multisig_info` only updates spent flags on a trusted daemon, and `scan_tx` refuses to re-process on an untrusted one (from source). |
| Regtest only | The wallet has no regtest mode. It needs `--allow-mismatched-daemon-version`, otherwise `refresh` fails with `-1 "Unexpected hard fork version v16 at height 1"` (observed). Regtest uses mainnet address prefixes (standard 18, integrated 19, subaddress 42), which is why the bridge uses network 0 for regtest. |
| Create wallets with the node reachable | A new wallet takes its scan start height from the daemon. Created without a reachable daemon it starts from an estimated mainnet height and never sees regtest transactions (from source). |

Error codes seen in the runs: `-4` generic transfer error, `-5` payment id, `-13` no wallet open,
`-15` address index out of bound, `-16` transaction not possible, `-28` already multisig,
`-29` watch-only, `-33` threshold not reached, `-35` multisig signature, `-36` multisig submission,
`-37` not enough unlocked money, `-48` multisig disabled, `-50` non-zero unlock time,
`-32602` invalid params.

---

## 2. Key ceremony (`setup`)

All calls on every signer's own wallet RPC; the `multisig_info` strings travel between signers.

| # | Call (each signer) | Params | Response (observed) |
|---|---|---|---|
| 0 | `create_wallet` | `filename`, `password`, `language:"English"` | `{}` (3 to 7 s) |
| 1 | `prepare_multisig` | `enable_multisig_experimental: true` | `multisig_info` = `MultisigxV2R1…` (189 chars) |
| 2 | `make_multisig` | `multisig_info`: the N−1 strings of the **other** signers, `threshold: M`, `password` | `multisig_info` = `MultisigxV2Rn…` (236 chars); `address` = a placeholder, **not** the vault address (0.8 s) |
| 3… | `exchange_multisig_keys`, repeated | `multisig_info`: the N−1 strings the others returned in the previous step, `password` | `multisig_info` for the next round; `address` is `""` until the last round, then the vault address (0.05 to 0.9 s) |
| end | `is_multisig` | none | `{"multisig":true,"ready":true,"threshold":M,"total":N}` |

- **Rounds (observed):** `make_multisig` plus **N−M+1** rounds of `exchange_multisig_keys`; the last
  round only verifies. 2-of-3: 2 rounds. 3-of-5: 3 rounds (messages of 412 chars in the first, 236 after).
  Loop until `is_multisig.ready` is true on every signer instead of counting.
- **Every round needs the messages of all N−1 other signers.** All N must be online for the ceremony.
- **Result (observed):** all signers return the same `get_address` and the same
  `query_key {"key_type":"view_key"}`.
- **Time (observed, sequential calls):** 4.8 s for 3 wallets, 8.8 s for 5.
- `password` must be the wallet's password; the wallet file is rewritten at each step.

Pitfalls:

1. **The experimental switch exists only on `prepare_multisig`.** Without it (observed):
   `prepare_multisig` and `make_multisig` still succeed, the wallet becomes multisig, and the next call
   fails with `-48 "This wallet is multisig, and multisig is disabled…"`. A second `prepare_multisig`
   then answers `-28 "This wallet is already multisig"`. No RPC can set the switch afterwards: start
   again with new wallets.
2. **Do not use the `address` returned by `make_multisig`** (observed: `41fJjQDhryD1111…`, a
   placeholder). Read the address only when `ready` is true.
3. The ceremony cannot be undone and the signer set or threshold cannot be changed later (Monero
   docs). A new set means a new vault and moving the funds.
4. The key share lives in `<filename>.keys` in the wallet directory. Back that file up; losing
   N−M+1 of them loses the vault.

---

## 3. Vault keys

| Need | How | Notes |
|---|---|---|
| Private view key | `query_key {"key_type":"view_key"}` → `key` (64 hex) | Same on every signer (observed). Use the hex as-is for `bytes32 vaultViewPriv`. |
| Public spend key | No RPC returns it. Decode the vault address: Monero base58, then bytes 1..32 = spend key, 33..64 = public view key, last 4 = Keccak-256 checksum | Done in the spike (`decodeAddress`); `packages/xmr-utils` will have the real one. Hex as-is for `bytes32 vaultSpendPub`. |
| View-only wallet | `generate_from_keys {filename, address, viewkey, password, restore_height}` → `info: "Watch-only wallet has been generated successfully."` | Observed: it lists the same deposit outputs (keys, amounts, subaddresses) as a signer. |

Never call `query_key` with `spend_key` or `mnemonic` on a signer wallet from product code: they return secret material.

A view-only wallet sees every incoming output, including the vault's own change, and **no spend**
(observed at the end of the run: all outputs `spent:false`, balance 51.69 XMR while the vault held
36.14 XMR). Reserves cannot be proven from the view key alone; signers have to publish key images
as SPEC 5.2 says. `describe_transfer` is refused on a view-only wallet (`-29`).

---

## 4. Subaddresses and the lookahead window

| Call | Params | Response |
|---|---|---|
| `create_address` | `account_index: 0`, `count`, `label` | `address`, `address_index` (first new one), `addresses[]`, `address_indices[]` |
| `get_address` | `account_index: 0`, `address_index: [i,…]` | `addresses[{address, address_index, label, used}]`; `-15` for an index this wallet has not created or received on (observed) |
| `get_address_index` | `address` | `index: {major, minor}`; works for any address inside the lookahead table, created or not (observed) |

- Indices are handed out in order. There is no "give me index *i*": call `create_address` with
  `count` until the wallet reaches *i*. All signers derive the same subaddresses (observed).
- `get_address` without `address_index` returns every address; with thousands of routes always pass indices.

**The wallet only recognises outputs for subaddresses in its lookahead table.** The table covers
indices below (highest index created or received) + 200 (wallet2 default). Observed: with index 2 as
the highest, a deposit to index 252 was **not seen by any signer** (no output, balance unchanged),
while a view-only wallet that had created the addresses up to 252 saw it.

Recovery, observed to work on all signers: `create_address` up to the index, then
`scan_tx {"txids":[…]}` (91 ms), then a full multisig info exchange. After that all signers agreed on
outputs, key images and balance. `scan_tx` re-processes the wallet from that height on (from source), so the outputs
found from there on need a new info exchange.

What this means for the signer:

- Before a wallet scans a block, it must already cover every registered route index. Extend with
  `create_address` when a route is registered; a route is only safe to show to a user once the
  signers have extended. `set_subaddress_lookahead {password, major_idx, minor_idx}` enlarges the
  window (from source, not run).
- All signers must extend the same way: a transaction set refers to outputs by their position in
  the wallet's output list (from source), so the lists must be identical on every signer.
- See section 11, item 1: `registerRoute` is permissionless and this has a cost.

---

## 5. Incoming outputs (`listIncomingOutputs`)

Two calls are needed, plus the daemon for the block hash.

**`incoming_transfers {"transfer_type":"all","account_index":0}`**: one entry per confirmed output (observed):

```json
{ "amount": 3000000000000, "block_height": 674, "frozen": false, "global_index": 747,
  "key_image": "", "pubkey": "2354dc6d…f0d5a9a6", "spent": false,
  "subaddr_index": { "major": 0, "minor": 2 }, "tx_hash": "3c027641…f69cc94f", "unlocked": false }
```

| Field | Meaning |
|---|---|
| `pubkey` | The one-time output public key: the deposit id for `mint`. Distinct per output (observed with two outputs of one transaction to the same subaddress). |
| `amount`, `tx_hash`, `block_height`, `subaddr_index` | As named. `subaddr_index.minor` is the route index. |
| `unlocked` | `true` once spendable by lock rules. `false` below 10 confirmations **and** for any time lock; this call has **no `unlock_time` field** (observed). |
| `key_image` | `""` until the multisig info exchange has covered this output (observed). |
| `spent` | Only reliable after the info exchange (section 6). |
| `frozen` | Output frozen with `freeze` in this wallet. |

Unconfirmed outputs are not listed. The list is empty when there is none (the `transfers` key is absent).

**`get_transfers {"in":true,"pool":true,"account_index":0}`**: one entry per transaction and subaddress (observed):

```json
{ "address": "88KKej…", "amount": 3000000000000, "amounts": [2000000000000, 1000000000000],
  "confirmations": 1, "double_spend_seen": false, "fee": 2516400000, "height": 674, "locked": true,
  "payment_id": "0000000000000000", "subaddr_index": { "major": 0, "minor": 2 },
  "timestamp": 1795744041, "txid": "7b1e1774…09c54192", "type": "in", "unlock_time": 0 }
```

- `unlock_time` and `confirmations` live here. Join on `tx_hash` + `subaddr_index`.
- A transaction with two outputs to one subaddress is **one** entry (`amounts` has both) but two
  entries in `incoming_transfers`. Mint per output key, never per `get_transfers` entry.
- At 0 confirmations the entry is in `pool` with `type:"pool"`, `height: 0`, no `confirmations`, `locked: true`.
- Coinbase entries have `type:"block"`.

**Block hash for the reorg guard:** daemon `get_block_header_by_height {height}` → `block_header.hash`;
`POST /get_transactions {"txs_hashes":[…]}` → `in_pool`, `block_height`.

**Lock rule (observed at the boundary):** `confirmations` = wallet height − transaction height, so
the block that contains the transaction counts as 1. At 9: `locked:true`, `unlocked:false`,
`blocks_to_unlock: 1`. At 10: unlocked.

**Time locks (observed):**

- `transfer` with `unlock_time` set is refused: `-50 "Transaction cannot have non-zero unlock time"`.
  The node refuses to relay one too (from source). A sender needs a co-operating miner.
- The only time-locked output this release lets anyone create is a coinbase. Mined to the vault
  address it showed as `type:"block"`, `unlock_time: 756` (height 696 + 60), `locked:true`; in
  `incoming_transfers` only as `unlocked:false`. After 11 confirmations it was still locked, counted
  in `balance`, not in `unlocked_balance`, `blocks_to_unlock: 49`.
- So the watcher must read `unlock_time` from `get_transfers` and require `0`; `unlocked` alone
  cannot tell a time lock from the normal 10-block lock.
- Not reproduced: a non-coinbase transaction with a time lock paid to a subaddress.

---

## 6. Multisig info exchange (`exportSyncData` / `importSyncData`)

A multisig wallet cannot compute key images alone. Until signers exchange info, new outputs have no
key image: they cannot be spent, and their spending cannot be detected.

| # | Call | Params | Response (observed) |
|---|---|---|---|
| 1 | `export_multisig_info` on each participating signer | none | `info` (hex; 3,216 chars for 4 outputs in 2-of-3, 8,336 in 3-of-5; grows with outputs and with C(N−1, M−1)) — 40 to 70 ms |
| 2 | `import_multisig_info` on each | `info`: blobs of at least **M−1 other** signers | `n_outputs` — 0.2 to 0.6 s (it rescans) |
| 3 | `store` on each | none | `{}` — 6 ms |

- After the round: `get_balance.multisig_import_needed` is `false`, every output has a `key_image`,
  and all signers computed the same key images (observed).
- **Needed again after every new incoming output**, deposits and the vault's own change alike.
  `multisig_import_needed` turns `true` as soon as one arrives (observed).
- **Needed again for outputs whose nonces were used.** Each export carries one set of signing nonces
  per output. `export_multisig_info` also discards the nonces of the previous export, so never call
  it while a transaction set is waiting for signatures (from source).
- **Not needed between payouts that spend different, already exchanged outputs.** Observed: payout 2
  was built and signed one block after payout 1 with the round-1 data.
- **M signers are enough** (observed: round 2 ran with 2 of 3, and with 3 of 5). Only signers whose
  info the proposer imported can co-sign its next transaction.
- **A signer that missed a round has a wrong balance.** Observed: signer 3 reported 5.298 XMR while
  the vault held 0.750 XMR, with `multisig_import_needed: true`. It cannot see spends of outputs
  whose key image it never computed. It is correct again after importing from M−1 others. A solvency
  check must not trust `get_balance` while that flag is true.
- **`store` matters.** By hand: a wallet RPC killed with SIGKILL after an exchange without `store`
  reopened with a normal-looking balance and `multisig_import_needed: false`, and then refused to
  co-sign (`-35 … stale data`). With `store` before the kill it co-signed.
- All participants must be refreshed to the same height first: the blobs and transaction sets
  refer to outputs by position (from source). The spike checks that every signer lists the same
  outputs in the same order.
- The blobs (and transaction sets) are encrypted only with the wallet's view key (from source). In
  this system that key is public, so the peer protocol must provide confidentiality and
  authenticity itself.

---

## 7. Payout

### 7.1 Build (`proposeTransfer`), on the leader

`transfer` with:

| Param | Use |
|---|---|
| `destinations` | `[{ "address", "amount" }]` |
| `account_index` | `0` |
| `subtract_fee_from_outputs` | Indices into `destinations` that pay the fee, e.g. `[0,1,…]` |
| `subaddr_indices` | Optional: only spend outputs received on these subaddress indices |
| `priority` | `0` |

Response on a multisig wallet (observed; nothing is broadcast):

```json
{ "amount": 2197366000000, "amounts_by_dest": { "amounts": [1498683000000, 698683000000] },
  "fee": 2634000000, "multisig_txset": "4d6f6e65…(11,226 hex chars)",
  "spent_key_images": { "key_images": ["e41e73e1…c7479382"] },
  "tx_hash": "", "tx_key": "", "unsigned_txset": "", "weight": 2195 }
```

- `multisig_txset` is the transaction set to send to peers. About 11,200 hex chars for 1 input in 2-of-3,
  17,176 in 3-of-5: it holds one signing attempt per possible group of co-signers (2, respectively 6).
- **`tx_hash` is empty.** The transaction id exists only after the last signature.
- `spent_key_images` are the inputs. Keep them: they identify the payout before it has an id.
- Time: 0.46 s average, 1.2 s maximum.

**Fee split (observed, matches the source):** with `subtract_fee_from_outputs`, each listed
destination pays `floor(fee / n)`; the remaining `fee mod n` piconero are taken one each from the
first listed destinations. Example: fee 2,634,000,000 over 2 payouts of 1.5 and 0.7 XMR gave
1,498,683,000,000 and 698,683,000,000. Peers need this exact rule to check `amount − feeShare`.
Without the parameter the fee comes out of the change.

**Limits:**

- At most 15 destinations with `subtract_fee_from_outputs` (16 outputs with change; from source).
- **An integrated address must be alone in its transaction.** Observed: integrated + any other
  recipient → `-4 "error: multisig::signing::tx_builder_ringct_t::init"`; two integrated addresses →
  `-5 "A single payment id is allowed per transaction"`. Alone it works, and `describe_transfer`
  shows the integrated address and its `payment_id`.
- **Input choice is the wallet's.** There is no parameter to name inputs. `subaddr_indices`
  restricts them to subaddresses (observed: `[1]` spent only the index-1 deposit; `[0]` would spend
  only change). `freeze` / `thaw` by key image is the other lever (from source, not run; a signer
  also refuses to sign a set that spends outputs frozen in its own wallet).
- Paying the vault's own address works (by hand): a 0.05 XMR self-payment was built, described,
  signed and submitted. It appears in `recipients` with the vault address, next to `change_amount`.

### 7.2 Inspect before signing (`describeTransfer`), on each co-signer

`describe_transfer {"multisig_txset": "<hex>"}` (observed, 30 to 60 ms):

```json
{ "desc": [ {
    "amount_in": 3000000000000, "amount_out": 2997366000000,
    "change_address": "48vZvtU9rk9A…(the vault address)", "change_amount": 800000000000,
    "dummy_outputs": 0, "extra": "01c66eee…", "fee": 2634000000, "payment_id": "",
    "recipients": [ { "address": "8Bso37zyt87S…", "amount": 698683000000 },
                    { "address": "488txtY4Sf9S…", "amount": 1498683000000 } ],
    "ring_size": 16,
    "sources": [ { "amount": 3000000000000, "global_index": 747, "rct": true,
                   "pubkey": "2354dc6d…f0d5a9a6d0568612…8bd18a7d" } ],
    "unlock_time": 0, "weight": 2195 } ],
  "summary": { "amount_in": …, "amount_out": …, "change_address": …, "change_amount": …, "fee": …, "recipients": […] } }
```

| Field | Check |
|---|---|
| `desc.length` | One entry per transaction in the set; expect 1. |
| `recipients` | Everything that is not change, merged per address, **in no fixed order**. Must equal the pending withdrawals with `amount − feeShare`. |
| `change_address` | Must be the vault primary address. Change always returns to subaddress (0,0) (observed). |
| `change_amount` | `recipients + change_amount = amount_out`. |
| `fee` | `amount_in − amount_out`; compare with `MAX_FEE_PER_PAYOUT`. |
| `sources[].pubkey` | 128 hex chars: the **first 64 are the one-time key of the vault output being spent** (the same value as `incoming_transfers.pubkey`), the other 64 the amount commitment. This tells a co-signer which outputs a proposal consumes. |
| `unlock_time` | Must be 0. |
| `ring_size`, `dummy_outputs` | 16 and 0. |

The description is built from the set's construction data, and `sign_multisig` rebuilds the
transaction from that same data before signing (from source). The source also says the caller must
still judge whether the details are acceptable: these checks are the signer's job.

### 7.3 Sign (`signTransfer`) and submit (`submitTransfer`)

| Call | Params | Response (observed) |
|---|---|---|
| `sign_multisig` | `tx_data_hex`: the set as received | `tx_data_hex`: the set with one more signature; `tx_hash_list`: **present only when this was the M-th signature** — 0.1 to 0.2 s |
| `submit_multisig` | `tx_data_hex`: a fully signed set | `tx_hash_list` — 60 ms |

- The leader's `transfer` is signature 1. Pass the set from co-signer to co-signer until M.
- `sign_multisig` erases the nonces it used and stores the wallet file before returning (from source).
- In the runs the leader submitted. Afterwards `POST /get_transactions` on the node shows the
  transaction `in_pool` with the fee and key images that `transfer` reported.
- **One proposal has several valid final transactions.** With N > M, different co-signers complete
  the same proposal into transactions with **different ids** (observed). They spend the same inputs,
  so only one can be mined; submitting the second answered
  `-36 "Failed to submit multisig tx: transaction was rejected by daemon"`. Record the id that is
  actually mined, and track a payout by its inputs.

### 7.4 Change and the 10-block lock (observed)

One block after payout 1:

```json
{ "balance": 8800000000000, "unlocked_balance": 8000000000000, "blocks_to_unlock": 9,
  "multisig_import_needed": true, "per_subaddress": [ { "address_index": 0, "balance": 800000000000,
  "unlocked_balance": 0, "blocks_to_unlock": 9, "num_unspent_outputs": 1 }, … ] }
```

- The change is in `balance`, not in `unlocked_balance`, has no key image, and sits on index 0.
- A second payout from the other, already exchanged outputs worked immediately.
- Asking for more than `unlocked_balance` → `-37 "not enough unlocked money"`.
- When the change reaches 10 confirmations, `unlocked_balance` includes it, **but it is still not
  spendable** until an info exchange covers it: `transfer` → `-16 "tx not possible"`.
  `unlocked_balance` overstates what can be spent whenever `multisig_import_needed` is true.

So a change output is spendable after 10 blocks **and** one info exchange.

---

## 8. Failure cases (all observed)

| Case | Call | Answer |
|---|---|---|
| Build before any info exchange | `transfer` | `-16 "No transaction created"` |
| Build needing outputs not yet exchanged | `transfer` | `-16 "tx not possible"` |
| Build above the unlocked balance | `transfer` | `-37 "not enough unlocked money"` |
| Submit with fewer than M signatures | `submit_multisig` | `-33 "Not enough signers signed this transaction."` |
| Proposer signs its own set | `sign_multisig` | `-35 "Failed to sign multisig tx: Transaction already signed by this private key"` |
| Co-signer signs the set it just completed | `sign_multisig` | same `-35 … already signed by this private key` |
| Co-signer signs the same earlier set a second time | `sign_multisig` | `-35 "Failed to sign multisig tx: This signature was made with stale data: export fresh multisig data, which other participants must then use"` |
| Co-signer asked to sign a **replacement** that spends an output of a set it already signed | `sign_multisig` | same `-35 … stale data` |
| Second completed version of one proposal | `submit_multisig` | `-36 "Failed to submit multisig tx: transaction was rejected by daemon"` |
| Deposit with a time lock | `transfer` (`unlock_time`) | `-50 "Transaction cannot have non-zero unlock time"` |
| Integrated address plus another recipient | `transfer` | `-4 "error: multisig::signing::tx_builder_ringct_t::init"` |
| Two integrated addresses | `transfer` | `-5 "A single payment id is allowed per transaction"` |
| Deposit beyond the lookahead window | `refresh` | no error; the output is simply not there |

About replacements: the leader **can** build a second set over the same outputs (nothing marks
them as used until a set is submitted), but a co-signer that signed the first one refuses the
second. A replacement therefore needs a new info exchange first. The first set stays valid and can
still be submitted (observed), so a signer that has signed it must treat that payout as possibly
paid until one of its inputs is spent by something else.

---

## 9. Restart and persistence

By hand, with the wallets of a 2-of-3 run (`docker compose restart` / `docker kill -s KILL` on
`wallet-signer2`, RPC calls through the script's `rpc` mode):

| Event | Result |
|---|---|
| Graceful stop (SIGTERM, `docker compose restart`) | The wallet file is stored on exit. After the restart no wallet is open: `-13 "No wallet file"` until `open_wallet`. Then co-signing with the nonces exchanged before the restart worked. |
| SIGKILL right after an info exchange, no `store` | Reopened wallet looks fine (`multisig_import_needed: false`, balance right) but `sign_multisig` → `-35 … stale data`. A new exchange is needed. |
| `store`, then SIGKILL | Co-signing worked. |
| `close_wallet` + `open_wallet` between exchange and signing | Co-signing worked (in the script). |

What has to survive, and where:

| State | Kept by | Note |
|---|---|---|
| Key share, view key | `<wallet>.keys` | Written during the ceremony. Back up. |
| Outputs, key images, signing nonces | wallet cache file | Written by `store`, `close_wallet`, a graceful exit and (from source) `sign_multisig`. **Not** by `export_multisig_info` or `import_multisig_info` (by hand). |
| Transaction set in flight | the signer's own database | The wallet keeps no copy. Store the set, its `sources` keys, its `spent_key_images` and the withdrawal ids before sending it on. |
| Final transaction id | the signer's own database | Known to the last signer and to whoever submits; confirm it on chain. |
| Which withdrawal ids were signed for | the signer's own database | Tie them to the input keys of the set, not to a transaction id. |

`open_wallet` takes about 3 s and `create_wallet` 3 to 7 s on the devnet.

---

## 10. Timing (observed, devnet on one machine, sequential calls)

| Step | 2-of-3 | 3-of-5 |
|---|---|---|
| Key ceremony, whole | 4.8 s | 8.8 s |
| `make_multisig` | 0.84 s | 0.78 s |
| `exchange_multisig_keys` (avg / max) | 0.36 / 0.79 s | 0.31 / 0.91 s |
| Info exchange round, all signers (export, import, store) | 0.7 s | 2.1 to 2.8 s |
| Info exchange round, M signers | 0.4 s | 1.1 s |
| `export_multisig_info` | 40 ms | 72 ms |
| `import_multisig_info` | 0.20 s | 0.40 s |
| `transfer` (build) avg / max | 0.46 / 1.2 s | 0.52 / 1.2 s |
| `describe_transfer` | 38 ms | 48 ms |
| `sign_multisig` | 0.10 s | 0.12 s |
| `submit_multisig` | 59 ms | 64 ms |
| `refresh` | 50 ms | similar |
| `scan_tx` | 91 ms | 92 ms |
| Whole spike | 77 s | 110 s |

These are regtest numbers with a handful of outputs. Export, import and build grow with the number
of outputs in the wallet and with C(N−1, M−1). On a real network the waiting is elsewhere: about
20 minutes for 10 confirmations.

---

## 11. Where SPEC.md and the real behaviour differ

1. **Routes and the lookahead window (SPEC 2, 4.1, 5.2).** "Each signer sees the output with its own
   wallet" holds only for route indices inside the wallet's subaddress table. `registerRoute` is
   permissionless and free of charge apart from gas, each route costs every signer wallet a table entry for ever, and a
   deposit to an index the wallet does not yet cover is silently missed. The signer needs an explicit
   step that extends the wallet before a route is usable, a way to rescan a missed transaction, and
   the spec should say when the app may show a deposit address and whether registration needs a cost or a cap.
2. **Integrated addresses (SPEC 4.1 accepts 106-character addresses; 5.2 batches up to 15).** An
   integrated address cannot share a transaction with any other payout. Either refuse them or pay each alone.
3. **Transaction id (SPEC 2, 5.2, `markWithdrawalsPaid`).** The leader does not know the id when it
   builds, and one proposal can end as different ids. "Never pay twice" has to be keyed by the
   inputs of the signed set.
4. **Time locks (SPEC 5.2 "require `unlock_time == 0`").** Right, but the field is only in
   `get_transfers`; the per-output call has none.
5. **Throughput (SPEC 5.2 "prefers deposits as inputs").** The RPC cannot pick inputs; only
   `subaddr_indices` (and untested `freeze`). Every new output also needs an info exchange before it
   can be spent, on top of the 10 blocks. Self-payments to split change do work; peers must then
   accept the vault address as a recipient.
6. **RPC hygiene (SPEC 5.2 "v0.19 rejects strings").** v0.18.5.4 already rejects strings for 32-bit fields.
7. **Solvency auditor (SPEC 5.2).** `get_balance` is wrong on a signer that missed an info exchange
   and `unlocked_balance` overstates what is spendable. Both are flagged by `multisig_import_needed`.
8. **Peer protocol (SPEC 5.2).** Requests are signed, but the multisig blobs are protected only by
   the view key, which this system publishes. The channel needs encryption as well.
9. **Wallet lifecycle.** Not in the spec: `open_wallet` after every restart, `store` after every
   exchange, all signers at the same height with identical output lists.

---

## 12. Mapping to `VaultBackend` (SPEC 5.2)

| Method | Wallet RPC | Remarks |
|---|---|---|
| `getAddress` | `get_address {account_index:0}` → `address`; `is_multisig` first | Subaddress of route *i*: `create_address` up to *i*, then `get_address {address_index:[i]}`. |
| `getHeight` | `get_height` (wallet), `get_info` (node) | Act only when both agree. |
| `listIncomingOutputs` | `refresh`, `incoming_transfers`, `get_transfers {in:true}`, node `get_block_header_by_height` | Section 5. Return per output: `pubkey`, `amount`, `tx_hash`, `subaddr_index.minor`, `block_height`, block hash, `confirmations`, `unlock_time`, `unlocked`, `spent`, `key_image`. |
| `getBalance` | `get_balance {account_index:0}` | Return `multisig_import_needed` with it. Parse as `bigint`. |
| `exportSyncData` | `export_multisig_info` → `info` | Never while a set is being signed. |
| `importSyncData` | `import_multisig_info {info:[…]}`, then `store` | At least M−1 blobs from other signers. |
| `proposeTransfer(destinations)` | `transfer {destinations, account_index:0, subtract_fee_from_outputs, priority:0}` | Returns the set, `fee`, `amounts_by_dest`, `spent_key_images`. No transaction id yet. |
| `describeTransfer(txSet)` | `describe_transfer {multisig_txset}` | Section 7.2. |
| `signTransfer(txSet)` | `sign_multisig {tx_data_hex}` | Returns the new set and, if final, the id. |
| `submitTransfer(txSet)` | `submit_multisig {tx_data_hex}` | Returns the id. |
| `setup` | Section 2 | All N signers online. |

Operations the interface will also need: open the wallet (and reopen after a restart), make sure
subaddresses exist up to an index, rescan one transaction (`scan_tx`), persist (`store`), and a
readiness check (`is_multisig.ready`, heights equal, `multisig_import_needed`).

---

## 13. Not covered

- A non-coinbase time-locked deposit (this release cannot create one).
- Chain reorganisations and what they do to exchanged info and to sets in flight.
- `freeze` / `thaw`, `set_subaddress_lookahead`, `rescan_blockchain`, `transfer_split`, batches of 15, fee priorities.
- Two leaders proposing at the same time. The source warns that attempts over the same outputs
  invalidate each other; the spec's single leader per time slot avoids it.
- Restoring a signer from a backup of its wallet file, and the multisig seed (`query_key mnemonic`).
- Two outputs with the same one-time key (the "burning bug" case).
- Anything on mainnet, stagenet or testnet: regtest only.
