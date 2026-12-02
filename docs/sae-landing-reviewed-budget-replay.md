# Landing reviewed budget replay

The pinned Landing fixture exercises the approved adaptive plan against the same injected responses as the earlier whole-run benchmark. The replay starts with confirmed Intake, selects a reviewed budget, and checks the worker's work-plan hash and rendered batch requests. It covers a schema repair and a provider fallback, independent solution-fact verification, claim verification and recheck, adjudication, synthesis, and the final fact check. The result retains exact evidence links and a fact-checked narrative.

Run the replay locally with:

```bash
node --test --test-name-pattern='Landing-style reviewed budget replays' test/domain-execution-plan.test.js
```

## Forecast and replay

The selected scenario allows four extra attempts, half of the configured eight. The replay uses two of them for the repair and fallback. The claim rescan and independent recheck are part of the planned dispute path. The preview budgets for up to 11 candidate claims with a dispute path for each. The transcript returns one candidate and follows its dispute path.

| Scope | Calls, forecast / replay | Reserved tokens, forecast / replay | Elapsed seconds, forecast / replay | Replay peak reserved in flight |
|---|---:|---:|---:|---:|
| Whole run | 63 / 21 | 1,411,735 / 503,702 | 1,340 / 21 | 55,245 |
| Solution understanding | 3 / 1 | 78,954 / 26,290 | 225 / 1 | 26,290 |
| Domain assessment | 26 / 14 | 731,858 / 378,123 | 790 / 15 | 55,245 |
| Verification | 27 / 3 | 380,926 / 26,575 | 985 / 17 | 9,406 |
| Adjudication | 15 / 1 | 267,919 / 11,616 | 400 / 1 | 11,616 |
| Synthesis | 3 / 1 | 115,412 / 29,285 | 225 / 1 | 29,285 |
| Final fact check | 5 / 1 | 216,024 / 31,813 | 225 / 1 | 31,813 |

Replay token totals sum the input estimates and output reserves for requests actually attempted. Twenty attempts supplied simulated usage for a total of 2,000 tokens. The remaining attempt supplied partial usage, so the budget charged its 27,662-token reservation. Per-stage forecast rows each allow for the costliest eligible extras in that stage within the shared allowance. Their sum is not the whole-run forecast.

The replay advances an injected clock by one second per attempted call. Stage spans run from the first through the last call for that stage, including gaps while other stages call providers. These times exercise budget accounting with a repeatable schedule. They provide no sample of provider latency near a deadline.

## Default limits and test-only approval

All three previews exceed default caps. Even with zero extra attempts, the forecast needs 1,160 seconds for the run, 610 seconds for domain assessment and 805 seconds for verification. The half scenario needs the following ceilings above defaults. The fixture supplies ceilings for this scenario only. The maximum scenario remains blocked.

| Scope | Resource | Default cap | Half scenario required |
|---|---|---:|---:|
| Whole run | Elapsed seconds | 900 | 1,340 |
| Domain assessment | Reserved tokens | 700,000 | 731,858 |
| Domain assessment | Elapsed seconds | 600 | 790 |
| Verification | Elapsed seconds | 600 | 985 |
| Adjudication | Reserved tokens | 200,000 | 267,919 |
| Adjudication | Elapsed seconds | 300 | 400 |
| Final fact check | Calls | 4 | 5 |
| Final fact check | Reserved tokens | 100,000 | 216,024 |

This replay establishes fit for one bounded transcript under an explicitly reviewed test budget. Whole-run fit under default caps, a broader response envelope, and protected elapsed time for required independent review remain open.
