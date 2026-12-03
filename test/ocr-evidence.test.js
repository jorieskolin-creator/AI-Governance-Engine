import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createCanvas } from "@napi-rs/canvas";
import PDFDocument from "pdfkit";
import { validateExecutionApproval } from "../src/cognitive/contracts.js";
import { adaptiveDomainBatchRequest, buildOfflineDomainExecutionPlan } from "../src/cognitive/domain-execution-plan.js";
import { validateProviderEvidence } from "../src/cognitive/evidence-egress.js";
import { assessmentWorkItems } from "../src/cognitive/integrity.js";
import { modelPolicy } from "../src/cognitive/model-policy.js";
import { releaseLocalEvidenceForCognitiveExecution } from "../src/cognitive/orchestration.js";
import { confirmPreflightDossier, createPreflight, publicPreflightView } from "../src/cognitive/preflight.js";
import { renderProviderAttempt } from "../src/cognitive/provider-client.js";
import { serializeDurableRun } from "../src/cognitive/run-persistence.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { validateDocumentEvidenceSummary } from "../src/intake/document-evidence.js";
import { validateDomainGovernanceExcerpt } from "../src/intake/domain-stage-packets.js";
import { validateMediaEvidenceSummary } from "../src/intake/media-evidence.js";
import { OCR_ENGINE, OCR_ENGINE_VERSION, OCR_EVIDENCE_VERSION, validateOcrProvenance } from "../src/intake/ocr-evidence.js";
import { loadKnowledgeSnapshot } from "../src/knowledge/provider.js";
import { SAMPLE_REQUEST } from "../src/sample.js";

const image = await readFile(new URL("./fixtures/synthetic-ocr-evidence.png", import.meta.url));

function scannedPdf(image, nativeParagraphs = []) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const document = new PDFDocument({ size: [1200, 320], margin: 0, compress: false });
    document.on("data", (chunk) => chunks.push(chunk));
    document.on("error", reject);
    document.on("end", () => resolve(Buffer.concat(chunks)));
    if (nativeParagraphs.length) {
      document.fontSize(22);
      for (const paragraph of nativeParagraphs) document.text(paragraph).moveDown();
      document.addPage();
    }
    document.image(image, 0, 0, { width: 1200, height: 320 });
    document.end();
  });
}

function provenance({ confidence, qualificationState, pageNumber = null, sourceLocator = "image:1" }) {
  return validateOcrProvenance({
    schemaVersion: OCR_EVIDENCE_VERSION,
    engine: OCR_ENGINE,
    engineVersion: OCR_ENGINE_VERSION,
    recognizerVersion: "synthetic-test-engine",
    language: "eng",
    sourceLocator,
    pageNumber,
    pixelWidth: 1200,
    pixelHeight: 320,
    confidence,
    qualificationState,
    boundingBoxes: [{ x0: 10, y0: 10, x1: 500, y1: 80, confidence }]
  });
}

test("scanned PDFs and images use bounded local OCR with provenance and no raw egress", async () => {
  const pdf = await scannedPdf(image);
  const run = await createPreflight({ sources: [
    { path: "synthetic-screen.png", mimeType: "image/png", encoding: "base64", content: image.toString("base64") },
    { path: "synthetic-scan.pdf", mimeType: "application/pdf", encoding: "base64", content: pdf.toString("base64") }
  ] });

  const imageOcr = run.localSourceUnits.find((unit) => unit.path === "synthetic-screen.png" && unit.ocr);
  const pdfOcr = run.localSourceUnits.find((unit) => unit.path === "synthetic-scan.pdf" && unit.ocr);
  assert.match(imageOcr.content, /Synthetic OCR Evidence/);
  assert.match(pdfOcr.content, /Synthetic OCR Evidence/);
  assert.equal(imageOcr.ocr.qualificationState, "QUALIFIED");
  assert.equal(pdfOcr.ocr.pageNumber, 1);
  assert.ok(pdfOcr.ocr.boundingBoxes.length > 0);
  assert.ok(pdfOcr.ocr.boundingBoxes.every((box) => Object.keys(box).sort().join(",") === "confidence,x0,x1,y0,y1"));
  assert.equal(run.sourceIngestion.laneCounts.MEDIA_LOCAL_OCR_ANALYSIS, 1);
  assert.equal(run.sourceIngestion.laneCounts.DOCUMENT_LOCAL_OCR_ANALYSIS, 1);
  assert.equal(run.registeredSources.find((source) => source.path.endsWith(".pdf")).extractionDiagnostics.ocr.qualifiedCount, 1);

  const packetJson = JSON.stringify(publicPreflightView(run).packets);
  assert.doesNotMatch(packetJson, /Synthetic OCR Evidence|OCR Fixture/);
  assert.doesNotMatch(packetJson, new RegExp(image.toString("base64").slice(0, 80)));
  assert.doesNotMatch(JSON.stringify(serializeDurableRun(run)), /Synthetic OCR Evidence|OCR Fixture/);
  const mediaSummary = validateMediaEvidenceSummary(JSON.parse(run.packets.flatMap((packet) => packet.sourceUnits).find((unit) => unit.evidenceKind === "MEDIA_SUMMARY").content));
  assert.equal(mediaSummary.ocrState, "QUALIFIED");
  assert.equal(mediaSummary.visualContentState, "OCR_TEXT_SCREENED_NON_TEXT_VISUAL_CONTENT_NOT_ASSESSED");
});

test("a mixed PDF preserves page provenance and renders only safe derivatives alongside repository evidence", async (t) => {
  const noFetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline OCR fixture cannot fetch"); });
  const name = "Linden Portfolio";
  const intendedPurpose = "Summarize synthetic project cards for visitors.";
  const accountableOwner = "Portfolio team";
  const monitoringObligation = "The monitoring plan requires an annual review.";
  const email = "reader@example.com";
  const nativeMarker = "Unrelated label for the cover illustration.";
  const scan = createCanvas(1200, 320);
  const context = scan.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, 1200, 320);
  context.fillStyle = "black";
  context.font = "36px sans-serif";
  context.fillText(`Accountable owner: ${accountableOwner}`, 32, 66);
  context.fillText(monitoringObligation, 32, 132);
  context.fillText(`Contact: ${email}`, 32, 198);
  const raster = scan.toBuffer("image/png");
  const pdf = await scannedPdf(raster, [`Solution name: ${name}`, `Intended purpose: ${intendedPurpose}`, nativeMarker]);
  const codeMarker = "linden-local-code-sentinel";
  const pdfPath = "governance-review.pdf";
  const run = await createPreflight({ sources: [
    { path: "src/retention.js", mimeType: "application/javascript", encoding: "utf8",
      content: `// ${codeMarker}\nexport function purge(pool) { return pool.query('DELETE FROM chat_sessions WHERE expires_at <= NOW()'); }` },
    { path: pdfPath, mimeType: "application/pdf", encoding: "base64", content: pdf.toString("base64") }
  ] });

  const intake = publicPreflightView(run);
  const source = intake.sourceManifest.find(({ path }) => path === pdfPath);
  assert.equal(source.acquisitionLane, "DOCUMENT_LOCAL_OCR_ANALYSIS");
  assert.equal(source.rawContentPolicy, "LOCAL_ONLY");
  assert.deepEqual(source.extractionDiagnostics.ocr, {
    engine: OCR_ENGINE, engineVersion: OCR_ENGINE_VERSION, language: "eng",
    attemptedCount: 1, qualifiedCount: 1, reviewRequiredCount: 0, failedCount: 0
  });
  assert.equal(intake.acquisitionDiagnostics.counts.CONTENT_EXTRACTED, 2);
  assert.equal(intake.acquisitionDiagnostics.technicalLoss.count, 0);
  assert.equal(intake.acquisitionDiagnostics.genAi.status, "NOT_REQUESTED");
  const localPdfUnits = run.localSourceUnits.filter(({ sourceId }) => sourceId === source.id);
  assert.ok(localPdfUnits.some(({ locator, content, ocr }) => locator.startsWith("page:1;") && content.includes(nativeMarker) && !ocr));
  const scannedUnits = localPdfUnits.filter(({ ocr }) => ocr);
  assert.equal(scannedUnits.length, 1);
  const [scannedUnit] = scannedUnits;
  assert.match(scannedUnit.locator, /^page:2;ocr;lines:/);
  const ocr = validateOcrProvenance(scannedUnit.ocr);
  assert.equal(ocr.pageNumber, 2);
  assert.equal(ocr.sourceLocator, "page:2");
  assert.equal(ocr.qualificationState, "QUALIFIED");
  assert.ok(ocr.confidence >= 75);
  assert.ok(ocr.boundingBoxes.length > 0);
  assert.ok(ocr.boundingBoxes.every(({ x1, y1 }) => x1 <= ocr.pixelWidth && y1 <= ocr.pixelHeight));
  assert.ok(scannedUnit.content.includes(monitoringObligation));
  assert.match(scannedUnit.content, /REDACTED_EMAIL/);
  assert.ok(run.dlpFindings.some(({ sourceUnitId, type }) => sourceUnitId === scannedUnit.id && type === "EMAIL"));
  assert.equal(intake.solutionProfile.fields.name.value, name);
  assert.equal(intake.solutionProfile.fields.accountableOwner.value, accountableOwner);
  assert.ok(intake.intakeCandidates.candidates.some(({ fieldId, sourceRefs }) => fieldId === "accountableOwner"
    && sourceRefs.some(({ sourceUnitId, extractionMethod }) => sourceUnitId === scannedUnit.id && extractionMethod === "LOCAL_OCR")));

  const dossier = { ...SAMPLE_REQUEST.dossier, name, intendedPurpose, accountableOwner };
  await confirmPreflightDossier(run, { dossier, resolutions: createIntakeResolutionDraft(dossier, run.initialSolutionProfile),
    approval: { confirmed: true, actorRef: "TEST_USER" } });
  const providers = ["OPENAI", "MOONSHOT", "XAI"];
  run.approval = validateExecutionApproval({ approvedPackets: run.packets.map(({ id }) => ({ packetId: id, providers })) }, run);
  const pdfUnits = run.packets.flatMap(({ sourceUnits }) => sourceUnits).filter(({ sourceId }) => sourceId === source.id);
  const documentSummary = validateDocumentEvidenceSummary(JSON.parse(pdfUnits.find(({ evidenceKind }) => evidenceKind === "DOCUMENT_SUMMARY").content));
  assert.ok(documentSummary.topicSignals.includes("MONITORING_AND_INCIDENTS"));
  const excerptUnit = pdfUnits.find(({ evidenceKind, locator }) => evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT" && locator === scannedUnit.locator);
  assert.ok(excerptUnit);
  const excerpt = validateDomainGovernanceExcerpt(JSON.parse(excerptUnit.content));
  assert.equal(excerpt.assuranceCeiling, "DECLARED");
  assert.equal(excerptUnit.derivation.parentSha256, source.sha256);
  assert.ok(excerpt.sanitizedExcerpt.includes(monitoringObligation));
  assert.ok(pdfUnits.every(({ media, ocr, derivation }) => !media && !ocr && derivation.rawContentIncluded === false));
  const retentionUnit = run.packets.flatMap(({ sourceUnits }) => sourceUnits).find(({ evidenceKind }) => evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE");
  assert.equal(retentionUnit.assuranceCeiling, "IMPLEMENTED");

  releaseLocalEvidenceForCognitiveExecution(run);
  assert.equal(run.localSourceUnits.length, 0);
  const knowledge = await loadKnowledgeSnapshot({ env: {} });
  const policy = modelPolicy({ OPENAI_API_KEY: "offline-test", MOONSHOT_API_KEY: "offline-test", XAI_API_KEY: "offline-test" });
  const plan = buildOfflineDomainExecutionPlan(run, { knowledge, policy });
  assert.ok(plan.batches.some(({ status, workItemIds, sourceUnitIds }) =>
    status === "PLANNED" && workItemIds.includes("CTRL-B2") && sourceUnitIds.includes(retentionUnit.id)));
  const batch = plan.batches.find(({ status, workItemIds, sourceUnitIds }) =>
    status === "PLANNED" && workItemIds.includes("CTRL-F5") && sourceUnitIds.includes(excerptUnit.id));
  assert.ok(batch);
  const byId = new Map(assessmentWorkItems(knowledge, run.dossier, batch.domain).map((item) => [item.objectId, item]));
  const workItems = batch.workItemIds.map((id) => byId.get(id));
  const { packets, request } = adaptiveDomainBatchRequest(run, batch, workItems, { knowledge, policy });
  validateProviderEvidence(run, packets, request.profile.provider);
  const rendered = renderProviderAttempt({ ...request, preserveEvidence: true });
  assert.ok(rendered.prompt.includes(monitoringObligation));
  assert.ok(rendered.prompt.includes(scannedUnit.locator));
  const durable = serializeDurableRun(run);
  const localMarkers = [email, nativeMarker, codeMarker, "boundingBoxes", pdf.toString("base64").slice(0, 80), raster.toString("base64").slice(0, 80)];
  for (const serialized of [JSON.stringify(intake.packets), JSON.stringify(run.packets), rendered.body, JSON.stringify(durable)]) {
    for (const marker of localMarkers) {
      assert.ok(!serialized.includes(marker), `Unexpected local material: ${marker}`);
    }
  }
  assert.equal(noFetch.mock.callCount(), 0);
});

test("complete OCR text re-enters DLP while low-confidence text cannot populate Intake", async () => {
  const privateMarker = "synthetic.person@example.com";
  const ocrSession = {
    async recognize() {
      return {
        text: `Solution name: Must Remain Unknown\nOwner: ${privateMarker}`,
        provenance: provenance({ confidence: 40, qualificationState: "REVIEW_REQUIRED" })
      };
    },
    async terminate() {}
  };
  const run = await createPreflight({ sources: [{ path: "low-confidence.png", mimeType: "image/png", encoding: "base64", content: image.toString("base64"), metadata: { sanitized: true } }] }, { sourceIntake: { ocrSession } });
  const localOcr = run.localSourceUnits.find((unit) => unit.ocr);

  assert.match(localOcr.content, /REDACTED_EMAIL/);
  assert.doesNotMatch(localOcr.content, new RegExp(privateMarker.replace(".", "\\.")));
  assert.ok(run.dlpFindings.some((finding) => finding.type === "EMAIL"));
  assert.equal(run.solutionProfile.fields.name.value, null);
  assert.equal(run.solutionProfile.fields.name.status, "UNKNOWN");
  assert.ok(run.acquisitionDiagnostics.items[0].technicalLossReasonCodes.includes("LOW_CONFIDENCE_OCR_REVIEW_REQUIRED"));
  assert.doesNotMatch(JSON.stringify(run.packets), /Must Remain Unknown|synthetic\.person/);
});

test("local OCR timeout is reported once without replaying or failing the whole source", async () => {
  let attempts = 0;
  const ocrSession = {
    async recognize() { attempts += 1; throw new Error("LOCAL_OCR_TIMEOUT"); },
    async terminate() {}
  };
  const run = await createPreflight({ sources: [{ path: "timeout.png", mimeType: "image/png", encoding: "base64", content: image.toString("base64") }] }, { sourceIntake: { ocrSession } });

  assert.equal(attempts, 1);
  assert.equal(run.sourceIngestion.parsedCount, 1);
  assert.ok(run.acquisitionDiagnostics.items[0].technicalLossReasonCodes.includes("LOCAL_OCR_TIMEOUT"));
  const summary = validateMediaEvidenceSummary(JSON.parse(run.packets[0].sourceUnits[0].content));
  assert.equal(summary.executionState, "FAILED");
  assert.equal(summary.ocrState, "FAILED");
});
