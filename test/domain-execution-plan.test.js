import assert from "node:assert/strict";
import test from "node:test";
import { DOMAINS } from "../src/contracts.js";
import { createGovernanceClaim, validateExecutionApproval } from "../src/cognitive/contracts.js";
import { buildOfflineDomainExecutionPlan, evaluateDomainFeasibility } from "../src/cognitive/domain-execution-plan.js";
import { assessmentWorkItems } from "../src/cognitive/integrity.js";
import { modelPolicy } from "../src/cognitive/model-policy.js";
import { measureOfflineClaimVerification } from "../src/cognitive/pipeline.js";
import { confirmPreflightDossier, createPreflight } from "../src/cognitive/preflight.js";
import { ModelBudget } from "../src/cognitive/provider-client.js";
import { buildOfflineWholeRunExecutionPlan } from "../src/cognitive/whole-run-feasibility.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { loadKnowledgeSnapshot } from "../src/knowledge/provider.js";
import { SAMPLE_REQUEST } from "../src/sample.js";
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
  assert.equal(plan.primary.stages.DOMAIN_ASSESSMENT.calls, 12);
  assert.equal(plan.primary.calls, 15); // Includes known bookend calls even though they lack size estimates.
  assert.equal(plan.contingency.stages.DOMAIN_ASSESSMENT.calls, 48);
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
  assert.equal(plan.primary.calls, 18);
  assert.equal(plan.contingency.calls, 70);
  assert.equal(plan.contingency.stages.DOMAIN_ASSESSMENT.calls, 50);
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
  assert.deepEqual(beforeClaimReview.work, { calls: 54, tokens: plan.contingency.stages.DOMAIN_ASSESSMENT.tokens + 6000 });
  assert.deepEqual(beforeClaimReview.required, { calls: 56, tokens: beforeClaimReview.work.tokens + 3000 });
  const tighter = new ModelBudget({ ...modeledLimits, maxCallsByStage: { DOMAIN_ASSESSMENT: 48 }, maxTokensByStage: { VERIFICATION: 4499 } }).view();
  const constrained = buildOfflineWholeRunExecutionPlan(run, { ...options, budget: tighter, workload: testWorkload });
  assert.equal(constrained.independentReviewHeadroom.status, "FITS_CONFIGURED_CAPS");
  assert.equal(constrained.primary.beforeClaimReview.status, "FITS_CONFIGURED_CAPS");
  assert.deepEqual(constrained.contingency.beforeClaimReview.violations, [
    { scope: "VERIFICATION", metric: "tokens", required: 4500, limit: 4499 }
  ]);
  assert.deepEqual(constrained.contingency.violations, [
    { scope: "VERIFICATION", metric: "tokens", required: 9000, limit: 4499 },
    { scope: "DOMAIN_ASSESSMENT", metric: "calls", required: 50, limit: 48 }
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
  assert.deepEqual(beforeClaimReview.work, { calls: 15, tokens: generous.primary.stages.DOMAIN_ASSESSMENT.tokens + 4500 });
  assert.deepEqual(beforeClaimReview.required, { calls: 21, tokens: beforeClaimReview.work.tokens + 9000 });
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
