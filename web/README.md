# web: OPEN XMR PriFi web app (working title)

Static React + TypeScript app (Vite, wagmi, viem, TanStack Query, wouter). All chain data and
addresses come from `/config.json` at run time; nothing is compiled in. No analytics, no
external fonts or scripts: the only network calls go to the configured RPC URL.
Licence: GPL-3.0-or-later.

Pages: **Swap** (incl. XMR in / XMR out), **Pools**, **Bridge** (deposit, withdraw), **Orders**, **Vote**,
**Borrow** (OUSD positions, PSM), **Lend** (supply DAI/USDC/USDT, borrow them against OXMR; testnet only), **Stats**,
and **Devnet** tools (only when `config.devnet` is set). With a phase-1 configuration (only `bridge`, `oxmr`, `factory`,
`router`, `weth`) the navigation shows exactly Swap, Pools, Bridge and Stats (tested in `e2e/smoke.spec.ts`).
A page is shown only when the contract keys it needs are in the config (see `src/pages/registry.ts`).
The project's pool factory is gated: Pools lists existing pools only; new pools come from a governance
proposal on the Vote page.

## Commands (run inside `web/`)

| Command | What it does |
|---|---|
| `npm install` | install dependencies (only inside `web/`) |
| `npm run dev` | Vite dev server on port 5173 (needs `public/config.json`, see below) |
| `npm run dev:chain` | private Anvil (8555) + the project's real contracts (`contracts/*/out`) + mock signer APIs (7301-7303) and mock devtools (7300), chosen to avoid the shared devnet ports; writes `public/config.json`; runs until Ctrl+C |
| `npm run build` | static build into `dist/` |
| `npm run typecheck` | `tsc` for the app and for tests/dev scripts |
| `npm run lint` | oxlint (type-aware, warnings are errors) |
| `npm test` | unit tests (vitest, files run one after the other); the on-chain tests start their own Anvil on a free port |
| `npm run test:e2e` | everything from nothing on free ports: Anvil, deploy, mock APIs, build, `vite preview` with the production CSP, Playwright (Chromium), then stops all processes. With `E2E_SCREENSHOTS=1` the Lend test also rewrites `docs/screens/lend-*.png` |

Anvil must be reachable: it is looked up at `~/.foundry/bin/anvil` or in `ANVIL_BIN`.
`dev:chain` uses ports 8555, 7301-7303 and 7300; tests use free ports; port 8545 is never touched.
The first e2e run needs the Playwright browser: `npx playwright install chromium-headless-shell`.

## Configuration: `/config.json`

Served next to `index.html`; fetched with `cache: no-store` at start and validated
(`src/config/schema.ts`). If it is missing or malformed the app shows a full-page error that
lists every problem and does nothing else. `public/config.example.json` is a template.

```json
{
  "chain": { "id": 31337, "name": "Local devnet", "rpcUrl": "http://localhost:8545", "explorerUrl": null, "nativeSymbol": "ETH" },
  "monero": { "network": 0, "confirmations": 10 },
  "contracts": { "factory": "0x…", "router": "0x…", "weth": "0x…", "oxmr": "0x…", "bridge": null },
  "tokens": [ { "symbol": "OXMR", "name": "Open Monero", "address": "0x…", "decimals": 12, "freezable": false, "role": "oxmr" } ],
  "signerApis": [],
  "depositSwap": { "keeper": null },
  "devnet": null
}
```

Optional entries: `contracts.timelockGuardian` is the address of the cancel-only guardian of the governance
timelock (the Vote page names it; it is an address in the same map, not a contract the app calls).
`depositSwap.keeper` is the keeper address the app names in new "XMR in" intents; `null` or an absent
`depositSwap` means no keeper (the zero address goes into the intent and only the beneficiary has the head start).

Pools without OXMR and the lending market (all optional; absent means none):

```json
{
  "contracts": { "morpho": "0x…", "lendIrm": "0x…", "lendRouter": "0x…", "lendLens": "0x…" },
  "pools": [ { "tokenA": "OUSD", "tokenB": "DAI", "pair": "0x…" } ],
  "lend": { "markets": [ { "loanToken": "DAI", "id": "0x<32 bytes>", "oracle": "0x…" } ] }
}
```

- `pools`: pools that do not contain OXMR (the app finds the OXMR pools itself through the factory). `tokenA` and
  `tokenB` are symbols from `tokens`; the two must differ and a pair may be listed once.
- `lend.markets`: the lending markets the app shows, and it shows no others (anybody can create markets in the same
  market contract). `loanToken` is a symbol from `tokens`, `id` the market id; one market per loan token. A market
  whose on-chain loan token or collateral is not the configured token / OXMR is left out.
- The Lend page exists only when `contracts.morpho`, `lendRouter` and `lendLens` are set and `lend.markets` is not empty.

Rules enforced: exactly one token with `role: "oxmr"`; at most one `weth`; token symbols and
addresses unique; `contracts.oxmr` / `contracts.weth`, when present, equal the role token's
address; contract keys may be absent or `null`; unknown contract keys are kept (later pages
use them). Swap and Pools appear only when `contracts.factory` and `contracts.router` are set.
The token with role `weth` also yields a native-coin entry (named by `chain.nativeSymbol`) in
the pickers; the router's ETH functions are used when it is chosen.

`devnet` must be `null` on public networks. When it is set, the connect dialog also lists the
**local test wallets**: one per entry of `devnet.testKeys`, signing in the page, always labelled
"TEST WALLET". The connector cannot be created without `config.devnet` (`src/wallet/testWallet.ts`,
tested in `testWallet.test.ts`).

## Layout

```
src/config/   schema + loader for config.json, React context
src/lib/      units (parse/format bigint amounts), amm (v2 maths), swap, liquidity (pure, tested)
src/chain/    token model, reads, polling hooks, transaction flow (approvals, states, revert reasons)
src/wallet/   wagmi config from the runtime config, local test wallet connector
src/pages/    registry.ts + one file per page
src/ui/       shell pieces: wallet, dialog, form controls, page layout (summary band, figures, meters, confirmation
              segments), token marks (original inline SVG), icons, theme
src/abi/      ABIs, generated by `node dev/gen-abis.ts` from the build output (incl. Morpho, LendRouter, LendLens)
dev/          development only, never imported by src/: chain, deploy script, e2e runner
e2e/          Playwright smoke test
nginx/        nginx template with the security headers
```

### Adding a page

Add one entry to `src/pages/registry.ts` (`path`, `label`, `component`, and `available(config)`
that checks the contract addresses it needs). Navigation and routes are generated from that list.

## Numbers

Amounts are `bigint` base units everywhere. `src/lib/units.ts` parses strictly (never rounds
user input) and formats with an explicit rounding direction (down for what you receive, up for
what you pay); `src/lib/amm.ts` mirrors `UniswapV2Library`/`Pair` and is tested against a real
router on Anvil, including multi-hop, ETH variants, the protocol fee switch and a token whose
`approve`/`transfer` return nothing. ERC-20 `approve` is declared without outputs for that reason.

## Docker and Content-Security-Policy

```
docker build --build-context xmrutils=../packages/xmr-utils -t xmrdex-web web
docker run --rm -p 8080:8080 -e CSP_CONNECT_SRC="https://rpc.example.org" \
  -v "$PWD/config.json:/usr/share/nginx/html/config.json:ro" xmrdex-web
```

nginx serves `dist/` on port 8080 with security headers (`nginx/default.conf.template`):
CSP `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' $CSP_CONNECT_SRC; …`
(no inline scripts or styles, no external script/style/font sources), `X-Content-Type-Options`,
`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, COOP/CORP.

**`connect-src` is set per deployment** through the environment variable `CSP_CONNECT_SRC`: a
space-separated list of the origins the app may call, which must include the `chain.rpcUrl`
origin from `config.json` and, later, the `signerApis` and `devnet.toolsUrl` origins
(for example `CSP_CONNECT_SRC="https://rpc.example.org https://signer1.example.org"`). If it is
empty the app can only call its own origin. The browser blocks any other request, so a
wrong value shows up as "failed to fetch" errors in the console. `config.json` is mounted, never
baked into the image. Terminate TLS in front of the container and add `Strict-Transport-Security`
there.

## Round two: signer and devtools APIs, XMR flows

The app talks to the signers' public API (SPEC 5.2) and the devtools API (SPEC 5.4) only through
`src/api/*`, which validates every response (`ApiShapeError` on any unexpected shape). The SPEC does not fix
the JSON shapes, so these are what the app expects (the mock in `dev/mock-apis.ts` implements them; the real
signer must match or the client validators change). Amounts are decimal strings of base units (piconero).

| Call | Response |
|---|---|
| `GET /v1/status` | `{ signer, epoch, moneroHeight, evmBlock, synced }` |
| `GET /v1/deposits?route=N` | `{ route, deposits: [{ outPubKey, txid, amount, confirmations, state: seen|confirming|attested|minted|rejected, reason? }] }` |
| `GET /v1/withdrawals/:id` | `{ id, status: unknown|pending|paid|refunded, xmrTxid? }` |
| `GET /v1/reserves` | `{ height, vaultBalance, supply, pendingWithdrawals, outputs: [{ outputKey, amount, height, spent?: { keyImage, txid } }] }` |
| `GET /v1/routes/:index` | `{ route, ready }` (unsigned; the app does not base readiness on it) |
| `GET /v1/signed/routes/:index` | `{ route, answers: [{ signer, payload, signature }] }` |
| `GET /v1/signed/reserves` | `{ answers: [{ signer, payload, signature }] }`; HTTP 503 `{ error }` while the signer has nothing to say yet |
| `POST /v1/routes {recipient}` | `{ txHash }` |
| `POST /v1/rescan {txid}` | `{ accepted }` |
| devtools `POST /faucet/evm`, `/faucet/xmr`, `/mine`, `/bootstrap` | `{ ok, message? }`; `GET /status` -> `{ ok, moneroHeight? }` |

### Signed answers

Not every signer has a public address: a signer API may hand out, next to its own answer, the answers of signers it
relays. So the app counts **signed answers of distinct on-chain signers**, never reachable URLs. It asks every URL in
`signerApis`, puts all answers together and verifies each one (`verifyAnswers` in `src/api/signer.ts`; the constants
are in `SIGNED_ANSWER` there).

- `signer`: `0x` + 40 hex. `signature`: `0x` + 130 hex, an EIP-191 `personal_sign` signature (`r || s || v`) by the
  signer's EVM key over the UTF-8 text `"xmrdex-signed-answer v1\n" + payload`.
- `payload` is JSON **text**; the signature is checked over exactly these characters, then the text is parsed:
  `{"v":1,"chainId":31337,"bridge":"0x…","kind":"route","issuedAt":1700000000,"body":{"route":3,"registered":true,"covered":true,"ready":true}}`
- For reserves `kind` is `"reserves"` and `body` is `{ height, vaultBalance, unlockedBalance, supply, pendingWithdrawals,
  queuedMints, inFlight, attestedNotMinted, trusted, solvent: true|false|null, updatedAt (unix ms),
  ledger: { verifiedIn, signedOut, available } }` (amounts as decimal strings, no output list).

An answer counts only if all of this holds: `v` is 1; `chainId` and `bridge` are the app's (the address compared without
regard to letter case); `kind` is the one asked for; a route answer is about the route asked for; `issuedAt` (unix
seconds) is at most 120 s in the past and at most 30 s in the future of the local clock; the address recovered from the
signature equals `signer` and is in the bridge's current `getSigners()`. One answer per signer is counted, the newest
valid one. Anything else is ignored, never an error.

- **A route is ready** when the number of distinct on-chain signers with a valid answer whose `body.ready` is `true` is
  at least the bridge's `threshold`. With 2 of 3 and one key kept offline, two answers through one URL are enough.
- **Stats, reserves**: one row per signer with a valid reserves answer, shown by its address. The vault figure is shown
  when at least `threshold` signers report it and they all report the same; "Reported by N of M signers" has M = the
  number of on-chain signers. A URL that cannot be reached or answers with an error keeps its own row with the reason.

Behaviour worth knowing:
- The deposit address is derived in the browser (`@xmrdex/xmr-utils`, account 0, index = route) from `vaultSpendPub` and
  `vaultViewPriv` read from the bridge, and shown (with a locally drawn QR code) only when at least `threshold` signers
  say in a signed answer that the route is ready (see above). Status shown to the user is cross-checked with
  `Minted`/`MintQueued` events; the chain wins.
- **XMR in** creates a `DepositSwapper` intent (rate = the quote's worst case after slippage), then shows the deposit
  screen and the outcome (swapped, waiting, or claim the OXMR). **XMR out** is one guided flow: swap to OXMR, then
  `requestWithdrawal` for exactly the OXMR received. The XMR-in rules (`src/lib/intent.ts`, `src/pages/xmrSwap.tsx`):
  - **One address, one deposit, 24 hours.** The intent is created with `validUntil` = the latest block's timestamp +
    `INTENT_VALID_SECONDS` (24 h; the contract allows at most 7 days) and `keeper` = `depositSwap.keeper`. The
    confirmation dialog and the intent screen say that the address is for one deposit only and show the expiry
    (chain time, not the computer's clock). Once OXMR has arrived for the route, or the intent has expired, the
    address is taken off the screen with "do not send XMR to this address any more".
  - **Who can run the swap.** For the contract's `headStart` seconds only the beneficiary and the named keeper may
    call `execute`; anybody else can from `publicExecutionTime(route)` on (after somebody called `notice`). The
    screen says which of these holds. The beneficiary's "Run the swap now" calls `execute`.
  - **After the expiry** nobody can run the intent at its old rate. A deposit that arrives late waits for the
    beneficiary, who gets "Swap at today's price" (`executeAsBeneficiary(route, minAmountOut)` with a minimum from
    the pool's reserves now and the slippage setting) and "Claim my OXMR instead" (`withdrawUnswapped`, always).
  - **Only real intents get an address.** Anybody can register a bridge route whose recipient is the swap
    contract without creating an intent; OXMR minted to such a route is locked for ever. The app therefore shows
    a swap deposit address only for a route for which the configured swapper emitted `IntentCreated` with that
    `routeIndex` AND `intents(route).beneficiary` is non-zero (`isIntentRoute`, unit-tested). **Never send XMR to
    an address the app did not derive from an intent.**
- **Swap routing.** A swap takes the shortest path over the known pools: OXMR paired with every token that has an OXMR
  pool, plus `config.pools` (`findRoute` in `src/chain/tokens.ts`, at most 3 pools). So OUSD to DAI is direct,
  OUSD to OXMR goes OUSD → DAI → OXMR, and every pair that only has OXMR pools is routed as before (direct, or through
  OXMR). When the known pools give no path the old rule is used so that the page can say "No pool for this pair".
  Limit orders and XMR in keep their own rule (a pool with OXMR). The Pools page lists `config.pools` after the OXMR
  pools, with the same add and remove panels.
- **Lend** (`src/pages/LendPage.tsx`, maths in `src/lib/lend.ts`). Reads go through `LendLens` (`getMarkets(ids)`,
  `getPositions(ids, user, router)`: interest included). The band shows what is supplied and borrowed in the configured
  markets (a loan token taken as 1 USD), the XMR price the market uses and whether it is valid, and the borrow limit
  and liquidation limit read from the lens. One row per market; "Open" shows the position (health factor, liquidation
  price, the same meter as on Borrow) and four actions, each with a "What happens" block before signing:
  - Supply: an approval for the router if needed, then `router.supply(marketParams, assets, noPermit)`.
  - Withdraw: `morpho.withdraw(marketParams, assets, 0, user, user)`; "Max" withdraws by shares
    (`withdraw(marketParams, 0, supplyShares, user, user)`) so that the interest up to that block comes out too.
  - Lock and borrow: an OXMR approval if needed, the **one-time authorisation** `morpho.setAuthorization(router, true)`
    as its own step when the lens reports `routerAuthorized == false` and something is borrowed, then
    `router.supplyCollateralAndBorrow(...)`. "Max" is the borrow limit less a thousandth (interest accrues every second).
  - Repay and unlock: a loan-token approval (for the whole debt: the debt plus a thousandth; the router takes exactly
    the debt), the authorisation step if OXMR is unlocked and it is still missing, then
    `router.repayAndWithdrawCollateral(...)` with `type(uint256).max` for "all".
  The 50% borrow limit is the router's; the market itself liquidates above 66.7%. The risk notice on the page says
  what `contracts/lend/README.md` asks for: experimental and testnet only, bad debt falls on the suppliers of that
  market at once and pro rata, the price comes from one pool's average and can be manipulated, a liquidation costs
  about 11% and can take the whole position, supplied tokens can be unavailable while lent out, USDC and USDT can be
  frozen.
- **Vote.** Every proposal the app builds ends with OpenZeppelin's `#proposer=0x<account>` suffix (`withProposer`
  in `src/lib/governance.ts`); the governor refuses a description without the caller's own address, so a copy of
  somebody's proposal cannot be submitted and cancelled by anybody else. The list shows the text without the suffix
  and the proposer. The page shows the quorum as the larger of the share of staked votes and the governor's fixed
  minimum (`quorumFloor()`), the votes needed to propose next to the user's votes (the button is disabled with the
  reason when they are too few), and names the guardian when `contracts.timelockGuardian` is set.
- Event history (routes, proposals, orders, swaps for volume) is read with `getContractEvents` from `chain.startBlock` of
  `config.json` (the deployment's first block, written by the deployer) to the latest block, in windows of
  `chain.logChunk` blocks (default 2,000; a window the RPC refuses as too large is read again in halves). Public RPCs
  refuse one query over the whole chain. Long histories mean many requests; an indexer would be the next step.
- Stats: volume and fees are counted from `Swap` events over the last 24 h, or since the chain started when it is younger.
- OUSD debt grows with interest (3% a year at the start; the page reads `borrowRatePerYear`). The Borrow page shows
  the rate, the loan to value in use and its maximum, the liquidation threshold, the health factor (the engine's own
  formula, `lib/cdp.ts` `healthFactorE18`) and the liquidation price. Repaying a whole position needs more OUSD than
  was borrowed; the page says so and points to the PSM. "Repay everything" (Max, or an amount at or above the debt)
  sends `type(uint256).max`, so the engine takes the debt of the block the transaction lands in and nothing is
  left over; the wallet must hold the debt shown plus one hour of interest at the engine's highest rate (20% a
  year), and the unused part stays in the wallet.

### Development stack

`dev/deploy.ts` deploys the real artifacts: gated factory (pair creator handed to the timelock), router, WETH9, mock tokens,
bridge (test signers = Anvil accounts 5-7, 2 of 3; dummy vault keys from the `xmr-utils` test vector), periphery,
governance (1 min delay, 5 min period, 4% quorum with a floor of 1 vote, proposal threshold 0.000001 votes, 1 min timelock;
wired in the order of `contracts/gov/test/utils/GovDeployer.sol`: half of the seeding account's OXMR/DAI pool tokens are
staked and self-delegated before the governor gets its roles; cancel-only guardian = Anvil account 8), deposit swapper with a
120 s head start and Anvil account 4 as the keeper named in intents (`depositSwap.keeper`), an OUSD/DAI pool (created
before the factory goes to the timelock, seeded with OUSD from the peg module; the left-over OUSD goes to test account 3),
the lending market (Morpho from its artifact, rate model 1% / 7% at 80% / 100%, LLTV 66.7%, a DAI, a USDC and a USDT market
on the dev oracle, router and lens at 50%, owner = timelock, 20,000 DAI supplied by test account 3), TWAP oracle (10 min period, bootstrapped with Anvil time
travel), OUSD, CDP engine and PSM. OXMR is minted by signing EIP-712 `Mint` messages (`dev/bridge-signing.ts`). The WETH
pool is left uncreated so the governance flow has something to create. `dev/mock-apis.ts` also offers `/_mock/*` control calls
(inject deposits, mint, pay a withdrawal, move time, skew a signer's reserves) used by the e2e test. The mock signer APIs
sign their `/v1/signed/*` answers with the test signers' keys. `DEV_ONE_SIGNER_API=1 npm run dev:chain` configures only
one signer API (7301), which relays the second signer's answers while the third never answers.
