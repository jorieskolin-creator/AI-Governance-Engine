# Step A — offline evidence and cognitive execution baseline

**Review checkpoint:** Step A only, from `main` at `be6a8f6a8be9` (PR #45). The revised plan was read from the authoritative User VFS file at sequence 19. This delivery adds two offline tests and this report; no runtime, UI, public API, durable schema, handoff, routing default, budget limit, or deployment changes. No protected case attachments were used.

## Reproduce

From a checkout with the locked dependencies installed:

- `node --test --test-reporter=tap test/sae-step-a-planning.test.js test/sae-step-a-verification.test.js`
- For per-batch criterion IDs, opaque source-unit IDs, and sizes per eligible route: `SAE_STEP_A_DETAILS=1 node --test --test-reporter=tap test/sae-step-a-planning.test.js`.
- To rerun the unchanged Landing-style safety/coverage regressions and historical call guardrail: `node --test test/evidence-acquisition.test.js test/evidence-egress.test.js test/domain-execution-plan.test.js`.
- Repository gate after staging intended files: `pnpm run check`.

Both new tests use real preflight, approval, evidence and pipeline code, injected transports, and a fetch trap. Diagnostic output is restricted to fixture aliases, opaque IDs, criterion IDs, configured route identities, closed reasons and counts/timings. The harness does not print prompts, evidence text, model replies or exception messages, and does not write a database or retain raw evidence in a run after the release boundary. The only fixture is synthetic; no source artifacts from the reported runs are in this PR.

## 1. Acquisition baseline

The fixture contains an outer folder, a nested application with a README/manifest, a separate purpose DOCX, a contradictory purpose addendum, store/cleanup code and a separate archive writer, static test code, a scoped passing test record, a copied fixture and generic install notes. Rooted and nested comparisons keep the bytes and outer documents the same; they change only the submitted relative paths for application files and the corresponding root labels. Reduced scope separately excludes the DOCX, addendum, archive writer and execution record, with reviewed inventory rules; it does not hide or reclassify them as absent evidence.

| Acquisition observation | Rooted full (11 parsed/extracted) | Nested full (11 parsed/extracted) | Nested reduced (7 parsed/extracted, 4 user exclusions) |
|---|---|---|---|
| README / package manifest | Declaration / implementation; both name sources | Context only / implementation; neither contributes a name | Same as nested full |
| Standalone purpose DOCX | Extracted, context only | Extracted, context only | Excluded |
| Name candidate | Candidate, from README and manifest | Unknown | Unknown |
| Purpose candidate | Conflict: README and addendum disagree | Addendum alone; the missing competing observation is not corroboration | Unknown |
| Code / static test / executed test record | Implemented ceiling / implemented ceiling / tested ceiling for recorded scope only | Same | Executed record excluded; no substitute from test code |
| Copied fixture / generic install notes | Reference only / context only | Same | Same |

The declaration can inform intent, not establish implementation. The scoped record cannot establish live operation, coverage beyond its scope or the absence of an anti-pattern. No fixture or generic notes qualify for a claim. Moving the application to the assessed root changes deterministic acquisition without changing file contents; it does not recover the standalone DOCX. This does not prove that the real case's DOCX contained usable declarations. The original Landing-style screening and planning fixtures were not changed; no sibling repository was opened.

## 2. Planning comparison

All four planning runs use the nested selection, with identical human-confirmed Intake values, resolutions and effective dossier. Provenance, source coverage, and snapshot hashes properly differ by scope. The bundled snapshot is `ai-governance-instrument-1.0.0-kb-unpublished`, release `ASSESSMENT_OBJECTS_NOT_PUBLISHED`, manifest `e1aa5f0c559535ef160fa99b6014e7bf269d6375b93ec627af7c88c6e69370b0`. The same offline LEGACY policy and approvals are used (domain: Moonshot/Kimi primary and OpenAI fallback; solution/synthesis: Moonshot then xAI; verifier/fact check: OpenAI then xAI; adjudication still requires a third independent provider). This is not a claim about production routing or the active release there.

The fixture explicitly bounds **both** modes to one candidate claim per batch and concurrency 3, with unchanged caps (48 domain calls, 700,000 stage tokens; 180 run calls, 1.5M run tokens, 15 minutes). The same internal review holds allocate 32 calls / 240k tokens to verification and 32 calls / 200k tokens to adjudication within the existing caps. These are test allocations, not tuning recommendations. Fixed counts come from actual request construction with injected empty replies; the local admission floor matched in this case, which had no ambiguous routing call. That does not establish that semantic routing can never expand fixed work. Adaptive counts come from the existing planner and match the requests sent to the mock by criterion IDs and exact source-unit sets. For every domain all 45 applicable machine items are accounted for as requested or not requested; a request with an empty claim response provides no assurance.

**Calls and listed machine items** (each cell `calls / items`):

| Selection + mode | A | B | C | D | E | F | Total; no request |
|---|---:|---:|---:|---:|---:|---:|---:|
| Full fixed | 4 / 45 | 4 / 45 | 4 / 45 | 4 / 45 | 0 / 0 | 4 / 45 | 20 / 225; 45 |
| Full adaptive | 3 / 27 | 5 / 45 | 3 / 45 | 5 / 45 | 0 / 0 | 3 / 45 | 19 / 207; 63 |
| Reduced fixed | 0 / 0 | 4 / 45 | 0 / 0 | 4 / 45 | 0 / 0 | 4 / 45 | 12 / 135; 135 |
| Reduced adaptive | 0 / 0 | 4 / 36 | 0 / 0 | 2 / 18 | 0 / 0 | 1 / 9 | 7 / 63; 207 |

**Rendered reservations** are input heuristic plus configured output allowance, not billed usage or an independent reasoning estimate. Input p95/max use the worst eligible normal/repair route envelope per batch (including adapter/schema overhead). All rows below have different small sample counts; these are not provider percentiles.

| Selection + mode | Primary domain reserved | Input p95 / max | Whole-run minimum calls | Opening + domain + holds, before review | Admission p95 (n=10) |
|---|---:|---:|---:|---:|---:|
| Full fixed | 696,227 | 16,007 / 16,187 | 23 | 85 calls / 1,164,731 tokens | 17 ms |
| Full adaptive | 516,023 | 8,400 / 8,400 | 22 | 84 calls / 984,527 tokens | 92 ms |
| Reduced fixed | 409,073 | 14,635 / 14,635 | 15 | 77 calls / 875,404 tokens | 7 ms |
| Reduced adaptive | 188,370 | 7,178 / 7,178 | 10 | 72 calls / 654,701 tokens | 35 ms |

Per-domain reserved tokens / maximum estimated input, for cross-checking the individual batches (`—` means no request):

| Selection + mode | A | B | C | D | E | F |
|---|---:|---:|---:|---:|---:|---:|
| Full fixed | 135,956 / 14,297 | 141,994 / 15,919 | 133,246 / 13,805 | 142,090 / 16,007 | — | 142,941 / 16,187 |
| Full adaptive | 79,333 / 6,686 | 137,079 / 8,106 | 81,807 / 7,845 | 133,960 / 7,481 | — | 83,844 / 8,400 |
| Reduced fixed | — | 136,806 / 14,622 | — | 135,533 / 14,368 | — | 136,734 / 14,635 |
| Reduced adaptive | — | 107,711 / 7,110 | — | 53,548 / 6,862 | — | 27,111 / 7,178 |

The harness also prints selected and unselected fixture aliases and stage attempt/usage counts. The timing sample is local Node 24 wall time for admission only, excluding parsing, not deployment latency. The published targets still stand: ≤36 primary domain calls, ≤525k reserved primary domain tokens, ≤8k p95 and no eligible request >12k estimated input, and ≤2s offline planning p95. Full fixed exceeds the token target and both size targets; full adaptive clears the call and token targets but misses input p95. Reduced adaptive meets those numerical domain targets at materially worse coverage, not the offline exit bar. All four admission results were `NOT_RULED_OUT`, not promises of end-to-end feasibility. The historical 62-vs-48 rejection remains a separate guardrail test; it does not identify the Interactive CV plan.

**Expected binding vs co-selection.** The hand labels in the test come from source meaning and criterion definitions, not the planner:

- `CTRL-A1`: the same-subject README and DOCX should be available alongside the conflicting addendum as declarations. Both full modes co-select only the addendum; the two extracted context-only sources have no claim-eligible packet. All three are unavailable to that criterion in the reduced comparison (two exclusions, one qualification gap).
- `CTRL-B2`: store, expiry cleanup and archive counterevidence should be considered together. Both full modes co-select all three; both reduced modes lose the archive writer, the counterevidence that prevents treating cleanup as system-wide.
- `CTRL-D2`: both full modes co-select the scoped executed record; neither reduced mode can. Static test code is not a replacement. Overall, both full modes co-select **5 of 7** hand-labeled pairs; both reduced modes co-select **2 of 7**. Every labeled pair is accounted for, but target evidence retention is not met.
- Negative probes: both modes send the store summary to unrelated `CTRL-B4` in this fixture. The full fixed packet also co-selects the test record for unrelated `CTRL-D1`; full adaptive does not. A separate derived unit from a source can be omitted even if another unit from the same source binds; adaptive omission reasons are recorded per unit. Neither mode verifies any of these pairs. `CTRL-E2` (no recourse record) and `CTRL-D5` (no recovery evidence) remain unsupported; today fixed can mark a no-request item as `ASSESSED / NO_EVIDENCE_FOUND`, whereas an unbound adaptive item is `UNKNOWN`. Neither means a positive result or a verified absence. No findings were locked and no comparison recommended favorable readiness or formal approval.

**Whole-run gaps.** The empty-response run sent one solution request, one synthesis request and one final fact-check request in every mode, and no solution-fact or claim review work. The before-review column accounts for the configured holds without counting them as actual calls. The opening and domain totals do not size solution-fact review, response-dependent claim verification, adjudication, rescans, repairs, or publication under non-empty context. Fixed mode additionally has no pinned pre-admission per-batch renderer. In the adaptive contingency stress model, the full scope already exceeds the domain and whole-run call/token/time caps on the known subtotal (114 domain calls including modeled rescans vs 48; 274 run calls vs 180); reduced adaptive still exceeds modeled domain token/time and whole-run time caps. These intentionally adverse assumptions are not expected runtime usage. Estimates for actual independent-review token needs and the response-dependent stages are missing, not zero. A low-yield empty-response synthesis/fact-check pair demonstrates that those two calls can occur without findings; it does not justify skipping fact-checking of a generated narrative that is published.

## 3. Isolated solution fact verification

These tests enter the processing pipeline with approved synthetic packets; they exercise the substep, not whether such route failures would have been screened out at HTTP queue admission. The test observes the actual policy selection, reservation, injected transport, model execution trace, transmission ledger, verification result and parent checkpoint. No exception/response bodies are published. The `routeAndClient` window starts at verifier route selection and ends at its return/error; it is not the broader parent interval. The output separates attempt latency, completed/failed attempts, usage reported/not reported, repairs and fallback. `null` is used for a window with no attempt; synthetic fast attempts can round down to 0 ms. The fixture can show that no attempt was made; it cannot measure a live provider deadline or usage.

| Condition | Verification marker in `failedStages` | Transport / completed attempts | Candidate promoted? |
|---|---|---:|---|
| No facts; separately, invalid local citation | None; no eligible candidate | 0 / 0 each | No |
| No independent route; separately, cited packet not authorized for an independent route | `SOLUTION_FACT_VERIFICATION` | 0 / 0 each | No |
| Verification call cap; separately, rendered token reservation too large for stage cap | `SOLUTION_FACT_VERIFICATION` | 0 / 0 each | No |
| Both eligible routes rate limited | `SOLUTION_FACT_VERIFICATION` | 2 / 0 | No |
| Invalid structured response on both routes (one schema repair each) | `SOLUTION_FACT_VERIFICATION` | 4 / 0 | No |
| Schema-valid reply omits the eligible fact ID | `SOLUTION_FACT_VERIFICATION_INCOMPLETE` | 1 / 1 | No |
| Verifier rejects; separately, purported support checks an out-of-scope citation | None; unresolved fact, not a verified result | 1 / 1 each | No |
| Supported with exact in-scope citation from independent provider | None | 1 / 1 | Yes, solution context only |
| Primary rate limited, independent fallback supports exact citation | None | 2 / 1 | Yes, solution context only |

The size case concerns the rendered token reservation, not a claimed independent verifier input-size cap. The sample requested 7,403 reserved tokens under a deliberately constrained 6,000-token stage cap; no transport or fallback occurred. Rate-limited and malformed attempts in these mocks carried no usage; returned schema-valid responses carried fabricated usage. The success cases produced verified solution context, not locked A–F findings. All scenarios returned a result and an outer `SOLUTION_UNDERSTANDING: COMPLETED` checkpoint. In the nonfatal catch the Engine applies empty results and can record a missing-result integrity issue while the failure marker is still `SOLUTION_FACT_VERIFICATION`; it does not enter the valid-response `_INCOMPLETE` branch. Conversely, a complete set of result IDs need not support a single fact. Do not infer attempted calls or verified facts from either marker or checkpoint alone. Mixed-result coverage and live provider behavior are not measured here.

## 4. What remains unknown and smallest follow-ups

- The supplied historical observations establish that PR #45's scope controls and Finder metadata skip worked, and that the original execute was blocked before assessment transport. They do not establish batching mode, per-domain counts, or the Knowledge Base release for that case. The narrower run's result and visible quarantine do not identify its verification cause, actual provider attempt/usage counts, or locked-finding count; zero displayed is not proof of zero locked. The parsed/profile-unit label and clipped optional proposal preview are not reliable substitutes for an acquired-source or assessment-packet inventory. The causes and exact production workload stay unresolved, with no live replay needed for Step A. If supplied separately, use only relevant safe canonical sections or the prior `/execute` feasibility object, not whole private payloads.
- **B1 — qualification:** bounded local recognition of subject-bound nested and standalone declarations, with an ambiguity check; expand this fixture for competing project, generic and copied examples. Preserve reviewed paths, conflicts, independent assessment evidence, privacy screening and role ceilings. **B2 — labels:** independently correct parsed/extracted/qualified/contributing/omitted counts and clarify the optional preview; test actual UI/API provenance and missing-purpose/stage wording with unchanged scope.
- **C1 — statuses:** derive execution, coverage, independent verification, publication and readiness separately from canonical data, including prequeue rejection, no eligible work, interrupted/failed/incomplete work and quarantined output. Expose only canonical, publication-authorized findings; keep KB status separate. **C2 — offline publication benchmark:** benchmark no-publishable-narrative paths and test a safe deterministic rendering alternative only where no generated narrative will be published. Never skip checking generated narrative that is published. This baseline's diagnostics are test-only; if product status needs new public fields, failure reasons or durable telemetry, seek review first for reader/schema/hash compatibility, persisted-run recovery and browser/HTML/PDF parity. No contract change is needed to review Step A.
- D and E are not started. Do not compensate by removing relevant sources, raising the 48-call stage limit, changing defaults, tuning providers, running a paid or real-snapshot canary, or deploying. Review Step A before proceeding.
