# Solution Assurance Engine

Evidence-gated readiness assessment for AI solutions. The engine accepts an intended-use dossier, source material and supporting evidence, then produces a structured package that distinguishes supported, unknown, contradictory and blocking conditions.

## Project status

> **Active pre-production development.** The deterministic governance core, source-intake path, cognitive contract skeleton and reporting views are implemented and covered by automated tests. The approved Tactic Playbook is loaded at runtime. Capability and anti-pattern Knowledge Base objects are still being authored. Production identity, persistence, horizontal scaling, operational monitoring and deployment hardening are not complete.

The repository is suitable for controlled pre-production assessment runs and iterative evaluation. It is not a production certification service, legal-advice system or formal approval authority.

## Implemented foundation

- Source-first intake registers, classifies and hashes submitted artifacts and records exclusions in a content-addressed Source Ingestion Manifest.
- Optional PostgreSQL orchestration persists content-hashed safe checkpoints and uses worker leases to serialize mutation and execution. Raw source units are never written to the orchestration database.
- Cognitive execution follows a versioned seven-step ledger. Every executable major step is checkpointed before and after work, ordering is deterministic, and the worker lease is renewed at each boundary.
- Active execution also renews its lease on a timed heartbeat. Cancellation propagates through an abort signal to provider transport, and deterministic failure codes distinguish retryable provider conditions from configuration, budget, cancellation and human-review states.
- Evidence acquisition uses versioned lanes. Raw documents, code, configuration, tabular values and image pixels remain local and are replaced in provider-eligible packets by validated summaries containing only controlled enums, coarse dimensions, lineage references and explicit limitations. A parallel `semantic-intake-evidence-1.0.0` projection exposes only allow-listed concepts, neutral source representations and field mappings for Intake drafting; it contains no raw text, names, values, quotes or code. A separate `acquired-fact-package-1.1.0` withholds free text, dates, unknowns, conflicts and policy-excluded fields; users may explicitly select only eligible controlled values for an optional proposal request.
- Deterministic assessment evaluates six governance domains across seven lifecycle stages.
- Evidence coverage, control assurance, residual risk and hard-gate status remain separate concepts.
- Missing evidence remains `UNKNOWN`; silence is not interpreted as safety, compliance or absence of an anti-pattern.
- Hard gates cannot be overridden by scores or generated narrative.
- Required human authorities are recorded without issuing formal approval.
- The canonical JSON package drives both the detailed Assessment Workspace and decision-ready Assurance Summary.
- HTML and printable views are derived from the package and do not calculate a second outcome.
- The standard cognitive pipeline preserves raw/derived lineage, verifies citations and keeps unsupported claims outside deterministic decision evidence.
- Knowledge authoring validates schema `2.1.0` category and tactic JSON and compiles six runtime collections plus an immutable manifest.

Every normal assessment uses cognitive contract `3.1.0`: independently verified solution understanding, immutable raw/derived evidence lineage, object-level assessment coverage, parallel A–F claim extraction, independent verification, bounded rescan/adjudication, deterministic assessment, controlled synthesis, repair/re-analysis, and a separate publication gate.

## Authority and evidence flow

The cognitive contract is `3.1.0`. It is the only implemented cognitive pipeline; there is no separate shadow or compatibility implementation. It is the normal browser assessment path; users never enter provider credentials or select models. When `ADMIN_SECRET` is set, a shared write password is required before uploads, intake edits or analysis.

```text
raw source (local only)
  -> deterministic safe summary or user-approved Intake
  -> candidate fact or claim
  -> independent verification
  -> adjudicated claim
  -> locked finding
  -> deterministic decision and action
  -> controlled narrative
  -> fact-check
  -> publication gate
```

Only decision-eligible adjudicated claims become locked findings and deterministic evidence. Unsupported, conflicting and unverifiable claims remain in the audit ledger. Model output cannot directly change applicability, assurance, anti-pattern state, hard gates, readiness, lifecycle boundaries or formal authority.

The fixed cognitive stages map to three operational roles: `WORKHORSE` handles retrieval planning, semantic routing and routine domain assessment; deterministic extraction remains local. `REASONER` handles editable Intake proposals, solution understanding, adjudication and synthesis. `QUALITY_CHECKER` handles verification and fact-checking. Each role has a deterministic primary and fallback provider/model assignment. Configured, credentialed routes execute directly; there is no separate qualification or test mode. An eligible fallback is attempted after provider failure, timeout, quota/rate-limit failure, refusal, unexpected model identity, or exhausted structured-output repair. Cancellation, lease loss and Engine budget exhaustion never trigger fallback. Cross-provider verification and adjudication exclusions take precedence over role preference, and route admission verifies an independent verifier and third-provider adjudicator. Every response is normalized and schema-validated locally, and the actual provider/model used is retained in provenance.

The opt-in `OPENAI_ANTHROPIC_GOOGLE` profile uses `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and `GEMINI_API_KEY`. It requires no legacy provider credentials. Explicit role provider/model pairs override the preset, so remove existing role overrides in the target environment to select the following assignments. An environment without `COGNITIVE_PROVIDER_PROFILE` uses `LEGACY`.

| Role | Primary | Fallback when eligible |
| --- | --- | --- |
| Workhorse | `claude-sonnet-5-5` | `gemini-4-neon` |
| Reasoner | `gpt-6.2-sol` | `claude-sonnet-5-5` |
| Quality Checker | `gemini-4-neon` | `gpt-6.1-terra` |

Use synthetic sources for staging checks. Verify structured outputs, returned model identity, independent verification and no route to a legacy provider before switching production. `gemini-4-hydrogen` remains a benchmarking candidate for bounded routing and retrieval planning.

The engine returns readiness recommendations such as `READY_WITH_CONDITIONS`, `REMEDIATE_BEFORE_NEXT_STAGE`, `HUMAN_REVIEW_REQUIRED` and `BLOCKED_IN_CURRENT_FORM`. Legal, Privacy, Security, Governance, AI Forum and AI Board decisions remain human acts. `FORMALLY_APPROVED` is reserved for a future trusted decision connector that verifies identity, authority, signature, scope and validity.

## Local development

Requirements:

- Node.js 20.16 or newer; CI and Amp orbs use Node.js 22.
- pnpm 10.34.5, pinned by the `packageManager` field.

```bash
pnpm install --frozen-lockfile
pnpm run check
pnpm start
```

The dashboard is served on port `4174` by default. Copy configuration from `.env.example` into your development environment; do not commit credentials.

The dashboard can upload a codebase folder or individual supported files. Review the listed paths before discovery. An exclusion is an exact relative file path or a directory prefix ending in `/`, with a reason; use the paths shown after the browser removes the selected folder name. The browser skips excluded bodies and the server enforces the same scope before parsing. Excluded or unavailable files may leave material gaps. The preview and manifest describe the submitted inventory, not a whole-repository assessment or security scan. **Discover case information** performs local DLP screening and deterministic discovery. Optional retrieval suggestions and editable GenAI Intake proposals are separate, explicitly requested actions over privacy-safe contracts. Supported proposals are prefilled once into empty applicable fields; they never overwrite deterministic or user-entered values and have no separate acceptance action. The user may edit or remove them. Analysis requires at least one parsed evidence source plus the solution name and accountable owner. Every other applicable field may remain `Unknown` or use a governed `Not Applicable` value. **Approve Filled Information and Continue to Analysis** shows a final completeness message, lets the user return to Intake or explicitly accept remaining gaps, and is the only action that creates an immutable Intake revision and runs the evidence-gated pipeline. Missing information remains an analysis limitation; it is not silently treated as evidence of safety or control effectiveness. **Load credible sample** follows the same source-first workflow.

### Documentation Support handoff

Use **Start from a Documentation Support summary** or include the export in the selected source files. The Engine validates the inert HTML or JSON handoff and its digest. A matching digest does not authenticate the author. Approved failure modes guide assessment questions and appear in the report with their declaration status. Supporting sources supply evidence independently. The Engine never follows the handoff reference paths, and `NOT_RUN` does not count as evidence. The report includes scoped comparisons against submitted README documentation and supported structured configuration, with differences and their source locations.

**Discover case information** prepares the draft. A valid handoff takes priority for solution name, intended purpose, current lifecycle stage, users and affected groups, and excluded uses. Independent source observations remain available for comparison. These editable declarations are not source citations. Confirm the accountable solution owner separately from the documentation owner. A handoff alone can create a draft. Approval and analysis still require a parsed independent source.

## Approved Intake API

The supported assessment workflow uses the v2 run state machine:

1. `POST /api/v2/runs/preflight` parses and screens sources, then builds the deterministic Intake draft. For reviewed scope, pass `repositoryScope` with `version: "repository-scope-1.0.0"`, `reviewed: true`, `assessedRoot` (optional folder name), `inventory` (objects with relative `path`), and `exclusions` (objects with `path` and `reason`). Each supplied source must be in the inventory. Supply the returned acquisition hash as `acquisitionManifestHash` for optional retrieval/proposals and `expectedAcquisitionManifestHash` for final confirmation. Execute a scoped run with `expectedSnapshotHash`. Editing scope requires a new preflight and new approvals.
2. After reviewing the safe summary package and optional controlled acquired facts, `POST /api/v2/runs/{runId}/discover-recheck` with explicit purpose confirmation optionally requests cited GenAI Intake proposals. Missing-field wording may be synthesized only from field-mapped controlled semantic observations or selected acquired facts. Already acquired local free-text values are not retargeted merely because they are withheld from providers. Selected facts cross this boundary only as `acquired-fact-selection-1.0.0`; free text and raw material cannot be selected. The browser prefills supported proposals only into still-empty fields and leaves them editable or removable. Skipping this step does not block manual resolution.
   With explicit wording consent, `POST /api/v2/runs/{runId}/intake-wording` submits bounded selected Intake text after local screening. The Engine returns only wording changes constrained to equivalent registered phrases or whitespace. Applying a change still requires review and content approval. Wording requests and their responses are not checkpointed.
3. `POST /api/v2/runs/{runId}/confirm` requires a value for solution name and accountable owner, an explicit resolution—including `Unknown`—for every other applicable field, and explicit user approval. It then creates the immutable approved Intake snapshot. At this final boundary, an unchanged prefill is recorded as accepted, a changed prefill as edited, and a removed prefill as declined. There is no earlier proposal-acceptance action. Remaining gaps are preserved for downstream analysis and reduce the available assurance rather than blocking the run.
4. `POST /api/v2/runs/{runId}/execute` starts A–F assessment from that snapshot.
5. `GET /api/v2/runs/{runId}` and `GET /api/v2/runs/{runId}/result` expose progress and the result.

`POST /api/assess` is retired and returns HTTP 410 because a one-shot request cannot enforce the approved Intake boundary. Library-level deterministic assessment functions remain available to tests and internal code, but their output must not be represented as an approved v2 pipeline result.

Supporting read-only endpoints include `GET /api/sample`, `GET /api/knowledge`, `GET /api/knowledge/diagnostics`, `GET /api/intake-field-registry` and `GET /api/config`.

## Cognitive API and safeguards

The browser calls the normal cognitive path automatically. Provider credentials stay on the server, and execution automatically records the configured provider route and approved redacted packet transmission.

- `POST /api/v2/runs/preflight` parses and screens evidence locally and returns redacted packet previews.
- `POST /api/v2/runs/{id}/discover` returns the cited intake draft.
- `POST /api/v2/runs/{id}/retrieval-plan` optionally creates suggestion-only retrieval guidance from validated safe metrics after explicit user confirmation.
- `POST /api/v2/runs/{id}/retrieval-plan/execute` performs one separately confirmed bounded local re-read without provider access.
- `POST /api/v2/runs/{id}/discover-recheck` proposes cited, editable missing-field wording from privacy-safe semantic observations without overwriting deterministic facts.
- `POST /api/v2/runs/{id}/confirm` validates explicit field resolutions and creates the user-approved Intake snapshot without erasing source conflicts.
- `POST /api/v2/runs/{id}/execute` checks the approved scope against the fixed pipeline's minimum call counts and the exact rendered opening request's token reservation. If a hard cap cannot fit, it returns `409 COGNITIVE_PLAN_INFEASIBLE` with counts and limits only, without queueing or sending a request. A check that does not rule out the run is not proof of whole-run feasibility: verification, adjudication, and later prompt sizes still depend on provider responses.
- `POST /api/v2/runs/{id}/restart` requeues an interrupted safe-summary run only after explicit acknowledgement that prior provider-call completion may be uncertain and the same budget check passes. Workers check again before any assessment transport, including for jobs already in the queue.
- `GET /api/v2/runs/{id}` returns progress.
- `GET /api/v2/runs/{id}/result` returns `ReadinessPackageV2` schema `2.6.0` after mandatory local structural and integrity validation.
- `GET /api/v2/contracts/readiness-package/{1.4.0|2.6.0}` publishes the draft 2020-12 nested integration schema, closed privacy-safe ledgers, and cognitive required keys; unknown versions return 404. The response identifies coverage as `NESTED_LEDGERS_AND_GOVERNANCE_INVARIANTS`, while local runtime validation remains authoritative for package hashes and cross-ledger integrity. Hashed packages and published schemas are returned canonically so integrity hashes are not mutated in transit.
- `DELETE /api/v2/runs/{id}` purges the run record and evidence held by the active run store.
- `GET /api/v2/models` exposes the non-secret fixed policy without credentials.

Supported intake includes common repository text and code, JSON, CSV, inert HTML, PDF, DOCX, XLSX, PNG, JPEG and WebP. Binary content uses base64. Office archives are checked for unsafe paths, macros, excessive expansion and suspicious compression. Source files, formulas, scripts, links and embedded instructions are not executed. Documents enter `DOCUMENT_LOCAL_ANALYSIS` or, for sparse scanned PDF pages, `DOCUMENT_LOCAL_OCR_ANALYSIS`; code/configuration enter `CODE_CONFIGURATION_LOCAL_ANALYSIS`; CSV/XLSX enter `TABULAR_LOCAL_ANALYSIS`; images enter `MEDIA_LOCAL_OCR_ANALYSIS`. OCR is bounded and local, and low-confidence text requires review rather than populating Intake. Raw content, unrestricted OCR text, cells, values and pixels remain process-local. Provider packets contain only schema-validated deterministic summaries plus the user-approved canonical Intake. Document summaries expose controlled topic and screening signals, not text, names, values or quotes. The additive semantic Intake projection uses a closed vocabulary and opaque source references, preserves document/code/configuration representations separately, ignores dependency lockfiles and build/vendor trees, and performs no source comparison or governance assessment. It supports optional drafting only and cannot establish implementation state, control effectiveness or an Intake decision.

Before discovery, the Engine qualifies a source by what it describes and can support. Included reference or fixture material still receives local screening but cannot supply Intake facts or provider evidence. Ambiguous documents remain reviewable context, and static code or test code cannot establish that a test ran. PDF native text is reconstructed into bounded headings and paragraphs before local screening. A first-page title from a qualified solution declaration may become a medium-confidence name candidate. The first paragraph of a qualified purpose, intended-use, overview or solution-brief PDF may become a medium-confidence purpose candidate. Generic framework manifest names and instructional README headings are excluded from solution-name acquisition. Selected-file exceptions and final parse failures are disclosed by path and reason in the browser. A privacy-safe package does not imply provider availability: optional GenAI acquisition controls require a configured role route with an available server-side credential.

## Knowledge Base status

The approved Tactic Playbook in `knowledge-authoring/catalog/` is the runtime playbook: 119 `APPROVED` tactics with Primary object / mapping relationships. Local development loads those tactics directly. They retrieve only when a locked finding carries a mapped capability or anti-pattern ID such as `A1` / `AP-A1`.

The unpublished Knowledge Base is the evidence rules, atomic tests, finding definitions and normative clause mappings for those 30 pairs. The assessment instrument itself is loaded: analysis asks A1–F5 / AP-A1–AP-F5 and their 180 questions. The 18-control bootstrap catalogue (`CTRL-A-01` … `CTRL-F-03`) is retired as analysis work. Playbook tactics retrieve after locked findings carry those taxonomy IDs. Do not treat the instrument as a published Knowledge Base.

If `VERCEL_KB_MANIFEST_URL` is unset or blank, production starts with the local unpublished snapshot: the A–F instrument and approved Playbook, with Knowledge Base objects unpublished. Set the URL only after the Maintainer publishes a hash-pinned runtime manifest with an allowed `releaseStatus`. A configured URL is fail-closed: hash mismatch, empty required collections, invalid schema, unsupported release status, or diagnostics `FAIL` prevent startup. Unit tests ignore the environment URL unless a test passes `manifestUrl` explicitly.

The Knowledge Base Maintainer is a separate producer. The Engine does not import Maintainer source code or share its database or process state. A Maintainer release is `PUBLISHED` when its immutable artifacts are available; Engine activation happens separately when this deployment selects that manifest. An Engine-owned manual `verify-knowledge-manifest` workflow, or `pnpm run kb:verify-runtime`, verifies an approved published manifest before activation.

See [docs/knowledge-base.md](docs/knowledge-base.md) for the runtime manifest and compilation contract.

## Intentional current limitations

- The service is a development skeleton, not a multi-tenant production service.
- Without `DATABASE_URL`, the v2 run store remains process-local and restarts lose active runs. With PostgreSQL, approved Intake and terminal safe state are recoverable; pre-approval recovery requires source re-upload because raw evidence is deliberately excluded, and interrupted provider execution is never resumed automatically.
- Run content expires after one hour by default. While the service is running, a PostgreSQL sweep clears expired run payloads and leaves a minimal tombstone. Cancelled runs also clear persisted payloads. Hosting backups and provider retention are governed by their own deployments and agreements.
- After final Intake approval, queue admission purges local raw source units and retains only the durable safe-summary package plus an audit marker. PostgreSQL workers atomically claim that work with bounded service concurrency. Queued work that never started can recover automatically; interrupted work never replays without the explicit recovery acknowledgement.
- Cancellation aborts provider requests on the owning worker and purges evidence. In a multi-worker PostgreSQL deployment, cancellation on another worker is observed through failed heartbeat renewal; the current schema does not use PostgreSQL notifications for immediate cross-worker signalling.
- Authentication and tenant authorization remain production-hardening work.
- The legacy deterministic endpoint is retained for compatibility and is not the browser assessment path.
- Run/provider concurrency and financial budgets are enforced per run; queue fairness, tenant quotas and aggregate service-wide budgets remain future hardening.
- Production monitoring, centralized audit logging, malware scanning, long-term package retention, incident response and deployment security validation remain future hardening work.
- The service emits privacy-safe structured JSON operational logs to stdout for Railway collection. Logs include normalized route templates, opaque run/request identifiers, stable failure codes, stages, durations and aggregate counts; request bodies, source paths/content, prompts, provider responses, credentials and IP addresses are excluded. Centralized retention, alerting and audit governance remain deployment responsibilities.
- Images currently rely on caller-provided sanitized metadata; a trusted image-sanitization service is not integrated.
- Capability and anti-pattern Knowledge Base objects are not yet published; the approved Playbook is loaded and waits for those object IDs.
- Final readiness packages pass a versioned local structural, JSON-safety, authority-boundary and integrity validator before they can be returned or persisted. Full leaf-level JSON Schema publication remains future contract hardening.

These limitations are development boundaries, not evidence that the corresponding production controls exist. See [SECURITY.md](SECURITY.md) and [docs/deployment.md](docs/deployment.md) for additional security and deployment context.

## Model routes and request accounting

Read the stage settings and preset slot tables together to determine the two configured routes for a stage. These are requested settings, not guarantees about provider behavior. `/api/v2/models` shows the effective configured provider/model pairs, including overrides. Credential availability, packet authorization and provider independence can make a configured route ineligible.

| Stage (including related requests) | Slot | Requested effort | Output ceiling |
| --- | --- | --- | ---: |
| Routing (including domain gap planning) | Workhorse | low | 4,000 |
| Intake retrieval planning | Workhorse | low | 8,000 |
| Domain assessment and targeted rescan | Workhorse | high | 20,000 |
| Solution understanding and Intake proposals | Reasoner | high | 16,000 |
| Adjudication | Reasoner | high | 8,000 |
| Synthesis | Reasoner | high | 16,000 |
| Claim and solution-fact verification | Quality Checker | high | 6,000 |
| Narrative fact check | Quality Checker | high | 8,000 |

| Preset / slot | Primary | Fallback |
| --- | --- | --- |
| `LEGACY` / Workhorse | Moonshot `kimi-k3` | OpenAI `gpt-5.6` |
| `LEGACY` / Reasoner | Moonshot `kimi-k3` | xAI `grok-4.6` |
| `LEGACY` / Quality Checker | OpenAI `gpt-5.6` | xAI `grok-4.6` |
| `OPENAI_ANTHROPIC_GOOGLE` / Workhorse | Anthropic `claude-sonnet-5-5` | Google `gemini-4-neon` |
| `OPENAI_ANTHROPIC_GOOGLE` / Reasoner | OpenAI `gpt-6.2-sol` | Anthropic `claude-sonnet-5-5` |
| `OPENAI_ANTHROPIC_GOOGLE` / Quality Checker | Google `gemini-4-neon` | OpenAI `gpt-6.1-terra` |

| Adapter | Effort on the wire | Structured output request |
| --- | --- | --- |
| OpenAI and xAI Responses | `reasoning.effort` | Strict JSON Schema response format |
| Moonshot Chat Completions | `reasoning_effort` | Strict JSON Schema response format |
| Anthropic Messages | Adaptive thinking with `output_config.effort` | JSON Schema translated for the adapter; full local validation still applies |
| Google GenerateContent | Uppercase `thinkingLevel`; thoughts not requested in response | `responseJsonSchema`; full local validation still applies |

All routes are text-only. The effort table describes what the Engine requests, and the adapter table describes what it sends; neither confirms the provider's effective reasoning behavior. Temperature is **not sent** on any route. Where the model supports temperature, its default applies; offline tests do not determine per-model support or default values.

The output ceilings above are per attempt, not provider context-window limits or aggregate token budgets. Provider context/input caps are **unverified** for both presets and for overrides. The offline domain planner's 8,000 estimated input-token grouping target and 12,000 estimated hard limit are Engine policy, not provider capacities. A domain plan whose request p95 exceeds that 8,000 target cannot be queued or approved. Raising call, token, or time caps does not clear the block. The 12,000 hard limit and the 48-call domain guardrail stay separate. Run and stage call/token/time ceilings are separate.

The provider attempt timeout is at most 120 seconds. Each active request, including readout of its response body, uses the shortest applicable attempt, run, or stage deadline. Invalid structured output can receive one repair per route. A fallback is considered only when the failure is eligible and the route meets packet authorization and provider independence. Cancellation, lease loss and Engine budget exhaustion do not switch routes.

The offline checks serialize the production schemas, requested effort and output cap on the primary and fallback slots of both presets. Mocked adapter responses verify that timeout, invalid HTTP request, and incomplete output have distinct trace codes. This does not validate model availability or live schema support, and it does not diagnose the cause of any previous HTTP 400.

The transport measures the exact UTF-8 JSON body of each attempt. It reserves a local input-token estimate based on those bytes plus the configured output ceiling, including other in-flight requests. The estimate is not a model tokenizer or a provider limit. Reported usage counts even on failed responses; if total usage is unavailable, the Engine retains the reservation as an estimated charge rather than counting zero. Trace records include counter and size metadata, the effective timeout and what set it, and stable failure categories, not raw response errors or evidence. The offline planner and transport use the same request descriptor. A planned request refuses changes to route order, model, rendered body digest, estimated size or planned attempt cap before sending. Adaptive domain execution attaches these descriptors to its extraction requests, including repairs and fallbacks.

The offline domain planner uses the same renderer to measure normal and repair bodies for each eligible route. It groups related work items and their approved source units, including paired control and anti-pattern evidence, and accounts separately for work with no local evidence binding or a blocked route/request.

`measureOfflineClaimVerification` measures the first independent review of a supplied candidate and its exact citations against the approved run. It uses the same request builder, route checks, and renderer as execution. For each eligible route, it returns only normal/repair byte sizes, token estimates, body hashes, and the attempt cap before run and stage deadline reductions.

To use rendered sizes in the whole-run diagnostic, supply `workload.claimVerificationSamples` with cited `claims`, `primaryElapsedMs`, and `contingencyAttemptElapsedMs` instead of `workload.estimates.claimVerification`. The planner takes the largest sampled input and output token estimate at each attempt position. The first normal attempt sizes the primary path and verification hold; all measured normal/repair positions size the contingency path. The sample count is not the workload count. Elapsed times are explicit scenario assumptions in positive whole milliseconds; the contingency value applies to every modeled attempt and must be at least the primary value. These measurements do not bound unseen claims.

`src/cognitive/whole-run-feasibility.js` adds an offline budget estimate around that plan. It compares primary work and a separate repair/fallback/dispute stress case with the configured run and stage ceilings for calls, estimated reserved tokens, and elapsed time. Supply either `workload.candidateClaims` or `workload.maxDomainClaimsPerBatch`; the latter multiplies the claim cap by the number of planned batches. Blocked batches still prevent a whole-run fit. The diagnostic reports missing workload counts or per-attempt estimates instead of treating them as zero. The stress case tests capacity; it does not predict provider latency or imply that every fallback will run.

`independentReviewHeadroom` sizes a proposed hold separately: one first-attempt verification and one potential first-attempt adjudication per candidate, based on the supplied upper request-size estimates. It excludes retries, solution-fact verification, rechecks, and publication challenges. Each path's `beforeClaimReview` adds the full hold to the modeled opening, optional solution-fact verification and routing, and domain extraction. It checks run and stage call/token caps and reports only the known subtotal when estimates are missing. The hold is not added to whole-run totals that already count the review operations. These offline checks do not reserve time, enforce the modeled claim cap, configure a runtime hold, or authorize execution.

Offline execution can exercise a bounded mode via `maxDomainClaimsPerBatch` and the `ModelBudget` options `maxAdditionalAttempts` and `protectedHeadroomByStage`. Claim overflow fails the entire affected batch without truncation or replay. Repair, fallback, and discretionary reanalysis share the additional-attempt allowance. HTTP execution can protect review capacity through the server-only `COGNITIVE_PROTECTED_REVIEW_HEADROOM` setting (off by default). Admission counts that capacity separately from the fixed-work minimum. Held calls and estimated tokens are available only to the first attempt for an independent claim check or adjudication in the corresponding stage; unused capacity is released before synthesis. The hold alone does not enable a claim-count bound, an additional-attempt cap, or adaptive batching. It does not reserve elapsed time or guarantee actual provider usage.

Set `COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH` to a positive integer to opt into adaptive domain execution. It groups related work items with their locally bound evidence and splits when combining them would exceed the input or work-item target. It does not trim an oversized linked evidence group to force a fit. Admission checks primary calls and rendered token reservations alongside configured verification and adjudication holds. Each hold needs one call per possible candidate and an explicitly configured token allowance; use the offline diagnostic to size those tokens. Missing evidence bindings remain unassessed and visible as incomplete coverage. Repair and fallback capacity is reported separately, not guaranteed; runtime budgets still govern every attempt. Unset the variable to keep fixed batching.

## Model evaluation

Live benchmarking is opt-in because it sends approved packets to configured providers and incurs cost:

```bash
BENCHMARK_CONFIRM_LIVE_CALLS=true pnpm run benchmark:models
```

Use `BENCHMARK_PROFILE_IDS` to constrain cost. The optional harness checks structured output and zero-tolerance integrity conditions and reports `HUMAN_LABEL_REVIEW_RECOMMENDED`; it is a diagnostic tool, not a runtime gate. Normal controlled Engine runs provide the primary evidence for iterative model, prompt, precision, recall, cost and failure-behavior evaluation.

Runtime execution requires all configured role-slot credentials and a valid independent three-provider topology. Intake retrieval and proposal actions remain explicitly requested, privacy-safe, schema-validated and user-controlled; they cannot approve Intake or start analysis. Changing a configured model takes effect on the next route selection and is visible through `/api/v2/models` and execution provenance.

## Further documentation

- [Architecture and trust boundaries](docs/architecture.md)
- [Thinking-flow architecture snapshot](docs/thinking-flow.html)
- [Knowledge Base runtime contract](docs/knowledge-base.md)
- [Human-readable Knowledge Base document sample](docs/kb-human-readable-document-sample.pdf)
- [Knowledge authoring workflow](knowledge-authoring/README.md)
- [Deployment skeleton](docs/deployment.md)
- [Security model](SECURITY.md)
