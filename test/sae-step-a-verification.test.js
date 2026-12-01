import assert from "node:assert/strict";
import test from "node:test";
import { validateExecutionApproval } from "../src/cognitive/contracts.js";
import { classifyCognitiveFailure } from "../src/cognitive/failure-policy.js";
import { modelPolicy } from "../src/cognitive/model-policy.js";
import { releaseLocalEvidenceForCognitiveExecution } from "../src/cognitive/orchestration.js";
import { executeCognitiveRun } from "../src/cognitive/pipeline.js";
import { confirmPreflightDossier, createPreflight } from "../src/cognitive/preflight.js";
import { ModelBudget, StructuredModelClient } from "../src/cognitive/provider-client.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { loadKnowledgeSnapshot } from "../src/knowledge/provider.js";
import { SAMPLE_REQUEST } from "../src/sample.js";
import { assessmentStatusRows } from "../public/report.js";

const schema = "solution_fact_verification";
const stage = "SOLUTION_FACT_VERIFICATION";
const parent = "SOLUTION_UNDERSTANDING";
const usage = { inputTokens: 100, outputTokens: 25, totalTokens: 125 };
const credentialFlags = { OPENAI_API_KEY: "offline-test", XAI_API_KEY: "offline-test", MOONSHOT_API_KEY: "offline-test" };
const providers = ["OPENAI", "MOONSHOT", "XAI"];
const rawMarker = "SyntheticLocalSourceSentinel";
const responseMarker = "SyntheticResponseSentinel";
const errorMarker = "SyntheticRawErrorSentinel";

async function approvedRun(denyVerifier) {
  const dossier = structuredClone(SAMPLE_REQUEST.dossier);
  const options = { maxPacketChars: 1, now: new Date("2026-08-05T08:00:00Z") }; // Isolate the exact cited unit's authorization.
  const run = await createPreflight({ sources: [{ path: "src/session-store.js", mimeType: "application/javascript",
    content: `// ${rawMarker}\nexport function save(pool, input) { return pool.query('INSERT INTO chat_sessions VALUES ($1)', [input]); }` }] }, options);
  await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile),
    approval: { confirmed: true, actorRef: "TEST_USER" } }, options);
  const packet = run.packets.find(({ sourceUnits }) => sourceUnits.some(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE"));
  assert.equal(packet?.sourceUnits.length, 1);
  run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id,
    providers: denyVerifier && id === packet.id ? ["MOONSHOT"] : providers })) }, run);
  releaseLocalEvidenceForCognitiveExecution(run);
  assert.equal(run.localSourceUnits.length, 0);
  return { run, unit: packet.sourceUnits[0] };
}

class VerificationClient extends StructuredModelClient {
  constructor(options, observation) {
    super(options);
    this.observation = observation;
  }

  async generate(request) {
    if (request.schemaName !== schema) return super.generate(request);
    const o = this.observation;
    o.generationCalls += 1;
    try { return await super.generate(request); }
    catch (error) {
      o.failureCode = classifyCognitiveFailure(error).code;
      throw error;
    } finally { o.windowMs = performance.now() - o.started; }
  }
}

function observeRoute(base, o) {
  return { ...base, candidates(role, options) {
    if (role !== "VERIFICATION" || !o.parentOpen) return base.candidates(role, options);
    o.started = performance.now();
    o.routeChecks += 1;
    try { return base.candidates(role, options); }
    catch (error) {
      // Ask the same real policy with only the packet filter removed; publish only the derived category.
      try {
        base.candidates(role, { ...options, allowedProviders: undefined });
        o.routeReason = "PACKET_AUTHORIZATION_HAS_NO_INDEPENDENT_ROUTE";
      } catch { o.routeReason = "INDEPENDENT_ROUTE_UNAVAILABLE"; }
      o.failureCode = classifyCognitiveFailure(error).code;
      o.windowMs = performance.now() - o.started;
      throw error;
    }
  } };
}

function tokenBudget(scenario) {
  const caps = new ModelBudget().view();
  if (scenario === "call-budget") return new ModelBudget({ maxCallsByStage: { ...caps.maxCallsByStage, VERIFICATION: 0 } });
  if (scenario === "request-size") return new ModelBudget({ maxTokensByStage: { ...caps.maxTokensByStage, VERIFICATION: 6000 } });
  return new ModelBudget();
}

function transportFor(scenario, unit, o) {
  return ({ profile, schemaName, prompt, routeAttempt }) => {
    o.sawRaw ||= prompt.includes(rawMarker);
    const response = (value, reported = usage) => ({ value, responseModel: profile.model, usage: reported });
    if (schemaName === "solution_model") {
      o.extractor = profile.provider;
      assert.ok(prompt.includes(`SOURCE_UNIT ${unit.id}\n`));
      const quote = scenario === "invalid-local-citation" ? "No such quote" : unit.content.slice(0, 44);
      const facts = scenario === "none" ? [] : [{ factClass: "OBSERVED", category: "data handling", statement: responseMarker,
        sourceUnitIds: [unit.id], evidenceQuotes: [{ sourceUnitId: unit.id, quote }] }];
      return response({ facts, contradictions: [], unknowns: [] });
    }
    if (schemaName === schema) {
      o.transportCalls += 1;
      assert.notEqual(profile.provider, o.extractor);
      const candidates = JSON.parse(prompt.split("\nSOLUTION_FACT_CANDIDATES\n")[1].split("\nSOURCE_PACKET\n")[0]);
      assert.equal(candidates.length, 1);
      assert.deepEqual(Array.from(prompt.matchAll(/^SOURCE_UNIT (unit-[a-f0-9]+)$/gm), ([, id]) => id), [unit.id]);
      if (scenario === "provider-error" || scenario === "fallback-success" && routeAttempt === 0) {
        throw Object.assign(new Error(errorMarker), { statusCode: 429 });
      }
      if (scenario === "invalid-response") return response({}, null);
      const rejected = scenario === "rejected";
      const result = { factId: candidates[0].id, status: rejected ? "UNSUPPORTED" : "SUPPORTED", rationale: responseMarker,
        checkedSourceUnitIds: [unit.id], conflictingSourceUnitIds: [] };
      if (scenario === "out-of-scope-result") result.checkedSourceUnitIds = ["not-in-the-approved-packet"];
      return response({ factResults: scenario === "missing-result" ? [] : [result] });
    }
    if (/^domain_[a-f]_claims$/.test(schemaName)) return response({ claims: [] });
    if (schemaName === "semantic_packet_routing") return response({ routes: [] });
    if (schemaName === "readiness_synthesis") return response({ items: [] });
    if (schemaName === "narrative_fact_check") return response({ supported: true, itemResults: [] });
    assert.fail("unexpected synthetic transport stage");
  };
}

function diagnostic(result, run, o, reservation) {
  const { solutionModel: model, coverage, modelExecutionTrace, transmissionManifest } = result.cognitive;
  const markers = coverage.failedStages.filter((name) => name === stage || name === `${stage}_INCOMPLETE`);
  const eligible = model.candidateFacts.filter(({ status }) => status === "CANDIDATE").length;
  const verified = model.verifiedFacts.filter(({ status }) => status === "VERIFIED").length;
  const unresolved = model.unresolvedFacts.length;
  const traces = modelExecutionTrace.filter(({ schemaName }) => schemaName === schema);
  const reason = !eligible ? (unresolved ? "LOCAL_CITATION_REJECTED" : "NO_ELIGIBLE_CANDIDATES")
    : markers.includes(stage) ? (o.routeReason ?? reservation?.reason ?? o.failureCode)
      : markers.includes(`${stage}_INCOMPLETE`) ? model.integrityIssues[0]?.code
        : verified === eligible ? "INDEPENDENTLY_SUPPORTED"
          : model.factVerificationRecords.some(({ status }) => status === "UNSUPPORTED") ? "VERIFIER_REJECTED" : "CHECKED_CITATIONS_OUT_OF_SCOPE";
  return {
    outcome: !eligible ? "NOT_ATTEMPTED" : markers.includes(stage) ? (traces.length ? "ATTEMPT_FAILED" : "BLOCKED_BEFORE_TRANSPORT")
      : markers.length ? "INCOMPLETE_RESULTS" : verified === eligible ? "VERIFIED" : "RESULT_REJECTED",
    reason, parentStatus: o.parentStatus, runStatus: run.status, failedStages: markers,
    work: { eligible, verified, unresolved, lockedFindings: result.cognitive.lockedFindings.length, integrityIssues: model.integrityIssues.length },
    routeChecks: o.routeChecks, generationCalls: o.generationCalls, reservation, interceptedFailureCode: o.failureCode ?? null,
    attemptFailureCodes: traces.map(({ failureCode }) => failureCode).filter(Boolean),
    attempts: { transport: o.transportCalls, transmissions: transmissionManifest.filter((item) => item.stage === stage).length,
      timelyCompleted: traces.filter(({ status }) => status === "COMPLETED").length, failed: traces.filter(({ status }) => status === "FAILED").length,
      withReportedUsage: traces.filter(({ usage: reported }) => reported?.totalTokens != null).length,
      withoutReportedUsage: traces.filter(({ usage: reported }) => reported?.totalTokens == null).length,
      repairs: traces.filter(({ retry }) => retry > 0).length, fallback: traces.filter(({ routeAttempt }) => routeAttempt > 0).length,
      elapsedMs: traces.length ? traces.reduce((sum, { latencyMs }) => sum + latencyMs, 0) : null },
    elapsedMs: { routeAndClient: o.windowMs == null ? null : Math.round(o.windowMs * 100) / 100, parentWindow: Math.round(o.parentMs * 100) / 100 }
  };
}

const cases = [
  // name, outcome, reason, failed-stage suffix (null = none), attempt/completed/usage/repairs/fallback, unresolved
  ["none", "NOT_ATTEMPTED", "NO_ELIGIBLE_CANDIDATES", null, [0, 0, 0, 0, 0], 0],
  ["invalid-local-citation", "NOT_ATTEMPTED", "LOCAL_CITATION_REJECTED", null, [0, 0, 0, 0, 0], 1],
  ["no-independent-route", "BLOCKED_BEFORE_TRANSPORT", "INDEPENDENT_ROUTE_UNAVAILABLE", "", [0, 0, 0, 0, 0], 1],
  ["not-authorized", "BLOCKED_BEFORE_TRANSPORT", "PACKET_AUTHORIZATION_HAS_NO_INDEPENDENT_ROUTE", "", [0, 0, 0, 0, 0], 1],
  ["call-budget", "BLOCKED_BEFORE_TRANSPORT", "CALL_CAP", "", [0, 0, 0, 0, 0], 1],
  ["request-size", "BLOCKED_BEFORE_TRANSPORT", "RENDERED_TOKEN_RESERVATION", "", [0, 0, 0, 0, 0], 1],
  ["provider-error", "ATTEMPT_FAILED", "PROVIDER_RATE_LIMITED", "", [2, 0, 0, 0, 1], 1],
  ["invalid-response", "ATTEMPT_FAILED", "STRUCTURED_OUTPUT_INVALID", "", [4, 0, 0, 2, 2], 1],
  ["missing-result", "INCOMPLETE_RESULTS", "MISSING_SOLUTION_FACT_RESULT", "_INCOMPLETE", [1, 1, 1, 0, 0], 1],
  ["rejected", "RESULT_REJECTED", "VERIFIER_REJECTED", null, [1, 1, 1, 0, 0], 1],
  ["out-of-scope-result", "RESULT_REJECTED", "CHECKED_CITATIONS_OUT_OF_SCOPE", null, [1, 1, 1, 0, 0], 1],
  ["fallback-success", "VERIFIED", "INDEPENDENTLY_SUPPORTED", null, [2, 1, 1, 0, 1], 0],
  ["success", "VERIFIED", "INDEPENDENTLY_SUPPORTED", null, [1, 1, 1, 0, 0], 0]
];

test("Step A: solution fact verification distinguishes branch outcome from parent completion", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline only"); });
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  for (const [scenario, outcome, reason, stageSuffix, counts, unresolved] of cases) await t.test(scenario, async (t) => {
    const { run, unit } = await approvedRun(scenario === "not-authorized");
    const env = scenario === "no-independent-route" ? { ...credentialFlags, QUALITY_CHECKER_PROVIDER: "MOONSHOT", QUALITY_CHECKER_MODEL: "kimi-k3",
      QUALITY_CHECKER_FALLBACK_PROVIDER: "MOONSHOT", QUALITY_CHECKER_FALLBACK_MODEL: "kimi-k3" } : credentialFlags;
    const o = { parentOpen: false, routeChecks: 0, generationCalls: 0, transportCalls: 0 };
    const policy = observeRoute(modelPolicy(env), o);
    const budget = tokenBudget(scenario);
    let reservation = null;
    const reserve = budget.reserve.bind(budget);
    // Keep request and exception content private. Capture only measured size and the applicable configured constraint.
    t.mock.method(budget, "reserve", (role, size, options) => {
      try { return reserve(role, size, options); }
      catch (error) {
        if (role === "VERIFICATION" && o.parentOpen && classifyCognitiveFailure(error).code === "COGNITIVE_BUDGET_EXHAUSTED") {
          const tokens = size.estimatedInputTokens + size.reservedOutputTokens;
          reservation = { tokens, reason: budget.maxCallsByStage[role] === 0 ? "CALL_CAP" : "RENDERED_TOKEN_RESERVATION" };
          if (reservation.reason === "RENDERED_TOKEN_RESERVATION") assert.ok(tokens > budget.maxTokensByStage[role]);
        }
        throw error;
      }
    });
    const client = new VerificationClient({ policy, budget, transport: transportFor(scenario, unit, o) }, o);
    const result = await executeCognitiveRun(run, { knowledge, policy, client, onCheckpoint({ step, status }) {
      if (step !== parent) return;
      if (status === "RUNNING") { o.parentOpen = true; o.parentStarted = performance.now(); }
      else { o.parentOpen = false; o.parentStatus = status; o.parentMs = performance.now() - o.parentStarted; }
    } });
    const data = diagnostic(result, run, o, reservation);
    assert.equal(o.sawRaw, false, "raw fixture text reached the transport");
    assert.equal(result.cognitive.solutionModel.facts.length, outcome === "VERIFIED" ? 1 : 0);
    assert.equal(data.outcome, outcome);
    assert.equal(data.reason, reason);
    const solutionFactLine = Object.fromEntries(assessmentStatusRows(result))["Solution fact verification"];
    const expectedLabel = {
      NOT_ATTEMPTED: /No eligible solution facts; verification was not attempted/,
      BLOCKED_BEFORE_TRANSPORT: /did not reach provider transport/,
      ATTEMPT_FAILED: /Verification attempt failed/,
      INCOMPLETE_RESULTS: /returned incomplete or inconsistent results/,
      RESULT_REJECTED: /0 of 1 eligible .*the rest were not accepted/,
      VERIFIED: /1 of 1 eligible .*independently verified/
    }[outcome];
    assert.match(solutionFactLine, expectedLabel);
    assert.deepEqual(data.failedStages, stageSuffix === null ? [] : [`${stage}${stageSuffix}`]);
    assert.equal(data.parentStatus, "COMPLETED");
    assert.equal(data.runStatus, "COMPLETED");
    const [transport, timelyCompleted, withReportedUsage, repairs, fallback] = counts;
    assert.deepEqual({ ...data.attempts, elapsedMs: undefined }, { transport, transmissions: transport, timelyCompleted,
      failed: transport - timelyCompleted, withReportedUsage, withoutReportedUsage: transport - withReportedUsage, repairs, fallback, elapsedMs: undefined });
    assert.equal(data.routeChecks, outcome === "NOT_ATTEMPTED" ? 0 : 1);
    assert.equal(data.generationCalls, outcome === "NOT_ATTEMPTED" || o.routeReason ? 0 : 1);
    assert.equal(data.work.verified, outcome === "VERIFIED" ? 1 : 0);
    assert.equal(data.work.unresolved, unresolved);
    assert.equal(data.work.lockedFindings, 0);
    assert.equal(data.work.eligible, outcome === "NOT_ATTEMPTED" ? 0 : 1);
    assert.equal(data.work.integrityIssues, stageSuffix === null ? 0 : 1);
    assert.equal(data.elapsedMs.routeAndClient == null, outcome === "NOT_ATTEMPTED");
    assert.equal(data.attempts.elapsedMs == null, transport === 0);
    if (outcome === "VERIFIED") {
      assert.deepEqual(result.cognitive.solutionModel.factVerificationRecords[0].checkedSourceUnitIds, [unit.id]);
      assert.notEqual(result.cognitive.solutionModel.factVerificationRecords[0].verifierProvider, o.extractor);
    }
    const printable = JSON.stringify(data);
    for (const marker of [rawMarker, responseMarker, errorMarker]) assert.ok(!printable.includes(marker));
    t.diagnostic(printable);
  });
  assert.equal(fetch.mock.callCount(), 0);
});
