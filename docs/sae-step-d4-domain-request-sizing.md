# Step D4 domain request sizing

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
