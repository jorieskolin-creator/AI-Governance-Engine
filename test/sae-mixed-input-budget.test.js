import assert from "node:assert/strict";
import test from "node:test";
import PDFDocument from "pdfkit";
import { approvedBudgetScenario, budgetReviewLimits, buildBudgetReview, modelBudgetForReview } from "../src/cognitive/budget-review.js";
import { validateExecutionApproval } from "../src/cognitive/contracts.js";
import { buildOfflineDomainExecutionPlan, domainExecutionWorkHash } from "../src/cognitive/domain-execution-plan.js";
import { modelPolicy } from "../src/cognitive/model-policy.js";
import { releaseLocalEvidenceForCognitiveExecution } from "../src/cognitive/orchestration.js";
import { executeCognitiveRun } from "../src/cognitive/pipeline.js";
import { confirmPreflightDossier, createPreflight } from "../src/cognitive/preflight.js";
import { ModelBudget } from "../src/cognitive/provider-client.js";
import { acquisitionStageCounts } from "../src/intake/acquisition-diagnostics.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { buildDeclarationComparison } from "../src/intake/declaration-comparison.js";
import { loadKnowledgeSnapshot } from "../src/knowledge/provider.js";
import { SAMPLE_REQUEST } from "../src/sample.js";
import { MAX_SOURCE_BYTES, previewRepositorySelection, readReviewedRepositoryFiles, repositoryFileSelection, REPOSITORY_SCOPE_VERSION } from "../public/upload-types.js";

const solutionName = "Alder Portfolio";
const purpose = "Summarize synthetic project cards for portfolio visitors.";
const codeMarker = "alder-local-code-sentinel";
const pdfMarker = "alder-local-page-sentinel";
const pagesPerPdf = 28;
const monitoringObligation = "The monitoring review is required for the assessed solution.";

function promptSection(prompt, heading, nextHeading) {
  return JSON.parse(prompt.split(`\n${heading}\n`)[1].split(`\n${nextHeading}`)[0]);
}

function repoFile(path, content, type) {
  const file = new File([content], path.split("/").at(-1), { type });
  return Object.defineProperty(file, "webkitRelativePath", { value: `alder/${path}` });
}

function evidencePdf(name, finalParagraph) {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ autoFirstPage: false, size: "A4", margin: 56,
      info: { CreationDate: new Date("2026-08-05T08:00:00Z") } });
    const chunks = [];
    pdf.on("data", (chunk) => chunks.push(chunk));
    pdf.on("error", reject);
    pdf.on("end", () => resolve(new File([Buffer.concat(chunks)], name, { type: "application/pdf" })));
    for (let page = 1; page <= pagesPerPdf; page++) {
      pdf.addPage();
      pdf.fontSize(12).text(`Alder Portfolio working notes, leaf ${page}. The catalog describes synthetic portfolio cards and their visual layout for a demonstration audience.`);
      if (page === 2) pdf.moveDown(2).text(pdfMarker);
      if (page === pagesPerPdf) {
        pdf.moveDown(2);
        for (const paragraph of finalParagraph) pdf.text(paragraph).moveDown(2);
      }
    }
    pdf.end();
  });
}

async function mixedFixture() {
  const codeFiles = Array.from({ length: 100 }, (_, fileIndex) => {
    const lines = Array.from({ length: 1_000 }, (_, lineIndex) =>
      `export const cardWeight${lineIndex} = ${(fileIndex + lineIndex) % 97};`);
    if (fileIndex === 0) lines[0] += ` // ${codeMarker}`;
    if (fileIndex === 99) lines[999] = "export function purge(pool) { return pool.query('DELETE FROM chat_sessions WHERE expires_at <= NOW()'); }";
    return repoFile(`src/cards/card-weights-${fileIndex}.js`, lines.join("\n"), "application/javascript");
  });
  const folder = [
    repoFile("README.md", `# ${solutionName}\n\nIntended purpose: ${purpose}`, "text/markdown"),
    repoFile("package.json", '{"name":"alder-portfolio","version":"1.0.0"}', "application/json"),
    ...codeFiles
  ];
  const pdfs = await Promise.all([
    evidencePdf("intended-use.pdf", [`Solution name: ${solutionName}`, `Intended purpose: ${purpose}`]),
    evidencePdf("governance-review.pdf", [`Solution name: ${solutionName}`, monitoringObligation]),
    evidencePdf("test-results.pdf", ["Execution status: Passed", "Scope: Alder Portfolio session expiry in the isolated test harness",
      "Method: Retention evaluation with a synthetic clock", "Date: 2026-08-05", "Limitations: No live operation tested."]),
    evidencePdf("operations-handbook.pdf", ["Solution name: Alder Portfolio", "Accountable owner: Portfolio team"])
  ]);
  return { folder, pdfs };
}

test("mixed repository and PDF replay binds the reviewed budget through independent review and publication", async (t) => {
  const noFetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline mixed fixture cannot fetch"); });
  const { folder, pdfs } = await mixedFixture();
  const { assessedRoot, files } = repositoryFileSelection(folder, pdfs);
  const selection = previewRepositorySelection(files, [], new Map());
  assert.ok(selection.entries.every(({ preview }) => preview.disposition === "ACCEPTED"));
  const { sources, inventory } = await readReviewedRepositoryFiles(selection.entries, async (file, path, mimeType) => {
    const binary = mimeType === "application/pdf";
    const content = binary ? Buffer.from(await file.arrayBuffer()).toString("base64") : await file.text();
    return { path, mimeType, encoding: binary ? "base64" : "utf8", content };
  }, () => {});
  const input = { sources, repositoryScope: {
    version: REPOSITORY_SCOPE_VERSION, reviewed: true, assessedRoot, inventory, exclusions: selection.exclusions
  } };
  const requestBytes = Buffer.byteLength(JSON.stringify(input));
  assert.ok(requestBytes < 25 * 1024 * 1024);
  assert.ok(inventory.every(({ size }) => size <= MAX_SOURCE_BYTES));
  const codeLines = sources.filter(({ mimeType }) => mimeType === "application/javascript")
    .reduce((sum, { content }) => sum + content.split("\n").length, 0);
  assert.equal(codeLines, 100_000);
  const now = new Date("2026-08-05T08:00:00Z");
  const started = performance.now();
  const run = await createPreflight(input, { now });
  const acquisitionMs = performance.now() - started;
  assert.equal(run.acquisitionDiagnostics.counts.PARSED, sources.length);
  assert.equal(run.acquisitionDiagnostics.counts.CONTENT_EXTRACTED, sources.length);
  assert.equal(run.acquisitionDiagnostics.technicalLoss.count, 0);
  assert.equal(run.acquisitionDiagnostics.genAi.status, "NOT_REQUESTED");
  const localPdfPages = new Map(pdfs.map(({ name }) => [name, new Set(run.localSourceUnits.filter(({ path }) => path === name)
    .map(({ locator }) => Number(/^page:(\d+);/.exec(locator)?.[1])))]));
  for (const pages of localPdfPages.values()) assert.deepEqual([...pages].sort((a, b) => a - b),
    Array.from({ length: pagesPerPdf }, (_, index) => index + 1));
  assert.ok(run.localSourceUnits.some(({ content }) => content.includes(codeMarker)));
  assert.ok(run.localSourceUnits.some(({ content }) => content.includes(pdfMarker)));
  const lateMonitoring = run.localSourceUnits.find(({ path, locator, content }) =>
    path === "governance-review.pdf" && locator.startsWith(`page:${pagesPerPdf};`) && content.includes(monitoringObligation));
  assert.ok(lateMonitoring);
  const dossier = { ...structuredClone(SAMPLE_REQUEST.dossier), name: solutionName, intendedPurpose: purpose, accountableOwner: "Portfolio team" };
  await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.initialSolutionProfile),
    approval: { confirmed: true, actorRef: "TEST_USER" } }, { now });
  run.declarationComparison = buildDeclarationComparison(run.approvedIntake, run.localSourceUnits, run.registeredSources);
  const providers = ["OPENAI", "MOONSHOT", "XAI"];
  run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers })) }, run);
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  const policy = modelPolicy({ OPENAI_API_KEY: "offline-test", MOONSHOT_API_KEY: "offline-test", XAI_API_KEY: "offline-test" });
  const budget = new ModelBudget().view();
  const options = { knowledge, policy, budget, maxDomainClaimsPerBatch: 1, domainConcurrency: 3 };
  const previewOptions = { ...options, maxExtraAttempts: 8 };
  const defaultReviewOptions = { ...previewOptions, limits: budgetReviewLimits(budget) };
  const previewStarted = performance.now();
  const preview = buildBudgetReview(run, defaultReviewOptions);
  const firstPreviewMs = performance.now() - previewStarted;

  const sampleCount = 20;
  const samples = [];
  for (let index = 0; index < sampleCount; index += 1) {
    const sampleStarted = performance.now();
    const repeated = buildBudgetReview(run, defaultReviewOptions);
    samples.push(performance.now() - sampleStarted);
    assert.equal(repeated.workPlanHash, preview.workPlanHash);
    assert.equal(repeated.previewHash, preview.previewHash);
    assert.deepEqual(repeated.scenarios, preview.scenarios);
  }
  samples.sort((left, right) => left - right);
  const p95Ms = samples[Math.ceil(0.95 * sampleCount) - 1];
  const previewTiming = { sampleCount, firstMs: Math.round(firstPreviewMs),
    medianMs: Math.round((samples[sampleCount / 2 - 1] + samples[sampleCount / 2]) / 2),
    p95Ms: Math.round(p95Ms), maxMs: Math.round(samples.at(-1)), targetMs: 2000, meetsTarget: p95Ms <= 2000 };
  const plan = buildOfflineDomainExecutionPlan(run, options);
  assert.equal(preview.workPlanHash, domainExecutionWorkHash(plan));
  assert.equal(plan.feasibility.status, "DOMAIN_TARGETS_MET_OFFLINE");
  assert.deepEqual(preview.scenarios.map(({ id, extraAttempts }) => [id, extraAttempts]),
    [["NONE", 0], ["HALF", 4], ["MAXIMUM", 8]]);
  assert.deepEqual(preview.scenarios.map(({ status }) => status), ["BLOCKED", "BLOCKED", "BLOCKED"]);
  const [zeroExtra] = preview.scenarios;
  assert.deepEqual(zeroExtra.defaultShortfalls.map(({ scope, metric }) => [scope, metric]),
    ["RUN", "DOMAIN_ASSESSMENT", "VERIFICATION", "ADJUDICATION"].flatMap((scope) => [[scope, "tokens"], [scope, "elapsedMs"]]));
  for (const { id, offeredLimits } of preview.scenarios) {
    assert.equal(offeredLimits, null, id);
    assert.throws(() => approvedBudgetScenario(preview, preview.previewHash, id), {
      statusCode: 409, failureCode: "COGNITIVE_PLAN_INFEASIBLE"
    });
  }
  assert.equal(noFetch.mock.callCount(), 0);
  const units = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
  const planned = plan.batches.filter(({ status }) => status === "PLANNED");
  const routed = new Set(planned.flatMap(({ sourceUnitIds }) => sourceUnitIds));
  const pathsBySource = new Map(run.registeredSources.map(({ id, path }) => [id, path]));
  const pdfUnits = units.filter(({ sourceId }) => localPdfPages.has(pathsBySource.get(sourceId)));
  const monitoringUnits = pdfUnits.filter(({ sourceId, evidenceKind, locator, content }) =>
    sourceId === lateMonitoring.sourceId && evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT"
    && locator === lateMonitoring.locator && JSON.parse(content).sanitizedExcerpt.includes(monitoringObligation));
  const selectedFor = (objectId) => new Set(planned.filter(({ workItemIds }) => workItemIds.includes(objectId)).flatMap(({ sourceUnitIds }) => sourceUnitIds));
  const monitoringUnit = monitoringUnits.find(({ id, assuranceCeiling }) => assuranceCeiling === "DECLARED" && selectedFor("CTRL-F5").has(id));
  assert.ok(monitoringUnit);
  const retentionUnit = units.find(({ sourceId, evidenceKind }) => pathsBySource.get(sourceId) === "src/cards/card-weights-99.js"
    && evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE");
  assert.equal(retentionUnit.assuranceCeiling, "IMPLEMENTED");
  assert.ok(JSON.parse(retentionUnit.content).dataLineage.some(({ operation, lineRange }) => operation === "DELETE_OR_PURGE" && lineRange === "L1000-L1000"));
  assert.ok(selectedFor("CTRL-B2").has(retentionUnit.id));
  assert.ok(pdfs.every(({ name }) => pdfUnits.some(({ sourceId, id }) => pathsBySource.get(sourceId) === name && routed.has(id))));
  const stageCounts = acquisitionStageCounts(run);
  const routedSources = new Set(units.filter(({ id }) => routed.has(id)).map(({ sourceId }) => sourceId)).size;
  assert.equal(stageCounts.assessmentBoundFiles, sources.length);
  assert.ok(routedSources < stageCounts.assessmentBoundFiles);
  const markers = new RegExp(`${codeMarker}|${pdfMarker}`);
  assert.doesNotMatch(JSON.stringify(units), markers);
  assert.doesNotMatch(JSON.stringify(preview), markers);
  assert.ok(units.every(({ media, derivation }) => !media && derivation?.rawContentIncluded === false));
  const testLimits = budgetReviewLimits(budget, { run: { tokens: 2_025_000, elapsedMs: 1_800_000 },
    stages: { DOMAIN_ASSESSMENT: { tokens: 1_010_000, elapsedMs: 1_600_000 },
      VERIFICATION: { tokens: 550_000, elapsedMs: 1_650_000 }, ADJUDICATION: { tokens: 325_000, elapsedMs: 1_220_000 } } });
  const reviewed = buildBudgetReview(run, { ...previewOptions, limits: testLimits });
  const chosen = approvedBudgetScenario(reviewed, reviewed.previewHash, "NONE");
  assert.equal(chosen.status, "HIGHER_BUDGET_REQUIRED");
  assert.equal(reviewed.workPlanHash, preview.workPlanHash);
  run.approvedBudget = { previewHash: reviewed.previewHash, workPlanHash: reviewed.workPlanHash, scenarioId: chosen.id,
    extraAttempts: chosen.extraAttempts, limits: chosen.offeredLimits };
  releaseLocalEvidenceForCognitiveExecution(run);
  assert.equal(run.localSourceUnits.length, 0);
  assert.equal(buildBudgetReview(run, { ...previewOptions, limits: testLimits }).previewHash, reviewed.previewHash);
  const claimSpecs = {
    "CTRL-B2": { domain: "B", unit: retentionUnit, quote: '"operation":"DELETE_OR_PURGE"', statement: "The implementation contains an expiry-based session record cleanup operation." },
    "CTRL-F5": { domain: "F", unit: monitoringUnit, quote: monitoringObligation, statement: "The governance review states that a monitoring review is required." }
  };
  const observedBatches = [];
  const emitted = [];
  const rolesBySchema = new Map();
  const batchKey = (domain, workItemIds, sourceUnitIds) => JSON.stringify([domain, [...workItemIds].sort(), [...sourceUnitIds].sort()]);
  const executionBudget = modelBudgetForReview(reviewed, chosen);
  const { cognitive, coverageMatrix, publicationGate, hardGates } = await executeCognitiveRun(run, { ...options, budget: executionBudget, expectedWorkPlanHash: reviewed.workPlanHash,
    adaptiveDomainBatching: true, transport: ({ profile, schemaName, prompt }) => {
      assert.doesNotMatch(prompt, markers);
      rolesBySchema.set(schemaName, profile.role);
      const { stage, sourceUnitIds } = run.transmissionManifest.at(-1);
      let value;
      const domain = /^DOMAIN_([A-F])$/.exec(stage)?.[1];
      if (domain) {
        const workItemIds = promptSection(prompt, "ASSESSMENT_WORK_ITEMS", "SCOPED_CRITERIA").map(({ objectId }) => objectId);
        observedBatches.push(batchKey(domain, workItemIds, sourceUnitIds));
        const controlId = workItemIds.find((id) => Object.hasOwn(claimSpecs, id));
        value = { claims: [] };
        if (controlId) {
          const { unit, quote, statement } = claimSpecs[controlId];
          assert.ok(sourceUnitIds.includes(unit.id) && prompt.includes(quote));
          emitted.push(controlId);
          value.claims.push({ claimType: "CONTROL_SUPPORT", statement, sourceUnitIds: [unit.id],
            evidenceQuotes: [{ sourceUnitId: unit.id, quote }], controlIds: [controlId], domains: [domain],
            assessmentObjectIds: [], requirementIds: [], antiPatternIds: [], findingDefinitionIds: [], severity: "HIGH",
            proposedAssuranceState: unit.assuranceCeiling, proposedFindingState: null, absenceTest: null, limitations: ["Evidence is restricted to this source."] });
        }
      } else if (schemaName === "solution_model") value = { facts: [], contradictions: [], unknowns: [] };
      else if (schemaName === "targeted_rescan") value = { claims: [] };
      else if (schemaName === "claim_verification" || schemaName === "claim_adjudication") {
        const adjudicating = schemaName === "claim_adjudication";
        const claim = promptSection(prompt, "CANDIDATE_CLAIM", adjudicating ? "VERIFICATIONS" : "SOURCE_PACKET");
        const disputed = claim.controlIds.includes("CTRL-F5") && !adjudicating;
        value = { status: disputed ? "PARTIAL" : "SUPPORTED", rationale: disputed ? "The scope needs adjudication." : "The exact citation supports the scoped statement.",
          checkedSourceUnitIds: claim.sourceUnitIds, conflictingSourceUnitIds: [], acceptedAssuranceState: claim.proposedAssuranceState,
          mappingStatus: "SUPPORTED", scopeStatus: "SUPPORTED", quoteStatus: "SUPPORTED" };
      } else if (schemaName === "readiness_synthesis") {
        const { lockedFindings } = promptSection(`${prompt}\n`, "LOCKED_DECISION_DATA", "END_LOCKED_DECISION_DATA");
        value = { items: lockedFindings.map(({ id, controlIds: [controlId], domains: [findingDomain], statement }) => ({
          id: controlId, section: "DOMAIN_NARRATIVE", domain: findingDomain, authority: null, text: statement,
          findingIds: [id], controlIds: [controlId], gateIds: [], evidenceIds: [], actionIds: [] })) };
      } else {
        assert.equal(schemaName, "narrative_fact_check");
        const { items } = promptSection(prompt, "SYNTHESIS", "LOCKED_FINDINGS");
        value = { supported: true, itemResults: items.filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC")
          .map(({ id }) => ({ itemId: id, status: "SUPPORTED", rationale: "The text matches the locked finding.", correctedText: "",
            issueType: null, affectedFindingIds: [], affectedActionIds: [] })) };
      }
      return { value, responseModel: profile.model, usage: { totalTokens: 125 } };
    } });
  assert.deepEqual(observedBatches.sort(), planned.map(({ domain, workItemIds, sourceUnitIds }) => batchKey(domain, workItemIds, sourceUnitIds)).sort());
  assert.deepEqual(emitted.sort(), Object.keys(claimSpecs).sort());
  assert.equal(cognitive.budget.calls, planned.length + 8);
  assert.equal(cognitive.budget.executionAllowances.additionalAttempts, 0);
  assert.deepEqual(cognitive.budget.reviewed, run.approvedBudget);
  assert.ok(cognitive.modelExecutionTrace.every(({ status }) => status === "COMPLETED"));
  const actualStages = {};
  for (const { schemaName, requestSize } of cognitive.modelExecutionTrace) {
    const stage = rolesBySchema.get(schemaName);
    const actual = actualStages[stage] ??= { calls: 0, reservedTokens: 0 };
    actual.calls += 1;
    actual.reservedTokens += requestSize.estimatedInputTokens + requestSize.reservedOutputTokens;
  }
  const reservedTokens = Object.values(actualStages).reduce((sum, stage) => sum + stage.reservedTokens, 0);
  assert.ok(cognitive.budget.calls <= chosen.required.run.calls && reservedTokens <= chosen.required.run.tokens);
  for (const [stage, actual] of Object.entries(actualStages)) {
    assert.ok(actual.calls <= chosen.required.stages[stage].calls, stage);
    assert.ok(actual.reservedTokens <= chosen.required.stages[stage].tokens, stage);
  }
  assert.equal(cognitive.lockedFindings.length, 2);
  for (const [controlId, { domain, unit, quote }] of Object.entries(claimSpecs)) {
    const finding = cognitive.lockedFindings.find(({ controlIds }) => controlIds.includes(controlId));
    assert.equal(finding.proposedAssuranceState, unit.assuranceCeiling);
    assert.equal(finding.evidenceLinks.length, 1);
    const [link] = finding.evidenceLinks;
    assert.equal(link.sourceUnitId, unit.id);
    assert.equal(link.sourceUnitHash, unit.sha256);
    assert.equal(link.locator, unit.locator);
    assert.equal(link.quote, quote);
    assert.equal(link.locallyVerified, true);
    const sent = cognitive.transmissionManifest.filter(({ sourceUnitIds }) => sourceUnitIds.includes(unit.id));
    const extract = sent.find(({ stage }) => stage === `DOMAIN_${domain}`);
    const review = sent.filter(({ stage }) => ["EVIDENCE_VERIFICATION", "TARGETED_RESCAN", "EVIDENCE_VERIFICATION_RECHECK", "ADJUDICATION"].includes(stage));
    assert.deepEqual(review.map(({ stage }) => stage), controlId === "CTRL-B2" ? ["EVIDENCE_VERIFICATION"]
      : ["EVIDENCE_VERIFICATION", "TARGETED_RESCAN", "EVIDENCE_VERIFICATION_RECHECK", "ADJUDICATION"]);
    assert.deepEqual(cognitive.verificationRecords.filter(({ claimId }) => claimId === finding.claimId).map(({ status }) => status),
      controlId === "CTRL-B2" ? ["SUPPORTED"] : ["PARTIAL", "PARTIAL", "SUPPORTED"]);
    assert.notEqual(review[0].provider, extract.provider);
    if (controlId === "CTRL-F5") {
      const [, rescan, recheck, adjudication] = review;
      assert.notEqual(rescan.provider, review[0].provider);
      assert.notEqual(recheck.provider, extract.provider);
      assert.equal(new Set([extract.provider, recheck.provider, adjudication.provider]).size, 3);
    }
  }
  const synthesis = cognitive.transmissionManifest.find(({ stage }) => stage === "CONTROLLED_SYNTHESIS");
  const factCheck = cognitive.transmissionManifest.find(({ stage }) => stage === "FINAL_FACT_CHECK");
  assert.notEqual(synthesis.provider, factCheck.provider);
  assert.equal(cognitive.factCheckIntegrity.valid, true);
  const checkedItems = cognitive.narrative.items.filter(({ supportStatus }) => supportStatus === "FACT_CHECKED");
  assert.deepEqual(checkedItems.flatMap(({ findingIds }) => findingIds).sort(), cognitive.lockedFindings.map(({ id }) => id).sort());
  assert.equal(coverageMatrix.complete, false);
  assert.ok(hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  assert.equal(publicationGate.status, "REPORT_WITH_LIMITATIONS");
  assert.ok(cognitive.transmissionManifest.every(({ containsRawEvidence }) => !containsRawEvidence));
  assert.equal(noFetch.mock.callCount(), 0);
  t.diagnostic(JSON.stringify({ codeLines, files: sources.length, pdfPages: [...localPdfPages.values()].reduce((sum, pages) => sum + pages.size, 0),
    requestBytes, decodedBytes: inventory.reduce((sum, { size }) => sum + size, 0),
    acquisitionMs: Math.round(acquisitionMs), previewTiming, stageCounts,
    egress: { units: units.length, routedUnits: routed.size, routedSources,
      lateMonitoring: { bound: monitoringUnits.length, routed: monitoringUnits.filter(({ id }) => routed.has(id)).length },
      pdfUnits: pdfUnits.map(({ sourceId, locator, evidenceKind, id }) =>
        ({ path: pathsBySource.get(sourceId), locator, evidenceKind, routed: routed.has(id) })) },
    planning: plan.feasibility, blocked: preview.batchesBlocked,
    replay: { calls: cognitive.budget.calls, reservedTokens, actualStages, publication: publicationGate.status },
    scenarios: preview.scenarios.map(({ id, status, required, defaultShortfalls }) => ({ id, status, required, defaultShortfalls })) }));
});
