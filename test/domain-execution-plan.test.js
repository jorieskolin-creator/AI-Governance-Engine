import assert from "node:assert/strict";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { DOMAINS } from "../src/contracts.js";
import { evaluateHardGates } from "../src/core/hard-gates.js";
import { sha256 } from "../src/core/hash.js";
import { calculateReadiness } from "../src/core/readiness.js";
import { remainingClaimReviewTime } from "../src/cognitive/claim-review-timing.js";
import { createGovernanceClaim, validateExecutionApproval } from "../src/cognitive/contracts.js";
import { adaptiveDomainBatchRequest, auditOfflineDomainBindings, buildOfflineDomainExecutionPlan, buildOfflinePartialDomainProposal, compareOfflineBroadHintReview, domainExecutionWorkHash, domainScheduleMs, evaluateDomainFeasibility } from "../src/cognitive/domain-execution-plan.js";
import { assessmentWorkItems, buildAssessmentCoverageMatrix, createAdjudicatedClaim, lockAdjudicatedClaim } from "../src/cognitive/integrity.js";
import { modelPolicy } from "../src/cognitive/model-policy.js";
import { releaseLocalEvidenceForCognitiveExecution } from "../src/cognitive/orchestration.js";
import { checkCognitiveAdmission, executeCognitiveRun, measureOfflineClaimVerification } from "../src/cognitive/pipeline.js";
import { confirmPreflightDossier, createPreflight } from "../src/cognitive/preflight.js";
import { serializeProviderRequest } from "../src/cognitive/provider-adapters.js";
import { ModelBudget, PROVIDER_TIMEOUT_MS, renderProviderAttempt } from "../src/cognitive/provider-client.js";
import { buildOfflineWholeRunExecutionPlan } from "../src/cognitive/whole-run-feasibility.js";
import { approvedBudgetScenario, budgetReviewLimits, buildBudgetReview, buildOfflinePartialBudgetForecast, createPartialBudgetApproval, modelBudgetForReview, revalidatePartialBudgetApproval } from "../src/cognitive/budget-review.js";
import { deserializeDurableRun, serializeDurableRun } from "../src/cognitive/run-persistence.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { loadKnowledgeSnapshot } from "../src/knowledge/provider.js";
import { readinessPackageJsonSchema, validateReadinessPackage } from "../src/readiness-package-contract.js";
import { SAMPLE_REQUEST } from "../src/sample.js";
import { criterionOutcomeRows, renderAssuranceSummary, standaloneReportHtml } from "../public/report.js";
import { REPOSITORY_SCOPE_VERSION } from "../public/upload-types.js";

const policy = modelPolicy({ OPENAI_API_KEY: "test", XAI_API_KEY: "test", MOONSHOT_API_KEY: "test" });
const allProviders = ["OPENAI", "XAI", "MOONSHOT"];

async function landingFixture(extraSources = [], { omitPaths = [] } = {}) {
  const code = (path, content) => ({ path, content, mimeType: "application/javascript" });
  const sources = [
    { path: "README.md", mimeType: "text/markdown", content: "# Landing Service\n\nAccountable owner: Runtime team\n\nReview the local inventory for operational follow-up." },
    code("public/demo-loader.js", 'export const loadDemo = () => fetch("/examples/demo-inventory.json");'),
    code("src/session-store.js", "export function save(pool, input) { return pool.query('INSERT INTO chat_sessions VALUES ($1)', [input]); }"),
    code("src/session-cleanup.js", "export function purge(pool) { return pool.query('DELETE FROM chat_sessions WHERE expires_at <= NOW()'); }"),
    code("src/unbounded-store.js", "export function save(pool, input) { return pool.query('INSERT INTO audit_transcripts VALUES ($1)', [input]); }"),
    { path: "examples/demo-inventory.json", mimeType: "application/json", content: '{"environment":"DefiniteDemoOnlyProduction"}' },
    ...extraSources
  ].filter(({ path }) => !omitPaths.includes(path));
  const now = new Date("2026-08-05T08:00:00Z");
  const dossier = structuredClone(SAMPLE_REQUEST.dossier);
  const run = await createPreflight({ sources, repositoryScope: {
    version: REPOSITORY_SCOPE_VERSION, reviewed: true, assessedRoot: "Landing", inventory: sources.map(({ path }) => ({ path })),
    exclusions: [{ path: "examples/", reason: "Synthetic inventory" }]
  } }, { now });
  await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile), approval: { confirmed: true, actorRef: "TEST_USER" } }, { now });
  run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers: allProviders })) }, run);
  return { run, knowledge: await loadKnowledgeSnapshot({ env: {} }), policy };
}

function sourceUnitsByPath(run) {
  const units = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
  return new Map(run.registeredSources.map(({ id, path }) => [path, units.filter(({ sourceId }) => sourceId === id)]));
}

test("Landing-style offline plan accounts for every work item and preserves linked evidence and counterevidence", async (t) => {
  const { run, ...options } = await landingFixture();
  const plan = buildOfflineDomainExecutionPlan(run, options);
  const expected = Object.keys(DOMAINS).flatMap((domain) => assessmentWorkItems(options.knowledge, run.dossier, domain).map(({ objectId }) => objectId));
  assert.deepEqual(plan.batches.flatMap(({ workItemIds }) => workItemIds).sort(), expected.sort());
  assert.equal(new Set(expected).size, expected.length);
  const byPath = sourceUnitsByPath(run);
  assert.equal(byPath.has("examples/demo-inventory.json"), false);
  const linkedIds = ["src/session-store.js", "src/session-cleanup.js", "src/unbounded-store.js"].map((path) => {
    const evidence = byPath.get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE");
    assert.ok(evidence, `missing implementation summary for ${path}`);
    return evidence.id;
  });
  const planned = plan.batches.filter(({ status }) => status === "PLANNED");
  assert.ok(planned.some(({ domain, workItemIds, sourceUnitIds }) => domain === "B" && workItemIds.includes("CTRL-B2") && linkedIds.every((id) => sourceUnitIds.includes(id))));
  const audit = auditOfflineDomainBindings(run, options);
  const retention = audit.groups.find(({ domain, workItemIds }) => domain === "B" && workItemIds.includes("CTRL-B2"));
  assert.ok(linkedIds.every((id) => retention.bindings.some(({ sourceUnitId, binding }) => sourceUnitId === id && binding === "CRITERION_TARGETED")));
  assert.ok(planned.some(({ workItemIds }) => workItemIds.length > 12));
  assert.ok(planned.some(({ sourceUnitIds }) => linkedIds.every((id) => !sourceUnitIds.includes(id))));
  assert.ok(plan.batches.some(({ status, routes }) => status === "NO_ROUTED_EVIDENCE" && routes.length === 0));
  assert.ok(planned.every(({ routes }) => routes.length === 2 && routes.every(({ verifierRoutes, normal, repair }) => verifierRoutes.length
    && normal.bodyHash !== repair.bodyHash && repair.estimatedInputTokens <= 12_000)));
  assert.ok(!JSON.stringify(plan).includes("DefiniteDemoOnlyProduction"));
  assert.ok(!JSON.stringify(plan).includes("INSERT INTO"));
  assert.equal(plan.feasibility.status, "DOMAIN_TARGETS_MET_OFFLINE");
  assert.equal(plan.feasibility.wholeRunValidated, false);
  assert.deepEqual(buildOfflineDomainExecutionPlan(run, options), plan);

  const samples = Array.from({ length: 20 }, () => {
    const start = performance.now();
    buildOfflineDomainExecutionPlan(run, options);
    return performance.now() - start;
  }).sort((a, b) => a - b);
  t.diagnostic(`Offline planning n=${samples.length} median=${((samples[9] + samples[10]) / 2).toFixed(1)}ms p95=${samples[18].toFixed(1)}ms; ${plan.feasibility.requiredPrimaryCalls} primary domain calls; ${plan.feasibility.primaryTokens} estimated reserved tokens; p95 ${plan.feasibility.p95InputTokens} max ${plan.feasibility.maxInputTokens} estimated input tokens`);
});

test("offline partial proposal binds exact batches while retaining the approved evidence inventory", async () => {
  const { run, ...fixture } = await landingFixture();
  const options = { ...fixture, maxDomainClaimsPerBatch: 1 };
  const snapshot = structuredClone({ packets: run.packets, sourceIngestion: run.sourceIngestion, approvedIntake: run.approvedIntake });
  const full = buildOfflineDomainExecutionPlan(run, options);
  const expectedWorkPlanHash = domainExecutionWorkHash(full);
  const planned = full.batches.filter(({ status }) => status === "PLANNED");
  const retention = planned.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  const alongside = planned.find(({ domain }) => domain !== retention.domain);
  const unrouted = full.batches.find(({ status }) => status === "NO_ROUTED_EVIDENCE");
  const input = { expectedWorkPlanHash, deferredBatchIds: [retention.id, alongside.id] };
  const proposal = buildOfflinePartialDomainProposal(run, options, input);
  assert.equal(proposal.authorizesExecution, false);
  assert.equal(proposal.fullWorkPlanHash, expectedWorkPlanHash);
  assert.equal(proposal.executionPacketManifestHash, full.executionPacketManifestHash);
  assert.equal(proposal.acquisitionManifestHash, snapshot.sourceIngestion.manifestHash);
  assert.deepEqual(proposal.fullPlanOmissions, full.omissions);
  assert.deepEqual({ packets: run.packets, sourceIngestion: run.sourceIngestion, approvedIntake: run.approvedIntake }, snapshot);
  assert.deepEqual(buildOfflinePartialDomainProposal(run, options, { ...input, deferredBatchIds: [...input.deferredBatchIds].reverse() }), proposal);
  assert.notEqual(buildOfflinePartialDomainProposal(run, options, { ...input, deferredBatchIds: [retention.id] }).proposalHash, proposal.proposalHash);

  assert.deepEqual(proposal.batches, full.batches.map((batch) => input.deferredBatchIds.includes(batch.id)
    ? { ...batch, status: "PROPOSED_DEFERRAL", reason: "DEFERRED_BY_SCOPE" }
    : batch));
  const deferred = proposal.batches.find(({ id }) => id === retention.id);
  assert.ok(deferred.workItemIds.includes("AP-B2"));
  const sources = sourceUnitsByPath(run);
  for (const name of ["session-store", "session-cleanup", "unbounded-store"]) {
    const unit = sources.get(`src/${name}.js`).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE");
    assert.ok(deferred.sourceUnitIds.includes(unit.id));
  }
  const deferredTokens = [retention, alongside].reduce((sum, { routes: [{ normal }] }) => sum + normal.estimatedInputTokens + normal.reservedOutputTokens, 0);
  assert.equal(proposal.feasibility.primaryTokens, full.feasibility.primaryTokens - deferredTokens);
  assert.equal(proposal.feasibility.requiredPrimaryCalls, planned.length - 2);
  assert.equal(proposal.feasibility.wholeRunValidated, false);
  assert.throws(() => adaptiveDomainBatchRequest(run, deferred, [], options), /require a planned batch/);
  for (const ids of [[], [retention.id, retention.id], [unrouted.id], ["missing-batch"]]) {
    assert.throws(() => buildOfflinePartialDomainProposal(run, options, { ...input, deferredBatchIds: ids }), /defer|deferral|unique/i);
  }
  assert.throws(() => buildOfflinePartialDomainProposal(run, { ...options, domainConcurrency: 1 }, input), /work plan changed/);

  // Hold every non-deferred item with a kind-matched claim so only deferral makes coverage incomplete.
  const makeCoverage = (batches) => {
    const domainResults = Object.keys(DOMAINS).map((domain) => ({
      domain, status: "COMPLETED", assessmentResults: batches.filter((batch) => batch.domain === domain).flatMap(({ status, reason, workItemIds }) =>
        workItemIds.map((objectId) => status === "PROPOSED_DEFERRAL"
          ? { objectId, status: "NOT_ATTEMPTED", scope: reason }
          : { objectId, status: "NO_EVIDENCE_FOUND", scope: "BOUNDED_EVIDENCE_BATCH" }))
    }));
    const deferredIds = new Set(batches.filter((batch) => batch.status === "PROPOSED_DEFERRAL").flatMap(({ workItemIds }) => workItemIds));
    const kinds = new Map(buildAssessmentCoverageMatrix(fixture.knowledge, run.dossier, [], []).entries.map((entry) => [entry.objectId, entry.kind]));
    const fields = { REQUIREMENT: "requirementIds", CONTROL: "controlIds", ANTIPATTERN: "antiPatternIds", ASSESSMENT: "assessmentObjectIds", FINDING: "findingDefinitionIds" };
    const claims = [...new Set(batches.flatMap(({ workItemIds }) => workItemIds))].filter((objectId) => !deferredIds.has(objectId)).map((objectId) => {
      const claim = { requirementIds: [], controlIds: [], antiPatternIds: [], assessmentObjectIds: [], findingDefinitionIds: [] };
      const field = fields[kinds.get(objectId)];
      if (!field) throw new Error(`No coverage kind for ${objectId}`);
      claim[field] = [objectId];
      return claim;
    });
    return buildAssessmentCoverageMatrix(fixture.knowledge, run.dossier, claims, domainResults);
  };
  assert.equal(makeCoverage(full.batches).complete, true);
  const coverage = makeCoverage(proposal.batches);
  assert.equal(coverage.complete, false);
  const missing = coverage.entries.filter(({ status }) => status === "UNKNOWN");
  assert.deepEqual(missing.map(({ objectId }) => objectId).sort(), [...retention.workItemIds, ...alongside.workItemIds].sort());
  assert.ok(missing.every(({ evidenceStatus, mandatory }) => mandatory && evidenceStatus === "DEFERRED_BY_SCOPE"));
  for (const [targetStage, outcome] of [["VERIFICATION_AND_VALIDATION", "HUMAN_REVIEW_REQUIRED"], ["DEPLOYMENT", "BLOCKED_IN_CURRENT_FORM"]]) {
    const gates = evaluateHardGates({ dossier: { ...run.dossier, targetStage }, registryFindings: [], controlAssessments: [], applicability: [], evidence: [],
      cognitiveCoverage: { required: true, complete: coverage.complete } }).filter(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE");
    assert.equal(gates.length, 1);
    assert.equal(calculateReadiness([], [], gates).outcome, outcome);
  }
});

test("Step D2: Landing trial keeps the exact retention units and excludes reference material", async (t) => {
  const { run, ...options } = await landingFixture();
  const { baseline, trial, review, groups } = compareOfflineBroadHintReview(run, { ...options, maxDomainClaimsPerBatch: 1 });
  const byPath = sourceUnitsByPath(run);
  const linkedIds = ["src/session-store.js", "src/session-cleanup.js", "src/unbounded-store.js"].map((path) =>
    byPath.get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE").id);
  assert.ok(trial.batches.some(({ status, workItemIds, sourceUnitIds }) =>
    status === "PLANNED" && workItemIds.includes("CTRL-B2") && linkedIds.every((id) => sourceUnitIds.includes(id))));
  assert.equal(byPath.has("examples/demo-inventory.json"), false);
  assert.doesNotMatch(JSON.stringify({ trial, review }), /DefiniteDemoOnlyProduction|INSERT INTO|examples\/demo-inventory/);
  const reviewOnly = groups.filter(({ disposition }) => disposition === "BROAD_HINT_REVIEW_ONLY");
  t.diagnostic(JSON.stringify({ scenario: "Landing", baseline: baseline.feasibility, trial: trial.feasibility,
    hints: review.length, reviewOnlyItems: reviewOnly.reduce((total, { workItemIds }) => total + workItemIds.length, 0) }));
});

function fixtureVerification(claim) {
  return { status: "SUPPORTED", rationale: "The cited implementation summaries support the narrow statement.", checkedSourceUnitIds: claim.sourceUnitIds,
    conflictingSourceUnitIds: [], acceptedAssuranceState: "IMPLEMENTED", mappingStatus: "SUPPORTED", scopeStatus: "SUPPORTED", quoteStatus: "SUPPORTED" };
}

function jsonSection(prompt, section, next) {
  return JSON.parse(prompt.split(`\n${section}\n`)[1].split(`\n${next}\n`)[0]);
}

test("adaptive execution matches the measured request plan and preserves evidence coverage and independent review", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline test cannot fetch"); });
  const { run, ...fixtureOptions } = await landingFixture();
  const options = { ...fixtureOptions, adaptiveDomainBatching: true, maxDomainClaimsPerBatch: 1, domainConcurrency: 2 };
  const plannedCount = buildOfflineDomainExecutionPlan(run, options).feasibility.requiredPrimaryCalls;
  const hold = { VERIFICATION: { calls: plannedCount, tokens: 150000 }, ADJUDICATION: { calls: plannedCount, tokens: 100000 } };
  const budgetOptions = { maxCalls: 3 * plannedCount + 3, protectedHeadroomByStage: hold };
  const budget = new ModelBudget(budgetOptions);
  const plan = buildOfflineDomainExecutionPlan(run, { ...options, budget: budget.view() });
  const planned = plan.batches.filter(({ status }) => status === "PLANNED");
  const unrouted = plan.batches.filter(({ status }) => status === "NO_ROUTED_EVIDENCE").flatMap(({ workItemIds }) => workItemIds);
  const admission = checkCognitiveAdmission(run, { ...options, budget });
  assert.equal(admission.status, "NOT_RULED_OUT");
  assert.equal(admission.adaptiveDomain.manifestHash, plan.manifestHash);
  assert.equal(admission.minimumCalls.DOMAIN_ASSESSMENT, planned.length);
  assert.equal(admission.adaptiveDomain.candidateClaimBound, planned.length);
  assert.equal(admission.adaptiveDomain.noEvidenceWorkItems, unrouted.length);
  assert.ok(planned.some(({ workItemIds }) => workItemIds.length > 12), "compact related work is combined");
  assert.ok(new Set(planned.map(({ workItemIds }) => workItemIds.length)).size > 1, "batch widths adapt to the work and evidence");
  assert.ok(unrouted.length > 0);

  const linked = ["src/session-store.js", "src/session-cleanup.js", "src/unbounded-store.js"].map((path) =>
    sourceUnitsByPath(run).get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE"));
  const sourceUnitIds = linked.map(({ id }) => id);
  const evidenceQuotes = linked.map(({ id, content }) => ({ sourceUnitId: id, quote: content }));
  const target = planned.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  assert.ok(sourceUnitIds.every((id) => target.sourceUnitIds.includes(id)));
  releaseLocalEvidenceForCognitiveExecution(run);
  const actual = []; let afterExtraction; let afterReview; let reviewProvider;
  const result = await executeCognitiveRun(run, { ...options, budget, transport: async (request) => {
    const { profile, prompt, schemaName, schema, retry, routeAttempt } = request;
    let value;
    if (schemaName === "solution_model") value = { facts: [], contradictions: [], unknowns: [] };
    else if (/^domain_[a-f]_claims$/.test(schemaName)) {
      const workItemIds = jsonSection(prompt, "ASSESSMENT_WORK_ITEMS", "SCOPED_CRITERIA").map(({ objectId }) => objectId);
      const batch = planned.find((item) => item.workItemIds[0] === workItemIds[0]);
      const route = batch.routes[routeAttempt];
      const size = retry ? route.repair : route.normal;
      assert.deepEqual(workItemIds, batch.workItemIds);
      assert.deepEqual([...prompt.matchAll(/^SOURCE_UNIT (\S+)/gm)].map(([, id]) => id).sort(), batch.sourceUnitIds);
      assert.equal(profile.id, route.profileId);
      assert.equal(sha256(JSON.stringify(serializeProviderRequest(profile, prompt, schemaName, schema).body)), size.bodyHash);
      assert.match(prompt, /return 2 claims to signal overflow/);
      assert.doesNotMatch(prompt, /DefiniteDemoOnlyProduction|INSERT INTO|\nSOLUTION_MODEL\n/);
      assert.deepEqual(budget.remainingProtectedHeadroom(), hold);
      actual.push({ batchId: batch.id, provider: profile.provider, routeAttempt, retry });
      if (batch.id === target.id && routeAttempt === 0) {
        if (retry === 0) return { value: {}, responseModel: profile.model, usage: { totalTokens: 100 } };
        throw Object.assign(new Error("Fixture primary assessor unavailable"), { statusCode: 503, usage: { totalTokens: 100 } });
      }
      value = { claims: batch.id !== target.id ? [] : [{ claimType: "CONTROL_SUPPORT", controlIds: ["CTRL-B2"], statement: "The fixtures record session storage, expiry removal, and a separate persistent transcript sink.",
        sourceUnitIds, evidenceQuotes, assessmentObjectIds: [], requirementIds: [], antiPatternIds: [], findingDefinitionIds: [], domains: ["B"], severity: "MEDIUM",
        proposedAssuranceState: "IMPLEMENTED", proposedFindingState: null, absenceTest: null, limitations: ["Static implementation only."] }] };
    } else if (schemaName === "claim_verification") {
      reviewProvider = profile.provider;
      value = fixtureVerification(jsonSection(prompt, "CANDIDATE_CLAIM", "SOURCE_PACKET"));
    } else if (schemaName === "readiness_synthesis") value = { items: [] };
    else if (schemaName === "narrative_fact_check") value = { supported: true, itemResults: [] };
    else assert.fail(`Unexpected fixture request: ${schemaName}`);
    return { value, responseModel: profile.model, usage: { totalTokens: 100 } };
  }, onCheckpoint: async ({ step, status }) => {
    if (step === "EVIDENCE_VERIFICATION" && status === "RUNNING") afterExtraction = budget.remainingProtectedHeadroom();
    if (step === "EVIDENCE_VERIFICATION" && status === "COMPLETED") afterReview = budget.remainingProtectedHeadroom();
  } });
  assert.deepEqual(actual.filter(({ routeAttempt, retry }) => !routeAttempt && !retry).map(({ batchId }) => batchId).sort(), planned.map(({ id }) => id).sort());
  assert.deepEqual(actual.filter(({ batchId }) => batchId === target.id).map(({ routeAttempt, retry }) => [routeAttempt, retry]), [[0, 0], [0, 1], [1, 0]]);
  assert.notEqual(reviewProvider, target.routes[1].provider);
  assert.deepEqual(afterExtraction, hold);
  assert.deepEqual(afterReview, { ...hold, VERIFICATION: { calls: plannedCount - 1, tokens: 149900 } });
  assert.equal(result.cognitive.budget.callsByStage.DOMAIN_ASSESSMENT, planned.length + 2);
  assert.deepEqual(result.cognitive.budget.executionAllowances.remainingProtectedHeadroom, {
    VERIFICATION: { calls: 0, tokens: 0 }, ADJUDICATION: { calls: 0, tokens: 0 }
  });
  assert.ok(result.cognitive.lockedFindings.some(({ controlIds }) => controlIds.includes("CTRL-B2")));
  const checkpointed = run.domainBatchProgress.flatMap(({ assessmentResults }) => assessmentResults.map(({ objectId }) => objectId));
  assert.deepEqual(checkpointed.sort(), plan.batches.flatMap(({ workItemIds }) => workItemIds).sort());
  assert.deepEqual(result.coverageMatrix.entries.filter(({ evidenceStatus }) => evidenceStatus === "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING")
    .map(({ objectId, status }) => { assert.equal(status, "UNKNOWN"); return objectId; }).sort(), unrouted.sort());
  const searchScopes = result.cognitive.coverage.itemSearchScopes;
  const reportedOutcomes = new Map(criterionOutcomeRows(result).map(({ objectId, outcome }) => [objectId, outcome]));
  assert.ok(searchScopes.length);
  assert.ok(searchScopes.every(({ scope, objectId }) => scope === "BOUNDED_EVIDENCE_BATCH"
    && reportedOutcomes.get(objectId) === "Searched in a bounded batch — no supported result retained"));
  assert.ok(unrouted.every((objectId) => reportedOutcomes.get(objectId) === "No local evidence binding for this item"));
  assert.equal(result.coverageMatrix.complete, false);
  assert.ok(result.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.equal(fetch.mock.callCount(), 0);
  t.diagnostic(`${planned.length} primary batches, ${unrouted.length} unbound work items, ${admission.adaptiveDomain.primaryReservedTokens} estimated extraction tokens; ${hold.VERIFICATION.calls} first verification and ${hold.ADJUDICATION.calls} potential adjudication calls held`);
});

test("adaptive execution retains earlier findings after a terminal batch failure without implying full coverage", async () => {
  const { run, ...fixtureOptions } = await landingFixture();
  const options = { ...fixtureOptions, adaptiveDomainBatching: true, maxDomainClaimsPerBatch: 1 };
  const plan = buildOfflineDomainExecutionPlan(run, options);
  const planned = plan.batches.filter(({ status }) => status === "PLANNED");
  const secondIndex = planned.findIndex((batch, index) => batch.domain === planned[index - 1]?.domain);
  assert.ok(secondIndex > 0, "the fixture includes multiple planned batches in a domain");
  const [first, failing] = planned.slice(secondIndex - 1, secondIndex + 1);
  const controlId = first.workItemIds.find((id) => id.startsWith("CTRL-"));
  const unit = run.packets.flatMap(({ sourceUnits }) => sourceUnits).find(({ evidenceKind, id }) => evidenceKind !== "DECLARATION" && first.sourceUnitIds.includes(id));
  assert.ok(controlId && unit);
  const protectedHeadroomByStage = { VERIFICATION: { calls: planned.length, tokens: 150000 }, ADJUDICATION: { calls: planned.length, tokens: 100000 } };
  const budget = new ModelBudget({ protectedHeadroomByStage });
  const dispatched = [];
  releaseLocalEvidenceForCognitiveExecution(run);
  const result = await executeCognitiveRun(run, { ...options, budget, transport: async ({ profile, prompt, schemaName }) => {
    let value;
    if (schemaName === "solution_model") value = { facts: [], contradictions: [], unknowns: [] };
    else if (/^domain_[a-f]_claims$/.test(schemaName)) {
      const [{ objectId }] = jsonSection(prompt, "ASSESSMENT_WORK_ITEMS", "SCOPED_CRITERIA");
      dispatched.push(objectId);
      if (objectId === failing.workItemIds[0]) throw Object.assign(new Error("Fixture domain providers unavailable"), { statusCode: 503, usage: { totalTokens: 100 } });
      value = { claims: objectId !== first.workItemIds[0] ? [] : [{ claimType: "CONTROL_SUPPORT", controlIds: [controlId], statement: "The fixture includes the cited implementation evidence.",
        sourceUnitIds: [unit.id], evidenceQuotes: [{ sourceUnitId: unit.id, quote: unit.content }], assessmentObjectIds: [], requirementIds: [], antiPatternIds: [], findingDefinitionIds: [],
        domains: [first.domain], severity: "MEDIUM", proposedAssuranceState: "IMPLEMENTED", proposedFindingState: null, absenceTest: null, limitations: ["Static fixture evidence only."] }] };
    } else if (schemaName === "claim_verification") value = fixtureVerification(jsonSection(prompt, "CANDIDATE_CLAIM", "SOURCE_PACKET"));
    else if (schemaName === "readiness_synthesis") value = { items: [] };
    else if (schemaName === "narrative_fact_check") value = { supported: true, itemResults: [] };
    else assert.fail(`Unexpected fixture request: ${schemaName}`);
    return { value, responseModel: profile.model, usage: { totalTokens: 100 } };
  } });
  assert.equal(dispatched.filter((id) => id === first.workItemIds[0]).length, 1);
  assert.equal(dispatched.filter((id) => id === failing.workItemIds[0]).length, failing.routes.length);
  assert.ok(result.cognitive.lockedFindings.some(({ controlIds }) => controlIds.includes(controlId)));
  assert.equal(result.coverageMatrix.domainStatus[first.domain], "PARTIAL");
  for (const id of failing.workItemIds) assert.equal(result.coverageMatrix.entries.find(({ objectId }) => objectId === id).status, "FAILED");
  const later = plan.batches.slice(plan.batches.indexOf(failing) + 1).filter(({ domain }) => domain === failing.domain);
  assert.ok(later.length, "a mid-domain failure must leave later work unassessed");
  for (const batch of later) {
    assert.ok(!dispatched.includes(batch.workItemIds[0]));
    for (const id of batch.workItemIds) assert.equal(result.coverageMatrix.entries.find(({ objectId }) => objectId === id).status, "UNKNOWN");
  }
  assert.deepEqual(run.domainBatchProgress.flatMap(({ assessmentResults }) => assessmentResults.map(({ objectId }) => objectId)).sort(),
    plan.batches.flatMap(({ workItemIds }) => workItemIds).sort());
  assert.ok(result.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.notEqual(result.recommendation.outcome, "READY_WITH_CONDITIONS");
});

test("adaptive admission rejects blocked batches or insufficient review capacity before transport", async () => {
  const { run, ...fixtureOptions } = await landingFixture();
  const options = { ...fixtureOptions, adaptiveDomainBatching: true, maxDomainClaimsPerBatch: 1 };
  const required = buildOfflineDomainExecutionPlan(run, options).feasibility;
  const protectedHeadroomByStage = { VERIFICATION: { calls: required.requiredPrimaryCalls - 1, tokens: 150000 }, ADJUDICATION: { calls: required.requiredPrimaryCalls, tokens: 100000 } };
  let calls = 0;
  const reject = (budgetOptions, matches) => assert.rejects(executeCognitiveRun(run, {
    ...options, budgets: budgetOptions, transport: async () => { calls += 1; assert.fail("Admission must precede transport"); }
  }), (error) => error.statusCode === 409 && error.failureCode === "COGNITIVE_PLAN_INFEASIBLE" && matches(error.feasibility));
  await reject({ protectedHeadroomByStage }, ({ violations }) => violations.some(({ stage, metric }) => stage === "VERIFICATION" && metric === "PROTECTED_REVIEW_CALLS"));
  protectedHeadroomByStage.VERIFICATION.calls += 1;
  await reject({ protectedHeadroomByStage, maxTokens: required.primaryTokens + 250000 }, ({ violations }) =>
    violations.some(({ stage, metric }) => stage === "RUN" && metric === "OPENING_DOMAIN_AND_PROTECTED_REVIEW_TOKENS"));
  run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers: ["OPENAI", "MOONSHOT"] })) }, run);
  await reject({ protectedHeadroomByStage }, ({ adaptiveDomain }) => adaptiveDomain.blockedPlanReasons.includes("DOMAIN_INDEPENDENT_ROUTE_UNAVAILABLE"));
  assert.equal(calls, 0);
  assert.equal(run.transmissionManifest?.length ?? 0, 0);
});

test("domain input target blocks at 8001 and does not block at 8000, independent of raised caps", () => {
  const sized = (tokens) => {
    const attempt = { estimatedInputTokens: tokens, reservedOutputTokens: 1 };
    return { status: "PLANNED", domain: "A", routes: [{ normal: attempt, repair: attempt }] };
  };
  const raised = new ModelBudget({ maxCalls: 500, maxTokens: 20_000_000, maxMs: 3_600_000,
    maxCallsByStage: { DOMAIN_ASSESSMENT: 500 }, maxTokensByStage: { DOMAIN_ASSESSMENT: 10_000_000 },
    maxMsByStage: { DOMAIN_ASSESSMENT: 3_600_000 } }).view();
  const atTarget = evaluateDomainFeasibility([sized(8_000)], raised);
  assert.equal(atTarget.p95InputTokens, 8_000);
  assert.equal(atTarget.limits.inputTarget, 8_000);
  assert.equal(atTarget.limits.inputHardLimit, 12_000);
  assert.equal(atTarget.limits.hardCalls, 500);
  assert.ok(!atTarget.issues.includes("DOMAIN_INPUT_TARGET_EXCEEDED"));
  const overTarget = evaluateDomainFeasibility([sized(8_001)], raised);
  assert.equal(overTarget.p95InputTokens, 8_001);
  assert.ok(overTarget.issues.includes("DOMAIN_INPUT_TARGET_EXCEEDED"));
  assert.ok(overTarget.maxInputTokens <= 12_000);
  assert.equal(new ModelBudget().view().maxCallsByStage.DOMAIN_ASSESSMENT, 48);
});

test("historical 62-call shape is infeasible before transport; tighter limits also fail closed", async () => {
  const { run, ...options } = await landingFixture();
  const plan = buildOfflineDomainExecutionPlan(run, options);
  const batch = plan.batches.find(({ status }) => status === "PLANNED");
  const historicalShape = Array.from({ length: 62 }, () => batch);
  const result = evaluateDomainFeasibility(historicalShape, new ModelBudget().view());
  assert.equal(result.requiredPrimaryCalls, 62);
  assert.equal(result.limits.hardCalls, 48);
  assert.ok(result.issues.includes("DOMAIN_CALL_LIMIT_EXCEEDED"));
  assert.equal(result.status, "DOES_NOT_FIT_DOMAIN_TARGETS");
  const tight = buildOfflineDomainExecutionPlan(run, { ...options, budget: new ModelBudget({ maxTokens: 25_000 }).view() });
  assert.ok(tight.feasibility.issues.includes("DOMAIN_TOKEN_LIMIT_EXCEEDED"));
  assert.equal(tight.feasibility.wholeRunValidated, false);
});

test("an oversized material evidence group is blocked, not trimmed to fit", async () => {
  const sources = Array.from({ length: 44 }, (_, index) => ({
    path: `src/warehouse-${index}.js`, mimeType: "application/javascript",
    content: `export function save(pool, input) { return pool.query('INSERT INTO audit_bucket_${index} VALUES ($1)', [input]); }`
  }));
  const { run, ...fixture } = await landingFixture(sources);
  const budget = new ModelBudget().view();
  const options = { ...fixture, maxDomainClaimsPerBatch: 1, budget };
  const plan = buildOfflineDomainExecutionPlan(run, options);
  const byPath = sourceUnitsByPath(run);
  const linked = sources.map(({ path }) => byPath.get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE").id);
  const batch = plan.batches.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  assert.equal(batch.status, "BLOCKED");
  assert.equal(batch.reason, "DOMAIN_REQUEST_TOO_LARGE");
  assert.ok(linked.every((id) => batch.sourceUnitIds.includes(id)));
  assert.ok(plan.feasibility.maxInputTokens > 12_000);
  assert.equal(plan.feasibility.status, "DOES_NOT_FIT_DOMAIN_TARGETS");
  const preview = buildBudgetReview(run, { ...options, limits: budgetReviewLimits(budget), maxExtraAttempts: 0 });
  const projected = preview.domainWork.domains.find(({ domain }) => domain === "B").batches.find(({ id }) => id === batch.id);
  assert.deepEqual(projected, {
    id: batch.id, status: "BLOCKED", reason: "DOMAIN_REQUEST_TOO_LARGE", workItemIds: batch.workItemIds,
    sourceUnitIds: batch.sourceUnitIds, primaryAttempt: null,
    maxRepairInputTokens: Math.max(...batch.routes.map(({ repair }) => repair.estimatedInputTokens))
  });
  assert.ok(preview.domainWork.omissions.some(({ sourceUnitId, reason }) => linked.includes(sourceUnitId) && reason === "IN_BLOCKED_BATCH"));
  assert.ok(preview.scenarios.every(({ status, offeredLimits }) => status === "BLOCKED" && offeredLimits === null));
  const expectedWorkPlanHash = domainExecutionWorkHash(plan);
  const retainedBlock = buildOfflinePartialDomainProposal(run, options, {
    expectedWorkPlanHash, deferredBatchIds: [plan.batches.find(({ status }) => status === "PLANNED").id]
  });
  assert.deepEqual(retainedBlock.batches.find(({ id }) => id === batch.id), batch);
  assert.ok(retainedBlock.feasibility.issues.includes("DOMAIN_REQUEST_TOO_LARGE"));
  assert.throws(() => buildOfflinePartialDomainProposal(run, options, { expectedWorkPlanHash, deferredBatchIds: [batch.id] }), /existing planned batches/);
  const forecast = buildOfflinePartialBudgetForecast(run, { ...options, limits: budgetReviewLimits(budget), maxExtraAttempts: 0 }, {
    expectedWorkPlanHash, deferredBatchIds: retainedBlock.deferredBatchIds
  });
  assert.ok(forecast.batchesBlocked.some(({ domain, reason }) => domain === "B" && reason === "DOMAIN_REQUEST_TOO_LARGE"));
  assert.ok(forecast.scenarios.every(({ status, candidateLimits }) => status === "BLOCKED" && candidateLimits === null));
});

test("lack of three authorized independent providers blocks batches without hiding evidence", async () => {
  const { run, ...options } = await landingFixture();
  run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers: ["OPENAI", "MOONSHOT"] })) }, run);
  const plan = buildOfflineDomainExecutionPlan(run, options);
  assert.ok(plan.feasibility.issues.includes("DOMAIN_INDEPENDENT_ROUTE_UNAVAILABLE"));
  assert.ok(plan.batches.some(({ status, sourceUnitIds }) => status === "BLOCKED" && sourceUnitIds.length));
  assert.ok(plan.omissions.some(({ reason }) => reason === "IN_BLOCKED_BATCH"));
  const { trial } = compareOfflineBroadHintReview(run, options);
  const retention = trial.batches.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  assert.equal(retention?.status, "BLOCKED");
  assert.equal(retention.reason, "DOMAIN_INDEPENDENT_ROUTE_UNAVAILABLE");
  assert.ok(retention.sourceUnitIds.length && !retention.routes.length);
  const wholeRun = buildOfflineWholeRunExecutionPlan(run, { ...options, workload: {
    candidateClaims: 0, ambiguousRouting: false, solutionFactVerification: false,
    estimates: { solutionUnderstanding: sampleEstimate }
  } });
  assert.deepEqual(wholeRun.primary.beforeClaimReview.missing, ["domainAssessment:BLOCKED_BATCHES"]);
  assert.equal(wholeRun.status, "DOES_NOT_FIT_MODELED_LIMITS");
  assert.throws(() => buildOfflineDomainExecutionPlan({ ...run, packets: run.packets.slice(1) }, options), /confirmed packet manifest/i);
});

const wholeRunOperations = ["solutionUnderstanding", "solutionFactVerification", "semanticRouting", "claimVerification", "targetedRescan",
  "claimVerificationRecheck", "claimAdjudication", "synthesis", "factCheck", "factCheckClaimReanalysis", "factCheckRepairedNarrative"];
const attempt = { estimatedInputTokens: 500, reservedOutputTokens: 1000, elapsedMs: 1000 };
const sampleEstimate = { primary: attempt, allEligibleAttempts: [attempt, { ...attempt, elapsedMs: 120000 }] };
const testWorkload = {
  candidateClaims: 1, ambiguousRouting: true, solutionFactVerification: true,
  estimates: Object.fromEntries(wholeRunOperations.map((operation) => [operation, sampleEstimate]))
};
const modeledLimits = {
  maxCallsByStage: {}, maxTokensByStage: {}, maxMsByStage: {}, maxCalls: 200, maxTokens: 10_000_000, maxMs: 20_000_000
};

test("Landing-style whole-run stress case cannot fit default time limits even without a downstream workload estimate", async (t) => {
  const { run, ...options } = await landingFixture();
  const plan = buildOfflineWholeRunExecutionPlan(run, options);
  assert.equal(plan.status, "DOES_NOT_FIT_MODELED_LIMITS");
  assert.equal(plan.authorizesExecution, false);
  assert.deepEqual(plan.domainIssues, []);
  assert.equal(plan.primary.stages.DOMAIN_ASSESSMENT.calls, 11);
  assert.equal(plan.primary.calls, 14); // Includes known bookend calls even though they lack size estimates.
  assert.equal(plan.contingency.stages.DOMAIN_ASSESSMENT.calls, 44);
  assert.ok(plan.contingency.violations.some(({ scope, metric, limit }) => scope === "RUN" && metric === "elapsedMs" && limit === 900000));
  assert.ok(plan.contingency.missing.includes("claimVerification:COUNT"));
  assert.equal(plan.independentReviewHeadroom.requiredByStage, null);
  assert.ok(plan.independentReviewHeadroom.missing.includes("claimVerification:COUNT"));
  t.diagnostic(`Domain alone in the timeout/repair/fallback stress case: ${plan.contingency.stages.DOMAIN_ASSESSMENT.elapsedMs / 1000}s vs 900s whole-run cap`);
});

async function replayLandingWholeRun(t, { reviewed = false, verificationDeadline = null } = {}) {
  const noFetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline test cannot fetch"); });
  const { run, ...fixture } = await landingFixture();
  const options = { ...fixture, adaptiveDomainBatching: true, maxDomainClaimsPerBatch: 1 };
  const defaultDomainPlan = buildOfflineDomainExecutionPlan(run, options);
  const planned = defaultDomainPlan.batches.filter(({ status }) => status === "PLANNED");
  const target = planned.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  const retryBatch = planned.find(({ id }) => id !== target.id);
  const byPath = sourceUnitsByPath(run);
  const units = ["src/session-store.js", "src/session-cleanup.js", "src/unbounded-store.js"].map((path) =>
    byPath.get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE"));
  const sourceUnitIds = units.map(({ id }) => id);
  const evidenceQuotes = units.map(({ id, content }) => ({ sourceUnitId: id, quote: content }));
  let time = 0;
  const baselineHold = Object.fromEntries(["VERIFICATION", "ADJUDICATION"].map((stage) =>
    [stage, { calls: planned.length, tokens: 16_000 * planned.length }]));
  let review;
  let scenario;
  let budget;
  if (reviewed) {
    t.mock.method(performance, "now", () => time);
    const defaults = new ModelBudget().view();
    const reviewOptions = { ...options, budget: defaults, maxExtraAttempts: 8 };
    const defaultPreview = buildBudgetReview(run, { ...reviewOptions, limits: budgetReviewLimits(defaults) });
    assert.deepEqual(defaultPreview.scenarios.map(({ status }) => status), ["BLOCKED", "BLOCKED", "BLOCKED"]);
    const [zeroExtra] = defaultPreview.scenarios;
    assert.deepEqual(zeroExtra.defaultShortfalls.map(({ scope, metric }) => [scope, metric]),
      ["RUN", "DOMAIN_ASSESSMENT", "VERIFICATION", "ADJUDICATION"].map((scope) => [scope, "elapsedMs"]));
    for (const { id, offeredLimits } of defaultPreview.scenarios) {
      assert.equal(offeredLimits, null, id);
      assert.throws(() => approvedBudgetScenario(defaultPreview, defaultPreview.previewHash, id), {
        statusCode: 409, failureCode: "COGNITIVE_PLAN_INFEASIBLE"
      });
    }
    assert.equal(noFetch.mock.callCount(), 0);
    if (!verificationDeadline) {
      const { requiredPrimaryCalls, primaryTokens, p95InputTokens, maxInputTokens } = defaultDomainPlan.feasibility;
      t.diagnostic(JSON.stringify({ fixture: "Landing", primaryDomain: { requiredPrimaryCalls, primaryTokens, p95InputTokens, maxInputTokens },
        defaultScenarios: defaultPreview.scenarios.map(({ id, extraAttempts, required, defaultShortfalls }) =>
          ({ id, extraAttempts, run: required.run, defaultShortfalls })) }));
    }
    const ceilings = budgetReviewLimits(defaults, {
      run: { elapsedMs: 1_350_000 },
      stages: { DOMAIN_ASSESSMENT: { elapsedMs: 1_150_000, tokens: 740_000 }, VERIFICATION: { elapsedMs: 1_200_000 },
        ADJUDICATION: { elapsedMs: 910_000, tokens: 270_000 }, FACT_CHECK: { calls: 5, tokens: 220_000 } }
    });
    review = buildBudgetReview(run, { ...reviewOptions, limits: ceilings });
    scenario = approvedBudgetScenario(review, review.previewHash, "HALF");
    assert.equal(scenario.status, "HIGHER_BUDGET_REQUIRED");
    assert.equal(review.scenarios.find(({ id }) => id === "MAXIMUM").status, "BLOCKED");
    budget = modelBudgetForReview(review, scenario);
    run.approvedBudget = { previewHash: review.previewHash, workPlanHash: review.workPlanHash, scenarioId: scenario.id,
      extraAttempts: scenario.extraAttempts, limits: scenario.offeredLimits };
  } else {
    budget = new ModelBudget({ now: () => time, maxAdditionalAttempts: 4, protectedHeadroomByStage: baselineHold });
  }
  const hold = budget.remainingProtectedHeadroom();
  const limits = budget.view();
  const domainPlan = buildOfflineDomainExecutionPlan(run, { ...options, budget: limits });
  const accepted = domainPlan.batches.filter(({ status }) => status === "PLANNED");
  assert.deepEqual(planned, accepted);
  assert.equal(domainPlan.feasibility.status, "DOMAIN_TARGETS_MET_OFFLINE");
  if (review) assert.equal(domainExecutionWorkHash(domainPlan), review.workPlanHash);
  releaseLocalEvidenceForCognitiveExecution(run);
  const sent = []; const measuredOperations = {};
  const attempts = [];
  const reviewTimeLeftMs = 5_000;
  let peakDomainInFlight = 0;
  let afterExtraction;
  let afterReview;
  let reviewWindowMs;
  const result = await executeCognitiveRun(run, { ...options, budget, expectedWorkPlanHash: review?.workPlanHash, onCheckpoint: ({ step, status }) => {
    if (step === "EVIDENCE_VERIFICATION" && status === "RUNNING") {
      afterExtraction = budget.remainingProtectedHeadroom();
      if (verificationDeadline) {
        const earlyVerification = attempts.find(({ schemaName }) => schemaName === "solution_fact_verification");
        const deadlineAt = verificationDeadline === "RUN_BUDGET" ? limits.maxMs
          : earlyVerification.startMs + limits.maxMsByStage.VERIFICATION;
        // Simulate elapsed work before claim review with the approved clocks still running.
        assert.ok(deadlineAt - reviewTimeLeftMs > time);
        time = deadlineAt - reviewTimeLeftMs;
      }
      reviewWindowMs = limits.maxMs - budget.view().elapsedMs;
    }
    if (step === "EVIDENCE_VERIFICATION" && ["PARTIAL", "COMPLETED"].includes(status)) afterReview = budget.remainingProtectedHeadroom();
  }, transport: (request) => {
    const { profile, prompt, schemaName, schema, routeAttempt, retry } = request;
    const { stage } = run.transmissionManifest.at(-1);
    const snapshot = budget.view();
    const latencyMs = 1000;
    attempts.push({ role: profile.role, schemaName, startMs: time, finishMs: time + latencyMs, inFlightTokens: snapshot.inFlightTokens,
      stageInFlightTokens: snapshot.inFlightTokensByStage[profile.role] });
    time += latencyMs;
    let value;
    if (/^domain_[a-f]_claims$/.test(schemaName)) {
      const workItemIds = jsonSection(prompt, "ASSESSMENT_WORK_ITEMS", "SCOPED_CRITERIA").map(({ objectId }) => objectId);
      const batch = accepted.find((item) => item.workItemIds[0] === workItemIds[0]);
      assert.deepEqual(workItemIds, batch.workItemIds);
      assert.deepEqual([...prompt.matchAll(/^SOURCE_UNIT (\S+)/gm)].map(([, id]) => id).sort(), batch.sourceUnitIds);
      const route = batch.routes[routeAttempt];
      assert.equal(profile.id, route.profileId);
      assert.equal(sha256(JSON.stringify(serializeProviderRequest(profile, prompt, schemaName, schema).body)), (retry ? route.repair : route.normal).bodyHash);
      const reserved = snapshot.inFlightTokensByStage.DOMAIN_ASSESSMENT;
      peakDomainInFlight = Math.max(peakDomainInFlight, reserved);
      assert.ok(snapshot.tokens + snapshot.inFlightTokens + hold.VERIFICATION.tokens + hold.ADJUDICATION.tokens <= limits.maxTokens);
      assert.deepEqual(budget.remainingProtectedHeadroom(), hold);
      sent.push({ batchId: batch.id, routeAttempt, retry });
      if (batch.id === retryBatch.id && !routeAttempt) {
        if (!retry) return { value: {}, responseModel: profile.model, usage: { inputTokens: 25 } };
        throw Object.assign(new Error("Synthetic extraction failure"), { statusCode: 503, usage: { totalTokens: 100 } });
      }
      value = { claims: batch.id !== target.id ? [] : [{ claimType: "CONTROL_SUPPORT", controlIds: ["CTRL-B2"],
        statement: "The submitted implementation records retention cleanup and a distinct transcript store.", sourceUnitIds, evidenceQuotes,
        assessmentObjectIds: [], requirementIds: [], antiPatternIds: [], findingDefinitionIds: [], domains: ["B"],
        severity: "HIGH", proposedAssuranceState: "IMPLEMENTED", proposedFindingState: null, absenceTest: null, limitations: ["Static evidence only."] }] };
    } else {
      const size = renderProviderAttempt({ ...request, preserveEvidence: true }).size;
      measuredOperations[stage] = { ...size, elapsedMs: latencyMs };
      if (schemaName === "solution_model") value = { facts: verificationDeadline === "RUN_BUDGET" ? [] : [{ factClass: "OBSERVED", category: "architecture",
        statement: "A session cleanup function is present in the submitted implementation.", sourceUnitIds: [units[1].id], evidenceQuotes: [evidenceQuotes[1]] }], contradictions: [], unknowns: [] };
      else if (schemaName === "solution_fact_verification") value = { factResults: jsonSection(prompt, "SOLUTION_FACT_CANDIDATES", "SOURCE_PACKET").map((fact) => ({
        factId: fact.id, status: "SUPPORTED", rationale: "The quoted implementation summary identifies the cleanup function.", checkedSourceUnitIds: fact.sourceUnitIds, conflictingSourceUnitIds: []
      })) };
      else if (schemaName === "targeted_rescan") value = { claims: [] };
      else if (schemaName === "claim_verification" || schemaName === "claim_adjudication") {
        value = fixtureVerification(jsonSection(prompt, "CANDIDATE_CLAIM", schemaName === "claim_adjudication" ? "VERIFICATIONS" : "SOURCE_PACKET"));
        if (schemaName === "claim_verification") value = { ...value, status: "PARTIAL", rationale: "Independent adjudication is needed for the limited implementation statement." };
      } else if (schemaName === "readiness_synthesis" && verificationDeadline) value = { items: [] };
      else if (schemaName === "readiness_synthesis") {
        const [finding] = jsonSection(prompt + "\n", "LOCKED_DECISION_DATA", "END_LOCKED_DECISION_DATA").lockedFindings;
        value = { items: [{ id: "fixture-publication", section: "DOMAIN_NARRATIVE", domain: "B", authority: null,
          text: "The supplied implementation records a session cleanup function.", findingIds: [finding.id], controlIds: ["CTRL-B2"],
          gateIds: [], evidenceIds: [], actionIds: [] }] };
      } else if (schemaName === "narrative_fact_check") value = { supported: true,
        itemResults: jsonSection(prompt, "SYNTHESIS", "LOCKED_FINDINGS").items.filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC").map(({ id }) => ({
          itemId: id, status: "SUPPORTED", rationale: "The statement stays within the cited implementation evidence.", correctedText: "",
          issueType: null, affectedFindingIds: [], affectedActionIds: []
        })) };
      else assert.fail(`Unexpected fixture request: ${schemaName}`);
    }
    return { value, responseModel: profile.model, usage: { totalTokens: 100 } };
  } });
  assert.deepEqual(sent.filter(({ routeAttempt, retry }) => !routeAttempt && !retry).map(({ batchId }) => batchId).sort(), accepted.map(({ id }) => id).sort());
  assert.deepEqual(sent.filter(({ batchId }) => batchId === retryBatch.id).map(({ routeAttempt, retry }) => [routeAttempt, retry]), [[0, 0], [0, 1], [1, 0]]);
  assert.deepEqual(afterExtraction, hold);
  assert.equal(noFetch.mock.callCount(), 0);
  const { cognitive } = result;
  if (verificationDeadline) {
    const runLimited = verificationDeadline === "RUN_BUDGET";
    const branches = cognitive.coverage.verificationTelemetry.branches;
    assert.equal(branches.SOLUTION_FACT_VERIFICATION.status, runLimited ? "SKIPPED" : "COMPLETED");
    assert.equal(cognitive.solutionModel.verifiedFacts.filter(({ status }) => status === "VERIFIED").length, runLimited ? 0 : 1);
    assert.deepEqual(afterReview.VERIFICATION, hold.VERIFICATION);
    assert.deepEqual(afterReview.ADJUDICATION, hold.ADJUDICATION);
    assert.equal(cognitive.claimLedger.length, 1);
    const [claim] = cognitive.claimLedger;
    assert.ok(cognitive.coverage.failedStages.includes(`CROSS_PROVIDER_VERIFICATION:${claim.id}`));
    const verification = cognitive.verificationRecords.find(({ attempt }) => attempt === "PRIMARY");
    assert.equal(verification.status, "NOT_VERIFIABLE");
    assert.match(verification.rationale, /COGNITIVE_PROTECTED_HEADROOM/);
    assert.ok(cognitive.unresolvedClaims.some(({ claimId }) => claimId === claim.id));
    assert.equal(cognitive.lockedFindings.length, 0);
    assert.ok(cognitive.narrative.items.every(({ supportStatus }) => supportStatus !== "FACT_CHECKED"));
    assert.equal(result.recommendation.outcome, "HUMAN_REVIEW_REQUIRED");
    assert.equal(cognitive.publicationGate.status, "REPORT_WITHHELD");
    assert.equal(cognitive.budget.executionAllowances.additionalAttempts, 2);
    assert.equal(cognitive.budget.inFlightTokens, 0);
    const reviewAttempts = cognitive.modelExecutionTrace.filter(({ schemaName }) => schemaName === "claim_verification");
    assert.equal(reviewAttempts.length, 0);
    assert.deepEqual(branches.EVIDENCE_VERIFICATION, { status: "FAILED", skipReason: null, completedChecks: 0, failedChecks: 1,
      failedBeforeTransport: 1, providerAttempts: 0, failedProviderAttempts: 0, attemptsWithUsage: 0, attemptsWithTotalTokens: 0, usageAvailability: "NOT_ATTEMPTED" });
    assert.ok(!attempts.some(({ schemaName }) => ["targeted_rescan", "claim_adjudication", "narrative_fact_check"].includes(schemaName)));
    assert.ok(attempts.some(({ schemaName }) => schemaName === "readiness_synthesis"));
    t.diagnostic(JSON.stringify({ fixture: "Landing", constraint: verificationDeadline, approvedRunMs: limits.maxMs,
      approvedVerificationStageMs: limits.maxMsByStage.VERIFICATION, reviewWindowMs, constrainedClockTimeLeftMs: reviewTimeLeftMs,
      protectedCalls: { verification: hold.VERIFICATION.calls, adjudication: hold.ADJUDICATION.calls },
      recoveryAttemptsRemaining: scenario.extraAttempts - cognitive.budget.executionAllowances.additionalAttempts,
      failureCode: "COGNITIVE_PROTECTED_HEADROOM", claimStatus: verification.status, readiness: result.recommendation.outcome,
      publication: cognitive.publicationGate.status }));
    return;
  }
  assert.equal(afterReview.VERIFICATION.calls, hold.VERIFICATION.calls - 1);
  assert.equal(afterReview.ADJUDICATION.calls, hold.ADJUDICATION.calls - 1);
  assert.equal(cognitive.solutionModel.verifiedFacts.filter(({ status }) => status === "VERIFIED").length, 1);
  const [claim] = cognitive.claimLedger;
  assert.equal(cognitive.claimLedger.length, 1);
  const primary = cognitive.verificationRecords.find(({ attempt }) => attempt === "PRIMARY");
  const adjudication = cognitive.verificationRecords.find(({ attempt }) => attempt === "ADJUDICATION");
  assert.equal(new Set([claim.extractor.provider, primary.verifierProvider, adjudication.verifierProvider]).size, 3);
  assert.deepEqual(cognitive.lockedFindings[0].sourceUnitIds, sourceUnitIds);
  assert.ok(cognitive.lockedFindings[0].evidenceLinks.every(({ locallyVerified }) => locallyVerified));
  assert.ok(cognitive.narrative.items.some(({ supportStatus }) => supportStatus === "FACT_CHECKED"));
  assert.equal(cognitive.budget.calls, accepted.length + 10);
  assert.equal(cognitive.budget.executionAllowances.additionalAttempts, reviewed ? 2 : 4);
  assert.equal(cognitive.budget.unknownUsageAttempts, 1);
  assert.equal(cognitive.budget.reportedTokens, (cognitive.budget.calls - 1) * 100);
  assert.equal(cognitive.budget.tokens, cognitive.budget.reportedTokens + cognitive.budget.estimatedTokensCharged);
  assert.equal(cognitive.budget.inFlightTokens, 0);
  assert.ok(peakDomainInFlight > Math.max(...accepted.map(({ routes }) => routes[0].normal.estimatedInputTokens + routes[0].normal.reservedOutputTokens)));
  const reviewTraces = cognitive.modelExecutionTrace.filter(({ schemaName }) => ["claim_verification", "claim_adjudication", "targeted_rescan"].includes(schemaName));
  assert.ok(reviewWindowMs >= reviewTraces.reduce((total, { parameters }) => total + parameters.timeoutMs, 0));
  assert.deepEqual(Object.values(measuredOperations).map(({ elapsedMs: _elapsedMs, ...size }) => size), cognitive.modelExecutionTrace
    .filter(({ schemaName }) => !/^domain_[a-f]_claims$/.test(schemaName)).map(({ requestSize }) => requestSize));

  if (review) {
    assert.deepEqual(cognitive.budget.reviewed, run.approvedBudget);
    assert.equal(cognitive.budget.maxMs, scenario.offeredLimits.run.elapsedMs);
    assert.equal(cognitive.budget.executionAllowances.maxAdditionalAttempts, scenario.extraAttempts);
    const summarize = (observed, inFlightKey) => {
      const schemas = new Set(observed.map(({ schemaName }) => schemaName));
      const traces = cognitive.modelExecutionTrace.filter(({ schemaName }) => schemas.has(schemaName));
      assert.equal(traces.length, observed.length);
      return {
        calls: traces.length,
        tokens: traces.reduce((sum, { requestSize }) => sum + requestSize.estimatedInputTokens + requestSize.reservedOutputTokens, 0),
        elapsedMs: observed.at(-1).finishMs - observed[0].startMs,
        peakInFlightTokens: Math.max(...observed.map((attempt) => attempt[inFlightKey])),
        missingTotalUsage: traces.filter(({ usage }) => usage?.totalTokens == null).length
      };
    };
    const observed = summarize(attempts, "inFlightTokens");
    const byStage = Object.fromEntries(Object.keys(scenario.required.stages).map((role) =>
      [role, summarize(attempts.filter((attempt) => attempt.role === role), "stageInFlightTokens")]));
    assert.equal(observed.calls, cognitive.budget.calls);
    assert.equal(observed.elapsedMs, cognitive.budget.elapsedMs);
    assert.equal(observed.missingTotalUsage, cognitive.budget.unknownUsageAttempts);
    for (const [role, actual] of Object.entries(byStage)) assert.equal(actual.calls, cognitive.budget.callsByStage[role]);
    for (const [scope, actual, forecast] of [["RUN", observed, scenario.required.run],
      ...Object.entries(byStage).map(([role, actual]) => [role, actual, scenario.required.stages[role]])]) {
      for (const metric of ["calls", "tokens", "elapsedMs"]) {
        assert.ok(actual[metric] <= forecast[metric], `${scope} ${metric}: used ${actual[metric]}, forecast ${forecast[metric]}`);
      }
    }
    t.diagnostic(JSON.stringify({ fixture: "Landing", scenario: scenario.id, forecast: scenario.required,
      defaultShortfalls: scenario.defaultShortfalls, observed, byStage, reportedTokens: cognitive.budget.reportedTokens,
      estimatedTokensCharged: cognitive.budget.estimatedTokensCharged, reviewWindowMs, additionalAttempts: cognitive.budget.executionAllowances.additionalAttempts }));
    return;
  }

  // Use observed non-domain request sizes as samples. Other eligible attempts and response shapes remain unknown.
  const stages = { solutionUnderstanding: "SOLUTION_UNDERSTANDING", solutionFactVerification: "SOLUTION_FACT_VERIFICATION",
    targetedRescan: "TARGETED_RESCAN", claimVerificationRecheck: "EVIDENCE_VERIFICATION_RECHECK", claimAdjudication: "ADJUDICATION",
    synthesis: "CONTROLLED_SYNTHESIS", factCheck: "FINAL_FACT_CHECK" };
  const estimates = Object.fromEntries(Object.entries(stages).map(([operation, stage]) => [operation, { primary: measuredOperations[stage] }]));
  const estimate = buildOfflineWholeRunExecutionPlan(run, { ...options, budget: limits, workload: {
    maxDomainClaimsPerBatch: options.maxDomainClaimsPerBatch, ambiguousRouting: false, solutionFactVerification: true, estimates,
    claimVerificationSamples: { claims: [claim], primaryElapsedMs: 1000, contingencyAttemptElapsedMs: 120000 }
  } });
  assert.equal(estimate.domainPlanHash, domainPlan.manifestHash);
  assert.equal(run.trace.find(({ stage, adaptivePlanHash }) => stage === "PACKET_ROUTING" && adaptivePlanHash).adaptivePlanHash, estimate.domainPlanHash);
  assert.deepEqual(estimate.primary.missing, []);
  assert.deepEqual(estimate.primary.beforeClaimReview.violations, []);
  for (const [stage, capacity] of Object.entries(estimate.independentReviewHeadroom.requiredByStage)) {
    assert.equal(capacity.calls, hold[stage].calls);
    assert.ok(capacity.tokens <= hold[stage].tokens);
  }
  assert.equal(estimate.status, "DOES_NOT_FIT_MODELED_LIMITS");
  assert.ok(estimate.contingency.violations.some(({ scope, metric }) => scope === "DOMAIN_ASSESSMENT" && metric === "tokens"));
  assert.ok(estimate.contingency.missing.includes("factCheckClaimReanalysis:ATTEMPTS"));
  const { configuredAttemptTimeoutMs, domainConcurrency } = domainPlan.feasibility;
  const extractionStressMs = domainScheduleMs(accepted, domainConcurrency, ({ routes }) => routes.length * 2 * configuredAttemptTimeoutMs);
  assert.ok(extractionStressMs > limits.maxMs);
  t.diagnostic(JSON.stringify({ fixture: "Landing", domainPlan: domainPlan.feasibility, boundedReplay: {
    calls: cognitive.budget.calls, callsByStage: cognitive.budget.callsByStage, reportedTokens: cognitive.budget.reportedTokens,
    estimatedTokensCharged: cognitive.budget.estimatedTokensCharged, peakDomainInFlight, elapsedMs: cognitive.budget.elapsedMs, hold,
    measuredOperations, reviewWindowMs
  }, extractionStressMs, estimate }));
}

test("Landing-style whole-run replay reconciles planned batches with independent review and publication", (t) => replayLandingWholeRun(t));
test("Landing-style reviewed budget replays independent review and publication with a bounded repair and fallback", (t) => replayLandingWholeRun(t, { reviewed: true }));
for (const verificationDeadline of ["RUN_BUDGET", "STAGE_BUDGET"]) {
  test(`Landing-style reviewed verification fails before transport when the ${verificationDeadline} clock loses its protected window`,
    (t) => replayLandingWholeRun(t, { reviewed: true, verificationDeadline }));
}

const disputeStages = ["EVIDENCE_VERIFICATION", "TARGETED_RESCAN", "EVIDENCE_VERIFICATION_RECHECK", "ADJUDICATION"];
const secondPrimaryTimeoutMs = 250_000;
const recordedReviewStep = { EVIDENCE_VERIFICATION: "PRIMARY", EVIDENCE_VERIFICATION_RECHECK: "TARGETED_RESCAN", ADJUDICATION: "ADJUDICATION" };

function retimeDisputeReplay(attempts) {
  let time = 0;
  return attempts.map((attempt) => {
    const startMs = time;
    time += attempt.finishMs - attempt.startMs;
    return { ...attempt, startMs, finishMs: time };
  });
}

function disputeFindingsAt({ cognitive, knowledge, sourceUnits }, order, cutoffMs) {
  return cognitive.claimLedger.flatMap((claim) => {
    const records = cognitive.verificationRecords.filter(({ claimId }) => claimId === claim.id);
    const history = order.filter(({ stage, reviewClaim, finishMs }) => recordedReviewStep[stage] && reviewClaim?.id === claim.id && finishMs <= cutoffMs)
      .map(({ stage }) => records.find(({ attempt }) => attempt === recordedReviewStep[stage]));
    const adjudicated = createAdjudicatedClaim(claim, history, sourceUnits, knowledge);
    const { finding } = lockAdjudicatedClaim(claim, adjudicated, sourceUnits);
    return finding ? [finding] : [];
  });
}

async function replayInterleavedDisputes(t, { timeoutSecondClaim = false } = {}) {
  const noFetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline replay cannot fetch"); });
  const obligation = "A monitoring review is required for the assessed solution.";
  // The full Landing set puts this declaration over the input target. These tests prove dispute timing, not request size.
  const { run, knowledge: snapshot, policy } = await landingFixture([
    { path: "governance/governance-review.md", mimeType: "text/markdown", content: obligation }
  ], { omitPaths: ["src/session-store.js", "src/unbounded-store.js"] });
  // Limit the fixture to two real criterion families so both planned claims are exercised.
  const inFixture = ({ id }) => /-(?:B2|F5)$/.test(id);
  const selected = { controls: snapshot.controls.filter(inFixture), requirements: snapshot.requirements.filter(inFixture),
    antipatterns: snapshot.antipatterns.filter(inFixture) };
  const knowledge = { ...snapshot, ...selected, manifestHash: sha256({ parent: snapshot.manifestHash, ...selected }) };
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const options = { knowledge, policy, maxDomainClaimsPerBatch: 1, domainConcurrency: 1, adaptiveDomainBatching: true };
  const defaults = new ModelBudget().view();
  const preview = buildBudgetReview(run, { ...options, budget: defaults, limits: budgetReviewLimits(defaults), maxExtraAttempts: 0 });
  const sized = buildOfflineDomainExecutionPlan(run, { ...options, budget: defaults });
  assert.ok(sized.feasibility.p95InputTokens <= sized.feasibility.limits.inputTarget);
  assert.equal(preview.claimBound, 2);
  const { previewHash, workPlanHash, domainWork, ...priorPreview } = structuredClone(preview);
  for (const { required } of priorPreview.scenarios) {
    required.stages.DOMAIN_ASSESSMENT.elapsedMs = 160_000;
    required.stages.VERIFICATION.elapsedMs = 220_000;
    required.stages.ADJUDICATION.elapsedMs = 40_000;
  }
  assert.throws(() => approvedBudgetScenario(preview, sha256(priorPreview), "NONE"), { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
  const chosen = approvedBudgetScenario(preview, preview.previewHash, "NONE");
  assert.equal(chosen.status, "FITS_DEFAULT");
  const budget = modelBudgetForReview(preview, chosen);
  const plan = buildOfflineDomainExecutionPlan(run, { ...options, budget: budget.view() });
  assert.equal(domainExecutionWorkHash(plan), preview.workPlanHash);
  run.approvedBudget = { previewHash: preview.previewHash, workPlanHash: preview.workPlanHash, scenarioId: chosen.id,
    extraAttempts: chosen.extraAttempts, limits: chosen.offeredLimits };
  const unitsByPath = sourceUnitsByPath(run);
  const cleanup = unitsByPath.get("src/session-cleanup.js").find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE");
  const monitoring = unitsByPath.get("governance/governance-review.md").find(({ evidenceKind, content }) =>
    evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT" && JSON.parse(content).sanitizedExcerpt.includes(obligation));
  assert.equal(monitoring.assuranceCeiling, "DECLARED");
  const claimsByDomain = {
    B: { controlId: "CTRL-B2", statement: "The implementation records expiry-based session record cleanup.", unit: cleanup },
    F: { controlId: "CTRL-F5", statement: obligation, unit: monitoring }
  };
  const batches = plan.batches.filter(({ status }) => status === "PLANNED");
  assert.equal(batches.length, 2);
  for (const { controlId, unit } of Object.values(claimsByDomain)) {
    assert.ok(batches.some(({ workItemIds, sourceUnitIds }) => workItemIds.includes(controlId) && sourceUnitIds.includes(unit.id)));
  }
  releaseLocalEvidenceForCognitiveExecution(run);

  const timings = { SOLUTION_UNDERSTANDING: 45_000, SOLUTION_FACT_VERIFICATION: 30_000,
    EVIDENCE_VERIFICATION: 15_000, TARGETED_RESCAN: 20_000, EVIDENCE_VERIFICATION_RECHECK: 15_000, ADJUDICATION: 20_000,
    CONTROLLED_SYNTHESIS: 45_000, FINAL_FACT_CHECK: 45_000 };
  const timeline = [];
  const result = await executeCognitiveRun(run, { ...options, budget, expectedWorkPlanHash: preview.workPlanHash,
    transport: ({ profile, schemaName, prompt, retry, routeAttempt }) => {
      assert.equal(retry + routeAttempt, 0);
      const { stage } = run.transmissionManifest.at(-1);
      const domain = /^DOMAIN_([A-F])$/.exec(stage)?.[1];
      const elapsedMs = domain ? 45_000 : timings[stage];
      assert.ok(elapsedMs, `Unexpected fixture stage ${stage}`);
      const adjudicating = schemaName === "claim_adjudication";
      const reviewClaim = schemaName === "targeted_rescan" ? jsonSection(prompt, "ORIGINAL_CLAIM", "VERIFIER_FEEDBACK")
        : disputeStages.includes(stage) ? jsonSection(prompt, "CANDIDATE_CLAIM", adjudicating ? "VERIFICATIONS" : "SOURCE_PACKET") : null;
      timeline.push({ stage, role: profile.role, provider: profile.provider, reviewClaim, startMs: time, finishMs: time + elapsedMs });
      time += elapsedMs;
      if (timeoutSecondClaim && stage === "EVIDENCE_VERIFICATION" && reviewClaim.controlIds.includes("CTRL-F5")) {
        throw new DOMException("Injected verification timeout", "TimeoutError");
      }
      let value;
      if (domain) {
        const { controlId, statement, unit } = claimsByDomain[domain];
        value = { claims: [{ claimType: "CONTROL_SUPPORT", statement, sourceUnitIds: [unit.id], evidenceQuotes: [{ sourceUnitId: unit.id, quote: unit.content }],
          controlIds: [controlId], domains: [domain], assessmentObjectIds: [], requirementIds: [], antiPatternIds: [], findingDefinitionIds: [],
          severity: "HIGH", proposedAssuranceState: unit.assuranceCeiling, proposedFindingState: null, absenceTest: null, limitations: ["Static evidence only."] }] };
      } else if (schemaName === "solution_model") {
        value = { facts: [{ factClass: "OBSERVED", category: "architecture", statement: claimsByDomain.B.statement,
          sourceUnitIds: [cleanup.id], evidenceQuotes: [{ sourceUnitId: cleanup.id, quote: cleanup.content }] }], contradictions: [], unknowns: [] };
      } else if (schemaName === "solution_fact_verification") {
        value = { factResults: jsonSection(prompt, "SOLUTION_FACT_CANDIDATES", "SOURCE_PACKET").map(({ id, sourceUnitIds }) => ({
          factId: id, status: "SUPPORTED", rationale: "The implementation summary identifies the cleanup function.",
          checkedSourceUnitIds: sourceUnitIds, conflictingSourceUnitIds: []
        })) };
      } else if (schemaName === "targeted_rescan") value = { claims: [] };
      else if (schemaName === "claim_verification" || schemaName === "claim_adjudication") {
        value = { ...fixtureVerification(reviewClaim), acceptedAssuranceState: reviewClaim.proposedAssuranceState,
          status: adjudicating ? "SUPPORTED" : "PARTIAL", rationale: adjudicating ? "The bounded evidence supports the statement." : "Independent adjudication is required." };
      } else if (schemaName === "readiness_synthesis") {
        const { lockedFindings } = jsonSection(prompt + "\n", "LOCKED_DECISION_DATA", "END_LOCKED_DECISION_DATA");
        value = { items: lockedFindings.map(({ id, domains: [itemDomain], controlIds }) => ({
          id: `fixture-dispute-${itemDomain}`, section: "DOMAIN_NARRATIVE", domain: itemDomain, text: claimsByDomain[itemDomain].statement,
          findingIds: [id], controlIds, gateIds: [], evidenceIds: [], actionIds: [], authority: null
        })) };
      } else {
        assert.equal(schemaName, "narrative_fact_check");
        value = { supported: true, itemResults: jsonSection(prompt, "SYNTHESIS", "LOCKED_FINDINGS").items
          .filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC").map(({ id }) => ({
            itemId: id, status: "SUPPORTED", rationale: "The narrative retains the scoped evidence.", correctedText: "", issueType: null,
            affectedFindingIds: [], affectedActionIds: []
          })) };
      }
      return { value, responseModel: profile.model, usage: { totalTokens: 100 } };
    } });
  const { cognitive } = result;
  assert.deepEqual(timeline.map(({ stage }) => stage), ["SOLUTION_UNDERSTANDING", "SOLUTION_FACT_VERIFICATION", "DOMAIN_B", "DOMAIN_F",
    ...disputeStages, ...(timeoutSecondClaim ? disputeStages.slice(0, 1) : disputeStages), "CONTROLLED_SYNTHESIS", "FINAL_FACT_CHECK"]);
  assert.equal(cognitive.claimLedger.length, preview.claimBound);
  assert.ok(cognitive.lockedFindings.every(({ evidenceLinks }) => evidenceLinks.every(({ locallyVerified }) => locallyVerified)));
  assert.ok(cognitive.transmissionManifest.every(({ containsRawEvidence }) => !containsRawEvidence));
  assert.equal(noFetch.mock.callCount(), 0);
  assert.equal(cognitive.budget.executionAllowances.additionalAttempts, 0);
  return { cognitive, timeline, chosen, knowledge, sourceUnits: [...unitsByPath.values()].flat() };
}

test("reviewed budget replay measures elapsed stage spans for two interleaved disputes", async (t) => {
  const replay = await replayInterleavedDisputes(t);
  const { cognitive, timeline, chosen } = replay;
  for (const claim of cognitive.claimLedger) {
    const records = cognitive.verificationRecords.filter(({ claimId }) => claimId === claim.id);
    assert.deepEqual(records.map(({ attempt, status }) => [attempt, status]),
      [["PRIMARY", "PARTIAL"], ["TARGETED_RESCAN", "PARTIAL"], ["ADJUDICATION", "SUPPORTED"]]);
    assert.equal(new Set([claim.extractor.provider, records[0].verifierProvider, records[2].verifierProvider]).size, 3);
  }
  assert.equal(cognitive.lockedFindings.length, 2);
  assert.equal(cognitive.narrative.items.filter(({ supportStatus }) => supportStatus === "FACT_CHECKED").length, 2);

  assert.equal(cognitive.budget.calls, chosen.required.run.calls);
  assert.equal(cognitive.budget.elapsedMs, chosen.required.run.elapsedMs);
  const stageSpans = Object.fromEntries(Object.entries(chosen.required.stages).map(([role, forecast]) => {
    const attempts = timeline.filter((attempt) => attempt.role === role);
    assert.equal(attempts.length, forecast.calls);
    assert.equal(attempts.length, cognitive.budget.callsByStage[role]);
    const observedMs = attempts.at(-1).finishMs - attempts[0].startMs;
    return [role, { forecastMs: forecast.elapsedMs, observedMs, differenceMs: observedMs - forecast.elapsedMs }];
  }));
  assert.ok(Object.values(stageSpans).every(({ differenceMs }) => differenceMs === 0));

  // Regroup the captured attempts offline, preserving each claim's sequence and original responses.
  const review = timeline.filter(({ reviewClaim }) => reviewClaim);
  const firstReview = timeline.indexOf(review[0]);
  const grouped = retimeDisputeReplay([...timeline.slice(0, firstReview),
    ...disputeStages.flatMap((step) => review.filter(({ stage }) => stage === step)),
    ...timeline.slice(firstReview + review.length)]);
  const time = grouped.at(-1).finishMs;
  for (const claim of cognitive.claimLedger) {
    const steps = grouped.filter(({ reviewClaim }) => reviewClaim?.id === claim.id);
    assert.deepEqual(steps.map(({ stage }) => stage), disputeStages);
    for (const { reviewClaim } of steps) {
      assert.deepEqual(reviewClaim.sourceUnitIds, claim.sourceUnitIds);
      assert.deepEqual(reviewClaim.evidenceQuotes, claim.evidenceQuotes);
    }
    assert.equal(new Set([claim.extractor.provider, steps[2].provider, steps[3].provider]).size, 3);
  }

  const groupedSpansMs = Object.fromEntries(Object.keys(stageSpans).map((role) => {
    const attempts = grouped.filter((attempt) => attempt.role === role);
    return [role, attempts.at(-1).finishMs - attempts[0].startMs];
  }));
  assert.deepEqual(groupedSpansMs, { SOLUTION_UNDERSTANDING: 45_000, DOMAIN_ASSESSMENT: 160_000,
    VERIFICATION: 220_000, ADJUDICATION: 40_000, SYNTHESIS: 45_000, FACT_CHECK: 45_000 });
  assert.equal(time, cognitive.budget.elapsedMs);
  assert.equal(grouped.length, cognitive.budget.calls);

  assert.deepEqual(disputeFindingsAt(replay, grouped, time), cognitive.lockedFindings);
  assert.equal(timeline.find(({ stage }) => stage === "ADJUDICATION").finishMs, 235_000);
  assert.equal(grouped.find(({ stage }) => stage === "ADJUDICATION").finishMs, 285_000);
  assert.deepEqual(disputeFindingsAt(replay, timeline, secondPrimaryTimeoutMs).map(({ controlIds }) => controlIds), [["CTRL-B2"]]);
  assert.deepEqual(disputeFindingsAt(replay, grouped, secondPrimaryTimeoutMs), []);

  const groupedReview = grouped.filter(({ reviewClaim }) => reviewClaim);
  const afterSecondPrimaryMs = groupedReview[1].finishMs;
  const remainingMs = groupedReview.at(-1).finishMs - afterSecondPrimaryMs;
  const serialOneClaimHoldMs = remainingClaimReviewTime(1, "PRIMARY").runMs;
  assert.equal(remainingMs, 110_000);
  assert.equal(serialOneClaimHoldMs, 55_000);
  t.diagnostic(JSON.stringify({ calls: cognitive.budget.calls, runMs: cognitive.budget.elapsedMs, stageSpans,
    groupedSpansMs, cutoffMs: secondPrimaryTimeoutMs, remainingMs, serialOneClaimHoldMs }));
});

test("two interleaved disputes retain the first finding when the second primary verification times out", async (t) => {
  const { cognitive, timeline } = await replayInterleavedDisputes(t, { timeoutSecondClaim: true });
  const secondClaim = cognitive.claimLedger.find(({ controlIds }) => controlIds.includes("CTRL-F5"));
  assert.deepEqual(timeline.filter(({ reviewClaim }) => reviewClaim?.id === secondClaim.id).map(({ finishMs }) => finishMs), [secondPrimaryTimeoutMs]);
  assert.equal(cognitive.modelExecutionTrace.filter(({ failureCode }) => failureCode === "PROVIDER_TIMEOUT").length, 1);
  assert.deepEqual(cognitive.lockedFindings.map(({ controlIds }) => controlIds), [["CTRL-B2"]]);
  assert.deepEqual(cognitive.unresolvedClaims.map(({ claimId, status }) => [claimId, status]), [[secondClaim.id, "NOT_VERIFIABLE"]]);
  assert.equal(cognitive.publicationGate.status, "REPORT_WITHHELD");
  assert.ok(cognitive.narrative.items.every(({ supportStatus }) => supportStatus === "DETERMINISTIC"));
  assert.deepEqual(cognitive.narrative.items.flatMap(({ findingIds }) => findingIds), cognitive.lockedFindings.map(({ id }) => id));
});

for (const timeoutSecondClaim of [false, true]) {
  test(`early verification for two interleaved disputes ${timeoutSecondClaim ? "times out" : "completes"}`, async (t) => {
    const replay = await replayInterleavedDisputes(t, { timeoutSecondClaim });
    const { cognitive, timeline, chosen } = replay;
    const firstAdjudicationIndex = timeline.findIndex(({ stage }) => stage === "ADJUDICATION");
    const firstAdjudication = timeline[firstAdjudicationIndex];
    const secondPrimary = timeline[firstAdjudicationIndex + 1];
    assert.equal(firstAdjudication.reviewClaim.controlIds[0], "CTRL-B2");
    assert.equal(secondPrimary.stage, "EVIDENCE_VERIFICATION");
    assert.equal(secondPrimary.reviewClaim.controlIds[0], "CTRL-F5");
    assert.notEqual(secondPrimary.provider, secondPrimary.reviewClaim.extractor.provider);

    // Swap only these adjacent attempts. The other attempts keep their routes and evidence.
    const orderWithEarlyPrimary = (durationMs) => retimeDisputeReplay([...timeline.slice(0, firstAdjudicationIndex),
      { ...secondPrimary, finishMs: secondPrimary.startMs + durationMs }, firstAdjudication,
      ...timeline.slice(firstAdjudicationIndex + 2)]);
    const firstAdjudicationMs = firstAdjudication.finishMs - firstAdjudication.startMs;
    const earlyPrimaryMs = secondPrimaryTimeoutMs - firstAdjudication.startMs - firstAdjudicationMs;
    assert.equal(earlyPrimaryMs, 15_000);
    assert.equal(secondPrimary.finishMs - secondPrimary.startMs, earlyPrimaryMs);
    const order = orderWithEarlyPrimary(earlyPrimaryMs);
    const elapsedMs = order.at(-1).finishMs;
    const earlyFinishMs = order[firstAdjudicationIndex].finishMs;
    assert.equal(earlyFinishMs, 230_000);
    assert.equal(order[firstAdjudicationIndex + 1].finishMs, secondPrimaryTimeoutMs);
    assert.equal(elapsedMs, cognitive.budget.elapsedMs);
    assert.equal(order.length, cognitive.budget.calls);
    assert.deepEqual(disputeFindingsAt(replay, order, elapsedMs), cognitive.lockedFindings);
    assert.deepEqual(disputeFindingsAt(replay, order, secondPrimaryTimeoutMs), cognitive.lockedFindings.slice(0, 1));

    const { run, stages } = chosen.offeredLimits;
    const clocks = Object.fromEntries(Object.entries(stages).map(([role, cap]) => {
      const attempts = order.filter((attempt) => attempt.role === role);
      const startedMs = attempts[0].startMs;
      const finishedMs = attempts.at(-1).finishMs;
      return [role, { spanMs: finishedMs - startedMs, deadlineMs: startedMs + cap.elapsedMs,
        remainingMs: Math.max(0, finishedMs - earlyFinishMs) }];
    }));
    const lastReview = order.findLast(({ reviewClaim }) => reviewClaim);
    const remainingReviewMs = lastReview.finishMs - earlyFinishMs;
    const remainingRunMs = elapsedMs - earlyFinishMs;
    assert.equal(remainingReviewMs, timeoutSecondClaim ? 20_000 : 75_000);
    assert.equal(remainingRunMs, remainingReviewMs + 90_000);
    assert.ok(remainingRunMs <= run.elapsedMs - earlyFinishMs);
    if (!timeoutSecondClaim) {
      assert.equal(remainingReviewMs - remainingClaimReviewTime(1, "PRIMARY").runMs, firstAdjudicationMs);
    }
    const reviewStages = ["DOMAIN_ASSESSMENT", "VERIFICATION", "ADJUDICATION"];
    assert.deepEqual(reviewStages.map((role) => clocks[role].spanMs), timeoutSecondClaim ? [125_000, 185_000, 20_000] : [195_000, 240_000, 75_000]);
    assert.deepEqual(reviewStages.map((role) => clocks[role].remainingMs), timeoutSecondClaim ? [0, 0, 20_000] : [40_000, 55_000, 75_000]);
    for (const [role, clock] of Object.entries(clocks)) {
      assert.ok(clock.spanMs <= stages[role].elapsedMs, role);
      assert.ok(clock.remainingMs <= clock.deadlineMs - earlyFinishMs, role);
    }
    assert.deepEqual(disputeFindingsAt(replay, orderWithEarlyPrimary(earlyPrimaryMs + 1), secondPrimaryTimeoutMs), []);
    assert.deepEqual(disputeFindingsAt(replay, orderWithEarlyPrimary(PROVIDER_TIMEOUT_MS), secondPrimaryTimeoutMs), []);
    t.diagnostic(JSON.stringify({ timeoutSecondClaim, elapsedMs, earlyPrimaryMs, remainingReviewMs, remainingRunMs,
      stageSpansMs: Object.fromEntries(reviewStages.map((role) => [role, clocks[role].spanMs])) }));
  });
}

test("whole-run accounting includes cross-provider verification, rescan, adjudication and publication challenge", async () => {
  const { run, ...options } = await landingFixture();
  const budget = new ModelBudget(modeledLimits).view();
  const plan = buildOfflineWholeRunExecutionPlan(run, { ...options, budget, workload: testWorkload });
  assert.equal(plan.status, "MODELED_ENVELOPE_FITS_OFFLINE");
  assert.equal(plan.authorizesExecution, false);
  assert.equal(plan.primary.calls, 17);
  assert.equal(plan.contingency.calls, 66);
  assert.equal(plan.contingency.stages.DOMAIN_ASSESSMENT.calls, 46);
  assert.equal(plan.contingency.stages.VERIFICATION.calls, 6);
  assert.equal(plan.contingency.stages.VERIFICATION.tokens, 9000);
  assert.equal(plan.contingency.stages.ADJUDICATION.calls, 4);
  assert.equal(plan.contingency.stages.FACT_CHECK.calls, 4);
  assert.deepEqual(plan.independentReviewHeadroom, { status: "FITS_CONFIGURED_CAPS", missing: [], violations: [], requiredByStage: {
    VERIFICATION: { calls: 1, tokens: 1500 }, ADJUDICATION: { calls: 1, tokens: 1500 }
  } });
  assert.ok(plan.contingency.stages.VERIFICATION.elapsedMs > plan.primary.stages.DOMAIN_ASSESSMENT.elapsedMs);
  const { beforeClaimReview } = plan.contingency;
  // Three two-attempt opening operations, minus the two rescan attempts already in the domain total.
  assert.deepEqual(beforeClaimReview.work, { calls: 50, tokens: plan.contingency.stages.DOMAIN_ASSESSMENT.tokens + 6000 });
  assert.deepEqual(beforeClaimReview.required, { calls: 52, tokens: beforeClaimReview.work.tokens + 3000 });
  // The domain cap accommodates extraction attempts but leaves no room for the rescan.
  const tighter = new ModelBudget({ ...modeledLimits, maxCallsByStage: { DOMAIN_ASSESSMENT: 44 }, maxTokensByStage: { VERIFICATION: 4499 } }).view();
  const constrained = buildOfflineWholeRunExecutionPlan(run, { ...options, budget: tighter, workload: testWorkload });
  assert.equal(constrained.independentReviewHeadroom.status, "FITS_CONFIGURED_CAPS");
  assert.equal(constrained.primary.beforeClaimReview.status, "FITS_CONFIGURED_CAPS");
  assert.deepEqual(constrained.contingency.beforeClaimReview.violations, [
    { scope: "VERIFICATION", metric: "tokens", required: 4500, limit: 4499 }
  ]);
  assert.deepEqual(constrained.contingency.violations, [
    { scope: "VERIFICATION", metric: "tokens", required: 9000, limit: 4499 },
    { scope: "DOMAIN_ASSESSMENT", metric: "calls", required: 46, limit: 44 }
  ]);
  assert.equal(constrained.status, "DOES_NOT_FIT_MODELED_LIMITS");
  assert.notEqual(plan.manifestHash, constrained.manifestHash);
  const repeat = buildOfflineWholeRunExecutionPlan(run, { ...options, budget, workload: testWorkload });
  assert.deepEqual(repeat, plan);
});

test("reviewed scenarios price the costliest attempts, offer bounded caps, and bind a recovered run", async () => {
  const { run, ...fixture } = await landingFixture();
  const budget = new ModelBudget({ maxCalls: 15 }).view();
  const stageCeilings = Object.fromEntries(["SOLUTION_UNDERSTANDING", "VERIFICATION", "DOMAIN_ASSESSMENT", "ADJUDICATION", "SYNTHESIS", "FACT_CHECK"].map((stage) =>
    [stage, { calls: 500, tokens: 10_000_000, elapsedMs: 3_600_000 }]));
  const limits = budgetReviewLimits(budget, { run: { calls: 500, tokens: 20_000_000, elapsedMs: 3_600_000 }, stages: stageCeilings });
  const options = { ...fixture, budget, limits, maxDomainClaimsPerBatch: 1, maxExtraAttempts: 7 };
  const preview = buildBudgetReview(run, options);
  const [none, half, max] = preview.scenarios;
  assert.deepEqual(preview.scenarios.map(({ extraAttempts }) => extraAttempts), [0, 3, 7]);
  assert.equal(half.required.run.calls - none.required.run.calls, 3);
  assert.equal(max.required.run.calls - none.required.run.calls, 7);
  assert.ok(half.required.run.tokens - none.required.run.tokens > (max.required.run.tokens - none.required.run.tokens) * 3 / 7);
  assert.ok(none.defaultShortfalls.some(({ scope, metric, limit }) => scope === "RUN" && metric === "calls" && limit === 15));
  assert.equal(none.status, "HIGHER_BUDGET_REQUIRED");
  assert.equal(none.offeredLimits.run.calls, none.required.run.calls);
  assert.throws(() => approvedBudgetScenario(preview, "old-hash", none.id), { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
  const unavailable = buildBudgetReview(run, { ...options, limits: budgetReviewLimits(budget) });
  assert.throws(() => approvedBudgetScenario(unavailable, unavailable.previewHash, none.id), { failureCode: "COGNITIVE_PLAN_INFEASIBLE" });
  assert.throws(() => budgetReviewLimits(budget, { run: { calls: 14 } }), /at least as large/);
  const chosen = approvedBudgetScenario(preview, preview.previewHash, half.id);
  const workerBudget = modelBudgetForReview(preview, chosen);
  assert.deepEqual(workerBudget.remainingProtectedHeadroom(), preview.holds);
  assert.equal(workerBudget.maxAdditionalAttempts, 3);
  assert.equal(workerBudget.maxCalls, half.offeredLimits.run.calls);
  run.approvedBudget = { previewHash: preview.previewHash, scenarioId: half.id };
  releaseLocalEvidenceForCognitiveExecution(run);
  run.status = "QUEUED";
  const recovered = deserializeDurableRun(serializeDurableRun(run));
  assert.deepEqual(buildBudgetReview(recovered, options), preview);
  assert.notEqual(buildBudgetReview(recovered, { ...options, maxExtraAttempts: 8 }).previewHash, preview.previewHash);
  assert.doesNotMatch(JSON.stringify(preview), /INSERT INTO|session-store\.js|SOURCE_PACKET/);
  const { previewHash, workPlanHash, domainWork, ...priorPreview } = preview;
  assert.equal(sha256(priorPreview), previewHash, "queued approvals from the previous release can revalidate");
  const executionPlan = buildOfflineDomainExecutionPlan(recovered, { ...options, budget: workerBudget.view() });
  assert.notEqual(executionPlan.manifestHash, preview.planHash, "the plan diagnostics include approved cap changes");
  assert.equal(domainExecutionWorkHash(executionPlan), workPlanHash);
  const projectedBatches = domainWork.domains.flatMap(({ domain, batches }) => batches.map((batch) => ({ domain, ...batch })));
  assert.deepEqual(projectedBatches.map(({ primaryAttempt, maxRepairInputTokens, ...batch }) => batch),
    executionPlan.batches.map(({ routes, reason = null, ...batch }) => ({ ...batch, reason })));
  assert.deepEqual(domainWork.omissions, executionPlan.omissions);
  const unrouted = projectedBatches.filter(({ status }) => status === "NO_ROUTED_EVIDENCE");
  assert.equal(unrouted.reduce((count, batch) => count + batch.workItemIds.length, 0), preview.unboundItemCount);
  assert.ok(unrouted.length && unrouted.every(({ sourceUnitIds, primaryAttempt }) => !sourceUnitIds.length && primaryAttempt === null));
  const primaryAttempts = projectedBatches.filter(({ status }) => status === "PLANNED").map(({ primaryAttempt }) => primaryAttempt);
  assert.equal(primaryAttempts.length, preview.plannedBatchCount);
  assert.equal(primaryAttempts.reduce((sum, { estimatedInputTokens, reservedOutputTokens }) => sum + estimatedInputTokens + reservedOutputTokens, 0),
    executionPlan.feasibility.primaryTokens);
  let transportCalls = 0;
  await assert.rejects(executeCognitiveRun(recovered, { ...options, adaptiveDomainBatching: true, budget: workerBudget,
    domainConcurrency: 1, expectedWorkPlanHash: workPlanHash, transport: () => { transportCalls++; }
  }), { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
  assert.equal(transportCalls, 0);
});

test("offline partial budget forecasts price retained batches and their independent review", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline forecast cannot fetch"); });
  const { run, ...fixture } = await landingFixture();
  const budget = new ModelBudget().view();
  const options = { ...fixture, budget, limits: budgetReviewLimits(budget), maxDomainClaimsPerBatch: 2, maxExtraAttempts: 4 };
  const full = buildBudgetReview(run, options);
  const planned = full.domainWork.domains.flatMap(({ batches }) => batches.filter(({ status }) => status === "PLANNED"));
  const retention = planned.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  const second = planned.find(({ id }) => id !== retention.id);
  const selection = { expectedWorkPlanHash: full.workPlanHash, deferredBatchIds: planned.filter(({ id }) => ![retention.id, second.id].includes(id)).map(({ id }) => id) };
  const proposal = buildOfflinePartialDomainProposal(run, options, selection);
  const forecast = buildOfflinePartialBudgetForecast(run, options, selection);
  assert.equal(forecast.proposalHash, proposal.proposalHash);
  assert.equal(forecast.fullWorkPlanHash, full.workPlanHash);
  assert.equal(forecast.packetManifestHash, full.packetManifestHash);
  assert.deepEqual(forecast.deferredBatchIds, proposal.deferredBatchIds);
  assert.equal(forecast.plannedBatchCount, 2);
  assert.equal(forecast.claimBound, 4);
  assert.equal(forecast.unboundItemCount, full.unboundItemCount);
  assert.equal(forecast.authorizesExecution, false);

  const [none, half, max] = forecast.scenarios;
  assert.deepEqual(forecast.scenarios.map(({ extraAttempts }) => extraAttempts), [0, 2, 4]);
  assert.equal(full.scenarios[0].status, "BLOCKED");
  assert.equal(none.status, "FITS_DEFAULT");
  assert.deepEqual(none.candidateLimits, full.limits.defaults);
  assert.equal(half.required.run.calls - none.required.run.calls, 2);
  assert.equal(max.required.run.calls - none.required.run.calls, 4);
  const { stages } = none.required;
  assert.deepEqual(stages.SOLUTION_UNDERSTANDING, full.scenarios[0].required.stages.SOLUTION_UNDERSTANDING);
  const verifyInput = Math.max(3_500, retention.primaryAttempt.estimatedInputTokens, second.primaryAttempt.estimatedInputTokens);
  const outputFor = (role) => Math.max(...fixture.policy.profiles.filter((profile) => profile.role === role).map(({ maxOutputTokens }) => maxOutputTokens));
  const verificationHold = 4 * (verifyInput + outputFor("VERIFICATION"));
  const adjudicationHold = 4 * (verifyInput + 2_000 + outputFor("ADJUDICATION"));
  assert.deepEqual(forecast.holds, { VERIFICATION: { calls: 4, tokens: verificationHold }, ADJUDICATION: { calls: 4, tokens: adjudicationHold } });
  assert.equal(stages.VERIFICATION.calls, 9); // Opening fact check, then verification and recheck for each claim.
  assert.equal(stages.ADJUDICATION.tokens, adjudicationHold);
  assert.equal(stages.DOMAIN_ASSESSMENT.calls, 6);
  assert.equal(stages.DOMAIN_ASSESSMENT.tokens, proposal.feasibility.primaryTokens + 4 * (verifyInput + 1_000 + outputFor("DOMAIN_ASSESSMENT")));
  assert.equal(none.required.run.elapsedMs, 165_000 + proposal.feasibility.targetDomainMs + 4 * 70_000);

  const { forecastHash, ...payload } = forecast;
  assert.equal(sha256(payload), forecastHash);
  assert.deepEqual(buildOfflinePartialBudgetForecast(run, options, { ...selection, deferredBatchIds: [...selection.deferredBatchIds].reverse() }), forecast);
  const changedScope = buildOfflinePartialBudgetForecast(run, options, { ...selection, deferredBatchIds: [...selection.deferredBatchIds, second.id] });
  assert.notEqual(changedScope.forecastHash, forecastHash);
  const tighter = new ModelBudget({ maxCalls: 21 }).view();
  const raised = budgetReviewLimits(tighter, { run: { calls: none.required.run.calls } });
  const limited = buildOfflinePartialBudgetForecast(run, { ...options, budget: tighter, limits: raised }, selection);
  assert.equal(limited.proposalHash, forecast.proposalHash);
  assert.notEqual(limited.forecastHash, forecastHash);
  assert.equal(limited.scenarios[0].status, "HIGHER_BUDGET_REQUIRED");
  assert.equal(limited.scenarios[0].candidateLimits.run.calls, none.required.run.calls);
  assert.deepEqual(limited.scenarios[0].defaultShortfalls, [{ scope: "RUN", metric: "calls", required: none.required.run.calls, limit: 21 }]);
  assert.equal(limited.scenarios[1].candidateLimits, null);
  assert.throws(() => buildOfflinePartialBudgetForecast(run, options, { ...selection, expectedWorkPlanHash: "stale" }), /work plan changed/);
  assert.throws(() => approvedBudgetScenario(forecast, forecastHash, "NONE"), { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
  assert.throws(() => approvedBudgetScenario(forecast, undefined, "NONE"), { failureCode: "COGNITIVE_PLAN_INFEASIBLE" });
  assert.doesNotMatch(JSON.stringify(forecast), /SOURCE_PACKET|INSERT INTO|session-store\.js|bodyHash/);
  assert.equal(fetch.mock.callCount(), 0);
  t.diagnostic(`Zero-extra budget, full to partial: ${full.scenarios[0].required.run.calls} to ${none.required.run.calls} calls, ${full.scenarios[0].required.run.tokens} to ${none.required.run.tokens} reserved tokens, ${full.scenarios[0].required.run.elapsedMs / 1_000}s to ${none.required.run.elapsedMs / 1_000}s modeled elapsed`);
});

test("explicit partial approval binds the reviewed scope and scenario across checkpoint recovery", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline approval cannot fetch"); });
  const { run, ...fixture } = await landingFixture();
  const defaultBudget = new ModelBudget({ maxCalls: 9 }).view();
  const options = { ...fixture, budget: defaultBudget, limits: budgetReviewLimits(defaultBudget, { run: { calls: 11 } }),
    maxDomainClaimsPerBatch: 1, maxExtraAttempts: 4 };
  const full = buildOfflineDomainExecutionPlan(run, options);
  const planned = full.batches.filter(({ status }) => status === "PLANNED");
  const expectedWorkPlanHash = domainExecutionWorkHash(full);
  const deferredBatchIds = planned.slice(1).map(({ id }) => id);
  const forecast = buildOfflinePartialBudgetForecast(run, options, { expectedWorkPlanHash, deferredBatchIds });
  const { snapshotHash, fullWorkPlanHash, forecastHash } = forecast;
  const input = { confirmed: true, snapshotHash, fullWorkPlanHash, forecastHash, deferredBatchIds, scenarioId: "HALF" };
  const [none, half, max] = forecast.scenarios;
  assert.equal(half.status, "HIGHER_BUDGET_REQUIRED");
  assert.equal(max.status, "BLOCKED");
  const mismatch = { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" };
  for (const change of [{ snapshotHash: "old-snapshot" }, { fullWorkPlanHash: "old-full-plan" }, { forecastHash: "old-forecast" },
    { deferredBatchIds: deferredBatchIds.slice(1) }]) {
    assert.throws(() => createPartialBudgetApproval(run, options, { ...input, ...change }), mismatch);
  }
  assert.throws(() => createPartialBudgetApproval(run, options, { ...input, confirmed: false }), { failureCode: "PARTIAL_SCOPE_APPROVAL_REQUIRED" });
  assert.throws(() => createPartialBudgetApproval(run, options, { ...input, scenarioId: "MAXIMUM" }), { failureCode: "COGNITIVE_PLAN_INFEASIBLE" });
  assert.throws(() => createPartialBudgetApproval(run, options, { ...input, scenarioId: "UNKNOWN" }), { failureCode: "COGNITIVE_PLAN_INFEASIBLE" });

  const approval = createPartialBudgetApproval(run, options, { ...input, deferredBatchIds: [...deferredBatchIds].reverse(), limits: none.candidateLimits });
  const { approvalHash, ...binding } = approval;
  assert.equal(approvalHash, sha256(binding));
  assert.equal(approval.runId, run.id);
  assert.equal(approval.packetManifestHash, forecast.packetManifestHash);
  assert.equal(approval.proposalHash, forecast.proposalHash);
  assert.deepEqual(approval.deferredBatchIds, deferredBatchIds);
  assert.deepEqual(approval.limits, half.candidateLimits);
  assert.equal(approval.extraAttempts, 2);
  assert.equal(run.approvedBudget, undefined);
  assert.equal(run.approvedPartialBudget, undefined);

  const checkpoint = structuredClone({ ...run, approvedPartialBudget: approval, status: "QUEUED" });
  releaseLocalEvidenceForCognitiveExecution(checkpoint);
  const recovered = deserializeDurableRun(JSON.parse(JSON.stringify(serializeDurableRun(checkpoint))));
  const verified = revalidatePartialBudgetApproval(recovered, options, recovered.approvedPartialBudget);
  assert.equal(verified.proposal.proposalHash, approval.proposalHash);
  assert.deepEqual(verified.proposal.batches.filter(({ status }) => status === "PLANNED"), [planned[0]]);
  assert.deepEqual(verified.budget.remainingProtectedHeadroom(), forecast.holds);
  assert.equal(verified.budget.protectedReviewTime.runMs, forecast.claimBound * 70_000);
  assert.equal(verified.budget.maxCalls, half.candidateLimits.run.calls);
  assert.equal(verified.budget.maxAdditionalAttempts, 2);
  for (const change of [{ runId: "different-run" }, { packetManifestHash: "old-packets" }, { extraAttempts: 4 },
    { scope: "full" }, { scenarioId: "NONE", limits: none.candidateLimits, extraAttempts: none.extraAttempts }]) {
    assert.throws(() => revalidatePartialBudgetApproval(recovered, options, { ...approval, ...change }), mismatch);
  }
  assert.throws(() => revalidatePartialBudgetApproval(recovered, { ...options, domainConcurrency: 2 }, approval), mismatch);
  assert.throws(() => revalidatePartialBudgetApproval(recovered, { ...options, maxExtraAttempts: 5 }, approval), mismatch);
  assert.throws(() => revalidatePartialBudgetApproval(recovered, options, forecast), mismatch);
  assert.equal(fetch.mock.callCount(), 0);
});

test("worker executes only approved retained batches and records deferred mandatory work", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline worker cannot fetch"); });
  const { run, ...fixture } = await landingFixture();
  const defaultBudget = new ModelBudget({ maxCalls: 9 }).view();
  const partialBudgetReviewOptions = { budget: defaultBudget, limits: budgetReviewLimits(defaultBudget), maxExtraAttempts: 4 };
  const execution = { ...fixture, maxDomainClaimsPerBatch: 1, adaptiveDomainBatching: true };
  const review = { ...execution, ...partialBudgetReviewOptions };
  const full = buildOfflineDomainExecutionPlan(run, review);
  const planned = full.batches.filter(({ status }) => status === "PLANNED");
  const retained = planned.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  const deferred = planned.filter(({ id }) => id !== retained.id);
  assert.ok(deferred.length);
  const forecast = buildOfflinePartialBudgetForecast(run, review, { expectedWorkPlanHash: domainExecutionWorkHash(full), deferredBatchIds: deferred.map(({ id }) => id) });
  const approval = createPartialBudgetApproval(run, review, { ...forecast, confirmed: true, scenarioId: "NONE" });
  const evidenceSnapshot = structuredClone(run.packets);
  const linked = ["src/session-store.js", "src/session-cleanup.js", "src/unbounded-store.js"].map((path) =>
    sourceUnitsByPath(run).get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE"));
  const sourceUnitIds = linked.map(({ id }) => id);
  const evidenceQuotes = linked.map(({ id, content }) => ({ sourceUnitId: id, quote: content }));
  releaseLocalEvidenceForCognitiveExecution(run);
  const recovered = deserializeDurableRun(JSON.parse(JSON.stringify(serializeDurableRun({ ...run, approvedPartialBudget: approval, status: "QUEUED" }))));
  let transportCalls = 0;
  const rejectedOptions = { ...execution, transport: () => { transportCalls++; }, onCheckpoint: () => assert.fail("Checkpoint before scope validation") };
  const mismatch = { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" };
  await assert.rejects(executeCognitiveRun(recovered, rejectedOptions), mismatch);
  await assert.rejects(executeCognitiveRun(recovered, { ...rejectedOptions, adaptiveDomainBatching: false, partialBudgetReviewOptions }), mismatch);
  await assert.rejects(executeCognitiveRun(recovered, { ...rejectedOptions, partialBudgetReviewOptions, domainConcurrency: 2 }), mismatch);
  assert.equal(transportCalls, 0);

  const domainCalls = [];
  const result = await executeCognitiveRun(recovered, { ...execution, partialBudgetReviewOptions, transport: async ({ profile, prompt, schemaName }) => {
    let value;
    if (schemaName === "solution_model") value = { facts: [], contradictions: [], unknowns: [] };
    else if (/^domain_[a-f]_claims$/.test(schemaName)) {
      domainCalls.push({ workItemIds: jsonSection(prompt, "ASSESSMENT_WORK_ITEMS", "SCOPED_CRITERIA").map(({ objectId }) => objectId),
        sourceUnitIds: [...prompt.matchAll(/^SOURCE_UNIT (\S+)/gm)].map(([, id]) => id).sort() });
      value = { claims: [{ claimType: "CONTROL_SUPPORT", controlIds: ["CTRL-B2"], statement: "The fixtures record session expiry and a separate transcript sink.",
        sourceUnitIds, evidenceQuotes, assessmentObjectIds: [], antiPatternIds: [], requirementIds: [], findingDefinitionIds: [], domains: ["B"],
        severity: "MEDIUM", proposedAssuranceState: "IMPLEMENTED", proposedFindingState: null, absenceTest: null, limitations: ["Static implementation only."] }] };
    } else if (schemaName === "claim_verification") value = fixtureVerification(jsonSection(prompt, "CANDIDATE_CLAIM", "SOURCE_PACKET"));
    else if (schemaName === "readiness_synthesis") value = { items: [] };
    else assert.fail(`Unexpected fixture request: ${schemaName}`);
    return { value, responseModel: profile.model, usage: { totalTokens: 100 } };
  } });
  assert.deepEqual(domainCalls, [{ workItemIds: retained.workItemIds, sourceUnitIds: retained.sourceUnitIds }]);
  assert.deepEqual(recovered.packets, evidenceSnapshot);
  assert.equal(result.cognitive.budget.maxCalls, approval.limits.run.calls);
  assert.equal(result.cognitive.budget.executionAllowances.maxAdditionalAttempts, 0);
  assert.deepEqual(result.cognitive.budget.reviewedPartial, { approval,
    deferredBatches: deferred.map(({ id, domain, workItemIds, sourceUnitIds }) => ({ id, domain, workItemIds, sourceUnitIds })) });
  assert.ok(result.cognitive.lockedFindings.some(({ controlIds }) => controlIds.includes("CTRL-B2")));
  const deferredIds = new Set(deferred.flatMap(({ workItemIds }) => workItemIds));
  const coverage = result.coverageMatrix.entries.filter(({ objectId }) => deferredIds.has(objectId));
  assert.equal(coverage.length, deferredIds.size);
  assert.ok(coverage.every(({ status, evidenceStatus, mandatory }) => status === "UNKNOWN" && evidenceStatus === "DEFERRED_BY_SCOPE" && mandatory));
  assert.ok(result.coverageMatrix.entries.some(({ evidenceStatus }) => evidenceStatus === "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING"));
  assert.equal(result.coverageMatrix.complete, false);
  assert.ok(result.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.ok(["HUMAN_REVIEW_REQUIRED", "BLOCKED_IN_CURRENT_FORM"].includes(result.recommendation.outcome));
  for (const { id, workItemIds } of deferred) {
    const checkpoint = recovered.domainBatchProgress.find(({ batchId }) => batchId === id);
    assert.deepEqual(checkpoint.assessmentResults, workItemIds.map((objectId) => ({ objectId, status: "NOT_ATTEMPTED", scope: "DEFERRED_BY_SCOPE" })));
  }
  const validateBudget = new Ajv2020().compile(readinessPackageJsonSchema("2.6.0").properties.cognitive.properties.budget);
  const readStoredResult = (run) => deserializeDurableRun(JSON.parse(JSON.stringify(serializeDurableRun(run)))).result;
  const restoredResult = readStoredResult(recovered);
  assert.deepEqual(restoredResult, result);
  assert.equal(validateBudget(restoredResult.cognitive.budget), true, JSON.stringify(validateBudget.errors));
  assert.equal(validateReadinessPackage(restoredResult), restoredResult);
  const unregisteredField = structuredClone(restoredResult.cognitive.budget);
  unregisteredField.reviewedPartial.deferredBatches[0].excerpt = "Synthetic field outside the result contract";
  assert.equal(validateBudget(unregisteredField), false);

  const changedResult = (edit) => {
    const { packageHash: _packageHash, ...payload } = structuredClone(result);
    edit(payload);
    return { ...payload, packageHash: sha256(payload) };
  };
  const legacy = changedResult(({ cognitive }) => { delete cognitive.budget.reviewedPartial; });
  const restoredLegacy = readStoredResult({ ...recovered, result: legacy });
  assert.equal(validateBudget(restoredLegacy.cognitive.budget), true);
  assert.equal(validateReadinessPackage(restoredLegacy).packageHash, legacy.packageHash);
  assert.equal(restoredLegacy.cognitive.budget.reviewedPartial, undefined);
  assert.deepEqual(restoredLegacy.coverageMatrix, result.coverageMatrix);

  const tampered = changedResult(({ cognitive }) => { cognitive.budget.reviewedPartial.approval.snapshotHash = "b".repeat(64); });
  assert.throws(() => validateReadinessPackage(tampered), /Partial budget approval failed its integrity check/);
  const wrongCap = changedResult(({ cognitive }) => { cognitive.budget.maxCalls += 1; });
  assert.throws(() => validateReadinessPackage(wrongCap), /Partial budget approval caps differ from execution/);
  const drifted = changedResult(({ coverageMatrix }) => {
    coverageMatrix.entries.find(({ evidenceStatus }) => evidenceStatus === "DEFERRED_BY_SCOPE").evidenceStatus = "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING";
  });
  assert.throws(() => validateReadinessPackage(drifted), /Deferred criteria differ from the coverage matrix/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("an approved partial assessment preserves distinct outcomes after a retained batch fails", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline worker cannot fetch"); });
  const logPath = "src/redacted-log.js";
  const { run, ...fixture } = await landingFixture([{ path: logPath, mimeType: "application/javascript",
    content: "export function audit(logger, summary) { logger.info(redactText(summary)); }" }]);
  const budget = new ModelBudget().view();
  const partialBudgetReviewOptions = { budget, limits: budgetReviewLimits(budget), maxExtraAttempts: 4 };
  const execution = { ...fixture, maxDomainClaimsPerBatch: 1, adaptiveDomainBatching: true, domainConcurrency: 1 };
  const review = { ...execution, ...partialBudgetReviewOptions };
  const full = buildOfflineDomainExecutionPlan(run, review);

  // B1 completes, B2 fails, B3 was deferred, B4 is skipped after the failure, and B5 has no local binding.
  const [first, failing, deferred, skipped, unrouted, otherDomain] = ["CTRL-B1", "CTRL-B2", "CTRL-B3", "CTRL-B4", "CTRL-B5", "CTRL-D1"]
    .map((objectId) => full.batches.find(({ workItemIds }) => workItemIds.includes(objectId)));
  assert.deepEqual(full.batches.filter(({ domain }) => domain === "B"), [first, failing, deferred, skipped, unrouted]);
  assert.deepEqual([first, failing, deferred, skipped, otherDomain].map(({ status }) => status), Array(5).fill("PLANNED"));
  assert.equal(unrouted.status, "NO_ROUTED_EVIDENCE");
  const retained = new Set([first.id, failing.id, skipped.id, otherDomain.id]);
  const forecast = buildOfflinePartialBudgetForecast(run, review, { expectedWorkPlanHash: domainExecutionWorkHash(full),
    deferredBatchIds: full.batches.filter(({ id, status }) => status === "PLANNED" && !retained.has(id)).map(({ id }) => id) });
  const approval = createPartialBudgetApproval(run, review, { ...forecast, confirmed: true, scenarioId: "NONE" });
  const unit = sourceUnitsByPath(run).get(logPath).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE");
  assert.ok(first.sourceUnitIds.includes(unit.id));

  releaseLocalEvidenceForCognitiveExecution(run);
  const readCheckpoint = (state) => deserializeDurableRun(JSON.parse(JSON.stringify(state)));
  const worker = readCheckpoint(serializeDurableRun({ ...run, approvedPartialBudget: approval, status: "QUEUED" }));
  worker.status = "RUNNING";
  let failureCheckpoint;
  const domainCalls = [];
  const verified = [];
  const result = await executeCognitiveRun(worker, { ...execution, partialBudgetReviewOptions,
    onCheckpoint: ({ kind, status }) => {
      if (kind === "DOMAIN_BATCH" && status === "FAILED") failureCheckpoint = readCheckpoint(serializeDurableRun(worker));
    },
    transport: async ({ profile, prompt, schemaName }) => {
      let value;
      if (schemaName === "solution_model") value = { facts: [], contradictions: [], unknowns: [] };
      else if (/^domain_[a-f]_claims$/.test(schemaName)) {
        const workItemIds = jsonSection(prompt, "ASSESSMENT_WORK_ITEMS", "SCOPED_CRITERIA").map(({ objectId }) => objectId);
        domainCalls.push({ workItemIds, sourceUnitIds: [...prompt.matchAll(/^SOURCE_UNIT (\S+)/gm)].map(([, id]) => id).sort() });
        if (workItemIds.includes("CTRL-B2")) throw Object.assign(new Error("Fixture provider rejected the retained request"), { statusCode: 400, usage: { totalTokens: 100 } });
        value = { claims: workItemIds.includes("CTRL-B1") ? [{ claimType: "CONTROL_SUPPORT", controlIds: ["CTRL-B1"],
          statement: "The implementation records a redacted payload on the application log lineage.", sourceUnitIds: [unit.id],
          evidenceQuotes: [{ sourceUnitId: unit.id, quote: unit.content }], assessmentObjectIds: [], requirementIds: [], antiPatternIds: [], findingDefinitionIds: [],
          domains: ["B"], severity: "MEDIUM", proposedAssuranceState: "IMPLEMENTED", proposedFindingState: null, absenceTest: null, limitations: ["Static implementation only."] }] : [] };
      } else if (schemaName === "claim_verification") {
        const claim = jsonSection(prompt, "CANDIDATE_CLAIM", "SOURCE_PACKET");
        verified.push({ claimId: claim.id, provider: profile.provider });
        value = fixtureVerification(claim);
      } else if (schemaName === "readiness_synthesis") value = { items: [] };
      else assert.fail(`Unexpected fixture request: ${schemaName}`);
      return { value, responseModel: profile.model, usage: { totalTokens: 100 } };
    } });

  assert.deepEqual(domainCalls, [first, failing, otherDomain].map(({ workItemIds, sourceUnitIds }) => ({ workItemIds, sourceUnitIds })));
  assert.equal(failureCheckpoint?.status, "INTERRUPTED");
  assert.deepEqual(failureCheckpoint.approvedPartialBudget, approval);
  const firstCheckpoint = failureCheckpoint.domainBatchProgress.find(({ batchId }) => batchId === first.id);
  assert.equal(firstCheckpoint.status, "COMPLETED");
  assert.equal(firstCheckpoint.provisionalClaims.length, 1);
  const [candidate] = firstCheckpoint.provisionalClaims;
  assert.equal(verified.length, 1);
  assert.equal(verified[0].claimId, candidate.id);
  assert.notEqual(verified[0].provider, candidate.extractor.provider);

  const failedCheckpoint = failureCheckpoint.domainBatchProgress.find(({ batchId }) => batchId === failing.id);
  assert.equal(failedCheckpoint.status, "FAILED");
  assert.equal(failedCheckpoint.failureCode, "PROVIDER_INVALID_REQUEST");
  assert.deepEqual(failedCheckpoint.provisionalClaims, []);
  const expectedOutcomes = [
    [failing, "FAILED", "PROVIDER_INVALID_REQUEST", "Assessment failed"],
    [deferred, "NOT_ATTEMPTED", "DEFERRED_BY_SCOPE", "Deferred by approved assessment scope"],
    [skipped, "NOT_ATTEMPTED", "NOT_ATTEMPTED_AFTER_BATCH_FAILURE", "Not attempted after an earlier batch stopped"],
    [unrouted, "NOT_ATTEMPTED", "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING", "No local evidence binding for this item"]
  ];
  assert.deepEqual(failedCheckpoint.assessmentResults, expectedOutcomes.flatMap(([batch, status, scope]) =>
    batch.workItemIds.map((objectId) => ({ objectId, status, scope }))));

  const restored = readCheckpoint(serializeDurableRun(worker));
  const restoredResult = validateReadinessPackage(restored.result);
  assert.deepEqual(restoredResult, result);
  assert.deepEqual(restoredResult.cognitive.budget.reviewedPartial.approval, approval);
  assert.ok(restoredResult.cognitive.lockedFindings.some(({ controlIds }) => controlIds.includes("CTRL-B1")));
  assert.equal(restoredResult.coverageMatrix.domainStatus.B, "PARTIAL");
  assert.equal(restoredResult.coverageMatrix.complete, false);
  assert.ok(restoredResult.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.ok(["HUMAN_REVIEW_REQUIRED", "BLOCKED_IN_CURRENT_FORM"].includes(restoredResult.recommendation.outcome));
  const coverage = new Map(restoredResult.coverageMatrix.entries.map((entry) => [entry.objectId, entry]));
  const report = new Map(criterionOutcomeRows(restoredResult).map(({ objectId, outcome }) => [objectId, outcome]));
  assert.equal(report.get("CTRL-B1"), "Independently verified work recorded");
  assert.equal(report.get("CTRL-D1"), "Searched in a bounded batch — no supported result retained");
  for (const [batch, status, scope, outcome] of expectedOutcomes) {
    for (const id of batch.workItemIds) {
      assert.equal(coverage.get(id).status, status === "FAILED" ? "FAILED" : "UNKNOWN", id);
      assert.equal(coverage.get(id).evidenceStatus, scope, id);
      assert.equal(report.get(id), outcome, id);
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("an approved scope with zero retained batches completes without extraction or claim review", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline worker cannot fetch"); });
  const { run, ...fixture } = await landingFixture();
  const budget = new ModelBudget({ maxCalls: 4 }).view();
  const partialBudgetReviewOptions = { budget, limits: budgetReviewLimits(budget), maxExtraAttempts: 4 };
  const execution = { ...fixture, maxDomainClaimsPerBatch: 1, adaptiveDomainBatching: true };
  const review = { ...execution, ...partialBudgetReviewOptions };
  const full = buildOfflineDomainExecutionPlan(run, review);
  const deferred = full.batches.filter(({ status }) => status === "PLANNED");
  const unrouted = full.batches.filter(({ status }) => status === "NO_ROUTED_EVIDENCE");
  assert.ok(deferred.length > 0 && unrouted.length > 0);
  assert.equal(deferred.length + unrouted.length, full.batches.length);

  const forecast = buildOfflinePartialBudgetForecast(run, review, { expectedWorkPlanHash: domainExecutionWorkHash(full),
    deferredBatchIds: deferred.map(({ id }) => id) });
  assert.equal(forecast.plannedBatchCount, 0);
  assert.equal(forecast.claimBound, 0);
  assert.deepEqual(forecast.holds, { VERIFICATION: { calls: 0, tokens: 0 }, ADJUDICATION: { calls: 0, tokens: 0 } });
  const baseline = forecast.scenarios.find(({ id }) => id === "NONE");
  assert.equal(baseline.status, "FITS_DEFAULT");
  assert.deepEqual(baseline.required.stages.DOMAIN_ASSESSMENT, { calls: 0, tokens: 0, elapsedMs: 0 });
  assert.deepEqual(baseline.required.stages.ADJUDICATION, { calls: 0, tokens: 0, elapsedMs: 0 });
  assert.equal(baseline.required.stages.VERIFICATION.calls, 1, "forecast still reserves an opening solution-fact verification");
  const approval = createPartialBudgetApproval(run, review, { ...forecast, confirmed: true, scenarioId: "NONE" });

  releaseLocalEvidenceForCognitiveExecution(run);
  const readCheckpoint = (state) => deserializeDurableRun(JSON.parse(JSON.stringify(state)));
  const worker = readCheckpoint(serializeDurableRun({ ...run, approvedPartialBudget: approval, status: "QUEUED" }));
  const responses = { solution_model: { facts: [], contradictions: [], unknowns: [] }, readiness_synthesis: { items: [] } };
  const calls = [];
  const result = await executeCognitiveRun(worker, { ...execution, partialBudgetReviewOptions, transport: async ({ profile, schemaName }) => {
    calls.push(schemaName);
    assert.ok(Object.hasOwn(responses, schemaName), `Unexpected fixture request: ${schemaName}`);
    return { value: structuredClone(responses[schemaName]), responseModel: profile.model, usage: { totalTokens: 100 } };
  } });
  assert.deepEqual(calls, ["solution_model", "readiness_synthesis"]);
  const restored = readCheckpoint(serializeDurableRun(worker));
  assert.equal(restored.status, "COMPLETED");
  const restoredResult = validateReadinessPackage(restored.result);
  assert.deepEqual(restoredResult, result);
  const { cognitive, coverageMatrix, publicationGate } = restoredResult;
  assert.deepEqual(cognitive.budget.reviewedPartial.approval, approval);
  assert.equal(cognitive.budget.calls, 2);
  assert.equal(cognitive.coverage.assessedDomainCount, 0);
  assert.deepEqual(cognitive.claimLedger, []);
  assert.deepEqual(cognitive.lockedFindings, []);
  const claimReview = cognitive.coverage.verificationTelemetry.branches.EVIDENCE_VERIFICATION;
  assert.equal(claimReview.status, "SKIPPED");
  assert.equal(claimReview.skipReason, "NO_ELIGIBLE_DOMAIN_CLAIMS");
  assert.equal(claimReview.providerAttempts, 0);
  assert.equal(coverageMatrix.complete, false);
  assert.ok(restoredResult.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.ok(["HUMAN_REVIEW_REQUIRED", "BLOCKED_IN_CURRENT_FORM"].includes(restoredResult.recommendation.outcome));
  assert.equal(publicationGate.status, "REPORT_WITH_LIMITATIONS");
  assert.ok(publicationGate.limitations.includes("ASSESSMENT_COVERAGE_INCOMPLETE"));

  const checkpoints = new Map(restored.domainBatchProgress.map((record) => [record.batchId, record]));
  const coverage = new Map(coverageMatrix.entries.map((entry) => [entry.objectId, entry]));
  const rows = new Map(criterionOutcomeRows(restoredResult).map(({ objectId, outcome }) => [objectId, outcome]));
  assert.equal(restored.domainBatchProgress.length, full.batches.length);
  for (const [batches, scope, outcome] of [[deferred, "DEFERRED_BY_SCOPE", "Deferred by approved assessment scope"],
    [unrouted, "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING", "No local evidence binding for this item"]]) {
    for (const { id, workItemIds } of batches) {
      assert.deepEqual(checkpoints.get(id).assessmentResults, workItemIds.map((objectId) => ({ objectId, status: "NOT_ATTEMPTED", scope })));
      for (const objectId of workItemIds) {
        const { status, evidenceStatus, mandatory } = coverage.get(objectId);
        assert.deepEqual({ status, evidenceStatus, mandatory }, { status: "UNKNOWN", evidenceStatus: scope, mandatory: true }, objectId);
        assert.equal(rows.get(objectId), outcome, objectId);
      }
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("partial results keep verified evidence and deferrals when generated narrative is quarantined", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline worker cannot fetch"); });
  const { run, ...fixture } = await landingFixture();
  const budget = new ModelBudget({ maxCalls: 9 }).view();
  const partialBudgetReviewOptions = { budget, limits: budgetReviewLimits(budget), maxExtraAttempts: 4 };
  const execution = { ...fixture, maxDomainClaimsPerBatch: 1, adaptiveDomainBatching: true };
  const review = { ...execution, ...partialBudgetReviewOptions };
  const plan = buildOfflineDomainExecutionPlan(run, review);
  const retained = plan.batches.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  assert.equal(retained?.status, "PLANNED");
  const deferred = plan.batches.filter(({ id, status }) => status === "PLANNED" && id !== retained.id);
  assert.ok(deferred.length);
  const forecast = buildOfflinePartialBudgetForecast(run, review, { expectedWorkPlanHash: domainExecutionWorkHash(plan),
    deferredBatchIds: deferred.map(({ id }) => id) });
  const approval = createPartialBudgetApproval(run, review, { ...forecast, confirmed: true, scenarioId: "NONE" });
  const unitsByPath = sourceUnitsByPath(run);
  const units = ["src/session-store.js", "src/session-cleanup.js", "src/unbounded-store.js"].map((path) =>
    unitsByPath.get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE"));
  const findingText = "The fixtures record session expiry and a separate transcript sink.";
  const rejectedText = "Live traffic confirmed automatic deletion of every transcript.";
  const rejectionReason = "The cited finding describes static code and does not establish a live test.";
  let decisionAtSynthesis, checkedItemId;
  const calls = [];

  releaseLocalEvidenceForCognitiveExecution(run);
  const restore = (value) => deserializeDurableRun(JSON.parse(JSON.stringify(serializeDurableRun(value))));
  const worker = restore({ ...run, approvedPartialBudget: approval, status: "QUEUED" });
  const result = await executeCognitiveRun(worker, { ...execution, partialBudgetReviewOptions, transport: async ({ profile, prompt, schemaName }) => {
    calls.push({ schemaName, provider: profile.provider });
    let value;
    if (schemaName === "solution_model") value = { facts: [], contradictions: [], unknowns: [] };
    else if (schemaName === "domain_b_claims") value = { claims: [{ claimType: "CONTROL_SUPPORT", controlIds: ["CTRL-B2"], statement: findingText,
      sourceUnitIds: units.map(({ id }) => id), evidenceQuotes: units.map(({ id, content }) => ({ sourceUnitId: id, quote: content })),
      assessmentObjectIds: [], antiPatternIds: [], requirementIds: [], findingDefinitionIds: [], domains: ["B"],
      severity: "MEDIUM", proposedAssuranceState: "IMPLEMENTED", proposedFindingState: null, absenceTest: null, limitations: ["Static implementation only."] }] };
    else if (schemaName === "claim_verification") value = fixtureVerification(jsonSection(prompt, "CANDIDATE_CLAIM", "SOURCE_PACKET"));
    else if (schemaName === "readiness_synthesis") {
      decisionAtSynthesis = jsonSection(`${prompt}\n`, "LOCKED_DECISION_DATA", "END_LOCKED_DECISION_DATA");
      const [finding] = decisionAtSynthesis.lockedFindings;
      value = { items: [{ id: "fixture-publication", section: "DOMAIN_NARRATIVE", domain: "B", authority: null, text: rejectedText,
        findingIds: [finding.id], controlIds: [], gateIds: [], evidenceIds: [], actionIds: [] }] };
    } else if (schemaName === "narrative_fact_check") {
      const items = jsonSection(prompt, "SYNTHESIS", "LOCKED_FINDINGS").items.filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC");
      assert.equal(items.length, 1);
      assert.equal(items[0].text, rejectedText);
      checkedItemId = items[0].id;
      value = { supported: false, itemResults: [{ itemId: checkedItemId, status: "UNSUPPORTED", rationale: rejectionReason,
        correctedText: "", issueType: "DETERMINISTIC_INCONSISTENCY", affectedFindingIds: [], affectedActionIds: [] }] };
    } else assert.fail(`Unexpected fixture request: ${schemaName}`);
    return { value, responseModel: profile.model, usage: { totalTokens: 100 } };
  } });

  assert.deepEqual(calls.map(({ schemaName }) => schemaName), ["solution_model", "domain_b_claims", "claim_verification", "readiness_synthesis", "narrative_fact_check"]);
  assert.notEqual(calls[1].provider, calls[2].provider);
  assert.notEqual(calls[3].provider, calls[4].provider);
  const recovered = validateReadinessPackage(restore(worker).result);
  assert.deepEqual(recovered, result);
  const { cognitive, coverageMatrix, publicationGate } = recovered;
  assert.equal(cognitive.factCheckIntegrity.valid, true);
  assert.equal(cognitive.narrative.quarantine?.status, "QUARANTINED");
  assert.deepEqual(cognitive.narrative.quarantine?.items, [{ itemId: checkedItemId, text: rejectedText, reason: rejectionReason }]);
  assert.ok(cognitive.narrative.items.every(({ supportStatus }) => supportStatus === "DETERMINISTIC"));
  assert.equal(publicationGate.status, "REPORT_WITH_LIMITATIONS");
  assert.ok(publicationGate.limitations.includes("NARRATIVE_ITEMS_QUARANTINED"));
  assert.deepEqual(cognitive.lockedFindings, decisionAtSynthesis.lockedFindings);
  assert.equal(cognitive.lockedFindings[0].statement, findingText);
  assert.deepEqual(recovered.recommendation, decisionAtSynthesis.recommendation);
  assert.equal(recovered.recommendation.formalApproval, false);
  assert.ok(recovered.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.equal(coverageMatrix.complete, false);
  assert.deepEqual(cognitive.budget.reviewedPartial.approval, approval);
  const deferredRows = coverageMatrix.entries.filter(({ evidenceStatus }) => evidenceStatus === "DEFERRED_BY_SCOPE");
  assert.deepEqual(deferredRows.map(({ objectId }) => objectId).sort(), deferred.flatMap(({ workItemIds }) => workItemIds).sort());
  assert.ok(deferredRows.every(({ status }) => status === "UNKNOWN"));
  assert.equal(criterionOutcomeRows(recovered).find(({ objectId }) => objectId === "CTRL-B2")?.outcome, "Independently verified work recorded");

  const browserReport = { replaceChildren() {}, innerHTML: "" };
  renderAssuranceSummary(browserReport, recovered);
  const html = standaloneReportHtml(recovered);
  assert.ok(html.includes(browserReport.innerHTML));
  assert.ok(html.includes("Quarantined narrative items are not shown"));
  assert.ok(html.includes("1 locked finding(s) in canonical JSON"));
  assert.ok(html.includes("Independently verified work recorded"));
  assert.ok(html.includes("Deferred by approved assessment scope"));
  assert.ok(!html.includes(rejectedText));
  assert.ok(!html.includes(rejectionReason));
  assert.equal(fetch.mock.callCount(), 0);
});

test("rendered verification samples size primary work, protected review, and eligible contingency attempts", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline scenario cannot fetch"); });
  const { run, ...options } = await landingFixture();
  const byPath = sourceUnitsByPath(run);
  const units = ["src/session-store.js", "src/session-cleanup.js", "src/unbounded-store.js"]
    .map((path) => byPath.get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE"));
  const [extractor, fallbackExtractor] = options.policy.candidates("DOMAIN_ASSESSMENT");
  const candidate = (profile, cited) => createGovernanceClaim({ claimType: "CONTROL_SUPPORT", statement: "Synthetic sizing candidate for session records.",
    sourceUnitIds: cited.map(({ id }) => id), evidenceQuotes: cited.map(({ id, content }) => ({ sourceUnitId: id, quote: content })),
    controlIds: ["CTRL-B2"], antiPatternIds: [], requirementIds: [], domains: ["B"]
  }, { provider: profile.provider, model: profile.model, profileId: profile.id, domain: "B" });
  const claims = [candidate(extractor, units.slice(0, 1)), candidate(fallbackExtractor, units)];
  const [twoRoutes, oneRoute] = claims.map((claim) => measureOfflineClaimVerification(run, claim, options).routes);
  assert.equal(twoRoutes.length, 2);
  assert.equal(oneRoute.length, 1);
  assert.equal(oneRoute[0].provider, twoRoutes[1].provider, "a fallback can occupy the first position for a different extractor");
  assert.ok(oneRoute[0].normal.estimatedInputTokens > twoRoutes[0].normal.estimatedInputTokens);
  const { claimVerification: supplied, ...estimates } = testWorkload.estimates;
  const claimVerificationSamples = { claims, primaryElapsedMs: 1250, contingencyAttemptElapsedMs: 4000 };
  const workload = { ...testWorkload, candidateClaims: 3, solutionFactVerification: false, estimates, claimVerificationSamples };
  const build = (scenario) => buildOfflineWholeRunExecutionPlan(run, { ...options, budget: new ModelBudget(modeledLimits).view(), workload: scenario });
  const plan = build(workload);
  const envelope = (index, kind) => {
    const sizes = [twoRoutes[index]?.[kind], oneRoute[index]?.[kind]].filter(Boolean);
    return { estimatedInputTokens: Math.max(...sizes.map((size) => size.estimatedInputTokens)),
      reservedOutputTokens: Math.max(...sizes.map((size) => size.reservedOutputTokens)), elapsedMs: 4000 };
  };
  const allEligibleAttempts = [0, 1].flatMap((index) => [envelope(index, "normal"), envelope(index, "repair")]);
  const primary = { ...allEligibleAttempts[0], elapsedMs: 1250 };
  assert.deepEqual(plan.sampledClaimVerification, { sampleCount: 2, primary, allEligibleAttempts });
  assert.equal(plan.volumeAssumptions.candidateClaims, 3);
  assert.equal(plan.status, "MODELED_ENVELOPE_FITS_OFFLINE");
  assert.equal(plan.authorizesExecution, false);
  const tokens = ({ estimatedInputTokens, reservedOutputTokens }) => estimatedInputTokens + reservedOutputTokens;
  assert.deepEqual(plan.primary.stages.VERIFICATION, { calls: 3, tokens: 3 * tokens(primary), elapsedMs: 3750 });
  assert.deepEqual(plan.independentReviewHeadroom.requiredByStage.VERIFICATION, { calls: 3, tokens: 3 * tokens(primary) });
  assert.equal(plan.contingency.stages.VERIFICATION.calls, 3 * (allEligibleAttempts.length + 2));
  assert.equal(plan.contingency.stages.VERIFICATION.tokens, 3 * (allEligibleAttempts.reduce((total, item) => total + tokens(item), 0) + 3000));
  assert.doesNotMatch(JSON.stringify(plan), /Synthetic sizing candidate|SOURCE_PACKET|INSERT INTO/);
  assert.throws(() => build({ ...workload, claimVerificationSamples: { ...claimVerificationSamples, primaryElapsedMs: undefined } }), /require explicit primary and contingency attempt times/);
  assert.throws(() => build({ ...workload, estimates: { ...estimates, claimVerification: supplied } }), /Specify either claim verification samples/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("extraction and review holds can exceed the run cap even when the primary work and holds each fit", async () => {
  const { run, ...options } = await landingFixture();
  const workload = { ...testWorkload, candidateClaims: 3 };
  const estimate = (maxCalls, maxTokens) => buildOfflineWholeRunExecutionPlan(run, { ...options, workload,
    budget: new ModelBudget({ ...modeledLimits, maxCalls, maxTokens }).view()
  });
  const generous = estimate(modeledLimits.maxCalls, modeledLimits.maxTokens);
  const { beforeClaimReview } = generous.primary;
  assert.deepEqual(beforeClaimReview.work, { calls: 14, tokens: generous.primary.stages.DOMAIN_ASSESSMENT.tokens + 4500 });
  assert.deepEqual(beforeClaimReview.required, { calls: 20, tokens: beforeClaimReview.work.tokens + 9000 });
  const { calls, tokens } = beforeClaimReview.required;
  const exact = estimate(calls, tokens);
  assert.equal(exact.primary.beforeClaimReview.status, "FITS_CONFIGURED_CAPS");
  const short = estimate(calls - 1, tokens - 1);
  assert.deepEqual(short.primary.violations, []);
  assert.equal(short.independentReviewHeadroom.status, "FITS_CONFIGURED_CAPS");
  assert.equal(short.primary.beforeClaimReview.status, "EXCEEDS_CONFIGURED_CAPS");
  assert.deepEqual(short.primary.beforeClaimReview.violations, [
    { scope: "RUN", metric: "calls", required: calls, limit: calls - 1 },
    { scope: "RUN", metric: "tokens", required: tokens, limit: tokens - 1 }
  ]);
  assert.equal(short.status, "DOES_NOT_FIT_MODELED_LIMITS");
  assert.equal(short.authorizesExecution, false);
});

test("review headroom scales with planned batches and reports a shortfall rather than reducing the allowance", async () => {
  const { run, ...options } = await landingFixture();
  const budgetOptions = { ...modeledLimits, maxCalls: 400 };
  const budget = new ModelBudget(budgetOptions).view();
  const { candidateClaims, ...base } = testWorkload;
  const firstAdjudication = { estimatedInputTokens: 700, reservedOutputTokens: 1300, elapsedMs: 1000 };
  const estimates = { ...base.estimates, claimAdjudication: {
    primary: firstAdjudication, allEligibleAttempts: [firstAdjudication, { ...firstAdjudication, elapsedMs: 120000 }]
  } };
  const workload = { ...base, maxDomainClaimsPerBatch: 2, estimates };
  const plan = buildOfflineWholeRunExecutionPlan(run, { ...options, budget, workload });
  const domainPlan = buildOfflineDomainExecutionPlan(run, { ...options, budget });
  const count = 2 * domainPlan.batches.filter(({ status }) => status === "PLANNED").length;
  assert.ok(domainPlan.batches.some(({ status }) => status === "NO_ROUTED_EVIDENCE"));
  assert.equal(plan.volumeAssumptions.candidateClaims, count);
  assert.equal(plan.volumeAssumptions.maxDomainClaimsPerBatch, 2);
  assert.equal(plan.independentReviewHeadroom.status, "FITS_CONFIGURED_CAPS");
  const protectedHeadroomByStage = plan.independentReviewHeadroom.requiredByStage;
  assert.deepEqual(protectedHeadroomByStage, {
    VERIFICATION: { calls: count, tokens: count * 1500 }, ADJUDICATION: { calls: count, tokens: count * 2000 }
  });
  assert.deepEqual(new ModelBudget({ ...budgetOptions, protectedHeadroomByStage }).remainingProtectedHeadroom(), protectedHeadroomByStage);
  const tighter = new ModelBudget({ ...budgetOptions, maxCalls: count * 2 - 1,
    maxCallsByStage: { VERIFICATION: count - 1 }, maxTokensByStage: { ADJUDICATION: count * 2000 - 1 }
  }).view();
  const constrained = buildOfflineWholeRunExecutionPlan(run, { ...options, budget: tighter, workload });
  assert.equal(constrained.status, "DOES_NOT_FIT_MODELED_LIMITS");
  assert.equal(constrained.independentReviewHeadroom.status, "EXCEEDS_CONFIGURED_CAPS");
  assert.deepEqual(constrained.independentReviewHeadroom.requiredByStage, protectedHeadroomByStage);
  assert.deepEqual(constrained.independentReviewHeadroom.violations, [
    { scope: "RUN", metric: "calls", required: count * 2, limit: count * 2 - 1 },
    { scope: "VERIFICATION", metric: "calls", required: count, limit: count - 1 },
    { scope: "ADJUDICATION", metric: "tokens", required: count * 2000, limit: count * 2000 - 1 }
  ]);
  assert.throws(() => buildOfflineWholeRunExecutionPlan(run, { ...options, budget, workload: { ...workload, candidateClaims } }), /Specify either/);
});

test("missing estimates are not treated as a whole-run fit, and explicit zero claims are not reported as missing", async () => {
  const { run, ...options } = await landingFixture();
  const budget = new ModelBudget(modeledLimits).view();
  const workload = { ...testWorkload, candidateClaims: 0, ambiguousRouting: false, solutionFactVerification: false, estimates: { synthesis: sampleEstimate } };
  const plan = buildOfflineWholeRunExecutionPlan(run, { ...options, budget, workload });
  assert.equal(plan.status, "WORKLOAD_BOUNDS_REQUIRED");
  assert.deepEqual(plan.primary.missing, ["solutionUnderstanding:ATTEMPTS", "factCheck:ATTEMPTS"]);
  assert.equal(plan.primary.stages.VERIFICATION, undefined);
  assert.equal(plan.contingency.stages.ADJUDICATION, undefined);
  assert.deepEqual(plan.independentReviewHeadroom, { status: "FITS_CONFIGURED_CAPS", requiredByStage: {}, missing: [], violations: [] });
  assert.deepEqual(plan.primary.beforeClaimReview.required, plan.primary.beforeClaimReview.work);
  assert.deepEqual(plan.primary.beforeClaimReview.missing, ["solutionUnderstanding:ATTEMPTS"]);
  const missing = buildOfflineWholeRunExecutionPlan(run, { ...options, budget,
    workload: { ...workload, candidateClaims: 1, estimates: { claimVerification: sampleEstimate } }
  });
  assert.equal(missing.independentReviewHeadroom.status, "WORKLOAD_BOUNDS_REQUIRED");
  assert.equal(missing.independentReviewHeadroom.requiredByStage, null);
  assert.deepEqual(missing.independentReviewHeadroom.missing, ["claimAdjudication:ATTEMPTS"]);
  const { beforeClaimReview } = missing.primary;
  assert.equal(beforeClaimReview.status, "WORKLOAD_BOUNDS_REQUIRED");
  assert.deepEqual(beforeClaimReview.missing, ["solutionUnderstanding:ATTEMPTS", "claimAdjudication:ATTEMPTS"]);
  assert.deepEqual(beforeClaimReview.required, { calls: beforeClaimReview.work.calls + 2, tokens: beforeClaimReview.work.tokens + 1500 });
  assert.doesNotMatch(JSON.stringify(plan), /DefiniteDemoOnlyProduction|INSERT INTO|SOURCE_PACKET/);
  assert.throws(() => buildOfflineWholeRunExecutionPlan(run, { ...options, budget, workload: { candidateClaims: -1 } }), /Invalid modeled candidate claim count/);
  const malformed = { ...workload, estimates: { synthesis: { primary: attempt, allEligibleAttempts: [attempt] } } };
  assert.throws(() => buildOfflineWholeRunExecutionPlan(run, { ...options, budget, workload: malformed }), /normal\/repair pair/);
});
