import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import { validateDossier } from "../src/contracts.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { SAMPLE_REQUEST } from "../src/sample.js";
import { describeAnalysisAdmissionRejection } from "../public/intake-controls.js";
import { assessmentStatusRows } from "../public/report.js";
import { MAX_SOURCE_BYTES, previewRepositorySelection, readReviewedRepositoryFiles, repositoryFileSelection,
  REPOSITORY_SCOPE_VERSION } from "../public/upload-types.js";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const emptyAssessmentTransport = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (_, options) => {
    const request = JSON.parse(options.body);
    const name = request.text?.format?.name ?? request.response_format?.json_schema?.name;
    const value = name === "solution_model" ? { facts: [], contradictions: [], unknowns: [] }
      : name === "readiness_synthesis" ? { items: [] }
      : /^domain_[a-f]_claims$/.test(name) ? { claims: [] } : null;
    if (!value) throw new Error("Unexpected offline provider request");
    const content = JSON.stringify(value);
    return Response.json({ model: request.model, output_text: content, choices: [{ finish_reason: "stop", message: { content } }], usage: { total_tokens: 80 } });
  };`)}`;

const unroutedReviewTransport = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (_, options) => {
    const request = JSON.parse(options.body);
    const name = request.text?.format?.name ?? request.response_format?.json_schema?.name;
    const prompt = request.input?.[0]?.content?.[0]?.text ?? request.messages?.[0]?.content;
    const section = (start, end) => JSON.parse(prompt.split("\\n" + start + "\\n")[1].split("\\n" + end)[0]);
    let value;
    if (name === "solution_model") {
      const quote = '"languageFamily":"JAVASCRIPT_TYPESCRIPT"';
      const codeUnit = prompt.split("\\nSOURCE_UNIT ").slice(1).find((unit) => unit.includes(quote));
      const sourceUnitId = codeUnit?.split("\\n")[0];
      if (!sourceUnitId || prompt.includes("cardColor")) throw new Error("Expected a local code summary without source text");
      value = { facts: [{ category: "architecture", factClass: "OBSERVED", statement: "The submitted artifact was classified as JavaScript or TypeScript.",
        sourceUnitIds: [sourceUnitId], evidenceQuotes: [{ sourceUnitId, quote }] }], contradictions: [], unknowns: [] };
    } else if (name === "solution_fact_verification") {
      value = { factResults: section("SOLUTION_FACT_CANDIDATES", "SOURCE_PACKET").map(({ id, sourceUnitIds }) => ({
        factId: id, status: "SUPPORTED", rationale: "The static classification is present in the cited summary.",
        checkedSourceUnitIds: sourceUnitIds, conflictingSourceUnitIds: []
      })) };
    } else if (name === "readiness_synthesis") {
      const { hardGates } = section("LOCKED_DECISION_DATA", "END_LOCKED_DECISION_DATA");
      const gate = hardGates.find(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE");
      if (!gate) throw new Error("Expected the incomplete assessment gate");
      value = { items: [{ id: "coverage-limitation", section: "LIMITATION", domain: null, authority: null,
        text: "Assessment coverage is incomplete.", gateIds: [gate.id], findingIds: [], controlIds: [], evidenceIds: [], actionIds: [] }] };
    } else if (name === "narrative_fact_check") {
      value = { supported: true, itemResults: section("SYNTHESIS", "LOCKED_FINDINGS").items
        .filter(({ supportStatus }) => supportStatus !== "DETERMINISTIC").map(({ id }) => ({ itemId: id, status: "SUPPORTED",
          rationale: "The cited gate records incomplete coverage.", correctedText: "", issueType: null, affectedFindingIds: [], affectedActionIds: [] })) };
    } else {
      throw new Error("Unexpected offline provider request: " + name);
    }
    const content = JSON.stringify(value);
    return Response.json({ model: request.model, output_text: content, choices: [{ finish_reason: "stop", message: { content } }], usage: { total_tokens: 80 } });
  };`)}`;

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function request(baseUrl, path, options = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    ...options,
    headers: options.body ? { "Content-Type": "application/json", ...options.headers } : options.headers,
    signal: AbortSignal.timeout(5000)
  });
  return { status: response.status, body: await response.json() };
}

async function waitUntilHealthy(baseUrl, child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Test server exited before becoming healthy with code ${child.exitCode}`);
    try {
      const result = await request(baseUrl, "/health");
      if (result.status === 200) return result;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Test server did not become healthy");
}

function paddedIntakePdf(attachmentBytes) {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ compress: false });
    const chunks = [];
    pdf.on("data", (chunk) => chunks.push(chunk));
    pdf.once("error", reject);
    pdf.once("end", () => resolve(Buffer.concat(chunks)));
    pdf.text("BoundaryPdfSentinel. These notes describe the sample portfolio and the monthly review of the inventory. The notes provide text for the offline repository Intake check.");
    pdf.file(Buffer.alloc(attachmentBytes), { name: "synthetic-padding.bin" });
    pdf.end();
  });
}

test("HTTP Intake enforces the request body boundary after JSON and PDF Base64 overhead", async (t) => {
  const maxBodyBytes = 25 * 1024 * 1024;
  const firstAttachmentBytes = 12 * 1024 * 1024;
  const firstPdf = await paddedIntakePdf(firstAttachmentBytes);
  const secondPdf = await paddedIntakePdf(maxBodyBytes * 3 / 4 - firstAttachmentBytes - 8192);
  const code = "export const fixtureName = 'BoundaryCodeSentinel';\n";
  const codeFile = new File([code], "fixture.js", { type: "application/javascript" });
  Object.defineProperty(codeFile, "webkitRelativePath", { value: "Boundary/src/fixture.js" });
  const { assessedRoot, files } = repositoryFileSelection([codeFile], [
    new File([firstPdf], "portfolio.pdf", { type: "application/pdf" }),
    new File([secondPdf], "operations.pdf", { type: "application/pdf" })
  ]);
  const selection = previewRepositorySelection(files, [], new Map());
  assert.ok(selection.entries.every(({ preview }) => preview.disposition === "ACCEPTED"));
  const { sources, inventory } = await readReviewedRepositoryFiles(selection.entries, async (file, path, mimeType) => {
    const binary = mimeType === "application/pdf";
    return { path, mimeType, encoding: binary ? "base64" : "utf8",
      content: binary ? Buffer.from(await file.arrayBuffer()).toString("base64") : await file.text() };
  }, () => {});
  const input = { sources, repositoryScope: { version: REPOSITORY_SCOPE_VERSION, reviewed: true,
    assessedRoot, selectionMode: "FOLDER_AND_FILES", exclusions: selection.exclusions, inventory } };
  const base64Overhead = sources.slice(1).reduce((sum, { content }, index) => sum + content.length - inventory[index + 1].size, 0);
  assert.ok(base64Overhead > 0);

  // Reserve four digits for the padded code file's inventory size before measuring the envelope.
  inventory[0].size = 1000;
  const bodyBytesBeforePadding = Buffer.byteLength(JSON.stringify(input));
  function bodyAtSize(targetBytes) {
    const paddingBytes = targetBytes - bodyBytesBeforePadding;
    assert.ok(paddingBytes >= 0);
    sources[0].content = code + " ".repeat(paddingBytes);
    inventory[0].size = Buffer.byteLength(sources[0].content);
    const body = JSON.stringify(input);
    assert.equal(Buffer.byteLength(body), targetBytes);
    assert.ok(inventory.every(({ size }) => size <= MAX_SOURCE_BYTES));
    assert.ok(inventory.reduce((sum, { size }) => sum + size, 0) < maxBodyBytes);
    return body;
  }

  const port = await availablePort();
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const forbidFetch = "data:text/javascript,globalThis.fetch=()=>{console.log('UNEXPECTED_TEST_TRANSPORT');throw new Error('Offline test cannot fetch')};";
  const child = spawn(process.execPath, ["--import", forbidFetch, "src/server.js"], {
    cwd: repositoryRoot, stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: "development", ALLOWED_ORIGIN: baseUrl.origin }
  });
  const exited = once(child, "exit");
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  const preflight = (body) => request(baseUrl, "/api/v2/runs/preflight", { method: "POST", body });
  try {
    await waitUntilHealthy(baseUrl, child);
    const under = await preflight(bodyAtSize(maxBodyBytes - 1));
    assert.equal(under.status, 201);
    assert.equal(under.body.status, "AWAITING_INTAKE_CONFIRMATION");
    assert.equal(under.body.sourceIngestion.selectionMode, "FOLDER_AND_FILES");
    assert.equal(under.body.acquisitionDiagnostics.counts.PARSED, 3);
    assert.equal(under.body.acquisitionDiagnostics.counts.CONTENT_EXTRACTED, 3);
    assert.equal(under.body.acquisitionDiagnostics.technicalLoss.count, 0);
    assert.equal(under.body.acquisitionDiagnostics.genAi.status, "NOT_REQUESTED");
    const over = await preflight(bodyAtSize(maxBodyBytes + 1));
    assert.equal(over.status, 413);
    assert.match(over.body.error, /Request exceeds 25 MB/);
    assert.equal(over.body.runId, undefined);
    const retained = await request(baseUrl, `/api/v2/runs/${under.body.runId}`);
    assert.equal(retained.body.status, "AWAITING_INTAKE_CONFIRMATION");
    assert.equal(retained.body.queueAttempt, 0);
    t.diagnostic(JSON.stringify({ belowBytes: maxBodyBytes - 1, aboveBytes: maxBodyBytes + 1, base64Overhead,
      decodedBytes: inventory.reduce((sum, { size }) => sum + size, 0), statuses: [under.status, over.status] }));
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
  const logs = stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(logs.filter(({ event }) => event === "intake_preflight_completed").length, 1);
  assert.ok(logs.some(({ event, statusCode, route }) => event === "request_failed_safely" && statusCode === 413 && route === "/api/v2/runs/preflight"));
  assert.doesNotMatch(stdout, /UNEXPECTED_TEST_TRANSPORT|BoundaryPdfSentinel|BoundaryCodeSentinel/);
});

test("HTTP workflow exposes readiness and fails closed before unconfigured provider execution", async () => {
  const port = await availablePort();
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: repositoryRoot,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      NODE_ENV: "development",
      ALLOWED_ORIGIN: baseUrl.origin,
      COGNITIVE_QUEUE_POLL_MS: "60000"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString().slice(0, 2000); });
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  try {
    const health = await waitUntilHealthy(baseUrl, child);
    assert.equal(health.body.status, "ok");
    assert.equal(health.body.runStore, "MEMORY");
    const disabledPartial = await request(baseUrl, "/api/v2/runs/test/partial-budget-review", { method: "POST", body: "{}" });
    assert.equal(disabledPartial.status, 404);
    assert.equal((await request(baseUrl, "/api/v2/runs/test/execute-partial", { method: "POST", body: "{}" })).status, 404);
    assert.deepEqual(health.body.cognitiveReadiness, {
      status: "CONFIGURATION_REQUIRED",
      issueCodes: ["MODEL_CREDENTIALS_MISSING"],
      credentials: { requiredProviderCount: 3, configuredProviderCount: 0 },
      roleSlots: { requiredSlotCount: 6, configuredSlotCount: 6 },
      topologyStatus: "NOT_EVALUATED"
    });

    const models = await request(baseUrl, "/api/v2/models");
    assert.equal(models.status, 200);
    assert.equal(models.body.schemaVersion, "model-policy-view-1.1.0");
    assert.equal(models.body.mode, "ALWAYS_ON");
    assert.deepEqual(models.body.readiness, health.body.cognitiveReadiness);
    assert.equal(models.body.roleSlots.length, 6);
    assert.ok(models.body.roleSlots.every((slot) => Array.isArray(slot.stages) && slot.stages.length > 0));
    assert.equal(models.body.profiles.length, 16);
    assert.ok(models.body.profiles.every((profile) => !profile.credentialAvailable));

    const packageSchema = await request(baseUrl, "/api/v2/contracts/readiness-package/2.6.0");
    assert.equal(packageSchema.status, 200);
    assert.equal(packageSchema.body.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(packageSchema.body.properties.schemaVersion.const, "2.6.0");
    assert.equal(packageSchema.body.properties.cognitive.properties.contractVersion.const, "3.1.0");
    assert.equal(packageSchema.body["x-contract-coverage"], "NESTED_LEDGERS_AND_GOVERNANCE_INVARIANTS");
    assert.ok(packageSchema.body.properties.cognitive.required.includes("transmissionManifest"));
    const fallbackSchema = await request(baseUrl, "/api/v2/contracts/readiness-package/1.4.0");
    assert.equal(fallbackSchema.status, 200);
    assert.equal(fallbackSchema.body.properties.schemaVersion.const, "1.4.0");
    assert.equal(fallbackSchema.body.properties.cognitive, undefined);
    const unknownSchema = await request(baseUrl, "/api/v2/contracts/readiness-package/9.9.9");
    assert.equal(unknownSchema.status, 404);

    const faviconSvg = await fetch(new URL("/favicon.svg", baseUrl), { signal: AbortSignal.timeout(5000) });
    assert.equal(faviconSvg.status, 200);
    assert.match(faviconSvg.headers.get("content-type") ?? "", /image\/svg\+xml/);
    const faviconIco = await fetch(new URL("/favicon.ico", baseUrl), { signal: AbortSignal.timeout(5000) });
    assert.equal(faviconIco.status, 204);

    const invalidPreflight = await request(baseUrl, "/api/v2/runs/preflight", {
      method: "POST",
      body: JSON.stringify({ sources: [] })
    });
    assert.equal(invalidPreflight.status, 422);
    assert.equal(invalidPreflight.body.failureCode, "PREFLIGHT_INPUT_INVALID");

    const unparseablePreflight = await request(baseUrl, "/api/v2/runs/preflight", {
      method: "POST",
      body: JSON.stringify({ sources: [{ path: "broken.pdf", mimeType: "application/pdf", encoding: "base64", content: Buffer.from("not-a-pdf").toString("base64") }] })
    });
    assert.equal(unparseablePreflight.status, 422);
    assert.equal(unparseablePreflight.body.failureCode, "NO_SUPPORTED_SOURCE_PARSED");

    const scopedSources = [
      { path: "README.md", mimeType: "text/markdown", content: "# Reviewed Router Service\n\nAccountable owner: Runtime team" },
      { path: "test/demo-landing-zone/handoff.html", mimeType: "text/html", content: '<script id="doc-support-handoff" type="application/json">{invalid json</script>' },
      { path: "public/demo-loader.js", mimeType: "application/javascript", content: "export const mode = 'demo';" }
    ];
    const scopedRequest = {
      sources: scopedSources,
      repositoryScope: {
        version: REPOSITORY_SCOPE_VERSION, reviewed: true, assessedRoot: "Landing",
        exclusions: [{ path: "test/demo-landing-zone/", reason: "Synthetic inventory" }],
        inventory: [...scopedSources.map(({ path }) => ({ path })), { path: "src/production.js", disposition: "KNOWN_IRRELEVANT" }]
      }
    };
    const post = (endpoint, body) => request(baseUrl, endpoint, { method: "POST", body: JSON.stringify(body) });
    const scopedDiscover = await post("/api/discover", scopedRequest);
    const scopedPreflight = await post("/api/v2/runs/preflight", scopedRequest);
    assert.equal(scopedDiscover.status, 200);
    assert.equal(scopedPreflight.status, 201);
    assert.deepEqual(scopedDiscover.body.sourceIngestion, scopedPreflight.body.sourceIngestion);
    assert.equal(scopedPreflight.body.documentationHandoff, null);
    assert.deepEqual(scopedPreflight.body.sourceManifest.map(({ path }) => path), ["README.md", "public/demo-loader.js"]);
    assert.equal(scopedPreflight.body.sourceIngestion.items.find(({ path }) => path === "src/production.js").reasonCode, "SOURCE_NOT_SUBMITTED");
    const editedScope = structuredClone(scopedRequest);
    editedScope.repositoryScope.exclusions[0].reason = "Synthetic demo data only";
    const revisedScope = await post("/api/v2/runs/preflight", editedScope);
    assert.equal(revisedScope.status, 201);
    assert.notEqual(revisedScope.body.runId, scopedPreflight.body.runId);
    const scopedConfirmUrl = `/api/v2/runs/${revisedScope.body.runId}/confirm`;
    const scopedDossier = validateDossier({ ...revisedScope.body.solutionProfile.suggestedDossier, name: "Reviewed Router Service", accountableOwner: "Runtime team" });
    const scopedApproval = { dossier: scopedDossier, resolutions: createIntakeResolutionDraft(scopedDossier, revisedScope.body.solutionProfile), approval: { confirmed: true } };
    const unboundScope = await post(scopedConfirmUrl, scopedApproval);
    assert.equal(unboundScope.status, 409);
    assert.match(unboundScope.body.error, /requires its expected acquisition manifest hash/);
    const staleScope = await post(scopedConfirmUrl, { ...scopedApproval, expectedAcquisitionManifestHash: scopedPreflight.body.sourceIngestion.manifestHash });
    assert.equal(staleScope.status, 409);
    assert.match(staleScope.body.error, /source selection has changed/);
    const scopedConfirmed = await post(scopedConfirmUrl, { ...scopedApproval, expectedAcquisitionManifestHash: revisedScope.body.sourceIngestion.manifestHash });
    assert.equal(scopedConfirmed.status, 200, JSON.stringify(scopedConfirmed.body.error));
    assert.equal(scopedConfirmed.body.executionPacketManifest.acquisitionManifestHash, revisedScope.body.sourceIngestion.manifestHash);
    assert.equal(scopedConfirmed.body.acquisitionStageCounts.assessmentBoundFiles, 2);
    const scopedExecute = await post(`/api/v2/runs/${revisedScope.body.runId}/execute`, {});
    assert.equal(scopedExecute.status, 409);
    assert.match(scopedExecute.body.error, /requires its expected approved Intake snapshot hash/);

    const nestedSources = [
      { path: "apps/router/README.md", mimeType: "text/markdown", content: "# Lantern Router\n\nIntended purpose: Route synthetic tickets." },
      { path: "apps/router/package.json", mimeType: "application/json", content: '{"name":"lantern-router"}' }
    ];
    const nestedRequest = { sources: nestedSources, repositoryScope: { version: REPOSITORY_SCOPE_VERSION, reviewed: true,
      assessedRoot: "Outer folder", inventory: nestedSources.map(({ path }) => ({ path })), exclusions: [] } };
    const nestedDiscover = await post("/api/discover", nestedRequest);
    const nestedPreflight = await post("/api/v2/runs/preflight", nestedRequest);
    assert.equal(nestedDiscover.status, 200);
    assert.equal(nestedPreflight.status, 201);
    assert.equal(nestedPreflight.body.status, "AWAITING_INTAKE_CONFIRMATION");
    assert.equal(nestedPreflight.body.approvedIntake, null);
    assert.equal(nestedPreflight.body.sourceIngestion.repositoryScope.assessedRoot, "Outer folder");
    assert.deepEqual(nestedPreflight.body.sourceIngestion, nestedDiscover.body.sourceIngestion);
    for (const view of [nestedDiscover.body, nestedPreflight.body]) {
      assert.equal(view.projectRootReview, null);
      assert.deepEqual(view.acquisitionStageCounts, { parsedFiles: 2, extractedFiles: 2, intakeQualifiedFiles: 1,
        intakeContributingFiles: 1, proposalEligibleFiles: 0, assessmentBoundFiles: null });
      assert.equal(view.acquisitionDiagnostics.counts.PARSED, 2);
      assert.equal(view.acquisitionDiagnostics.counts.CONTENT_EXTRACTED, 2);
      assert.equal(view.acquisitionDiagnostics.counts.INTAKE_USEFUL, 1);
      assert.equal(view.solutionProfile.sourceCount, 1); // Profile units are not the number of parsed files.
    }
    assert.deepEqual(nestedPreflight.body.sourceManifest.map(({ path }) => path), nestedSources.map(({ path }) => path));
    const readme = nestedPreflight.body.sourceManifest[0];
    assert.equal(readme.evidenceRole, "CONTEXT_ONLY");
    const purposeField = ({ solutionProfile }) => solutionProfile.fields.intendedPurpose;
    assert.equal(purposeField(nestedDiscover.body).value, "Route synthetic tickets.");
    assert.equal(purposeField(nestedDiscover.body).status, "CANDIDATE");
    assert.deepEqual(purposeField(nestedDiscover.body).sourceUnitIds, purposeField(nestedPreflight.body).sourceUnitIds);
    const purpose = nestedPreflight.body.intakeCandidates.candidates.find(({ fieldId }) => fieldId === "intendedPurpose");
    assert.equal(purpose.sanitizedCandidate, "Route synthetic tickets.");
    assert.equal(purpose.providerCandidate, null);
    assert.deepEqual(purpose.sourceRefs.map(({ sourceId }) => sourceId), [readme.id]);

    const competingSources = [...nestedSources,
      { path: "apps/cedar/package.json", mimeType: "application/json", content: '{"name":"cedar-workshop"}' }];
    const competingRequest = { sources: competingSources, repositoryScope: { ...nestedRequest.repositoryScope,
      inventory: competingSources.map(({ path }) => ({ path })) } };
    const competing = await post("/api/v2/runs/preflight", competingRequest);
    assert.equal(competing.status, 201);
    assert.deepEqual(competing.body.projectRootReview, { reasonCode: "MULTIPLE_PROJECT_ROOTS" });
    assert.deepEqual(competing.body.sourceIngestion.items.map(({ path }) => path), competingRequest.repositoryScope.inventory.map(({ path }) => path).sort());
    assert.equal(purposeField(competing.body).status, "UNKNOWN");
    const refreshed = await post(`/api/v2/runs/${competing.body.runId}/discover`, {});
    const legacy = await post("/api/discover", competingRequest);
    assert.equal(refreshed.status, 200);
    assert.equal(legacy.status, 200);
    for (const result of [refreshed, legacy]) assert.deepEqual(result.body.projectRootReview, competing.body.projectRootReview);
    for (const result of [refreshed, legacy]) assert.deepEqual(result.body.acquisitionStageCounts, competing.body.acquisitionStageCounts);

    const singleRoot = await post("/api/v2/runs/preflight", { ...competingRequest, repositoryScope: { ...competingRequest.repositoryScope,
      exclusions: [{ path: "apps/cedar/", reason: "Separate synthetic project" }] } });
    assert.equal(singleRoot.status, 201);
    assert.equal(singleRoot.body.projectRootReview, null);
    assert.equal(purposeField(singleRoot.body).value, "Route synthetic tickets.");
    assert.deepEqual(singleRoot.body.sourceIngestion.items.map(({ path }) => path), competing.body.sourceIngestion.items.map(({ path }) => path));

    const preflight = await request(baseUrl, "/api/v2/runs/preflight", {
      method: "POST",
      body: JSON.stringify({ sources: [{
        path: "docs/current-architecture.html",
        mimeType: "text/html",
        content: "<html><head><title>Router Integration Case — Current Architecture</title></head><body><p>Roles: REASONER · WORKHORSE · QUALITY_CHECKER with fallback provider routing.</p></body></html>"
      }] })
    });
    assert.equal(preflight.status, 201);
    assert.equal(preflight.body.stage, "DETERMINISTIC_DISCOVERY_COMPLETED");
    assert.equal(preflight.body.solutionProfile.suggestedDossier.name, "Router Integration Case");
    assert.deepEqual(preflight.body.solutionProfile.suggestedDossier.roles, []);
    assert.equal(preflight.body.solutionProfile.assessmentIntakeFacts.REGULATORY_ROLES.answerState, "UNKNOWN");
    const acquiredName = preflight.body.intakeCandidates.candidates.find((candidate) => candidate.fieldId === "name");
    assert.equal(acquiredName.sanitizedCandidate, "Router Integration Case");
    assert.equal(acquiredName.confidence, "MEDIUM");
    assert.equal(acquiredName.sourceRefs[0].extractionMethod, "HTML_ARCHITECTURE_TITLE");
    const unapprovedRetrievalPlan = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(preflight.body.runId)}/retrieval-plan`, {
      method: "POST",
      body: JSON.stringify({})
    });
    assert.equal(unapprovedRetrievalPlan.status, 400);
    assert.match(unapprovedRetrievalPlan.body.error, /explicit confirmation/i);
    const unavailableLocalReread = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(preflight.body.runId)}/retrieval-plan/execute`, {
      method: "POST",
      body: JSON.stringify({})
    });
    assert.equal(unavailableLocalReread.status, 409);
    const dossier = validateDossier({ ...preflight.body.solutionProfile.suggestedDossier, accountableOwner: "HTTP test owner" });
    const confirmed = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(preflight.body.runId)}/confirm`, {
      method: "POST",
      body: JSON.stringify({ dossier, resolutions: createIntakeResolutionDraft(dossier, preflight.body.solutionProfile), approval: { confirmed: true, actorRef: "HTTP_TEST_USER" } })
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.stage, "INTAKE_CONFIRMED");
    assert.ok(confirmed.body.approvedIntake.snapshotHash);
    assert.equal(confirmed.body.executionPacketManifest.snapshotHash, confirmed.body.approvedIntake.snapshotHash);
    const stale = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(preflight.body.runId)}/execute`, {
      method: "POST", body: JSON.stringify({ expectedSnapshotHash: "0".repeat(64) })
    });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /Intake revision has changed/);
    assert.deepEqual(
      confirmed.body.executionPacketManifest.packets.map((packet) => packet.id).sort(),
      confirmed.body.packets.map((packet) => packet.id).sort()
    );

    const execute = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(preflight.body.runId)}/execute`, { method: "POST" });
    assert.equal(execute.status, 503);
    assert.equal(execute.body.failureCode, "MODEL_ROUTE_UNAVAILABLE");
    assert.notEqual(execute.body.error, "Assessment failed safely");
    assert.match(execute.body.error, /credential/i);
    assert.equal(execute.body.readiness?.status, "CONFIGURATION_REQUIRED");
    assert.ok(execute.body.readiness?.issueCodes.includes("MODEL_CREDENTIALS_MISSING"));
    const retryExecute = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(preflight.body.runId)}/execute`, { method: "POST" });
    assert.equal(retryExecute.status, 503);
    assert.equal(retryExecute.body.failureCode, "MODEL_ROUTE_UNAVAILABLE");
    const unchanged = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(preflight.body.runId)}`);
    assert.equal(unchanged.body.status, "AWAITING_TRANSMISSION_APPROVAL");
    assert.equal(unchanged.body.stage, "INTAKE_CONFIRMED");

    const browserPreflight = await request(baseUrl, "/api/v2/runs/preflight", {
      method: "POST",
      body: JSON.stringify({ sources: [{ path: "README.md", mimeType: "text/markdown", content: "# Browser Case\nIntended purpose: Sort synthetic records.\nCurrent lifecycle stage: Design and Development\nTarget lifecycle stage: Verification and Validation" }] })
    });
    assert.equal(browserPreflight.status, 201);
    assert.equal(browserPreflight.body.solutionProfile.fields.intendedPurpose.value, "Sort synthetic records.");
    assert.equal(browserPreflight.body.solutionProfile.fields.currentStage.value, "DESIGN_AND_DEVELOPMENT");
    assert.equal(browserPreflight.body.solutionProfile.fields.targetStage.value, "VERIFICATION_AND_VALIDATION");
    const missingResolutions = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(browserPreflight.body.runId)}/confirm`, {
      method: "POST",
      body: JSON.stringify({
        dossier: { name: "Browser Case", accountableOwner: "HTTP test owner", currentStage: "UNKNOWN", targetStage: "UNKNOWN" },
        approval: { confirmed: true, actorRef: "HTTP_TEST_USER" }
      })
    });
    assert.equal(missingResolutions.status, 422);
    assert.match(missingResolutions.body.error, /field resolutions are required/i);
    assert.notEqual(missingResolutions.body.error, "Assessment failed safely");

    const browserDossier = {
      name: "Browser Case",
      accountableOwner: "HTTP test owner",
      intendedPurpose: "",
      expectedValue: "",
      currentStage: "UNKNOWN",
      targetStage: "UNKNOWN",
      jurisdictions: [],
      roles: [],
      users: [],
      data: { categories: [] },
      exposure: { currentUserAccess: "UNKNOWN", intendedUserAccess: "UNKNOWN", productionAccess: null, consequentialDecisions: null },
      agent: { usesAgents: null, canTakeActions: null, irreversibleActions: null, humanOverride: null },
      classification: { prohibitedPractice: null, highRiskCandidate: null },
      intakeAnswers: {},
      operatingBoundary: { allowedUses: [], excludedUses: [], environment: "UNKNOWN", userScope: "", dataScope: "", integrationScope: "", permissionScope: "", autonomyScope: "", monitoringOwner: "", expiresAt: null }
    };
    const browserConfirm = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(browserPreflight.body.runId)}/confirm`, {
      method: "POST",
      body: JSON.stringify({
        dossier: browserDossier,
        resolutions: createIntakeResolutionDraft(browserDossier, browserPreflight.body.solutionProfile),
        approval: { confirmed: true, actorRef: "HTTP_TEST_USER" }
      })
    });
    assert.equal(browserConfirm.status, 200);
    assert.equal(browserConfirm.body.stage, "INTAKE_CONFIRMED");
    assert.ok(browserConfirm.body.domainStagePackets?.manifestHash);
    assert.ok(browserConfirm.body.domainGapAnalysis?.analysisHash);
    assert.equal(browserConfirm.body.domainStagePackets.domains.B.signalState, "ACQUIRED_SOURCE_SILENCE");
    const unapprovedDomainGapPlan = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(browserPreflight.body.runId)}/domain-gap-plan`, {
      method: "POST",
      body: JSON.stringify({})
    });
    assert.equal(unapprovedDomainGapPlan.status, 400);
    assert.match(unapprovedDomainGapPlan.body.error, /explicit confirmation/i);
    const unavailableDomainReread = await request(baseUrl, `/api/v2/runs/${encodeURIComponent(browserPreflight.body.runId)}/domain-gap-plan/execute`, {
      method: "POST",
      body: JSON.stringify({})
    });
    assert.equal(unavailableDomainReread.status, 409);
    for (const [field, value] of [["intendedPurpose", null], ["currentStage", "UNKNOWN"], ["targetStage", "UNKNOWN"]]) {
      const fact = browserConfirm.body.solutionProfile.fields[field];
      assert.equal(fact.status, "UNKNOWN");
      assert.equal(fact.value, value);
      assert.equal(fact.confirmedBy, null);
      assert.deepEqual(fact.sourceUnitIds, []);
      assert.equal(browserConfirm.body.solutionProfile.contradictions.some((item) => item.field === field), false);
    }
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null) await once(child, "exit");
  }
  assert.equal(stderr, "");
  const logs = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(logs.some((record) => record.event === "service_started" && record.runStore === "MEMORY"));
  assert.ok(logs.some((record) => record.event === "intake_preflight_completed" && record.parsedCount === 1));
  assert.ok(logs.some((record) => record.event === "http_request_completed" && record.route === "/api/v2/runs/preflight" && record.runId === null));
  assert.ok(logs.some((record) => record.event === "request_failed_safely" && record.route === "/api/v2/runs/preflight" && record.statusCode === 422 && record.failureCode === "PREFLIGHT_INPUT_INVALID"));
  assert.ok(logs.some((record) => record.event === "intake_final_approval_completed"));
  assert.ok(logs.some((record) => record.event === "request_failed_safely" && record.statusCode === 503));
  assert.ok(logs.some((record) => record.event === "http_request_completed" && record.route === "/api/v2/runs/:runId/confirm"));
  assert.ok(logs.every((record) => record.timestamp && record.level && record.buildRevision));
  assert.doesNotMatch(stdout, /Router Integration Case|current-architecture\.html|fallback provider routing/);
});

async function assertHttpReviewShortfall(adaptive) {
  const port = await availablePort();
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const forbidFetch = "data:text/javascript,globalThis.fetch=()=>{console.log('UNEXPECTED_TEST_TRANSPORT');throw new Error('Offline test cannot fetch')};";
  const headroom = { VERIFICATION: { calls: adaptive ? 24 : 47, tokens: 100000 }, ADJUDICATION: { calls: adaptive ? 24 : 1, tokens: 10000 } };
  const child = spawn(process.execPath, ["--import", forbidFetch, "src/server.js"], {
    cwd: repositoryRoot,
    env: {
      PATH: process.env.PATH, PORT: String(port), NODE_ENV: "development", ALLOWED_ORIGIN: baseUrl.origin,
      COGNITIVE_MAX_CALLS_PER_RUN: "48", COGNITIVE_PROTECTED_REVIEW_HEADROOM: JSON.stringify(headroom), COGNITIVE_QUEUE_POLL_MS: "10",
      ...(adaptive ? { COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH: "1" } : {}),
      OPENAI_API_KEY: "[redacted]]", XAI_API_KEY: "[redacted]]", MOONSHOT_API_KEY: "[redacted]]"
    },
    stdio: ["ignore", "pipe", "ignore"]
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  const exited = once(child, "exit");
  const sourceMarker = "FixtureOnlyStorageTitle";
  try {
    const health = await waitUntilHealthy(baseUrl, child);
    assert.equal(health.body.cognitiveReadiness.status, "READY");
    const preflight = await request(baseUrl, "/api/v2/runs/preflight", { method: "POST", body: JSON.stringify({
      sources: [{ path: `src/${sourceMarker}.js`, mimeType: "application/javascript", content: "export function purge(pool) { return pool.query('DELETE FROM chat_sessions WHERE expires_at <= NOW()'); }" }]
    }) });
    assert.equal(preflight.status, 201);
    const runPath = `/api/v2/runs/${preflight.body.runId}`;
    const dossier = structuredClone(SAMPLE_REQUEST.dossier);
    const confirmed = await request(baseUrl, `${runPath}/confirm`, { method: "POST", body: JSON.stringify({ dossier,
      resolutions: createIntakeResolutionDraft(dossier, preflight.body.solutionProfile), approval: { confirmed: true, actorRef: "HTTP_TEST_USER" }
    }) });
    assert.equal(confirmed.status, 200);
    const execute = await request(baseUrl, `${runPath}/execute`, { method: "POST", body: JSON.stringify({
      expectedSnapshotHash: confirmed.body.approvedIntake.snapshotHash, maxCalls: 1000
    }) });
    assert.equal(execute.status, 409);
    assert.equal(execute.body.failureCode, "COGNITIVE_PLAN_INFEASIBLE");
    const { status, minimumCalls, protectedHeadroomByStage, adaptiveDomain, violations } = execute.body.feasibility;
    assert.equal(status, "DOES_NOT_FIT");
    assert.ok(minimumCalls.DOMAIN_ASSESSMENT > 0);
    assert.equal(minimumCalls.RUN, 3 + minimumCalls.DOMAIN_ASSESSMENT);
    assert.ok(minimumCalls.RUN <= 48, "the primary work alone is below the run cap");
    if (adaptive) {
      assert.equal(adaptiveDomain.candidateClaimBound, minimumCalls.DOMAIN_ASSESSMENT);
      assert.ok(adaptiveDomain.primaryReservedTokens > 0);
      assert.ok(adaptiveDomain.noEvidenceWorkItems > 0);
      assert.deepEqual(adaptiveDomain.blockedPlanReasons, []);
    } else assert.equal(adaptiveDomain, undefined);
    assert.deepEqual(protectedHeadroomByStage, headroom);
    assert.deepEqual(violations, [{ stage: "RUN", metric: "CALLS", required: minimumCalls.SOLUTION_UNDERSTANDING + minimumCalls.DOMAIN_ASSESSMENT + 48, limit: 48 }]);
    assert.match(execute.body.error, /narrower assessment scope/);
    const message = describeAnalysisAdmissionRejection(execute.body, execute.status);
    assert.match(message, /Analysis was not queued.*did not send assessment evidence.*or produce a readiness recommendation/);
    assert.match(message, new RegExp(`Whole run: the admission check requires capacity for at least ${violations[0].required} calls; limit 48`));
    assert.match(message, new RegExp(`The modeled primary plan lists ${minimumCalls.RUN} calls on its own\\. The admission requirement also protects capacity for independent review`));
    assert.match(message, /Keep relevant evidence in scope/);
    assert.doesNotMatch(message, /narrower assessment scope/);
    const unsafe = new RegExp(`${sourceMarker}|SOURCE_PACKET|chat_sessions`);
    assert.doesNotMatch(JSON.stringify(execute.body), unsafe);
    assert.doesNotMatch(message, unsafe);
    const unchanged = await request(baseUrl, runPath);
    assert.equal(unchanged.body.stage, "INTAKE_CONFIRMED");
    assert.equal(unchanged.body.queueAttempt, 0);
    assert.equal(unchanged.body.approvedIntake.snapshotHash, confirmed.body.approvedIntake.snapshotHash);
    assert.equal(unchanged.body.executionPacketManifest.acquisitionManifestHash, preflight.body.sourceIngestion.manifestHash);
    assert.ok(unchanged.body.packets.every(({ transmissionState }) => transmissionState === "PENDING_APPROVAL"));
    const result = await request(baseUrl, `${runPath}/result`);
    assert.equal(result.status, 409);
    assert.equal(result.body.recommendation, undefined);
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
  assert.doesNotMatch(stdout, /UNEXPECTED_TEST_TRANSPORT|cognitive_execution_(?:queued|started)/);
}

test("HTTP fixed execution rejects a shortfall with protected review capacity before queueing or fetching", () => assertHttpReviewShortfall(false));

for (const maxCalls of [2, 3]) {
  test(`HTTP fixed routing keeps a neutral code summary unrouted with a ${maxCalls}-call cap`, async (t) => {
    const port = await availablePort();
    const baseUrl = new URL(`http://127.0.0.1:${port}`);
    const headroom = { VERIFICATION: { calls: 1, tokens: 10000 }, ADJUDICATION: { calls: 1, tokens: 10000 } };
    const forbidTransport = "data:text/javascript,globalThis.fetch=()=>{console.log('UNEXPECTED_TEST_TRANSPORT');throw new Error('Offline test cannot fetch')};";
    const child = spawn(process.execPath, ["--import", maxCalls === 2 ? forbidTransport : emptyAssessmentTransport, "src/server.js"], {
      cwd: repositoryRoot, stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: "development", ALLOWED_ORIGIN: baseUrl.origin,
        COGNITIVE_MAX_CALLS_PER_RUN: String(maxCalls), COGNITIVE_PROTECTED_REVIEW_HEADROOM: JSON.stringify(headroom),
        COGNITIVE_QUEUE_POLL_MS: "10", OPENAI_API_KEY: "fixture-openai", MOONSHOT_API_KEY: "fixture-moonshot", XAI_API_KEY: "fixture-xai" }
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const exited = once(child, "exit");
    const post = (path, body) => request(baseUrl, path, { method: "POST", body: JSON.stringify(body) });
    try {
      await waitUntilHealthy(baseUrl, child);
      assert.equal((await request(baseUrl, "/api/config")).body.reviewedBudgets, false);
      const preflight = await post("/api/v2/runs/preflight", {
        sources: [{ path: "src/card.js", mimeType: "application/javascript", content: 'export const cardColor = () => "amber";' }]
      });
      assert.equal(preflight.status, 201);
      assert.equal(preflight.body.acquisitionDiagnostics.counts.PARSED, 1);
      const runPath = `/api/v2/runs/${preflight.body.runId}`;
      const dossier = structuredClone(SAMPLE_REQUEST.dossier);
      const confirmed = await post(`${runPath}/confirm`, { dossier, resolutions: createIntakeResolutionDraft(dossier, preflight.body.solutionProfile), approval: { confirmed: true } });
      assert.equal(confirmed.status, 200);
      const execution = await post(`${runPath}/execute`, { expectedSnapshotHash: confirmed.body.approvedIntake.snapshotHash });
      if (maxCalls === 2) {
        assert.equal(execution.status, 409);
        assert.equal(execution.body.failureCode, "COGNITIVE_PLAN_INFEASIBLE");
        const { minimumCalls, protectedHeadroomByStage, violations } = execution.body.feasibility;
        assert.deepEqual(minimumCalls, { RUN: 3, SOLUTION_UNDERSTANDING: 1, DOMAIN_ASSESSMENT: 0, SYNTHESIS: 1, FACT_CHECK: 1 });
        assert.deepEqual(protectedHeadroomByStage, headroom);
        assert.deepEqual(violations, [{ stage: "RUN", metric: "CALLS", required: 3, limit: 2 }]);
        assert.equal((await request(baseUrl, runPath)).body.queueAttempt, 0);
        assert.doesNotMatch(stdout, /UNEXPECTED_TEST_TRANSPORT|cognitive_execution_(?:queued|started)/);
        t.diagnostic(`Admission requires ${minimumCalls.RUN} calls with ${minimumCalls.DOMAIN_ASSESSMENT} domain calls.`);
      } else {
        assert.equal(execution.status, 202, JSON.stringify(execution.body));
        assert.equal(execution.body.queueAttempt, 1);
        let state;
        for (let attempt = 0; attempt < 80; attempt++) {
          state = (await request(baseUrl, runPath)).body;
          if (["COMPLETED", "FAILED"].includes(state.status)) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(state.status, "COMPLETED", JSON.stringify({ stage: state.stage, code: state.failureCode, error: state.error }));
        const result = await request(baseUrl, `${runPath}/result`);
        assert.equal(result.status, 200);
        const { cognitive, coverageMatrix, hardGates } = result.body;
        assert.equal(cognitive.budget.maxCalls, maxCalls);
        assert.equal(cognitive.budget.calls, 2);
        assert.deepEqual(cognitive.modelExecutionTrace.map(({ schemaName, status }) => [schemaName, status]),
          [["solution_model", "COMPLETED"], ["readiness_synthesis", "COMPLETED"]]);
        assert.deepEqual(cognitive.transmissionManifest.map(({ stage }) => stage), ["SOLUTION_UNDERSTANDING", "CONTROLLED_SYNTHESIS"]);
        assert.ok(cognitive.transmissionManifest.every(({ containsRawEvidence }) => !containsRawEvidence));
        assert.deepEqual(cognitive.claimLedger, []);
        assert.deepEqual(cognitive.lockedFindings, []);
        assert.equal(cognitive.coverage.assessedDomainCount, 0);
        assert.equal(coverageMatrix.complete, false);
        assert.equal(coverageMatrix.counts.ASSESSED, 0);
        assert.equal(coverageMatrix.counts.UNKNOWN, 270);
        assert.ok(coverageMatrix.entries.every(({ status, evidenceStatus }) =>
          status === "UNKNOWN" && evidenceStatus === "NO_RELEVANT_EVIDENCE_PACKET"));
        assert.ok(hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
        assert.ok(result.body.publicationGate.limitations.includes("ASSESSMENT_COVERAGE_INCOMPLETE"));
        assert.equal(cognitive.coverage.verificationTelemetry.branches.FINAL_FACT_CHECK.skipReason, "NO_ELIGIBLE_NARRATIVE_ITEMS");
        assert.match(Object.fromEntries(assessmentStatusRows(result.body))["Evidence coverage"], /No eligible evidence was routed/);
        assert.equal(result.body.recommendation.formalApproval, false);
        t.diagnostic(JSON.stringify({ calls: cognitive.budget.calls, estimatedDomainCalls: 0,
          coverageComplete: coverageMatrix.complete, coverageCounts: coverageMatrix.counts,
          incompleteAssessmentGate: hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE") }));
      }
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  });
}

test("HTTP reviewed budgets reject stale approvals and enforce the approved scenario in the worker", async () => {
  const port = await availablePort();
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const child = spawn(process.execPath, ["--import", emptyAssessmentTransport, "src/server.js"], {
    cwd: repositoryRoot, stdio: "ignore",
    env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: "development", ALLOWED_ORIGIN: baseUrl.origin,
      COGNITIVE_REVIEWED_BUDGETS: "true", COGNITIVE_REVIEWED_BUDGET_EXTRA_ATTEMPTS: "5", COGNITIVE_MAX_CALLS_PER_RUN: "3",
      COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH: "1", COGNITIVE_QUEUE_POLL_MS: "10",
      COGNITIVE_REVIEWED_BUDGET_CEILINGS: JSON.stringify({ run: { calls: 180, elapsedMs: 1800000 },
        stages: { VERIFICATION: { elapsedMs: 1800000 }, DOMAIN_ASSESSMENT: { elapsedMs: 1800000 }, ADJUDICATION: { elapsedMs: 1800000 } } }),
      OPENAI_API_KEY: "fixture-openai", MOONSHOT_API_KEY: "fixture-moonshot", XAI_API_KEY: "fixture-xai" }
  });
  const exited = once(child, "exit");
  const post = (path, body) => request(baseUrl, path, { method: "POST", body: JSON.stringify(body) });
  try {
    await waitUntilHealthy(baseUrl, child);
    assert.equal((await request(baseUrl, "/api/config")).body.reviewedBudgets, true);
    const preflight = await post("/api/v2/runs/preflight", {
      sources: [{ path: "src/runtime.js", mimeType: "application/javascript", content: "export function purge(pool) { return pool.query('DELETE FROM session_records WHERE expires_at <= NOW()'); }" }]
    });
    assert.equal(preflight.status, 201);
    const runPath = `/api/v2/runs/${preflight.body.runId}`;
    const dossier = structuredClone(SAMPLE_REQUEST.dossier);
    const confirmed = await post(`${runPath}/confirm`, { dossier, resolutions: createIntakeResolutionDraft(dossier, preflight.body.solutionProfile), approval: { confirmed: true } });
    assert.equal(confirmed.status, 200);
    const intake = { expectedSnapshotHash: confirmed.body.approvedIntake.snapshotHash };
    const beforePreview = (await request(baseUrl, runPath)).body;
    const preview = await post(`${runPath}/budget-review`, intake);
    assert.equal(preview.status, 200);
    assert.deepEqual((await post(`${runPath}/budget-review`, intake)).body, preview.body);
    assert.deepEqual((await request(baseUrl, runPath)).body, beforePreview);
    assert.equal(preview.body.domainWork.version, "reviewed-domain-work-1.0.0");
    assert.equal(preview.body.domainWork.mode, "ADAPTIVE");
    assert.deepEqual(preview.body.domainWork.domains.map(({ domain }) => domain), ["A", "B", "C", "D", "E", "F"]);
    assert.deepEqual(preview.body.scenarios.map(({ extraAttempts }) => extraAttempts), [0, 2, 5]);
    const [chosen] = preview.body.scenarios;
    assert.equal(chosen.status, "HIGHER_BUDGET_REQUIRED");
    assert.ok(chosen.defaultShortfalls.some(({ scope, metric, limit }) => scope === "RUN" && metric === "calls" && limit === 3));
    assert.doesNotMatch(JSON.stringify(preview.body), /session_records|src\/runtime\.js|SOURCE_PACKET|fixture-openai|bodyHash|profileId/);
    for (const expectedBudgetPreviewHash of [undefined, "stale"]) {
      const rejected = await post(`${runPath}/execute`, { ...intake, expectedBudgetPreviewHash, budgetScenarioId: "NONE" });
      assert.equal(rejected.status, 409);
      assert.equal(rejected.body.failureCode, "EXECUTION_PLAN_ATTEMPT_MISMATCH");
    }
    assert.equal((await request(baseUrl, runPath)).body.queueAttempt, 0);
    const selection = { ...intake, expectedBudgetPreviewHash: preview.body.previewHash, budgetScenarioId: "NONE", maxCalls: 9000 };
    const races = await Promise.all([post(`${runPath}/execute`, selection), post(`${runPath}/execute`, selection)]);
    assert.deepEqual(races.map(({ status }) => status).sort(), [202, 409]);
    const queued = races.find(({ status }) => status === 202).body;
    assert.match(preview.body.workPlanHash, /^[a-f0-9]{64}$/);
    assert.equal(queued.approvedBudget.workPlanHash, preview.body.workPlanHash);
    assert.deepEqual(queued.approvedBudget.limits, chosen.offeredLimits);
    let status;
    for (let attempt = 0; attempt < 80; attempt++) {
      status = (await request(baseUrl, runPath)).body;
      if (["COMPLETED", "FAILED"].includes(status.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(status.status, "COMPLETED", JSON.stringify({ stage: status.stage, code: status.failureCode, error: status.error }));
    const result = await request(baseUrl, `${runPath}/result`);
    assert.equal(result.status, 200);
    const budget = result.body.cognitive.budget;
    assert.deepEqual(budget.reviewed, queued.approvedBudget);
    assert.equal(budget.reviewedPartial, undefined);
    assert.equal(budget.maxCalls, chosen.offeredLimits.run.calls);
    assert.equal(budget.executionAllowances.maxAdditionalAttempts, 0);
    assert.ok(budget.calls <= chosen.offeredLimits.run.calls);
    const plannedSelections = preview.body.domainWork.domains.flatMap(({ domain, batches }) => batches
      .filter(({ status }) => status === "PLANNED").map(({ sourceUnitIds }) => JSON.stringify([`DOMAIN_${domain}`, sourceUnitIds])));
    const sentSelections = result.body.cognitive.transmissionManifest.filter(({ stage }) => /^DOMAIN_[A-F]$/.test(stage))
      .map(({ stage, sourceUnitIds }) => JSON.stringify([stage, [...sourceUnitIds].sort()]));
    assert.ok(plannedSelections.length > 0);
    assert.deepEqual(sentSelections.sort(), plannedSelections.sort());
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
});

for (const withReview of [false, true]) {
  test(`HTTP reviewed full scope without routed batches ${withReview ? "checks eligible facts and narrative" : "skips checks with no eligible items"}`, async (t) => {
    const port = await availablePort();
    const baseUrl = new URL(`http://127.0.0.1:${port}`);
    const child = spawn(process.execPath, ["--import", withReview ? unroutedReviewTransport : emptyAssessmentTransport, "src/server.js"], {
      cwd: repositoryRoot, stdio: "ignore",
      env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: "development", ALLOWED_ORIGIN: baseUrl.origin,
        COGNITIVE_REVIEWED_BUDGETS: "true", COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH: "1", COGNITIVE_QUEUE_POLL_MS: "10",
        COGNITIVE_MAX_CALLS_PER_RUN: "4", OPENAI_API_KEY: "fixture-openai", MOONSHOT_API_KEY: "fixture-moonshot", XAI_API_KEY: "fixture-xai" }
    });
    const exited = once(child, "exit");
    const post = (path, body) => request(baseUrl, path, { method: "POST", body: JSON.stringify(body) });
    try {
      await waitUntilHealthy(baseUrl, child);
      const preflight = await post("/api/v2/runs/preflight", {
        sources: [{ path: "src/card.js", mimeType: "application/javascript", content: 'export const cardColor = () => "amber";' }]
      });
      assert.equal(preflight.status, 201);
      const runPath = `/api/v2/runs/${preflight.body.runId}`;
      const dossier = structuredClone(SAMPLE_REQUEST.dossier);
      const confirmed = await post(`${runPath}/confirm`, { dossier, resolutions: createIntakeResolutionDraft(dossier, preflight.body.solutionProfile), approval: { confirmed: true } });
      assert.equal(confirmed.status, 200);
      const intake = { expectedSnapshotHash: confirmed.body.approvedIntake.snapshotHash };
      const preview = await post(`${runPath}/budget-review`, intake);
      assert.equal(preview.status, 200);
      const { plannedBatchCount, claimBound, unboundItemCount, domainWork, scenarios, holds, workPlanHash, previewHash } = preview.body;
      assert.equal(plannedBatchCount, 0);
      assert.equal(claimBound, 0);
      assert.ok(unboundItemCount > 0);
      const batches = domainWork.domains.flatMap(({ batches }) => batches);
      assert.equal(batches.flatMap(({ workItemIds }) => workItemIds).length, unboundItemCount);
      assert.ok(batches.every(({ status }) => status === "NO_ROUTED_EVIDENCE"));
      assert.deepEqual(holds, { VERIFICATION: { calls: 0, tokens: 0 }, ADJUDICATION: { calls: 0, tokens: 0 } });
      const [baseline] = scenarios;
      assert.equal(baseline.status, "FITS_DEFAULT");
      assert.equal(baseline.required.run.calls, 4);
      assert.deepEqual(Object.fromEntries(Object.entries(baseline.required.stages).map(([stage, { calls }]) => [stage, calls])),
        { SOLUTION_UNDERSTANDING: 1, DOMAIN_ASSESSMENT: 0, VERIFICATION: 1, ADJUDICATION: 0, SYNTHESIS: 1, FACT_CHECK: 1 });
      assert.equal((await request(baseUrl, runPath)).body.queueAttempt, 0);
      const deferral = await post(`${runPath}/partial-budget-review`, { ...intake, expectedWorkPlanHash: workPlanHash, deferredBatchIds: [batches[0].id] });
      assert.equal(deferral.status, 422);
      assert.equal(deferral.body.failureCode, "PARTIAL_SCOPE_SELECTION_INVALID");

      const queued = await post(`${runPath}/execute`, { ...intake, expectedBudgetPreviewHash: previewHash, budgetScenarioId: "NONE" });
      assert.equal(queued.status, 202, JSON.stringify(queued.body));
      assert.equal(queued.body.approvedBudget.workPlanHash, workPlanHash);
      let state;
      for (let attempt = 0; attempt < 80; attempt++) {
        state = (await request(baseUrl, runPath)).body;
        if (["COMPLETED", "FAILED"].includes(state.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(state.status, "COMPLETED", JSON.stringify({ stage: state.stage, code: state.failureCode, error: state.error }));
      const result = await request(baseUrl, `${runPath}/result`);
      assert.equal(result.status, 200);
      const { cognitive, coverageMatrix, hardGates, publicationGate } = result.body;
      const trace = cognitive.modelExecutionTrace;
      assert.ok(trace.every(({ status }) => status === "COMPLETED"), JSON.stringify(trace.map(({ schemaName, failureCode }) => ({ schemaName, failureCode }))));
      assert.deepEqual(trace.map(({ schemaName }) => schemaName), withReview
        ? ["solution_model", "solution_fact_verification", "readiness_synthesis", "narrative_fact_check"]
        : ["solution_model", "readiness_synthesis"]);
      assert.equal(cognitive.budget.calls, trace.length);
      assert.deepEqual(cognitive.budget.reviewed, queued.body.approvedBudget);
      assert.equal(cognitive.budget.reviewedPartial, undefined);
      assert.deepEqual(cognitive.claimLedger, []);
      assert.deepEqual(cognitive.lockedFindings, []);
      const review = cognitive.coverage.verificationTelemetry.branches;
      assert.equal(review.EVIDENCE_VERIFICATION.skipReason, "NO_ELIGIBLE_DOMAIN_CLAIMS");
      assert.equal(review.SOLUTION_FACT_VERIFICATION.providerAttempts, withReview ? 1 : 0);
      assert.equal(review.FINAL_FACT_CHECK.providerAttempts, withReview ? 1 : 0);
      if (withReview) {
        assert.notEqual(trace[0].provider, trace[1].provider);
        assert.notEqual(trace[2].provider, trace[3].provider);
        assert.equal(cognitive.solutionModel.verifiedFacts[0].status, "VERIFIED");
        assert.ok(cognitive.solutionModel.verifiedFacts[0].evidenceLinks[0].locallyVerified);
      } else {
        assert.equal(review.SOLUTION_FACT_VERIFICATION.skipReason, "NO_ELIGIBLE_SOLUTION_FACTS");
        assert.equal(review.FINAL_FACT_CHECK.skipReason, "NO_ELIGIBLE_NARRATIVE_ITEMS");
      }
      assert.equal(publicationGate.status, "REPORT_WITH_LIMITATIONS");
      assert.ok(hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
      const mandatory = coverageMatrix.entries.filter(({ mandatory }) => mandatory);
      assert.ok(mandatory.length > 0 && mandatory.every(({ status, evidenceStatus }) => status === "UNKNOWN"
        && evidenceStatus === "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING"));
      assert.ok(cognitive.transmissionManifest.every(({ containsRawEvidence }) => !containsRawEvidence));
      const reservedTokens = trace.reduce((sum, { requestSize }) => sum + requestSize.estimatedInputTokens + requestSize.reservedOutputTokens, 0);
      assert.ok(reservedTokens <= baseline.required.run.tokens);
      t.diagnostic(JSON.stringify({ withReview, forecast: baseline.required.run, calls: trace.length, reservedTokens }));
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  });
}

test("HTTP partial approval queues exactly once and rebuilds the approved scope after restart", async (t) => {
  const port = await availablePort();
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const directory = await mkdtemp(join(tmpdir(), "sae-partial-queue-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkpointPath = join(directory, "queued.json");
  const storeModule = new URL("../src/cognitive/run-store.js", import.meta.url).href;
  const persistenceModule = new URL("../src/cognitive/run-persistence.js", import.meta.url).href;
  const forbidFetch = "data:text/javascript,globalThis.fetch=()=>{console.log('UNEXPECTED_TEST_TRANSPORT');throw new Error('Offline test cannot fetch')};";
  const checkpointImport = (script) => `data:text/javascript,${encodeURIComponent(`
    import { EphemeralRunStore } from ${JSON.stringify(storeModule)};
    import { deserializeDurableRun, serializeDurableRun } from ${JSON.stringify(persistenceModule)};
    import { readFileSync, writeFileSync } from "node:fs";
    const file = ${JSON.stringify(checkpointPath)};
    ${script}`)}`;
  const capture = checkpointImport(`
    let rejectFirstQueue = true;
    EphemeralRunStore.prototype.checkpoint = function (run) {
      if (run.status !== "QUEUED") return run;
      if (rejectFirstQueue) { rejectFirstQueue = false; throw new Error("Synthetic checkpoint failure"); }
      writeFileSync(file, JSON.stringify(serializeDurableRun(run)));
      return run;
    };
    EphemeralRunStore.prototype.claimNextQueued = () => null;
  `);
  const restore = checkpointImport(`
    const queued = deserializeDurableRun(JSON.parse(readFileSync(file, "utf8")));
    const claimNextQueued = EphemeralRunStore.prototype.claimNextQueued;
    EphemeralRunStore.prototype.claimNextQueued = function () {
      if (queued.status === "QUEUED" && !this.runs.has(queued.id)) this.create(queued);
      return claimNextQueued.call(this);
    };
  `);
  async function withServer(transport, checkpoint, operation, env = {}) {
    const child = spawn(process.execPath, ["--import", transport, "--import", checkpoint, "src/server.js"], {
      cwd: repositoryRoot, stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: "development", ALLOWED_ORIGIN: baseUrl.origin,
        COGNITIVE_REVIEWED_BUDGETS: "true", COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH: "1", COGNITIVE_QUEUE_POLL_MS: "10",
        COGNITIVE_RATE_LIMIT_PER_MINUTE: "30", OPENAI_API_KEY: "fixture-openai", MOONSHOT_API_KEY: "fixture-moonshot", XAI_API_KEY: "fixture-xai", ...env }
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const exited = once(child, "exit");
    try { await waitUntilHealthy(baseUrl, child); await operation(); }
    finally { child.kill("SIGTERM"); await exited; }
    assert.doesNotMatch(stdout, /UNEXPECTED_TEST_TRANSPORT|src\/runtime\.js|session_records/);
    return stdout;
  }
  const post = (path, body) => request(baseUrl, path, { method: "POST", body: JSON.stringify(body) });
  let runPath, queuedApproval, retainedSelections, deferredBatches, deferredIds;
  async function terminalRun() {
    let run;
    for (let attempt = 0; attempt < 80; attempt++) {
      run = (await request(baseUrl, runPath)).body;
      if (["COMPLETED", "FAILED"].includes(run.status)) return run;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`Recovered run did not reach a terminal state: ${run.status}`);
  }
  const queuedLogs = await withServer(forbidFetch, capture, async () => {
    const preflight = await post("/api/v2/runs/preflight", {
      sources: [{ path: "src/runtime.js", mimeType: "application/javascript", content: "export function purge(pool) { return pool.query('DELETE FROM session_records WHERE expires_at <= NOW()'); }" }]
    });
    assert.equal(preflight.status, 201);
    runPath = `/api/v2/runs/${preflight.body.runId}`;
    const partialPath = `${runPath}/partial-budget-review`;
    assert.equal((await post(partialPath, { expectedSnapshotHash: "unconfirmed" })).status, 409);
    const dossier = structuredClone(SAMPLE_REQUEST.dossier);
    const confirmed = await post(`${runPath}/confirm`, { dossier, resolutions: createIntakeResolutionDraft(dossier, preflight.body.solutionProfile), approval: { confirmed: true } });
    assert.equal(confirmed.status, 200);
    const intake = { expectedSnapshotHash: confirmed.body.approvedIntake.snapshotHash };
    const before = (await request(baseUrl, runPath)).body;
    const full = await post(`${runPath}/budget-review`, intake);
    assert.equal(full.status, 200);
    const batches = full.body.domainWork.domains.flatMap(({ domain, batches }) => batches.map((batch) => ({ domain, ...batch })));
    const planned = batches.find(({ status }) => status === "PLANNED");
    assert.ok(planned);
    const selection = { ...intake, expectedWorkPlanHash: full.body.workPlanHash, deferredBatchIds: [planned.id] };
    const review = await post(partialPath, selection);
    assert.equal(review.status, 200);
    assert.equal(review.body.version, "partial-budget-forecast-1.0.0");
    assert.equal(review.body.authorizesExecution, false);
    assert.match(review.body.forecastHash, /^[a-f0-9]{64}$/);
    assert.match(review.body.proposalHash, /^[a-f0-9]{64}$/);
    assert.equal(review.body.fullWorkPlanHash, full.body.workPlanHash);
    assert.equal(review.body.snapshotHash, full.body.snapshotHash);
    assert.equal(review.body.packetManifestHash, full.body.packetManifestHash);
    assert.deepEqual(review.body.deferredBatches, [{ id: planned.id, domain: planned.domain, status: "PROPOSED_DEFERRAL",
      reason: "DEFERRED_BY_SCOPE", workItemIds: planned.workItemIds, sourceUnitIds: planned.sourceUnitIds }]);
    assert.equal(review.body.claimBound, full.body.claimBound - 1);
    assert.equal(review.body.scenarios[0].required.run.calls, full.body.scenarios[0].required.run.calls - 5);
    assert.doesNotMatch(JSON.stringify(review.body), /session_records|src\/runtime\.js|SOURCE_PACKET|fixture-openai|bodyHash|profileId|offeredLimits/);
    assert.deepEqual((await post(partialPath, selection)).body, review.body);

    const staleSnapshot = await post(partialPath, { ...selection, expectedSnapshotHash: "stale" });
    assert.equal(staleSnapshot.status, 409);
    assert.match(staleSnapshot.body.error, /approved Intake revision has changed/);
    const stalePlan = await post(partialPath, { ...selection, expectedWorkPlanHash: "stale" });
    assert.equal(stalePlan.status, 409);
    assert.equal(stalePlan.body.failureCode, "EXECUTION_PLAN_ATTEMPT_MISMATCH");
    const unrouted = batches.find(({ status }) => status === "NO_ROUTED_EVIDENCE");
    for (const deferredBatchIds of [undefined, [], [planned.id, planned.id], [unrouted.id], ["missing-batch"]]) {
      const rejected = await post(partialPath, { ...selection, deferredBatchIds });
      assert.equal(rejected.status, 422);
      assert.equal(rejected.body.failureCode, "PARTIAL_SCOPE_SELECTION_INVALID");
    }
    for (const input of [{ expectedBudgetPreviewHash: review.body.forecastHash },
      { expectedBudgetPreviewHash: full.body.previewHash, deferredBatchIds: selection.deferredBatchIds },
      { expectedBudgetPreviewHash: full.body.previewHash, forecastHash: review.body.forecastHash },
      { expectedBudgetPreviewHash: full.body.previewHash, proposalHash: review.body.proposalHash }]) {
      const rejected = await post(`${runPath}/execute`, { ...intake, budgetScenarioId: "NONE", ...input });
      assert.equal(rejected.status, 409);
      assert.equal(rejected.body.failureCode, "EXECUTION_PLAN_ATTEMPT_MISMATCH");
    }
    assert.deepEqual((await request(baseUrl, runPath)).body, before);
    assert.equal(before.queueAttempt, 0);
    assert.equal(before.approvedBudget, undefined);
    assert.deepEqual((await post(`${runPath}/budget-review`, intake)).body, full.body);

    const approvePath = `${runPath}/execute-partial`;
    const { snapshotHash, fullWorkPlanHash, forecastHash, deferredBatchIds } = review.body;
    const approval = { confirmed: true, snapshotHash, fullWorkPlanHash, forecastHash, deferredBatchIds, scenarioId: "NONE" };
    for (const [changes, status, code] of [
      [{ confirmed: undefined }, 422, "PARTIAL_SCOPE_APPROVAL_REQUIRED"],
      [{ snapshotHash: "stale" }, 409],
      [{ fullWorkPlanHash: "stale" }, 409, "EXECUTION_PLAN_ATTEMPT_MISMATCH"],
      [{ forecastHash: "stale" }, 409, "EXECUTION_PLAN_ATTEMPT_MISMATCH"],
      [{ scenarioId: "UNAVAILABLE" }, 409, "COGNITIVE_PLAN_INFEASIBLE"],
      [{ expectedBudgetPreviewHash: full.body.previewHash }, 422, "PARTIAL_SCOPE_SELECTION_INVALID"],
      [{ limits: { run: { calls: 9000 } } }, 422, "PARTIAL_SCOPE_SELECTION_INVALID"]
    ]) {
      const rejected = await post(approvePath, { ...approval, ...changes });
      assert.equal(rejected.status, status);
      if (code) assert.equal(rejected.body.failureCode, code);
    }
    assert.deepEqual((await request(baseUrl, runPath)).body, before);
    assert.equal((await post(approvePath, approval)).status, 500);
    assert.deepEqual((await request(baseUrl, runPath)).body, before);
    assert.deepEqual((await post(partialPath, selection)).body, review.body);

    const approvals = [approval, { ...approval, scenarioId: "HALF" }];
    const competing = await Promise.all(approvals.map((choice) => post(approvePath, choice)));
    assert.deepEqual(competing.map(({ status }) => status).sort(), [202, 409]);
    const winner = competing.findIndex(({ status }) => status === 202);
    const queued = competing[winner].body;
    queuedApproval = queued.approvedPartialBudget;
    assert.equal(queuedApproval.scenarioId, approvals[winner].scenarioId);
    const selected = review.body.scenarios.find(({ id }) => id === queuedApproval.scenarioId);
    assert.equal(queued.status, "QUEUED");
    assert.equal(queued.queueAttempt, 1);
    assert.equal(queued.approvedBudget, undefined);
    assert.equal(queuedApproval.forecastHash, forecastHash);
    assert.deepEqual(queuedApproval.deferredBatchIds, deferredBatchIds);
    assert.deepEqual(queuedApproval.limits, selected.candidateLimits);
    assert.equal(queuedApproval.extraAttempts, selected.extraAttempts);
    assert.deepEqual((await request(baseUrl, runPath)).body, queued);
    retainedSelections = batches.filter(({ status, id }) => status === "PLANNED" && !deferredBatchIds.includes(id))
      .map(({ domain, sourceUnitIds }) => JSON.stringify([`DOMAIN_${domain}`, sourceUnitIds])).sort();
    assert.ok(retainedSelections.length);
    deferredBatches = review.body.deferredBatches.map(({ id, domain, workItemIds, sourceUnitIds }) => ({ id, domain, workItemIds, sourceUnitIds }));
    deferredIds = planned.workItemIds;
  });
  assert.equal((queuedLogs.match(/"event":"cognitive_execution_queued"/g) ?? []).length, 1);
  assert.doesNotMatch(queuedLogs, /"event":"cognitive_execution_started"/);

  await withServer(emptyAssessmentTransport, restore, async () => {
    const terminal = await terminalRun();
    assert.equal(terminal.status, "COMPLETED", JSON.stringify({ stage: terminal.stage, failureCode: terminal.failureCode }));
    assert.deepEqual(terminal.approvedPartialBudget, queuedApproval);
    assert.equal(terminal.queueAttempt, 1);
    const { status, body } = await request(baseUrl, `${runPath}/result`);
    assert.equal(status, 200);
    const { budget, transmissionManifest } = body.cognitive;
    assert.deepEqual(budget.reviewedPartial, { approval: queuedApproval, deferredBatches });
    assert.equal(budget.maxCalls, queuedApproval.limits.run.calls);
    assert.equal(budget.executionAllowances.maxAdditionalAttempts, queuedApproval.extraAttempts);
    const sent = transmissionManifest.filter(({ stage }) => /^DOMAIN_[A-F]$/.test(stage))
      .map(({ stage, sourceUnitIds }) => JSON.stringify([stage, [...sourceUnitIds].sort()])).sort();
    assert.deepEqual(sent, retainedSelections);
    assert.deepEqual(body.coverageMatrix.entries.filter(({ objectId, status, evidenceStatus }) =>
      deferredIds.includes(objectId) && status === "UNKNOWN" && evidenceStatus === "DEFERRED_BY_SCOPE").map(({ objectId }) => objectId), deferredIds);
    assert.ok(body.hardGates.some(({ code }) => code === "COGNITIVE_ASSESSMENT_INCOMPLETE"));
  });

  await withServer(forbidFetch, restore, async () => {
    const terminal = await terminalRun();
    assert.equal(terminal.status, "FAILED");
    assert.equal(terminal.failureCode, "EXECUTION_PLAN_ATTEMPT_MISMATCH");
    assert.equal(terminal.queueAttempt, 1);
  }, { COGNITIVE_REVIEWED_BUDGETS: "false" });
});

test("HTTP adaptive execution rejects a shortfall with protected review capacity before queueing or fetching", () => assertHttpReviewShortfall(true));

test("production HTTP process starts on local unpublished knowledge when the manifest URL is unset", async () => {
  const port = await availablePort();
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: repositoryRoot,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      NODE_ENV: "production",
      ALLOWED_ORIGIN: baseUrl.origin,
      COGNITIVE_QUEUE_POLL_MS: "60000"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString().slice(0, 2000); });
  try {
    const health = await waitUntilHealthy(baseUrl, child);
    assert.equal(health.body.status, "ok");
    assert.equal(health.body.knowledge.source, "LOCAL_BOOTSTRAP");
    assert.equal(health.body.knowledge.releaseStatus, "ASSESSMENT_OBJECTS_NOT_PUBLISHED");
    assert.equal(health.body.knowledge.instrumentStatus, "LOADED");
    assert.equal(health.body.knowledge.knowledgeBaseStatus, "NOT_PUBLISHED");
    assert.equal(health.body.knowledge.counts.assessmentQuestions, 180);
    assert.equal(health.body.knowledge.counts.tactics, 119);
    assert.equal(health.body.cognitiveReadiness.status, "CONFIGURATION_REQUIRED");
    const knowledge = await request(baseUrl, "/api/knowledge");
    assert.equal(knowledge.status, 200);
    assert.equal(knowledge.body.source, "LOCAL_BOOTSTRAP");
    assert.equal(knowledge.body.diagnostics.status, "WARN");
    const thinkingFlow = await fetch(new URL("/thinking-flow", baseUrl), {
      headers: { Accept: "text/html" },
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(thinkingFlow.status, 200);
    assert.match(await thinkingFlow.text(), /Thinking Flow/);
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null) await once(child, "exit");
  }
  assert.equal(stderr, "");
});

test("ADMIN_SECRET keeps the dashboard readable and requires a password before writes", async () => {
  const port = await availablePort();
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: repositoryRoot,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      NODE_ENV: "production",
      ALLOWED_ORIGIN: baseUrl.origin,
      COGNITIVE_QUEUE_POLL_MS: "60000",
      ADMIN_SECRET: "test-admin-secret"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString().slice(0, 2000); });
  try {
    const health = await waitUntilHealthy(baseUrl, child);
    assert.equal(health.body.status, "ok");
    const page = await fetch(new URL("/", baseUrl), { signal: AbortSignal.timeout(5000) });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Solution Assurance Engine/);
    assert.match(html, /href="\/thinking-flow"/);
    assert.match(html, /href="\/user-guide\.html"/);
    assert.match(html, /href="\/data-handling\.html"/);
    for (const staticPath of ["/user-guide.html", "/data-handling.html", "/guide.css", "/guide.js"]) {
      const staticRes = await fetch(new URL(staticPath, baseUrl), { signal: AbortSignal.timeout(5000) });
      assert.equal(staticRes.status, 200, `Expected ${staticPath} to be publicly readable`);
    }
    const blockedFlow = await request(baseUrl, "/thinking-flow");
    assert.equal(blockedFlow.status, 401);
    assert.equal(blockedFlow.body.failureCode, "WRITE_ACCESS_REQUIRED");
    const config = await request(baseUrl, "/api/config");
    assert.equal(config.status, 200);
    assert.equal(config.body.writeAccess, "REQUIRED");
    const knowledge = await request(baseUrl, "/api/knowledge");
    assert.equal(knowledge.status, 200);
    const blocked = await request(baseUrl, "/api/v2/runs/preflight", {
      method: "POST",
      body: JSON.stringify({ sources: [{ path: "docs/note.md", mimeType: "text/markdown", content: "# Guarded write" }] })
    });
    assert.equal(blocked.status, 401);
    assert.equal(blocked.body.failureCode, "WRITE_ACCESS_REQUIRED");
    const blockedPartial = await request(baseUrl, "/api/v2/runs/test/partial-budget-review", { method: "POST", body: "{}" });
    assert.equal(blockedPartial.status, 401);
    assert.equal(blockedPartial.body.failureCode, "WRITE_ACCESS_REQUIRED");
    const blockedPartialApproval = await request(baseUrl, "/api/v2/runs/test/execute-partial", { method: "POST", body: "{}" });
    assert.equal(blockedPartialApproval.status, 401);
    assert.equal(blockedPartialApproval.body.failureCode, "WRITE_ACCESS_REQUIRED");
    const denied = await request(baseUrl, "/api/v2/session", { method: "POST", body: JSON.stringify({ secret: "wrong-password" }) });
    assert.equal(denied.status, 401);
    assert.equal(denied.body.failureCode, "WRITE_ACCESS_DENIED");
    const unlocked = await fetch(new URL("/api/v2/session", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: "test-admin-secret" }),
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(unlocked.status, 200);
    const setCookie = unlocked.headers.getSetCookie?.() ?? [];
    const cookie = setCookie.find((item) => item.startsWith("sae_session=")) ?? unlocked.headers.get("set-cookie");
    assert.match(String(cookie), /sae_session=/);
    const cookieHeader = String(cookie).split(";")[0];
    const allowed = await request(baseUrl, "/api/v2/runs/preflight", {
      method: "POST",
      headers: { Cookie: cookieHeader },
      body: JSON.stringify({ sources: [{ path: "docs/note.md", mimeType: "text/markdown", content: "# Guarded write" }] })
    });
    assert.equal(allowed.status, 201);
    assert.equal(allowed.body.stage, "DETERMINISTIC_DISCOVERY_COMPLETED");
    const thinkingFlow = await fetch(new URL("/thinking-flow", baseUrl), {
      headers: { Cookie: cookieHeader, Accept: "text/html" },
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(thinkingFlow.status, 200);
    const thinkingHtml = await thinkingFlow.text();
    assert.match(thinkingHtml, /Thinking Flow/);
    assert.match(thinkingHtml, /Solution Assurance Engine/);
  } finally {
    child.kill("SIGTERM");
    if (child.exitCode === null) await once(child, "exit");
  }
  assert.equal(stderr, "");
});
