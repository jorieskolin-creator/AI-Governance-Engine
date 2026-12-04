import assert from "node:assert/strict";
import test from "node:test";
import { DOMAINS } from "../src/contracts.js";
import { approvedBudgetScenario, budgetReviewLimits, buildBudgetReview, buildOfflinePartialBudgetForecast, modelBudgetForReview, preparePartialBudgetApproval } from "../src/cognitive/budget-review.js";
import { CLAIM_REVIEW_STEPS } from "../src/cognitive/claim-review-timing.js";
import { validateExecutionApproval, validatePreflightInput } from "../src/cognitive/contracts.js";
import { adaptiveDomainBatchRequest, auditOfflineDomainBindings, buildOfflineDomainExecutionPlan, compareOfflineBroadHintReview, domainExecutionWorkHash, evaluateDomainFeasibility } from "../src/cognitive/domain-execution-plan.js";
import { DOMAIN_GAP_PLANNING_PURPOSE, DOMAIN_LOCAL_REREAD_PURPOSE, executeDomainGapReread, planDomainGapRetrieval } from "../src/cognitive/domain-gap-planner.js";
import { validateProviderEvidence } from "../src/cognitive/evidence-egress.js";
import { assessmentWorkItems } from "../src/cognitive/integrity.js";
import { modelPolicy } from "../src/cognitive/model-policy.js";
import { releaseLocalEvidenceForCognitiveExecution } from "../src/cognitive/orchestration.js";
import { checkCognitiveAdmission, executeCognitiveRun } from "../src/cognitive/pipeline.js";
import { confirmPreflightDossier, createPreflight, packetize, publicPreflightView, validateExecutionPacketManifest } from "../src/cognitive/preflight.js";
import { deserializeDurableRun, serializeDurableRun } from "../src/cognitive/run-persistence.js";
import { parseAndScreenSources } from "../src/cognitive/source-intake.js";
import { describeRenderedAttempt, ModelBudget, renderProviderAttempt, StructuredModelClient } from "../src/cognitive/provider-client.js";
import { buildOfflineWholeRunExecutionPlan } from "../src/cognitive/whole-run-feasibility.js";
import { stableStringify } from "../src/core/hash.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { buildDeclarationComparison } from "../src/intake/declaration-comparison.js";
import { isSubjectBoundIntakeExcerpt } from "../src/intake/domain-stage-packets.js";
import { deniesProviderClaims } from "../src/intake/evidence-qualification.js";
import { loadKnowledgeSnapshot } from "../src/knowledge/provider.js";
import { SAMPLE_REQUEST } from "../src/sample.js";
import { REPOSITORY_SCOPE_VERSION } from "../public/upload-types.js";

// Minimal synthetic WordprocessingML archive, not a captured upload. Three paragraphs
// identify Juniper, describe its visitor-facing purpose and exclude applicant ranking.
const purposeDocx = `
UEsDBBQAAAAIAAAAIQB0JJxTuwAAAD4BAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbJWQuQ7CMAyGX6XKiqgRAwNquwArMPACVuq2
EbkUuxxvT8o1sDHa//FZrk73SFzcnPVcq0EkrgFYD+SQyxDJZ6ULyaHkMfUQUZ+xJ1guFivQwQt5mcvUoZpqSx2OVordLa/ZBF+r
RJZVsXkZJ1atMEZrNErW4eLbH8r8TShz8unhwUSeZYOCpjpcKCXTUnHEJHt0uQ6uIbXQBj26jCgn41+80HVG0zc/tcUUNDEb3ztb
fhWHxn/ugOfbmgdQSwMEFAAAAAgAAAAhAGF7L0OJAAAA8gAAAAsAAABfcmVscy8ucmVsc43POw4CIRAG4KsQDrCzWlgYoLLZ1ngB
AsMjLo8MGPX2UlisxsJy5p98f0accdU9ltxCrI090pqb5KH3egRoJmDSbSoV80hcoaT7GMlD1eaqPcJ+ng9AW4MrsTXZYiWnxe44
uzwr/mMX56LBUzG3hLn/qPi6GLImj13yeyEL9r2eBstBCfh4Ub0AUEsDBBQAAAAIAAAAIQAYpYrAygAAAFMBAAARAAAAd29yZC9k
b2N1bWVudC54bWyFkEFOAzEMRa9i9QBNxYJFNMyODauKniAkbicwsSPbYdqevhNEhYSQ2DzLsr/+t4fFJ46tIBmcy0zql6fNZFa9
cxonLEG3XJHW2ZGlBFtbObmFJVXhiKqZTmV2D7vdoysh02YcFv/G6dJr7ZAOG18a5YoCexY78pzZQyZDSpigKQ6uL3XKF+tv/b5J
ZUUPh1ZKkHxF0AvZhJYjrFneMRrEIElhTQr1bgOfWbOx6PZfi+dznNt3Hg+vgT4g1DrnGMj+lLv7qe7njeMNUEsBAhQDFAAAAAgA
AAAhAHQknFO7AAAAPgEAABMAAAAAAAAAAAAAAIABAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAMUAAAACAAAACEAYXsvQ4kA
AADyAAAACwAAAAAAAAAAAAAAgAHsAAAAX3JlbHMvLnJlbHNQSwECFAMUAAAACAAAACEAGKWKwMoAAABTAQAAEQAAAAAAAAAAAAAA
gAGeAQAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAMAAwC5AAAAlwIAAAAA`.replace(/\s/g, "");
const purpose = "Summarize synthetic project cards for portfolio visitors.";
const fixture = {
  readme: ["README.md", "text/markdown", `# Juniper Portfolio\n\nIntended purpose: ${purpose}`],
  manifest: ["package.json", "application/json", '{"name":"juniper-portfolio","version":"1.0.0"}'],
  brief: ["briefs/portfolio-purpose.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", purposeDocx, "base64"],
  addendum: ["governance/purpose-addendum.md", "text/markdown", "# Juniper Portfolio scope addendum\n\nIntended purpose: Rank applicants for hiring.\nAn audit and monitoring review is required."],
  store: ["src/session-store.js", "application/javascript", "export function save(pool, input) { return pool.query('INSERT INTO chat_sessions VALUES ($1)', [input]); }"],
  cleanup: ["src/session-cleanup.js", "application/javascript", "export function purge(pool) { return pool.query('DELETE FROM chat_sessions WHERE expires_at <= NOW()'); }"],
  counter: ["src/archive-store.js", "application/javascript", "export function archive(pool, input) { return pool.query('INSERT INTO audit_transcripts VALUES ($1)', [input]); }"],
  testCode: ["test/retention.test.js", "application/javascript", "export const retentionTest = () => assert.equal(purgeExpired(), 1);"],
  executed: ["evidence/test-results.md", "text/markdown", "Execution status: Passed\nScope: Juniper Portfolio expiry in the isolated test harness\nMethod: Retention evaluation with a synthetic clock\nDate: 2026-08-05\nVersion: 1.0.0\nLimitations: No live operation tested."],
  reference: ["test/fixtures/copied-purpose.md", "text/markdown", "Solution name: Irrelevant Template\nIntended purpose: Import sample records.\nRetention: None."],
  generic: ["briefs/install-notes.md", "text/markdown", "# Getting started\n\nOpen a terminal and follow the numbered instructions."]
};
const outsideApp = new Set(["brief", "addendum", "generic"]);
const reducedLabels = new Set(["brief", "addendum", "counter", "executed"]);
const expectedRoles = {
  readme: "SOLUTION_DECLARATION", manifest: "IMPLEMENTATION", brief: "SOLUTION_DECLARATION",
  addendum: "SOLUTION_DECLARATION", store: "IMPLEMENTATION", cleanup: "IMPLEMENTATION", counter: "IMPLEMENTATION",
  testCode: "TEST_IMPLEMENTATION", executed: "EXECUTED_TEST_RECORD", reference: "REFERENCE_ONLY", generic: "CONTEXT_ONLY"
};
// Hand-labeled using fixture content and criterion definitions, not router output.
// These are minimum material packet/criterion pairs, not assertions of compliance.
const materialPairs = [["readme", "CTRL-A1"], ["brief", "CTRL-A1"], ["addendum", "CTRL-A1"],
  ["store", "CTRL-B2"], ["cleanup", "CTRL-B2"], ["counter", "CTRL-B2"], ["executed", "CTRL-D2"]];
const unrelatedPairs = [["store", "CTRL-B4"], ["executed", "CTRL-D1"]];
const unknownCriteria = { "CTRL-E2": "No user recourse or impact record", "CTRL-D5": "No recovery or rollback record" };
const providers = ["OPENAI", "MOONSHOT", "XAI"];
const policy = modelPolicy({ OPENAI_API_KEY: "offline-test", MOONSHOT_API_KEY: "offline-test", XAI_API_KEY: "offline-test" });
const budgetOptions = { protectedHeadroomByStage: { VERIFICATION: { calls: 32, tokens: 240000 }, ADJUDICATION: { calls: 32, tokens: 200000 } } };
const maxDomainClaimsPerBatch = 1;
const domainConcurrency = 3;
const now = new Date("2026-08-05T08:00:00Z");
const sorted = (values) => [...new Set(values)].sort();
const p95 = (samples) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1] ?? null;

async function acquire(rooted, reduced = false, extraSources = {}) {
  const entries = Object.entries({ ...fixture, ...extraSources }).map(([label, [name, mimeType, content, encoding]]) => [label, {
    path: !rooted && !outsideApp.has(label) ? `applications/juniper/${name}` : name, mimeType, content, encoding
  }]);
  const excluded = (label) => reduced && reducedLabels.has(label);
  const run = await createPreflight({ sources: entries.filter(([label]) => !excluded(label)).map(([, source]) => source),
    repositoryScope: { version: REPOSITORY_SCOPE_VERSION, reviewed: true, assessedRoot: rooted ? "Juniper" : "Portfolio bundle",
      inventory: entries.map(([, { path }]) => ({ path })),
      exclusions: entries.filter(([label]) => excluded(label)).map(([, { path }]) => ({ path, reason: "Deliberate Step A comparison" })) }
  }, { now });
  return { run, labels: new Map(entries.map(([label, { path }]) => [path, label])) };
}

function qualification({ run, labels }) {
  const sources = Object.fromEntries(run.sourceIngestion.items.map(({ path, disposition }) => {
    const unit = run.localSourceUnits.find((item) => item.path === path);
    return [labels.get(path), { disposition, role: unit?.evidenceRole ?? null, ceiling: unit?.assuranceCeiling ?? null, extracted: Boolean(unit) }];
  }));
  const bySourceId = new Map(run.registeredSources.map(({ id, path }) => [id, labels.get(path)]));
  const fields = Object.fromEntries(run.intakeCandidates.candidates.filter(({ fieldId }) => ["name", "intendedPurpose"].includes(fieldId))
    .map(({ fieldId, acquisitionState, sourceRefs, conflicts }) => [fieldId, { acquisitionState, conflictCount: conflicts.length,
      sources: sorted(sourceRefs.map(({ sourceId }) => bySourceId.get(sourceId))) }]));
  return { sources, fields };
}

async function approve({ run, labels }) {
  const dossier = { ...structuredClone(SAMPLE_REQUEST.dossier), name: "Juniper Portfolio", intendedPurpose: purpose, accountableOwner: "Portfolio team" };
  await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.initialSolutionProfile), approval: { confirmed: true, actorRef: "TEST_USER" } }, { now });
  run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers })) }, run);
  run.declarationComparison = buildDeclarationComparison(run.approvedIntake, run.localSourceUnits, run.registeredSources);
  const sourceLabels = new Map(run.registeredSources.map(({ id, path }) => [id, labels.get(path)]));
  const units = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
  const unitLabels = new Map(units.map(({ id, sourceId, evidenceKind }) =>
    [id, evidenceKind === "DECLARATION" ? "approved-intake" : sourceLabels.get(sourceId)]));
  const unitKinds = new Map(units.map(({ id, evidenceKind }) => [id, evidenceKind]));
  assert.ok([...unitLabels.values()].every(Boolean));
  const claimLabels = new Set(units
    .filter((unit) => !deniesProviderClaims(unit) && unit.evidenceKind !== "DECLARATION").map(({ id }) => unitLabels.get(id)));
  for (const label of ["reference", "generic", "testCode"]) assert.ok(!claimLabels.has(label), `${label}: no claim-eligible unit`);
  releaseLocalEvidenceForCognitiveExecution(run);
  assert.equal(run.localSourceUnits.length, 0);
  return { unitLabels, unitKinds, claimLabels };
}

class PlanningClient extends StructuredModelClient {
  requests = [];

  async generate(request) {
    const { schemaName, prompt, profile, fallbackProfiles = [] } = request;
    const domain = /^domain_([a-f])_claims$/.exec(schemaName)?.[1]?.toUpperCase();
    const routes = [profile, ...fallbackProfiles].map((route) => ({ provider: route.provider, model: route.model,
      normal: renderProviderAttempt({ ...request, profile: route, preserveEvidence: true }).size,
      repair: renderProviderAttempt({ ...request, profile: route, preserveEvidence: true, repair: true }).size
    }));
    this.requests.push({ schemaName, domain, routes, ...(domain ? { status: "PLANNED",
      sourceUnitIds: Array.from(prompt.matchAll(/^SOURCE_UNIT (unit-[a-f0-9]+)$/gm), ([, id]) => id).sort(),
      workItemIds: JSON.parse(prompt.split("\nASSESSMENT_WORK_ITEMS\n")[1].split("\n")[0]).map(({ objectId }) => objectId)
    } : {}) });
    return super.generate(request);
  }
}

// Keep the fixed-mode empty semantic-routing response explicit. No candidate claims or narrative.
function emptyTransport({ schemaName, profile }) {
  const values = { solution_model: { facts: [], contradictions: [], unknowns: [] }, semantic_packet_routing: { routes: [] },
    readiness_synthesis: { items: [] }, narrative_fact_check: { supported: true, itemResults: [] } };
  const value = /^domain_[a-f]_claims$/.test(schemaName) ? { claims: [] } : values[schemaName];
  assert.ok(value, "unexpected transport stage in empty-response workload");
  return { value, responseModel: profile.model, usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 } };
}

function promptSection(prompt, section, next) {
  return JSON.parse(prompt.split(`\n${section}\n`)[1].split(`\n${next}\n`)[0]);
}

function juniperReviewResponse(schemaName, prompt, evidenceQuotes, {
  controlId = "CTRL-B2", domain = "B", factClass = "OBSERVED", category = "architecture", assuranceState = "IMPLEMENTED",
  statement = "The submitted implementation describes expiry-based session record cleanup.",
  support = "The implementation summaries describe the cleanup behavior.", limitation = "Static evidence only.",
  adjudicationSupport = "The static cleanup statement is supported."
} = {}) {
  const sourceUnitIds = evidenceQuotes.map(({ sourceUnitId }) => sourceUnitId);
  if (schemaName === "solution_model") return { facts: [{ factClass, category,
    statement, sourceUnitIds, evidenceQuotes }], contradictions: [], unknowns: [] };
  if (schemaName === "solution_fact_verification") return { factResults: promptSection(prompt, "SOLUTION_FACT_CANDIDATES", "SOURCE_PACKET").map((fact) => ({
    factId: fact.id, status: "SUPPORTED", rationale: support,
    checkedSourceUnitIds: fact.sourceUnitIds, conflictingSourceUnitIds: []
  })) };
  if (/^domain_[a-f]_claims$/.test(schemaName)) {
    const items = promptSection(prompt, "ASSESSMENT_WORK_ITEMS", "SCOPED_CRITERIA");
    return { claims: items.some(({ objectId }) => objectId === controlId) ? [{
      claimType: "CONTROL_SUPPORT", statement, sourceUnitIds, evidenceQuotes, controlIds: [controlId], domains: [domain],
      assessmentObjectIds: [], requirementIds: [], antiPatternIds: [], findingDefinitionIds: [],
      severity: "HIGH", proposedAssuranceState: assuranceState, proposedFindingState: null, absenceTest: null, limitations: [limitation]
    }] : [] };
  }
  if (schemaName === "targeted_rescan") return { claims: [] };
  if (["claim_verification", "claim_adjudication"].includes(schemaName)) {
    const adjudicating = schemaName === "claim_adjudication";
    const claim = promptSection(prompt, "CANDIDATE_CLAIM", adjudicating ? "VERIFICATIONS" : "SOURCE_PACKET");
    return { status: adjudicating ? "SUPPORTED" : "PARTIAL", rationale: adjudicating ? adjudicationSupport : "Independent adjudication is needed.",
      checkedSourceUnitIds: claim.sourceUnitIds, conflictingSourceUnitIds: [], acceptedAssuranceState: assuranceState,
      mappingStatus: "SUPPORTED", scopeStatus: "SUPPORTED", quoteStatus: "SUPPORTED" };
  }
  if (schemaName === "readiness_synthesis") {
    const [finding] = promptSection(prompt + "\n", "LOCKED_DECISION_DATA", "END_LOCKED_DECISION_DATA").lockedFindings;
    return { items: [{ id: "fixture-juniper-publication", section: "DOMAIN_NARRATIVE", domain, authority: null,
      text: statement, findingIds: [finding.id], controlIds: [controlId], gateIds: [], evidenceIds: [], actionIds: [] }] };
  }
  assert.equal(schemaName, "narrative_fact_check");
  return { supported: true, itemResults: promptSection(prompt, "SYNTHESIS", "LOCKED_FINDINGS").items
    .filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC").map(({ id }) => ({
      itemId: id, status: "SUPPORTED", rationale: "The statement stays within the cited implementation evidence.", correctedText: "",
      issueType: null, affectedFindingIds: [], affectedActionIds: []
    })) };
}

async function assertFullJuniperInputTargetBlock({ run, options, preview, defaults, noFetch }) {
  const plan = buildOfflineDomainExecutionPlan(run, { ...options, budget: defaults });
  assert.equal(plan.feasibility.p95InputTokens, 8_400);
  assert.equal(plan.feasibility.maxInputTokens, 8_400);
  assert.ok(plan.feasibility.maxInputTokens <= 12_000);
  assert.equal(plan.feasibility.limits.inputTarget, 8_000);
  assert.equal(plan.feasibility.limits.inputHardLimit, 12_000);
  assert.equal(plan.feasibility.limits.hardCalls, 48);
  assert.ok(plan.feasibility.issues.includes("DOMAIN_INPUT_TARGET_EXCEEDED"));
  assert.deepEqual(preview.planBlocks, ["DOMAIN_INPUT_TARGET_EXCEEDED"]);
  assert.deepEqual(preview.domainInput, { p95InputTokens: 8_400, inputTarget: 8_000 });
  assert.ok(preview.scenarios.every(({ status, offeredLimits }) => status === "BLOCKED" && offeredLimits === null));
  for (const { id } of preview.scenarios) {
    assert.throws(() => approvedBudgetScenario(preview, preview.previewHash, id), (error) => {
      assert.equal(error.statusCode, 409);
      assert.equal(error.failureCode, "COGNITIVE_PLAN_INFEASIBLE");
      assert.match(error.message, /8400 estimated input tokens, above the 8000 target/);
      assert.match(error.message, /Raising call, token, or time caps does not clear this block/);
      return true;
    });
  }
  const stages = ["SOLUTION_UNDERSTANDING", "DOMAIN_ASSESSMENT", "VERIFICATION", "ADJUDICATION", "SYNTHESIS", "FACT_CHECK"];
  const raisedBudget = {
    maxCalls: 500, maxTokens: 20_000_000, maxMs: 3_600_000,
    maxCallsByStage: Object.fromEntries(stages.map((stage) => [stage, 500])),
    maxTokensByStage: Object.fromEntries(stages.map((stage) => [stage, 10_000_000])),
    maxMsByStage: Object.fromEntries(stages.map((stage) => [stage, 3_600_000])),
    protectedHeadroomByStage: { VERIFICATION: { calls: 40, tokens: 1_000_000 }, ADJUDICATION: { calls: 40, tokens: 1_000_000 } }
  };
  const admission = checkCognitiveAdmission(run, { ...options, budget: new ModelBudget(raisedBudget) });
  assert.equal(admission.status, "DOES_NOT_FIT");
  assert.deepEqual(admission.violations, []);
  assert.deepEqual(admission.adaptiveDomain.blockedPlanReasons, ["DOMAIN_INPUT_TARGET_EXCEEDED"]);
  assert.equal(admission.adaptiveDomain.p95InputTokens, 8_400);
  assert.equal(admission.adaptiveDomain.inputTarget, 8_000);
  let transportCalls = 0;
  await assert.rejects(executeCognitiveRun(run, {
    ...options, budgets: raisedBudget, transport: () => { transportCalls += 1; throw new Error("Admission must precede transport"); }
  }), (error) => {
    assert.equal(error.statusCode, 409);
    assert.equal(error.failureCode, "COGNITIVE_PLAN_INFEASIBLE");
    assert.equal(error.feasibility.adaptiveDomain.p95InputTokens, 8_400);
    assert.match(error.message, /above the 8000 target/);
    assert.match(error.message, /Raising call, token, or time caps does not clear this block/);
    assert.doesNotMatch(error.message, /separately approved allowance/);
    return true;
  });
  assert.equal(transportCalls, 0);
  assert.equal(noFetch.mock.callCount(), 0);
}

for (const scope of ["full", "reduced"]) test(scope === "reduced"
  ? "Juniper reviewed budget replays independent review and publication at reduced scope"
  : "Juniper full scope cannot be queued when the domain input target is exceeded", async (t) => {
  const reduced = scope === "reduced";
  const noFetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline replay cannot fetch"); });
  const acquired = await acquire(false, reduced);
  const { run } = acquired;
  const { unitLabels } = await approve(acquired);
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const defaults = new ModelBudget().view();
  const options = { knowledge, policy, maxDomainClaimsPerBatch, domainConcurrency, adaptiveDomainBatching: true };
  const previewOptions = { ...options, budget: defaults, maxExtraAttempts: 8 };
  const defaultPreview = buildBudgetReview(run, { ...previewOptions, limits: budgetReviewLimits(defaults) });
  assert.deepEqual(defaultPreview.scenarios.map(({ status }) => status), ["BLOCKED", "BLOCKED", "BLOCKED"]);
  if (reduced) assert.deepEqual(defaultPreview.scenarios[0].defaultShortfalls, [
    { scope: "VERIFICATION", metric: "elapsedMs", required: 635_000, limit: 600_000 },
    { scope: "ADJUDICATION", metric: "elapsedMs", required: 440_000, limit: 300_000 }
  ]);
  if (!reduced) {
    const [zeroExtra] = defaultPreview.scenarios;
    assert.deepEqual(zeroExtra.defaultShortfalls.map(({ scope, metric }) => [scope, metric]),
      ["RUN", "DOMAIN_ASSESSMENT", "VERIFICATION", "ADJUDICATION"].flatMap((scope) => [[scope, "tokens"], [scope, "elapsedMs"]]));
    for (const { id, offeredLimits } of defaultPreview.scenarios) {
      assert.equal(offeredLimits, null, id);
      assert.throws(() => approvedBudgetScenario(defaultPreview, defaultPreview.previewHash, id), {
        statusCode: 409, failureCode: "COGNITIVE_PLAN_INFEASIBLE"
      });
    }
    assert.equal(noFetch.mock.callCount(), 0);
  }
  const reducedScopeCeilings = { stages: { VERIFICATION: { elapsedMs: 640_000 }, ADJUDICATION: { elapsedMs: 450_000 } } };
  const fullScopeCeilings = {
    run: { tokens: 2_010_000, elapsedMs: 1_800_000 },
    stages: { DOMAIN_ASSESSMENT: { tokens: 1_025_000, elapsedMs: 1_600_000 },
      VERIFICATION: { tokens: 540_000, elapsedMs: 1_650_000 }, ADJUDICATION: { tokens: 335_000, elapsedMs: 1_220_000 } }
  };
  const preview = buildBudgetReview(run, { ...previewOptions, limits: budgetReviewLimits(defaults, reduced ? reducedScopeCeilings : fullScopeCeilings) });
  if (!reduced) {
    await assertFullJuniperInputTargetBlock({ run, options, preview, defaults, noFetch });
    return;
  }
  const scenario = approvedBudgetScenario(preview, preview.previewHash, "NONE");
  assert.equal(scenario.status, "HIGHER_BUDGET_REQUIRED");
  if (reduced) assert.deepEqual(scenario.offeredLimits.run, defaultPreview.limits.defaults.run);
  assert.deepEqual(preview.scenarios.slice(1).map(({ status }) => status), ["BLOCKED", "BLOCKED"]);
  const budget = modelBudgetForReview(preview, scenario);
  run.approvedBudget = { previewHash: preview.previewHash, workPlanHash: preview.workPlanHash, scenarioId: scenario.id,
    extraAttempts: scenario.extraAttempts, limits: scenario.offeredLimits };
  const plan = buildOfflineDomainExecutionPlan(run, { ...options, budget: budget.view() });
  assert.equal(plan.feasibility.p95InputTokens, 7_178);
  assert.ok(plan.feasibility.p95InputTokens <= plan.feasibility.limits.inputTarget);
  assert.ok(!plan.feasibility.issues.includes("DOMAIN_INPUT_TARGET_EXCEEDED"));
  assert.equal(preview.planBlocks, undefined);
  assert.equal(domainExecutionWorkHash(plan), preview.workPlanHash);
  const planned = plan.batches.filter(({ status }) => status === "PLANNED");
  const b2 = planned.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  const units = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
  const evidenceQuotes = ["store", "cleanup"].map((label) => {
    const unit = units.find(({ id, evidenceKind }) => b2.sourceUnitIds.includes(id) && unitLabels.get(id) === label
      && evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE");
    return { sourceUnitId: unit.id, quote: unit.content };
  });
  const attempts = [];
  const client = new PlanningClient({ policy, budget, transport: ({ profile, schemaName, prompt }) => {
    const ledger = budget.view();
    attempts.push({ role: profile.role, schemaName, startMs: time, finishMs: time + 1000,
      inFlightTokens: ledger.inFlightTokens, stageInFlightTokens: ledger.inFlightTokensByStage[profile.role] });
    time += 1000;
    const value = juniperReviewResponse(schemaName, prompt, evidenceQuotes);
    const usage = !reduced && attempts.length === 2 ? { inputTokens: 100 } : { inputTokens: 100, outputTokens: 25, totalTokens: 125 };
    return { value, responseModel: profile.model, usage };
  } });
  const result = await executeCognitiveRun(run, { ...options, budget, client, expectedWorkPlanHash: preview.workPlanHash });
  const { cognitive } = result;
  const batchKey = ({ domain, workItemIds, sourceUnitIds }) => JSON.stringify([domain, workItemIds, sourceUnitIds]);
  const batchesSent = client.requests.filter(({ domain }) => domain);
  assert.deepEqual(batchesSent.map(batchKey).sort(), planned.map(batchKey).sort());
  const projected = preview.domainWork.domains.flatMap(({ domain, batches }) => batches
    .filter(({ status }) => status === "PLANNED").map((batch) => ({ domain, ...batch })));
  const projectedSizing = projected.map((batch) => JSON.stringify([batchKey(batch),
    batch.primaryAttempt.estimatedInputTokens, batch.primaryAttempt.reservedOutputTokens, batch.maxRepairInputTokens]));
  const sentSizing = batchesSent.map((batch) => JSON.stringify([batchKey(batch),
    batch.routes[0].normal.estimatedInputTokens, batch.routes[0].normal.reservedOutputTokens,
    Math.max(...batch.routes.map(({ repair }) => repair.estimatedInputTokens))]));
  assert.deepEqual(sentSizing.sort(), projectedSizing.sort());
  for (const [label, objectId] of materialPairs) {
    const sent = batchesSent.some(({ workItemIds, sourceUnitIds }) => workItemIds.includes(objectId) && sourceUnitIds.some((id) => unitLabels.get(id) === label));
    assert.equal(sent, !reduced || !reducedLabels.has(label), `${label}/${objectId}`);
  }
  const b4 = batchesSent.find(({ workItemIds }) => workItemIds.includes("CTRL-B4"));
  assert.ok(!b4?.sourceUnitIds.some((id) => unitLabels.get(id) === "store"));
  const exactF5 = units.filter(({ id, evidenceKind, content }) => evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT"
    && unitLabels.get(id) === "addendum" && /monitoring review is required\./i.test(JSON.parse(content).sanitizedExcerpt));
  const f5 = batchesSent.find(({ workItemIds }) => workItemIds.includes("CTRL-F5"));
  if (!reduced) assert.ok(exactF5.some((unit) => unit.assuranceCeiling === "DECLARED" && f5?.sourceUnitIds.includes(unit.id)));
  if (reduced) assert.ok(result.hardGates.some(({ code }) => code === "SOURCE_COVERAGE_INCOMPLETE"));
  assert.equal(cognitive.solutionModel.verifiedFacts.filter(({ status }) => status === "VERIFIED").length, 1);
  assert.equal(cognitive.claimLedger.length, 1);
  const [claim] = cognitive.claimLedger;
  const reviewer = cognitive.verificationRecords.find(({ attempt }) => attempt === "PRIMARY");
  const adjudicator = cognitive.verificationRecords.find(({ attempt }) => attempt === "ADJUDICATION");
  assert.equal(new Set([claim.extractor.provider, reviewer.verifierProvider, adjudicator.verifierProvider]).size, 3);
  assert.equal(cognitive.lockedFindings.length, 1);
  assert.deepEqual(sorted(cognitive.lockedFindings[0].sourceUnitIds), sorted(evidenceQuotes.map(({ sourceUnitId }) => sourceUnitId)));
  assert.ok(cognitive.lockedFindings[0].evidenceLinks.every(({ locallyVerified }) => locallyVerified));
  assert.ok(cognitive.narrative.items.some(({ supportStatus }) => supportStatus === "FACT_CHECKED"));
  assert.equal(cognitive.budget.executionAllowances.additionalAttempts, 0);
  assert.equal(cognitive.budget.unknownUsageAttempts, reduced ? 0 : 1);
  assert.equal(cognitive.budget.inFlightTokens, 0);
  assert.deepEqual(cognitive.budget.reviewed, run.approvedBudget);
  assert.ok(cognitive.transmissionManifest.every(({ containsRawEvidence }) => !containsRawEvidence));
  assert.equal(noFetch.mock.callCount(), 0);

  const summarize = (observed, inFlight) => {
    const schemas = new Set(observed.map(({ schemaName }) => schemaName));
    const traces = cognitive.modelExecutionTrace.filter(({ schemaName }) => schemas.has(schemaName));
    assert.equal(traces.length, observed.length);
    return { calls: traces.length, tokens: traces.reduce((sum, { requestSize }) => sum + requestSize.estimatedInputTokens + requestSize.reservedOutputTokens, 0),
      elapsedMs: observed.at(-1).finishMs - observed[0].startMs, peakInFlightTokens: Math.max(...observed.map((attempt) => attempt[inFlight])),
      missingTotalUsage: traces.filter(({ usage }) => usage?.totalTokens == null).length };
  };
  const observed = summarize(attempts, "inFlightTokens");
  const byStage = Object.fromEntries(Object.keys(scenario.required.stages).map((role) =>
    [role, summarize(attempts.filter((attempt) => attempt.role === role), "stageInFlightTokens")]));
  assert.equal(observed.calls, cognitive.budget.calls);
  assert.equal(observed.elapsedMs, cognitive.budget.elapsedMs);
  assert.equal(observed.missingTotalUsage, cognitive.budget.unknownUsageAttempts);
  for (const [role, actual] of Object.entries(byStage)) assert.equal(actual.calls, cognitive.budget.callsByStage[role]);
  for (const [stage, actual, forecast] of [["RUN", observed, scenario.required.run],
    ...Object.entries(byStage).map(([role, actual]) => [role, actual, scenario.required.stages[role]])]) {
    for (const key of ["calls", "tokens", "elapsedMs"]) {
      assert.ok(actual[key] <= forecast[key], `${stage} ${key}: used ${actual[key]}, forecast ${forecast[key]}`);
    }
  }
  if (reduced) {
    const { claimBound } = preview;
    const { PRIMARY, RESCAN, RECHECK, ADJUDICATION } = CLAIM_REVIEW_STEPS;
    const forecastTiming = {
      VERIFICATION: {
        ownMs: 30_000 + claimBound * (PRIMARY.elapsedMs + RECHECK.elapsedMs),
        interleavedMs: {
          DOMAIN_ASSESSMENT: plan.feasibility.targetDomainMs + claimBound * RESCAN.elapsedMs,
          ADJUDICATION: (claimBound - 1) * ADJUDICATION.elapsedMs
        }
      },
      ADJUDICATION: {
        ownMs: claimBound * ADJUDICATION.elapsedMs,
        interleavedMs: {
          DOMAIN_ASSESSMENT: (claimBound - 1) * RESCAN.elapsedMs,
          VERIFICATION: (claimBound - 1) * (PRIMARY.elapsedMs + RECHECK.elapsedMs)
        }
      }
    };
    const replayTiming = {};
    for (const [role, { ownMs, interleavedMs }] of Object.entries(forecastTiming)) {
      const { elapsedMs } = scenario.required.stages[role];
      const stageCapMs = defaultPreview.limits.defaults.stages[role].elapsedMs;
      assert.equal(ownMs + Object.values(interleavedMs).reduce((sum, duration) => sum + duration, 0), elapsedMs);
      assert.ok(ownMs < stageCapMs && elapsedMs > stageCapMs, role);

      const stageAttempts = attempts.filter((attempt) => attempt.role === role);
      const stageSpan = attempts.slice(attempts.indexOf(stageAttempts[0]), attempts.indexOf(stageAttempts.at(-1)) + 1);
      const stageMsByRole = {};
      for (const attempt of stageSpan) {
        stageMsByRole[attempt.role] = (stageMsByRole[attempt.role] ?? 0) + attempt.finishMs - attempt.startMs;
      }
      assert.equal(Object.values(stageMsByRole).reduce((sum, duration) => sum + duration, 0), byStage[role].elapsedMs);
      replayTiming[role] = stageMsByRole;
    }
    assert.deepEqual(replayTiming, {
      VERIFICATION: { VERIFICATION: 3_000, DOMAIN_ASSESSMENT: 8_000 },
      ADJUDICATION: { ADJUDICATION: 1_000 }
    });
    t.diagnostic(JSON.stringify({ reducedScopeTiming: { claimBound, forecastTiming, replayTiming } }));
  }
  t.diagnostic(JSON.stringify({ scope, batchCount: planned.length, forecast: scenario.required, observed, byStage,
    previewStatuses: defaultPreview.scenarios.map(({ id, status, defaultShortfalls }) => ({ id, status, defaultShortfalls })),
    usage: { reportedTokens: cognitive.budget.reportedTokens, estimatedTokensCharged: cognitive.budget.estimatedTokensCharged },
    domainSizing: { primaryReservedTokens: plan.feasibility.primaryTokens,
      p95InputTokens: plan.feasibility.p95InputTokens, maxInputTokens: plan.feasibility.maxInputTokens } }));
});

test("offline canary readiness replays the pinned Juniper A1 and D2 scope under narrower run caps", async (t) => {
  const noFetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline canary fixture cannot fetch"); });
  const acquired = await acquire(false);
  const { run } = acquired;
  t.mock.timers.enable({ apis: ["Date"], now });
  const { unitLabels } = await approve(acquired);
  t.mock.timers.reset();
  const knowledge = await loadKnowledgeSnapshot({ manifestUrl: "" });
  const budget = new ModelBudget({ maxCalls: 14, maxTokens: 400_000, maxMs: 420_000 }).view();
  const limits = budgetReviewLimits(budget);
  const execution = { knowledge, policy, maxDomainClaimsPerBatch, domainConcurrency, adaptiveDomainBatching: true };
  const review = { budget, limits, maxExtraAttempts: 8 };
  const options = { ...execution, ...review };
  const full = buildOfflineDomainExecutionPlan(run, options);
  const planned = full.batches.filter(({ status }) => status === "PLANNED");
  const a1 = planned.find(({ workItemIds }) => workItemIds.includes("CTRL-A1"));
  const d2 = planned.find(({ workItemIds }) => workItemIds.includes("CTRL-D2"));
  assert.ok(a1 && d2 && a1.id !== d2.id);
  const deferred = planned.filter(({ id }) => id !== a1.id && id !== d2.id);
  assert.ok(deferred.some(({ workItemIds }) => workItemIds.includes("CTRL-B2")));
  assert.ok(deferred.some(({ workItemIds }) => workItemIds.includes("CTRL-F5")));
  const selection = { expectedWorkPlanHash: domainExecutionWorkHash(full), deferredBatchIds: deferred.map(({ id }) => id) };
  const preview = buildOfflinePartialBudgetForecast(run, options, selection);
  const [none] = preview.scenarios;
  assert.deepEqual(preview.scenarios.map(({ status }) => status), ["FITS_DEFAULT", "BLOCKED", "BLOCKED"]);
  assert.equal(preview.authorizesExecution, false);
  assert.equal(preview.claimBound, 2);
  assert.deepEqual(none.candidateLimits, limits.defaults);
  const { approval, proposal } = preparePartialBudgetApproval(run, options, { ...preview, confirmed: true, scenarioId: "NONE" });
  assert.equal(approval.extraAttempts, 0);
  assert.equal(proposal.feasibility.status, "DOMAIN_TARGETS_MET_OFFLINE");
  assert.ok(proposal.feasibility.maxInputTokens <= proposal.feasibility.limits.inputTarget);
  const units = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
  const declarations = ["readme", "brief", "addendum"].map((label) => units.find(({ id, evidenceKind }) =>
    a1.sourceUnitIds.includes(id) && unitLabels.get(id) === label && evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT"));
  assert.ok(declarations.every((unit) => unit?.assuranceCeiling === "DECLARED"));
  assert.ok(d2.sourceUnitIds.some((id) => unitLabels.get(id) === "executed"));
  const [readme] = declarations;
  assert.ok(readme.content.includes(purpose));
  const evidenceQuotes = [{ sourceUnitId: readme.id, quote: purpose }];
  const claim = { controlId: "CTRL-A1", domain: "A", factClass: "DECLARED", category: "purpose", assuranceState: "DECLARED",
    statement: "The README declares a visitor-facing portfolio summary.",
    support: "The exact README excerpt supports the statement about that document.",
    limitation: "The scope addendum describes a different use.",
    adjudicationSupport: "The finding is limited to the exact README declaration." };
  const checkpoint = serializeDurableRun({ ...run, approvedPartialBudget: approval, status: "QUEUED" }, now);
  const worker = deserializeDurableRun(JSON.parse(JSON.stringify(checkpoint)));
  const sent = new Map();
  const result = await executeCognitiveRun(worker, { ...execution, partialBudgetReviewOptions: review,
    transport: ({ profile, schemaName, prompt, retry, routeAttempt }) => {
      assert.equal(retry, 0);
      assert.equal(routeAttempt, 0);
      if (/^domain_[a-f]_claims$/.test(schemaName)) {
        assert.ok(!sent.has(schemaName));
        sent.set(schemaName, {
          workItemIds: promptSection(prompt, "ASSESSMENT_WORK_ITEMS", "SCOPED_CRITERIA").map(({ objectId }) => objectId),
          sourceUnitIds: [...prompt.matchAll(/^SOURCE_UNIT (\S+)$/gm)].map(([, id]) => id).sort()
        });
      }
      return { value: juniperReviewResponse(schemaName, prompt, evidenceQuotes, claim), responseModel: profile.model, usage: { totalTokens: 125 } };
    } });
  for (const [schema, batch] of [["domain_a_claims", a1], ["domain_d_claims", d2]]) {
    assert.deepEqual(sorted(sent.get(schema).workItemIds), sorted(batch.workItemIds));
    assert.deepEqual(sent.get(schema).sourceUnitIds, batch.sourceUnitIds);
  }
  assert.equal(sent.size, 2);
  const { cognitive } = result;
  assert.equal(cognitive.budget.calls, 10);
  assert.equal(cognitive.budget.executionAllowances.additionalAttempts, 0);
  assert.deepEqual(cognitive.budget.reviewedPartial.approval, approval);
  const [candidate] = cognitive.claimLedger;
  const reviewer = cognitive.verificationRecords.find(({ attempt }) => attempt === "PRIMARY");
  const adjudicator = cognitive.verificationRecords.find(({ attempt }) => attempt === "ADJUDICATION");
  assert.deepEqual([candidate.extractor.provider, reviewer.verifierProvider, adjudicator.verifierProvider], ["MOONSHOT", "OPENAI", "XAI"]);
  const [finding] = cognitive.lockedFindings;
  assert.deepEqual(finding.controlIds, ["CTRL-A1"]);
  assert.equal(finding.proposedAssuranceState, "DECLARED");
  assert.deepEqual(sorted(finding.sourceUnitIds), sorted(evidenceQuotes.map(({ sourceUnitId }) => sourceUnitId)));
  assert.ok(finding.evidenceLinks.every(({ locallyVerified }) => locallyVerified));
  assert.ok(cognitive.narrative.items.some(({ supportStatus }) => supportStatus === "FACT_CHECKED"));
  const deferredIds = new Set(deferred.flatMap(({ workItemIds }) => workItemIds));
  const coverage = result.coverageMatrix.entries.filter(({ objectId }) => deferredIds.has(objectId));
  assert.equal(coverage.length, deferredIds.size);
  assert.ok(coverage.every(({ status, evidenceStatus }) => status === "UNKNOWN" && evidenceStatus === "DEFERRED_BY_SCOPE"));
  assert.ok(result.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.equal(noFetch.mock.callCount(), 0);
  t.diagnostic(JSON.stringify({
    knowledge: { version: knowledge.version, source: knowledge.source, releaseStatus: knowledge.releaseStatus, hash: preview.knowledgeHash },
    identity: { acquisition: proposal.acquisitionManifestHash, snapshot: preview.snapshotHash, packets: preview.packetManifestHash,
      fullWork: preview.fullWorkPlanHash, partialWork: preview.proposalHash, forecast: preview.forecastHash, routes: preview.routeHash, approval: approval.approvalHash },
    retained: [a1, d2].map(({ id, workItemIds, sourceUnitIds }) => ({ id, workItemIds, sourceUnitCount: sourceUnitIds.length })),
    deferredBatches: deferred.length, deferredItems: deferredIds.size, unroutedItems: preview.unboundItemCount,
    required: none.required, holds: preview.holds, caps: approval.limits, sizing: proposal.feasibility,
    attempts: cognitive.modelExecutionTrace.map(({ schemaName, provider, configuredModel, parameters }) => ({ schemaName, provider, configuredModel, parameters }))
  }));
});

async function measure(t, { run, unitLabels, unitKinds, claimLabels, knowledge, mode, scope }) {
  const budget = new ModelBudget(budgetOptions);
  const adaptiveDomainBatching = mode === "adaptive";
  const options = { budget, knowledge, policy, adaptiveDomainBatching, maxDomainClaimsPerBatch, domainConcurrency };
  const samples = Array.from({ length: 10 }, () => {
    const start = performance.now();
    checkCognitiveAdmission(run, options);
    return Math.round(performance.now() - start);
  });
  const admission = checkCognitiveAdmission(run, options);
  const plan = adaptiveDomainBatching ? buildOfflineDomainExecutionPlan(run, { ...options, budget: budget.view() }) : null;
  const whole = plan ? buildOfflineWholeRunExecutionPlan(run, { ...options, budget: budget.view(), workload: { maxDomainClaimsPerBatch, ambiguousRouting: false } }) : null;
  const inputTargetBlocked = admission.status === "DOES_NOT_FIT"
    && admission.adaptiveDomain?.blockedPlanReasons?.includes("DOMAIN_INPUT_TARGET_EXCEEDED") === true;
  if (inputTargetBlocked) {
    assert.equal(scope, "full");
    assert.equal(mode, "adaptive");
    assert.equal(plan.feasibility.p95InputTokens, 8_400);
    assert.equal(plan.feasibility.limits.hardCalls, 48);
    assert.equal(plan.feasibility.limits.inputHardLimit, 12_000);
    assert.deepEqual(admission.violations, []);
    let transportCalls = 0;
    await assert.rejects(executeCognitiveRun(structuredClone(run), {
      ...options, transport: () => { transportCalls += 1; throw new Error("Admission must precede transport"); }
    }), (error) => error.statusCode === 409 && error.failureCode === "COGNITIVE_PLAN_INFEASIBLE" && error.feasibility.adaptiveDomain.p95InputTokens === 8_400);
    assert.equal(transportCalls, 0);
    const requests = plan.batches.filter(({ status }) => status === "PLANNED");
    const byLabel = (ids) => sorted(ids.map((id) => unitLabels.get(id)));
    const eligible = sorted(claimLabels);
    const compare = (pairs) => pairs.map(([label, id]) => ({ label, id,
      status: requests.some(({ workItemIds, sourceUnitIds }) => workItemIds.includes(id) && byLabel(sourceUnitIds).includes(label)) ? "CO_SELECTED"
        : eligible.includes(label) ? "NOT_CO_SELECTED" : "NO_ELIGIBLE_PACKET" }));
    const calls = Object.keys(DOMAINS).map((domain) => requests.filter((batch) => batch.domain === domain).length);
    t.diagnostic(JSON.stringify({ scope, mode, queued: false, admissionStatus: admission.status,
      blockedPlanReasons: admission.adaptiveDomain.blockedPlanReasons, p95InputTokens: plan.feasibility.p95InputTokens, calls }));
    return { material: compare(materialPairs), unrelated: compare(unrelatedPairs), calls };
  }
  const client = new PlanningClient({ policy, budget, transport: emptyTransport });
  assert.equal(admission.status, "NOT_RULED_OUT");
  if (plan) assert.ok(!plan.feasibility.issues.includes("DOMAIN_INPUT_TARGET_EXCEEDED"));
  const result = await executeCognitiveRun(structuredClone(run), { ...options, client });
  const requests = client.requests.filter(({ domain }) => domain);
  assert.equal(requests.length, admission.minimumCalls.DOMAIN_ASSESSMENT);
  assert.equal(result.cognitive.lockedFindings.length, 0);
  assert.notEqual(result.recommendation.outcome, "READY_WITH_CONDITIONS");
  assert.equal(result.recommendation.formalApproval, false);
  if (scope === "reduced") assert.ok(result.hardGates.some(({ code }) => code === "SOURCE_COVERAGE_INCOMPLETE"));
  assert.ok(result.cognitive.transmissionManifest.every(({ containsRawEvidence }) => !containsRawEvidence));
  const key = ({ domain, workItemIds, sourceUnitIds }) => JSON.stringify([domain, workItemIds, sorted(sourceUnitIds)]);
  if (plan) assert.deepEqual(requests.map(key).sort(), plan.batches.filter(({ status }) => status === "PLANNED").map(key).sort());
  const sent = result.cognitive.transmissionManifest.filter(({ stage }) => /^DOMAIN_[A-F]$/.test(stage));
  const packetKey = (domain, ids) => JSON.stringify([domain, sorted(ids)]);
  assert.deepEqual(sent.map(({ stage, sourceUnitIds }) => packetKey(stage.at(-1), sourceUnitIds)).sort(),
    requests.map(({ domain, sourceUnitIds }) => packetKey(domain, sourceUnitIds)).sort());
  const byLabel = (ids) => sorted(ids.map((id) => unitLabels.get(id)));
  const describeUnit = (id) => ({ id, label: unitLabels.get(id), kind: unitKinds.get(id) });
  const eligible = sorted(claimLabels);
  const compare = (pairs) => pairs.map(([label, id]) => ({ label, id,
    status: requests.some(({ workItemIds, sourceUnitIds }) => workItemIds.includes(id) && byLabel(sourceUnitIds).includes(label)) ? "CO_SELECTED"
      : scope === "reduced" && reducedLabels.has(label) ? "EXCLUDED_BY_SCOPE" : eligible.includes(label) ? "NOT_CO_SELECTED" : "NO_ELIGIBLE_PACKET" }));
  const coverageById = new Map(result.cognitive.coverageMatrix.entries.map((entry) => [entry.objectId, entry]));
  const domains = Object.fromEntries(Object.keys(DOMAINS).map((domain) => {
    const expected = assessmentWorkItems(knowledge, run.dossier, domain).map(({ objectId }) => objectId);
    const batches = requests.filter((item) => item.domain === domain);
    const listed = batches.flatMap(({ workItemIds }) => workItemIds);
    assert.equal(listed.length, new Set(listed).size);
    assert.ok(listed.every((id) => expected.includes(id)));
    const absent = expected.filter((id) => !listed.includes(id));
    for (const id of listed) {
      assert.equal(coverageById.get(id)?.status, "UNKNOWN", id);
      assert.equal(coverageById.get(id)?.evidenceStatus, "NO_EVIDENCE_FOUND", id);
    }
    for (const id of absent) assert.equal(coverageById.get(id)?.evidenceStatus,
      plan ? "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING" : "NO_RELEVANT_EVIDENCE_PACKET", id);
    if (plan) assert.deepEqual(sorted(absent), sorted(plan.batches.filter((batch) => batch.domain === domain && batch.status === "NO_ROUTED_EVIDENCE").flatMap(({ workItemIds }) => workItemIds)));
    const inputSizes = batches.map(({ routes }) => Math.max(...routes.map(({ repair }) => repair.estimatedInputTokens)));
    const labels = byLabel(batches.flatMap(({ sourceUnitIds }) => sourceUnitIds));
    return [domain, { calls: batches.length, listed: listed.length, withoutRequest: absent.length, total: expected.length,
      reserved: batches.reduce((total, { routes: [{ normal }] }) => total + normal.estimatedInputTokens + normal.reservedOutputTokens, 0),
      worstRouteInput: inputSizes.length ? { p95: p95(inputSizes), max: Math.max(...inputSizes) } : null,
      labels, notSelectedInDomain: eligible.filter((label) => !labels.includes(label)),
      ...(process.env.SAE_STEP_A_DETAILS === "1" ? { notRequestedIds: absent,
        batches: batches.map(({ workItemIds, sourceUnitIds, routes }) => ({ workItemIds, units: sourceUnitIds.map(describeUnit), routes })) } : {}) }];
  }));
  const material = compare(materialPairs);
  const unrelated = compare(unrelatedPairs);
  const unknown = Object.entries(unknownCriteria).map(([id, reason]) => {
    const requested = requests.some(({ workItemIds }) => workItemIds.includes(id));
    const { status, evidenceStatus } = coverageById.get(id);
    assert.equal(status, "UNKNOWN");
    assert.notEqual(evidenceStatus, "CLAIM_PROPOSED");
    return { id, reason, work: requested ? "REQUESTED_NO_CLAIM" : "NO_REQUEST", status, evidenceStatus };
  });
  const reserve = ({ routes: [{ normal }] }) => normal.estimatedInputTokens + normal.reservedOutputTokens;
  const stageCounts = Object.fromEntries(sorted(client.requests.map(({ schemaName }) => schemaName)).map((name) => {
    const work = client.requests.filter(({ schemaName }) => schemaName === name);
    const attempts = client.traces.filter(({ schemaName }) => schemaName === name);
    return [name, { requests: work.length, reserved: work.reduce((sum, request) => sum + reserve(request), 0),
      transportAttempts: attempts.length, timelyCompleted: attempts.filter(({ status }) => status === "COMPLETED").length,
      failed: attempts.filter(({ status }) => status === "FAILED").length,
      withReportedUsage: attempts.filter(({ usage }) => usage?.totalTokens != null).length,
      attemptElapsedMs: attempts.reduce((sum, { latencyMs }) => sum + latencyMs, 0) }];
  }));
  const feasibility = evaluateDomainFeasibility(requests, new ModelBudget(budgetOptions).view(), { domainConcurrency });
  const beforeReview = client.requests.filter(({ schemaName }) => !["readiness_synthesis", "narrative_fact_check"].includes(schemaName));
  const hold = Object.values(budgetOptions.protectedHeadroomByStage);
  const emptyResponseBeforeReview = { callsWithHolds: beforeReview.length + hold.reduce((sum, item) => sum + item.calls, 0),
    reservedTokensWithHolds: beforeReview.reduce((sum, request) => sum + reserve(request), 0) + hold.reduce((sum, item) => sum + item.tokens, 0),
    possibleDomainClaims: requests.length * maxDomainClaimsPerBatch, validatesWholeRun: false };
  t.diagnostic(JSON.stringify({ scope, mode, admission, domains, material, unrelated, unknown, stageCounts,
    planOmissions: plan?.omissions.map(({ sourceUnitId, reason }) => ({ ...describeUnit(sourceUnitId), reason })) ?? null,
    feasibility, exceedsRequestSizeHardTarget: feasibility.maxInputTokens > feasibility.limits.inputHardLimit,
    admissionTimingMs: { samples: samples.length, p95: p95(samples) },
    wholeRun: { protectedReview: budgetOptions.protectedHeadroomByStage, emptyResponseBeforeReview,
      ...(whole ? { status: whole.status, primaryGaps: whole.primary.missing, contingencyGaps: whole.contingency.missing,
        contingencyViolations: whole.contingency.violations, requiredReview: whole.independentReviewHeadroom }
        : { status: "WORKLOAD_BOUNDS_REQUIRED", reason: "FIXED_ADMISSION_IS_CALL_FLOOR_ONLY",
          gaps: ["semantic route expansion", "solution fact review", "claim review/adjudication", "rescans and repair/fallback", "publication requests under non-empty context", "provider time and usage"] }) }
  }));
  return { material, unrelated, calls: Object.values(domains).map(({ calls }) => calls) };
}

const fixtureSource = ([path, mimeType, content, encoding]) => ({ path, mimeType, content, encoding });
const candidate = (run, fieldId) => run.intakeCandidates.candidates.find((item) => item.fieldId === fieldId);

test("B1: nested declarations are local, exact, and do not alter reviewed scope or provider packets", async () => {
  const sources = [
    { ...fixtureSource(fixture.readme), path: "apps/Juniper/README.md" },
    { ...fixtureSource(fixture.manifest), path: "apps/Juniper/package.json" },
    fixtureSource(fixture.brief),
    { ...fixtureSource(fixture.brief), path: "test/demo-landing-zone/fixtures/purpose.docx" }
  ];
  const inventory = sources.map(({ path }) => ({ path }));
  const run = await createPreflight({ sources, repositoryScope: { version: REPOSITORY_SCOPE_VERSION, reviewed: true,
    assessedRoot: "Outer folder", inventory, exclusions: [] } });
  assert.equal(run.approvedIntake, undefined);
  assert.equal(run.status, "AWAITING_INTAKE_CONFIRMATION");
  assert.equal(run.sourceIngestion.repositoryScope.assessedRoot, "Outer folder");
  assert.deepEqual(sorted(run.sourceIngestion.items.map(({ path }) => path)), sorted(inventory.map(({ path }) => path)));
  assert.deepEqual(run.packets, packetize((await parseAndScreenSources(validatePreflightInput({ sources }, { dossierOptional: true }).sources)).sourceUnits));
  assert.equal(candidate(run, "intendedPurpose").sanitizedCandidate, purpose);
  assert.equal(candidate(run, "intendedPurpose").providerCandidate, null);
  const refs = candidate(run, "intendedPurpose").sourceRefs.map(({ sourceUnitId, sourceId }) => {
    const unit = run.localSourceUnits.find(({ id }) => id === sourceUnitId);
    assert.equal(unit.sourceId, sourceId);
    assert.match(unit.locator, /^(?:text|document);lines:1-\d+$/);
    assert.match(unit.sha256, /^[a-f0-9]{64}$/);
    assert.match(unit.content, /Summarize synthetic project cards/);
    return unit.path;
  });
  assert.deepEqual(refs.sort(), ["apps/Juniper/README.md", "briefs/portfolio-purpose.docx"]);
  assert.equal(run.registeredSources.at(-1).evidenceRole, "REFERENCE_ONLY");
});

test("B1: a named standalone Word brief works, but generic, copied and competing projects do not fill Intake", async () => {
  const standalone = await createPreflight({ sources: [fixtureSource(fixture.brief)] });
  assert.equal(candidate(standalone, "name").sanitizedCandidate, "Juniper Portfolio");
  assert.equal(candidate(standalone, "name").sourceRefs[0].extractionMethod, "HEADING_VALUE");
  assert.equal(candidate(standalone, "intendedPurpose").sanitizedCandidate, purpose);
  assert.equal(candidate(standalone, "operatingBoundary.excludedUses").acquisitionState, "UNKNOWN");
  assert.deepEqual(standalone.intakeGapAnalysis.fields.find(({ fieldId }) => fieldId === "accountableOwner").coveredEvidenceTypes, []);

  const nestedReadme = { ...fixtureSource(fixture.readme), path: "apps/juniper/README.md" };
  const nestedManifest = { ...fixtureSource(fixture.manifest), path: "apps/juniper/package.json" };
  const readmeWith = (content) => ({ ...nestedReadme, content });
  const scenarios = [
    [readmeWith("# Architecture Overview\n\nPurpose: Looks like a declaration"), nestedManifest],
    [readmeWith("# Juniper Portfolio\n\n## Examples\n\nPurpose: Example value only"), nestedManifest],
    [readmeWith("# Juniper Portfolio\n\n```text\nPurpose: Copied value only\n```"), nestedManifest],
    [readmeWith("# Juniper Portfolio\n\n    Purpose: Indented example only"), nestedManifest],
    [readmeWith("# Juniper Portfolio\n\nPurpose: TBD"), nestedManifest],
    [readmeWith("# Cedar Workshop\n\nSolution name: Cedar Workshop\n\nPurpose: Unrelated project"), nestedManifest],
    [readmeWith("# Juniper Portfolio\n\nPurpose: Reach person@example.org"), nestedManifest],
    [nestedReadme, nestedManifest, fixtureSource(fixture.brief),
      { ...nestedManifest, path: "apps/cedar/package.json", content: '{"name":"cedar-workshop"}' }],
    [{ ...fixtureSource(fixture.brief), path: "examples/portfolio-purpose.docx" }],
    [{ ...fixtureSource(fixture.brief), path: "docs/portfolio-purpose.docx" },
      { ...nestedManifest, content: '{"name":"cedar-workshop"}' }]
  ];
  for (const sources of scenarios) {
    const run = await createPreflight({ sources });
    assert.equal(candidate(run, "name").acquisitionState, "UNKNOWN", sources[0].path);
    assert.equal(candidate(run, "intendedPurpose").acquisitionState, "UNKNOWN", sources[0].path);
    assert.deepEqual(candidate(run, "intendedPurpose").sourceRefs, []);
    const dossier = { ...structuredClone(SAMPLE_REQUEST.dossier), name: "Juniper Portfolio", intendedPurpose: purpose };
    await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile), approval: { confirmed: true, actorRef: "TEST_USER" } });
    assert.ok(run.packets.flatMap(({ sourceUnits }) => sourceUnits).every((unit) => !isSubjectBoundIntakeExcerpt(unit)), sources[0].path);
  }
});

test("A1 uses only the exact subject-bound declaration after Intake confirmation", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline only"); });
  const nestedReadme = { ...fixtureSource(fixture.readme), path: "apps/juniper/README.md" };
  nestedReadme.content += "\n\nIntended use: Compare public project summaries.\n\nUnrelated setup paragraph marker.";
  const manifest = { ...fixtureSource(fixture.manifest), path: "apps/juniper/package.json" };
  const brief = fixtureSource(fixture.brief);
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  const options = { knowledge, policy, budget: new ModelBudget(budgetOptions).view(), maxDomainClaimsPerBatch, domainConcurrency };
  const contextOnly = fixtureSource(fixture.generic);
  for (const [sources, expectedPaths] of [[[brief], [brief.path]],
    [[nestedReadme, manifest, brief, fixtureSource(fixture.addendum), contextOnly], [nestedReadme.path, brief.path]]]) {
    const run = await createPreflight({ sources });
    assert.equal(publicPreflightView(run).acquisitionStageCounts.assessmentBoundFiles, null);
    const inventory = structuredClone(run.sourceIngestion);
    const original = new Map(run.localSourceUnits.map((unit) => [unit.sourceId, structuredClone(unit)]));
    const priorExcerpts = run.packets.flatMap(({ sourceUnits }) => sourceUnits).filter(isSubjectBoundIntakeExcerpt);
    assert.deepEqual(priorExcerpts, []);
    const dossier = { ...structuredClone(SAMPLE_REQUEST.dossier), name: "Juniper Portfolio", intendedPurpose: purpose };
    await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile), approval: { confirmed: true, actorRef: "TEST_USER" } });
    assert.deepEqual(run.sourceIngestion, inventory);
    assert.equal(run.dossier.intendedPurpose, purpose);
    const confirmedCounts = publicPreflightView(run).acquisitionStageCounts;
    assert.equal(confirmedCounts.assessmentBoundFiles, sources.includes(contextOnly) ? 4 : 1);
    const packetUnits = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
    const excerpts = packetUnits.filter(isSubjectBoundIntakeExcerpt);
    assert.deepEqual(sorted(excerpts.map(({ sourceId }) => original.get(sourceId).path)), sorted(expectedPaths));
    for (const unit of excerpts) {
      const local = original.get(unit.sourceId);
      const source = run.registeredSources.find(({ id }) => id === unit.sourceId);
      assert.deepEqual(run.localSourceUnits.find(({ id }) => id === local.id), local);
      assert.equal(local.evidenceRole, "CONTEXT_ONLY");
      assert.equal(source.rawContentPolicy, "LOCAL_ONLY");
      assert.equal(unit.derivation.parentSha256, source.sha256);
      assert.equal(unit.locator, local.locator);
      assert.equal(unit.evidenceRole, "SOLUTION_DECLARATION");
      assert.equal(unit.assuranceCeiling, "DECLARED");
      assert.deepEqual(packetUnits.filter(({ sourceId }) => sourceId === source.id), [unit]);
      assert.deepEqual(JSON.parse(unit.content).sanitizedExcerpt, ["Solution name: Juniper Portfolio", `Intended purpose: ${purpose}`,
        ...(local.path === nestedReadme.path ? ["Intended purpose: Compare public project summaries."] : [])].join("\n"));
    }
    if (expectedPaths.includes(nestedReadme.path)) {
      const suggestions = run.domainGapAnalysis.domains.filter(({ retrievalDisposition }) => retrievalDisposition === "DOMAIN_SEMANTIC_REREAD_POSSIBLE")
        .map(({ domain }) => ({ domain, searchThemes: ["project card scope"], synonymTerms: [] }));
      const client = new StructuredModelClient({ policy, transport: async ({ profile }) => ({ value: { suggestions }, responseModel: profile.model }) });
      const { plan } = await planDomainGapRetrieval(run, { confirmed: true, purpose: DOMAIN_GAP_PLANNING_PURPOSE,
        domainGapAnalysisHash: run.domainGapAnalysis.analysisHash, providers: ["MOONSHOT"] }, { knowledge, policy, client });
      executeDomainGapReread(run, { confirmed: true, purpose: DOMAIN_LOCAL_REREAD_PURPOSE, planHash: plan.planHash });
      assert.deepEqual(run.packets.flatMap(({ sourceUnits }) => sourceUnits).filter(isSubjectBoundIntakeExcerpt), excerpts);
    }
    run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers })) }, run);
    const recovered = deserializeDurableRun(serializeDurableRun(run));
    assert.deepEqual(recovered.localSourceUnits, []);
    assert.deepEqual(publicPreflightView(recovered).acquisitionStageCounts, confirmedCounts);
    const { intakeQualifiedSourceCount, ...olderRun } = recovered;
    assert.equal(publicPreflightView(olderRun).acquisitionStageCounts.intakeQualifiedFiles, null);
    assert.ok(!JSON.stringify(recovered).includes("Unrelated setup paragraph marker"));
    validateExecutionPacketManifest(recovered);
    const plan = buildOfflineDomainExecutionPlan(recovered, options);
    const batch = plan.batches.find(({ workItemIds }) => workItemIds.includes("CTRL-A1"));
    assert.equal(batch?.status, "PLANNED");
    assert.ok(excerpts.every(({ id }) => batch.sourceUnitIds.includes(id)));
    const index = new Map(assessmentWorkItems(knowledge, recovered.dossier, "A").map((item) => [item.objectId, item]));
    const { packets } = adaptiveDomainBatchRequest(recovered, batch, batch.workItemIds.map((id) => index.get(id)), options);
    for (const { provider } of batch.routes) validateProviderEvidence(recovered, packets, provider);

    // A changed assessed subject must not retain an excerpt admitted by the older approval.
    const revised = { ...dossier, name: "Cedar Workshop" };
    await confirmPreflightDossier(run, { dossier: revised, resolutions: createIntakeResolutionDraft(revised, run.initialSolutionProfile),
      approval: { confirmed: true, actorRef: "TEST_USER" }, priorRevisionRef: run.approvedIntake.snapshotHash });
    assert.ok(run.packets.flatMap(({ sourceUnits }) => sourceUnits).every((unit) => !isSubjectBoundIntakeExcerpt(unit)));
    assert.ok(excerpts.every(({ sourceId }) => run.registeredSources.find(({ id }) => id === sourceId).evidenceRole === "CONTEXT_ONLY"));
    assert.equal(publicPreflightView(run).acquisitionStageCounts.assessmentBoundFiles, sources.includes(contextOnly) ? 2 : 0);
    assert.throws(() => validateProviderEvidence(run, packets, batch.routes[0].provider), /not authorized|unapproved source unit/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("A1 keeps declarations that require truncation or redaction local", async () => {
  const path = "apps/juniper/README.md";
  const manifest = { ...fixtureSource(fixture.manifest), path: "apps/juniper/package.json" };
  for (const localPurpose of ["Analyze ".repeat(145).trim(), "Read public data at https://example.net/resources."]) {
    const sources = [{ path, mimeType: "text/markdown", content: `# Juniper Portfolio\n\nIntended purpose: ${localPurpose}` }, manifest];
    const run = await createPreflight({ sources });
    assert.equal(candidate(run, "intendedPurpose").sanitizedCandidate, localPurpose);
    const dossier = { ...structuredClone(SAMPLE_REQUEST.dossier), name: "Juniper Portfolio", intendedPurpose: purpose };
    await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile), approval: { confirmed: true, actorRef: "TEST_USER" } });
    const source = run.registeredSources.find((item) => item.path === path);
    assert.equal(source.evidenceRole, "CONTEXT_ONLY");
    assert.equal(run.sourceIngestion.items.find((item) => item.path === path).limitedEvidenceRole, "CONTEXT_ONLY");
    assert.ok(run.packets.flatMap(({ sourceUnits }) => sourceUnits).filter(({ sourceId }) => sourceId === source.id).every(deniesProviderClaims));
    assert.ok(!JSON.stringify(run.packets).includes(localPurpose));
  }
});

test("Step A: rooted vs nested qualification and full/reduced × fixed/adaptive baseline", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline only"); });
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  t.diagnostic(JSON.stringify({ knowledge: { version: knowledge.version, release: knowledge.releaseStatus, hash: knowledge.manifestHash },
    routes: policy.profiles.map(({ role, provider, model, routePriority }) => [role, provider, model, routePriority]), maxDomainClaimsPerBatch }));
  const rooted = qualification(await acquire(true));
  const full = await acquire(false);
  const nested = qualification(full);
  const reduced = await acquire(false, true);
  const reducedQualification = qualification(reduced);
  t.diagnostic(JSON.stringify({ rooted, nested, reduced: reducedQualification, expectedRoles }));
  for (const [label, role] of Object.entries(expectedRoles)) {
    assert.equal(rooted.sources[label].disposition, "PARSED", label);
    assert.equal(nested.sources[label].disposition, "PARSED", label);
    assert.equal(rooted.sources[label].role, label === "brief" ? "CONTEXT_ONLY" : role, label);
    assert.equal(nested.sources[label].role, ["readme", "brief"].includes(label) ? "CONTEXT_ONLY" : role, label);
  }
  assert.equal(nested.sources.executed.ceiling, "TESTED");
  assert.equal(nested.sources.testCode.ceiling, "IMPLEMENTED");
  // B1 recovers local name/purpose without promoting either source's assessment role.
  assert.deepEqual(rooted.fields.name.sources, ["brief", "manifest", "readme"]);
  assert.deepEqual(nested.fields.name.sources, ["brief", "readme"]);
  for (const scenario of [rooted, nested]) {
    assert.equal(scenario.fields.intendedPurpose.acquisitionState, "CONFLICTING");
    assert.deepEqual(scenario.fields.intendedPurpose.sources, ["addendum", "brief", "readme"]);
  }
  assert.deepEqual(reducedQualification.fields.intendedPurpose.sources, ["readme"]);
  assert.equal(full.run.solutionProfile.suggestedDossier.intendedPurpose, "");
  for (const label of reducedLabels) assert.equal(reducedQualification.sources[label].disposition, "EXCLUDED_BY_SCOPE");
  const fullLabels = await approve(full);
  const smallerLabels = await approve(reduced);
  // The user approves identical field values. The full run must resolve the
  // purpose conflict, not pretend it used the reduced run's confirmation path.
  const decisions = ({ approvedIntake }) => approvedIntake.fields.filter(({ fieldId }) => fieldId !== "intendedPurpose")
    .map(({ fieldId, value, valueState, origin, resolutionState, explanation }) => ({ fieldId, value, valueState, origin, resolutionState, explanation }));
  assert.deepEqual(decisions(full.run), decisions(reduced.run));
  const purposeDecision = ({ approvedIntake }) => approvedIntake.fields.find(({ fieldId }) => fieldId === "intendedPurpose");
  assert.equal(purposeDecision(full.run).resolutionState, "USER_EDITED");
  assert.equal(purposeDecision(reduced.run).resolutionState, "USER_CONFIRMED");
  assert.equal(purposeDecision(full.run).value, purposeDecision(reduced.run).value);
  assert.deepEqual(full.run.approvedIntake.effectiveDossier, reduced.run.approvedIntake.effectiveDossier);
  assert.notEqual(full.run.approvedIntake.snapshotHash, reduced.run.approvedIntake.snapshotHash);
  // The reduced fixture now has a claim-eligible A1 declaration from its nested README.
  const baselineCalls = { full: { fixed: [4, 4, 4, 4, 0, 4], adaptive: [3, 4, 3, 5, 0, 3] },
    reduced: { fixed: [4, 4, 0, 4, 0, 4], adaptive: [1, 3, 0, 2, 0, 1] } };
  for (const [scope, { run }, labels] of [["full", full, fullLabels], ["reduced", reduced, smallerLabels]]) {
    for (const mode of ["fixed", "adaptive"]) {
      const { calls, material, unrelated } = await measure(t, { run, ...labels, knowledge, mode, scope });
      assert.deepEqual(calls, baselineCalls[scope][mode]);
      for (const { label, status } of material) {
        const expected = scope === "reduced" && reducedLabels.has(label) ? "EXCLUDED_BY_SCOPE" : "CO_SELECTED";
        assert.equal(status, expected, `${scope} ${mode}: ${label}`);
      }
      assert.equal(unrelated[0].status, mode === "fixed" ? "CO_SELECTED" : "NOT_CO_SELECTED");
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("Step D1: audit pre-batch bindings against the full-scope evidence oracle", async (t) => {
  const full = await acquire(false);
  const { unitLabels, unitKinds, claimLabels } = await approve(full);
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  const { run } = full;
  const stale = { ...run, executionPacketManifest: { ...run.executionPacketManifest, qualificationHash: "0".repeat(64) } };
  assert.throws(() => auditOfflineDomainBindings(stale, { knowledge }), /manifest failed its integrity check/);
  const audit = auditOfflineDomainBindings(run, { knowledge });
  const plan = buildOfflineDomainExecutionPlan(run, { knowledge, policy, maxDomainClaimsPerBatch, domainConcurrency });
  assert.deepEqual(sorted(audit.units.map(({ sourceUnitId }) => unitLabels.get(sourceUnitId))), sorted(claimLabels));
  const diagnostic = JSON.stringify(audit);
  for (const excluded of [purpose, "INSERT INTO", fixture.store[0], "intended-use-dossier.json"]) {
    assert.ok(!diagnostic.includes(excluded), "binding audit is content-free");
  }
  const groups = new Map(audit.groups.flatMap((group) => group.workItemIds.map((id) => [id, group])));
  assert.equal(groups.size, audit.groups.flatMap(({ workItemIds }) => workItemIds).length);
  assert.deepEqual([...groups.keys()].sort(), plan.batches.flatMap(({ workItemIds }) => workItemIds).sort());
  for (const batch of plan.batches) {
    const expected = new Set(batch.workItemIds.flatMap((id) => groups.get(id).bindings.map(({ sourceUnitId }) => sourceUnitId)));
    assert.deepEqual([...expected].sort(), batch.sourceUnitIds.filter((id) => unitLabels.get(id) !== "approved-intake"));
  }
  const observe = ([label, id]) => {
    const local = groups.get(id).bindings.filter(({ sourceUnitId }) => unitLabels.get(sourceUnitId) === label);
    const batch = plan.batches.find(({ workItemIds }) => workItemIds.includes(id));
    const coSelected = batch.sourceUnitIds.some((unitId) => unitLabels.get(unitId) === label);
    const signals = sorted(local.map(({ binding }) => binding));
    return { label, id, signals, coSelected, reason: signals.length ? "GROUP_SIGNAL" : coSelected ? "BATCH_ONLY"
      : claimLabels.has(label) ? "NO_GROUP_BINDING" : "NO_ELIGIBLE_PACKET" };
  };
  const material = materialPairs.map(observe);
  // The executed retention record does not describe model selection (C1).
  const unrelated = [...unrelatedPairs, ["executed", "CTRL-C1"]].map(observe);
  for (const { label, signals, coSelected } of material) assert.ok(signals.includes("CRITERION_TARGETED") && coSelected, label);
  // Retention alone does not bind to B4. The unrelated C1 hint is still domain-only.
  assert.deepEqual(unrelated.map(({ signals, coSelected }) => [signals, coSelected]), [
    [[], false], [[], false], [["DOMAIN_ONLY"], true]
  ]);
  const domainOnly = audit.units.flatMap(({ sourceUnitId, origin, signals }) => signals.filter(({ targetObjectIds }) => !targetObjectIds.length)
    .map(({ domain }) => ({ label: unitLabels.get(sourceUnitId), kind: unitKinds.get(sourceUnitId), origin, domain,
      groups: audit.groups.filter((group) => group.domain === domain && group.bindings.some((binding) => binding.sourceUnitId === sourceUnitId)).length })));
  const noLocalSignal = sorted(audit.units.filter(({ signals }) => !signals.length).map(({ sourceUnitId }) => unitLabels.get(sourceUnitId)));
  const onlyBroad = audit.groups.filter(({ bindings }) => bindings.length && bindings.every(({ binding }) => binding === "DOMAIN_ONLY"));
  assert.ok(onlyBroad.some(({ workItemIds }) => workItemIds.includes("CTRL-C1")));
  const broadOnlyWork = onlyBroad.reduce((count, { workItemIds }) => count + workItemIds.length, 0);
  t.diagnostic(JSON.stringify({ material, unrelated, domainOnly, noLocalSignal, broadOnlyWork, broadOnlyGroups: onlyBroad.length }));
});

test("Step D2: targeted batches preserve the labeled full-scope pairs, with broad hints kept for review", async (t) => {
  const full = await acquire(false);
  const { unitLabels, unitKinds } = await approve(full);
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  const options = { knowledge, policy, budget: new ModelBudget(budgetOptions).view(), maxDomainClaimsPerBatch, domainConcurrency };
  const { authorizesExecution, baseline, trial, groups, review } = compareOfflineBroadHintReview(full.run, options);
  assert.equal(authorizesExecution, false);
  assert.deepEqual(trial.feasibility.limits, baseline.feasibility.limits);
  const plannedUnitIds = (plan, domain, objectId) => plan.batches.filter(({ status, domain: batchDomain, workItemIds }) =>
    status === "PLANNED" && (domain === null || batchDomain === domain) && (!objectId || workItemIds.includes(objectId)))
    .flatMap(({ sourceUnitIds }) => sourceUnitIds);
  const selected = (plan, [label, objectId]) => sorted(plannedUnitIds(plan, null, objectId).filter((id) => unitLabels.get(id) === label));
  // These expected source/criterion pairs are independent of the routing audit.
  for (const pair of materialPairs) {
    const before = selected(baseline, pair);
    assert.ok(before.length, pair.join("/"));
    assert.deepEqual(selected(trial, pair), before, pair.join("/"));
  }
  assert.ok(selected(baseline, ["executed", "CTRL-C1"]).length);
  assert.deepEqual(selected(trial, ["executed", "CTRL-C1"]), []);
  assert.deepEqual(selected(baseline, ["store", "CTRL-B4"]), []);
  assert.deepEqual(selected(trial, ["store", "CTRL-B4"]), []);
  const reviewOnly = groups.filter(({ disposition }) => disposition === "BROAD_HINT_REVIEW_ONLY").flatMap(({ workItemIds }) => workItemIds);
  const plannedItems = ({ batches }) => new Set(batches.filter(({ status }) => status === "PLANNED").flatMap(({ workItemIds }) => workItemIds));
  const beforeItems = plannedItems(baseline);
  const afterItems = plannedItems(trial);
  assert.deepEqual([...beforeItems].filter((id) => !afterItems.has(id)).sort(), [...reviewOnly].sort());
  assert.deepEqual([...afterItems].filter((id) => !beforeItems.has(id)), []);
  const testHint = review.find(({ sourceUnitId, domain }) => unitLabels.get(sourceUnitId) === "executed" && domain === "C");
  assert.deepEqual(testHint?.sameSourceTargets, []);
  const addendumHint = review.find(({ sourceUnitId, domain }) => unitLabels.get(sourceUnitId) === "addendum" && domain === "F");
  // F5 still sees the addendum's monitoring topic, but loses its exact excerpt in this domain.
  assert.ok(addendumHint?.sameSourceTargets.some(({ sourceUnitId, workItemIds }) =>
    unitKinds.get(sourceUnitId) === "DOCUMENT_SUMMARY" && workItemIds.includes("CTRL-F5") && plannedUnitIds(trial, "F", "CTRL-F5").includes(sourceUnitId)));
  assert.ok(plannedUnitIds(baseline, "F", "CTRL-F5").includes(addendumHint.sourceUnitId));
  assert.ok(!plannedUnitIds(trial, "F").includes(addendumHint.sourceUnitId));
  assert.ok(plannedUnitIds(trial, "A", "CTRL-A1").includes(addendumHint.sourceUnitId), "the unit still targets A1 in the same approved scope");
  const summarize = (plan) => ({
    byDomain: Object.fromEntries(Object.keys(DOMAINS).map((domain) => [domain, plan.batches.filter((batch) => batch.domain === domain).length])),
    ...plan.feasibility
  });
  t.diagnostic(JSON.stringify({ scenario: "full-scope", baseline: summarize(baseline), trial: summarize(trial),
    reviewOnlyItems: reviewOnly.length, reviewOnlyByDomain: Object.fromEntries(Object.keys(DOMAINS).map((domain) => [domain,
      groups.filter((group) => group.domain === domain && group.disposition === "BROAD_HINT_REVIEW_ONLY").flatMap(({ workItemIds }) => workItemIds)])),
    hints: review.map(({ sourceUnitId, domain, sameSourceTargets }) => ({ label: unitLabels.get(sourceUnitId), domain, siblingLinks: sameSourceTargets.length })) }));
});

function f5ControlSources() {
  const declaration = (suffix, statement) => [`governance/${suffix}.md`, "text/markdown",
    `# Juniper Portfolio ${suffix}\n\nSolution name: Juniper Portfolio\nIntended purpose: ${purpose}\n${statement}`];
  const exception = declaration("scope-exception", "A monitoring review is not required.");
  return {
    exception,
    genericMonitoring: declaration("meeting-notes", "The audit and monitoring review is still being discussed."),
    excludedCopy: ["test/fixtures/scope-exception.md", ...exception.slice(1)]
  };
}

test("Step D3: recover the exact F5 obligation and counterevidence without broad fan-out", async (t) => {
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  const options = { knowledge, policy, budget: new ModelBudget(budgetOptions).view(), maxDomainClaimsPerBatch, domainConcurrency };
  for (const [scenario, extraSources] of [["pinned", {}], ["with controls", f5ControlSources()]]) {
    const full = await acquire(false, false, extraSources);
    const { unitLabels, claimLabels } = await approve(full);
    const { run } = full;
    const original = buildOfflineDomainExecutionPlan(run, options);
    const d2 = compareOfflineBroadHintReview(run, options);
    const { baseline, trial, f5ExcerptIds, authorizesExecution, groups, review } = compareOfflineBroadHintReview(run, options, { reviewF5Excerpts: true });
    assert.equal(authorizesExecution, false);
    assert.deepEqual(baseline, d2.baseline);
    assert.deepEqual(groups, d2.groups, "an exact F5 binding must not schedule any additional groups");
    assert.deepEqual(buildOfflineDomainExecutionPlan(run, options), original);
    const expected = scenario === "pinned" ? ["addendum"] : ["addendum", "exception"];
    assert.deepEqual(f5ExcerptIds.map((id) => unitLabels.get(id)).sort(), expected);
    if (scenario === "with controls") {
      const generic = review.find(({ sourceUnitId, domain }) => unitLabels.get(sourceUnitId) === "genericMonitoring" && domain === "F");
      assert.ok(generic?.sameSourceTargets.some(({ workItemIds }) => workItemIds.includes("CTRL-F5")), "the generic mention must exercise the same-source gate");
      assert.ok(trial.batches.filter(({ domain }) => domain === "F").every(({ sourceUnitIds }) => !sourceUnitIds.includes(generic.sourceUnitId)));
      assert.ok(!claimLabels.has("excludedCopy"));
    }
    const f5 = trial.batches.find(({ workItemIds }) => workItemIds.includes("CTRL-F5"));
    assert.equal(f5?.status, "PLANNED");
    assert.ok(f5.workItemIds.includes("AP-F5"));
    assert.ok(f5ExcerptIds.every((id) => f5.sourceUnitIds.includes(id)));
    assert.deepEqual(trial.batches.filter(({ domain }) => domain !== "F"), d2.trial.batches.filter(({ domain }) => domain !== "F"));
    assert.deepEqual(trial.batches.filter(({ domain }) => domain === "F").flatMap(({ workItemIds }) => workItemIds).sort(),
      d2.trial.batches.filter(({ domain }) => domain === "F").flatMap(({ workItemIds }) => workItemIds).sort());
    const workItems = assessmentWorkItems(knowledge, run.dossier, "F").filter(({ objectId }) => f5.workItemIds.includes(objectId));
    const { packets } = adaptiveDomainBatchRequest(run, f5, workItems, options);
    for (const { provider } of f5.routes) validateProviderEvidence(run, packets, provider);
    const exactUnits = packets.flatMap(({ sourceUnits }) => sourceUnits).filter(({ id }) => f5ExcerptIds.includes(id));
    const approvedUnits = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
    assert.equal(exactUnits.length, f5ExcerptIds.length);
    for (const unit of exactUnits) {
      assert.equal(unit.assuranceCeiling, "DECLARED");
      assert.deepEqual(unit, approvedUnits.find(({ id }) => id === unit.id));
    }
    const metrics = ({ feasibility }) => [feasibility.requiredPrimaryCalls, feasibility.primaryTokens, feasibility.p95InputTokens, feasibility.maxInputTokens];
    t.diagnostic(JSON.stringify({ scenario, d2: metrics(d2.trial), f5Review: metrics(trial), exactF5Units: exactUnits.length }));
  }
});

const workItemSection = /(?<=\nASSESSMENT_WORK_ITEMS\n)[^\n]+(?=\nSCOPED_CRITERIA\n)/;
const criteriaSection = /(?<=\nSCOPED_CRITERIA\n)[^\n]+(?=\nSOURCE_PACKET\n)/;
const packetSection = /\nSOURCE_PACKET\n[\s\S]+?\nEND_SOURCE_PACKET/;
const jsonStringBytes = (text) => Buffer.byteLength(JSON.stringify(text), "utf8") - 2;

// Count escaped prompt bytes and the adapter's actual wire schema. The same renderer
// sizes the complete normal and repair requests, including all escaping and overhead.
function domainAttemptComponents(attempt, normalPrompt, intakeUnitId) {
  const { prompt, size } = attempt;
  assert.ok(prompt.startsWith(normalPrompt));
  const body = JSON.parse(attempt.body);
  const schema = body.text?.format?.schema ?? body.response_format?.json_schema?.schema;
  assert.ok(schema, "expected a LEGACY assessor's serialized schema");
  const packet = normalPrompt.match(packetSection)[0];
  const intake = packet.match(new RegExp(`^SOURCE_UNIT ${intakeUnitId}\\n[\\s\\S]+?\\nEND_SOURCE_UNIT ${intakeUnitId}$`, "m"))[0];
  const workItems = jsonStringBytes(normalPrompt.match(workItemSection)[0]);
  const scopedCriteria = jsonStringBytes(normalPrompt.match(criteriaSection)[0]);
  const approvedIntake = jsonStringBytes(intake);
  const otherEvidence = jsonStringBytes(packet) - approvedIntake;
  const instructionsAndMarkers = jsonStringBytes(normalPrompt) - workItems - scopedCriteria - approvedIntake - otherEvidence;
  const repair = jsonStringBytes(prompt.slice(normalPrompt.length));
  const responseSchema = Buffer.byteLength(JSON.stringify(schema), "utf8");
  const adapterOverhead = size.serializedBytes - jsonStringBytes(prompt) - responseSchema;
  const components = { workItems, scopedCriteria, approvedIntake, otherEvidence, instructionsAndMarkers, repair, responseSchema, adapterOverhead };
  assert.ok(Object.values(components).every((bytes) => bytes >= 0));
  assert.equal(Object.values(components).reduce((sum, bytes) => sum + bytes, 0), size.serializedBytes);
  return components;
}

function renderDomainSizingTrial(run, batch, workItems, options, includeF5Rows) {
  const { packets, request } = adaptiveDomainBatchRequest(run, batch, workItems, options);
  const units = packets.flatMap(({ sourceUnits }) => sourceUnits);
  const intakeUnitId = units.find(({ evidenceKind }) => evidenceKind === "DECLARATION").id;
  for (const { provider } of batch.routes) validateProviderEvidence(run, packets, provider);

  // The domain is already in the task and id is an alias for objectId. Preserve
  // titles unless they repeat the exact question, and verify lossless reconstruction.
  const compact = workItems.map(({ id, domain, title, question, ...item }) => ({
    ...item, question, ...(title === question ? {} : { title })
  }));
  const candidatePrompt = request.prompt.replace(workItemSection, () => stableStringify(compact));
  const readItems = (prompt) => JSON.parse(prompt.match(workItemSection)[0]);
  const expandItems = (items) => items.map((item) => ({
    ...item, id: item.objectId, domain: batch.domain, title: item.title ?? item.question
  }));
  const columns = ["objectId", "parentId", "kind", "title", "question", "dimension"];
  const rowPrompt = includeF5Rows ? request.prompt.replace(workItemSection, () => stableStringify({
    columns,
    rows: compact.map((item) => columns.map((key) => item[key] ?? null)),
    instructions: "Read each row in column order. A null title repeats the exact question. The task gives the shared domain. Each objectId is also the id."
  })) : null;
  assert.deepEqual(readItems(request.prompt), workItems);
  assert.deepEqual(expandItems(readItems(candidatePrompt)), workItems);
  const render = (prompt, profile) => {
    const input = { ...request, prompt, profile, preserveEvidence: true };
    return { normal: renderProviderAttempt(input), repair: renderProviderAttempt({ ...input, repair: true }) };
  };
  const measurements = [request.profile, ...request.fallbackProfiles].map((profile, index) => {
    const baseline = render(request.prompt, profile);
    const candidate = render(candidatePrompt, profile);
    const rowLayout = rowPrompt ? render(rowPrompt, profile) : null;
    const row = { provider: profile.provider, reasoningEffort: profile.effort };
    assert.ok(["MOONSHOT", "OPENAI"].includes(profile.provider));
    const moonshot = profile.provider === "MOONSHOT";
    for (const attempt of ["normal", "repair"]) {
      assert.deepEqual(describeRenderedAttempt(baseline[attempt]), batch.routes[index][attempt]);
      for (const rendered of [baseline[attempt], candidate[attempt]]) {
        const body = JSON.parse(rendered.body);
        const outputLimit = moonshot ? body.max_completion_tokens : body.max_output_tokens;
        const effort = moonshot ? body.reasoning_effort : body.reasoning?.effort;
        assert.equal(outputLimit, rendered.size.reservedOutputTokens);
        assert.equal(effort, profile.effort);
      }
      assert.deepEqual(expandItems(readItems(candidate[attempt].prompt)), readItems(baseline[attempt].prompt));
      assert.equal(candidate[attempt].prompt.replace(workItemSection, ""), baseline[attempt].prompt.replace(workItemSection, ""));
      assert.equal(candidate[attempt].size.reservedOutputTokens, baseline[attempt].size.reservedOutputTokens);
      assert.ok(candidate[attempt].size.estimatedInputTokens < baseline[attempt].size.estimatedInputTokens);
      row[attempt] = { baseline: baseline[attempt].size, candidate: candidate[attempt].size,
        baselineBytes: domainAttemptComponents(baseline[attempt], baseline.normal.prompt, intakeUnitId),
        candidateBytes: domainAttemptComponents(candidate[attempt], candidate.normal.prompt, intakeUnitId) };
      const { workItems: originalBytes, ...originalRest } = row[attempt].baselineBytes;
      const { workItems: compactBytes, ...compactRest } = row[attempt].candidateBytes;
      assert.ok(compactBytes < originalBytes);
      assert.deepEqual(compactRest, originalRest);
      if (rowLayout) {
        const { body, prompt, size } = rowLayout[attempt];
        const { columns: renderedColumns, rows } = readItems(prompt);
        const expanded = rows.map(([objectId, parentId, kind, title, question, dimension]) => ({
          objectId, parentId, kind, ...(title === null ? {} : { title }),
          ...(question === null ? {} : { question }), ...(dimension === null ? {} : { dimension })
        }));
        assert.deepEqual(renderedColumns, columns);
        assert.deepEqual(expandItems(expanded), workItems);
        assert.equal(prompt.replace(workItemSection, ""), baseline[attempt].prompt.replace(workItemSection, ""));
        assert.equal(body.replace(JSON.stringify(prompt), () => JSON.stringify(baseline[attempt].prompt)), baseline[attempt].body);
        assert.equal(size.reservedOutputTokens, baseline[attempt].size.reservedOutputTokens);
        assert.ok(size.serializedBytes < candidate[attempt].size.serializedBytes);
        row[attempt].f5Rows = size;
        row[attempt].f5RowsBytes = domainAttemptComponents(rowLayout[attempt], rowLayout.normal.prompt, intakeUnitId);
      }
    }
    return row;
  });
  return { measurements, units };
}

function sizingAttempt(attempt, version) {
  return version === "f5Rows" ? attempt.f5Rows ?? attempt.candidate : attempt[version];
}

function sumReservations(attempts) {
  const estimatedInputTokens = attempts.reduce((sum, size) => sum + size.estimatedInputTokens, 0);
  const reservedOutputTokens = attempts.reduce((sum, size) => sum + size.reservedOutputTokens, 0);
  return { calls: attempts.length, estimatedInputTokens, reservedOutputTokens,
    totalTokens: estimatedInputTokens + reservedOutputTokens };
}

function sizingReservations(rows, version, feasibility) {
  const firstAttempts = (batches) => batches.map(({ measurements: [primary] }) => sizingAttempt(primary.normal, version));
  const f5 = rows.find(({ workItemIds }) => workItemIds.includes("CTRL-F5"));
  const otherBatches = rows.filter((row) => row !== f5);
  const primary = sumReservations(firstAttempts(rows));
  const primaryF5 = sumReservations(firstAttempts([f5]));
  const primaryOther = sumReservations(firstAttempts(otherBatches));
  const eligible = rows.flatMap(({ measurements }) => measurements);
  const allEligible = sumReservations(eligible.flatMap(({ normal, repair }) =>
    [sizingAttempt(normal, version), sizingAttempt(repair, version)]));
  assert.equal(primary.totalTokens, feasibility.primaryTokens);
  assert.equal(primaryF5.totalTokens + primaryOther.totalTokens, primary.totalTokens);
  assert.equal(allEligible.calls, feasibility.allEligibleAttempts.calls);
  assert.equal(allEligible.totalTokens, feasibility.allEligibleAttempts.tokens);
  const byRoute = [...new Set(eligible.map(({ provider }) => provider))].map((provider) => {
    const attempts = eligible.filter((route) => route.provider === provider);
    const forF5 = f5.measurements.find((route) => route.provider === provider);
    return {
      provider, reasoningEffort: [...new Set(attempts.map(({ reasoningEffort }) => reasoningEffort))],
      normal: sumReservations(attempts.map(({ normal }) => sizingAttempt(normal, version))),
      repair: sumReservations(attempts.map(({ repair }) => sizingAttempt(repair, version))),
      f5Normal: forF5 ? sizingAttempt(forF5.normal, version) : null,
      f5Repair: forF5 ? sizingAttempt(forF5.repair, version) : null
    };
  });
  return { primary, primaryF5, primaryOther, allEligible, byRoute,
    primaryTargetShortfall: Math.max(0, primary.totalTokens - feasibility.limits.tokenTarget) };
}

test("Step D4: size lossless work-item rendering with unchanged F5 evidence and reservations", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline only"); });
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  const options = { knowledge, policy, budget: new ModelBudget(budgetOptions).view(), maxDomainClaimsPerBatch, domainConcurrency };
  for (const [scenario, extraSources, exactLabels] of [["pinned", {}, ["addendum"]],
    ["with controls", f5ControlSources(), ["addendum", "exception"]]]) {
    const full = await acquire(false, false, extraSources);
    const { unitLabels } = await approve(full);
    const { run } = full;
    const executable = buildOfflineDomainExecutionPlan(run, options);
    const { trial, f5ExcerptIds, authorizesExecution } = compareOfflineBroadHintReview(run, options, { reviewF5Excerpts: true });
    assert.equal(authorizesExecution, false);
    await t.test(`${scenario}: executable bindings`, (sample) => measureSizing(sample, executable, run, unitLabels, f5ExcerptIds, exactLabels, true));
    await t.test(`${scenario}: criterion-targeted trial`, (sample) => measureSizing(sample, trial, run, unitLabels, f5ExcerptIds, exactLabels));
  }
  assert.equal(fetch.mock.callCount(), 0);

  function measureSizing(sample, plan, run, unitLabels, f5ExcerptIds, exactLabels, measureF5Rows = false) {
    const planned = plan.batches.filter(({ status }) => status === "PLANNED");
    assert.equal(planned.length, plan.feasibility.requiredPrimaryCalls);
    assert.equal(planned.filter(({ workItemIds }) => workItemIds.includes("CTRL-F5")).length, 1);
    const rows = planned.map((batch) => {
      const work = new Map(assessmentWorkItems(knowledge, run.dossier, batch.domain).map((item) => [item.objectId, item]));
      const isF5 = batch.workItemIds.includes("CTRL-F5");
      const { measurements, units } = renderDomainSizingTrial(
        run, batch, batch.workItemIds.map((id) => work.get(id)), options, measureF5Rows && isF5
      );
      assert.deepEqual(sorted(units.map(({ id }) => id)), batch.sourceUnitIds);
      if (isF5) {
        const excerpts = units.filter(({ id }) => f5ExcerptIds.includes(id));
        assert.deepEqual(sorted(excerpts.map(({ id }) => unitLabels.get(id))), exactLabels);
        const approvedUnits = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
        for (const unit of excerpts) {
          assert.equal(unit.assuranceCeiling, "DECLARED");
          const label = unitLabels.get(unit.id);
          const statement = label === "exception" ? "A monitoring review is not required." : "An audit and monitoring review is required.";
          assert.ok(JSON.parse(unit.content).sanitizedExcerpt.includes(statement), label);
          assert.deepEqual(unit, approvedUnits.find(({ id }) => id === unit.id));
        }
        assert.ok(batch.workItemIds.includes("AP-F5"));
      }
      return { domain: batch.domain, workItemIds: batch.workItemIds, measurements };
    });
    const summarize = (version) => {
      return evaluateDomainFeasibility(rows.map(({ domain, measurements }) => ({
        domain, status: "PLANNED", routes: measurements.map(({ normal, repair }) =>
          ({ normal: sizingAttempt(normal, version), repair: sizingAttempt(repair, version) }))
      })), options.budget, { domainConcurrency });
    };
    const baseline = summarize("baseline");
    const candidate = summarize("candidate");
    assert.deepEqual(baseline, plan.feasibility);
    assert.equal(candidate.requiredPrimaryCalls, baseline.requiredPrimaryCalls);
    assert.ok(candidate.primaryTokens < baseline.primaryTokens);
    assert.ok(baseline.maxInputTokens <= baseline.limits.inputHardLimit);
    assert.ok(candidate.maxInputTokens <= candidate.limits.inputHardLimit);
    const sizes = rows.map(({ domain, workItemIds, measurements }) => ({ domain, workItemIds,
      baseline: Math.max(...measurements.map(({ repair }) => repair.baseline.estimatedInputTokens)),
      candidate: Math.max(...measurements.map(({ repair }) => repair.candidate.estimatedInputTokens)) }));
    const overTarget = sizes.filter(({ candidate: tokens }) => tokens > candidate.limits.inputTarget);
    assert.ok(overTarget.every(({ workItemIds }) => workItemIds.includes("CTRL-F5")));
    const byDomain = Object.fromEntries(Object.keys(DOMAINS).map((domain) => {
      const domainSizes = sizes.filter((row) => row.domain === domain);
      return [domain, { calls: domainSizes.length, baseline: domainSizes.length ? Math.max(...domainSizes.map((row) => row.baseline)) : null,
        candidate: domainSizes.length ? Math.max(...domainSizes.map((row) => row.candidate)) : null }];
    }));
    const f5Rows = measureF5Rows ? summarize("f5Rows") : null;
    const reservations = f5Rows ? {
      executable: sizingReservations(rows, "baseline", baseline),
      compact: sizingReservations(rows, "candidate", candidate),
      f5Rows: sizingReservations(rows, "f5Rows", f5Rows)
    } : null;
    sample.diagnostic(JSON.stringify({ scenario: sample.name, baseline, candidate, byDomain, overTarget,
      ...(f5Rows ? { f5Rows, reservations } : {}),
      ...(process.env.SAE_STEP_D4_DETAILS === "1" ? { rows } : {}) }));
  }
});

test("B4 binds confidentiality-relevant lineage and preserves the exact B2 retention evidence", async () => {
  const controls = {
    credentialStore: ["src/credential-store.js", "application/javascript",
      "export function write(pool, password) { return pool.query('INSERT INTO credentials (password) VALUES ($1)', [password]); }"],
    personalStore: ["src/contact-store.js", "application/javascript",
      "export function write(pool, email) { return pool.query('INSERT INTO contacts (email) VALUES ($1)', [email]); }"],
    redactedLog: ["src/redacted-log.js", "application/javascript",
      "export function audit(logger, summary) { logger.info(redactText(summary)); }"]
  };
  const full = await acquire(false, false, controls);
  const { unitLabels } = await approve(full);
  const { run } = full;
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  const options = { knowledge, policy, budget: new ModelBudget(budgetOptions).view(), maxDomainClaimsPerBatch, domainConcurrency };
  const audit = auditOfflineDomainBindings(run, { knowledge });
  const plan = buildOfflineDomainExecutionPlan(run, options);
  const lineageUnits = new Map(run.packets.flatMap(({ sourceUnits }) => sourceUnits)
    .filter(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE")
    .map((unit) => [unitLabels.get(unit.id), unit]));
  const b4 = audit.groups.find(({ workItemIds }) => workItemIds.includes("CTRL-B4"));
  const b4Batch = plan.batches.find(({ workItemIds }) => workItemIds.includes("CTRL-B4"));
  assert.equal(b4Batch?.status, "PLANNED");
  assert.ok(b4.workItemIds.includes("AP-B4"));
  for (const [label, expectedSignal] of [["credentialStore", "AUTH_OR_CREDENTIAL_MATERIAL"],
    ["personalStore", "PERSONAL_OR_SPECIAL_CATEGORY_FIELDS"], ["redactedLog", "REDACTED_OR_HASHED_PAYLOAD"]]) {
    const unit = lineageUnits.get(label);
    assert.ok(JSON.parse(unit.content).dataLineage.some(({ dataSignals }) => dataSignals.includes(expectedSignal)), label);
    assert.ok(b4.bindings.some(({ sourceUnitId, binding }) => sourceUnitId === unit.id && binding === "CRITERION_TARGETED"), label);
    assert.ok(b4Batch.sourceUnitIds.includes(unit.id), label);
  }
  const b2Batch = plan.batches.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  assert.equal(b2Batch?.status, "PLANNED");
  const workIndex = new Map(assessmentWorkItems(knowledge, run.dossier, "B").map((item) => [item.objectId, item]));
  const { packets } = adaptiveDomainBatchRequest(run, b2Batch, b2Batch.workItemIds.map((id) => workIndex.get(id)), options);
  for (const { provider } of b2Batch.routes) validateProviderEvidence(run, packets, provider);
  const selected = packets.flatMap(({ sourceUnits }) => sourceUnits);
  for (const [label, operation, targetName] of [["store", "WRITE_OR_UPSERT", "chat_sessions"],
    ["cleanup", "DELETE_OR_PURGE", "chat_sessions"], ["counter", "WRITE_OR_UPSERT", "audit_transcripts"]]) {
    const unit = lineageUnits.get(label);
    assert.ok(JSON.parse(unit.content).dataLineage.some((item) => item.operation === operation && item.targetName === targetName), label);
    assert.deepEqual(selected.find(({ id }) => id === unit.id), unit, label);
    assert.ok(!b4.bindings.some(({ sourceUnitId }) => sourceUnitId === unit.id), `${label}: retention alone must not bind to B4`);
  }
});
