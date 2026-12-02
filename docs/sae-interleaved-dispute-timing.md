# Stage timing for interleaved disputes

This replay uses the Landing inputs with an added monitoring declaration and a test-only Knowledge Base subset for the B2 and F5 criterion families. It runs one planned extraction batch and one disputed claim for each family, uses an injected clock, and selects the reviewed zero-extra-attempt scenario under default caps. Every attempt takes the modeled time. Both claims complete independent verification, rescan, recheck, adjudication, and fact-checked publication. [Replay](../test/domain-execution-plan.test.js)

```bash
node --test --test-name-pattern='two interleaved disputes' test/domain-execution-plan.test.js
```

## Forecast and replay

| Clock | Forecast | Simulated span | Difference |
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

Default caps allow both claims to finish in this fixture. A stage cap close to the forecast can leave less time than the modeled work requires. Correct the preview's stage spans for claim-by-claim order before extending elapsed-time protection to the dispute path. This replay measures the zero-extra path with simulated timing. Recovery timing, local waiting time, and live provider latency are outside this measurement.
