# Reviewed assessment budgets

## 1. Estimate the confirmed workload

After Intake confirmation, size the opening and adaptive domain requests using the execution renderers. Count planned and blocked batches. Estimate response-dependent requests from explicit workload and sizing assumptions, including the configured claim bound. Show the planned work and the capacity reserved for the independent review it may require.

Compare zero, half and all of the configured extra-attempt allowance. Round half down. Pick the most expensive eligible attempts for each resource so that the middle scenario accounts for uneven request sizes. Display whole-run and stage calls, reserved tokens and estimated elapsed time beside their caps. Label time assumptions and response-dependent estimates. The configured allowance defines the maximum scenario.

Measure each base stage span from its first attempt through its last. The dispute timeline repeats primary verification, rescan, recheck and adjudication in claim order. Other work between two attempts in the same stage counts against that stage's deadline. [Measured stage spans](sae-interleaved-dispute-timing.md)

| Assessment phase | Work included in all scenarios |
| --- | --- |
| Opening understanding | One request sized from the rendered body. |
| Solution-fact verification | Capacity for one request if the opening produces candidate facts. |
| Domain extraction | One request per executable batch. Account for batches that cannot be routed or rendered. |
| Independent claim review | One verification per possible claim. Reserve time and tokens for a rescan, recheck, and adjudication for each potential dispute. |
| Synthesis | One request using a response-dependent estimate. |
| Publication | One independent fact check when generated prose qualifies. The flex allowance covers a publication challenge or a repaired narrative check. |

## 2. Review scope and budgets

Show the estimate between approved Intake and execution. Mark blocked batches and name the stage and resource that drives each shortfall. Provide an Intake editing path and an explicit budget choice. Use default caps for scenarios that fit. Offer higher caps only when a configured operator ceiling covers the modeled work. Show limited recovery explicitly when the user selects a smaller scenario.

The budget-review response includes a read-only `domainWork` view of the same adaptive plan. It lists domains A–F in order and includes each batch's criterion and opaque source-unit IDs, status, and block reason where applicable. Planned batches show the estimated input and reserved output tokens for the primary attempt. `maxRepairInputTokens` is the largest modeled repair input on the batch's eligible routes, including measured batches blocked for size. A blocked batch can still list its selected units. `NO_ROUTED_EVIDENCE` means the planner found no local binding for those items. The `omissions` list accounts for eligible evidence omitted from all executable batches and gives the planner's reason.

The view contains IDs, statuses and estimates. The existing `planHash` binds its source data, and `workPlanHash` ties the viewed batches to the plan the worker checks against approval. The additive response preserves preview hashes and previously queued approvals. In the budget dialog, expand **Domain work** to inspect batch statuses, criterion IDs, evidence counts, primary and repair sizes, and recorded omissions. This view describes the work shared by all three recovery scenarios.

### Proposed partial scope

The offline proposal takes the reviewed full work-plan hash and an explicit list of planned batch IDs. Selecting whole batches keeps related criteria and their evidence together. The proposal hash binds the full plan and exact batch selection in plan order. Unknown, duplicate, blocked and unrouted batch IDs are rejected as deferrals, and stale full plans must be reviewed again.

Each `PROPOSED_DEFERRAL` keeps its exact criterion and source-unit IDs, with the original acquisition and execution packet manifests still bound. Other batches retain their status, evidence and request sizes. The proposal records full-plan omissions and recomputes domain feasibility for the remaining work. `authorizesExecution` is false and the request builder requires a planned batch.

The offline partial-budget forecast uses the same scheduler and default and maximum caps as the full-scope review. It reports calls, reserved tokens and elapsed time by stage and for the run, with zero, half and maximum extra attempts. It prices retained extraction batches and their claim bound, verification and adjudication reserves, and interleaved dispute time. Opening understanding and possible solution-fact verification remain priced against the approved evidence, and synthesis and publication estimates reflect the retained claim bound. A remaining blocked batch keeps the scenarios blocked.

`forecastHash` binds the exact proposal, intake, eligible routes, Knowledge Base and forecast. `candidateLimits` describes the budget that fits a scenario. Partial forecasts carry `authorizesExecution: false` and use a separate identity from the full-scope approval preview.

With reviewed budgets enabled, `POST /api/v2/runs/{runId}/partial-budget-review` accepts `expectedSnapshotHash` and `expectedWorkPlanHash` from the full review and an explicit `deferredBatchIds` list. The response includes the forecast and `deferredBatches` with each batch's criterion and opaque evidence IDs. It uses the same access and confirmed Intake checks as the full review. A stale snapshot or full work plan returns `409`. Invalid deferral selections return `422` with `PARTIAL_SCOPE_SELECTION_INVALID`.

Partial review is read-only and prospective. It makes no provider calls and creates no queue or approval state. The execute endpoint rejects partial review fields and forecast hashes as approval inputs. Full-scope review and execution continue to use their existing preview hash and recovery scenario.

In the budget dialog, expand **Review a partial scope**, select whole planned batches and choose **Preview partial budget**. The forecast lists the deferred criteria and evidence counts, the three recovery scenarios, stage costs and independent review reserves. The dialog clears the forecast when the selection changes. Use **Clear deferrals** to return to full-scope approval with the original preview.

Select an available partial scenario, confirm the listed deferrals and budget, then choose **Start partial assessment**. Changing the scenario clears confirmation. Changing the deferrals requires a new forecast and confirmation. The browser sends the reviewed hashes, scenario and exact deferrals to the partial execution API before opening the assessment workspace.

In the offline Landing fixture, retaining two batches and a bound of four claims reduced the zero-extra estimate from 103 to 22 calls, from 2,074,403 to 460,977 reserved tokens and from 1,930 to 490 seconds. These are modeled costs for one explicit selection.

The coverage fixture records proposed deferrals as `NOT_ATTEMPTED` with `DEFERRED_BY_SCOPE` to test the outcome of an approved deferral. Mandatory items retain `UNKNOWN` coverage. The existing incomplete-assessment gate requires human review for earlier stages and blocks a deployment recommendation.

## 3. Enforce the approved limits

Require the reviewed preview hash and selected budget on queue admission. Bind the approved Intake, packet manifest, Knowledge Base version, routes, planning configuration, workload and ceilings. Store the safe approval for the worker and recompute it before model transport. Count repair and fallback attempts, preserve independent provider routes, reserve capacity for review and enforce elapsed deadlines. Require a reviewed plan for a new attempt after a reviewed execution is interrupted.

With reviewed budgets enabled, `POST /api/v2/runs/{runId}/execute-partial` requires `confirmed: true`, the confirmed `snapshotHash`, `fullWorkPlanHash`, `forecastHash`, selected `scenarioId`, and exact `deferredBatchIds`. It uses the same write access and rate limit as full execution. Under the run lease, the server recomputes the proposal, derives the budget from the selected eligible scenario and checks admission against the retained scope. The `approvalHash` binds the approval to the run and its execution packet manifest. A successful response is `202` with one queued attempt and the server-generated `approvedPartialBudget` record. Stale or competing approvals return `409`. Invalid selections or missing confirmation return `422`.

Before extraction, the worker takes the trusted approval record, rebuilds the exact partial proposal and budget, and requires the entire approval record to match. It reconstructs the approved caps and independent review reserves from the current forecast. A queued checkpoint can be dispatched after restart with that same approval. An interrupted attempt requires a new Intake and budget review. Offline execution after a checkpoint round-trip sends only retained extraction batches with their original approved evidence. Deferred criteria are checkpointed as `NOT_ATTEMPTED` with `DEFERRED_BY_SCOPE`, so mandatory criteria remain `UNKNOWN` and trigger the incomplete-assessment gate.

The canonical readiness JSON records a completed partial run under `cognitive.budget.reviewedPartial`. It carries the verified approval and the deferred batch IDs, domains, criterion IDs and opaque evidence IDs from that review. The coverage matrix identifies those criteria with `DEFERRED_BY_SCOPE`. Older results remain valid without the approval record and keep their original coverage outcomes.

A corrected stage span changes the reviewed preview hash. Any affected approval must be reviewed again against the new forecast before dispatch.

Reviewed execution protects the modeled time for pending claim reviews. The forecast and worker share the durations for primary verification, rescan, recheck and adjudication. Earlier attempts, including repairs and fallbacks, use the cutoff that leaves time for that sequence under the run clock and the domain, verification and adjudication stage clocks once they start. Opening solution-fact verification can start the verification clock. Time spent in other stages still counts against a started clock.

The worker uses the actual claim count once review starts. It releases the current step's allocation as that step begins, drops skipped steps when moving to the next claim, and clears unused capacity before synthesis. Extra attempts use the available time before the protected cutoff. The cutoff can appear as `PROTECTED_REVIEW_TIME` in the attempt trace. If a delay leaves insufficient time to preserve the remaining review, SAE records a failed check without sending that request. The approved hard deadlines still govern responses. [Deadline replay](sae-review-deadline-replay.md)

## 4. Validate before rollout

Exercise the three scenarios with injected transport. Check uneven batch sizes, missing budgets, stale plans, fallback and schema-repair limits, lease recovery, and scope changes. Compare predicted and actual counts and token availability on the pinned Landing and Juniper fixtures, plus a separate large code and PDF case. Check that partial coverage and failed publication remain visible. Enable reviewed budgeting with bounded adaptive batching after operator validation of the estimates and ceilings.

### Fixed routing with no eligible domain evidence

Fixed mode checks admission against the local domain routes. It does not expose a reviewed adaptive budget. The current egress contract admits only validated structured derivatives and the approved Intake declaration. Structured summaries with no recognized domain signals receive an empty local route, while the declaration alone cannot make a domain callable. The older semantic-routing branch did not receive any evidence on this approved Intake fixture. [HTTP replay](../test/http-router.test.js)

The fixture uses a neutral JavaScript file with a safe code summary. With one call held for verification and one for adjudication, fixed admission reports a minimum of three calls, including a possible final fact check, and zero domain calls. A two-call cap rejects the run before queueing or transport. A three-call cap admits it. The injected worker sends only solution understanding and synthesis. It skips the final fact check because the synthesis yields no eligible narrative. No semantic routing or domain requests reach transport.

The original replay counted 270 unrouted criteria as assessed and omitted the incomplete-assessment gate. The fixed path now records them as unknown with `NO_RELEVANT_EVIDENCE_PACKET` in the canonical matrix. Incomplete mandatory coverage activates `COGNITIVE_ASSESSMENT_INCOMPLETE` and the publication limitation. A completed bounded search without support still records `NO_EVIDENCE_FOUND`. Older reports can still use their recorded item search scopes.

### Offline exit review at `d2f8664`

The merged revision through PR #106 passed all 392 offline checks. The review below distinguishes guardrail behavior, numerical targets, and fixture coverage.

| Exit check | Evidence at this revision | Remaining evidence |
|---|---|---|
| Default budget enforcement and review capacity | The offline evaluator rejects the historical 62-call shape against the 48-call domain cap. Worker admission tests independently verify zero transport on blocked batches and insufficient review capacity. Landing, Juniper and Alder reject all three default full-scope scenarios before transport. Injected deadline tests exercise review time protection. [Admission and replay tests](../test/domain-execution-plan.test.js) · [Deadline replay](sae-review-deadline-replay.md) | The historical shape uses repeated synthetic batches at the evaluator boundary. Actual provider timing remains open. |
| Primary domain and request sizing | Landing uses 11 calls and 298,939 reserved tokens, with p95 and maximum input of 7,860. Full Juniper uses 18 calls and 490,505 reserved tokens, with p95 and maximum of 8,400. Alder uses 18 calls and 485,462 reserved tokens, with p95 and maximum of 7,941. These p95 estimates use the largest rendered repair request per batch across eligible routes. [Landing](sae-landing-reviewed-budget-replay.md) · [Juniper](sae-juniper-reviewed-budget-replay.md) · [Alder](sae-mixed-input-budget-replay.md) | Full Juniper exceeds the 8,000 p95 target. Queue admission and every budget scenario now stay blocked for that plan, including when call, token, and time caps are raised. Landing and Alder are not blocked by this rule. All three sampled plans fit the 12,000 hard input ceiling. The offline D4 layout reaches 7,939 on pinned Juniper, while its augmented fixture still exceeds the 525,000 primary reservation target. The measured reservation uses the configured output allowance. Reasoning effort is recorded, and a separate reasoning-token reserve is unverified. [D4 measurements](sae-step-d4-domain-request-sizing.md) |
| Offline planning latency | Landing domain planning measured 64.2 ms p95 over 20 samples. Full and reduced Juniper adaptive admission measured 114 ms and 33 ms p95 across 10 samples each. These local samples exclude parsing and OCR. [Landing timing harness](../test/domain-execution-plan.test.js) · [Juniper timing harness](../test/sae-step-a-planning.test.js) | Alder has one 114 ms budget-preview observation, so its p95 across repeated preview samples remains open. Provider p95 and whole-run latency require an authorized canary. |
| Evidence, recovery and publication | The fixtures cover material evidence binding, exact citations and provider independence on claim-bearing Landing and Juniper runs, and earlier work retained after batch failure. Partial deferrals and fixed unrouted criteria remain unassessed. Report tests cover historical search scopes and quarantine. [Recovery and evidence tests](../test/domain-execution-plan.test.js) · [Fixed worker replay](../test/http-router.test.js) | Alder preserves the B2 and F5 evidence in planned packets, and its 20-call injected transcript returns empty facts and claims. It supplies no measurements for independent claim review or fact-checked publication at that input scale. [Alder fixture](../test/sae-mixed-input-budget.test.js) |

The next fixture should extend Alder under test-only ceilings with a cited B2 finding and an F5 claim that enters dispute review. Reconcile plan and worker calls, reserved tokens, exact citations, independent provider routes and publication against the approved scope. Keep repeated preview timing and OCR or HTTP upload-boundary checks in separate tasks. Canary entry remains pending.

## Configuration and estimation assumptions

- `COGNITIVE_REVIEWED_BUDGETS=true` enables preview and approval for bounded adaptive execution. Set `COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH` to the reviewed claim limit. The setting is optional for deployments using the existing execution path.
- `COGNITIVE_REVIEWED_BUDGET_EXTRA_ATTEMPTS` sets the shared upper allowance. The starting value is eight. It covers schema repairs, eligible provider fallbacks and discretionary publication reanalysis. The initial solution-fact verification, claim verification and conditional dispute path are included in each estimate.
- `COGNITIVE_REVIEWED_BUDGET_CEILINGS` optionally supplies higher operator maxima as JSON. Its `run` and `stages` objects use `calls`, `tokens`, and `elapsedMs` in whole milliseconds. An omitted cap uses its default. For example, `{"run":{"elapsedMs":1800000},"stages":{"VERIFICATION":{"elapsedMs":1200000}}}` raises those two approval ceilings. Every other limit still applies.
- Initial timing assumptions are 45 seconds for opening, extraction, synthesis and final fact-check attempts, 30 seconds for solution-fact verification, 15 seconds for each claim verification or recheck and 20 seconds for each rescan or adjudication. The extraction schedule models domain concurrency. Extra-attempt timing adds a conservative serial allowance. Response-dependent token estimates use fixture-informed sizes and the configured maximum output reserve. Actual usage or latency may differ. The worker applies the approved hard caps to actual reservations and elapsed time.
- At most one schema repair and one eligible fallback can be used per logical operation. A refusal, invalid request, authority or safety failure requires review. Independent verification and adjudication keep their provider restrictions. A reviewed interruption requires a new Intake run and budget approval.
