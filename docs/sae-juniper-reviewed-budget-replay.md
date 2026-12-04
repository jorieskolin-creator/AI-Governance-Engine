# Juniper reviewed budget replay

## Full-scope default-cap recheck

The 3 December 2026 recheck used `main` at `5d6e436`, the pinned nested Juniper fixture and the default reviewed budget. All three scenarios returned `BLOCKED` with no offered limits. The approval check rejected each scenario with `COGNITIVE_PLAN_INFEASIBLE` before transport. The zero-extra forecast identified these shortfalls.

| Scope | Required reserved tokens | Default token cap | Required elapsed seconds | Default seconds cap |
|---|---:|---:|---:|---:|
| Whole run | 2,005,263 | 1,500,000 | 1,785 | 900 |
| Domain assessment | 1,018,499 | 700,000 | 1,585 | 600 |
| Verification | 534,429 | 500,000 | 1,630 | 600 |
| Adjudication | 329,994 | 200,000 | 1,210 | 300 |

The 94 whole-run and 36 domain calls fit the default caps of 180 and 48 calls, respectively. Half and maximum extra attempts also exceed the final fact-check call and token caps. Stage elapsed time is measured from the first to the last call in that stage, including time spent in other stages between those calls.

The 18 primary domain batches reserve 490,505 tokens and meet the primary targets of 36 calls and 525,000 reserved tokens. The p95 and maximum input estimates are both 8,400 tokens, which exceeds the 8,000 p95 target and remains inside the 12,000 hard input ceiling.

Raising the test ceilings for calls, reserved tokens, and elapsed time does not make this plan approvable. Queue admission and every budget scenario stay blocked because the domain request p95 is 8,400 estimated input tokens, above the 8,000 target. Approval returns `COGNITIVE_PLAN_INFEASIBLE` before transport. The 12,000 hard input ceiling and the 48-call domain guardrail are unchanged. The reduced-scope replay below is the fixture at or under 8,000. Its p95 is 7,178, so this rule does not block it.

```bash
node --test --test-name-pattern='Juniper full scope cannot be queued' test/sae-step-a-planning.test.js
```

## Reduced-scope stage timing

The zero-extra forecast for seven planned primary batches reserves an independent dispute path for seven possible claims. Its 39 calls, 804,431 reserved tokens and 790 seconds fit the whole-run default caps. Verification and adjudication exceed their stage caps because their elapsed clocks include work by other stages.

| Stage | Own attempts | Work by other stages inside the span | Elapsed span | Default cap | Shortfall |
|---|---:|---|---:|---:|---:|
| Verification | 240 s | 135 s domain extraction, 140 s rescans, 120 s adjudication | 635 s | 600 s | 35 s |
| Adjudication | 140 s | 120 s rescans, 180 s claim verification and rechecks | 440 s | 300 s | 140 s |

Verification opens at the solution-fact check and ends at the final claim recheck. Its span includes all seven rescans and the first six adjudications. The adjudication span begins after the first claim's recheck and includes the six later claim reviews up to and including their adjudications. Summing the stage spans would count overlapping time twice.

The pinned replay uses one injected dispute and one second per attempt. Its verification clock spans 11 seconds, including three seconds for its own calls and eight for domain assessment. Its single adjudication takes one second. Under the reviewed test ceilings, the replay locks the exact cited evidence with three independent providers, fact-checks the narrative and retains the incomplete source-coverage gate. The replay verifies that response path. The table describes the seven-dispute forecast rather than measured provider latency.

A test-only schedule can examine grouping primary checks, rescans, rechecks and adjudications while keeping each claim's dependencies. With the same modeled attempt durations and no additional parallelism, that order would bring verification to 515 seconds and adjudication to 140 seconds within the same 790-second run. Before considering a runtime change, verify that the schedule preserves exact citations, independent provider selection, protected review time and the outcomes already locked when a later attempt is interrupted. [Stage timing model](sae-interleaved-dispute-timing.md)

```bash
node --test --test-name-pattern='Juniper reviewed budget.*reduced scope' test/sae-step-a-planning.test.js
```

## Original paired replay

The following tables record the original forecast. Corrected stage spans require higher verification and adjudication ceilings for reduced scope, even with zero extra attempts. [Corrected stage-span forecast](sae-interleaved-dispute-timing.md#rechecked-budget-scenarios)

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

The reduced replay preserves the labeled evidence that remains in that scope. The executable domain request p95 and maximum were 8,400 estimated input tokens for full scope and 7,178 for reduced scope. Full scope cannot be queued or approved while its p95 exceeds the 8,000 target. Reduced scope is not blocked by this rule.

These are paired measurements for one synthetic response path. Near-deadline capacity for independent review, broader response shapes and live timing remain open validation work.
