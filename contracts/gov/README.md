# contracts/gov

LP voting for the DEX (SPEC 4.4): liquidity providers stake LP tokens in `LpVotes`, vote in `PoolGovernor`, and a passed
proposal is executed by an OpenZeppelin `TimelockController`, which is the factory's `pairCreator` and the owner of
`LpVotes`. Solidity 0.8.28, OpenZeppelin Contracts 5.6.1, Foundry. Security notes: `SECURITY.md`.

| File | What |
|---|---|
| `src/LpVotes.sol` | Stake / unstake / resync LP tokens; voting units on OpenZeppelin `Votes`, timestamp clock. |
| `src/PoolGovernor.sol` | `Governor` + `GovernorSettings` + `GovernorCountingSimple` + `GovernorVotes` + `GovernorVotesQuorumFraction` + `GovernorTimelockControl`. Only the overrides the compiler requires. |
| `src/interfaces/ILpVotes.sol`, `IPoolGovernor.sol` | NatSpec interfaces for the two contracts (the deployer and the web app use these). |
| `test/utils/GovDeployer.sol` | Deployment helper used by the tests; the wiring order below is its order. |
| `test/` | Unit, adversarial, fuzz, invariant and life-cycle tests (see "Tests"). |

The timelock is OpenZeppelin's `TimelockController`, unmodified (no file here).

## Constructor arguments

`LpVotes(address initialOwner, address[] pairs, uint256[] weights)`
- `initialOwner`: the timelock. Weights are scaled by 1e18 (`1e18` = 1 voting unit per LP token unit); at most `1e36`.
- `pairs` / `weights`: the launch pairs, accepted from the first block. Each pair must be a contract. Pass them here:
  afterwards only a vote can add a pair, and a vote needs voting units, which need a registered pair.

`PoolGovernor(IVotes votesToken, TimelockController timelock, uint48 votingDelay, uint32 votingPeriod, uint256 proposalThreshold, uint256 quorumNumerator)`
- `votesToken`: the `LpVotes` address. `timelock`: the timelock. Delay and period are in seconds (timestamp clock).
- `quorumNumerator`: percent of the total voting units at the snapshot (0 to 100). Devnet: `60, 300, 0, 4`.

`TimelockController(uint256 minDelay, address[] proposers, address[] executors, address admin)`
- Devnet `minDelay = 60`. Deploy with `proposers = []`, `executors = [address(0)]` (anyone executes), `admin = deployer`.

## Wiring order (what the real deployer must do)

1. Deploy `TimelockController(minDelay, [], [address(0)], deployer)`.
2. Deploy `LpVotes(timelock, launchPairs, launchWeights)`.
3. Deploy `PoolGovernor(lpVotes, timelock, votingDelay, votingPeriod, proposalThreshold, quorumNumerator)`.
4. As the temporary admin: `timelock.grantRole(PROPOSER_ROLE, governor)` and `timelock.grantRole(CANCELLER_ROLE, governor)`.
5. `timelock.renounceRole(DEFAULT_ADMIN_ROLE, deployer)`.
6. As the factory's `pairCreator` (the AMM deployer): `factory.setPairCreator(timelock)`. The AMM deployer must not
   keep the right; do this before the deployer's other work is finished.
7. Read everything back: roles as in the table below, `lpVotes.owner() == timelock`, `lpVotes.pendingOwner() == 0`,
   `factory.pairCreator() == timelock`, `governor.timelock() == timelock`, `governor.token() == lpVotes`.

The order matters: the governor needs the timelock's address and `LpVotes` needs it as owner, so the timelock comes
first; the governor's roles can only be granted once it exists, and by an admin, so the admin is renounced last.

Final role layout (asserted by `test_wiring_roleLayout`):

| Role | Holder |
|---|---|
| `PROPOSER_ROLE`, `CANCELLER_ROLE` | the governor only |
| `EXECUTOR_ROLE` | `address(0)` (anyone) |
| `DEFAULT_ADMIN_ROLE` | the timelock itself only (so role changes need a passed proposal and the delay); the deployer holds nothing |

## Decisions where the spec was open

1. **Weight scale and cap.** Weight is a multiplier scaled by 1e18, capped at `1e36` (1e18 units per LP unit). With
   Uniswap v2 supplies below 2^112 one pair then adds under 2^172 units, so the 208-bit vote checkpoints cannot
   overflow with a real pair. A bigger weight reverts in `setPair`.
2. **Units per (staker, pair).** Each stake records `amount` and `units`. `stake` adds `amount * weight / 1e18` (down).
   `unstake(k)` removes `ceil(units * k / amount)` (all of `units` for a full withdrawal), so rounding never lets a
   staker keep units without tokens and a partial withdrawal never raises units per token. A weight change touches
   nothing until the owner of the stake calls `resync`.
3. **`resync` can lower units, including to 0** for a delisted pair. It is only for the caller's own stake.
4. **Delisting** (weight 0) blocks new stakes only; `unstake` never reads the weight and there is no pause.
5. **Fee-on-transfer / lying tokens.** `stake` measures the balance change and reverts unless exactly `amount`
   arrived. Only pairs the governance registered can be staked at all.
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
    gated factory, `vm.skip` marks the suite as skipped (it is not silently passed).

## Spec issues (safest reading taken)

- SPEC 4.4 says the timelock is the factory's `pairCreator` but does not say who calls `setPairCreator(timelock)`;
  step 6 above makes it part of the deployment.
- "Changing a weight re-rates only new stakes" means a delisted or down-rated pair keeps its old voting power until the
  staker resyncs, and governance cannot force it. A staker who never resyncs keeps stale power for ever (unstaking is the
  only way to lose it). If this is not acceptable, the alternative (an owner-side `resync(staker, pair)`) lets the
  timelock reduce someone's votes and was not taken.
- Quorum counts all voting units, including units delegated to `address(0)` or to inactive accounts; with 4% this is a
  conservative reading (it raises the real turnout needed).
- A threshold of 0 (devnet default) lets any address create proposals; the voting delay and quorum are then the only
  filters. Raise it before mainnet.
- Governance can list any contract as a "pair" (`setPair` only checks that code exists). A malicious token that
  governance lists can mint itself votes; that is a governance decision, not preventable by this contract.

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

Test run: 153 tests in 7 suites, 0 failed, 0 skipped (fuzz 1000 runs, invariants 256 runs x depth 64).
