import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { budgetInputTargetNotice, budgetReviewWorkSummary, renderBudgetDomainWork, renderBudgetScenarioDetails, renderPartialBudgetReview } from "../public/budget-review-work.js";
import { describeAnalysisAdmissionRejection, describeAssessmentBoundFiles, intakeSourceReferences, renderIntakeAcquisitionSummary, renderProjectRootReview, renderProposalPreview } from "../public/intake-controls.js";
import { REPOSITORY_SCOPE_VERSION } from "../public/upload-types.js";
import { createPreflight, publicPreflightView } from "../src/cognitive/preflight.js";

const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const index = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const userGuide = await readFile(new URL("../public/user-guide.html", import.meta.url), "utf8");
const dataHandling = await readFile(new URL("../public/data-handling.html", import.meta.url), "utf8");
const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
const railway = JSON.parse(await readFile(new URL("../railway.json", import.meta.url), "utf8"));

test("the browser assessment workflow starts and waits for the cognitive run", () => {
  assert.match(app, /\/api\/v2\/runs\/preflight/);
  assert.match(app, /\/api\/v2\/runs\/\$\{encodeURIComponent\(runId\)\}\/discover-recheck/);
  assert.match(app, /\/api\/v2\/runs\/\$\{encodeURIComponent\(runId\)\}\/confirm/);
  assert.match(app, /\/api\/v2\/runs\/\$\{encodeURIComponent\(runId\)\}\/execute/);
  assert.match(app, /await postJson\(`\/api\/v2\/runs\/\$\{encodeURIComponent\(runId\)\}\/execute-partial`, selection\.partialApproval\)/);
  assert.match(app, /waitForRun\(runId\)/);
  assert.doesNotMatch(app, /fetch\("\/api\/assess"/);
});

test("the browser leaves assessment inactive until the execute request is accepted", () => {
  const assessment = app.slice(app.indexOf("async function runAssessment()"), app.indexOf("function download("));
  assert.match(assessment, /await postJson\([^\n]+\/execute[^\n]+expectedSnapshotHash: snapshotHash[^\n]*\n\s*if \(runId !== activeRunId\) return;\s*}\s*setIntakeFlow\("ASSESSMENT"\);\s*await waitForRun\(runId\);/);
  assert.equal((assessment.match(/setIntakeFlow\("ASSESSMENT"\)/g) ?? []).length, 1);
  assert.match(app, /if \(!response\.ok\) throw new Error\(requestFailureMessage\(value, response\.status\)\)/);
  assert.match(app, /const admissionRejection = describeAnalysisAdmissionRejection\(value, httpStatus\);\s*if \(admissionRejection\) return admissionRejection/);
});

test("prequeue wording distinguishes planned limits from attempts, preserves scope, and ignores unrecognized diagnostics", () => {
  const value = { failureCode: "COGNITIVE_PLAN_INFEASIBLE", detail: "Fixture-only raw error", feasibility: { status: "DOES_NOT_FIT", violations: [
    { stage: "DOMAIN_ASSESSMENT", metric: "CALLS", required: 62, limit: 48 },
    { stage: "VERIFICATION", metric: "PROTECTED_REVIEW_TOKENS", required: 1, limit: 0 },
    { stage: "RUN", metric: "CALLS", required: "Fixture-only value", limit: 1 },
    { stage: "Fixture-only stage", metric: "CALLS", required: 2, limit: 1 },
    { stage: "RUN", metric: "Fixture-only metric", required: 2, limit: 1 }
  ], adaptiveDomain: { blockedPlanReasons: ["DOMAIN_INDEPENDENT_ROUTE_UNAVAILABLE", "Fixture-only reason"] } } };
  const message = describeAnalysisAdmissionRejection(value, 409);
  assert.match(message, /^Analysis was not queued\. This request did not send assessment evidence to providers or produce a readiness recommendation\./);
  assert.match(message, /Domain assessment: the admission check requires capacity for at least 62 calls; limit 48/);
  assert.match(message, /Independent verification: no tokens are reserved for independent review/);
  assert.match(message, /no approved route with independent verification/);
  assert.match(message, /approved Intake and reviewed evidence scope are unchanged\. Keep relevant evidence in scope/);
  assert.doesNotMatch(message, /Fixture-only|at least 1 reserved token|narrower|remove/i);
  assert.match(describeAnalysisAdmissionRejection({ failureCode: value.failureCode, detail: value.detail }, 409), /did not pass the admission check/);
  assert.equal(describeAnalysisAdmissionRejection({ ...value, failureCode: "OTHER_CONFLICT" }, 409), null);
  assert.equal(describeAnalysisAdmissionRejection(value, 503), null);
  const inputTarget = describeAnalysisAdmissionRejection({
    failureCode: "COGNITIVE_PLAN_INFEASIBLE",
    feasibility: { status: "DOES_NOT_FIT", violations: [], adaptiveDomain: {
      blockedPlanReasons: ["DOMAIN_INPUT_TARGET_EXCEEDED"], p95InputTokens: 8400, inputTarget: 8000
    } }
  }, 409);
  assert.match(inputTarget, /Domain request p95 is 8400 estimated input tokens, above the 8000 target/);
  assert.match(inputTarget, /Raising call, token, or time caps does not clear this block/);
  assert.match(inputTarget, /Keep relevant evidence in scope/);
  assert.equal(budgetInputTargetNotice({
    planBlocks: ["DOMAIN_INPUT_TARGET_EXCEEDED"], domainInput: { p95InputTokens: 8400, inputTarget: 8000 }
  }), "Domain request p95 is 8400 estimated input tokens, above the 8000 target. Raising call, token, or time caps does not clear this block.");
  assert.equal(budgetInputTargetNotice({ planBlocks: [] }), "");
  assert.match(app, /budgetInputTargetNotice\(preview\)/);
});

test("GenAI Intake proposals are optional and require an explicit safe-summary request", () => {
  assert.match(index, /<legend>Enrich with GenAI\?<\/legend>/);
  assert.match(index, /id="request-ai-proposals"[^>]*>YES/);
  assert.match(index, /id="skip-ai-proposals"[^>]*>NO/);
  assert.match(app, /request-ai-proposals[^\n]+addEventListener\("click", requestAiProposals\)/);
  assert.match(app, /purpose: "INTAKE_PROPOSALS_FROM_SAFE_SUMMARIES"/);
  assert.match(app, /acquiredFactPackageHash: latestDiscoveryContext\.acquiredFacts\.packageHash/);
  assert.match(app, /selectedAcquiredFactIds/);
  assert.match(app, /Free text, unknowns, conflicts and unsupported values cannot be selected/);
  assert.match(app, /renderProposalPreview\(el, \{/);
  assert.match(app, /proposalProviders\.length === 0/);
  assert.match(app, /profile\.stage === "SOLUTION_UNDERSTANDING" && profile\.credentialAvailable/);
  assert.match(app, /profile\.stage === "RETRIEVAL_PLANNING" && profile\.credentialAvailable/);
  assert.match(server, /acquisitionAssistancePolicy\(\)/);
  assert.match(server, /automaticApproval\(run, assistancePolicy, "SOLUTION_UNDERSTANDING"\)/);
  assert.doesNotMatch(app, /Deterministic Intake complete\. Running cited AI verification/);
  assert.match(server, /Explicit confirmation is required before requesting GenAI Intake proposals/);
  assert.match(server, /status: "NOT_REQUESTED"/);
  assert.match(server, /stage: "INTAKE_AI_PROPOSAL_CONSENT", status: "CONFIRMED"/);
});

const node = (tagName, className, text = "") => ({ tagName, className, children: [], append(...children) { this.children.push(...children); },
  set textContent(value) { text = value; this.children = []; },
  get textContent() { return [text, ...this.children.map((child) => child.textContent)].filter(Boolean).join("\n"); } });
const interactiveNode = (...args) => Object.assign(node(...args), {
  isConnected: true, setAttribute() {}, focus() {},
  addEventListener(event, handler) { this[event] = handler; },
  replaceChildren(...children) { this.children = children; }
});

test("full budget review describes the work available without domain bindings", () => {
  const unrouted = { plannedBatchCount: 0, claimBound: 0, unboundItemCount: 7, batchesBlocked: [] };
  assert.match(budgetReviewWorkSummary(unrouted), /No domain batches have a local evidence binding/);
  assert.match(budgetReviewWorkSummary(unrouted), /solution understanding, synthesis, and checks for eligible solution facts and generated narrative/);
  assert.match(budgetReviewWorkSummary(unrouted), /remain unassessed/);
  assert.doesNotMatch(budgetReviewWorkSummary({ ...unrouted, batchesBlocked: [{ domain: "A" }] }), /No domain batches have a local evidence binding/);
  assert.equal(budgetReviewWorkSummary({ ...unrouted, plannedBatchCount: 1, claimBound: 2 }), "1 planned batch and up to 2 claim checks.");
  assert.match(app, /budgetReviewWorkSummary\(preview\)/);
});

test("reviewed budget explains reduced Juniper's stage-only time shortfalls before the table", () => {
  const run = { calls: 39, tokens: 804431, elapsedMs: 790000 };
  const verification = { calls: 15, tokens: 199856, elapsedMs: 635000 };
  const adjudication = { calls: 7, tokens: 119777, elapsedMs: 440000 };
  const required = { run, stages: { VERIFICATION: verification, ADJUDICATION: adjudication } };
  const defaults = { run: { calls: 180, tokens: 1500000, elapsedMs: 900000 }, stages: {
    VERIFICATION: { calls: 160, tokens: 500000, elapsedMs: 600000 }, ADJUDICATION: { calls: 32, tokens: 200000, elapsedMs: 300000 }
  } };
  const scenario = { required, offeredLimits: null, defaultShortfalls: [
    { scope: "VERIFICATION", metric: "elapsedMs", required: 635000, limit: 600000 },
    { scope: "ADJUDICATION", metric: "elapsedMs", required: 440000, limit: 300000 }
  ] };
  const [wholeRun, shortfalls, clock, , table] = renderBudgetScenarioDetails(node, scenario, { defaults, maxima: defaults });
  assert.match(wholeRun.textContent, /Whole-run estimates fit default caps/);
  assert.match(shortfalls.textContent, /Verification needs 635 s.*default cap 600 s/);
  assert.match(shortfalls.textContent, /Adjudication needs 440 s.*default cap 300 s/);
  assert.match(clock.textContent, /Stage time includes work by other stages/);
  assert.match(table.textContent, /790 s \/ 900 s/);
  assert.doesNotMatch(table.textContent, /offered/);

  const offeredLimits = { run: defaults.run, stages: { VERIFICATION: { ...defaults.stages.VERIFICATION, elapsedMs: 635000 },
    ADJUDICATION: { ...defaults.stages.ADJUDICATION, elapsedMs: 440000 } } };
  const offered = renderBudgetScenarioDetails(node, { ...scenario, offeredLimits }, { defaults, maxima: offeredLimits }).at(-1).textContent;
  assert.match(offered, /635 s \/ 600 s · offered 635 s/);
  assert.match(offered, /440 s \/ 300 s · offered 440 s/);
  const runShortfall = { scope: "RUN", metric: "elapsedMs", required: 970000, limit: 900000 };
  const both = renderBudgetScenarioDetails(node, { ...scenario, defaultShortfalls: [runShortfall, ...scenario.defaultShortfalls] }, { defaults, maxima: defaults });
  assert.ok(both.every(({ textContent }) => !textContent.includes("Whole-run estimates fit")));
});

test("budget review presents server batch dispositions, token estimates and omission reasons", () => {
  const work = { version: "reviewed-domain-work-1.0.0", mode: "ADAPTIVE", domains: [
    { domain: "A", batches: [] },
    { domain: "B", batches: [
      { status: "PLANNED", reason: null, workItemIds: ["CTRL-B2", "B2-Q1"], sourceUnitIds: ["unit-1", "unit-2"],
        primaryAttempt: { estimatedInputTokens: 480, reservedOutputTokens: 620 }, maxRepairInputTokens: 520 },
      { status: "BLOCKED", reason: "DOMAIN_REQUEST_TOO_LARGE", workItemIds: ["AP-B4"], sourceUnitIds: ["unit-3"],
        primaryAttempt: null, maxRepairInputTokens: 12345 },
      { status: "NO_ROUTED_EVIDENCE", reason: null, workItemIds: ["CTRL-B1"], sourceUnitIds: [],
        primaryAttempt: null, maxRepairInputTokens: null }
    ] }
  ], omissions: [
    { sourceUnitId: "unit-3", reason: "IN_BLOCKED_BATCH" },
    { sourceUnitId: "unit-4", reason: "NO_LOCAL_DOMAIN_BINDING" },
    { sourceUnitId: "unit-5", reason: "NO_LOCAL_DOMAIN_BINDING" }
  ] };
  assert.equal(renderBudgetDomainWork(node, undefined), null);
  assert.equal(renderBudgetDomainWork(node, { ...work, version: "unrecognized" }), null);
  const view = renderBudgetDomainWork(node, work);
  const content = view.textContent;
  assert.equal(view.tagName, "details");
  assert.match(content, /Adaptive batching/);
  assert.match(content, /Domain A · No work items/);
  assert.match(content, /Domain B · 1 planned · 1 blocked · 1 unrouted/);
  assert.match(content, /Planned\nCTRL-B2, B2-Q1\n2 evidence units · Primary 480 input \+ 620 reserved output tokens · Largest repair 520 input tokens/);
  assert.match(content, /Blocked\n · Request exceeds the hard input limit\nAP-B4\n1 evidence unit · Largest repair \S+ input tokens/);
  assert.match(content, /Unrouted\n · No local evidence binding\nCTRL-B1\n0 evidence units/);
  assert.match(content, /3 omitted evidence units\nSelected only by blocked batches · 1 unit\nunit-3\nNo local domain binding · 2 units\nunit-4, unit-5/);
  assert.match(renderBudgetDomainWork(node, { ...work, omissions: [] }).textContent, /0 omitted evidence units/);
});

test("partial budget review selects only planned batches and discards a cleared request", async () => {
  const preview = { workPlanHash: "full-plan", domainWork: { version: "reviewed-domain-work-1.0.0", domains: [{ domain: "B", batches: [
    { id: "planned", status: "PLANNED", workItemIds: ["CTRL-B2"], sourceUnitIds: ["unit-1"] },
    { id: "blocked", status: "BLOCKED", workItemIds: ["CTRL-B4"], sourceUnitIds: ["unit-2"] },
    { id: "unrouted", status: "NO_ROUTED_EVIDENCE", workItemIds: ["CTRL-B1"], sourceUnitIds: [] }
  ] }] } };
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  const requests = [];
  const selections = [];
  const callbacks = { isCurrent: () => true, onSelectionChange: (selected) => selections.push(selected),
    requestForecast: (ids) => { requests.push(ids); return promise; } };
  assert.equal(renderPartialBudgetReview(interactiveNode, { ...preview, workPlanHash: undefined }, callbacks), null);
  const section = renderPartialBudgetReview(interactiveNode, preview, callbacks);
  const input = section.children.find(({ tagName }) => tagName === "fieldset").children[1].children[0];
  const [estimate, clear] = section.children.find(({ className }) => className === "budget-partial-actions").children;
  assert.match(section.textContent, /CTRL-B2/);
  assert.doesNotMatch(section.textContent, /CTRL-B4|CTRL-B1/);
  assert.equal(estimate.disabled, true);
  input.checked = true;
  input.change();
  const pendingRequest = estimate.click();
  assert.deepEqual(requests, [["planned"]]);
  assert.equal(estimate.disabled, true);
  clear.click();
  resolve({ version: "partial-budget-forecast-1.0.0", authorizesExecution: false, fullWorkPlanHash: "full-plan", deferredBatchIds: ["planned"] });
  await pendingRequest;
  assert.deepEqual(selections, [true, false]);
  assert.equal(input.checked, false);
  assert.equal(estimate.disabled, true);
  assert.doesNotMatch(section.textContent, /Estimating|forecast ready|partial forecast changed|Partial budget estimate/i);
});

test("partial execution approval binds the current deferrals and requires fresh confirmation for each scenario", async () => {
  const preview = { snapshotHash: "snapshot", packetManifestHash: "packets", workPlanHash: "full-plan",
    domainWork: { version: "reviewed-domain-work-1.0.0", domains: [{ domain: "B", batches: [
      { id: "planned-a", status: "PLANNED", workItemIds: ["CTRL-B2"], sourceUnitIds: ["unit-a"] },
      { id: "planned-b", status: "PLANNED", workItemIds: ["CTRL-B4"], sourceUnitIds: ["unit-b"] }
    ] }] } };
  const caps = { run: { calls: 10, tokens: 2000, elapsedMs: 20000 }, stages: {} };
  const forecast = { version: "partial-budget-forecast-1.0.0", authorizesExecution: false, plannedBatchCount: 1, claimBound: 1,
    snapshotHash: preview.snapshotHash, fullWorkPlanHash: preview.workPlanHash, packetManifestHash: preview.packetManifestHash,
    forecastHash: "a".repeat(64), deferredBatchIds: ["planned-a"], holds: {}, batchesBlocked: [],
    deferredBatches: [{ domain: "B", workItemIds: ["CTRL-B2"], sourceUnitIds: ["unit-a"] }], limits: { defaults: caps, maxima: caps },
    scenarios: ["NONE", "HALF", "MAXIMUM"].map((id) => ({ id, required: caps, defaultShortfalls: [],
      status: id === "MAXIMUM" ? "BLOCKED" : "FITS_DEFAULT", candidateLimits: id === "MAXIMUM" ? null : caps })) };
  const approvals = [];
  let current = true;
  const section = renderPartialBudgetReview(interactiveNode, preview, { requestForecast: async () => forecast,
    onSelectionChange() {}, isCurrent: () => current, onApprove: (approval) => approvals.push(approval) });
  const [, first, second] = section.children.find(({ tagName }) => tagName === "fieldset").children;
  first.children[0].checked = true;
  first.children[0].change();
  await section.children.find(({ className }) => className === "budget-partial-actions").children[0].click();
  const form = section.children.at(-1).children[0];
  const scenario = form.children.find(({ tagName }) => tagName === "select");
  const [confirm] = form.children.find(({ className }) => className === "budget-partial-confirmation").children;
  const start = form.children.at(-1);
  assert.equal(scenario.value, "");
  assert.equal(start.disabled, true);
  scenario.value = "NONE";
  scenario.onchange();
  confirm.checked = true;
  confirm.change();
  assert.equal(start.disabled, false);
  scenario.value = "MAXIMUM";
  scenario.onchange();
  assert.equal(confirm.disabled, true);
  assert.equal(confirm.checked, false);
  start.click();
  scenario.value = "HALF";
  scenario.onchange();
  assert.equal(start.disabled, true);
  start.click();
  assert.deepEqual(approvals, []);
  confirm.checked = true;
  confirm.change();
  current = false;
  start.click();
  current = true;
  assert.deepEqual(approvals, []);
  start.click();
  assert.deepEqual(approvals, [{ confirmed: true, snapshotHash: forecast.snapshotHash, fullWorkPlanHash: forecast.fullWorkPlanHash,
    forecastHash: forecast.forecastHash, scenarioId: "HALF", deferredBatchIds: forecast.deferredBatchIds }]);
  second.children[0].checked = true;
  second.children[0].change();
  assert.equal(section.children.at(-1).children.length, 0);
  start.click();
  assert.equal(approvals.length, 1);
});

test("Intake shows a scoped project-root review action when a root README competes with a nested project", async () => {
  const view = publicPreflightView(await createPreflight({ sources: [
    { path: "README.md", mimeType: "text/markdown", content: "# Robin Overview\n\nIntended purpose: Describe the outer selection." },
    { path: "apps/robin/package.json", mimeType: "application/json", content: '{"name":"robin-workspace"}' },
    { path: "apps/robin/README.md", mimeType: "text/markdown", content: "# Robin Workspace\n\nIntended purpose: Sort synthetic notebooks." }
  ] }));
  assert.deepEqual(view.projectRootReview, { reasonCode: "ROOT_README_AND_NESTED_PROJECT" });
  const root = node("section");
  renderProjectRootReview(root, node, null);
  renderProjectRootReview(root, node, { reasonCode: "UNSUPPORTED_DIAGNOSTIC" });
  assert.deepEqual(root.children, []);
  renderProjectRootReview(root, node, view.projectRootReview);
  assert.match(root.textContent, /README at the root and a project manifest in a nested folder/);
  assert.match(root.textContent, /Select the intended project folder.*run discovery again/);
  assert.match(root.textContent, /keep this selection.*manually/);
  assert.equal(root.children[0].children.at(-1).href, "#source-intake");
  assert.match(index, /id="source-intake"/);
  assert.match(app, /renderProjectRootReview\(root, el, latestDiscoveryContext\?\.projectRootReview\)/);
});

test("Intake presentation renders real file diagnostics, local provenance and the clipped proposal preview separately", async () => {
  const sources = [
    { path: "apps/robin/README.md", mimeType: "text/markdown", content: "# Robin Workspace\n\nIntended purpose: Sort synthetic notebooks." },
    { path: "apps/robin/package.json", mimeType: "application/json", content: '{"name":"robin-workspace"}' },
    { path: "test/fixtures/copied-purpose.md", mimeType: "text/markdown", content: "Purpose: Example only" },
    { path: "docs/architecture.md", mimeType: "text/markdown", content: "This note is only supplemental with a synthetic local marker." }
  ];
  const view = publicPreflightView(await createPreflight({ sources, repositoryScope: { version: REPOSITORY_SCOPE_VERSION, reviewed: true,
    assessedRoot: "Outer folder", inventory: [...sources.map(({ path }) => ({ path })), { path: ".DS_Store" },
      { path: "src/omitted.js" }, { path: "src/unavailable.js" }], exclusions: [{ path: "src/omitted.js", reason: "Deliberate comparison" }] } }));
  assert.notEqual(view.solutionProfile.sourceCount, view.acquisitionDiagnostics.counts.PARSED);
  const root = node("section");
  renderIntakeAcquisitionSummary(root, node, { ingestion: view.sourceIngestion, diagnostics: view.acquisitionDiagnostics, screeningCount: 0,
    stageCounts: view.acquisitionStageCounts });
  assert.match(root.textContent, /4 files parsed/);
  assert.match(root.textContent, /7 files inventoried · 4 with extracted text · 1 contributed local Intake evidence/);
  assert.match(root.textContent, /2 qualified for local Intake search · 0 supplied controlled facts eligible for optional proposals/);
  assert.match(root.textContent, /file count for confirmed assessment packets appears after Intake approval/);
  assert.match(root.textContent, /3 files had extracted text but contributed no local Intake evidence/);
  assert.match(root.textContent, /1 excluded by the user · 1 skipped by acquisition policy/);
  assert.match(root.textContent, /Technical loss: 0 partially extracted · 1 unavailable/);
  assert.doesNotMatch(root.textContent, /genuine source silence/i);

  const provenance = { citations: new Map(view.citationIndex.map((item) => [item.sourceUnitId, item])),
    sources: new Map(view.sourceManifest.map((item) => [item.id, item])),
    candidate: view.intakeCandidates.candidates.find(({ fieldId }) => fieldId === "intendedPurpose") };
  assert.equal(intakeSourceReferences(view.solutionProfile.fields.intendedPurpose, "intendedPurpose", provenance), "apps/robin/README.md (local Intake)");
  assert.equal(intakeSourceReferences(view.solutionProfile.fields.currentStage, "currentStage", provenance), "No submitted source established current lifecycle stage.");

  const excerpts = view.packets.flatMap(({ preview }) => preview);
  assert.ok(excerpts.some(({ excerpt }) => excerpt.length === 280));
  const preview = renderProposalPreview(node, { packets: view.packets, proposalRouteAvailable: false, eligibleFactCount: 0 });
  assert.equal(preview.children[0].textContent, `Optional GenAI Intake proposal preview · ${excerpts.length} summary excerpts`);
  assert.match(preview.textContent, /up to 280 characters per summary/);
  assert.match(preview.textContent, /not the approved assessment scope, a record of what was sent, or evidence that a criterion was assessed/);
  assert.match(preview.textContent, /can use a subset of the safe summaries/);
  assert.match(preview.textContent, /0 controlled Intake facts eligible to select for optional proposal consent/);
  assert.match(preview.textContent, /GenAI proposal route unavailable/);
  assert.match(preview.textContent, /Raw documents, code, table values and image pixels remain local/);
  assert.doesNotMatch(preview.textContent, /synthetic local marker/);
});

test("missing file counts are not rendered as zero and screening blocks proposal availability", () => {
  const root = node("section");
  renderIntakeAcquisitionSummary(root, node, { screeningCount: 0 });
  assert.match(root.textContent, /Parsed file count unavailable/);
  assert.equal(describeAssessmentBoundFiles(undefined), "File count for confirmed assessment packets unavailable.");
  assert.match(describeAssessmentBoundFiles(0), /^0 files have eligible evidence/);
  assert.match(describeAssessmentBoundFiles(1), /^1 file has eligible evidence/);
  assert.match(app, /describeAssessmentBoundFiles\(confirmed\.acquisitionStageCounts\?\.assessmentBoundFiles\)/);
  const preview = renderProposalPreview(node, { packets: [], proposalRouteAvailable: true, privacyBlocked: true });
  assert.match(preview.textContent, /Privacy screening blocked optional GenAI proposals for this run/);
  assert.doesNotMatch(preview.textContent, /0 controlled Intake facts/);
});

test("retrieval suggestions and local candidates have separate explicit UI authority boundaries", () => {
  assert.match(index, /id="request-retrieval-plan"[^>]*>Request Retrieval Suggestions/);
  assert.match(index, /id="execute-local-reread"[^>]*>Run One Local Re-read/);
  assert.match(app, /window\.confirm\(`Request suggestion-only retrieval planning/);
  assert.match(app, /purpose: "INTAKE_RETRIEVAL_PLANNING_FROM_SAFE_METRICS"/);
  assert.match(app, /window\.confirm\("Run exactly one bounded local re-read/);
  assert.match(app, /purpose: "EXECUTE_VALIDATED_RETRIEVAL_PLAN_LOCALLY"/);
  assert.match(app, /Retrieval suggestions are not evidence, field values, classifications, findings, or approvals/);
  assert.match(server, /lost its process-local evidence during a service restart or worker transition/);
  assert.match(app, /Results are validated candidates—not approved Intake/);
  assert.match(app, /Use candidate/);
  assert.match(app, /Decline candidate/);
  assert.match(app, /No option is preselected/);
  assert.match(app, /USER_ACCEPTED_ACQUIRED_CANDIDATE/);
  assert.match(app, /acquiredCandidateRef/);
  assert.doesNotMatch(app, /latestSolutionProfile\.fields\[[^\]]+\]\.value\s*=/);
});

test("ZIP source containers require explicit local extraction", () => {
  assert.match(index, /ZIP archives are not opened: extract them locally and select the extracted folder/);
  assert.match(app, /ZIP archive\(s\) must be extracted locally and selected as a folder/);
  assert.match(app, /\$\{entries.length - included - excluded - skipped\} need review/);
  assert.match(app, /previewSelectedSources\(\)/);
});

test("repository inventory review precedes file acquisition and scope edits reset Intake approval", () => {
  assert.match(index, /id="repository-scope-exclusions"/);
  assert.match(index, /id="repository-scope-inventory"/);
  assert.match(index, /class="check"><input id="repository-scope-reviewed" type="checkbox"/);
  assert.match(index, /Uncheck a file to exclude it and give a reason/);
  assert.match(app, /repository-scope-exclusions"\)\.addEventListener\("input", \(\) => invalidateRepositoryReview\(\)/);
  assert.match(app, /if \(!\$\("repository-scope-reviewed"\)\.checked\) throw[^\n]+\n[^\n]+\n[^\n]+\n[^\n]+readReviewedRepositoryFiles/);
  assert.match(app, /function invalidateRepositoryReview\(previewOptions\) \{\s+discoveryAttempt\+\+;\s+clearIntakeApproval\(\{ resetHistory: true \}\)/);
  assert.match(app, /scopeExclusionDrafts\.set\(file, ""\);\s+invalidateRepositoryReview\(\{ focusFile: file \}\)/);
  assert.match(app, /expectedAcquisitionManifestHash: sourceHash/);
  assert.match(app, /This is not a full repository or secret scan/);
});

test("the Intake workspace prefills AI proposals without a separate acceptance action", () => {
  assert.match(index, /id="intake-review-summary"/);
  assert.match(index, /id="declared-documentation-topics"/);
  assert.match(app, /Review exceptions first/);
  assert.match(app, /prefillProposalOnce/);
  assert.match(app, /prefilledProposalByField/);
  assert.match(app, /prefilled only into empty fields/);
  assert.match(app, /editable or removable/);
  assert.match(app, /editedProposalRef/);
  assert.match(app, /declinedProposalRef/);
  assert.match(app, /applyProposalToIntake/);
  assert.match(app, /field\.questionId/);
  assert.match(app, /Self-Declared · changed by user · V&V lifecycle cap applies/);
  assert.doesNotMatch(app, /Accept proposal/);
  assert.doesNotMatch(app, /Decline proposal/);
  assert.doesNotMatch(app, /latestSolutionProfile\.fields\[[^\]]+\]\.value\s*=/);
});

test("final Intake approval requires only solution identity and makes evidence gaps explicit", () => {
  assert.match(index, /Solution name · required/);
  assert.match(index, /Accountable owner · required/);
  assert.match(index, /id="intake-approval-dialog"/);
  assert.match(index, />Go back<\/button>/);
  assert.match(index, />Approve content<\/button>/);
  assert.match(index, /id="start-analysis-button"[^>]*>Start analysis<\/button>/);
  assert.match(app, /field\.requirement\?\.analysis === "VALUE_REQUIRED"/);
  assert.match(app, /remain empty or unresolved/);
  assert.match(app, /Analysis will treat them as evidence limitations/);
  assert.match(app, /All applicable Intake fields are filled/);
  assert.doesNotMatch(app, /explanation\.required/);
  assert.doesNotMatch(app, /resolutionState = "CONFLICT_REQUIRES_RESOLUTION"/);
  assert.match(app, /expectedSnapshotHash: snapshotHash/);
  assert.match(app, /\["QUEUED", "RUNNING"\]\.includes\(currentRun\.status\)/);
  assert.match(app, /RECOVERY_REQUIRES_REUPLOAD/);
  assert.match(app, /Model readiness:/);
});

test("local re-read is hidden once Intake proposals have been requested", () => {
  assert.match(app, /context\?\.stage === "DETERMINISTIC_DISCOVERY_COMPLETED"/);
  assert.match(app, /&& !context\?\.recheck/);
  assert.match(app, /latestDiscoveryContext\?\.recheck \|\| latestDiscoveryContext\?\.stage !== "DETERMINISTIC_DISCOVERY_COMPLETED"/);
  assert.match(server, /Local re-read must be completed before requesting GenAI Intake proposals/);
});

test("the service exposes an always-on cognitive contract without client credentials", () => {
  assert.match(server, /cognitiveMode: "ALWAYS_ON"/);
  assert.match(server, /function automaticApproval/);
  assert.match(server, /A user-approved immutable Intake snapshot is required before execution/);
  assert.match(server, /url\.pathname === "\/api\/assess"[\s\S]*?sendJson\(response, 410/);
  assert.doesNotMatch(server, /COGNITIVE_PIPELINE_ENABLED/);
  assert.doesNotMatch(server, /COGNITIVE_API_TOKEN/);
  assert.match(server, /cognitiveReadiness: modelPolicyReadiness\(policy\)/);
});

test("the Railway deployment always enforces production policy", () => {
  assert.match(railway.deploy.startCommand, /(?:^|\s)NODE_ENV=production(?:\s|$)/);
});

test("the dashboard opens without a password and write actions require ADMIN_SECRET", () => {
  assert.match(index, /<title>Solution Assurance Engine<\/title>/);
  assert.match(index, /<h1><a class="brand-link" href="\/thinking-flow" rel="noopener noreferrer" target="_blank">Solution Assurance Engine<\/a><\/h1>/);
  assert.match(index, /<footer><a class="brand-link" href="\/thinking-flow" rel="noopener noreferrer" target="_blank">Solution Assurance Engine<\/a>/);
  assert.match(index, /Viewing the thinking-flow visual, adding material, editing intake, or starting analysis requires the shared access password/);
  assert.doesNotMatch(index, /solution-assurance-engine-thinking-flow\.vercel\.app/);
  assert.match(index, /The Solution Assurance Engine creates evidence-gated readiness analysis from digital solutions by comparing declared purpose, documentation, implementation, testing, and observed behaviour under deterministic controls, using AI only in a bounded role, and reserving final authority for humans\./);
  assert.doesNotMatch(index, /AI Governance Engine/);
  assert.match(index, /id="write-access-dialog"/);
  assert.match(index, /href="\/user-guide\.html"/);
  assert.match(index, /href="\/data-handling\.html"/);
  assert.match(index, /Data Handling Overview/);
  assert.match(index, /JavaScript, TypeScript, Python/);
  assert.match(userGuide, /current status in fulfilling\s+regulatory, privacy, security, and governance demands/);
  assert.match(userGuide, /create a practical remediation and decision plan based on verified findings/);
  for (const doc of [userGuide, dataHandling]) {
    assert.match(doc, /JavaScript, TypeScript,? and Python|JavaScript, TypeScript, Python/);
    assert.match(doc, /JSON, Markdown, CSV, XLSX, PDF, DOCX,? and inert HTML|Markdown, PDF, DOCX, HTML, CSV &amp; XLSX/);
    assert.doesNotMatch(doc, /<style\b|onclick=|fonts\.googleapis\.com/i);
  }
  assert.match(app, /\/api\/v2\/session/);
  assert.match(app, /WRITE_ACCESS_REQUIRED/);
  assert.match(app, /isGuardedWriteTarget/);
  assert.match(server, /authorizeWriteAccess/);
  assert.match(server, /WRITE_ACCESS_DENIED/);
  assert.match(server, /url.pathname === "\/thinking-flow"/);
  assert.match(app, /a\.brand-link/);
});

test("asynchronous provider failures expose a stable limitation instead of provider detail", () => {
  assert.match(server, /const failure = classifyCognitiveFailure\(error\)/);
  assert.match(server, /run\.failureCode = failure\.code/);
  assert.match(server, /run\.retryDisposition = failure\.retryDisposition/);
  assert.match(server, /"Cognitive analysis could not complete safely\."/);
  assert.doesNotMatch(server, /run\.error = process\.env\.NODE_ENV/);
});

test("Enrich with GenAI applies No information offered, polishes fluency with revert, and preserves activeRunId across post-approval edits", () => {
  assert.match(index, /id="include-intake-wording" type="checkbox" checked/);
  assert.match(app, /markEmptyTopicsNoInformationOffered\(\)/);
  assert.match(app, /Revert to original wording/);
  assert.match(app, /NON_OVERLAPPING_TOPIC_GROUPS/);
  assert.match(app, /priorRevisionRef: lastApprovedSnapshotHash/);
  assert.match(app, /function invalidateApprovedDraftOnEdit\(\)/);
});
