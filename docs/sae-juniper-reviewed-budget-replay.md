# Juniper reviewed budget replay

The tables below record the original forecast. Corrected stage spans require higher verification and adjudication ceilings for reduced scope, even with zero extra attempts. [Current forecast](sae-interleaved-dispute-timing.md#rechecked-budget-scenarios)

The pinned nested Juniper fixture was replayed at full and reduced scope with the same scripted disputed claim and zero extra attempts. Both runs completed independent solution-fact verification, claim verification and recheck, adjudication, synthesis, and the final fact check. The worker matched the work-plan hash and rendered batches. Reduced scope deliberately excludes the DOCX brief, contradictory addendum, counterevidence store, and executed test record. Its incomplete source coverage remains visible in the outcome.

```bash
node --test --test-name-pattern='Juniper reviewed budget' test/sae-step-a-planning.test.js
```

## Forecast and replay

| Scope | Primary domain batches | Calls, forecast / replay | Reserved tokens, forecast / replay | Elapsed seconds, forecast / replay | Peak tokens in flight |
|---|---:|---:|---:|---:|---:|
| Full | 18 | 94 / 26 | 2,005,263 / 637,902 | 1,785 / 26 | 82,436 |
| Reduced | 7 | 39 / 15 | 804,431 / 334,913 | 790 / 15 | 52,883 |

| Stage | Full calls | Full reserved tokens | Full elapsed seconds | Reduced calls | Reduced reserved tokens | Reduced elapsed seconds |
|---|---:|---:|---:|---:|---:|---:|
| Solution understanding | 1 / 1 | 28,441 / 28,441 | 45 / 1 | 1 / 1 | 26,302 / 26,302 | 45 / 1 |
| Domain assessment | 36 / 19 | 1,018,499 / 513,530 | 990 / 20 | 14 / 8 | 384,396 / 210,644 | 380 / 9 |
| Verification | 37 / 3 | 534,429 / 26,006 | 1,290 / 22 | 15 / 3 | 199,856 / 26,006 | 515 / 11 |
| Adjudication | 18 / 1 | 329,994 / 10,824 | 360 / 1 | 7 / 1 | 119,777 / 10,824 | 140 / 1 |
| Synthesis | 1 / 1 | 43,900 / 28,909 | 45 / 1 | 1 / 1 | 35,100 / 29,938 | 45 / 1 |
| Final fact check | 1 / 1 | 50,000 / 30,192 | 45 / 1 | 1 / 1 | 39,000 / 31,199 | 45 / 1 |

Stage rows show forecast followed by replay. Stage time measures the span from first through last call, including gaps for calls by other stages. The injected clock advances one second per attempt. Replay token totals sum input estimates and output reserves for the attempted requests. Full scope records 3,125 simulated reported tokens and charges 8,678 reserved tokens for a verification call with partial usage. Reduced scope records 1,875 simulated reported tokens across all 15 calls.

The forecast allows a disputed claim from each primary batch. The replay emits one claim and takes its dispute path. Both replays complete within their respective approved stage and run budgets.

## Default limits and coverage

Full scope exceeds default caps for all three scenarios. The zero-extra scenario needs higher test ceilings in the following dimensions.

| Scope | Resource | Default cap | Full scope required |
|---|---|---:|---:|
| Whole run | Reserved tokens | 1,500,000 | 2,005,263 |
| Whole run | Elapsed seconds | 900 | 1,785 |
| Domain assessment | Reserved tokens | 700,000 | 1,018,499 |
| Domain assessment | Elapsed seconds | 600 | 990 |
| Verification | Reserved tokens | 500,000 | 534,429 |
| Verification | Elapsed seconds | 600 | 1,290 |
| Adjudication | Reserved tokens | 200,000 | 329,994 |
| Adjudication | Elapsed seconds | 300 | 360 |

In the original forecast, reduced scope fit defaults with zero extra attempts. Its half scenario exceeded the elapsed-time caps for the run, verification and adjudication, and the call and token caps for fact checking. Maximum added shortfalls in domain elapsed time and adjudication tokens.

The full replay preserves the labeled A1 declarations, B2 implementation and counterevidence, D2 executed-test evidence, and exact F5 obligation at the declared ceiling. B2 storage evidence is absent from B4 routing. The executable domain request p95 and maximum were 8,400 estimated input tokens for full scope and 7,178 for reduced scope. Full scope still exceeds the 8,000 p95 target.

These are paired measurements for one synthetic response path. Near-deadline capacity for independent review, broader response shapes and live timing remain open validation work.
