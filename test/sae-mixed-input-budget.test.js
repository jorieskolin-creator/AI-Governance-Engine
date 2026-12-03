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

test("mixed repository and PDF Intake retains evidence and previews the reviewed budget offline", async (t) => {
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
  const previewStarted = performance.now();
  const previewOptions = { ...options, maxExtraAttempts: 8 };
  const preview = buildBudgetReview(run, { ...previewOptions, limits: budgetReviewLimits(budget) });
  const previewMs = performance.now() - previewStarted;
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
  assert.ok(monitoringUnits.some(({ id, assuranceCeiling }) => assuranceCeiling === "DECLARED" && selectedFor("CTRL-F5").has(id)));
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
  const executionBudget = modelBudgetForReview(reviewed, chosen);
  const { cognitive } = await executeCognitiveRun(run, { ...options, budget: executionBudget, expectedWorkPlanHash: reviewed.workPlanHash,
    adaptiveDomainBatching: true, transport: ({ profile, schemaName, prompt }) => {
      assert.doesNotMatch(prompt, markers);
      const value = schemaName === "solution_model" ? { facts: [], contradictions: [], unknowns: [] }
        : schemaName === "readiness_synthesis" ? { items: [] }
          : /^domain_[a-f]_claims$/.test(schemaName) ? { claims: [] } : null;
      assert.ok(value, `Unexpected offline stage: ${schemaName}`);
      return { value, responseModel: profile.model, usage: { totalTokens: 125 } };
    } });
  assert.equal(cognitive.budget.calls, planned.length + 2);
  assert.equal(cognitive.budget.executionAllowances.additionalAttempts, 0);
  assert.deepEqual(cognitive.budget.reviewed, run.approvedBudget);
  assert.ok(cognitive.modelExecutionTrace.every(({ status }) => status === "COMPLETED"));
  assert.equal(cognitive.lockedFindings.length, 0);
  assert.ok(cognitive.transmissionManifest.every(({ containsRawEvidence }) => !containsRawEvidence));
  assert.equal(noFetch.mock.callCount(), 0);
  t.diagnostic(JSON.stringify({ codeLines, files: sources.length, pdfPages: [...localPdfPages.values()].reduce((sum, pages) => sum + pages.size, 0),
    requestBytes, decodedBytes: inventory.reduce((sum, { size }) => sum + size, 0),
    acquisitionMs: Math.round(acquisitionMs), previewMs: Math.round(previewMs), stageCounts,
    egress: { units: units.length, routedUnits: routed.size, routedSources,
      lateMonitoring: { bound: monitoringUnits.length, routed: monitoringUnits.filter(({ id }) => routed.has(id)).length },
      pdfUnits: pdfUnits.map(({ sourceId, locator, evidenceKind, id }) =>
        ({ path: pathsBySource.get(sourceId), locator, evidenceKind, routed: routed.has(id) })) },
    planning: plan.feasibility, blocked: preview.batchesBlocked,
    replay: { calls: cognitive.budget.calls,
      reservedTokens: cognitive.modelExecutionTrace.reduce((sum, { requestSize }) => sum + requestSize.estimatedInputTokens + requestSize.reservedOutputTokens, 0) },
    scenarios: preview.scenarios.map(({ id, status, required, defaultShortfalls }) => ({ id, status, required, defaultShortfalls })) }));
});
