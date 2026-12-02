import assert from "node:assert/strict";
import test from "node:test";
import { assessmentStatusRows, renderAssuranceSummary, standaloneReportHtml } from "../public/report.js";
import { publicJsonValue } from "../public/content-policy.js";
import { validateExecutionApproval } from "../src/cognitive/contracts.js";
import { evaluatePublicationGate, validateFactCheckCompleteness } from "../src/cognitive/integrity.js";
import { modelPolicy } from "../src/cognitive/model-policy.js";
import { releaseLocalEvidenceForCognitiveExecution } from "../src/cognitive/orchestration.js";
import { executeCognitiveRun } from "../src/cognitive/pipeline.js";
import { confirmPreflightDossier, createPreflight } from "../src/cognitive/preflight.js";
import { deserializeDurableRun, serializeDurableRun } from "../src/cognitive/run-persistence.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { loadKnowledgeSnapshot } from "../src/knowledge/provider.js";
import { validateReadinessPackage } from "../src/readiness-package-contract.js";
import { SAMPLE_REQUEST } from "../src/sample.js";

const schemas = { CONTROLLED_SYNTHESIS: "readiness_synthesis", FINAL_FACT_CHECK: "narrative_fact_check" };
const prose = "The source coverage gate remains unresolved for this assessment.";
const discardedProse = "Synthetic narrative must not appear in the Assurance Summary.";
const usage = { inputTokens: 96, outputTokens: 32 };
const skipReason = "NO_ELIGIBLE_NARRATIVE_ITEMS";

function section(prompt, start, end) {
  const at = prompt.indexOf(`\n${start}\n`);
  const offset = at + start.length + 2;
  const limit = prompt.indexOf(`\n${end}`, offset);
  if (at < 0 || limit < 0) throw new Error("Synthetic request boundary not found");
  try { return JSON.parse(prompt.slice(offset, limit)); }
  catch { throw new Error("Synthetic request section was not valid JSON"); }
}

async function runFixture(scenario, knowledge, policy) {
  const dossier = structuredClone(SAMPLE_REQUEST.dossier);
  const run = await createPreflight({
    sources: [{ path: "src/theme.css", mimeType: "text/css", content: ":root { color-scheme: light; }" }],
    sourceIngestion: { items: [{ path: "docs/unavailable.rtf", disposition: "UNSUPPORTED_SOURCE_LIKE" }] }
  });
  await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile), approval: { confirmed: true, actorRef: "TEST_USER" } });
  run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers: ["OPENAI", "MOONSHOT", "XAI"] })) }, run);
  releaseLocalEvidenceForCognitiveExecution(run);
  assert.equal(run.localSourceUnits.length, 0);
  const checkpoints = Object.fromEntries(Object.keys(schemas).map((step) => [step, []]));
  let expectedGateId, decisionAtSynthesis, narrativeForCheck, generated = 0;
  const result = await executeCognitiveRun(run, { knowledge, policy, adaptiveDomainBatching: true, maxDomainClaimsPerBatch: 1,
    onCheckpoint: ({ step, status }) => { if (Object.hasOwn(checkpoints, step)) checkpoints[step].push({ status, at: performance.now() }); },
    transport: ({ schemaName, profile, prompt }) => {
      const response = { responseModel: profile.model, usage };
      if (schemaName === "solution_model") return { ...response, value: { facts: [], contradictions: [], unknowns: [] } };
      if (schemaName === schemas.CONTROLLED_SYNTHESIS) {
        const data = section(prompt, "LOCKED_DECISION_DATA", "END_LOCKED_DECISION_DATA");
        expectedGateId = data.hardGates.find(({ code }) => code === "SOURCE_COVERAGE_INCOMPLETE")?.id;
        decisionAtSynthesis = data.recommendation;
        if (scenario === "SYNTHESIS_FAILED") throw Object.assign(new Error("Synthetic provider failure"), { statusCode: 503 });
        const items = scenario === "EMPTY" ? [] : [{ id: "fixture-draft", section: "DOMAIN_NARRATIVE", domain: "A", authority: null,
          text: scenario === "CHECKED_SUPPORTED" ? prose : discardedProse,
          findingIds: [], controlIds: [], evidenceIds: [], actionIds: [], gateIds: scenario === "LOCALLY_REJECTED" ? [] : [expectedGateId] }];
        generated = items.length;
        return { ...response, value: { items } };
      }
      if (schemaName === schemas.FINAL_FACT_CHECK) {
        narrativeForCheck = section(prompt, "SYNTHESIS", "LOCKED_FINDINGS");
        const items = narrativeForCheck.items.filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC");
        if (scenario === "CHECK_MISSING_RESULTS") return { ...response, value: { supported: true, itemResults: [] } };
        const supported = scenario !== "CHECKED_UNSUPPORTED";
        return { ...response, value: { supported, itemResults: items.map(({ id }) => ({
          itemId: id, status: supported ? "SUPPORTED" : "UNSUPPORTED", rationale: supported ? "Supported by the scoped deterministic gate." : "No supporting statement established.",
          correctedText: "", issueType: supported ? null : "DETERMINISTIC_INCONSISTENCY", affectedFindingIds: [], affectedActionIds: []
        })) } };
      }
      throw new Error("Unexpected benchmark request");
    }
  });
  validateReadinessPackage(result);
  assert.equal(run.status, "COMPLETED");
  assert.equal(result.cognitive.coverage.complete, false);
  assert.equal(result.coverageMatrix.complete, false);
  assert.equal(result.cognitive.lockedFindings.length, 0);
  assert.equal(result.actions.length, 0);
  assert.ok(expectedGateId);
  assert.ok(result.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.ok(["HUMAN_REVIEW_REQUIRED", "BLOCKED_IN_CURRENT_FORM"].includes(result.recommendation.outcome));
  assert.equal(result.recommendation.formalApproval, false);
  assert.equal(result.recommendation.outcome, decisionAtSynthesis?.outcome);
  assert.equal(result.recommendation.rationale === decisionAtSynthesis?.rationale, true);
  assert.equal(result.cognitive.factCheckIntegrity.valid, scenario !== "CHECK_MISSING_RESULTS");
  const traces = result.cognitive.modelExecutionTrace;
  const stages = Object.fromEntries(Object.entries(schemas).map(([step, schema]) => {
    const windows = checkpoints[step];
    const attempts = traces.filter(({ schemaName }) => schemaName === schema);
    const attempt = attempts[0];
    return [step, { calls: attempts.length, checkpointStatuses: windows.map(({ status }) => status),
      checkpointMs: windows.length > 1 ? Number((windows[1].at - windows[0].at).toFixed(2)) : null,
      estimatedInputTokens: attempt?.requestSize.estimatedInputTokens ?? null, reservedOutputTokens: attempt?.requestSize.reservedOutputTokens ?? null,
      mockedReportedTotalTokens: attempt?.usage?.totalTokens ?? null }];
  }));
  return { run, result, expectedGateId, narrativeForCheck, generated, stages };
}

function publicationWithoutExternalCheck(cognitive) {
  // Test-only counterfactual: at this boundary we know exactly what the sanitizer admitted.
  // Local empty-set validation only describes those inputs; it never verifies prose.
  const factCheckIntegrity = validateFactCheckCompleteness(cognitive.narrative, { supported: true, itemResults: [] });
  return evaluatePublicationGate({ ...cognitive, factCheckIntegrity });
}

for (const [scenario, generatedCount, eligible, published, quarantined, skip] of [
  ["EMPTY", 0, 0, 0, false, true], ["LOCALLY_REJECTED", 1, 0, 0, true, true],
  ["CHECKED_UNSUPPORTED", 1, 1, 0, true, false], ["CHECKED_SUPPORTED", 1, 1, 1, false, false],
  ["SYNTHESIS_FAILED", 0, 0, 0, false, false], ["CHECK_MISSING_RESULTS", 1, 1, 0, true, false]
]) {
  test(`Step C final stage benchmark: ${scenario}`, async (t) => {
    const noFetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline benchmark cannot fetch"); });
    const knowledge = await loadKnowledgeSnapshot({ env: {} });
    const policy = modelPolicy({ OPENAI_API_KEY: "fixture-openai", MOONSHOT_API_KEY: "fixture-moonshot", XAI_API_KEY: "fixture-xai" });
    const { run, result, expectedGateId, narrativeForCheck, generated, stages } = await runFixture(scenario, knowledge, policy);
    const { cognitive } = result;
    const eligibleItems = (narrativeForCheck?.items ?? cognitive.narrative.items).filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC");
    const synthesisFailed = scenario === "SYNTHESIS_FAILED";
    const synthesisCalls = synthesisFailed ? 2 : 1;
    assert.equal(stages.CONTROLLED_SYNTHESIS.calls, synthesisCalls);
    assert.ok(stages.CONTROLLED_SYNTHESIS.estimatedInputTokens > 0);
    const traces = cognitive.modelExecutionTrace;
    assert.deepEqual(traces.map(({ schemaName }) => schemaName), ["solution_model",
      ...Array(synthesisCalls).fill(schemas.CONTROLLED_SYNTHESIS), ...(skip ? [] : [schemas.FINAL_FACT_CHECK])]);
    assert.ok(traces.slice(1, synthesisCalls + 1).every(({ status }) => status === (synthesisFailed ? "FAILED" : "COMPLETED")));
    assert.equal(cognitive.coverage.failedStages.includes("CONTROLLED_SYNTHESIS"), synthesisFailed);
    const check = stages.FINAL_FACT_CHECK;
    assert.equal(check.calls, skip ? 0 : 1);
    assert.deepEqual(check.checkpointStatuses, skip ? ["SKIPPED"] : ["RUNNING", "COMPLETED"]);
    assert.equal(check.mockedReportedTotalTokens, skip ? null : 128);
    assert.equal(cognitive.budget.callsByStage.FACT_CHECK ?? 0, check.calls);
    const telemetry = cognitive.coverage.verificationTelemetry;
    assert.equal(telemetry.branches.FINAL_FACT_CHECK.status, skip ? "SKIPPED" : "COMPLETED");
    assert.equal(telemetry.branches.FINAL_FACT_CHECK.skipReason, skip ? skipReason : null);
    assert.equal(telemetry.branches.FINAL_FACT_CHECK.providerAttempts, check.calls);
    assert.equal(telemetry.branches.FINAL_FACT_CHECK.usageAvailability, skip ? "NOT_ATTEMPTED" : "AVAILABLE");
    assert.equal(telemetry.narrativeFactCheckIntegrityValid, skip ? null : scenario !== "CHECK_MISSING_RESULTS");
    const checkedItems = cognitive.narrative.items.filter(({ supportStatus }) => supportStatus === "FACT_CHECKED");
    assert.equal(generated, generatedCount);
    assert.equal(eligibleItems.length, eligible);
    assert.equal(checkedItems.length, published);
    assert.equal(cognitive.narrative.items.filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC").length, published);
    assert.equal(result.publicationGate.limitations.includes("NARRATIVE_ITEMS_QUARANTINED"), quarantined);
    const recovered = deserializeDurableRun(serializeDurableRun(run));
    const delivered = JSON.parse(JSON.stringify(publicJsonValue(recovered.result)));
    validateReadinessPackage(delivered);
    assert.deepEqual(delivered, result);
    const step = recovered.stepLedger.records.find(({ step }) => step === "FINAL_FACT_CHECK");
    assert.equal(step.status, skip ? "SKIPPED" : "COMPLETED");
    assert.equal(step.attempt, skip ? 0 : 1);
    const publication = Object.fromEntries(assessmentStatusRows(delivered)).Publication;
    assert.equal(publication.includes("Final fact check not run"), skip);
    assert.equal(publication.includes("Quarantined narrative items are not shown"), quarantined);
    assert.equal(publication.includes("Generated narrative withheld"), scenario === "CHECK_MISSING_RESULTS");
    const html = standaloneReportHtml(delivered);
    const root = { replaceChildren() {}, innerHTML: "" };
    renderAssuranceSummary(root, delivered);
    assert.ok(html.includes(root.innerHTML), "browser and print use the same result wording as standalone HTML");
    assert.equal(html.includes("Final fact check not run: no generated narrative was eligible for independent checking."), skip);
    assert.match(html, /SOURCE_COVERAGE_INCOMPLETE/);
    assert.match(html, /Cognitive result returned; assessment incomplete/);
    assert.equal(html.includes("Quarantined narrative items are not shown"), quarantined);
    assert.ok(!html.includes(discardedProse));
    assert.equal(html.includes(prose), Boolean(published));
    // Evaluate the input to verification, not the post-rejection deterministic output.
    const withoutCheck = publicationWithoutExternalCheck({ ...cognitive, narrative: narrativeForCheck ?? cognitive.narrative });
    if (eligible) {
      const [candidate] = eligibleItems;
      assert.notEqual(traces[1].provider, traces[2].provider);
      assert.deepEqual(candidate.gateIds, [expectedGateId]);
      if (scenario === "CHECK_MISSING_RESULTS") {
        assert.deepEqual(cognitive.factCheckIntegrity.missing, [candidate.id]);
        assert.equal(result.publicationGate.status, "REPORT_WITHHELD");
      } else {
        assert.equal(cognitive.factCheck.itemResults[0].itemId, candidate.id);
      }
      assert.equal(withoutCheck.status, "REPORT_WITHHELD");
      assert.ok(withoutCheck.blockers.includes("FACT_CHECK_INCOMPLETE_OR_INCONSISTENT"));
      if (published) assert.equal(checkedItems[0].id, candidate.id);
    } else {
      assert.deepEqual(cognitive.factCheck.itemResults, []);
      assert.deepEqual(withoutCheck, result.publicationGate);
      assert.equal(result.assuranceSummary.assessmentMode, "DETERMINISTIC_ONLY");
    }
    if (skip) {
      assert.equal(narrativeForCheck, undefined);
      assert.equal(check.estimatedInputTokens, null);
      assert.equal(check.reservedOutputTokens, null);
      assert.deepEqual(cognitive.factCheck, { supported: false, itemResults: [], limitation: skipReason });
      assert.equal(result.publicationGate.status, "REPORT_WITH_LIMITATIONS");
      assert.equal(step.startedAt, null);
      assert.deepEqual(step.detail, { reason: skipReason });
      assert.equal(recovered.result.cognitive.factCheck.limitation, skipReason);
    } else {
      assert.notEqual(cognitive.factCheck.limitation, skipReason);
    }
    assert.equal(noFetch.mock.callCount(), 0);
    t.diagnostic(JSON.stringify({ scenario, knowledgeVersion: knowledge.version, generated, eligible, published, quarantined, lockedFindings: 0,
      publication: result.publicationGate.status, stages }));
  });
}
