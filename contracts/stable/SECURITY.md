# Security notes: contracts/stable

Experimental stablecoin. Not audited. All test names below are in `test/`; "Attacks" is `Attacks.t.sol`,
"Engine" is `CdpEngine.t.sol`, "PSM" is `PegStabilityModule.t.sol`, "TWAP" is `TwapOracle.t.sol`.

## Trust and privileges

| Actor | Can | Cannot |
|---|---|---|
| Anyone | deposit, borrow, repay (for anyone), liquidate unhealthy positions, `coverBadDebt` with own OUSD, `accrue`, `collectInterest` (pays the treasury only), PSM swaps, `collectFees`, `TwapOracle.update` | move anyone's collateral, mint OUSD without collateral or DAI, direct interest anywhere but the treasury |
| Position owner | withdraw within the borrow ratio | withdraw when the oracle is invalid and debt exists |
| Guardian | pause / unpause **borrowing** | change any parameter, touch positions, change the oracle |
| Owner (timelock) | set parameters inside hard-coded ranges (the interest rate between 0% and 20% a year), propose / execute / cancel an oracle change (2 day delay), set guardian, set PSM fee and cap | seize or move collateral, mint, change the minter set, change the treasury, change ranges, shorten the delay, charge interest for time that has already passed at a new rate, lower anybody's debt |
| `OUSD` minters (engine, PSM) | mint, burn their caller's tokens | be changed after deployment |

Every state-changing function of the engine and the PSM is `nonReentrant` (transient guard) and updates its
accounting before it moves tokens. Contracts are immutable (no proxies).

## Per function

### OUSD

| Function | Who | Attacks tried | Test |
|---|---|---|---|
| constructor | deployer | empty list, zero address, duplicate minter | `test_constructor_reverts` |
| `mint`, `burn` | minters only | mint or burn by a stranger; adding a minter later (no such function, no owner) | `test_mint_burn_revertForOthers`, `test_noWayToAddMinter` |
| `permit`, ERC-20 | anyone | standard permit flow | `test_permit` |

### CdpEngine

| Function | Who | Attacks tried | Test |
|---|---|---|---|
| `deposit` | anyone | zero amount; fee-on-transfer collateral (accounting drift); reentrancy through a hook token; works while paused / oracle invalid | `test_deposit_zero_reverts`, `test_deposit_feeOnTransfer_reverts`, `test_attack_hookTokenReentrancy_onWithdraw`, `test_deposit_worksWhenPausedAndOracleInvalid` |
| `withdraw` | owner of the position | leave below the ratio; withdraw with an invalid oracle; withdraw a donation; more than recorded; reentrancy from the collateral hook | `test_withdraw_withDebt_respectsBorrowRatio`, `test_withdraw_withDebt_oracleInvalid_reverts`, `test_attack_directDonation_collateralToEngine`, `test_withdraw_zero_and_tooMuch_revert`, `test_attack_hookTokenReentrancy_onWithdraw`, invariant "below borrow ratio" |
| `borrow` | anyone with collateral | borrow at the exact ratio edge; interest or debt rounding down; dust position below `minDebt`; hard and dynamic ceiling edges to the wei, also when interest alone has used the room; paused; invalid or zero price; pumping the pool price in one block (TWAP does not move); donated collateral; repay and re-borrow in a loop around an index above one to shed debt through rounding | `test_borrow_exactlyAtRatio_allowed_oneWeiMore_reverts`, `test_interest_roundsUp`, `test_borrow_belowMinDebt_boundary`, `test_attack_ceilingEdge_*`, `test_borrow_ceilings_countAccruedInterest`, `test_borrow_paused_reverts_unpause_restores`, `test_borrow_oracleInvalid_reverts`, `test_attack_twapManipulation_oneBlock_borrowAtPumpedPrice`, `testFuzz_borrow_neverBelowBorrowRatio`, `testFuzz_maxBorrow_isExact`, `test_attack_firstBorrower_cannotInflateIndexForOthers` |
| `repay` | anyone, for any owner | third party leaves dust below `minDebt` as grief; repay more than the debt; repay when nothing is owed; works with invalid oracle and paused; a stale quote that leaves the interest of the last minutes as dust; a credit larger than the payment through rounding; normalised debt that can never reach zero | `test_attack_lastRepayer_cannotLeaveDustForOthers`, `test_repay_reverts`, `test_repay_partial_full`, `test_repay_worksWhenPausedAndOracleInvalid`, `test_attack_firstBorrowerLastRepayer_systemReturnsToZero`, `test_repay_max_repaysTheDebtAsOfExecution`, `test_repay_partial_afterInterest_roundsForTheProtocol_andKeepsMinDebt`, `testFuzz_repay_neverStrandsDust` |
| `liquidate` | anyone | healthy position (exact threshold edge); self-liquidation for profit; many tiny liquidations to harvest rounding; 1 wei repayment; remainder dust; more collateral than held; oracle invalid; reentrancy while receiving collateral; bypassing the close factor, also with `type(uint256).max` ("the limit of this block"); a quote made stale by interest that leaves dust | `test_liquidate_max_respectsTheCloseFactor`, `test_liquidate_max_usesTheLimitOfTheBlockOfTheCall`, `test_liquidate_healthyPosition_reverts`, `testFuzz_attack_selfLiquidationForProfit`, `test_attack_selfLiquidationForProfit_viaSecondAddress`, `testFuzz_attack_liquidationRoundingDust_noExtraction`, `test_attack_liquidationRoundingDust_oneWeiReverts`, `test_liquidate_dustRemainder_reverts_andFullCloseAllowed`, `test_liquidate_fullWithBadDebt`, `test_liquidate_oracleInvalid_reverts`, `test_attack_hookTokenReentrancy_onLiquidation`, `test_liquidate_zero_tooLarge_dust_reverts`, invariant "liquidator profit <= bonus" |
| `coverBadDebt` | anyone, burns own OUSD | cover more than exists; zero; needs no oracle | `test_coverBadDebt_reverts`, `test_coverBadDebt`, `test_coverBadDebt_worksWithInvalidOracle` |
| `accrue` | anyone | calling it many times to compound more than once per period (path dependence); calling it twice in a block; an idle period so long that the power overflows; an index that overflows; reentrancy | `testFuzz_accrual_pathIndependentWithinBound`, `test_accrue_zeroTime_changesNothing`, `test_longIdle_doesNotBrick`, `test_indexCap_interestStops_nothingReverts`, `test_attack_hookTokenReentrancy_onWithdraw`, invariant "index never decreases" |
| `collectInterest` | anyone (destination fixed) | minting more than accrued; minting twice; counting OUSD donated to the engine as interest; minting interest that a liquidation turned into bad debt twice; reentrancy | `test_collectInterest`, `test_attack_directDonation_ousdToEngine_and_dust`, `test_interest_badDebtIsRecordedOnCurrentDebt`, `test_supplyStatement_withUnclaimedInterest`, `test_attack_hookTokenReentrancy_onLiquidation`, invariants "supply" and "interest goes to treasury" |
| `setBorrowRatePerSecond` | owner | a factor below one (debts would shrink); above 20% a year; applying the new rate to time already passed; non-owner; guardian | `test_setters_outOfRange_revert`, `test_setBorrowRate_accruesAtTheOldRateFirst`, `test_setters_onlyOwner`, `test_guardian_canDoNothingElse`, `testFuzz_debtNeverDecreases_withoutRepayment` |
| `pauseBorrowing`, `unpauseBorrowing` | owner or guardian | stranger; removed guardian; guardian escalating | `test_pause_authorisation`, `test_guardian_canDoNothingElse`, `test_setGuardian` |
| `set*` (8 parameters) | owner | any value outside the range; a value that breaks a relation with another parameter; non-owner | `test_setters_outOfRange_revert`, `test_setters_inRange`, `test_setters_onlyOwner` |
| `proposeOracle`, `executeOracle`, `cancelOracleProposal` | owner | executing early; executing an expired proposal; installing an invalid oracle; non-contract; re-proposing to skip the delay; non-owner | `test_oracle_twoStep`, `test_oracle_expires`, `test_oracle_invalidNewOracle_reverts`, `test_oracle_proposeReverts_cancel_noPending`, `test_oracle_noSkippingTheDelay_viaSecondProposal` |
| views | anyone | empty system (division by zero); a health factor that disagrees with `liquidate`; a `maxBorrow` that `borrow` refuses; a rounded threshold that calls a safe position liquidatable | `test_attack_firstBorrowerLastRepayer_systemReturnsToZero`, `test_views_healthFactor_liquidationPrice_maxBorrow`, `testFuzz_healthFactor_isTheLiquidationRule`, `testFuzz_maxBorrow_isExact`, `testFuzz_ltvForms_neverContradictTheExactRule` |
| constructor | deployer | 18-decimal collateral (12 and 18 swapped); wrong pair; not a minter; invalid oracle; ceiling above the cap; DAI with more than 18 decimals | `test_constructor_wrongDecimals_reverts`, `test_constructor_pairMismatch_oracleInvalid_reverts`, `test_constructor_reverts`, `test_constructor_daiWithMoreThan18Decimals_reverts` |

### PegStabilityModule

| Function | Who | Attacks tried | Test |
|---|---|---|---|
| `swapDaiForOusd` | anyone | exceed the cap; zero or dust that rounds to nothing; fee-on-transfer DAI; reentrancy from a DAI hook; fee rounding in the user's favour | `test_cap`, `test_zeroAmounts_revert`, `test_feeOnTransferDai_reverts`, `test_attack_hookTokenReentrancy_onPsm`, `test_feeRoundsUp_dust`, `testFuzz_roundTrip_neverProfits` |
| `swapOusdForDai` | anyone | redeem more than the module minted; redeem without balance; round-trip profit; cap lowered to block exits | `test_redeemTooMuch_reverts`, `test_redeemWithoutBalance_reverts`, `testFuzz_roundTrip_neverProfits`, `test_loweringCapNeverBlocksRedemption` |
| `collectFees` | anyone (destination fixed) | taking backing instead of surplus; donations counted as backing | `test_collectFees_onlyToTreasury_onlySurplus`, `test_attack_directDonation_daiToPsm_isSurplusOnly`, `testFuzz_backingAlwaysHolds`, invariant "PSM backing" |
| `setFeeBps`, `setDaiCap` | owner | above the range; non-owner | `test_setters` |

### Oracles

| Contract | Attacks tried | Test |
|---|---|---|
| `ChainlinkOracle` | stale answer (boundary); zero or negative answer; incomplete round; `answeredInRound < roundId`; future timestamp; feed reverts; feed decimals changed; absurdly large answer; tiny answer rounding to zero; sequencer down, within grace, no round, future start, reverting | `ChainlinkOracle.t.sol` (all tests), `testFuzz_price_neverValidWithZero` |
| `TwapOracle` | one-block manipulation (swap, `update`, swap back); manipulation held for a whole period (cost measured); shorter hold; jump above `maxMoveBps`; stale; first window; window longer than `maxAge`; update before the period; token order both ways; 12/18 decimal scale; empty pair; bad constructor values | `test_attack_oneBlockManipulation_noEffect`, `test_attack_fullPeriod_costToMoveTwap`, `test_attack_fullPeriod_costScalesWithDepth`, `test_attack_shortHold_movesLess`, `test_jumpAboveMaxMove_invalid_thenRecovers`, `test_stale_invalid`, `test_firstWindowIsNotTrusted_secondIs`, `test_windowLongerThanMaxAge_restarts`, `test_update_revertsBeforePeriod`, `test_tokenOrder_*`, `test_decimals_12and18_scale`, `test_constructor_*` |
| `OracleRouter` | disagreement; one invalid; both invalid; valid flag with zero price; reverting oracle; fuzz of every combination | `OracleRouter.t.sol`, `test_attack_twapManipulation_routerVetoesDisagreement` |
| engine on a stale TWAP | oracle turns invalid mid-life | `test_attack_oracleTurnsInvalidMidLife`, `test_attack_oracleTurnsInvalidMidLife_twapGoesStale` |

### Cross-cutting attacks

| Attack | Result | Test |
|---|---|---|
| Direct donation of OXMR, OUSD or DAI to the engine / PSM | recorded accounting unchanged; donations are not withdrawable or mintable against | `test_attack_directDonation_*` |
| Donate DAI to the pair and `sync` to raise the dynamic ceiling | possible; the hard ceiling still binds | `test_attack_ceilingEdge_donationToPairRaisesDynamicCeiling_hardCeilingHolds` |
| Hook-token reentrancy (collateral and DAI) | every reentrant call reverts | `test_attack_hookTokenReentrancy_*` |
| First borrower / last repayer | system returns to zero, no dust trap | `test_attack_firstBorrowerLastRepayer_systemReturnsToZero`, `test_attack_firstBorrower_cannotBorrowDustPositions` |
| 12 vs 18 decimals swapped | canary test fails | `test_attack_decimalsSwapped_canary` |

## TWAP manipulation cost (measured, `test_attack_fullPeriod_costToMoveTwap`, run with `-vv`)

Pool of 10,000 OXMR and 1,500,000 DAI (150 USD/XMR), period 1 hour, `maxMoveBps` 20%: to move the TWAP by
+19% the attacker must buy about 136,700 DAI worth of OXMR and **hold the position in the pool for the whole hour**
without being arbitraged (about 9% of the DAI depth for 3,600 s). The attack scales linearly with depth
(`test_attack_fullPeriod_costScalesWithDepth`). Holding for a third of the period moves the average by about a third.
A bigger move (above 20%) makes the oracle invalid instead of moving it. With a router, the Chainlink primary
vetoes a TWAP that disagrees by more than the router's `maxDeviationBps`.

## Residual risks

1. **Oracle manipulation is bounded, not impossible.** On a chain without a Chainlink feed the price is a pool TWAP.
   An attacker who holds a manipulated price for one or two full periods against a pool of depth D can borrow
   against inflated collateral. The damage is bounded by the dynamic ceiling (10% of D by default, so the pool must
   be able to absorb the liquidation) and the hard ceiling. The dynamic ceiling itself uses the spot reserve and can
   be inflated inside one transaction by adding liquidity or donating and syncing; only the hard ceiling and the
   200% ratio cap that.
2. **Oracle failure blocks liquidations.** Invalid oracle means no `borrow`, no `withdraw` with debt and no
   `liquidate`. A price that falls while the oracle is invalid (for instance a TWAP that flags a jump) lets positions
   go underwater without being liquidated, which creates bad debt when it comes back.
3. **Bridge risk of the collateral.** OXMR is only as good as the bridge and the vault federation. A bridge loss
   makes all collateral worthless at once; the engine cannot detect it. Small ceilings are the only protection.
4. **Bad-debt socialisation.** `badDebt` is OUSD with no collateral behind it. It is covered only by someone burning
   OUSD through `coverBadDebt` (the treasury's interest income). Until then every holder carries it through a lower
   implied value; there is no redemption mechanism (SPEC 1.3).
5. **Owner defaults are rational below water.** An owner whose collateral is worth less than the debt loses nothing
   by being liquidated (`badDebt`); that is inherent to non-recourse positions.
6. **DAI depeg.** The PSM treats DAI as one dollar. If DAI falls, anyone can mint OUSD against cheaper DAI up to the
   cap. The cap (at most 5,000,000, set smaller) is the bound.
7. **Parameter changes act immediately on existing positions** (for instance a higher liquidation threshold
   instantly makes more positions liquidatable). The ranges limit this and the owner is a timelock.
8. **Keeper dependence.** If nobody calls `sync()` / `update()` the TWAP goes stale and the system halts (safely).
9. **Owner can renounce.** All parameters freeze; funds stay safe.
10. **Interest is minted before it is paid.** `collectInterest` mints what has accrued to the debts, not what
    borrowers have paid (the borrow fee was minted the same way, at borrow time). If the positions that owe it are
    later liquidated into bad debt, that OUSD exists without backing and shows up in `badDebt`. The amount is bounded
    by the rate (at most 20% a year of the debt) and by how long a position can stay under water.
11. **Interest liquidates slowly.** A position near the threshold becomes liquidatable through interest alone,
    without any price move (`test_interest_makesPositionLiquidatable_liquidationUsesCurrentDebt`). At 3% a year a
    position borrowed at the maximum loan to value of 50% needs about 9.7 years at a constant price; at 20% about
    1.6 years.
12. **A rate change applies to every existing position** from the block it is made (inside 0% to 20% a year; the
    owner is a timelock). Time already passed is always charged at the old rate.
13. **Repaying needs OUSD the borrower did not receive.** The interest must be bought (PSM, pool). If OUSD is
    scarce, closing a position costs more than its face value.
14. **Bounds of the interest maths.** An idle gap above 100 years counts as 100 years and the index stops at one
    billion times its start; both only matter after more than a century and exist so that no call can ever
    revert on overflow. `rpow` rounds to nearest (Maker's formulation), so the charged factor can be about 3e-21
    below the exact one per year; every other step rounds for the protocol.
15. **Numbers move between a quote and a transaction.** A debt read off-chain is a few seconds old when a
    transaction runs: `maxBorrow` can be refused a block later, and a repayment of the displayed debt leaves dust
    and reverts. Applications must use `repay(owner, type(uint256).max)` to close a position.
