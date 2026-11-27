# contracts/gov

LP voting for the DEX (SPEC 4.4): liquidity providers stake LP tokens in `LpVotes`, vote in `PoolGovernor`, and a passed
proposal is executed by an OpenZeppelin `TimelockController`, which is the factory's `pairCreator` and the owner of
`LpVotes`. Solidity 0.8.28, OpenZeppelin Contracts 5.6.1, Foundry. Security notes: `SECURITY.md`. Independent
review and what was fixed after it (quorum floor, proposal threshold, cancel-only guardian, bootstrap stake, pairs of
the factory only, resync by anyone, proposer suffix, weights from the pools): `REVIEW.md`, section "Fixes".

| File | What |
|---|---|
| `src/LpVotes.sol` | Stake / unstake / resync LP tokens of pairs of the project's factory; voting units on OpenZeppelin `Votes`, timestamp clock. |
| `src/PoolGovernor.sol` | `Governor` + `GovernorSettings` + `GovernorCountingSimple` + `GovernorVotes` + `GovernorVotesQuorumFraction` + `GovernorTimelockControl`, plus two additions: an absolute quorum floor and a mandatory `#proposer=` suffix on every proposal description. |
| `src/interfaces/ILpVotes.sol`, `IPoolGovernor.sol`, `IPairFactory.sol` | NatSpec interfaces for the two contracts (the deployer and the web app use these) and the one factory function `LpVotes` reads. |
| `test/utils/GovDeployer.sol` | Deployment helper used by the tests; the wiring order below is its order. `LaunchFixture.sol` is the launch configuration of SPEC D26. |
| `test/` | Unit, adversarial, fuzz, invariant and life-cycle tests (see "Tests"). |

The timelock is OpenZeppelin's `TimelockController`, unmodified (no file here).

## Constructor arguments

`LpVotes(address initialOwner, address factory, address[] pairs, uint256[] weights)`
- `initialOwner`: the timelock. Weights are scaled by 1e18 (`1e18` = 1 voting unit per LP token unit); at most `1e36`.
- `factory`: the project's AMM factory (immutable). Only its pairs can be registered, now or later.
- `pairs` / `weights`: the launch pairs, accepted from the first block. Each must satisfy
  `factory.getPair(pair.token0(), pair.token1()) == pair`. Pass them here: afterwards only a vote can add a pair, and
  a vote needs voting units, which need a registered pair. The deployer computes the weights from the pools' reserves
  (one voting unit = one piconero of pool value, `contracts/deploy/src/weights.ts`).

`PoolGovernor(IVotes votesToken, TimelockController timelock, uint48 votingDelay, uint32 votingPeriod, uint256 proposalThreshold, uint256 quorumNumerator, uint256 quorumFloor)`
- `votesToken`: the `LpVotes` address. `timelock`: the timelock. Delay and period are in seconds (timestamp clock).
- `quorumNumerator`: percent of the total voting units at the snapshot (0 to 100).
- `quorumFloor`: the smallest quorum in voting units; `quorum()` is the larger of the two. 0 switches it off.
- Mainnet (SPEC D26): delay 1 day, period 4 days, threshold worth 1,000 USD, 4%, floor worth 50,000 USD of pool value.
  Devnet: `60, 300, threshold worth 50 USD, 4, floor worth 500 USD`. The deployer refuses anything below the mainnet
  delays, a zero floor, a zero threshold, no guardian or explicit weights on every chain but the local one (a known
  testnet can override with `UNSAFE_TESTNET_GOVERNANCE_OVERRIDE=1`; chain id 1 cannot).

`TimelockController(uint256 minDelay, address[] proposers, address[] executors, address admin)`
- Mainnet `minDelay` 2 days, devnet 60. Deploy with `proposers = []`, `executors = [address(0)]` (anyone executes),
  `admin = deployer`.

## Wiring order (what the real deployer must do)

The pools must hold their launch liquidity before step 2 (the weights are computed from the reserves).

1. Deploy `TimelockController(minDelay, [], [address(0)], deployer)`.
2. Deploy `LpVotes(timelock, factory, launchPairs, launchWeights)`.
3. Deploy `PoolGovernor(lpVotes, timelock, votingDelay, votingPeriod, proposalThreshold, quorumNumerator, quorumFloor)`.
   It holds no role yet.
4. **Bootstrap stake:** the account that holds the launch liquidity's LP tokens delegates to the chosen delegate and
   stakes them in `LpVotes`. Voting units exist from here on.
5. As the temporary admin: `timelock.grantRole(PROPOSER_ROLE, governor)`, `timelock.grantRole(CANCELLER_ROLE, governor)`
   and `timelock.grantRole(CANCELLER_ROLE, guardian)`. The guardian gets nothing else.
6. `timelock.renounceRole(DEFAULT_ADMIN_ROLE, deployer)`.
7. As the factory's `pairCreator` (the AMM deployer): `factory.setPairCreator(timelock)`.
8. Read everything back: roles as in the table below, `lpVotes.owner() == timelock`, `lpVotes.pendingOwner() == 0`,
   `lpVotes.factory() == factory`, the weights, `governor.quorumFloor()`, `governor.proposalThreshold()`,
   `factory.pairCreator() == timelock`, `governor.timelock() == timelock`, `governor.token() == lpVotes`.

The order matters: the governor needs the timelock's address and `LpVotes` needs it as owner, so the timelock comes
first; the stake comes before the roles so that there is never a moment in which the governor can queue operations
while no voting unit exists (review finding G-1); the roles can only be granted by an admin, so the admin is
renounced last. The real deployer does this in `contracts/deploy/src/governance.ts`.

Final role layout (asserted by `test_wiring_roleLayout`):

| Role | Holder |
|---|---|
| `PROPOSER_ROLE` | the governor only |
| `CANCELLER_ROLE` | the governor, and the cancel-only guardian (a separate 2-of-3 Safe on mainnet, never a bridge key; it can renounce the role) |
| `EXECUTOR_ROLE` | `address(0)` (anyone) |
| `DEFAULT_ADMIN_ROLE` | the timelock itself only (so role changes need a passed proposal and the delay); the deployer holds nothing |

## Decisions where the spec was open

1. **Weight scale and cap.** Weight is a multiplier scaled by 1e18, capped at `1e36` (1e18 units per LP unit). With
   Uniswap v2 supplies below 2^112 one pair then adds under 2^172 units, so the 208-bit vote checkpoints cannot
   overflow with a real pair. A bigger weight reverts in `setPair`.
2. **Units per (staker, pair).** Each stake records `amount` and `units`. `stake` adds `amount * weight / 1e18` (down).
   `unstake(k)` removes `ceil(units * k / amount)` (all of `units` for a full withdrawal), so rounding never lets a
   staker keep units without tokens and a partial withdrawal never raises units per token. A weight change touches
   nothing until somebody calls `resync` for the stake.
3. **`resync` can lower units, including to 0** for a delisted pair. `resync(staker, pair)` can be called by anyone
   for any staker: it applies the weight governance voted and gives the caller no choice. It moves no tokens, and
   the staker can withdraw everything before and after.
4. **Delisting** (weight 0) blocks new stakes only; `unstake` never reads the weight and there is no pause.
5. **Fee-on-transfer / lying tokens.** `stake` measures the balance change and reverts unless exactly `amount`
   arrived. Only pairs of the project's factory that governance registered can be staked at all; the adversarial
   tests that stake hostile tokens use a test-only subclass without the factory check (`test/utils/LpVotesAnyToken.sol`).
6. **Auto self-delegation** happens on the first stake of an account that has no delegate yet. Later delegation is the
   user's choice (`delegate`, `delegateBySig`). Delegating to `address(0)` is allowed by OpenZeppelin and leaves the
   units counted in the supply but unable to vote.
7. **Ownership.** `Ownable2Step`: the timelock can hand ownership over only with acceptance by the new owner, and can
   renounce it (freezing weights for ever). Nobody, the owner included, can move staked tokens.
8. **Snapshot timing.** Voting units are read at `proposalSnapshot = proposal time + votingDelay`. A stake made during
   the delay counts (it is before the snapshot); a stake made after it never counts. A stake made in the very second of
   the snapshot counts, but voting only opens one second later, so using it costs a second of locked capital, not a
   flash loan. The delay is the protection window against flash and loan-funded votes: do not set it to 0 on mainnet.
9. **Proposal threshold** is read at `clock - 1`, so stake and propose in the same second fails (tested).
10. **Tokens sent to `LpVotes` without `stake` are lost** (they are not counted in `totalStaked` and nobody can sweep
    them). A rescue function would be a way to take staked tokens, so there is none.
11. **Clock.** `PoolGovernor` takes its clock from `LpVotes` through `GovernorVotes`; both are `mode=timestamp`.
12. **Real-AMM run.** `test/PoolGovernor.realAmm.t.sol` re-runs the whole governor suite with the factory built by
    `../amm`. It reads `../amm/out/UniswapV2Factory.sol/UniswapV2Factory.json`; if the file is missing or is not the
    gated factory, `vm.skip` marks the suite as skipped (it is not silently passed). `LpVotesListingRealAmmTest`
    does the same for the listing and resync tests.
13. **Quorum floor.** `quorum(timepoint) = max(share of the units staked at the timepoint, floor at the timepoint)`.
    The floor has its own checkpoint history so that changing it never moves a live proposal, and it is changed only
    by `setQuorumFloor` through a proposal.
14. **Proposer suffix.** `propose` requires the description to end with `#proposer=0x<the caller>` (OpenZeppelin only
    checks the suffix when it is present). A proposal id is a hash without the proposer; with the suffix in the text,
    nobody but the proposer can create that id, so a front-run copy cannot block it.
15. **Guardian.** OpenZeppelin's `CANCELLER_ROLE`, unchanged: `cancel(id)` on a pending or ready operation, nothing
    else. A cancelled proposal shows as Canceled in the governor and can never be queued again.

## Spec issues (safest reading taken)

- SPEC 4.4 says the timelock is the factory's `pairCreator` but does not say who calls `setPairCreator(timelock)`;
  step 6 above makes it part of the deployment.
- "Changing a weight re-rates only new stakes": a delisted or down-rated pair keeps its old units until somebody calls
  `resync(staker, pair)` for each stake. Anyone can (review finding G-2); before that fix only the staker could.
- Quorum counts all voting units, including units delegated to `address(0)` or to inactive accounts; with 4% this is a
  conservative reading (it raises the real turnout needed). The floor is absolute and does not depend on it.
- SPEC 4.4 still describes the constructor without factory, floor and guardian; the owner updates SPEC.md (D26 is the
  decision).

## Tests

Command (from this folder): `export PATH="$HOME/.foundry/bin:$PATH"; forge build && forge test && forge fmt --check`.
Fixtures use the canonical Uniswap v2 pair bytecode (`../node_modules/@uniswap/v2-core/build`) as real LP tokens and a
gated factory mock (`createPair` only by `pairCreator`).

- `LpVotes.t.sol`, `LpVotes.adversarial.t.sol`: unit and adversarial tests (malicious tokens, reentrancy, absurd weights).
- `LpVotes.fuzz.t.sol`: random stake / unstake / setPair / resync sequences on two pairs, weight-change and rounding fuzz.
- `LpVotes.invariant.t.sol` + `handlers/LpVotesHandler.sol`: tokens held per pair == sum of stakes; total units == sum of
  recorded units; delegated votes add up; every staker can withdraw in full.
- `PoolGovernor.t.sol`: wiring and role layout, full life cycle (createPair then setPair), flash-stake, unstake after
  vote, double vote, delegation, quorum just below / at, threshold, defeated / early / double execution, access control.
- `PoolGovernor.realAmm.t.sol`: the same suite against the real gated factory of `../amm`.
- `PoolGovernor.launch.t.sol`: the launch configuration (2 days / 1 day / 4 days, floor, threshold, bootstrap stake
  before the roles): quorum floor, proposer suffix, what the guardian can and cannot do, and the snapshot rule (a
  stake after the snapshot and a flash stake in the proposal block have zero votes).
- `LpVotes.listing.t.sol`: only pairs of the factory can be listed; resync by anyone (delegation, snapshots,
  withdrawals, fuzz); run again on the real factory.
- `review/ReviewPoC.t.sol`: the review's four attacks, each now asserting that it fails.

Coverage: see the table at the end of this file.

Coverage note (Windows): `forge coverage` 1.5.1 fails on the relative remappings of the standard `foundry.toml`
(mixed path separators in its source analysis). The numbers below were taken with a copy of `foundry.toml` whose two
remappings were made absolute (not committed); on Linux the plain `forge coverage` works.

## Coverage

Sources only (`forge coverage --report summary`, tests and mocks excluded here):

| File | Lines | Statements | Branches | Functions |
|---|---|---|---|---|
| `src/LpVotes.sol` | 100.00% (80/80) | 100.00% (90/90) | 100.00% (15/15) | 100.00% (15/15) |
| `src/PoolGovernor.sol` | 100.00% (20/20) | 100.00% (19/19) | n/a (0/0) | 100.00% (10/10) |

The table above was measured before the review fixes and was not re-measured (`forge coverage` does not run on the
Windows machine used for them).

Test run after the fixes: 233 tests in 12 suites, 0 failed, 0 skipped (fuzz 1000 runs, invariants 256 runs x depth 64).
