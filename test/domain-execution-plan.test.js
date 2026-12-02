import assert from "node:assert/strict";
import test from "node:test";
import { DOMAINS } from "../src/contracts.js";
import { sha256 } from "../src/core/hash.js";
import { createGovernanceClaim, validateExecutionApproval } from "../src/cognitive/contracts.js";
import { auditOfflineDomainBindings, buildOfflineDomainExecutionPlan, compareOfflineBroadHintReview, evaluateDomainFeasibility } from "../src/cognitive/domain-execution-plan.js";
import { assessmentWorkItems } from "../src/cognitive/integrity.js";
import { modelPolicy } from "../src/cognitive/model-policy.js";
import { releaseLocalEvidenceForCognitiveExecution } from "../src/cognitive/orchestration.js";
import { checkCognitiveAdmission, executeCognitiveRun, measureOfflineClaimVerification } from "../src/cognitive/pipeline.js";
import { confirmPreflightDossier, createPreflight } from "../src/cognitive/preflight.js";
import { serializeProviderRequest } from "../src/cognitive/provider-adapters.js";
import { ModelBudget } from "../src/cognitive/provider-client.js";
import { buildOfflineWholeRunExecutionPlan } from "../src/cognitive/whole-run-feasibility.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { loadKnowledgeSnapshot } from "../src/knowledge/provider.js";
import { SAMPLE_REQUEST } from "../src/sample.js";
import { criterionOutcomeRows } from "../public/report.js";
import { REPOSITORY_SCOPE_VERSION } from "../public/upload-types.js";

const policy = modelPolicy({ OPENAI_API_KEY: "test", XAI_API_KEY: "test", MOONSHOT_API_KEY: "test" });
const allProviders = ["OPENAI", "XAI", "MOONSHOT"];

async function landingFixture(extraSources = []) {
  const code = (path, content) => ({ path, content, mimeType: "application/javascript" });
  const sources = [
    { path: "README.md", mimeType: "text/markdown", content: "# Landing Service\n\nAccountable owner: Runtime team\n\nReview the local inventory for operational follow-up." },
    code("public/demo-loader.js", 'export const loadDemo = () => fetch("/examples/demo-inventory.json");'),
    code("src/session-store.js", "export function save(pool, input) { return pool.query('INSERT INTO chat_sessions VALUES ($1)', [input]); }"),
    code("src/session-cleanup.js", "export function purge(pool) { return pool.query('DELETE FROM chat_sessions WHERE expires_at <= NOW()'); }"),
    code("src/unbounded-store.js", "export function save(pool, input) { return pool.query('INSERT INTO audit_transcripts VALUES ($1)', [input]); }"),
    { path: "examples/demo-inventory.json", mimeType: "application/json", content: '{"environment":"DefiniteDemoOnlyProduction"}' },
    ...extraSources
  ];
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
  const { run, ...options } = await landingFixture(sources);
  const plan = buildOfflineDomainExecutionPlan(run, options);
  const byPath = sourceUnitsByPath(run);
  const linked = sources.map(({ path }) => byPath.get(path).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE").id);
  const batch = plan.batches.find(({ workItemIds }) => workItemIds.includes("CTRL-B2"));
  assert.equal(batch.status, "BLOCKED");
  assert.equal(batch.reason, "DOMAIN_REQUEST_TOO_LARGE");
  assert.ok(linked.every((id) => batch.sourceUnitIds.includes(id)));
  assert.ok(plan.feasibility.maxInputTokens > 12_000);
  assert.equal(plan.feasibility.status, "DOES_NOT_FIT_DOMAIN_TARGETS");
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
