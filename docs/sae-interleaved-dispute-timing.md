# Stage timing for interleaved disputes

This replay uses the Landing inputs with an added monitoring declaration and a test-only Knowledge Base subset for the B2 and F5 criterion families. It runs one planned extraction batch and one disputed claim for each family, uses an injected clock, and selects the reviewed zero-extra-attempt scenario under default caps. Every attempt takes the modeled time. Both claims complete independent verification, rescan, recheck, adjudication, and fact-checked publication. [Replay](../test/domain-execution-plan.test.js)

```bash
node --test --test-name-pattern='two interleaved disputes' test/domain-execution-plan.test.js
```

## Base forecast and replay

| Clock | Prior forecast | Corrected forecast and simulated span | Increase |
|---|---:|---:|---:|
| Whole run | 395 s | 395 s | 0 s |
| Solution understanding | 45 s | 45 s | 0 s |
| Domain assessment | 160 s | 195 s | +35 s |
| Verification | 220 s | 240 s | +20 s |
| Adjudication | 40 s | 90 s | +50 s |
| Synthesis | 45 s | 45 s | 0 s |
| Final fact check | 45 s | 45 s | 0 s |

The forecast and replay both count 14 calls. Each stage clock runs from its first attempt through its last, including time spent in other stages between those attempts. The replay starts the verification clock during opening solution-fact verification and serializes domain extraction to match the forecast's configured concurrency.

The preview groups primary claim checks, rescans, rechecks, and adjudications by operation. Execution performs all four steps for each disputed claim before continuing to the next claim. With the modeled timings, the first claim's recheck and adjudication therefore add 35 seconds before the last domain rescan. Its adjudication adds 20 seconds before the last verification recheck. The second claim's verification, rescan, and recheck add 50 seconds between adjudications. The whole-run sum remains 395 seconds. [Preview calculation](../src/cognitive/budget-review.js) · [Execution order](../src/cognitive/pipeline.js)

Default caps allow both claims to finish in this fixture. The corrected preview uses the same claim order and exactly matches every simulated span. An approval from the prior forecast fails the preview-hash check when the stage spans change.

## Grouped review experiment

The test reorders the two-dispute replay's recorded attempts by review operation while preserving the original order within each claim. It applies the runtime's deterministic finding lock to the verification records available by each simulated cutoff. The grouped simulation keeps the source-unit IDs, exact quotes and independent providers. With every attempt completed, it produces the same two locked findings as the per-claim replay.

| Measure | Current per-claim order | Grouped simulation |
|---|---:|---:|
| Whole run | 395 s | 395 s |
| Domain assessment span | 195 s | 160 s |
| Verification span | 240 s | 220 s |
| Adjudication span | 90 s | 40 s |
| First finding eligible to lock | 235 s | 285 s |
| Findings eligible to lock at 250 s | 1 | 0 |

Both orders use 14 calls. A second replay runs the current pipeline and injects a provider timeout at the second claim's primary verification, ending that attempt at 250 seconds on the injected clock. The assessment retains the first locked finding and its evidence. It marks the second claim not verifiable and withholds generated narrative while the deterministic summary still references the retained finding. No fallback reaches transport under the zero-extra allowance.

The grouped simulation still needs 110 seconds of review after the second primary check at 195 seconds, because both claims are open. The existing per-claim calculation at `PRIMARY` with one pending claim reserves 55 seconds. Reusing the serial cursor when counting grouped work would release 55 seconds too early in this example. [Protected review timing](../src/cognitive/claim-review-timing.js)

Full grouping shortens stage spans while delaying the first lock by 50 seconds. Keep the current execution order. A smaller scheduling experiment should prioritize completing earlier claims and verify that the budget reserves time for every open review before work begins on a later claim. The grouped order here is a timing simulation with recorded responses. Provider behavior and restart recovery under a reordered pipeline remain untested.

## Moving only the second primary check

The test swaps two adjacent attempts in the recorded Landing transcript. The second claim's primary check runs after the first claim's recheck and before its adjudication. Every other attempt keeps its relative order, evidence and provider. The unchanged lock code returns the same findings for the completed replay. In the timeout simulation it retains only the first claim's finding, matching the current pipeline's injected timeout result.

| Measure | Current order | Early second primary check |
|---|---:|---:|
| Whole run with both disputes completed | 395 s | 395 s |
| Domain assessment span | 195 s | 195 s |
| Verification span | 240 s | 240 s |
| Adjudication span | 90 s | 75 s |
| First finding eligible to lock, with either primary outcome | 235 s | 250 s |

After the early check at 230 seconds, the successful path still needs 75 seconds for review and another 90 for publication. The 75 seconds include 20 for the first adjudication that the serial 55-second reservation for the second claim alone would omit. The domain, verification and adjudication clocks need another 40, 55 and 75 seconds respectively. If the early check times out at 230 seconds, the first adjudication still needs 20 seconds, followed by 90 for synthesis and fact checking. Both simulated paths fit the fixture's approved run and stage ceilings.

The early check gets exactly 15 seconds if the first finding must lock by 250 seconds. A one-millisecond overrun in the simulation misses the cutoff. The production per-attempt limit is 120 seconds before run, stage, or protected time can impose an earlier deadline. This ordering saves 15 seconds on the adjudication clock and delays the first lock by the same amount. Keep it offline. Next check how forecast review demand is communicated under the existing per-claim order, starting with the reduced Juniper approval preview.

## Rechecked budget scenarios

| Fixture and approved test scenario | Domain span, prior → corrected | Verification span, prior → corrected | Adjudication span, prior → corrected | Default decision |
|---|---:|---:|---:|---|
| Landing, 4 extra attempts | 790 → 1,140 s | 985 → 1,185 s | 400 → 900 s | Blocked |
| Juniper full, 0 extra attempts | 990 → 1,585 s | 1,290 → 1,630 s | 360 → 1,210 s | Blocked |
| Juniper reduced, 0 extra attempts | 380 → 590 s | 515 → 635 s | 140 → 440 s | Now blocked on two stage caps |
| Mixed repository and PDF, 0 extra attempts | 990 → 1,585 s | 1,290 → 1,630 s | 360 → 1,210 s | Blocked |

The reduced Juniper whole-run forecast still fits its default caps. Verification needs 635 seconds against a 600-second cap, and adjudication needs 440 seconds against a 300-second cap. All four replay variants completed under explicit test ceilings for the corrected stage spans. Whole-run forecasts for calls, reserved tokens and elapsed time remain the same for these scenarios.

The exact two-claim match is for the base sequence with zero extra attempts, using simulated timing. Extra attempts use the existing serial allowance. Extending runtime protection to the disputed-claim path and modeling actual recovery and local delays remain separate validation work.
