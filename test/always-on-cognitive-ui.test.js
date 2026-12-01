import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { intakeSourceReferences, renderIntakeAcquisitionSummary, renderProposalPreview } from "../public/intake-controls.js";
import { REPOSITORY_SCOPE_VERSION } from "../public/upload-types.js";
import { createPreflight, publicPreflightView } from "../src/cognitive/preflight.js";

const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const index = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const userGuide = await readFile(new URL("../public/user-guide.html", import.meta.url), "utf8");
const dataHandling = await readFile(new URL("../public/data-handling.html", import.meta.url), "utf8");
const server = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
const railway = JSON.parse(await readFile(new URL("../railway.json", import.meta.url), "utf8"));

test("the browser assessment workflow starts and waits for the cognitive run", () => {
  assert.match(app, /\/api\/v2\/runs\/preflight/);
  assert.match(app, /\/api\/v2\/runs\/\$\{encodeURIComponent\(runId\)\}\/discover-recheck/);
  assert.match(app, /\/api\/v2\/runs\/\$\{encodeURIComponent\(runId\)\}\/confirm/);
  assert.match(app, /\/api\/v2\/runs\/\$\{encodeURIComponent\(runId\)\}\/execute/);
  assert.match(app, /waitForRun\(runId\)/);
  assert.doesNotMatch(app, /fetch\("\/api\/assess"/);
});

test("GenAI Intake proposals are optional and require an explicit safe-summary request", () => {
  assert.match(index, /<legend>Enrich with GenAI\?<\/legend>/);
  assert.match(index, /id="request-ai-proposals"[^>]*>YES/);
  assert.match(index, /id="skip-ai-proposals"[^>]*>NO/);
  assert.match(app, /request-ai-proposals[^\n]+addEventListener\("click", requestAiProposals\)/);
  assert.match(app, /purpose: "INTAKE_PROPOSALS_FROM_SAFE_SUMMARIES"/);
  assert.match(app, /acquiredFactPackageHash: latestDiscoveryContext\.acquiredFacts\.packageHash/);
  assert.match(app, /selectedAcquiredFactIds/);
  assert.match(app, /Free text, unknowns, conflicts and unsupported values cannot be selected/);
  assert.match(app, /renderProposalPreview\(el, \{/);
  assert.match(app, /proposalProviders\.length === 0/);
  assert.match(app, /profile\.stage === "SOLUTION_UNDERSTANDING" && profile\.credentialAvailable/);
  assert.match(app, /profile\.stage === "RETRIEVAL_PLANNING" && profile\.credentialAvailable/);
  assert.match(server, /acquisitionAssistancePolicy\(\)/);
  assert.match(server, /automaticApproval\(run, assistancePolicy, "SOLUTION_UNDERSTANDING"\)/);
  assert.doesNotMatch(app, /Deterministic Intake complete\. Running cited AI verification/);
  assert.match(server, /Explicit confirmation is required before requesting GenAI Intake proposals/);
  assert.match(server, /status: "NOT_REQUESTED"/);
  assert.match(server, /stage: "INTAKE_AI_PROPOSAL_CONSENT", status: "CONFIRMED"/);
});

const node = (tagName, className, text = "") => ({ tagName, className, children: [], append(...children) { this.children.push(...children); },
  get textContent() { return [text, ...this.children.map((child) => child.textContent)].filter(Boolean).join("\n"); } });

test("Intake presentation renders real file diagnostics, local provenance and the clipped proposal preview separately", async () => {
  const sources = [
    { path: "apps/robin/README.md", mimeType: "text/markdown", content: "# Robin Workspace\n\nIntended purpose: Sort synthetic notebooks." },
    { path: "apps/robin/package.json", mimeType: "application/json", content: '{"name":"robin-workspace"}' },
    { path: "test/fixtures/copied-purpose.md", mimeType: "text/markdown", content: "Purpose: Example only" },
    { path: "docs/raw-note.md", mimeType: "text/markdown", content: "This note is only supplemental with a synthetic local marker." }
  ];
  const view = publicPreflightView(await createPreflight({ sources, repositoryScope: { version: REPOSITORY_SCOPE_VERSION, reviewed: true,
    assessedRoot: "Outer folder", inventory: [...sources.map(({ path }) => ({ path })), { path: ".DS_Store" },
      { path: "src/omitted.js" }, { path: "src/unavailable.js" }], exclusions: [{ path: "src/omitted.js", reason: "Deliberate comparison" }] } }));
  assert.notEqual(view.solutionProfile.sourceCount, view.acquisitionDiagnostics.counts.PARSED);
  const root = node("section");
  renderIntakeAcquisitionSummary(root, node, { ingestion: view.sourceIngestion, diagnostics: view.acquisitionDiagnostics, screeningCount: 0 });
  assert.match(root.textContent, /4 files parsed/);
  assert.match(root.textContent, /7 files inventoried · 4 with extracted text · 1 contributed local Intake evidence/);
  assert.match(root.textContent, /total number of files qualified for local Intake search is not reported/);
  assert.match(root.textContent, /3 files had extracted text but contributed no local Intake evidence/);
  assert.match(root.textContent, /1 excluded by the user · 1 skipped by acquisition policy/);
  assert.match(root.textContent, /Technical loss: 0 partially extracted · 1 unavailable/);
  assert.doesNotMatch(root.textContent, /genuine source silence/i);

  const provenance = { citations: new Map(view.citationIndex.map((item) => [item.sourceUnitId, item])),
    sources: new Map(view.sourceManifest.map((item) => [item.id, item])),
    candidate: view.intakeCandidates.candidates.find(({ fieldId }) => fieldId === "intendedPurpose") };
  assert.equal(intakeSourceReferences(view.solutionProfile.fields.intendedPurpose, "intendedPurpose", provenance), "apps/robin/README.md (local Intake)");
  assert.equal(intakeSourceReferences(view.solutionProfile.fields.currentStage, "currentStage", provenance), "No submitted source established current lifecycle stage.");

  const excerpts = view.packets.flatMap(({ preview }) => preview);
  assert.ok(excerpts.some(({ excerpt }) => excerpt.length === 280));
  const preview = renderProposalPreview(node, { packets: view.packets, proposalRouteAvailable: false, eligibleFactCount: 0 });
  assert.equal(preview.children[0].textContent, `Optional GenAI Intake proposal preview · ${excerpts.length} summary excerpts`);
  assert.match(preview.textContent, /up to 280 characters per summary/);
  assert.match(preview.textContent, /not the approved assessment scope, a record of what was sent, or evidence that a criterion was assessed/);
  assert.match(preview.textContent, /can use a subset of the safe summaries/);
  assert.match(preview.textContent, /0 controlled Intake facts eligible to select for optional proposal consent/);
  assert.match(preview.textContent, /GenAI proposal route unavailable/);
  assert.match(preview.textContent, /Raw documents, code, table values and image pixels remain local/);
  assert.doesNotMatch(preview.textContent, /synthetic local marker/);
});

test("missing file counts are not rendered as zero and screening blocks proposal availability", () => {
  const root = node("section");
  renderIntakeAcquisitionSummary(root, node, { screeningCount: 0 });
  assert.match(root.textContent, /Parsed file count unavailable/);
  const preview = renderProposalPreview(node, { packets: [], proposalRouteAvailable: true, privacyBlocked: true });
  assert.match(preview.textContent, /Privacy screening blocked optional GenAI proposals for this run/);
  assert.doesNotMatch(preview.textContent, /0 controlled Intake facts/);
});

test("retrieval suggestions and local candidates have separate explicit UI authority boundaries", () => {
  assert.match(index, /id="request-retrieval-plan"[^>]*>Request Retrieval Suggestions/);
  assert.match(index, /id="execute-local-reread"[^>]*>Run One Local Re-read/);
  assert.match(app, /window\.confirm\(`Request suggestion-only retrieval planning/);
  assert.match(app, /purpose: "INTAKE_RETRIEVAL_PLANNING_FROM_SAFE_METRICS"/);
  assert.match(app, /window\.confirm\("Run exactly one bounded local re-read/);
  assert.match(app, /purpose: "EXECUTE_VALIDATED_RETRIEVAL_PLAN_LOCALLY"/);
  assert.match(app, /Retrieval suggestions are not evidence, field values, classifications, findings, or approvals/);
  assert.match(server, /lost its process-local evidence during a service restart or worker transition/);
  assert.match(app, /Results are validated candidates—not approved Intake/);
  assert.match(app, /Use candidate/);
  assert.match(app, /Decline candidate/);
  assert.match(app, /No option is preselected/);
  assert.match(app, /USER_ACCEPTED_ACQUIRED_CANDIDATE/);
  assert.match(app, /acquiredCandidateRef/);
  assert.doesNotMatch(app, /latestSolutionProfile\.fields\[[^\]]+\]\.value\s*=/);
});

test("ZIP source containers require explicit local extraction", () => {
  assert.match(index, /ZIP archives are not opened: extract them locally and select the extracted folder/);
  assert.match(app, /ZIP archive\(s\) must be extracted locally and selected as a folder/);
  assert.match(app, /\$\{entries.length - included - excluded - skipped\} need review/);
  assert.match(app, /previewSelectedSources\(\)/);
});

test("repository inventory review precedes file acquisition and scope edits reset Intake approval", () => {
  assert.match(index, /id="repository-scope-exclusions"/);
  assert.match(index, /id="repository-scope-inventory"/);
  assert.match(index, /class="check"><input id="repository-scope-reviewed" type="checkbox"/);
  assert.match(index, /Uncheck a file to exclude it and give a reason/);
  assert.match(app, /repository-scope-exclusions"\)\.addEventListener\("input", \(\) => invalidateRepositoryReview\(\)/);
  assert.match(app, /if \(!\$\("repository-scope-reviewed"\)\.checked\) throw[^\n]+\n[^\n]+\n[^\n]+\n[^\n]+readReviewedRepositoryFiles/);
  assert.match(app, /function invalidateRepositoryReview\(previewOptions\) \{\s+discoveryAttempt\+\+;\s+clearIntakeApproval\(\{ resetHistory: true \}\)/);
  assert.match(app, /scopeExclusionDrafts\.set\(file, ""\);\s+invalidateRepositoryReview\(\{ focusFile: file \}\)/);
  assert.match(app, /expectedAcquisitionManifestHash: sourceHash/);
  assert.match(app, /This is not a full repository or secret scan/);
});

test("the Intake workspace prefills AI proposals without a separate acceptance action", () => {
  assert.match(index, /id="intake-review-summary"/);
  assert.match(index, /id="declared-documentation-topics"/);
  assert.match(app, /Review exceptions first/);
  assert.match(app, /prefillProposalOnce/);
  assert.match(app, /prefilledProposalByField/);
  assert.match(app, /prefilled only into empty fields/);
  assert.match(app, /editable or removable/);
  assert.match(app, /editedProposalRef/);
  assert.match(app, /declinedProposalRef/);
  assert.match(app, /applyProposalToIntake/);
  assert.match(app, /field\.questionId/);
  assert.match(app, /Self-Declared · changed by user · V&V lifecycle cap applies/);
  assert.doesNotMatch(app, /Accept proposal/);
  assert.doesNotMatch(app, /Decline proposal/);
  assert.doesNotMatch(app, /latestSolutionProfile\.fields\[[^\]]+\]\.value\s*=/);
});

test("final Intake approval requires only solution identity and makes evidence gaps explicit", () => {
  assert.match(index, /Solution name · required/);
  assert.match(index, /Accountable owner · required/);
  assert.match(index, /id="intake-approval-dialog"/);
  assert.match(index, />Go back<\/button>/);
  assert.match(index, />Approve content<\/button>/);
  assert.match(index, /id="start-analysis-button"[^>]*>Start analysis<\/button>/);
  assert.match(app, /field\.requirement\?\.analysis === "VALUE_REQUIRED"/);
  assert.match(app, /remain empty or unresolved/);
  assert.match(app, /Analysis will treat them as evidence limitations/);
  assert.match(app, /All applicable Intake fields are filled/);
  assert.doesNotMatch(app, /explanation\.required/);
  assert.doesNotMatch(app, /resolutionState = "CONFLICT_REQUIRES_RESOLUTION"/);
  assert.match(app, /expectedSnapshotHash: snapshotHash/);
  assert.match(app, /\["QUEUED", "RUNNING"\]\.includes\(currentRun\.status\)/);
  assert.match(app, /RECOVERY_REQUIRES_REUPLOAD/);
  assert.match(app, /Model readiness:/);
});

test("local re-read is hidden once Intake proposals have been requested", () => {
  assert.match(app, /context\?\.stage === "DETERMINISTIC_DISCOVERY_COMPLETED"/);
  assert.match(app, /&& !context\?\.recheck/);
  assert.match(app, /latestDiscoveryContext\?\.recheck \|\| latestDiscoveryContext\?\.stage !== "DETERMINISTIC_DISCOVERY_COMPLETED"/);
  assert.match(server, /Local re-read must be completed before requesting GenAI Intake proposals/);
});

test("the service exposes an always-on cognitive contract without client credentials", () => {
  assert.match(server, /cognitiveMode: "ALWAYS_ON"/);
  assert.match(server, /function automaticApproval/);
  assert.match(server, /A user-approved immutable Intake snapshot is required before execution/);
  assert.match(server, /url\.pathname === "\/api\/assess"[\s\S]*?sendJson\(response, 410/);
  assert.doesNotMatch(server, /COGNITIVE_PIPELINE_ENABLED/);
  assert.doesNotMatch(server, /COGNITIVE_API_TOKEN/);
  assert.match(server, /cognitiveReadiness: modelPolicyReadiness\(policy\)/);
});

test("the Railway deployment always enforces production policy", () => {
  assert.match(railway.deploy.startCommand, /(?:^|\s)NODE_ENV=production(?:\s|$)/);
});

test("the dashboard opens without a password and write actions require ADMIN_SECRET", () => {
  assert.match(index, /<title>Solution Assurance Engine<\/title>/);
  assert.match(index, /<h1><a class="brand-link" href="\/thinking-flow" rel="noopener noreferrer" target="_blank">Solution Assurance Engine<\/a><\/h1>/);
  assert.match(index, /<footer><a class="brand-link" href="\/thinking-flow" rel="noopener noreferrer" target="_blank">Solution Assurance Engine<\/a>/);
  assert.match(index, /Viewing the thinking-flow visual, adding material, editing intake, or starting analysis requires the shared access password/);
  assert.doesNotMatch(index, /solution-assurance-engine-thinking-flow\.vercel\.app/);
  assert.match(index, /The Solution Assurance Engine creates evidence-gated readiness analysis from digital solutions by comparing declared purpose, documentation, implementation, testing, and observed behaviour under deterministic controls, using AI only in a bounded role, and reserving final authority for humans\./);
  assert.doesNotMatch(index, /AI Governance Engine/);
  assert.match(index, /id="write-access-dialog"/);
  assert.match(index, /href="\/user-guide\.html"/);
  assert.match(index, /href="\/data-handling\.html"/);
  assert.match(index, /Data Handling Overview/);
  assert.match(index, /JavaScript, TypeScript, Python/);
  assert.match(userGuide, /current status in fulfilling\s+regulatory, privacy, security, and governance demands/);
  assert.match(userGuide, /create a practical remediation and decision plan based on verified findings/);
  for (const doc of [userGuide, dataHandling]) {
    assert.match(doc, /JavaScript, TypeScript,? and Python|JavaScript, TypeScript, Python/);
    assert.match(doc, /JSON, Markdown, CSV, XLSX, PDF, DOCX,? and inert HTML|Markdown, PDF, DOCX, HTML, CSV &amp; XLSX/);
    assert.doesNotMatch(doc, /<style\b|onclick=|fonts\.googleapis\.com/i);
  }
  assert.match(app, /\/api\/v2\/session/);
  assert.match(app, /WRITE_ACCESS_REQUIRED/);
  assert.match(app, /isGuardedWriteTarget/);
  assert.match(server, /authorizeWriteAccess/);
  assert.match(server, /WRITE_ACCESS_DENIED/);
  assert.match(server, /url.pathname === "\/thinking-flow"/);
  assert.match(app, /a\.brand-link/);
});

test("asynchronous provider failures expose a stable limitation instead of provider detail", () => {
  assert.match(server, /const failure = classifyCognitiveFailure\(error\)/);
  assert.match(server, /run\.failureCode = failure\.code/);
  assert.match(server, /run\.retryDisposition = failure\.retryDisposition/);
  assert.match(server, /"Cognitive analysis could not complete safely\."/);
  assert.doesNotMatch(server, /run\.error = process\.env\.NODE_ENV/);
});

test("Enrich with GenAI applies No information offered, polishes fluency with revert, and preserves activeRunId across post-approval edits", () => {
  assert.match(index, /id="include-intake-wording" type="checkbox" checked/);
  assert.match(app, /markEmptyTopicsNoInformationOffered\(\)/);
  assert.match(app, /Revert to original wording/);
  assert.match(app, /NON_OVERLAPPING_TOPIC_GROUPS/);
  assert.match(app, /priorRevisionRef: lastApprovedSnapshotHash/);
  assert.match(app, /function invalidateApprovedDraftOnEdit\(\)/);
});
