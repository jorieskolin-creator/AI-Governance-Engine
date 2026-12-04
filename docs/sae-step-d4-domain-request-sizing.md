# Step D4 domain request sizing

## Provider usage attribution

The offline adapter test feeds seven response cases per provider through the structured client, including completed responses, generation-limit stops, inconsistent reasoning counts, missing generation totals and missing usage. OpenAI provides reasoning under `output_tokens_details`. Moonshot uses `completion_tokens_details`. [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) · [Kimi Chat Completions API](https://platform.kimi.ai/docs/api/chat)

| Counter | What an authorized canary can compare |
|---|---|
| `usage.outputTokens` | Total generated tokens reported by the provider, including reasoning. Compare with `parameters.maxOutputTokens` for the same attempt. |
| `usage.reasoningTokens` | Reported reasoning count when the generation and reasoning counts are both valid and consistent. |
| `usage.visibleOutputTokens` | Generated tokens minus reasoning tokens. An explicit zero is a measured value. The field is absent when the split is unavailable. |
| `usage.totalTokens` | Provider total or the existing input-plus-generation sum when both counts are available. This is the single amount charged to the stage and run. |
| `failureCode`, `retry` and `routeAttempt` | Separate completed attempts from generation-limit stops, repairs and fallbacks. Count each transmitted attempt once. |

A branch with incomplete structured output retains its numeric usage when the provider supplies it. With no determinable total, the existing conservative estimate settles the charge and increments `unknownUsageAttempts`. The two optional counters add no separate budget charge, and traces contain no reasoning text. Compare each route with its own generation allowance and report how many attempts have usable breakdowns. Live usage and output quality at lower limits remain unmeasured.

## Augmented Juniper reservation breakdown

**Baseline** `main` at `960860c`, after PR #111. The measurement uses the same 20 planned batches, one-claim bound, approved Intake, paired F5 evidence and LEGACY routes as the sizing trial below. A primary reservation counts the first route's normal attempt per batch. The all-eligible envelope counts every normal and schema-repair attempt on both routes. The offline test reconciles the component totals to the planner and preserves the existing request-hash, work-item, evidence and citation checks.

| Primary reservation | Calls | Estimated input | Configured output | Total | Above 525,000 target |
|---|---:|---:|---:|---:|---:|
| Executable renderer | 20 | 146,518 | 400,000 | 546,518 | 21,518 |
| Offline compact renderer | 20 | 137,513 | 400,000 | 537,513 | 12,513 |
| Offline compact renderer with F5 rows | 20 | 137,448 | 400,000 | 537,448 | 12,448 |
| F5 portion with rows | 1 | 9,025 | 20,000 | 29,025 | — |
| Other batches in the F5 row experiment | 19 | 128,423 | 380,000 | 508,423 | — |

| Eligible attempts with F5 rows | Calls | Estimated input | Configured output | Total | F5 input |
|---|---:|---:|---:|---:|---:|
| Moonshot normal | 20 | 137,448 | 400,000 | 537,448 | 9,025 |
| Moonshot repair | 20 | 138,456 | 400,000 | 538,456 | 9,076 |
| OpenAI normal | 20 | 137,776 | 400,000 | 537,776 | 9,042 |
| OpenAI repair | 20 | 138,782 | 400,000 | 538,782 | 9,092 |
| **All eligible** | **80** | **552,462** | **1,600,000** | **2,152,462** | — |

Each rendered request sets a 20,000-token generation limit and requests high reasoning effort. The planner adds that single allowance to its rendered input estimate. It assigns no separate numeric reasoning reserve. OpenAI documents reasoning within its output limit. Moonshot documents a completion limit and a reasoning-token count within reported completion usage. The offline measurement cannot determine the split between reasoning and visible output or how close either provider gets to truncation. [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) · [Kimi Chat Completions API](https://platform.kimi.ai/docs/api/chat)

The configured output allowance accounts for 74.4% of the row trial's primary reservation. With that allowance intact, the total input estimate would need to fall by 12,448 tokens across the stage. Even a zero input charge for F5 alone would leave a 3,423-token gap. The 80-attempt envelope also exceeds the 48-call hard cap independently of token sizing. Treat these numbers as diagnostic. Before changing the generation allowance, verify that provider usage counts can distinguish visible output from reasoning and that the assessment retains exact citations and completed criteria at any proposed limit.

## F5 work-item row layout

**Baseline** `main` at `c3e8488`, after PR #78. This offline experiment layers a shared column list and a short decoding instruction onto the previous work-item compaction, only for the F5 family in the two executable plans. The test reconstructs every original object, including the exact question, ID, parent, and dimension. It checks that all surrounding prompt text and byte counts remain identical, including scoped criteria, source units and citations, the response schema, and repair instructions. The obligation and exemption retain their approved `DECLARED` ceiling. Both eligible LEGACY adapters use their original output reserve.

| Estimated input tokens for F5 | Pinned, compact → rows | With exemption and controls, compact → rows |
|---|---:|---:|
| Moonshot normal | 7,937 → 7,872 | 9,090 → 9,025 |
| Moonshot repair | 7,987 → 7,923 | 9,140 → 9,076 |
| OpenAI normal | 7,953 → 7,889 | 9,106 → 9,042 |
| OpenAI repair | 8,003 → 7,939 | 9,156 → 9,092 |

| Executable plan | Primary batches | Input p95 / max, compact → rows | Primary reserved tokens, compact → rows | All-eligible attempts with rows |
|---|---:|---:|---:|---:|
| Pinned Juniper | 18 | 8,003 / 8,003 → 7,939 / 7,939 | 481,500 → 481,435 | 72 calls / 1,928,142 reserved tokens |
| Juniper with F5 exemption and controls | 20 | 7,807 / 9,156 → 7,807 / 9,092 | 537,513 → 537,448 | 80 calls / 2,152,462 reserved tokens |

The OpenAI repair saves another 193 serialized bytes. Pinned Juniper meets the 8,000 offline p95 target. The augmented sample still has an F5 outlier, and the stage remains 12,448 tokens above the 525,000 primary reservation target. Both samples fit the 12,000 hard input ceiling and exceed the all-eligible domain caps of 48 calls and 700,000 reserved tokens.

The remaining gap has two measurable bounds.

- The augmented OpenAI repair weighs 27,083 serialized bytes. Its work items and scoped criteria account for 1,806 and 1,372 bytes. Even subtracting both sections in full leaves 23,905 bytes, equivalent to 8,033 estimated tokens with the current estimator. Those sections are required by the assessment.
- Giving the augmented F5 primary request a theoretical input charge of zero, with its output reserve and all other batches intact, leaves 528,423 primary reserved tokens. F5-only input sizing cannot close the stage gap.

Keep both renderer variants offline. The test verifies byte and work-item equivalence with zero transport. Output quality with the row layout needs separate validation. Carry the remaining sizing and stage gaps forward. The next plan step is to expose the selected work and evidence by domain so the remaining reservation can be traced to its specific batches and dispositions before evaluating wider changes.

## Remeasurement on executable bindings

**Baseline** `main` at `104840f`, after PR #77. The same offline command below now measures the executable adaptive plan for both full-scope fixtures and repeats the earlier criterion-targeted trial alongside it. Each comparison freezes the batches, work items, selected evidence and eligible LEGACY routes. The renderer experiment changes only the work-item section. It does not replan the batches.

| Fixture and bindings | Primary batches | Primary reserved tokens, current → compact | Input p95 / max, current → compact | Compact all-eligible attempts |
|---|---:|---:|---:|---:|
| Pinned Juniper, executable | 18 | 490,505 → 481,500 | 8,400 / 8,400 → 8,003 / 8,003 | 72 calls / 1,928,399 reserved tokens |
| Juniper with F5 exemption and controls, executable | 20 | 546,518 → 537,513 | 8,115 / 9,553 → 7,807 / 9,156 | 80 calls / 2,152,719 reserved tokens |
| Pinned Juniper, criterion-targeted trial | 13 | 353,187 → 347,698 | 8,400 / 8,400 → 8,003 / 8,003 | 52 calls / 1,392,524 reserved tokens |
| Juniper with F5 exemption and controls, criterion-targeted trial | 13 | 356,867 → 351,377 | 9,252 / 9,252 → 8,856 / 8,856 | 52 calls / 1,407,243 reserved tokens |

The engine computes p95 from the worst eligible repair estimate in each batch. P95 is the maximum for 18 batches and the second-highest for 20 batches. With compaction, F5 is the only batch over 8,000 in each of the four samples. The augmented executable sample therefore meets the aggregate input target while every F5 attempt still exceeds 8,000.

| Executable F5 attempt | Pinned, current → compact | With exemption and controls, current → compact |
|---|---:|---:|
| Moonshot normal | 8,333 → 7,937 | 9,486 → 9,090 |
| Moonshot repair | 8,383 → 7,987 | 9,536 → 9,140 |
| OpenAI normal | 8,349 → 7,953 | 9,502 → 9,106 |
| OpenAI repair | 8,400 → 8,003 | 9,553 → 9,156 |

The test reconstructs every question and work item, matches the original serialized request hashes to the plan, and checks byte-identical criteria, packet content, citations and repair text. It verifies the original F5 obligation and exemption excerpts against their approved units at the `DECLARED` ceiling. All requests fit the 12,000 hard input ceiling, and output reserves stay intact. The test makes no transport calls. The separate pinned Juniper reviewed replays still match the approved work plan and complete independent verification and fact-checked publication through injected transport.

Keep the renderer trial offline. The pinned sample still misses the p95 target, and the augmented executable sample exceeds the 525,000 primary reservation target by 12,513 tokens even with compaction. All four all-eligible envelopes exceed the default domain hard caps of 48 calls and 700,000 reserved tokens. The augmented executable OpenAI repair would need another 3,468 serialized bytes of savings to reach 8,000 with the current estimator. Isolate that request in the next sizing experiment and preserve the original question text, evidence payload and citations. Measure the effect on both the per-batch tail and the stage reservation before proposing adoption.

## Original experiment

**Baseline** `main` at `b88d04e`, after PR #57. This offline experiment uses the full pinned Juniper fixture and the variant with a monitoring-review obligation, its exemption, and negative controls. It renders all planned D3 batches through the existing LEGACY primary and fallback adapters, with normal and schema-repair attempts. Both variants use the same approved Intake, Knowledge Base, criterion selection, claim bound, routes and budgets as D3.

```bash
SAE_STEP_D4_DETAILS=1 node --test --test-reporter=tap --test-name-pattern='Step D4' test/sae-step-a-planning.test.js
```

The diagnostic prints route and criterion identifiers, counts, sizes and byte totals. It uses synthetic inputs and asserts zero transport. The renderer's estimate is `ceil(serialized body bytes / 3) + 64`. Component attribution below uses escaped wire bytes and the adapter's serialized response schema. Output reservations are accounted for separately from input estimates.

## Lossless rendering trial

The trial omits the per-item `id` alias for `objectId`, the domain repeated in the task heading, and `title` when it exactly matches `question`. Each work item reconstructs to the original object. For every eligible route and both attempt types, the test matches the baseline request hash to the D3 plan and checks that all candidate prompt text outside the work-item section is byte-identical. This preserves the scoped criteria, approved Intake and all selected source units. The augmented F5 batch still contains both original excerpts at the `DECLARED` ceiling, alongside the paired anti-pattern work. Each packet passes the existing provider evidence check.

| Fixture | Primary calls | Primary reserved tokens, before → after | Input p95 / max, before → after | Modeled all-eligible attempts after |
|---|---:|---:|---:|---:|
| Pinned Juniper | 14 → 14 | 378,705 → 373,217 | 8,400 / 8,400 → 8,003 / 8,003 | 56 calls / 1,494,731 reserved tokens |
| Juniper with F5 exemption and negative controls | 14 → 14 | 382,385 → 376,896 | 9,252 / 9,252 → 8,856 / 8,856 | 56 calls / 1,509,450 reserved tokens |

The p95 is the maximum for these 14-batch samples. After compaction, **F5 is the only batch over 8,000** in either variant. Every request stays under the 12,000-token input cap. The all-eligible attempt envelopes still exceed the 48-call and 700,000-token domain caps, so this experiment leaves whole-run feasibility open.

### Worst eligible request by domain

| Domain | Planned calls per fixture | Pinned before → after | With controls before → after |
|---|---:|---:|---:|
| A | 3 | 6,686 → 6,286 | 7,632 → 7,323 |
| B | 5 | 8,106 → 7,715 | 8,106 → 7,715 |
| C | 0 | — | — |
| D | 5 | 7,481 → 7,107 | 8,039 → 7,665 |
| E | 0 | — | — |
| F | 1 | 8,400 → **8,003** | 9,252 → **8,856** |

The B2 batch drives the B maximum in both fixtures, and D4 drives the D maximum in the augmented fixture. OpenAI repair is the worst F5 route. In the pinned trial, both normal requests and the Moonshot repair fit the target, with only OpenAI repair remaining over it. In the augmented trial all four F5 attempts remain over target.

| F5 adapter and attempt | Pinned before → after | With controls before → after |
|---|---:|---:|
| Moonshot normal | 8,333 → 7,937 | 9,186 → 8,789 |
| Moonshot repair | 8,383 → 7,987 | 9,236 → 8,840 |
| OpenAI normal | 8,349 → 7,953 | 9,202 → 8,806 |
| OpenAI repair | 8,400 → 8,003 | 9,252 → 8,856 |

### What drives the F5 size

| Component, serialized bytes on OpenAI repair | Pinned before → after | With controls before → after |
|---|---:|---:|
| Work items, including exact question text | 3,188 → 1,999 | 3,188 → 1,999 |
| Scoped criteria | 1,372 → 1,372 | 1,372 → 1,372 |
| Approved Intake unit | 8,762 → 8,762 | 8,762 → 8,762 |
| Other selected evidence and packet markers | 6,873 → 6,873 | 9,431 → 9,431 |
| Instructions and section markers | 2,425 → 2,425 | 2,425 → 2,425 |
| Repair instruction | 151 → 151 | 151 → 151 |
| Response schema | 1,963 → 1,963 | 1,963 → 1,963 |
| Adapter overhead | 272 → 272 | 272 → 272 |
| **Total** | **25,006 → 23,817** | **27,564 → 26,375** |

The selected evidence accounts for about 69% of the compact augmented request. With the existing estimator it needs another 2,567 wire bytes of savings to reach 8,000 input tokens. F5 is already one criterion family, so splitting between families cannot reduce this batch. The evidence and criterion text remain pinned for any subsequent experiment. Carry the remaining size gap into whole-run planning. Keep A1 packet eligibility and the B4 binding false positive as separate changes.

The candidate exists only in the test. The executable D3 request renderer, route policy, budgets and release controls retain their existing behavior.
