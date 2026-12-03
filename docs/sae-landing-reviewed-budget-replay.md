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
| Domain assessment | 26 / 14 | 731,858 / 378,123 | 1,140 / 15 | 55,245 |
| Verification | 27 / 3 | 380,926 / 26,575 | 1,185 / 17 | 9,406 |
| Adjudication | 15 / 1 | 267,919 / 11,616 | 900 / 1 | 11,616 |
| Synthesis | 3 / 1 | 115,412 / 29,285 | 225 / 1 | 29,285 |
| Final fact check | 5 / 1 | 216,024 / 31,813 | 225 / 1 | 31,813 |

Replay token totals sum the input estimates and output reserves for requests actually attempted. Twenty attempts supplied simulated usage for a total of 2,000 tokens. The remaining attempt supplied partial usage, so the budget charged its 27,662-token reservation. Per-stage forecast rows each allow for the costliest eligible extras in that stage within the shared allowance. Their sum is not the whole-run forecast.

The replay advances an injected clock by one second per attempted call. Stage spans run from the first through the last call for that stage, including gaps while other stages call providers. These times exercise budget accounting with a repeatable schedule. They provide no sample of provider latency near a deadline.

## Default limits and test-only approval

The 3 December 2026 recheck used `main` at `8d53138`. All three scenarios returned `BLOCKED` with no offered limits. The approval check rejected each scenario with `COGNITIVE_PLAN_INFEASIBLE` before transport. The 11 primary domain batches reserve 298,939 tokens, within the primary targets of 36 calls and 525,000 reserved tokens. The p95 and maximum input estimates are both 7,860 tokens, within the 8,000 p95 target and 12,000 hard input ceiling.

With zero extra attempts, the whole forecast fits the call and token caps at every stage and for the run as a whole. It needs 59 calls and 1,238,711 reserved tokens. These elapsed-time caps block approval.

| Scope | Required elapsed seconds | Default seconds cap |
|---|---:|---:|
| Whole run | 1,160 | 900 |
| Domain assessment | 960 | 600 |
| Verification | 1,005 | 600 |
| Adjudication | 720 | 300 |

The half scenario adds token shortfalls in domain assessment and adjudication and call and token shortfalls in final fact checking. Maximum extra attempts also exceed the whole-run token cap at 1,561,152 reserved tokens. The fixture supplies higher test ceilings for the half scenario. Under those ceilings the maximum scenario remains blocked.

| Scope | Resource | Default cap | Half scenario required |
|---|---|---:|---:|
| Whole run | Elapsed seconds | 900 | 1,340 |
| Domain assessment | Reserved tokens | 700,000 | 731,858 |
| Domain assessment | Elapsed seconds | 600 | 1,140 |
| Verification | Elapsed seconds | 600 | 1,185 |
| Adjudication | Reserved tokens | 200,000 | 267,919 |
| Adjudication | Elapsed seconds | 300 | 900 |
| Final fact check | Calls | 4 | 5 |
| Final fact check | Reserved tokens | 100,000 | 216,024 |

The 21-call replay establishes fit for one bounded transcript under an explicitly reviewed test budget. Live latency and broader response workloads remain unverified.
