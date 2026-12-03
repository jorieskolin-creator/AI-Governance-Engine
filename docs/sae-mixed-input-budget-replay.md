# Mixed repository and PDF budget replay

The Alder fixture combines a synthetic 100,000-line JavaScript repository with four 28-page, text-native PDFs. It uses the repository selection and scope review helpers, serializes the same JSON shape as the browser and runs deterministic acquisition, Intake confirmation, budget preview and injected adaptive execution. [Fixture and assertions](../test/sae-mixed-input-budget.test.js)

```bash
node --test test/sae-mixed-input-budget.test.js
```

## Intake and evidence

| Measurement | Result |
|---|---:|
| Submitted, parsed, and text-extracted files | 106 |
| Native PDF pages extracted | 112 of 112 |
| Decoded input | 3,353,649 bytes |
| Serialized request with PDF Base64 and scope inventory | 3,499,168 bytes |
| Technical source losses | 0 |
| Intake-qualified / contributing files | 5 / 5 |
| Claim-eligible packet sources / sources selected for primary domain batches | 106 / 7 |
| Derived and approved Intake units / units selected for primary domain batches | 116 / 15 |

The fixture fits within the 25 MiB JSON-body, 15 MiB per-source and 500-page per-PDF limits. The route checks preserved the monitoring obligation from PDF page 28 for F5 at the declared ceiling and the retention implementation at code line 1,000 for B2 at the implemented ceiling. All four PDFs contributed selected units. Text markers present in local code and PDF units were absent from prepared packets, the preview and the prompts observed by the injected transport.

The 106 assessment-bound files reflect sources with claim-eligible packets. The seven sources selected for primary domain batches are a narrower measure of planned use. This fixture verifies the designated evidence and selection counts. Coverage across arbitrary repositories remains open.

## Budget outcome

| Extra attempts | Forecast calls | Forecast reserved tokens | Forecast elapsed | Default decision |
|---|---:|---:|---:|---|
| 0 | 94 | 2,018,986 | 1,785 s | Blocked |
| 4 | 98 | 2,228,278 | 1,965 s | Blocked |
| 8 | 102 | 2,423,650 | 2,145 s | Blocked |

The 18 primary domain batches reserve 485,462 tokens, with p95 and maximum estimated input of 7,941. The primary plan meets the targets of 36 calls, 525,000 reserved tokens and 8,000 estimated input tokens at p95. All three default scenarios offer no approvable budget. The approval check returns HTTP 409 with `COGNITIVE_PLAN_INFEASIBLE` for each scenario before model transport.

Even with zero extra attempts, the forecast reserves a dispute path per possible claim. The rest of the table shows where that scenario exceeds the standard caps. Every zero-extra call cap fits. The four-extra and eight-extra scenarios also exceed the solution-understanding token cap and the final fact-check call and token caps. [Budget forecast implementation](../src/cognitive/budget-review.js)

| Scope | Zero-extra calls / cap | Reserved tokens / cap | Modeled elapsed / cap |
|---|---:|---:|---:|
| Whole run | 94 / 180 | 2,018,986 / 1,500,000 | 1,785 s / 900 s |
| Domain assessment | 36 / 48 | 1,005,194 / 700,000 | 1,585 s / 600 s |
| Verification | 37 / 160 | 543,812 / 500,000 | 1,630 s / 600 s |
| Adjudication | 18 / 32 | 321,732 / 200,000 | 1,210 s / 300 s |

The zero-extra replay completes **20 injected calls** and sums **561,610 reserved tokens** across the attempted requests under explicit test-only ceilings. The transcript returns empty facts and claims to exercise the sized opening, domain and synthesis requests. It therefore supplies no large-fixture sample for response-dependent verification or publication cost. Landing and Juniper cover those branches on their pinned transcripts. [Landing replay](sae-landing-reviewed-budget-replay.md) · [Juniper replay](sae-juniper-reviewed-budget-replay.md)

This fixture covers deterministic acquisition at the stated volume. It uses text-native PDFs and checks the serialized request size locally. OCR, upload limits at the HTTP boundary, near-deadline independent review and live provider latency remain open measurements.
