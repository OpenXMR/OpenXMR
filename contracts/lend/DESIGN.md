# contracts/lend — choice of base and design

Checked on 2026-11-27 against the projects' own repositories. Commits are pinned in the links; licence text is
quoted from the file at that commit. Records the licences point to outside the repository (ENS names) were not read. This is an engineering reading of the licences, not legal advice.

## 1. Candidates

| Base | Licence today (file, text) | GPL-3.0-or-later compatible | Size (Solidity, no tests) | Audits / verification | Known exploit classes | Fit for OXMR + stables, immutable, no admin |
|---|---|---|---|---|---|---|
| **Morpho Blue** [`f8631a27`](https://github.com/morpho-org/morpho-blue/tree/f8631a27a2ee76ccd63abb945014d31d9efb0aca) | `src/Morpho.sol`: `SPDX-License-Identifier: GPL-2.0-or-later`; README: "`src/Morpho.sol` is under `GPL-2.0-or-later` ... All other files are under `MIT`". [`LICENSE`](https://github.com/morpho-org/morpho-blue/blob/f8631a27a2ee76ccd63abb945014d31d9efb0aca/LICENSE) is the GPLv2 text. BUSL was removed on 2026-07-15 ([commit](https://github.com/morpho-org/morpho-blue/commit/b701ffedcfeae0149893ee9e17730867fbbb2e6d): "remove Business Source License option; retain GPL-2.0-or-later"). The [old BUSL](https://github.com/morpho-org/morpho-blue/blob/1bcfbfdfa284597ae526d082dd34bcd182d15d27/LICENSE) already said "Change Date: The earlier of (i) 2026-01-01 ... Change License: GNU General Public License v2.0 or later". | **Yes** ("or later" lets us take it under GPL-3.0; MIT is compatible) | 1 contract, 557 lines; 1 443 with libraries and interfaces | [10 reports](https://github.com/morpho-org/morpho-blue/tree/f8631a27a2ee76ccd63abb945014d31d9efb0aca/audits) (OpenZeppelin, Cantina, Spearbit, ABDK, Certora, Blackthorn); [Certora specs](https://github.com/morpho-org/morpho-blue/tree/f8631a27a2ee76ccd63abb945014d31d9efb0aca/certora) for accounting, health, liveness, reentrancy | No loss of the core contract found (not an exhaustive search). Share accounting uses virtual shares and never reads its token balance, so donation / empty-market attacks do not apply (tested here) | **Best.** One isolated market per (loan token, collateral, oracle, rate model, LLTV); a bad oracle can only drain the markets that use it; no proxy; owner cannot touch funds or existing markets (section 3) |
| Aave v3.0.x [`782f5191`](https://github.com/aave/aave-v3-core/blob/782f51917056a53a2c228701058a6c3fb233684a/LICENSE.md) | BUSL-1.1, "Change Date: The earlier of 27 January 2023 or a date specified at v3-license-date.aave.eth", "Change License: MIT" — so MIT now (file headers still say BUSL-1.1; 3 files AGPL-3.0) | Yes (old 3.0 line only) | 77 files, 13 400 lines | Audited and formally verified per upstream (not re-checked here) | Empty-market rounding on Aave-style forks ([Radiant](https://rekt.news/radiant-capital-rekt)); needs seeded markets | Poor. Proxies everywhere, an admin (ACL, configurator) that sets every risk parameter and can upgrade, shared pool: one bad oracle endangers every asset |
| Aave v3.7 [`8305565a`](https://github.com/aave-dao/aave-v3-origin/blob/8305565ae342f1773c42cd2e4593f175fe5968a0/LICENSE) | BUSL-1.1, "Change Date: The earlier of: 2027-03-06 ..."; use grant excludes anything "competitive to Aave" | **No** | larger | not checked | as above | Not available |
| Compound v2 [`a3214f67`](https://github.com/compound-finance/compound-protocol/blob/a3214f67b73310d547e00fc578e8355911c9d376/LICENSE) | BSD-3-Clause | Yes | 37 files, 9 900 lines | Old audits, long history | **Empty-market donation + rounding**: [Hundred](https://rekt.news/hundred-rekt2), [Onyx](https://rekt.news/onyx-protocol-rekt), [Sonne](https://rekt.news/sonne-finance-rekt); share price is `balance / supply` | Poor. Admin-run comptroller behind a proxy, shared pool, the exploit class above on every new market |
| Compound III [`f766f515`](https://github.com/compound-finance/comet/blob/f766f51583c23acc33b2a7824654ef2029a96804/LICENSE) | BUSL-1.1, "Change Date: The earlier of 2025-12-31 or a date specified at v3-change-date.compound-community-licenses.eth", "Change License: GNU General Public License v2.0 or later" — passed, so GPL-2.0-or-later by its own terms; files still labelled BUSL-1.1 | Probably yes (not relabelled upstream: some uncertainty) | 109 files, 10 100 lines | Audited per upstream (not re-checked here) | No core loss found; relies on governance and reserves | Medium. One base asset per deployment (three deployments), but designed around a governor that changes every parameter through a proxy, and reserves that absorb bad debt |
| Euler Vault Kit [`93a1de49`](https://github.com/euler-xyz/euler-vault-kit/blob/93a1de491531e54cbbcf0e5c8cacfe558f924867/LICENSE) | BUSL-1.1, "Additional Use Grant: None", "Change Date: 2029-04-24" | **No** | — | not checked | Euler v1 was drained through a [donation function](https://rekt.news/euler-rekt) | Not available |
| Ajna [`0f59e780`](https://github.com/ajna-finance/ajna-core/blob/0f59e78031af76d62ad575c18405eb325b28849f/LICENSE) | BUSL-1.1 text **without parameters** (no change date in the file) | **Cannot be established** | — | not checked | — | Interesting (needs no oracle at all) but lenders must pick price buckets: not "like Aave" |

Oracle manipulation with thin collateral is not a property of any base: it is what happened to
[Mango](https://www.cftc.gov/PressRoom/PressReleases/8647-23) and it applies to all of them. The base only
decides how far the damage spreads. Pooled designs (Aave, Compound v2) lose every asset; isolated markets lose
the markets that use the bad oracle.

## 2. Decision

**Morpho Blue, vendored unchanged** at commit `f8631a27a2ee76ccd63abb945014d31d9efb0aca` (19 files, byte-identical,
see `CHANGES.md`). The licence allows it without doubt, it is about 20 times smaller than the alternatives, it is the
only candidate with no admin power over funds and no proxy, and its share accounting removes the empty-market
attack class by construction. The compiled contract is the same bytecode that runs on Ethereum mainnet
(`CHANGES.md`). No new financial maths was written: our code is a multiplication (oracle adapter), a two-line
interpolation (rate model), a router and a read-only lens.

## 3. Design

- One market per loan token (DAI, USDC, USDT), collateral OXMR, same rate model, same LLTV. A market's five
  parameters are its identity (`id = keccak256(loanToken, collateralToken, oracle, irm, lltv)`) and can never change.
- **`OracleAdapter`** (one per loan token): `price = p * 10^(18 + loanDecimals - 12)` where `p` is this repo's
  `IPriceOracle` answer. Exact for any decimals between 6 and 18. Reverts when the source is invalid, zero or
  above 1e9 USD: borrowing, withdrawing collateral that backs debt and liquidating then stop; supplying,
  withdrawing, repaying and adding collateral never read the oracle.
- **`KinkIrm`**: `base -> rateAtKink` linearly up to the kink, `rateAtKink -> rateAtFull` above it. Constructor
  arguments inside hard-coded bounds; stateless; cannot revert.
- **`LendRouter`**: one-transaction flows with permit, always for the caller. **`LendLens`**: views for the app.

### What does not match the owner's numbers one to one (decisions needed)

1. **Morpho has one limit per market, not two.** `lltv` is the liquidation threshold (66.7%). Directly on Morpho a
   user may borrow right up to it. The owner's 50% borrow limit is enforced by `LendRouter` (and shown by the
   lens), which is what the web app uses; it is a protection for app users, not a protocol rule. Enforcing it in
   the market would mean changing `Morpho.sol` and losing "identical to the audited, deployed code".
2. **The liquidation bonus is a formula of the base**, `min(15%, 1 / (1 - 0.3 * (1 - LLTV)) - 1)`: 11.1% at 66.7%.
   There is no close factor: a liquidatable position can be liquidated completely in one call.
3. **No supply or borrow caps exist in the base** (upstream puts them in separate vault contracts). With a
   manipulable TWAP as the price source this is the main open risk: nothing but the size of the market limits
   what an oracle attack can take (`test_oraclePump_losesSupplierFundsUpToTheMarketLiquidity`).
4. **Bad debt is socialised at once**: when a liquidation takes the last collateral, the remaining debt is
   subtracted from the market's supply and every supplier loses pro rata. No reserve, no insurance fund.

### The 1 USD assumption

The adapter treats one whole loan token as exactly 1 USD. With the pool TWAP (OXMR/DAI) as source, "USD" really
means DAI: the DAI market needs no assumption; the USDC and USDT markets assume USDC = USDT = DAI.
Consequence: if a loan token falls below 1 USD, debts in it are overstated, borrowers get slightly less credit
and suppliers stay safe (they are repaid in the depegged token anyway). If it rises above 1 USD, debts are
understated and the real safety margin is smaller than 33%. Alternative, not built: divide by a Chainlink
loan-token/USD feed with a staleness check (the feeds exist on Ethereum); it removes the assumption and adds a
second oracle whose failure freezes borrowing and liquidation. OUSD as a loan token would work mechanically
(18 decimals) but assumes that an experimental stablecoin backed by the same collateral is worth 1 USD: not
recommended.

### Owner role of the base

`owner` can: enable further rate models and LLTVs (never disable), switch a market's fee on (0 to 25% of the
interest, default 0, paid as supply shares to `feeRecipient`), set `feeRecipient`, hand the role on, or give it
up by setting the zero address. It cannot move funds, pause, upgrade, or change the oracle, rate model or LLTV
of an existing market. Plan: the deployer creates the markets and passes the role to the governance timelock
(or to the zero address if no fee is ever wanted).
