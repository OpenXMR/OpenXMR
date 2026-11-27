# Security review: `LpVotes`, `PoolGovernor` and the timelock wiring

Independent review of `src/LpVotes.sol`, `src/PoolGovernor.sol`, `src/interfaces/`, the wiring helper
`test/utils/GovDeployer.sol` and the real deployment sequence in `contracts/deploy/src/core.ts` and `stable.ts`,
against `SPEC.md` sections 1, 2, 4.2 and 4.4. The reviewer did not write the code. The periphery and the AMM diff
are in `contracts/periphery/REVIEW.md`.

What was done:

- Every line of both contracts was read before the author's `README.md` and `SECURITY.md`; the OpenZeppelin
  5.6.1 code paths they rely on (`Votes`, `Governor.propose/cancel`, `GovernorTimelockControl` salt,
  `TimelockController` roles) were checked against the installed sources.
- Everything the timelock can call after deployment was listed from the deploy scripts and the owned contracts
  (section 3).
- `forge test` before any review file existed: 153 tests in 7 suites, all pass (the real-AMM suite ran, not
  skipped).
- 4 proof-of-concept tests were added in `test/review/ReviewPoC.t.sol`. All of them PASS against the unmodified
  sources: a passing test means the behaviour it asserts exists. After adding them: 157 tests, all pass.

## 1. Verdict

- `LpVotes`: the staking accounting is correct. Units are recorded per (staker, pair), unstake removes
  `ceil(units * k / amount)` and all units on a full exit, `_votingUnits` always equals the sum of a staker's
  records, so no underflow can lock LP tokens, no ordering of stake / weight change / resync yields more units
  than `amount * currentWeight` (or the weight at the time of staking), and nobody can move another staker's
  tokens. The design flaw is that a weight cut or de-listing never removes existing units (G-2).
- `PoolGovernor`: plain OpenZeppelin, correctly composed; snapshots stop flash-loan votes. The governance system
  as deployed is not safe to put in charge of the timelock: one LP wei captures it at launch, nobody can veto a
  passed proposal (G-1), equal default weights give one pool's LPs a million times the votes per dollar (G-4),
  and the app's pool proposals can be censored by anyone (G-3).

The timelock reaches users' OXMR through `CdpEngine.proposeOracle` (section 3); this is what turns governance
capture into a theft path for real XMR.

## 2. Findings

Counts: Critical 0, High 1, Medium 3, Low 1, Informational 2.

| ID | Severity | Title | Location | Scenario | Fix | Proof of concept |
|---|---|---|---|---|---|---|
| G-1 | High | Governance is captured with one LP wei at launch (and with 4% plus a majority of turnout later); the capture is permanent and nobody can veto it | Deployment: `contracts/deploy/src/core.ts` L103-125 (nothing staked; `proposalThreshold` 0; quorum 4%; delays 60 s / 300 s / 60 s); `GovernorVotesQuorumFraction` (quorum relative to staked units only); `TimelockController` with the governor as only proposer and only canceller | Right after deployment the staked supply is 0. The attacker adds a little liquidity, stakes 1 wei of LP (1 unit = 100% of the supply), proposes `timelock.grantRole(PROPOSER_ROLE, attacker)` plus `factory.setPairCreator(attacker)`, votes, queues, executes: 7 minutes on devnet values. An honest LP who stakes 1e24 LP after the snapshot cannot vote, `governor.cancel` is only for the proposer while Pending, `timelock.cancel` is only for the governor. Afterwards the attacker schedules timelock calls directly and revokes the governor's roles, so LP voting can never undo it. Then: `CdpEngine.proposeOracle(evil)` and two days later `executeOracle` (section 3): a price near 0 makes every CDP liquidatable and `liquidate` hands over all OXMR collateral for the fake-price value (L332-342); a high price lets the attacker borrow OUSD up to the ceiling and sell it to the PSM for DAI. The same holds after launch for any holder of 4% of staked units when turnout is low, within the voting period. | (1) Stake at deployment: the deploy script stakes the initial LP of the launch pools in `LpVotes` (or a fixed bootstrap stake delegated to a known multisig) before the governor gets its roles. (2) Absolute quorum floor: override `quorum()` to `max(fraction, MIN_QUORUM_UNITS)`. (3) A guardian (a multisig of the signers) with `CANCELLER_ROLE` on the timelock, which can only cancel. (4) Mainnet delays in days: timelock at least 2 days, voting delay 1 day, period 3-5 days. (5) Give `CdpEngine` oracle changes an extra veto by the guardian. | `test_poc_G1_oneLpWeiCapturesTheTimelockAtLaunch` (PASS; mallory voting units: 1; alice's 1e24 LP stake could not stop it; asserts mallory is proposer and pairCreator and the governor lost its proposer role) |
| G-2 | Medium | De-listing or down-rating a pair does not remove its votes; a listed self-mintable token gives unbounded, irremovable votes | `setPair` L138-140 / `_setPair` L180-186 (no effect on existing stakes), `resync` L120-135 (only the caller's own stake) | Any listing mistake is permanent. Governance lists a token the attacker can mint (a "pair" is any contract with code, L181) at `MAX_WEIGHT`; the attacker stakes 1e30 of it: 1e48 units. Governance then sets the token's weight to 0 and also de-lists OXMR/WBTC: the attacker keeps 1e48 units (more than 1e20 times all other votes), Bob keeps his 2,500e18 units of the de-listed pair, and a proposal the two honest LPs vote against succeeds. The same applies, less dramatically, to every honest weight cut: stakers simply never resync. The author documents the behaviour as a spec reading; it removes the only remedy governance has. | Make `resync(staker, pair)` callable by anyone for any staker (units become `amount * currentWeight / 1e18`, up or down). This gives nobody discretion: it only applies the weight governance voted for. Also restrict `setPair` to pairs of the factory (`factory.getPair(token0, token1) == pair`) so that a non-pair can never be listed. | `test_poc_G2_delistingDoesNotRemoveVotes_selfMintableListingIsPermanent` (PASS; mallory units after de-listing 1e48 of total 1.0000000000000000000000000035e48) |
| G-3 | Medium | Anybody can censor a pool proposal of the app for ever by proposing it first and cancelling it | `web/src/lib/governance.ts` `poolProposal` (fixed description, no proposer suffix); OpenZeppelin `Governor.propose` (id = hash without proposer), `cancel` (proposer, while Pending) | The app builds "Create the OXMR/USDC pool (0x...)" with fixed targets and calldata. With threshold 0 an address with no votes front-runs the honest `propose` with identical arguments, then cancels while Pending. The id is used; the honest `propose` reverts with `GovernorUnexpectedProposalState`, and so does every later attempt from the app for that token. A griefer can pre-burn the ids of all likely tokens in advance for the cost of gas. | App: append `#proposer=<account>` to every description (OpenZeppelin then rejects anyone else, checked in the PoC). Contract: override `_isValidDescriptionForProposer` to require the suffix, so no client can forget it. A non-zero proposal threshold raises the cost but does not stop it. | `test_poc_G3_frontRunAndCancelBlocksAPoolProposalForever` (PASS) |
| G-4 | Medium | Equal default weights give OXMR/DAI LPs about a million times the votes per dollar of OXMR/USDC LPs | `contracts/deploy/src/env.ts` L305 (`VOTE_WEIGHTS` default 1e18 for every launch pair); `LpVotes.stake` L80 | A v2 LP unit is `sqrt(raw0 * raw1)`, so its dollar value depends on both tokens' decimals and prices. Same 300 USD (1 XMR + 150 USD) in each pool at weight 1e18: OXMR/USDC gives 12,247,448,713 units, OXMR/DAI gives 12,247,448,713,915,890 (10^6 times). By the same formula OXMR/WBTC (8 decimals) is about 3*10^7 times below OXMR/DAI. With the defaults the OXMR/DAI LPs are the whole electorate; anyone who wants votes buys the cheapest LP per unit. | Compute launch weights from the pools at deployment so that one unit of voting power costs the same in every pool: `weight_p = 1e18 * valuePerLp(reference) / valuePerLp(p)`, with `valuePerLp = 2 * reserveOXMR * priceOXMR / totalSupply`; refuse to deploy without explicit `VOTE_WEIGHTS` on public chains; re-rate through governance (needs G-2's fix to take effect). | `test_poc_G4_equalWeightsGiveOxmrDaiLpMillionsOfTimesTheVotesPerDollar` (PASS; logs 12247448713 vs 12247448713915890) |
| G-5 | Low | Proposal threshold 0 | `core.ts` L111, env default `GOV_PROPOSAL_THRESHOLD` 0 | Anyone can create proposals; combined with G-3 that is a censorship tool, otherwise spam in the app's list. Known to the author. | Non-zero threshold on public chains (with G-1's bootstrap stake so that honest users can reach it). | covered by G-3 |
| G-6 | Informational | Snapshot second and timestamp clock | `Governor` snapshot = propose time + `votingDelay` | Checked: a stake in the snapshot second counts but voting opens one second later, so a flash loan (repaid in the same transaction) has no votes; same-second stake and propose fails (threshold read at `clock - 1`). On a chain where several blocks share a timestamp the snapshot second spans several blocks; still no flash loan. Correct as built. With `votingDelay` 60 s, an attacker needs real capital for about 6 minutes, which is cheap: the delay protects against flash loans, not against borrowed LP. | Mainnet voting delay of at least a day. | author's tests `test_vote_*` |
| G-7 | Informational | Quorum counts stale and undelegated units | `GovernorVotesQuorumFraction` | Units of de-listed pairs (G-2) and units delegated to `address(0)` raise the quorum without being able to vote. Known to the author; it makes honest quorum harder, never easier. | Fixed by G-2's fix for the stale part. | none |

## 3. What the timelock controls after deployment

From `core.ts` and `stable.ts`. `TimelockController(delay, proposers [], executors [0], admin deployer)`; the
governor gets `PROPOSER_ROLE` and `CANCELLER_ROLE`; the deployer renounces `DEFAULT_ADMIN_ROLE`, so the timelock
administers itself. The deployer keeps nothing (checked: `factory.setPairCreator(timelock)`,
`setFeeToSetter(treasury)`; `verify.ts` reads the roles back). A passed proposal can:

| Target | Call | Effect on users |
|---|---|---|
| Timelock | `grantRole` / `revokeRole` / `updateDelay` | Give any address the proposer role (no more votes needed, G-1), remove the governor, set the delay to 0. |
| Governor | `setVotingDelay`, `setVotingPeriod`, `setProposalThreshold`, `updateQuorumNumerator` (0 allowed), `updateTimelock`, `relay` | Make the next proposal pass in seconds with any turnout. |
| Factory | `createPair(a, b)`; `setPairCreator(x)` | List any token, including a fake with a launch token's symbol, paired with OXMR; give pair creation to anyone or end it (`address(0)`). Cannot touch existing pairs, `feeTo` (treasury) or the router. |
| `LpVotes` | `setPair(any contract, weight <= 1e36)`, `transferOwnership`, `renounceOwnership` | Unbounded permanent votes through a self-mintable "pair" (G-2). Cannot move staked LP tokens. |
| `CdpEngine` | `proposeOracle` then `executeOracle` after `ORACLE_DELAY` (2 days, valid for 7 days) | A hostile oracle: price near 0 makes every position liquidatable and `liquidate` seizes all collateral (OXMR) for its fake value (`CdpEngine.sol` L315-358); price high lets the attacker borrow OUSD up to `hardDebtCeiling` / the dynamic ceiling and swap it to DAI in the PSM. Stolen OXMR is redeemable for XMR at the bridge. Not demonstrated here (the stable build is outside this project's file permissions); read from the code. |
| `CdpEngine` | `setBorrowRatioBps`, `setLiquidationRatioBps`, `setLiquidationBonusBps` (up to 20%), `setCloseFactorBps`, `setBorrowRatePerSecond` (up to 20%/year), `setMinDebt`, `setDebtCeiling` (up to 1,000,000 OUSD), `setCeilingBps`, `setGuardian` | Within hard-coded ranges: raise the liquidation threshold to push healthy positions into liquidation, raise interest, replace the guardian who can pause borrowing. |
| `PegStabilityModule` | `setFeeBps`, `setDaiCap` | Within ranges. |

Not reachable from the timelock: the bridge and OXMR (no admin), `LimitOrders`, `DepositSwapper`, the router, the
pairs, staked LP tokens, the treasury's `feeTo`. `contracts/lend` (Morpho Blue owner and markets) was not wired in
the deploy scripts at review time and was not reviewed.

Effect of a malicious pair on the periphery and the app: `LimitOrders` and `DepositSwapper` accept any pair the
factory has, so a fake "USDC" pair is tradeable and can be named in an intent; the harm is to users who pick it.
It cannot reach other makers' escrow or other routes' OXMR (see `contracts/periphery/REVIEW.md`, I-4).

## 4. Checked and sound

- `stake`: units `floor(amount * w / 1e18)`; state written before the transfer; received amount must equal
  `amount`; `nonReentrant`. Auto self-delegation only on the first stake of an account without a delegate.
- `unstake`: `units = ceil(position.units * amount / staked) <= position.units`, all units on a full exit; does not
  read the weight; `_votingUnits` and the delegate checkpoint always hold at least the units removed, so no
  underflow; LP tokens can always be withdrawn.
- `resync`: sets units to `floor(amount * currentWeight / 1e18)`; never more than the current weight justifies.
- Delegation: `delegate`/`delegateBySig` are OpenZeppelin; a delegation to `address(0)` hides the units from voting
  but not from the supply (G-7).
- Overflow: weight is capped at 1e36; with a real pair the 208-bit checkpoints cannot overflow; with a listed fake
  token a stake that would overflow reverts and leaves withdrawals working (author's tests).
- `PoolGovernor` overrides only resolve the inheritance and call `super`; the timelock salt and operation id match
  OpenZeppelin (used in the G-1 PoC).

## Not reviewed / not demonstrated

- The `CdpEngine` consequences in section 3 are read from the code, not run.
- `contracts/lend` governance; mainnet parameter values (not decided in SPEC 4.4).
- The web app's vote page beyond the proposal builder in `web/src/lib/governance.ts`.

## Fixes

Written by the author of the fixes after the review above (which is left as it was). Owner decisions: SPEC D26.
Every proof of concept of the review is still in `test/review/ReviewPoC.t.sol`: the attack's steps are kept, the
final assertions now prove that the attack fails, and the tests are named `test_fixed_...`. Test run after the
fixes: `forge test` prints `233 tests passed, 0 failed, 0 skipped` in 12 suites (the two real-AMM suites ran, not
skipped); `forge fmt --check` is clean.

| ID | Status | What changed | Proof (test, printed result) | Not fixed, and why |
|---|---|---|---|---|
| G-1 | Fixed (five parts) | (1) **Quorum floor.** `PoolGovernor.quorum()` is `max(quorumNumerator % of the staked units, quorumFloor)`; the floor is a constructor argument, kept in a checkpoint history (a change never moves the quorum of a proposal whose snapshot is taken) and changed only by `setQuorumFloor` through a passed proposal. (2) **Proposal threshold** is non-zero in every public configuration (deployer rule). (3) **Cancel-only guardian**: the deployer grants the timelock's `CANCELLER_ROLE` (and nothing else) to a configured address; the holder can renounce it; `TimelockController` is still OpenZeppelin's, unmodified. (4) **Delays are deployment parameters**; the deployer refuses less than 2 days timelock, 1 day voting delay, 4 days voting period on any chain that is not the local development chain. (5) **Launch order**: timelock, `LpVotes`, governor, then the launch liquidity's LP tokens are staked and delegated, and only then the governor receives its roles (`test/utils/GovDeployer.sol` `deployContracts` / `grantRoles`; real deployer `contracts/deploy/src/governance.ts`, which refuses a public deployment in which that stake would be zero). The floor (50,000 USD of pool value on mainnet) and the threshold (1,000 USD) are given to the deployer in USD; it converts them to voting units from the launch pools' reserves, prints both forms and reads them back from the chain. | `test_fixed_G1_oneLpWeiCannotCaptureTheTimelockAtLaunch` (PASS; logs `voting units when the governor received its roles: 5000000000000000000000`, `mallory voting units: 1`, `quorum (voting units) the attacker needed: 1000000000000000000000`): one unit cannot propose; at the threshold the proposal is Defeated by the floor although nobody voted against; with more than the floor it is queued and the guardian's `cancel` ends it; the attacker is not a proposer, the timelock still creates pairs, the governor keeps its role. Also `PoolGovernor.launch.t.sol` (31 tests: floor, threshold, guardian, launch order), deployer `test/phases.test.ts` ("governance launch rules", 6 tests) and `test/smoke.test.ts` (stake before the first `grantRole`, guardian cancels a queued proposal on a real chain). | Review suggestion (5), an extra veto of the guardian on `CdpEngine` oracle changes, was not built as a separate mechanism: `proposeOracle` is a timelock operation, so the guardian can cancel it during the two days it is queued. Once it has been executed, the engine's own two-day `ORACLE_DELAY` runs without a guardian veto (the engine is outside this change). A holder of more than the floor AND a majority of the turnout still passes proposals; what stops a hostile one is the two-day delay plus the guardian. |
| G-2 | Fixed | `LpVotes` takes the factory in its constructor; `setPair` (and the constructor) accept only an address for which `factory.getPair(pair.token0(), pair.token1()) == pair`, read with length-checked static calls, so a token somebody can mint can never be listed. `resync(address staker, address pair)` can be called by anyone for any staker: units become `amount * currentWeight / 1e18`. `resync(pair)` for one's own stake is kept. | `test_fixed_G2_selfMintableTokenCannotBeListed_delistingRemovesVotes` (PASS; logs `mallory units: 0`, `total units: 1000000000000000000000`): listing the fake reverts `LpVotesInvalidPair`, staking it reverts, a stranger's resync removes the de-listed pair's 2,500e18 units, the staker still withdraws all LP tokens, the attacker's proposal is Defeated. `LpVotes.listing.t.sol`: 23 tests, run twice (mock factory and the factory built by `../amm`): impostor pairs, a pair of another factory, contracts that answer `token0()` badly; resync by anyone with delegation, undelegated units, snapshots, full and partial withdrawal, two fuzz tests. | A cut or de-listing still does not remove units by itself: somebody has to call `resync` per staker (anyone can; a de-listing proposal can carry the resync of the large stakes in the same timelock operation, `test_delisting_aProposalCanDelistAndResyncInOneOperation`). Votes at snapshots taken before the resync keep their weight (`test_snapshot_aResyncAfterTheSnapshotDoesNotChangeALiveVote`): by design, the same rule that stops flash loans. |
| G-3 | Fixed | `PoolGovernor._isValidDescriptionForProposer` is stricter than OpenZeppelin's: the description MUST end with `#proposer=0x<40 hex digits of the caller>`, otherwise `propose` reverts `GovernorRestrictedProposer`. No client can forget the suffix. The web app appends it (`web/src/lib/governance.ts` `withProposer`, `poolProposal`), shows the description without it, and shows the proposer. | `test_fixed_G3_frontRunAndCancelCannotBlockAPoolProposal` (PASS): the griefer cannot submit the proposer's text, the unsuffixed text is refused for everybody, the griefer's own copy has another id, cancelling it does not touch the honest proposal. `test_proposer_*` (4 tests: missing, wrong account, five malformed suffixes, lower-case hex). Web: `web/src/lib/intent.test.ts` and `round2.test.ts` assert the exact 52-character suffix and that the hash is over the suffixed text. | Nothing. |
| G-4 | Fixed in the deployer | Weights are computed at deployment from the pools: `weight = 2 * reserveOXMR * 1e18 / totalSupply` (`contracts/deploy/src/weights.ts`), so one voting unit is one piconero of pool value in every pool; a pool without OXMR (OUSD/DAI) is valued in USD at the median XMR price of the OXMR/stablecoin pools. `VOTE_WEIGHTS` must be `auto` on every public chain; there is no default of 1e18 any more. The numbers are written to `deployments/<chainId>.json` (`gov.weights`) and `verify` compares the chain with them. | `test_fixed_G4_weightsFromReservesGiveTheSameVotesPerDollarInEveryPool` (PASS; logs `weight OXMR/USDC: 163299316185557079759`, `weight OXMR/DAI : 163299316185545`, `votes for 300 USD in OXMR/USDC: 1999999999850`, `votes for 300 USD in OXMR/DAI : 1999999999999`). Deployer: `phases.test.ts` "vote weights from the pools" and `smoke.test.ts` (six pools with 6, 8 and 18 decimals on a real chain: an LP share worth 1 XMR gets 1e12 units in each, the bootstrap staker's votes equal the independently computed value of its LP tokens to 0.01%). | The review's formula is written the other way round (`valuePerLp(reference) / valuePerLp(p)`): that would give the pool with the more valuable LP token FEWER votes per token. The implemented weight is proportional to the value per LP token, which is what makes votes per dollar equal. Weights are right at deployment only: when prices move, a pool's votes per dollar move with the square root of its price change until governance re-rates it (`setPair` + `resync`). |
| G-5 | Fixed by G-1 (2) | Non-zero threshold on public chains, bootstrap stake so that honest holders reach it. | `test_threshold_oneUnitCannotPropose`; `PoolGovernorThresholdTest`. | Nothing. |
| G-6 | Kept under test (SPEC D26 "snapshot rule") | No code change: voting power is read at the snapshot. Explicit tests were added that fail if a later change breaks the rule. | `test_snapshot_aStakeMadeAfterTheSnapshotHasZeroVotes`, `test_snapshot_aFlashStakeDuringTheVoteHasZeroVotes`, `test_snapshot_aFlashStakeInTheProposalBlockHasZeroVotes`, `test_snapshot_aFlashStakeInTheProposalBlockHasZeroVotesEvenWithoutAVotingDelay`, `test_snapshot_aStakeMadeInTheVotingDelayCounts` (all PASS). The flash tests use a contract that stakes, votes or proposes, unstakes and repays in one call. | Borrowed LP tokens held across the voting delay still vote; that is what the one-day delay is for. |
| G-7 | Fixed for the stale part | With G-2, units of a de-listed pair leave the supply (and the quorum) when resynced, also when they are delegated to nobody. | `test_resyncByAnyone_worksForUnitsDelegatedToNobody`. | Units delegated to `address(0)` or to inactive accounts of a listed pair still count for the quorum share (harder to reach, never easier). |

### Adversarial pass after the fixes

What was looked at, because each fix adds a power or a path that did not exist before.

- **The guardian can block governance for ever.** Removing it (`timelock.revokeRole(CANCELLER_ROLE, guardian)`) and
  replacing the timelock (`governor.updateTimelock`) are themselves queued operations, so a guardian that does not
  want to go cancels them (`test_guardian_aHostileGuardianCanVetoItsOwnRemovalButNothingElseIsLost`). Found, and
  accepted as the price of a veto: a hostile guardian, or one whose keys were stolen, freezes pool creation and
  parameter changes; it cannot make the timelock do anything, cannot touch staked LP tokens, existing pools, the
  bridge or positions (`test_guardian_canDoNothingButCancel`). The remedy is the role's own `renounceRole` (SPEC
  D26: "can be renounced later") or a guardian that co-operates with its removal
  (`test_guardian_governanceCanRemoveItIfItDoesNotVeto`). This is why the role must sit in a multi-signature Safe
  and never on a server key: the deployer refuses a guardian that is the deployer or a bridge signer everywhere,
  and one without contract code on public chains.
- **What the guardian can cancel.** Only operations that are in the timelock (queued or ready, up to the last
  second: `test_guardian_canStillCancelInTheLastSecondOfTheDelay`). Not a proposal that is being voted on, not an
  executed one, and not through the governor's own `cancel` (`test_guardian_cannotTouchAProposalThatIsNotQueued`,
  `test_guardian_cannotCancelAnExecutedOperation`). A cancelled proposal can be neither executed nor queued again
  (`test_guardian_cancelsAQueuedOperation`); the same action has to be proposed anew.
- **The floor can freeze governance.** The floor is a number of voting units (piconero of pool value at
  deployment), not of dollars: when XMR rises the same floor is worth more dollars, when it falls, fewer. If fewer
  units than the floor are staked, nothing can pass (`test_floor_holdsWhenAlmostNothingIsStaked`). That is the
  safe direction: no pool creation, no parameter change, no loss; LP tokens stay withdrawable. The floor itself
  can then not be lowered either, since lowering it is a proposal. Accepted. Checked as well: the floor of a live
  proposal does not move when the floor is changed (`test_floor_aChangeAppliesToLaterProposalsOnly`); a value above
  208 bits is refused (`test_floor_aValueThatDoesNotFitIsRejected`); exactly at the floor passes, one unit below
  fails.
- **Resync by anyone.** (a) It cannot lower a stake at an unchanged weight: it can only add the rounding dust of
  earlier partial stakes (`testFuzz_resyncByAnyone_neverLowersAStakeAtAnUnchangedWeight`). (b) It never blocks a
  withdrawal: `unstake` removes `ceil(units * k / amount)` of whatever units the stake has, zero included
  (`testFuzz_resyncByAnyone_neverBlocksAWithdrawal`; the invariant suite now also resyncs other people's stakes
  from random callers: 256 runs x depth 64, the four invariants hold). (c) Delegation: the units leave the
  delegate's votes; the delegation itself is untouched; undelegated units leave the supply. (d) No re-entrancy:
  the function makes no external call and shares the guard. (e) A raise can be applied by anyone too: harmless,
  it is the weight governance voted. (f) Timing: between the execution of a cut and the resync of a stake, the
  stale units still count for a proposal whose snapshot falls in that window. The window is closed by putting the
  resync of the large stakes into the same proposal as the cut (tested); for the long tail anyone can call it,
  one transaction per stake. There is no batch function on purpose (a multicall contract does it).
- **The factory check.** `token0()` and `token1()` are static calls into an address governance is asked to list;
  a hostile contract can revert, return garbage or burn the gas it is given. All three only make that `setPair`
  revert (`test_setPair_rejectsContractsThatAnswerToken0Badly`). `factory` is immutable: pairs of a future second
  factory cannot be listed in this `LpVotes`; that would need a new one. A pair of the factory whose token can be
  minted at will is still a real pair and can be listed if governance lists it; its LP token cannot be minted
  without real reserves of the other token, which bounds the votes by real capital.
- **The proposer suffix.** Both checksummed and lower-case hex are accepted (the same account either way). The
  suffix is part of the description hash, so the timelock salt differs per proposer: two accounts can queue the
  same action; the second execution succeeds or fails on the action's own merits. A contract can propose (its
  address in the suffix). Nothing else in the proposal life cycle reads the description.
- **The bootstrap stake.** It is an ordinary stake: its owner can withdraw it at any time
  (`test_launch_theBootstrapStakeCanAlwaysBeWithdrawn`), after which only the floor stands between an empty
  electorate and a proposal. On a public chain the deployer refuses to grant the roles while the stake is zero, and
  it delegates before staking so that the units count for the configured delegate from the first second. The
  stake stays with the account that held the launch LP tokens (the deployer account or the one given as
  `GOV_BOOTSTRAP_KEY`): that account holds no role, but it does hold the position.
- **`setQuorumFloor` and the other setters** are still reachable by a passed proposal (floor to 0, threshold to
  0, delays to seconds). Unchanged from the review's section 3; the guardian's veto during the timelock delay is
  the control.

Not done here: `CdpEngine`'s oracle delay has no guardian veto of its own (see G-1); no outside audit; coverage
was not re-measured (`forge coverage` does not run on the Windows machine used).
