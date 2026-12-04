import test from "node:test";
import assert from "node:assert/strict";
import { assessSolution } from "../src/engine.js";
import { buildTransitionBoundary } from "../src/core/assurance-summary.js";
import { SAMPLE_REQUEST } from "../src/sample.js";
import { assessmentStatusRows, criterionOutcomeRows, criterionOutcomesMarkup, renderAssuranceSummary, standaloneReportHtml, REPORT_VERSION } from "../public/report.js";

function request(overrides = {}) {
  const value = structuredClone(SAMPLE_REQUEST);
  Object.assign(value.dossier, overrides.dossier ?? {});
  if (overrides.sources) value.sources = overrides.sources;
  return value;
}

test("v1 includes complete case context and a deterministic lifecycle boundary", async () => {
  const result = await assessSolution(request());
  assert.equal(result.schemaVersion, "1.4.0");
  assert.equal(result.assuranceSummary.version, "assurance-summary-1.5.0");
  assert.equal(result.transitionBoundary.immutable, true);
  assert.equal(result.transitionBoundary.currentStage, result.solution.currentStage);
  assert.equal(result.transitionBoundary.targetStage, result.solution.targetStage);
  assert.equal(result.assuranceSummary.assessmentMode, "DETERMINISTIC_ONLY");
  assert.equal(result.assessmentIntake.identity.name, result.solution.name);
  assert.equal(result.assessmentIntake.data.personalData, result.solution.data.personalData);
  assert.ok(result.assuranceSummary.caseProfile.identityAndIntent.some((item) => item.field === "accountableOwner"));
  assert.ok(result.assuranceSummary.caseProfile.riskDeclarations.some((item) => item.field === "exposure.currentUserAccess"));
  assert.ok(result.assuranceSummary.caseProfile.riskDeclarations.some((item) => item.field === "exposure.intendedUserAccess"));
  assert.equal(result.assuranceSummary.caseProfile.riskDeclarations.some((item) => item.field === "exposure.externalUsers"), false);
  assert.equal(result.assuranceSummary.auditReference.canonicalJsonPath, "$.evidence");
  assert.equal(Object.hasOwn(result.assuranceSummary, "evidenceDigest"), false);
  assert.deepEqual(result.assuranceSummary.strengths, []);
  assert.ok(result.assuranceSummary.blockingFindings.every((item) => item.supportStatus === "COGNITIVE_VERIFICATION_NOT_RUN"));
  assert.ok(result.assuranceSummary.executiveGapGroups.length <= 8);
  assert.equal(result.assessmentIntake.version, "assessment-intake-1.3.0");
  assert.ok(result.assessmentIntake.questionnaire.answers.length > 0);
  assert.ok(result.assuranceSummary.caseProfile.classificationScreening.length > 0);
});

test("criterion outcomes stay conservative when exact locks or execution evidence are missing", () => {
  const entry = { objectId: "CTRL-EXAMPLE", kind: "CONTROL", domain: "A", status: "ASSESSED", evidenceStatus: "CLAIM_PROPOSED" };
  const pkg = { coverageMatrix: { entries: [
    { ...entry, title: "<sample criterion>", evidenceStatus: "NO_EVIDENCE_FOUND" },
    { ...entry, objectId: "EXAMPLE-QUESTION", kind: "ASSESSMENT", parentId: entry.objectId },
    { ...entry, objectId: "EXAMPLE-UNBOUND", status: "UNKNOWN", evidenceStatus: "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING" },
    { ...entry, objectId: "EXAMPLE-LEGACY", status: "UNKNOWN", evidenceStatus: null }
  ], domainStatus: { A: "COMPLETED" } }, cognitive: { lockedFindings: [
    { domains: ["A"], controlIds: [entry.objectId], statement: "Fixture-only finding prose" },
    { domains: ["B"], assessmentObjectIds: ["EXAMPLE-QUESTION"] }
  ] } };
  assert.deepEqual(criterionOutcomeRows(pkg).map(({ outcome }) => outcome), [
    "No supported result recorded — search not established", "Provisional claim — no locked finding",
    "No local evidence binding for this item", "Unknown — outcome not established"
  ]);
  for (const modelExecutionTrace of [[], [{ schemaName: "domain_a_claims", status: "COMPLETED" }]]) {
    const historical = { ...pkg, cognitive: { ...pkg.cognitive, modelExecutionTrace } };
    assert.equal(criterionOutcomeRows(historical)[0].outcome, "No supported result recorded — search not established");
  }

  const withSearchScope = (domain, scope) => ({
    ...pkg, cognitive: { ...pkg.cognitive, coverage: { itemSearchScopes: [{ objectId: entry.objectId, domain, scope }] } }
  });
  assert.equal(criterionOutcomeRows(withSearchScope("B", "BOUNDED_EVIDENCE_BATCH"))[0].outcome, "No supported result recorded — search not established");
  assert.equal(criterionOutcomeRows(withSearchScope("A", "BOUNDED_EVIDENCE_BATCH"))[0].outcome, "Searched in a bounded batch — no supported result retained");
  assert.equal(criterionOutcomeRows(withSearchScope("A", "NO_RELEVANT_EVIDENCE_PACKET"))[0].outcome, "No eligible evidence routed");
  const html = criterionOutcomesMarkup(pkg);
  assert.match(html, /&lt;sample criterion&gt;/);
  assert.doesNotMatch(html, /Fixture-only finding prose|<sample criterion>|EXAMPLE-QUESTION/);
  assert.equal(criterionOutcomeRows({ ...pkg, cognitive: {} })[1].outcome, "Claim proposed — lock outcome not recorded");
  assert.equal(criterionOutcomesMarkup({ ...pkg, cognitive: null }), "");
});

test("the Workspace and reports distinguish approved deferrals from stopped or unrouted work", async () => {
  const pkg = await assessSolution(request());
  const outcomes = [
    ["Deferred criterion", "UNKNOWN", "DEFERRED_BY_SCOPE", "Deferred by approved assessment scope"],
    ["Unrouted criterion", "UNKNOWN", "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING", "No local evidence binding for this item"],
    ["Failed criterion", "FAILED", "COGNITIVE_BUDGET_EXHAUSTED", "Stopped by a budget limit"],
    ["Later criterion", "UNKNOWN", "NOT_ATTEMPTED_AFTER_BATCH_FAILURE", "Not attempted after an earlier batch stopped"],
    ["Unrecorded criterion", "UNKNOWN", null, "Unknown — outcome not established"]
  ];
  pkg.coverageMatrix = { entries: outcomes.map(([title, status, evidenceStatus], index) => ({
    objectId: `criterion-${index}`, domain: "A", kind: "CONTROL", mandatory: true, title, status, evidenceStatus
  })) };
  pkg.cognitive = { coverageMatrix: pkg.coverageMatrix, coverage: { complete: false } };

  // The earlier result shape already recorded deferrals at criterion level.
  const legacyRows = criterionOutcomeRows(pkg);
  assert.deepEqual(legacyRows.map(({ outcome }) => outcome), outcomes.map((row) => row[3]));
  // An approval record alone does not establish a criterion outcome.
  pkg.cognitive.budget = { reviewedPartial: { deferredBatches: [{ workItemIds: ["criterion-0", "criterion-4"] }] } };
  assert.deepEqual(criterionOutcomeRows(pkg), legacyRows);
  const status = Object.fromEntries(assessmentStatusRows(pkg));
  assert.match(status["Evidence coverage"], /5 mandatory item\(s\): 4 unknown \(1 deferred by approved scope\), 1 failed/);
  assert.equal(status["Readiness recommendation"], Object.fromEntries(assessmentStatusRows({ ...pkg, cognitive: null }))["Readiness recommendation"]);

  const workspaceMarkup = criterionOutcomesMarkup(pkg);
  const browserReport = { replaceChildren() {} };
  renderAssuranceSummary(browserReport, pkg);
  for (const html of [browserReport.innerHTML, standaloneReportHtml(pkg)]) {
    assert.ok(html.includes(workspaceMarkup));
    assert.ok(html.includes(status["Evidence coverage"]));
  }
});

test("searched-empty results stay in the headline and are not shown as a successful assessment", () => {
  const entry = (objectId, status, evidenceStatus) => ({ objectId, domain: "D", kind: "CONTROL", mandatory: true, title: objectId, status, evidenceStatus });
  const coverageMatrix = { entries: [
    entry("new-empty", "UNKNOWN", "NO_EVIDENCE_FOUND"),
    entry("old-empty", "ASSESSED", "NO_EVIDENCE_FOUND"),
    entry("unrouted", "UNKNOWN", "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING"),
    entry("deferred", "UNKNOWN", "DEFERRED_BY_SCOPE")
  ] };
  const pkg = {
    cognitive: { coverage: { complete: false, itemSearchScopes: [{ domain: "D", objectId: "new-empty", scope: "BOUNDED_EVIDENCE_BATCH" }] }, coverageMatrix },
    coverageMatrix
  };
  const rows = Object.fromEntries(criterionOutcomeRows(pkg).map((row) => [row.objectId, row.outcome]));
  assert.equal(rows["new-empty"], "Searched in a bounded batch — no supported result retained");
  assert.equal(rows["old-empty"], "No supported result recorded — search not established");
  assert.equal(rows.unrouted, "No local evidence binding for this item");
  assert.equal(rows.deferred, "Deferred by approved assessment scope");
  const headline = Object.fromEntries(assessmentStatusRows(pkg))["Evidence coverage"];
  assert.match(headline, /4 mandatory item\(s\): 4 unknown \(2 searched with no retained result; 1 deferred by approved scope\), 0 failed/);
  assert.match(headline, /Coverage does not establish assurance/);
});

test("deployment targets use the production boundary label", async () => {
  const result = await assessSolution(request({ dossier: { targetStage: "DEPLOYMENT" } }));
  assert.equal(result.transitionBoundary.label, "Deterministic Production Boundary");
  assert.equal(result.transitionBoundary.maximumLifecycleStage, "VERIFICATION_AND_VALIDATION");
  assert.ok(result.hardGates.some((item) => item.code === "SELF_DECLARED_INTAKE_BOUNDARY" && item.outcome === "BLOCK"));
  assert.ok(["PROGRESSION_BLOCKED", "HUMAN_DECISION_REQUIRED", "CURRENT_STAGE_ONLY", "CONDITIONALLY_ALLOWED", "PROGRESSION_ALLOWED"].includes(result.transitionBoundary.status));
});

test("an unknown target does not define a progression boundary even without gates", () => {
  const dossier = request({ dossier: { targetStage: "UNKNOWN" } }).dossier;
  const boundary = buildTransitionBoundary({ dossier, gates: [], domains: [], humanDecisions: [], readiness: { outcome: "READY_FOR_NEXT_STAGE" } });
  assert.equal(boundary.status, "HUMAN_DECISION_REQUIRED");
  assert.deepEqual(boundary.permittedUses, []);
  assert.match(boundary.headline, /does not establish an operating or progression boundary/);
  assert.ok(boundary.conditions.some(({ statement }) => statement.startsWith("Declare the target lifecycle stage")));
  assert.ok(!boundary.conditions.some(({ statement }) => /^Declare the (?:intended purpose|current lifecycle stage)/.test(statement)));
});

test("hard gates expose deterministic clearance and authority contracts", async () => {
  const result = await assessSolution(request({ dossier: { classification: { prohibitedPractice: true, highRiskCandidate: false } } }));
  const gate = result.hardGates.find((item) => item.code === "PROHIBITED_PRACTICE");
  assert.ok(gate.clearanceCriteria.length > 0);
  assert.ok(gate.requiredEvidenceKinds.length > 0);
  assert.ok(gate.ruleIds.length > 0);
  assert.equal(gate.blockedTransition, result.solution.targetStage);
});

test("empty playbook output explains that no approved object-mapped tactic is available", async () => {
  const result = await assessSolution(request({ sources: [] }));
  assert.equal(result.actions.length, 0);
  assert.equal(result.assuranceSummary.actionAvailability.status, "NO_APPROVED_TACTIC_AVAILABLE");
  assert.match(result.assuranceSummary.actionAvailability.message, /assessment instrument and approved Playbook are loaded/i);
  assert.match(result.assuranceSummary.knowledgeNotice, /assessment instrument loaded/i);
  assert.equal(result.knowledge.playbookStatus, "APPROVED");
  assert.equal(result.knowledge.assessmentObjectsStatus, "NOT_PUBLISHED");
  assert.equal(result.knowledge.counts.tactics, 119);
  const html = standaloneReportHtml(result);
  assert.match(html, /Execution<\/span><strong>Deterministic result returned/);
  assert.match(html, /Independent verification<\/span><strong>Not requested in this deterministic assessment/);
  assert.match(html, /Publication<\/span><strong>Publication check not run/);
  assert.match(html, /Knowledge release<\/span><strong>Assessment Objects Not Published/);
  const playbook = html.match(/<section class="report-section" data-report-section="10">.*?<\/section>/)?.[0];
  assert.match(playbook, /No locked findings are available to retrieve Playbook tactics/);
  assert.doesNotMatch(playbook, /not yet published/);
});

test("standalone report is escaped, offline, lean and case-identifiable", async () => {
  const result = await assessSolution(request({ dossier: { name: "<script>alert(1)</script>", intendedPurpose: "<img src=x onerror=alert(1)>" } }));
  const html = standaloneReportHtml(result);
  assert.doesNotMatch(html, /<script|<img/i);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, new RegExp(REPORT_VERSION));
  assert.match(html, new RegExp(result.packageHash));
  assert.doesNotMatch(html, /Evidence Digest|raw evidence excerpt/i);
  assert.doesNotMatch(html, /allowedUses|userScope|monitoringOwner|Userscope|Datascope/);
  assert.match(html, /Deterministic controls evaluated/);
  assert.match(html, /Verified evidence/);
  assert.match(html, /Leading decision drivers/);
  assert.match(html, /Trace:/);
  const ordered = ["01 · Decision", "Case Profile and Assessment Scope", "Documentation Alignment", "Deterministic Lifecycle Transition Boundary", "Evidence Interpretation", "Hard-Gate Matrix", "A–F Domain Overview", "Confirmed Strengths", "Blocking Gaps and Unknowns", "Governance Action Playbook", "Human Authority", "Audit Identity", "Limitations"];
  let cursor = -1;
  for (const heading of ordered) {
    const next = html.indexOf(heading);
    assert.ok(next > cursor, `${heading} must appear in report order`);
    cursor = next;
  }
});

test("standalone report preserves UTF-8 punctuation without mojibake", async () => {
  const html = standaloneReportHtml(await assessSolution(request()));
  const roundTrip = Buffer.from(html, "utf8").toString("utf8");
  assert.match(roundTrip, /— Assurance Summary/);
  assert.match(roundTrip, /01 · Decision/);
  assert.match(roundTrip, /Design And Development → Verification And Validation/);
  assert.doesNotMatch(roundTrip, /â€”|Â·|â†’|Aâ€“F/);
});

test("executive report consolidates detailed gaps while JSON retains them", async () => {
  const result = await assessSolution(request({ sources: [] }));
  const detailed = result.assuranceSummary.blockingFindings.length;
  assert.ok(detailed > result.assuranceSummary.executiveGapGroups.length);
  const html = standaloneReportHtml(result);
  assert.equal((html.match(/No acceptable evidence establishes this control/g) ?? []).length, 0);
  assert.ok(result.domains.flatMap((domain) => domain.gaps).length > 0);
});
