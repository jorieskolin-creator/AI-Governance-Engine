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

## Repeated offline preview timing

Each local run prepares Alder once and measures the first `buildBudgetReview` invocation separately from 20 sequential repeats with the same confirmed Intake, packets, policy and default budget. Each timed invocation rebuilds the plan and all three scenarios. Fixture generation, upload encoding, acquisition, parsing, OCR, transport and the equality checks fall outside the timed interval. The test asserts equality of the scenario payloads, preview hash and work-plan hash on every repeat. It reports timing as a diagnostic so host load cannot invalidate the correctness assertions.

| Local run on Node v24.22.3, x86_64 | First preview | Repeat median | Repeat p95 | Repeat maximum |
|---|---:|---:|---:|---:|
| 1 | 88 ms | 72 ms | 79 ms | 81 ms |
| 2 | 98 ms | 68 ms | 77 ms | 83 ms |
| 3 | 88 ms | 75 ms | 87 ms | 96 ms |

All three repeat samples meet the 2,000 ms offline planning p95 target. Each p95 is the 19th value of 20 measurements sorted from fastest to slowest. These figures describe in-process preview generation on the prepared fixture. HTTP upload and live provider latency need separate measurements.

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

## Claim-bearing replay

Under explicit test-only ceilings, the zero-extra scenario completes **26 injected calls** and sums **651,468 reserved tokens** across attempted requests. The worker sends exactly the approved 18 domain batches with the same work items and source-unit IDs. The totals below use rendered input estimates and reserved output capacity.

| Stage | Calls, forecast / replay | Reserved tokens, forecast / replay |
|---|---:|---:|
| Whole run | 94 / 26 | 2,018,986 / 651,468 |
| Solution understanding | 1 / 1 | 54,348 / 54,348 |
| Domain assessment, including F5 rescan | 36 / 19 | 1,005,194 / 507,242 |
| Verification | 37 / 3 | 543,812 / 22,476 |
| Adjudication | 18 / 1 | 321,732 / 9,565 |
| Synthesis | 1 / 1 | 43,900 / 25,816 |
| Final fact check | 1 / 1 | 50,000 / 32,021 |

B2 locks at `IMPLEMENTED` after independent verification of the expiry-cleanup implementation. F5 uses the exact obligation on PDF page 28. It receives two partial verification outcomes, separated by a targeted rescan, and locks at `DECLARED` after adjudication. The fixture checks the sent unit IDs, exact quotes, source-unit hashes and locators, and three distinct providers for F5 extraction, verification and adjudication. The final fact check uses a provider independent of synthesis and preserves both narratives. The report retains the incomplete-assessment gate and publication limitation for mandatory coverage still missing.

The earlier empty-response replay completed 20 injected calls and reserved 561,610 tokens. This two-claim transcript measures one response-dependent path. Maximum claim volume and live provider usage and latency remain open.

This fixture covers deterministic acquisition at the stated volume with text-native PDFs. The separate OCR fixture below covers page provenance and derivatives. Near-deadline independent review and live provider latency remain open measurements.

## HTTP Intake body boundary

A separate local HTTP fixture sends a folder JavaScript file and two text-native PDFs to `POST /api/v2/runs/preflight`. It uses the browser's selection and inventory helpers, its JSON payload shape, and Base64 for the PDFs. Inert embedded PDF data controls file size while keeping the page text small. Each file stays within the 15 MiB per-source cap. [HTTP fixture and assertions](../test/http-router.test.js)

| Request | Decoded files | PDF Base64 overhead | JSON and inventory overhead | Result |
|---|---:|---:|---:|---|
| 26,214,399 bytes, one below 25 MiB | 19,661,412 bytes | 6,552,329 bytes | 658 bytes | HTTP 201, all three sources parsed and text extracted |
| 26,214,401 bytes, one above 25 MiB | 19,661,414 bytes | 6,552,329 bytes | 658 bytes | HTTP 413, no Intake run created |

The accepted run awaits Intake confirmation. The rejected request leaves that run intact. Both requests are offline, with provider transport disabled. The measurement covers the Engine's HTTP handler and current limits.

## Mixed native-text and scanned PDF

The local Linden fixture pairs a two-page governance PDF with a repository JavaScript file. Both files extract successfully with zero technical source losses. Intake obtains the solution name from native text on page 1. Only page 2 uses OCR. The page qualifies on the first attempt and supplies the accountable-owner candidate with a `LOCAL_OCR` reference. Local provenance records page 2, the OCR engine and version, confidence and coordinate-only bounding boxes. Local DLP redacts the synthetic email from the scan.

After Intake confirmation, the PDF summary carries a monitoring signal. The adaptive work plan selects a screened page 2 excerpt for F5 at `DECLARED` and an implementation derivative for B2 at `IMPLEMENTED`. The rendered F5 request includes the page locator and the bounded obligation. The test checks that the original PDF and image bytes, the original email, an unrelated native-text marker, a raw code marker and the OCR boxes stay out of the packet previews, confirmed packets, rendered request and durable checkpoint. Queue preparation clears the local evidence units. The fixture makes zero network calls. [OCR fixture and assertions](../test/ocr-evidence.test.js)
