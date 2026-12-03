import { assessmentStatusRows, criterionOutcomesMarkup, playbookAvailabilityMessage, renderAssuranceSummary, standaloneReportHtml } from "/report.js";
import { renderBudgetDomainWork } from "/budget-review-work.js";
import {
  binaryMimeTypes, MACOS_METADATA_REASON, previewRepositorySelection, readReviewedRepositoryFiles,
  REPOSITORY_SCOPE_VERSION, repositoryFileSelection
} from "/upload-types.js";
import { sanitizeRestrictedValue } from "/content-policy.js";
import { projectSourceOmissions, SOURCE_OMISSION_DIAGNOSTICS_UNKNOWN } from "/source-omissions.js";
import { applyQuestionCheckboxChoice, describeAnalysisAdmissionRejection, describeAssessmentBoundFiles, intakeFieldLabel, intakeSourceReferences, renderIntakeAcquisitionSummary, renderProjectRootReview, renderProposalPreview } from "/intake-controls.js";
import {
  embeddedDocumentationHandoff,
  HANDOFF_MAX_BYTES,
  handoffControlDrafts,
  isNoInformationOffered,
  NO_INFORMATION_OFFERED,
  NON_OVERLAPPING_TOPIC_GROUPS,
  normalizedHandoffAnswer,
  parseDocumentationHandoff,
  preferredDocumentationDraft
} from "/documentation-handoff.js";

const STAGES = [
  "QUALIFICATION_AND_REGISTRATION", "DESIGN_AND_DEVELOPMENT", "VERIFICATION_AND_VALIDATION",
  "DEPLOYMENT", "OPERATION_AND_MONITORING", "REVIEW_AND_EVALUATION", "RETIREMENT"
];
const ACCESS_MODES = ["UNKNOWN", "INTERNAL_ONLY", "EXTERNAL_WITH_SOLUTION_OWNER", "CONTROLLED_EXTERNAL_PILOT", "RESTRICTED_CUSTOMER_USE", "PUBLIC_ACCESS", "EXTERNAL_UNSPECIFIED"];
let lastPackage = null;
let sampleSources = [];
let summaryEnabled = true;
let reviewedBudgets = false;
let preparedSources = null;
const scopeExclusionDrafts = new Map();
let activeRunId = null;
let intakeQuestionnaire = { version: "unavailable", sections: [], questions: [] };
let intakeFieldRegistry = { version: "unavailable", fields: [] };
let latestSolutionProfile = null;
let latestDiscoveryRecheck = null;
let latestDiscoveryContext = null;
let documentationHandoff = null;
let documentationHandoffSource;
let handoffReadId = 0;
let discoveryAttempt = 0;
const handoffDraftControls = new Map();
const declaredTopicBaselines = new Map();
let intakeApprovalStarted = false;
let approvedIntakeRevision = null;
let lastApprovedSnapshotHash = null;
let latestDeclaredTopicDraft = {};
let retrievalPlanningProviders = [];
let proposalProviders = [];
let modelReadiness = { status: "UNAVAILABLE", issueCodes: ["MODEL_POLICY_UNAVAILABLE"] };
const editedIntakeFields = new Set();
const noInformationOfferedFields = new Set();
const prefilledProposalByField = new Map();
const processedProposalIds = new Set();
const acceptedAcquiredCandidateByField = new Map();
const editedAcquiredCandidateByField = new Map();
const declinedAcquiredCandidateByField = new Map();
const intakeControlBaseline = new Map();
let intakeQuestionBaseline = {};
let INTAKE_CONTROL_FIELDS = Object.freeze({});
let writeAccess = "OPEN";
let writeUnlocked = false;
let writeUnlockInFlight = null;
let resumingGuardedClick = false;

const $ = (id) => document.getElementById(id);
const label = (value) => String(value ?? "").replaceAll("_", " ").toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase());
const commaList = (value) => value.split(",").map((entry) => entry.trim()).filter(Boolean);
const lineList = (value) => value.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
const triState = (id) => $(id).value === "UNKNOWN" ? null : $(id).value === "YES";
const checkedValues = (id) => [...$(id).querySelectorAll('input[type="checkbox"]:checked')].map((item) => item.value);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const badge = (text, tone = text) => el("span", `badge ${tone}`, label(text));
const INTAKE_FLOW_STEPS = ["UPLOAD", "DETERMINISTIC", "AI_VERIFICATION", "USER_RESOLUTION", "ASSESSMENT"];

function isGuardedWriteTarget(target) {
  if (!(target instanceof Element)) return false;
  if (target.closest("#write-access-dialog, #knowledge-diagnostics, #results, #progress, #error, #view-switch, .summary-toolbar")) return false;
  if (target.closest("a.brand-link")) return true;
  const control = target.closest("input, textarea, select, button, label.upload-box");
  if (!control) return false;
  return Boolean(control.closest("#source-intake, #assessment-input, #intake-approval-dialog"));
}

async function promptWriteAccess() {
  if (writeAccess !== "REQUIRED" || writeUnlocked) return true;
  if (writeUnlockInFlight) return writeUnlockInFlight;
  writeUnlockInFlight = (async () => {
    const dialog = $("write-access-dialog");
    const secret = $("write-access-secret");
    const error = $("write-access-error");
    secret.value = "";
    error.textContent = "";
    if (!dialog.open) dialog.showModal();
    secret.focus();
    return await new Promise((resolve) => {
      const form = $("write-access-form");
      const cancel = $("write-access-cancel");
      const onSubmit = async (event) => {
        event.preventDefault();
        error.textContent = "";
        try {
          const response = await fetch("/api/v2/session", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ secret: secret.value })
          });
          const body = await response.json();
          if (!response.ok) throw new Error(body.error || "The password is incorrect.");
          writeUnlocked = true;
          cleanup();
          dialog.close();
          resolve(true);
        } catch (err) {
          error.textContent = err.message;
          secret.focus();
          secret.select();
        }
      };
      const finish = (allowed) => {
        cleanup();
        if (dialog.open) dialog.close();
        resolve(allowed);
      };
      const onCancel = () => finish(false);
      const onDialogCancel = (event) => {
        event.preventDefault();
        onCancel();
      };
      function cleanup() {
        form.removeEventListener("submit", onSubmit);
        cancel.removeEventListener("click", onCancel);
        dialog.removeEventListener("cancel", onDialogCancel);
      }
      form.addEventListener("submit", onSubmit);
      cancel.addEventListener("click", onCancel);
      dialog.addEventListener("cancel", onDialogCancel);
    });
  })().finally(() => { writeUnlockInFlight = null; });
  return writeUnlockInFlight;
}

async function ensureWriteAccess() {
  if (writeAccess !== "REQUIRED" || writeUnlocked) return true;
  return promptWriteAccess();
}

function setIntakeFlow(activeStep, { limitedSteps = [] } = {}) {
  const activeIndex = activeStep === null ? INTAKE_FLOW_STEPS.length : INTAKE_FLOW_STEPS.indexOf(activeStep);
  for (const node of $("intake-flow")?.querySelectorAll("[data-intake-step]") ?? []) {
    const index = INTAKE_FLOW_STEPS.indexOf(node.dataset.intakeStep);
    node.classList.toggle("complete", index < activeIndex);
    node.classList.toggle("active", index === activeIndex);
    node.classList.toggle("limited", limitedSteps.includes(node.dataset.intakeStep));
  }
}

function stageOptions() {
  for (const id of ["current-stage", "target-stage"]) {
    const select = $(id);
    const unknown = el("option", "", "Unknown"); unknown.value = "UNKNOWN"; select.append(unknown);
    for (const stage of STAGES) {
      const option = el("option", "", label(stage));
      option.value = stage;
      select.append(option);
    }
  }
  $("current-stage").value = "UNKNOWN";
  $("target-stage").value = "UNKNOWN";
  for (const select of document.querySelectorAll("select.tri-state")) {
    for (const [value, text] of [["UNKNOWN", "Unknown"], ["NO", "No"], ["YES", "Yes"]]) {
      const option = el("option", "", text); option.value = value; select.append(option);
    }
    select.value = "UNKNOWN";
  }
  for (const select of document.querySelectorAll("select.access-mode")) {
    for (const value of ACCESS_MODES) { const option = el("option", "", label(value)); option.value = value; select.append(option); }
    select.value = "UNKNOWN";
  }
}

function renderQuestionnaire() {
  const root = $("intake-questionnaire"); root.replaceChildren();
  $("questionnaire-version").textContent = intakeQuestionnaire.version ?? "Unknown version";
  for (const section of intakeQuestionnaire.sections ?? []) {
    const details = el("details", "questionnaire-section");
    details.dataset.sectionTitle = section.title;
    details.append(el("summary", "", section.title), el("p", "questionnaire-section-description", section.description));
    const grid = el("div", "questionnaire-grid");
    for (const question of (intakeQuestionnaire.questions ?? []).filter((item) => item.sectionId === section.id)) {
      const card = el("article", "question-card"); card.dataset.questionId = question.id;
      card.append(el("span", "question-prompt", question.prompt));
      if (question.help) card.append(el("span", "question-help", question.help));
      if (question.type === "SINGLE") {
        const select = el("select", "question-answer"); select.dataset.questionId = question.id;
        for (const value of question.options) { const option = el("option", "", label(value)); option.value = value; select.append(option); }
        select.value = "UNKNOWN"; card.append(select);
      } else {
        const options = el("div", "question-options");
        options.setAttribute("role", "group"); options.setAttribute("aria-label", question.prompt);
        for (const value of question.options) {
          const input = document.createElement("input"); input.type = "checkbox"; input.value = value; input.dataset.questionId = question.id;
          const optionLabel = el("label", "check"); optionLabel.append(input, el("span", "", label(value))); options.append(optionLabel);
        }
        card.append(options);
      }
      if (question.options.includes("NOT_APPLICABLE")) {
        const explanation = el("input", "question-explanation");
        explanation.dataset.questionId = question.id;
        explanation.placeholder = "Explain why this item does not apply to the assessed boundary";
        explanation.setAttribute("aria-label", `${question.prompt} — Not Applicable explanation`);
        explanation.classList.add("hidden");
        card.append(explanation);
      }
      card.append(el("span", "question-evidence-state", "Unknown · no documentary support confirmed"));
      grid.append(card);
    }
    details.append(grid); root.append(details);
  }
  root.addEventListener("change", (event) => {
    const card = event.target.closest(".question-card");
    if (card) {
      if (event.target.type === "checkbox") applyQuestionCheckboxChoice(event.target, card.querySelectorAll('input[type="checkbox"]'));
      const question = (intakeQuestionnaire.questions ?? []).find((item) => item.id === card.dataset.questionId);
      const answer = question ? collectedQuestionAnswer(question) : { answerState: "UNKNOWN" };
      const explanation = card.querySelector(".question-explanation");
      if (explanation) {
        explanation.classList.toggle("hidden", answer.answerState !== "NOT_APPLICABLE");
      }
      card.querySelector(".question-evidence-state").textContent = answer.answerState === "UNKNOWN"
        ? "Unknown · no information detected or declared"
        : "Self-Declared · unsupported until documentary evidence is verified";
      const fieldId = `intakeAnswers.${card.dataset.questionId}`;
      const acceptedAcquired = acceptedAcquiredCandidateByField.get(fieldId);
      const field = intakeFieldRegistry.fields.find((item) => item.id === fieldId);
      const value = field?.dataType === "ENUM_ARRAY" ? answer.values : answer.answerState;
      if (acceptedAcquired && !sameIntakeValue(acceptedAcquired.sanitizedCandidate, value)) {
        acceptedAcquiredCandidateByField.delete(fieldId);
        editedAcquiredCandidateByField.set(fieldId, acceptedAcquired);
      }
      renderQuestionProposalDecision(fieldId);
    }
    updateQuestionnaireConditions();
  });
  updateQuestionnaireConditions();
}

function collectedQuestionAnswer(question) {
  const card = document.querySelector(`.question-card[data-question-id="${question.id}"]`);
  if (!card) return { answerState: "UNKNOWN", values: [], explanation: null };
  const explanation = card.querySelector(".question-explanation")?.value.trim() || null;
  if (question.type === "SINGLE") return { answerState: card.querySelector("select")?.value ?? "UNKNOWN", values: [], explanation };
  const values = [...card.querySelectorAll('input[type="checkbox"]:checked')].map((item) => item.value);
  if (!values.length || values.includes("UNKNOWN")) return { answerState: "UNKNOWN", values: values.length ? ["UNKNOWN"] : [], explanation };
  if (values.includes("NONE_OF_THE_ABOVE")) return { answerState: "NO", values: ["NONE_OF_THE_ABOVE"], explanation };
  return { answerState: "YES", values, explanation };
}

function questionnaireAnswerRecord(question, now = new Date().toISOString()) {
  const answer = collectedQuestionAnswer(question);
  const previous = latestSolutionProfile?.assessmentIntakeFacts?.[question.id];
  const unchanged = previous && previous.answerState === answer.answerState && JSON.stringify(previous.value === previous.answerState ? [] : previous.value) === JSON.stringify(answer.values);
  return {
    ...answer,
    origin: unchanged ? previous.origin : "SELF_DECLARED",
    supportStatus: unchanged ? previous.supportStatus : answer.answerState === "UNKNOWN" ? "NOT_CHECKED" : "UNSUPPORTED",
    sourceUnitIds: unchanged ? previous.sourceUnitIds : [], evidenceLinks: unchanged ? previous.evidenceLinks : [],
    limitations: answer.answerState === "UNKNOWN" ? ["No answer was detected or declared."] : unchanged ? previous.limitations : ["Self-Declared information is not documentary evidence."],
    explanation: answer.explanation,
    confirmedBy: answer.answerState === "UNKNOWN" ? null : "USER", confirmedAt: answer.answerState === "UNKNOWN" ? null : now
  };
}

function updateQuestionnaireConditions() {
  for (const question of intakeQuestionnaire.questions ?? []) {
    const card = document.querySelector(`.question-card[data-question-id="${question.id}"]`);
    if (!card) continue;
    const currentAnswer = collectedQuestionAnswer(question);
    const explanation = card.querySelector(".question-explanation");
    if (explanation) {
      explanation.classList.toggle("hidden", currentAnswer.answerState !== "NOT_APPLICABLE");
    }
    if (!question.showWhen) continue;
    const parent = (intakeQuestionnaire.questions ?? []).find((item) => item.id === question.showWhen.questionId);
    const answer = parent ? collectedQuestionAnswer(parent) : { answerState: "UNKNOWN", values: [] };
    const visible = !question.showWhen.answerStates || question.showWhen.answerStates.includes(answer.answerState);
    card.classList.toggle("is-conditional-hidden", !visible);
    if (!visible) {
      card.dataset.conditionAutoHidden = "true";
      const select = card.querySelector("select"); if (select) select.value = "NOT_APPLICABLE";
      for (const input of card.querySelectorAll('input[type="checkbox"]')) input.checked = false;
    } else if (card.dataset.conditionAutoHidden === "true") {
      delete card.dataset.conditionAutoHidden;
      const select = card.querySelector("select"); if (select) select.value = "UNKNOWN";
      card.querySelector(".question-evidence-state").textContent = "Unknown · no information detected or declared";
    }
  }
  for (const details of document.querySelectorAll(".questionnaire-section")) {
    const cards = [...details.querySelectorAll(".question-card:not(.is-conditional-hidden)")];
    const actionCount = cards.filter((card) => {
      const question = (intakeQuestionnaire.questions ?? []).find((item) => item.id === card.dataset.questionId);
      const answer = question ? questionnaireAnswerRecord(question) : { answerState: "UNKNOWN", supportStatus: "NOT_CHECKED" };
      return answer.answerState === "UNKNOWN" || ["UNSUPPORTED", "CONFLICTING", "NOT_CHECKED"].includes(answer.supportStatus);
    }).length;
    const summary = details.querySelector("summary");
    if (summary) summary.textContent = `${details.dataset.sectionTitle} · ${actionCount ? `${actionCount} action${actionCount === 1 ? "" : "s"}` : "complete"}`;
  }
}

function questionnaireAnswers() {
  return Object.fromEntries((intakeQuestionnaire.questions ?? []).map((question) => [question.id, questionnaireAnswerRecord(question, null)]));
}

function fillQuestionnaire(answers = {}) {
  for (const question of intakeQuestionnaire.questions ?? []) {
    const answer = answers[question.id] ?? { answerState: "UNKNOWN", values: [] };
    const card = document.querySelector(`.question-card[data-question-id="${question.id}"]`); if (!card) continue;
    if (question.type === "SINGLE") card.querySelector("select").value = answer.answerState ?? "UNKNOWN";
    else for (const input of card.querySelectorAll('input[type="checkbox"]')) input.checked = (answer.values ?? []).includes(input.value);
    const explanation = card.querySelector(".question-explanation");
    if (explanation) explanation.value = answer.explanation ?? "";
    card.querySelector(".question-evidence-state").textContent = `${label(answer.origin ?? "SELF_DECLARED")} · ${label(answer.supportStatus ?? "NOT_CHECKED")} · ${answer.sourceUnitIds?.length ?? 0} cited source unit(s)`;
  }
  updateQuestionnaireConditions();
}

function fillDossier(dossier) {
  editedIntakeFields.clear();
  noInformationOfferedFields.clear();
  prefilledProposalByField.clear();
  processedProposalIds.clear();
  acceptedAcquiredCandidateByField.clear();
  editedAcquiredCandidateByField.clear();
  declinedAcquiredCandidateByField.clear();
  latestDiscoveryRecheck = null;
  const boundary = dossier.operatingBoundary ?? {};
  $("name").value = dossier.name ?? ""; $("owner").value = dossier.accountableOwner ?? "";
  $("purpose").value = dossier.intendedPurpose ?? ""; $("value").value = dossier.expectedValue ?? "";
  $("current-stage").value = dossier.lifecycleDeclaration?.currentStage ?? dossier.currentStage ?? "UNKNOWN"; $("target-stage").value = dossier.lifecycleDeclaration?.targetStage ?? dossier.targetStage ?? "UNKNOWN";
  $("jurisdictions").value = (dossier.jurisdictions ?? []).join(", "); $("roles").value = (dossier.roles ?? []).join(", "); $("users").value = (dossier.users ?? []).join(", ");
  $("allowed-uses").value = (boundary.allowedUses ?? []).join("\n"); $("excluded-uses").value = (boundary.excludedUses ?? []).join("\n");
  $("boundary-environment").value = boundary.environment ?? "UNKNOWN"; $("boundary-users").value = boundary.userScope ?? ""; $("boundary-data").value = boundary.dataScope ?? "";
  $("boundary-integrations").value = boundary.integrationScope ?? ""; $("boundary-permissions").value = boundary.permissionScope ?? ""; $("boundary-autonomy").value = boundary.autonomyScope ?? "";
  $("boundary-monitoring").value = boundary.monitoringOwner ?? ""; $("boundary-expiry").value = boundary.expiresAt?.slice(0, 10) ?? "";
  const setTri = (id, value) => { $(id).value = value === null || value === undefined ? "UNKNOWN" : value ? "YES" : "NO"; };
  const categories = new Set(dossier.data?.categories ?? []); for (const input of $("data-categories").querySelectorAll('input[type="checkbox"]')) input.checked = categories.has(input.value);
  $("current-user-access").value = dossier.exposure?.currentUserAccess ?? (dossier.exposure?.externalUsers === false ? "INTERNAL_ONLY" : "UNKNOWN");
  $("intended-user-access").value = dossier.exposure?.intendedUserAccess ?? (dossier.exposure?.externalUsers === true ? "EXTERNAL_UNSPECIFIED" : dossier.exposure?.externalUsers === false ? "INTERNAL_ONLY" : "UNKNOWN");
  setTri("production-access", dossier.exposure?.productionAccess); setTri("consequential", dossier.exposure?.consequentialDecisions);
  setTri("uses-agents", dossier.agent?.usesAgents); setTri("takes-actions", dossier.agent?.canTakeActions); setTri("irreversible", dossier.agent?.irreversibleActions); setTri("human-override", dossier.agent?.humanOverride);
  setTri("prohibited", dossier.classification?.prohibitedPractice); setTri("high-risk", dossier.classification?.highRiskCandidate);
  fillQuestionnaire(dossier.intakeAnswers ?? {});
  intakeQuestionBaseline = Object.fromEntries(intakeQuestionnaire.questions.map((question) => [question.id, collectedQuestionAnswer(question)]));
  intakeControlBaseline.clear();
  for (const controlId of Object.keys(INTAKE_CONTROL_FIELDS)) intakeControlBaseline.set(controlId, intakeControlValue(controlId));
}

function updateDocumentationHandoffAction(message) {
  $("documentation-handoff-apply-status").textContent = message ?? (activeRunId
    ? "Handoff declarations seed Intake. You can edit them and review any differences with the sources before approval."
    : "Select Discover case information to prepare the Intake draft.");
}

function clearIntakeApproval({ resetHistory = false } = {}) {
  approvedIntakeRevision = null;
  if (resetHistory) lastApprovedSnapshotHash = null;
  $("start-analysis-button").disabled = true;
  $("intake-approval-status").textContent = "Approve the Intake content before starting analysis.";
}

function handoffDetails(title, entries) {
  const details = el("details", "intake-workspace-section handoff-details");
  details.append(el("summary", "", title));
  const list = el("ul");
  list.append(...entries.map((entry) => el("li", "", entry)));
  details.append(list);
  return details;
}

function renderDocumentationHandoff() {
  const review = $("documentation-handoff-review");
  const content = $("documentation-handoff-content");
  review.classList.toggle("hidden", !documentationHandoff);
  content.replaceChildren();
  updateDocumentationHandoffAction();
  if (!documentationHandoff) return;
  const { documentationConfirmed, suggestions, context, entries, evidence, work } = documentationHandoff;
  $("documentation-handoff-boundary").textContent = `${documentationConfirmed ? "Marked documentation-confirmed" : "Draft documentation"} · Payload digest matches (not a signature). All information below is supplied by the handoff, not verified by the Engine.`;
  if (suggestions.length) content.append(handoffDetails("Reusable Intake declarations", suggestions.map(({ label: name, value, controlId }) => `${name}: ${controlId === "current-stage" ? label(value) : value}`)));
  if (context.length) content.append(handoffDetails("Imported documentation context", context.map(([name, value]) => `${name}: ${value}`)));
  const risks = el("details", "intake-workspace-section handoff-details");
  risks.append(el("summary", "", `Failure Mode Register (${entries.length}, declared)`));
  if (!entries.length) risks.append(el("p", "", "No failure modes declared."));
  for (const entry of entries) {
    const { provenance } = entry;
    const notes = [
      `Trigger or cause: ${entry.trigger_or_cause || "Not provided"}`,
      `Effect: ${entry.effect_summary || "Not provided"}`,
      `Severity / inherent occurrence / inherent detectability: ${entry.severity_user} / ${entry.occurrence_inherent} / ${entry.detectability_inherent}`,
      `Control mappings (not findings): ${entry.mapped_objects.join(", ") || "Unmapped"}`,
      `Source: ${label(entry.source)}${provenance.file_path ? ` · ${provenance.file_path}` : ""}${provenance.source_unit_ids.length ? ` · ${provenance.source_unit_ids.join(", ")}` : ""}`,
      ...provenance.limitations
    ];
    if (!entry.claimed_mitigations.length) notes.push("No mitigations claimed.");
    for (const claim of entry.claimed_mitigations) {
      notes.push(`Claimed mitigation: ${claim.control || "Not described"} (${label(claim.type)}) · Reported status: ${claim.evidence_status_observed}${claim.evidence_status_observed === "NOT_RUN" ? " (not proof of execution)" : ""}${claim.code_ref ? ` · Code/config reference: ${claim.code_ref}` : ""}${claim.evidence_ref ? ` · Evidence reference: ${claim.evidence_ref}` : ""}`);
    }
    risks.append(handoffDetails(`${entry.id} · ${entry.title || "Untitled failure mode"}`, notes));
  }
  content.append(risks);
  if (documentationHandoff.dataSources.length) content.append(handoffDetails("Declared data sources", documentationHandoff.dataSources.map((item) => `${item.id} · ${item.name} · ${item.usageRights || "Usage rights unknown"}`)));
  if (evidence.length) content.append(handoffDetails("Evidence index (references only)", evidence.map((item) => `${item.id} · ${item.title || "Untitled reference"} · ${item.reference || "No reference supplied"} · Status reported by handoff: ${item.verification || "Unknown"}`)));
  if (work.length) content.append(handoffDetails("Outstanding work", work.map((item) => `${item.code} · ${item.title} — ${item.permittedNextAction}`)));
}

function declaredTopicInputs() {
  return [...$("declared-documentation-topics").querySelectorAll("textarea[data-topic]")];
}

function documentationEdits() {
  return Object.fromEntries(declaredTopicInputs().filter((input) => input.value !== declaredTopicBaselines.get(input.dataset.topic))
    .map((input) => [input.dataset.topic, input.value]));
}

function renderDeclaredTopics(handoff = null, edits = {}, discoveredTopics = {}) {
  declaredTopicBaselines.clear();
  const root = $("declared-documentation-topics");
  root.replaceChildren(...NON_OVERLAPPING_TOPIC_GROUPS.map(([title, fields]) => {
    const group = el("fieldset", "form-grid two");
    group.append(el("legend", "", title));
    for (const [id, heading] of fields) {
      const label = el("label", "", heading);
      const input = el("textarea");
      input.dataset.topic = id;
      input.rows = 2;
      input.maxLength = 10000;
      const handoffValue = normalizedHandoffAnswer(id, handoff?.answers?.[id]);
      const discoveredValue = discoveredTopics?.[id]?.value ?? "";
      const baseline = handoffValue || discoveredValue;
      input.value = Object.hasOwn(edits, id) ? edits[id] : baseline;
      input.placeholder = NO_INFORMATION_OFFERED;
      input.addEventListener("focus", () => {
        if (isNoInformationOffered(input.value)) input.select();
      });
      declaredTopicBaselines.set(id, baseline);
      label.append(input);
      const ref = handoff?.evidenceRefs?.[id];
      if (ref) label.append(el("span", "field-hint", `Handoff references: ${ref}`));
      else if (!handoffValue && discoveredValue) label.append(el("span", "field-hint", "Detected from submitted documentation · editable"));
      group.append(label);
    }
    return group;
  }));
}

async function reviewDocumentationHandoff(event) {
  const readId = ++handoffReadId;
  discoveryAttempt++;
  clearIntakeApproval({ resetHistory: true });
  activeRunId = null;
  latestDiscoveryContext = null;
  latestDeclaredTopicDraft = {};
  intakeApprovalStarted = false;
  $("assess-button").disabled = true;
  updateAcquisitionActions();
  const file = event.target.files[0];
  const status = $("documentation-handoff-status");
  documentationHandoff = null;
  documentationHandoffSource = undefined;
  handoffDraftControls.clear();
  renderDocumentationHandoff();
  if (!file) {
    renderDeclaredTopics();
    status.textContent = "No handoff selected.";
    return;
  }
  status.textContent = "Checking the handoff…";
  try {
    if (file.size > HANDOFF_MAX_BYTES) throw new Error("The handoff exceeds the 15 MB review limit.");
    if (!/\.(?:html?|json)$/i.test(file.name)) throw new Error("Choose a Documentation Support HTML or JSON export.");
    const contents = await file.text();
    const source = /\.html?$/i.test(file.name) ? embeddedDocumentationHandoff(contents) : contents;
    const handoff = await parseDocumentationHandoff(source);
    if (readId !== handoffReadId) return;
    documentationHandoff = handoff;
    documentationHandoffSource = source;
    fillDossier(preferredDocumentationDraft(dossierFromForm(), handoff));
    for (const [controlId, value] of handoffControlDrafts(handoff)) handoffDraftControls.set(controlId, value);
    renderDeclaredTopics(handoff);
    renderDocumentationHandoff();
    status.textContent = "Handoff applied to the Intake draft. Select Discover case information to merge independent sources.";
    $("documentation-handoff-title").focus();
  } catch (error) {
    if (readId === handoffReadId) status.textContent = `Cannot review the handoff: ${error.message}`;
  }
}

function cleanControlText(controlId) {
  const raw = String($(controlId)?.value ?? "");
  return isNoInformationOffered(raw) ? "" : raw;
}

function intakeControlValue(controlId) {
  if (controlId === "data-categories") return JSON.stringify(checkedValues(controlId).sort());
  return cleanControlText(controlId);
}

function renderIntakeWorkspace(profile, recheck = null) {
  if (!profile) return;
  latestDiscoveryRecheck = recheck ?? latestDiscoveryRecheck;
  const aiByField = new Map((latestDiscoveryRecheck?.candidates ?? []).map((item) => [item.field, item]));
  const dossier = dossierFromForm();
  const conflictingFields = new Set(Object.values(profile.fields).filter((item) => item.status === "CONFLICTING").map((item) => item.field));
  for (const [controlId, field] of Object.entries(INTAKE_CONTROL_FIELDS)) {
    const control = $(controlId); if (!control) continue;
    const host = control.closest("label") ?? control.closest("fieldset"); if (!host) continue;
    host.querySelector(`.field-provenance[data-field="${field}"]`)?.remove();
    const fact = profile.fields[field];
    const ai = aiByField.get(field);
    const edited = editedIntakeFields.has(field);
    const fromHandoff = handoffDraftControls.has(controlId) && !edited && !prefilledProposalByField.has(field);
    const differed = fromHandoff && (fact?.status === "CONFLICTING" ||
      (fact?.status !== "UNKNOWN" && fact?.value != null && !sameIntakeValue(dossierPathValue(dossier, field), fact.value)));
    if (differed) conflictingFields.add(field);
    const state = acceptedAcquiredCandidateByField.has(field) ? { tone: "observed", text: "Recovered deterministic candidate selected · editable · enters Intake only on final approval" }
      : editedAcquiredCandidateByField.has(field) ? { tone: "self-declared", text: "Recovered candidate edited by user · treated as Self-Declared" }
        : declinedAcquiredCandidateByField.has(field) ? { tone: "missing", text: "Recovered candidate declined · provide a value or resolve as Unknown / Not Applicable" }
          : prefilledProposalByField.has(field) ? { tone: "review", text: "GenAI proposal prefilled · editable or removable · becomes a user decision only on final approval" }
      : noInformationOfferedFields.has(field) ? { tone: "missing", text: "No information offered · submitted material did not establish this topic · editable" }
      : edited ? { tone: "self-declared", text: "Self-Declared · changed by user · V&V lifecycle cap applies" }
      : differed ? { tone: "conflicting", text: `Documentation Support declaration differs from the submitted source: ${displayIntakeValue(fact?.value)}. Review both before approval.` }
      : fromHandoff ? { tone: "self-declared", text: "Documentation Support declaration · editable · user approval required" }
      : fact?.status === "CONFLICTING" ? { tone: "conflicting", text: "Conflict · source values require resolution" }
        : ai?.recommendation === "REVIEW_REWRITE" ? { tone: "review", text: "AI wording proposal available · accepting it becomes Self-Declared" }
          : ai?.recommendation === "REVIEW_CANDIDATE" ? { tone: "review", text: "AI source-grounded candidate available · user decision required" }
            : !fact || fact.status === "UNKNOWN" ? { tone: "missing", text: "Missing · submitted material did not establish this information" }
              : fact.factClass === "OBSERVED" ? { tone: "observed", text: `Source-derived · ${fact.sourceUnitIds?.length ?? 0} cited unit(s) · user confirmation required` }
                : fact.factClass === "SELF_DECLARED" ? { tone: "self-declared", text: "Self-Declared · documentary support not established" }
                  : { tone: "missing", text: "Provisional default · verify or provide information" };
    const note = el("span", `field-provenance ${state.tone}`, state.text); note.dataset.field = field; host.append(note);
  }
  const facts = Object.values(profile.fields);
  const declaredFields = new Set(facts.filter((item) => item.factClass === "SELF_DECLARED").map((item) => item.field));
  for (const field of editedIntakeFields) declaredFields.add(field);
  for (const controlId of handoffDraftControls.keys()) declaredFields.add(INTAKE_CONTROL_FIELDS[controlId]);
  const counts = {
    observed: facts.filter((item) => item.factClass === "OBSERVED" && !declaredFields.has(item.field) && !conflictingFields.has(item.field)).length,
    missing: facts.filter((item) => item.status === "UNKNOWN" && dossierPathValue(dossier, item.field) === null).length,
    conflicting: conflictingFields.size,
    declared: declaredFields.size
  };
  const summary = $("intake-review-summary"); summary.replaceChildren(
    el("strong", "", "Review exceptions first"),
    el("span", "observed", `${counts.observed} source-derived`),
    el("span", "missing", `${counts.missing} missing`),
    el("span", "conflicting", `${counts.conflicting} conflicting`),
    el("span", "self-declared", `${counts.declared} Self-Declared`)
  );
  for (const question of intakeQuestionnaire.questions ?? []) renderQuestionProposalDecision(`intakeAnswers.${question.id}`);
}

function dossierFromForm() {
  const intakeAnswers = questionnaireAnswers();
  const rolesAnswer = intakeAnswers.REGULATORY_ROLES;
  const prohibitedAnswer = intakeAnswers.PROHIBITED_PRACTICE_CATEGORIES;
  const highRiskAnswerIds = ["ANNEX_III_USE_AREAS", "PRODUCT_SAFETY_COMPONENT", "ANNEX_I_PRODUCT", "THIRD_PARTY_CONFORMITY"];
  const highRiskAnswers = highRiskAnswerIds.map((id) => intakeAnswers[id]).filter(Boolean);
  return {
    name: cleanControlText("name"), intendedPurpose: cleanControlText("purpose"), expectedValue: cleanControlText("value"),
    currentStage: $("current-stage").value, targetStage: $("target-stage").value,
    jurisdictions: commaList(cleanControlText("jurisdictions")), roles: rolesAnswer?.answerState === "YES" ? rolesAnswer.values.filter((item) => !["OTHER", "NONE_OF_THE_ABOVE", "UNKNOWN"].includes(item)) : commaList(cleanControlText("roles")), users: commaList(cleanControlText("users")), accountableOwner: cleanControlText("owner"),
    data: { categories: checkedValues("data-categories") },
    exposure: { currentUserAccess: $("current-user-access").value, intendedUserAccess: $("intended-user-access").value, productionAccess: triState("production-access"), consequentialDecisions: triState("consequential") },
    agent: { usesAgents: triState("uses-agents"), canTakeActions: triState("takes-actions"), irreversibleActions: triState("irreversible"), humanOverride: triState("human-override") },
    classification: { prohibitedPractice: prohibitedAnswer?.answerState === "YES" ? true : prohibitedAnswer?.answerState === "NO" ? false : null, highRiskCandidate: highRiskAnswers.some((item) => item.answerState === "YES") ? true : highRiskAnswers.length && highRiskAnswers.every((item) => ["NO", "NOT_APPLICABLE"].includes(item.answerState)) ? false : null },
    intakeAnswers,
    operatingBoundary: {
      allowedUses: lineList(cleanControlText("allowed-uses")), excludedUses: lineList(cleanControlText("excluded-uses")), environment: $("boundary-environment").value,
      userScope: cleanControlText("boundary-users"), dataScope: cleanControlText("boundary-data"), integrationScope: cleanControlText("boundary-integrations"),
      permissionScope: cleanControlText("boundary-permissions"), autonomyScope: cleanControlText("boundary-autonomy"), monitoringOwner: cleanControlText("boundary-monitoring"),
      expiresAt: $("boundary-expiry").value || null
    }
  };
}

function comparableIntakeValue(value) {
  if (Array.isArray(value)) return [...value].map((item) => String(item).trim()).filter(Boolean).sort();
  return typeof value === "string" ? value.trim() : value;
}

function sameIntakeValue(left, right) {
  return JSON.stringify(comparableIntakeValue(left)) === JSON.stringify(comparableIntakeValue(right));
}

function proposalMatchesValue(proposalValue, value) {
  if (Array.isArray(value)) return sameIntakeValue(String(proposalValue ?? "").split(/[,;|\n]/).map((item) => item.trim()).filter(Boolean), value);
  if (typeof value === "boolean") return value ? /^(?:yes|true)$/i.test(String(proposalValue).trim()) : /^(?:no|false)$/i.test(String(proposalValue).trim());
  return sameIntakeValue(proposalValue, value);
}

function proposalFieldValue(field, value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (field.dataType === "BOOLEAN") {
    if (/^(?:yes|true)$/i.test(text)) return true;
    if (/^(?:no|false)$/i.test(text)) return false;
    return null;
  }
  if (field.dataType === "ENUM") return field.allowedValues.includes(text) ? text : null;
  if (["ENUM_ARRAY", "STRING_ARRAY"].includes(field.dataType)) {
    const values = text.split(/[,;|\n]/).map((item) => item.trim()).filter(Boolean);
    return values.length && (field.dataType !== "ENUM_ARRAY" || values.every((item) => field.allowedValues.includes(item))) ? values : null;
  }
  return field.dataType === "STRING" ? text : null;
}

function renderQuestionProposalDecision(fieldId) {
  const questionId = fieldId.startsWith("intakeAnswers.") ? fieldId.slice("intakeAnswers.".length) : null;
  const state = questionId ? document.querySelector(`.question-card[data-question-id="${questionId}"] .question-evidence-state`) : null;
  if (!state) return;
  if (acceptedAcquiredCandidateByField.has(fieldId)) state.textContent = "Recovered deterministic candidate selected · editable · enters Intake only on final approval";
  else if (editedAcquiredCandidateByField.has(fieldId)) state.textContent = "Recovered candidate edited by user · treated as Self-Declared";
  else if (declinedAcquiredCandidateByField.has(fieldId)) state.textContent = "Recovered candidate declined · provide a value or resolve as Unknown / Not Applicable";
  else if (prefilledProposalByField.has(fieldId)) state.textContent = "GenAI proposal prefilled · editable or removable · becomes a user decision only on final approval";
}

function applyProposalToIntake(field, value, { focus = true } = {}) {
  if (field.questionId) {
    const card = document.querySelector(`.question-card[data-question-id="${field.questionId}"]`);
    if (!card) return false;
    if (field.dataType === "ENUM") {
      const select = card.querySelector("select"); if (!select) return false;
      select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); if (focus) select.focus();
    } else {
      const inputs = [...card.querySelectorAll('input[type="checkbox"]')];
      for (const input of inputs) input.checked = value.includes(input.value);
      const changed = inputs.find((input) => input.checked) ?? inputs[0]; if (!changed) return false;
      changed.dispatchEvent(new Event("change", { bubbles: true })); if (focus) changed.focus();
    }
    return true;
  }
  const control = $(field.uiControlId); if (!control) return false;
  if (field.dataType === "ENUM_ARRAY") {
    for (const input of control.querySelectorAll('input[type="checkbox"]')) input.checked = value.includes(input.value);
  } else if (field.dataType === "BOOLEAN") control.value = value ? "YES" : "NO";
  else control.value = Array.isArray(value) ? value.join(", ") : value;
  control.dispatchEvent(new Event("input", { bubbles: true })); if (focus) control.focus();
  return true;
}

function prefillProposalOnce(candidate, field, proposedValue) {
  if (processedProposalIds.has(candidate.id)) return;
  processedProposalIds.add(candidate.id);
  const dossier = dossierFromForm();
  const currentValue = field.questionId ? questionnaireFieldValue(dossier, field) : dossierPathValue(dossier, field.id);
  if (currentValue !== null) return;
  prefilledProposalByField.set(field.id, candidate);
  if (!applyProposalToIntake(field, proposedValue, { focus: false })) prefilledProposalByField.delete(field.id);
}

function dossierPathValue(dossier, path) {
  const value = path.split(".").reduce((item, key) => item?.[key], dossier);
  return value === "UNKNOWN" || value === "" || value === undefined || value === null || Array.isArray(value) && !value.length ? null : value;
}

function questionnaireFieldValue(dossier, field) {
  const answer = dossier.intakeAnswers?.[field.questionId] ?? { answerState: "UNKNOWN", values: [] };
  if (["UNKNOWN", "NOT_APPLICABLE", "HUMAN_REVIEW_REQUIRED"].includes(answer.answerState)) return null;
  return field.dataType === "ENUM_ARRAY" ? answer.values : answer.answerState;
}

function priorFieldValue(field) {
  const fact = field.questionId ? latestSolutionProfile?.assessmentIntakeFacts?.[field.questionId] : latestSolutionProfile?.fields?.[field.id];
  if (!fact) return null;
  if (field.questionId) {
    if (["UNKNOWN", "NOT_APPLICABLE", "HUMAN_REVIEW_REQUIRED"].includes(fact.answerState)) return null;
    return field.dataType === "ENUM_ARRAY" ? fact.value : fact.answerState;
  }
  return fact.value === "UNKNOWN" ? null : fact.value;
}

function fieldIsApplicable(field, dossier) {
  if (!field.applicability) return true;
  const parentId = field.applicability.fieldId.slice("intakeAnswers.".length);
  return field.applicability.answerStates.includes(dossier.intakeAnswers?.[parentId]?.answerState ?? "UNKNOWN");
}

function intakeResolutions(dossier) {
  const decisions = {};
  for (const field of intakeFieldRegistry.fields.filter((item) => fieldIsApplicable(item, dossier))) {
    const fact = field.questionId ? latestSolutionProfile?.assessmentIntakeFacts?.[field.questionId] : latestSolutionProfile?.fields?.[field.id];
    const answer = field.questionId ? dossier.intakeAnswers?.[field.questionId] : null;
    const value = field.questionId ? questionnaireFieldValue(dossier, field) : dossierPathValue(dossier, field.id);
    const proposal = prefilledProposalByField.get(field.id);
    const acquiredCandidate = acceptedAcquiredCandidateByField.get(field.id);
    let resolutionState;
    if (answer?.answerState === "NOT_APPLICABLE") resolutionState = "USER_SELECTED_NOT_APPLICABLE";
    else if (value === null) resolutionState = "USER_SELECTED_UNKNOWN";
    else if ((fact?.status === "CONFLICTING" || fact?.supportStatus === "CONFLICTING") && sameIntakeValue(priorFieldValue(field), value)) resolutionState = "USER_EDITED";
    else if (acquiredCandidate && sameIntakeValue(acquiredCandidate.sanitizedCandidate, value)) resolutionState = "USER_ACCEPTED_ACQUIRED_CANDIDATE";
    else if (proposal && proposalMatchesValue(proposal.value, value)) resolutionState = "USER_ACCEPTED_PROPOSAL";
    else if (sameIntakeValue(priorFieldValue(field), value)) resolutionState = "USER_CONFIRMED";
    else resolutionState = "USER_EDITED";
    const noInfoOffered = resolutionState === "USER_SELECTED_UNKNOWN"
      && (noInformationOfferedFields.has(field.id) || (field.uiControlId ? isNoInformationOffered($(field.uiControlId)?.value) : false));
    decisions[field.id] = {
      resolutionState,
      ...(noInfoOffered ? { noInformationOffered: true } : {}),
      explanation: answer?.explanation ?? "",
      proposalRef: resolutionState === "USER_ACCEPTED_PROPOSAL" ? proposal.id : null,
      editedProposalRef: proposal && resolutionState === "USER_EDITED" ? proposal.id : null,
      declinedProposalRef: proposal && ["USER_SELECTED_UNKNOWN", "USER_SELECTED_NOT_APPLICABLE"].includes(resolutionState) ? proposal.id : null,
      acquiredCandidateRef: resolutionState === "USER_ACCEPTED_ACQUIRED_CANDIDATE" ? acquiredCandidate.id : null,
      editedAcquiredCandidateRef: editedAcquiredCandidateByField.get(field.id)?.id ?? null,
      declinedAcquiredCandidateRef: declinedAcquiredCandidateByField.get(field.id)?.id ?? null,
      acquiredCandidatePackageHash: acquiredCandidate || editedAcquiredCandidateByField.has(field.id) || declinedAcquiredCandidateByField.has(field.id) ? latestDiscoveryContext.intakeCandidates.packageHash : null
    };
  }
  return decisions;
}

function missingAnalysisFields(dossier) {
  return intakeFieldRegistry.fields
    .filter((field) => field.requirement?.analysis === "VALUE_REQUIRED" && dossierPathValue(dossier, field.id) === null);
}

function requestIntakeApproval(resolutions) {
  const unresolvedCount = Object.values(resolutions).filter((decision) => ["USER_SELECTED_UNKNOWN", "CONFLICT_REQUIRES_RESOLUTION"].includes(decision.resolutionState)).length;
  const ingestion = latestDiscoveryContext?.sourceIngestion;
  const scopeNotice = ingestion?.repositoryScope && ingestion.coverageStatus === "INCOMPLETE_REVIEW_REQUIRED"
    ? ` This reviewed scope has ${ingestion.relevantExclusionCount} potentially material omission(s) or unavailable file(s). Go back to review the source exceptions or approve with these limits; omitted evidence cannot support a finding.` : "";
  $("intake-approval-message").textContent = (unresolvedCount
    ? `${unresolvedCount} applicable Intake field(s) remain empty or unresolved. You may go back and add information or approve the draft with those gaps. Analysis will treat them as evidence limitations.`
    : "All applicable Intake fields are filled. Approve this revision to make it available for analysis.") + scopeNotice;
  const dialog = $("intake-approval-dialog");
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "continue"), { once: true }));
}

function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer); let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

async function browserFileSource(file, path, mimeType) {
  const encoding = binaryMimeTypes.has(mimeType) ? "base64" : "utf8";
  const content = encoding === "base64" ? bytesToBase64(await file.arrayBuffer()) : await file.text();
  return { path, mimeType, encoding, content };
}

function currentRepositorySelection() {
  const folder = [...$("source-folder").files];
  const individual = [...$("source-files").files];
  if (!folder.length && !individual.length) return null;
  const { assessedRoot, files } = repositoryFileSelection(folder, individual);
  const advancedRules = $("repository-scope-exclusions").value.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    const separator = line.indexOf("|");
    if (separator < 0) throw new Error("Use path | reason for each advanced exclusion.");
    return { path: line.slice(0, separator).trim(), reason: line.slice(separator + 1) };
  });
  const selectionMode = folder.length ? individual.length ? "FOLDER_AND_FILES" : "FOLDER_SELECTION" : "INDIVIDUAL_FILES";
  return { assessedRoot, ...previewRepositorySelection(files, advancedRules, scopeExclusionDrafts), selectionMode };
}

function renderRepositoryInventory(entries, focusFile) {
  const rows = document.createDocumentFragment();
  const skipped = document.createDocumentFragment();
  let restoreFocus;
  for (const { path, file, preview, canToggle, draftReason } of entries) {
    const description = `${path} · ${file.size} bytes`;
    if (preview.reasonCode === MACOS_METADATA_REASON) {
      skipped.append(el("li", "", `${description} · macOS Finder metadata — not uploaded or assessed`));
      continue;
    }
    const row = el("li", "repository-scope-row");
    if (canToggle) {
      const input = document.createElement("input"); input.type = "checkbox"; input.checked = draftReason === undefined;
      const option = el("label", "check"); option.append(input, el("span", "", `Include ${description}`));
      row.append(option);
      input.addEventListener("change", () => {
        if (input.checked) scopeExclusionDrafts.delete(file);
        else scopeExclusionDrafts.set(file, "");
        invalidateRepositoryReview({ focusFile: file });
      });
      if (file === focusFile) restoreFocus = input;
      if (draftReason !== undefined) {
        const reason = document.createElement("input"); reason.type = "text"; reason.maxLength = 240; reason.value = draftReason;
        reason.setAttribute("aria-label", `Reason for excluding ${path}`);
        const reasonLabel = el("label", "scope-exclusion-reason"); reasonLabel.append(el("span", "", "Reason for exclusion (required)"), reason);
        row.append(reasonLabel);
        reason.addEventListener("input", () => {
          scopeExclusionDrafts.set(file, reason.value);
          invalidateRepositoryReview({ renderInventory: false });
        });
      }
    } else {
      const decision = preview.disposition === "EXCLUDED_BY_SCOPE" ? `Excluded by advanced rule: ${preview.reason}` : `Needs review: ${label(preview.reasonCode)}`;
      row.append(el("span", "", `${description} · ${decision}`));
    }
    rows.append(row);
  }
  const inventory = $("repository-scope-inventory");
  const scrollTop = inventory.scrollTop;
  inventory.replaceChildren(rows);
  inventory.scrollTop = scrollTop;
  $("repository-scope-skipped-items").replaceChildren(skipped);
  $("repository-scope-skipped").classList.toggle("hidden", !$("repository-scope-skipped-items").childElementCount);
  restoreFocus?.focus({ preventScroll: true });
}

function previewSelectedSources({ renderInventory = true, focusFile } = {}) {
  const hasFiles = $("source-folder").files.length + $("source-files").files.length > 0;
  $("repository-scope").classList.toggle("hidden", !hasFiles);
  $("repository-scope-root").textContent = "";
  $("repository-scope-reviewed").disabled = false;
  if (!hasFiles) {
    renderRepositoryInventory([]);
    $("discovery-status").textContent = "Upload sources to generate the first cited Intake draft.";
    return;
  }
  try {
    const { assessedRoot, entries, unused, exclusionError } = currentRepositorySelection();
    $("repository-scope-root").textContent = assessedRoot ? `Assessed folder root: ${assessedRoot}/ (stripped from paths below). Individual files, if selected, use their file names.` : "No folder root selected. Individually selected files use their file names.";
    const included = entries.filter(({ preview }) => preview.disposition === "ACCEPTED").length;
    const excluded = entries.filter(({ preview }) => preview.disposition === "EXCLUDED_BY_SCOPE").length;
    const skipped = entries.filter(({ preview }) => preview.reasonCode === MACOS_METADATA_REASON).length;
    const containers = entries.filter(({ preview }) => preview.reasonCode === "UNSUPPORTED_SOURCE_CONTAINER").length;
    const summary = `${entries.length} selected · ${included} included for screening · ${excluded} excluded by you · ${skipped} automatically skipped · ${entries.length - included - excluded - skipped} need review.`;
    $("repository-scope-summary").textContent = summary + (containers ? ` ${containers} ZIP archive(s) must be extracted locally and selected as a folder.` : "")
      + (unused.length ? ` No effective match for: ${unused.map(({ path }) => path).join(", ")}.` : "") + (exclusionError ? ` ${exclusionError}` : "");
    if (renderInventory) renderRepositoryInventory(entries, focusFile);
    $("repository-scope-reviewed").disabled = Boolean(exclusionError);
    $("discovery-status").textContent = exclusionError ? "Resolve the exclusion details before discovery." : "Review the selected scope before discovery.";
  } catch (error) {
    renderRepositoryInventory([]);
    $("repository-scope-summary").textContent = error.message;
    $("repository-scope-reviewed").disabled = true;
    $("discovery-status").textContent = "Resolve the source scope issue before discovery.";
  }
}

async function selectedSources(attempt) {
  const selection = currentRepositorySelection();
  if (!selection) return { sources: sampleSources };
  if (selection.exclusionError) throw new Error(selection.exclusionError);
  if (!$("repository-scope-reviewed").checked) throw new Error("Review and confirm the selected repository scope before discovery.");
  if (preparedSources) return preparedSources;
  const { assessedRoot, selectionMode, exclusions, entries } = selection;
  const { sources, inventory } = await readReviewedRepositoryFiles(entries, browserFileSource, () => {
    if (attempt !== discoveryAttempt) throw new Error("The selected scope changed. Review it and start discovery again.");
  });
  preparedSources = { sources, repositoryScope: { version: REPOSITORY_SCOPE_VERSION, reviewed: true, assessedRoot, selectionMode, exclusions, inventory } };
  return preparedSources;
}

function displayIntakeValue(value) {
  if (value === null || value === undefined || value === "" || Array.isArray(value) && !value.length) return "Unknown";
  if (Array.isArray(value)) return value.map(label).join(", ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

function applyAcquiredCandidate(candidate) {
  const field = intakeFieldRegistry.fields.find((entry) => entry.id === candidate.fieldId);
  if (!field) return;
  prefilledProposalByField.delete(field.id);
  editedAcquiredCandidateByField.delete(field.id);
  declinedAcquiredCandidateByField.delete(field.id);
  acceptedAcquiredCandidateByField.set(field.id, candidate);
  if (!applyProposalToIntake(field, structuredClone(candidate.sanitizedCandidate))) acceptedAcquiredCandidateByField.delete(field.id);
}

function renderAcquisitionStages(root) {
  const context = latestDiscoveryContext;
  if (!context?.intakeGapAnalysis || !context.intakeCandidates) return;
  const gap = context.intakeGapAnalysis;
  const gapDetails = el("details", "discovery-candidate-details");
  gapDetails.append(el("summary", "", `Deterministic acquisition status · ${gap.summary.presentFieldCount} present · ${gap.summary.conflictingFieldCount} conflicting · ${gap.summary.missingFieldCount} unknown`));
  gapDetails.append(el("p", "field-hint", "These are deterministic search-coverage states, not governance conclusions. Unknown does not mean absent, and a retrieval opportunity does not establish a value."));
  const gapList = el("ul", "discovery-candidates");
  for (const field of gap.fields.filter((item) => item.state !== "PRESENT")) gapList.append(el("li", "", `${intakeFieldLabel(field.fieldId)} · ${label(field.state)} · ${field.retrievalDisposition === "UNKNOWN_SOURCE_SILENCE" ? "No local candidate found" : label(field.retrievalDisposition)}`));
  gapDetails.append(gapList); root.append(gapDetails);

  const retrieval = context.retrievalPlan;
  if (retrieval) {
    const details = el("details", "discovery-candidate-details");
    details.open = retrieval.status === "COMPLETED" && !context.localReread;
    details.append(el("summary", "", `GenAI retrieval suggestions · ${label(retrieval.status)}`));
    details.append(el("p", "field-hint", "Retrieval suggestions are not evidence, field values, classifications, findings, or approvals. They can only guide one separately confirmed local re-read."));
    const list = el("ul", "discovery-candidates");
    for (const suggestion of retrieval.plan?.suggestions ?? []) list.append(el("li", "", `${intakeFieldLabel(suggestion.fieldId)} · concepts: ${suggestion.searchConcepts.join(", ") || "none"} · aliases: ${suggestion.labelAliases.join(", ") || "none"} · local strategies: ${suggestion.extractionStrategies.map(label).join(", ") || "none"}`));
    if (retrieval.failureCode) list.append(el("li", "", `Unavailable: ${label(retrieval.failureCode)}. No suggestion was executed and deterministic gaps remain unchanged.`));
    details.append(list); root.append(details);
  }

  const reread = context.localReread;
  if (!reread) return;
  const candidateByField = new Map(context.intakeCandidates.candidates.map((candidate) => [candidate.fieldId, candidate]));
  const details = el("details", "discovery-candidate-details"); details.open = true;
  details.append(el("summary", "", `Local re-read candidates · ${reread.recoveredFieldIds.length} recovered · ${reread.conflictingFieldIds.length} conflicting · ${reread.remainingUnknownFieldIds.length} still unknown`));
  details.append(el("p", "field-hint", "This bounded pass stayed local. Results are validated candidates—not approved Intake—and require an explicit selection below plus final user approval."));
  const list = el("ul", "discovery-candidates acquisition-results");
  for (const fieldId of reread.recoveredFieldIds) {
    const candidate = candidateByField.get(fieldId);
    if (!candidate) continue;
    const item = el("li", "", `${intakeFieldLabel(fieldId)} · Recovered deterministic candidate · ${displayIntakeValue(candidate.sanitizedCandidate)} · ${label(candidate.confidence)} confidence · ${candidate.sourceRefs.length} local source reference(s).`);
    const apply = el("button", "candidate-apply-button", acceptedAcquiredCandidateByField.has(fieldId) ? "Candidate selected" : "Use candidate"); apply.type = "button";
    apply.disabled = acceptedAcquiredCandidateByField.has(fieldId);
    apply.addEventListener("click", () => { applyAcquiredCandidate(candidate); renderDiscovery(context.profile, context.dlpFindings, context.recheck, context.citationIndex, context.acquisitionDiagnostics); });
    const decline = el("button", "candidate-decline-button", declinedAcquiredCandidateByField.has(fieldId) ? "Candidate declined" : "Decline candidate"); decline.type = "button";
    decline.disabled = declinedAcquiredCandidateByField.has(fieldId);
    decline.addEventListener("click", () => {
      acceptedAcquiredCandidateByField.delete(fieldId);
      editedAcquiredCandidateByField.delete(fieldId);
      declinedAcquiredCandidateByField.set(fieldId, candidate);
      renderDiscovery(context.profile, context.dlpFindings, context.recheck, context.citationIndex, context.acquisitionDiagnostics);
    });
    item.append(apply, decline); list.append(item);
  }
  for (const fieldId of reread.conflictingFieldIds) {
    const candidate = candidateByField.get(fieldId);
    const field = intakeFieldRegistry.fields.find((entry) => entry.id === fieldId);
    const item = el("li", "", `${intakeFieldLabel(fieldId)} · Conflict · ${candidate?.conflicts.length ?? 0} source-derived options require user resolution. No option is preselected.`);
    for (const value of candidate?.conflicts ?? []) {
      const use = el("button", "candidate-decline-button", `Use ${displayIntakeValue(value)}`); use.type = "button";
      use.addEventListener("click", () => {
        acceptedAcquiredCandidateByField.delete(fieldId);
        if (field) applyProposalToIntake(field, structuredClone(value));
      });
      item.append(use);
    }
    list.append(item);
  }
  if (reread.remainingUnknownFieldIds.length) list.append(el("li", "", `${reread.remainingUnknownFieldIds.map(intakeFieldLabel).join(", ")} · remain Unknown; the bounded pass did not establish values.`));
  details.append(list); root.append(details);
}

function updateAcquisitionActions() {
  const context = latestDiscoveryContext;
  const privacyBlocked = context?.dlpFindings?.some((item) => item.blocking) ?? true;
  const planAvailable = !intakeApprovalStarted && !privacyBlocked && !context?.retrievalPlan && (context?.intakeGapAnalysis?.summary?.boundedRetrievalFieldCount ?? 0) > 0 && retrievalPlanningProviders.length > 0;
  $("request-retrieval-plan").classList.toggle("hidden", !planAvailable);
  $("request-retrieval-plan").disabled = false;
  const rereadAvailable = !intakeApprovalStarted && context?.status === "AWAITING_INTAKE_CONFIRMATION"
    && context?.stage === "DETERMINISTIC_DISCOVERY_COMPLETED"
    && context?.retrievalPlan?.status === "COMPLETED"
    && !context?.localReread
    && !context?.recheck;
  $("execute-local-reread").classList.toggle("hidden", !rereadAvailable);
  $("execute-local-reread").disabled = false;
}

function renderSourceIngestionExceptions(root, ingestion, omissions) {
  const scope = ingestion?.repositoryScope;
  const exclusions = new Map(scope?.exclusions.map(({ path, reason }) => [path, reason]));
  if (scope) {
    const scopeView = el("div", "discovery-fact");
    scopeView.append(el("strong", "", "Pinned source scope"), el("span", "", scope.assessedRoot ? `Assessed root: ${scope.assessedRoot}/` : "No folder root · individually submitted paths"),
      el("small", "", `${ingestion.selectedCount} inventoried · ${ingestion.parsedCount} parsed · ${ingestion.relevantExclusionCount} potentially material omissions or unavailable files. This is not a full repository or secret scan.`),
      el("small", "", `Acquisition manifest: ${ingestion.manifestHash}`));
    if (scope.declarationHandoffHash) scopeView.append(el("small", "", "The Documentation Support handoff is bound as a declaration, not independent evidence."));
    root.append(scopeView);
  }
  const items = ingestion?.items ?? [];
  const skipped = items.filter(({ reasonCode }) => reasonCode === MACOS_METADATA_REASON);
  if (skipped.length) {
    const details = el("details", "discovery-candidate-details");
    const list = el("ul", "discovery-candidates");
    for (const { path } of skipped) list.append(el("li", "", `${path} · macOS Finder metadata — not assessed`));
    details.append(el("summary", "", `Automatically skipped ${skipped.length} Finder metadata file(s)`), list);
    root.append(details);
  }
  if (items.some(({ disposition, path, format }) => disposition === "PARSED" && (format === "DOCX" || /\/readme(?:\.[^/]+)?$/i.test(path)))) {
    root.append(el("p", "field-hint", "A nested README or Word brief can contribute to local Intake. After confirmation, an exact screened declaration can support assessment of intended purpose when it matches the approved solution. If the name or purpose is missing, review the declaration and the selected project. For multiple projects, select the intended project folder, include relevant standalone documents, and review the new scope. You can also enter the missing details yourself."));
  }
  if (!omissions?.diagnosticsAvailable) root.append(el("p", "field-hint", SOURCE_OMISSION_DIAGNOSTICS_UNKNOWN));
  const skippedPaths = new Set(skipped.map(({ path }) => path));
  const exceptions = (omissions?.sources ?? []).filter(({ path }) => !skippedPaths.has(path));
  if (!exceptions.length) return;
  const scopeRulesByPath = new Map(items.filter(({ scopeRulePath }) => scopeRulePath).map(({ path, scopeRulePath }) => [path, scopeRulePath]));
  const details = el("details", "discovery-candidate-details");
  details.append(el("summary", "", `Review ${exceptions.length} source ingestion exception(s)`));
  details.append(el("p", "field-hint", "These are file-level limitations. Review the evidence for each Intake field separately."));
  const list = el("ul", "discovery-candidates");
  for (const { path, issues } of exceptions) {
    const row = el("li");
    row.append(el("strong", "", path));
    const scopeRule = scopeRulesByPath.get(path);
    if (scopeRule) row.append(el("div", "", `${exclusions.get(scopeRule) ?? "Reviewed exclusion"} (rule: ${scopeRule}; potentially material)`));
    for (const { label: issueLabel, reasonCodes, recoveryAction } of issues) {
      row.append(el("div", "", [issueLabel, ...reasonCodes.map(label), recoveryAction].join(" · ")));
    }
    list.append(row);
  }
  details.append(list); root.append(details);
}

function renderDiscovery(profile, dlpFindings = [], recheck = null, citationIndex = [], acquisitionDiagnostics = null) {
  latestSolutionProfile = profile;
  const citations = new Map(citationIndex.map((item) => [item.sourceUnitId, item]));
  const sources = new Map((latestDiscoveryContext?.sourceManifest ?? []).map((item) => [item.id, item]));
  const candidates = new Map((latestDiscoveryContext?.intakeCandidates?.candidates ?? []).map((item) => [item.fieldId, item]));
  const ingestion = latestDiscoveryContext?.sourceIngestion;
  const root = $("discovery-results"); root.replaceChildren();
  renderIntakeAcquisitionSummary(root, el, { ingestion, diagnostics: acquisitionDiagnostics, screeningCount: dlpFindings.length,
    stageCounts: latestDiscoveryContext?.acquisitionStageCounts });
  renderProjectRootReview(root, el, latestDiscoveryContext?.projectRootReview);
  renderSourceIngestionExceptions(root, ingestion, projectSourceOmissions(ingestion, acquisitionDiagnostics));
  const credentialShapes = dlpFindings.filter((item) => ["PRIVATE_KEY", "CREDENTIAL", "AWS_ACCESS_KEY"].includes(item.type)).length;
  const ambiguousAssignments = dlpFindings.filter((item) => item.type === "ASSIGNED_SECRET").length;
  if (credentialShapes || ambiguousAssignments) {
    root.append(el("p", "field-hint", `Local screening: ${credentialShapes} credential-shaped candidate(s); ${ambiguousAssignments} ambiguous sensitive assignment(s). Values were screened. These indicators require review and are not confirmed credentials.`));
  }
  const fields = ["name", "accountableOwner", "intendedPurpose", "currentStage", "targetStage", "expectedValue", "jurisdictions", "roles", "users"];
  const grid = el("div", "discovery-grid");
  for (const field of fields) {
    const fact = profile.fields[field]; const card = el("article", "discovery-fact");
    const value = fact?.status === "UNKNOWN" ? "Unknown" : ["currentStage", "targetStage"].includes(field) && fact?.value ? label(fact.value) : displayIntakeValue(fact?.value);
    card.append(el("span", "", intakeFieldLabel(field)), el("strong", "", value), badge(fact?.status ?? "UNKNOWN"),
      el("small", "", intakeSourceReferences(fact, field, { citations, candidate: candidates.get(field), sources })));
    grid.append(card);
  }
  root.append(grid);
  if (["intendedPurpose", "currentStage", "targetStage"].some((field) => profile.fields[field]?.status === "UNKNOWN")) {
    root.append(el("p", "field-hint", "Review any unknown purpose or lifecycle stage before Intake approval. Analysis can document these gaps; it does not establish permitted use or permission to progress."));
  }
  renderAcquisitionStages(root);
  if (latestDiscoveryContext?.packets?.length) {
    const eligibleFacts = latestDiscoveryContext.acquiredFacts?.facts?.filter((fact) => fact.genAiEligibility === "ELIGIBLE_CONTROLLED_VALUE");
    const safePackage = renderProposalPreview(el, {
      packets: latestDiscoveryContext.packets,
      proposalRouteAvailable: proposalProviders.length > 0,
      routeIssues: (modelReadiness.issueCodes ?? [modelReadiness.status]).map(label),
      privacyBlocked: dlpFindings.some((item) => item.blocking),
      eligibleFactCount: eligibleFacts?.length
    });
    if (eligibleFacts?.length) {
      safePackage.append(el("p", "field-hint", "Optional controlled facts are excluded unless you select them below. Free text, unknowns, conflicts and unsupported values cannot be selected."));
      const selections = el("div", "acquired-fact-selections");
      for (const fact of eligibleFacts) {
        const input = document.createElement("input"); input.type = "checkbox"; input.value = fact.id; input.dataset.acquiredFactId = fact.id;
        input.checked = latestDiscoveryContext.selectedAcquiredFactIds?.includes(fact.id) ?? false;
        const value = Array.isArray(fact.value) ? fact.value.map(label).join(", ") : typeof fact.value === "boolean" ? (fact.value ? "Yes" : "No") : label(fact.value);
        const option = el("label", "check"); option.append(input, el("span", "", `${intakeFieldLabel(fact.fieldId)}: ${value}`)); selections.append(option);
      }
      safePackage.append(selections);
    }
    root.append(safePackage);
  }
  if (recheck) {
    const acceptedCount = recheck.candidates?.filter((item) => item.recommendation === "ACCEPT_CURRENT").length ?? 0;
    const actionCandidates = recheck.candidates?.filter((item) => item.recommendation !== "ACCEPT_CURRENT") ?? [];
    const message = recheck.status === "NO_GAPS" ? "The draft has no eligible empty fields for GenAI to fill."
      : recheck.status === "COMPLETED"
      ? `AI Intake proposals completed: ${acceptedCount} current value(s) supported as written; ${actionCandidates.length} field(s) need review or more information. Supported proposals are prefilled only into empty fields and remain editable or removable until final approval.`
      : recheck.status === "BLOCKED_BY_LOCAL_DLP"
        ? "AI semantic recheck was blocked by local source screening. Missing fields remain unknown until documented or declared by the user."
        : `AI semantic recheck is unavailable: ${label(recheck.failureCode ?? recheck.status)}. The deterministic intake draft remains available.`;
    root.append(el("p", "discovery-recheck-note", message));
    if (actionCandidates.length) {
      const details = el("details", "discovery-candidate-details");
      details.append(el("summary", "", `Review ${actionCandidates.length} AI verification exception(s)`));
      const candidates = el("ul", "discovery-candidates");
      for (const candidate of actionCandidates) {
        const displayedValue = candidate.value || (candidate.status === "NOT_FOUND" ? "No information offered" : "No usable proposal");
        const item = el("li", "", `${intakeFieldLabel(candidate.field)} · ${label(candidate.recommendation)}: ${displayedValue}. ${candidate.rationale}`);
        const field = intakeFieldRegistry.fields.find((entry) => entry.id === candidate.field);
        const proposedValue = field ? proposalFieldValue(field, candidate.value) : null;
        const actionable = field?.genAiProposalAllowed === true && candidate.status === "CANDIDATE" && ["REVIEW_REWRITE", "REVIEW_CANDIDATE"].includes(candidate.recommendation) && proposedValue !== null;
        if (actionable) prefillProposalOnce(candidate, field, proposedValue);
        candidates.append(item);
        if (candidate.field?.startsWith("intakeAnswers.")) {
          const questionId = candidate.field.slice("intakeAnswers.".length);
          const card = document.querySelector(`.question-card[data-question-id="${questionId}"]`);
          if (card) {
            card.querySelector(".question-candidate")?.remove();
            const note = el("div", "question-candidate", `AI verification: ${label(candidate.recommendation)} · ${displayedValue} · ${candidate.sourceUnitIds?.length ?? 0} cited unit(s). Review and select the answer yourself.`);
            card.append(note);
          }
        }
      }
      details.append(candidates);
      root.append(details);
    }
  }
  renderIntakeWorkspace(profile, recheck);
  updateAcquisitionActions();
  root.classList.remove("hidden");
}

async function discoverCaseInformation() {
  const attempt = ++discoveryAttempt;
  clearIntakeApproval({ resetHistory: true });
  $("intake-wording-review").classList.add("hidden");
  $("include-intake-wording").checked = true;
  $("error").classList.add("hidden"); $("discover-button").disabled = true; $("assess-button").disabled = true;
  updateDocumentationHandoffAction();
  for (const id of ["request-retrieval-plan", "execute-local-reread", "intake-enrichment-choice"]) $(id).classList.add("hidden");
  setIntakeFlow("DETERMINISTIC");
  $("discovery-status").textContent = "Stage 2 of 5 · Parsing sources locally and building deterministic cited facts…";
  try {
    const prepared = await selectedSources(attempt);
    if (attempt !== discoveryAttempt) return;
    if ($("documentation-handoff-file").files.length && !documentationHandoffSource) throw new Error("Choose a valid Documentation Support handoff or clear that file selection.");
    if (!prepared.sources.length && !prepared.repositoryScope && !documentationHandoffSource) throw new Error("Select a folder, supported files, or a Documentation Support handoff.");
    const preflight = await postJson("/api/v2/runs/preflight", { ...prepared, documentationHandoff: documentationHandoffSource });
    if (attempt !== discoveryAttempt) return;
    const manualValues = [...Object.entries(INTAKE_CONTROL_FIELDS)].filter(([, field]) => editedIntakeFields.has(field))
      .map(([controlId, field]) => ({ controlId, field, value: intakeControlValue(controlId) }));
    const manualAnswers = Object.fromEntries(intakeQuestionnaire.questions.flatMap((question) => {
      const answer = collectedQuestionAnswer(question);
      const baseline = intakeQuestionBaseline[question.id];
      return baseline && JSON.stringify(answer) !== JSON.stringify(baseline) ? [[question.id, answer]] : [];
    }));
    const manualTopics = documentationEdits();
    activeRunId = preflight.runId;
    latestSolutionProfile = preflight.solutionProfile;
    latestDiscoveryContext = {
      profile: preflight.solutionProfile,
      status: preflight.status,
      stage: preflight.stage,
      dlpFindings: preflight.dlpFindings,
      citationIndex: preflight.citationIndex,
      packets: preflight.packets,
      intakeCandidates: preflight.intakeCandidates,
      acquiredFacts: preflight.acquiredFacts,
      sourceIngestion: preflight.sourceIngestion,
      projectRootReview: preflight.projectRootReview,
      sourceManifest: preflight.sourceManifest,
      acquisitionDiagnostics: preflight.acquisitionDiagnostics,
      acquisitionStageCounts: preflight.acquisitionStageCounts,
      intakeGapAnalysis: preflight.intakeGapAnalysis,
      retrievalPlan: preflight.retrievalPlan,
      localReread: preflight.localReread,
      recheck: preflight.discoveryRecheck,
      selectedAcquiredFactIds: []
    };
    documentationHandoff = preflight.documentationHandoff;
    latestDeclaredTopicDraft = preflight.declaredTopicDraft ?? {};
    renderDeclaredTopics(documentationHandoff, manualTopics, latestDeclaredTopicDraft);
    const draft = preflight.intakeDraft ?? preflight.solutionProfile.suggestedDossier;
    fillDossier(draft);
    if (Object.keys(manualAnswers).length) fillQuestionnaire({ ...draft.intakeAnswers, ...manualAnswers });
    handoffDraftControls.clear();
    for (const [controlId, value] of handoffControlDrafts(documentationHandoff)) handoffDraftControls.set(controlId, value);
    for (const { controlId, field, value } of manualValues) {
      if (controlId === "data-categories") {
        const categories = new Set(JSON.parse(value));
        for (const box of $(controlId).querySelectorAll('input[type="checkbox"]')) box.checked = categories.has(box.value);
      } else $(controlId).value = value;
      if (intakeControlValue(controlId) !== intakeControlBaseline.get(controlId)) editedIntakeFields.add(field);
    }
    if (documentationHandoff) $("documentation-handoff-status").textContent = "Handoff applied to the Intake draft.";
    renderDocumentationHandoff();
    renderDiscovery(preflight.solutionProfile, preflight.dlpFindings, null, preflight.citationIndex, preflight.acquisitionDiagnostics);
    const blocked = preflight.dlpFindings.some((item) => item.blocking);
    $("intake-enrichment-choice").classList.remove("hidden");
    $("request-ai-proposals").disabled = blocked || proposalProviders.length === 0;
    $("skip-ai-proposals").disabled = false;
    setIntakeFlow("USER_RESOLUTION", { limitedSteps: ["AI_VERIFICATION"] });
    const unresolved = Object.values(preflight.solutionProfile.fields).filter((item) => item.status !== "CONFIRMED").length;
    $("discovery-status").textContent = blocked
      ? `Stage 4 of 5 · Deterministic draft ready with ${unresolved} unresolved field(s). Local screening blocks GenAI transmission; resolve the Intake manually.`
      : proposalProviders.length
        ? `Stage 4 of 5 · Deterministic draft ready with ${unresolved} unresolved field(s). Resolve it manually or explicitly request optional GenAI proposals from safe summaries.`
        : `Stage 4 of 5 · Deterministic draft ready with ${unresolved} unresolved field(s). GenAI proposals are unavailable because no configured Reasoner route has an available credential; resolve the Intake manually.`;
    $("assess-button").disabled = preflight.sourceIngestion.parsedCount === 0;
    if (!preflight.sourceIngestion.parsedCount) {
      $("discovery-status").textContent = "The draft is ready to edit. Add at least one supporting source before approval and analysis.";
      updateAcquisitionActions();
    }
    intakeApprovalStarted = false;
    updateDocumentationHandoffAction();
    $("assessment-input").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    if (attempt !== discoveryAttempt) return;
    $("discovery-status").textContent = "Discovery could not be completed."; $("error").textContent = error.message; $("error").classList.remove("hidden");
  } finally { $("discover-button").disabled = false; }
}

async function refreshDiscoveryContext(runId) {
  if (runId !== activeRunId) return null;
  const view = await postJson(`/api/v2/runs/${encodeURIComponent(runId)}/discover`);
  if (runId !== activeRunId) return null;
  latestDiscoveryContext = {
    ...latestDiscoveryContext,
    profile: view.solutionProfile,
    status: view.status,
    stage: view.stage,
    dlpFindings: view.dlpFindings,
    citationIndex: view.citationIndex,
    intakeCandidates: view.intakeCandidates,
    acquiredFacts: view.acquiredFacts,
    sourceManifest: view.sourceManifest,
    projectRootReview: view.projectRootReview,
    acquisitionDiagnostics: view.acquisitionDiagnostics,
    acquisitionStageCounts: view.acquisitionStageCounts,
    intakeGapAnalysis: view.intakeGapAnalysis,
    retrievalPlan: view.retrievalPlan,
    localReread: view.localReread,
    recheck: view.discoveryRecheck
  };
  return latestDiscoveryContext;
}

async function requestRetrievalPlan() {
  if (!activeRunId || !latestDiscoveryContext || !retrievalPlanningProviders.length) return;
  const runId = activeRunId;
  const providers = [...retrievalPlanningProviders];
  if (!window.confirm(`Request suggestion-only retrieval planning from the configured ${providers.map(label).join(", ")} Workhorse route(s)? Only safe metrics, field definitions, artifact classes and controlled topic signals will be sent. No source content or candidate value will be sent.`)) return;
  $("error").classList.add("hidden"); $("request-retrieval-plan").disabled = true;
  $("discovery-status").textContent = "Requesting bounded retrieval suggestions from safe metrics only…";
  try {
    await postJson(`/api/v2/runs/${encodeURIComponent(runId)}/retrieval-plan`, {
      confirmed: true,
      purpose: "INTAKE_RETRIEVAL_PLANNING_FROM_SAFE_METRICS",
      acquisitionManifestHash: latestDiscoveryContext.sourceIngestion.manifestHash,
      gapAnalysisHash: latestDiscoveryContext.intakeGapAnalysis.analysisHash,
      providers
    });
    const context = await refreshDiscoveryContext(runId);
    if (!context) return;
    renderDiscovery(context.profile, context.dlpFindings, context.recheck, context.citationIndex, context.acquisitionDiagnostics);
    $("discovery-status").textContent = context.retrievalPlan?.status === "COMPLETED"
      ? "Retrieval suggestions are ready for review. They are not evidence and have not been executed."
      : `Retrieval planning is ${label(context.retrievalPlan?.status ?? "UNAVAILABLE").toLowerCase()}; deterministic gaps remain unchanged.`;
  } catch (error) {
    $("error").textContent = error.message; $("error").classList.remove("hidden");
  } finally { $("request-retrieval-plan").disabled = false; }
}

async function executeLocalReread() {
  const runId = activeRunId;
  const plan = latestDiscoveryContext?.retrievalPlan?.plan;
  if (!activeRunId || !plan || latestDiscoveryContext?.recheck || latestDiscoveryContext?.stage !== "DETERMINISTIC_DISCOVERY_COMPLETED") {
    $("execute-local-reread").classList.add("hidden");
    return;
  }
  if (!window.confirm("Run exactly one bounded local re-read using the reviewed suggestions? Raw sources stay local, no provider call is permitted, and every result re-enters screening, validation, and hashing.")) return;
  $("error").classList.add("hidden"); $("execute-local-reread").disabled = true;
  $("discovery-status").textContent = "Running one bounded local re-read and rebuilding validated candidate diagnostics…";
  try {
    await postJson(`/api/v2/runs/${encodeURIComponent(runId)}/retrieval-plan/execute`, {
      confirmed: true,
      purpose: "EXECUTE_VALIDATED_RETRIEVAL_PLAN_LOCALLY",
      acquisitionManifestHash: latestDiscoveryContext.sourceIngestion.manifestHash,
      planHash: plan.planHash
    });
    const context = await refreshDiscoveryContext(runId);
    if (!context) return;
    renderDiscovery(context.profile, context.dlpFindings, context.recheck, context.citationIndex, context.acquisitionDiagnostics);
    $("discovery-status").textContent = `Local re-read complete: ${context.localReread.recoveredFieldIds.length} recovered candidate(s), ${context.localReread.conflictingFieldIds.length} conflict(s), ${context.localReread.remainingUnknownFieldIds.length} remaining unknown(s). No value was selected or approved automatically.`;
  } catch (error) {
    $("error").textContent = error.message; $("error").classList.remove("hidden");
  } finally { $("execute-local-reread").disabled = false; }
}

const OPTIONAL_TEXT_CONTROLS = [
  "purpose", "value", "jurisdictions", "roles", "users",
  "allowed-uses", "excluded-uses", "boundary-users", "boundary-data",
  "boundary-integrations", "boundary-permissions", "boundary-autonomy", "boundary-monitoring"
];

function markEmptyTopicsNoInformationOffered() {
  let markedCount = 0;
  for (const controlId of OPTIONAL_TEXT_CONTROLS) {
    const control = $(controlId);
    const fieldId = INTAKE_CONTROL_FIELDS[controlId];
    if (!control || !fieldId || control.value.trim()) continue;
    control.value = NO_INFORMATION_OFFERED;
    noInformationOfferedFields.add(fieldId);
    markedCount += 1;
  }
  for (const input of declaredTopicInputs()) {
    if (!input.value.trim()) {
      input.value = NO_INFORMATION_OFFERED;
      markedCount += 1;
    }
  }
  return markedCount;
}

async function requestAiProposals() {
  if (!activeRunId || !latestDiscoveryContext) return;
  const runId = activeRunId;
  const attempt = discoveryAttempt;
  const requestWording = $("include-intake-wording").checked;
  $("error").classList.add("hidden");
  $("request-ai-proposals").disabled = true;
  $("skip-ai-proposals").disabled = true;
  setIntakeFlow("AI_VERIFICATION");
  $("discovery-status").textContent = "Stage 3 of 5 · Requesting optional GenAI proposals from eligible safe inputs…";
  let recheck;
  try {
    const selectedAcquiredFactIds = [...document.querySelectorAll("[data-acquired-fact-id]:checked")].map((input) => input.value);
    const dossier = dossierFromForm();
    const occupiedFieldIds = intakeFieldRegistry.fields.filter((field) => {
      if (field.questionId) return (dossier.intakeAnswers?.[field.questionId]?.answerState ?? "UNKNOWN") !== "UNKNOWN";
      return dossierPathValue(dossier, field.id) !== null;
    }).map((field) => field.id);
    latestDiscoveryContext.selectedAcquiredFactIds = selectedAcquiredFactIds;
    recheck = await postJson(`/api/v2/runs/${encodeURIComponent(runId)}/discover-recheck`, {
      confirmed: true,
      purpose: "INTAKE_PROPOSALS_FROM_SAFE_SUMMARIES",
      acquisitionManifestHash: latestDiscoveryContext.sourceIngestion.manifestHash,
      acquiredFactPackageHash: latestDiscoveryContext.acquiredFacts.packageHash,
      selectedAcquiredFactIds, occupiedFieldIds
    });
  } catch {
    recheck = { status: "UNAVAILABLE", failureCode: "INTAKE_AI_VERIFICATION_REQUEST_FAILED" };
  }
  if (runId !== activeRunId || attempt !== discoveryAttempt || approvedIntakeRevision) return;
  latestDiscoveryContext.recheck = recheck;
  renderDiscovery(latestDiscoveryContext.profile, latestDiscoveryContext.dlpFindings, recheck, latestDiscoveryContext.citationIndex, latestDiscoveryContext.acquisitionDiagnostics);
  const completed = recheck.status === "COMPLETED";
  if (completed || recheck.status === "NO_GAPS") {
    markEmptyTopicsNoInformationOffered();
    renderIntakeWorkspace(latestDiscoveryContext.profile, recheck);
  }
  setIntakeFlow("USER_RESOLUTION", { limitedSteps: completed ? [] : ["AI_VERIFICATION"] });
  $("intake-enrichment-choice").classList.add("hidden");
  $("discovery-status").textContent = completed
    ? "Stage 4 of 5 · Supported proposals were prefilled into empty Intake fields and remaining empty topics were marked No information offered. Review and edit before selecting Approve content."
    : recheck.status === "NO_GAPS" ? "No fields were eligible for a proposal in this step. Remaining empty topics were marked No information offered; review them before approving Intake."
      : `Stage 4 of 5 · GenAI proposals were ${label(recheck.status).toLowerCase()}. Continue resolving the deterministic Intake manually.`;
  if (requestWording) await requestIntakeWording(runId, attempt);
}

const WORDING_NARRATIVE_CONTROLS = [
  "purpose", "value", "allowed-uses", "excluded-uses",
  "boundary-users", "boundary-data", "boundary-integrations",
  "boundary-permissions", "boundary-autonomy"
];

async function requestIntakeWording(runId, attempt) {
  const fields = new Map([
    ...WORDING_NARRATIVE_CONTROLS.map((id) => [id, $(id)]).filter(([, input]) => Boolean(input)),
    ...declaredTopicInputs().map((input) => [input.dataset.topic, input])
  ]);
  const items = [...fields].filter(([, input]) => {
    const text = input.value.trim();
    return text && !isNoInformationOffered(text) && text.length <= 1500;
  }).map(([id, input]) => ({ id, text: input.value }));
  if (!items.length) return;
  const root = $("intake-wording-review");
  root.replaceChildren(el("p", "", "Refining wording fluency and readability across populated Intake topics…"));
  root.classList.remove("hidden");
  const current = () => runId === activeRunId && attempt === discoveryAttempt && !approvedIntakeRevision;
  try {
    const result = await postJson(`/api/v2/runs/${encodeURIComponent(runId)}/intake-wording`, {
      confirmed: true, purpose: "INTAKE_WORDING", acquisitionManifestHash: latestDiscoveryContext.sourceIngestion.manifestHash, items
    });
    if (!current()) return;
    root.replaceChildren(el("h3", "", "Wording fluency adjustments"));
    if (!result.suggestions.length) {
      root.append(el("p", "", "Populated Intake text is already clear and fluent; no wording change was needed."));
      return;
    }
    root.append(el("p", "field-hint", "Fluent wording has been applied to the topics below. You can edit any field manually or revert individual fields to their original wording."));
    for (const suggestion of result.suggestions) {
      const input = fields.get(suggestion.id);
      if (!input || input.value !== suggestion.original) continue;
      input.value = suggestion.text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const item = el("article", "");
      const revert = el("button", "secondary-button", "Revert to original wording");
      revert.type = "button";
      revert.addEventListener("click", () => {
        if (!current()) return;
        input.value = suggestion.original;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        item.remove();
      });
      item.append(
        el("h4", "", label(suggestion.id)),
        el("p", "field-hint", `Original: ${suggestion.original}`),
        el("p", "", `Enriched: ${suggestion.text}`),
        revert
      );
      root.append(item);
    }
  } catch {
    if (current()) root.replaceChildren(el("p", "", "Wording suggestions are unavailable. Continue editing Intake manually."));
  }
}

function skipAiProposals() {
  $("intake-enrichment-choice").classList.add("hidden");
  $("discovery-status").textContent = "GenAI enrichment skipped. Review and edit the Intake draft before selecting Approve content.";
  $("name").focus();
}

function renderRecommendation(pkg) {
  const root = $("recommendation"); root.className = `recommendation ${pkg.recommendation.outcome}`; root.replaceChildren();
  root.append(el("p", "eyebrow", "Readiness recommendation"), el("h2", "", label(pkg.recommendation.outcome)), el("p", "", pkg.recommendation.rationale));
  const statuses = el("dl", "trace-grid");
  for (const [name, value] of assessmentStatusRows(pkg)) {
    const row = el("div", "trace-item"); row.append(el("dt", "", name), el("dd", "", value)); statuses.append(row);
  }
  root.append(statuses);
  const boundary = el("p", "recommendation-boundary", pkg.recommendation.boundary); root.append(boundary);
}

function renderMetrics(pkg) {
  const values = [["Deterministic controls evaluated", `${pkg.dimensions.assessmentCoverage ?? pkg.dimensions.indicatorCoverage ?? pkg.dimensions.evidenceCoverage}%`], ["Verified evidence", `${pkg.dimensions.verifiedEvidenceCoverage ?? 0}%`], ["Control assurance", `${pkg.dimensions.controlAssurance}%`], ["Assurance deficit", pkg.dimensions.assuranceDeficit ?? pkg.dimensions.residualRisk], ["Risk determination", pkg.dimensions.riskDetermination ?? pkg.dimensions.residualRisk], ["Gate status", pkg.dimensions.gateStatus]];
  $("metric-grid").replaceChildren(...values.map(([name, value]) => { const card = el("div", "metric"); card.append(el("span", "", name), el("strong", "", label(value))); return card; }));
}

function renderLifecycle(pkg) {
  $("lifecycle").replaceChildren(...STAGES.map((stage) => {
    const item = el("div", `stage ${stage === pkg.solution.currentStage ? "current" : ""} ${stage === pkg.solution.targetStage ? "target" : ""}`, label(stage));
    if (stage === pkg.solution.currentStage) item.append(el("small", "", "Current"));
    if (stage === pkg.solution.targetStage) item.append(el("small", "", "Target"));
    return item;
  }));
}

function renderHumanDecisions(pkg) {
  const root = $("human-decisions"); root.className = "panel human-panel"; root.replaceChildren();
  const heading = el("div", "section-heading"); const title = el("div"); title.append(el("p", "eyebrow", "Protected authority"), el("h2", "", "Human decisions required")); heading.append(title); root.append(heading);
  const grid = el("div", "human-list");
  if (!pkg.humanDecisionRequirements.length) grid.append(el("p", "", "No additional authority decision was triggered. Formal organizational approval remains outside this Engine."));
  for (const decision of pkg.humanDecisionRequirements) {
    const item = el("div", "human-item"); item.append(el("strong", "", label(decision.authority)), badge(decision.status, "HUMAN_REVIEW_REQUIRED"), el("p", "", decision.reasons.join(" · "))); grid.append(item);
  }
  root.append(grid);
}

function renderGates(pkg) {
  const nodes = pkg.hardGates.map((gate) => {
    const item = el("article", "gate"); const head = el("div", "gate-head"); head.append(el("strong", "", gate.title), badge(gate.outcome));
    item.append(head, el("p", "", gate.rationale));
    if (gate.clearanceCriteria?.length) item.append(el("p", "", `Clearance: ${gate.clearanceCriteria.join(" ")}`));
    if (gate.requiredHumanAuthorities.length) item.append(el("p", "", `Authority: ${gate.requiredHumanAuthorities.map(label).join(", ")}`));
    return item;
  });
  $("gates").replaceChildren(...(nodes.length ? nodes : [el("p", "", "No deterministic hard gate was triggered.")]));
}

function renderDomains(pkg) {
  const nodes = pkg.domains.map((domain) => {
    const card = el("article", "domain"); const head = el("div", "domain-header"); head.append(el("span", "domain-letter", domain.id));
    const title = el("div"); title.append(el("h3", "", domain.title), el("p", "", `Evidence coverage ${Math.round(domain.evidenceCoverage * 100)}% · ${domain.gaps.length} gap(s)`)); head.append(title); card.append(head);
    for (const control of domain.controls) {
      const row = el("div", "assessment-row"); const rowHead = el("div", "assessment-title"); rowHead.append(el("strong", "", control.title), badge(control.state)); row.append(rowHead);
      row.append(el("p", "", control.gap?.description ?? `Target ${label(control.targetState)} met; ${control.evidenceIds.length} evidence reference(s).`)); card.append(row);
    }
    for (const anti of domain.antiPatterns) {
      if (anti.state === "UNKNOWN" && domain.antiPatterns.length > 3) continue;
      const row = el("div", "assessment-row"); const rowHead = el("div", "assessment-title"); rowHead.append(el("strong", "", `Anti-pattern · ${anti.title}`), badge(anti.state)); row.append(rowHead, el("p", "", anti.reasoning)); card.append(row);
    }
    return card;
  });
  $("domains").replaceChildren(...nodes);
  const criteria = criterionOutcomesMarkup(pkg);
  const details = $("workspace-criterion-outcomes");
  details.open = false;
  details.hidden = !criteria;
  $("workspace-criterion-table").innerHTML = criteria;
}

function renderActions(pkg) {
  const nodes = pkg.actions.map((action) => {
    const item = el("article", "action"); const head = el("div", "action-head"); head.append(el("strong", "", `${action.tacticId} · ${action.title}`), badge(action.state)); item.append(head, el("p", "", action.activationReason));
    const list = el("ul"); action.activities.forEach((activity) => list.append(el("li", "", activity))); item.append(list);
    item.append(el("p", "", `Owners: ${action.ownerRoles.map(label).join(", ")} · Blocks: ${label(action.blocksTransition)}`), el("p", "", `Acceptance: ${action.acceptanceCriteria.join(" · ")}`));
    return item;
  });
  const emptyMessage = playbookAvailabilityMessage(pkg);
  $("actions").replaceChildren(...(nodes.length ? nodes : [el("p", "", emptyMessage)]));
}

function renderTrace(pkg) {
  const values = [["Package hash", pkg.packageHash], ["Evidence snapshot", pkg.trace.evidenceSnapshotHash], ["Knowledge version", pkg.knowledge.version], ["Knowledge source", pkg.knowledge.source], ["Ruleset", pkg.rulesetVersion], ["Run ID", pkg.runId]];
  const grid = el("div", "trace-grid");
  for (const [name, value] of values) { const item = el("div", "trace-item"); item.append(el("span", "", name), el("code", "", value)); grid.append(item); }
  $("trace").replaceChildren(grid);
  if (pkg.sourceIngestion) renderSourceIngestionExceptions($("trace"), pkg.sourceIngestion,
    pkg.assuranceSummary?.sourceOmissions ?? projectSourceOmissions(pkg.sourceIngestion));
}

function selectView(view) {
  const summary = view === "summary";
  $("summary-view").classList.toggle("hidden", !summary); $("workspace-view").classList.toggle("hidden", summary);
  $("summary-tab").classList.toggle("active", summary); $("workspace-tab").classList.toggle("active", !summary);
  $("summary-tab").setAttribute("aria-selected", String(summary)); $("workspace-tab").setAttribute("aria-selected", String(!summary));
}

function renderPackage(pkg) {
  pkg = sanitizeRestrictedValue(pkg);
  lastPackage = pkg;
  renderAssuranceSummary($("assurance-summary"), pkg);
  renderRecommendation(pkg); renderMetrics(pkg); renderLifecycle(pkg); renderHumanDecisions(pkg); renderGates(pkg); renderDomains(pkg); renderActions(pkg); renderTrace(pkg);
  $("view-switch").classList.toggle("summary-disabled", !summaryEnabled);
  $("summary-tab").disabled = !summaryEnabled;
  selectView(summaryEnabled ? "summary" : "workspace");
  $("results").classList.remove("hidden"); $("results").scrollIntoView({ behavior: "smooth", block: "start" });
}

async function loadSample() {
  const attempt = ++discoveryAttempt;
  const response = await fetch("/api/sample"); const sample = await response.json();
  if (attempt !== discoveryAttempt) return;
  clearIntakeApproval({ resetHistory: true });
  latestDeclaredTopicDraft = {};
  fillDossier(sample.dossier);
  latestSolutionProfile = null;
  sampleSources = sample.sources.map((source) => ({
    ...source,
    mimeType: source.path.endsWith(".json") ? "application/json" : source.path.endsWith(".js") ? "application/javascript" : "text/markdown",
    encoding: "utf8"
  }));
  preparedSources = null; activeRunId = null;
  latestDiscoveryContext = null;
  for (const id of ["request-retrieval-plan", "execute-local-reread", "intake-enrichment-choice"]) $(id).classList.add("hidden");
  $("assess-button").disabled = true; setIntakeFlow("UPLOAD");
  intakeApprovalStarted = false;
  ++handoffReadId;
  documentationHandoff = null;
  documentationHandoffSource = undefined;
  handoffDraftControls.clear();
  renderDeclaredTopics();
  $("documentation-handoff-file").value = "";
  $("documentation-handoff-status").textContent = "No handoff selected.";
  renderDocumentationHandoff();
  $("source-folder").value = "";
  $("source-files").value = "";
  scopeExclusionDrafts.clear();
  $("repository-scope-exclusions").value = "";
  $("repository-scope-reviewed").checked = false;
  previewSelectedSources();
  $("folder-summary").textContent = `${sample.sources.length} controlled sample evidence files loaded`;
  $("file-summary").textContent = "No individual files selected";
  $("discovery-status").textContent = "Controlled sample loaded. Discover case information to run the same source-first AI workflow.";
}

function setProgress(title, detail) {
  $("progress-title").textContent = title;
  $("progress-detail").textContent = detail;
}

function progressText(run) {
  const domain = Object.entries(run.domainProgress ?? {}).find(([, value]) => value.status === "RUNNING")?.[0];
  if (domain) return `Assessing governance domain ${domain}.`;
  return {
    PREFLIGHT: "Screening sources and creating redacted evidence packets.",
    INTAKE_CONFIRMED: "Preparing verified solution understanding.",
    COGNITIVE_EXECUTION_QUEUED: "Waiting for an available cognitive execution worker.",
    COGNITIVE_EXECUTION_STARTING: "Starting the claimed cognitive execution attempt.",
    SOLUTION_UNDERSTANDING: "Building and independently verifying solution understanding.",
    PACKET_ROUTING: "Routing redacted evidence to governance domains.",
    DOMAIN_ASSESSMENT: "Assessing A–F governance evidence.",
    EVIDENCE_VERIFICATION: "Independently verifying candidate claims.",
    CONTROLLED_SYNTHESIS: "Writing a summary from locked findings only.",
    FINAL_FACT_CHECK: run.stepLedger?.records?.some(({ step, status }) => step === "FINAL_FACT_CHECK" && status === "SKIPPED")
      ? "No generated narrative was eligible for fact-checking." : "Fact-checking the decision-ready narrative.",
    COMPLETED: "Assessment result available. See the report for coverage and verification status."
  }[run.stage] ?? "Processing the evidence-gated assessment.";
}

async function postJson(path, body = undefined, retried = false) {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const value = await response.json();
  if (!retried && response.status === 401 && value.failureCode === "WRITE_ACCESS_REQUIRED" && await ensureWriteAccess()) {
    return postJson(path, body, true);
  }
  if (!response.ok) throw new Error(requestFailureMessage(value, response.status));
  return value;
}

function requestFailureMessage(value, httpStatus) {
  const admissionRejection = describeAnalysisAdmissionRejection(value, httpStatus);
  if (admissionRejection) return admissionRejection;
  const message = value.detail || value.error || "Cognitive assessment failed";
  const code = value.failureCode ? ` (${label(value.failureCode)})` : "";
  const readiness = value.readiness ?? (value.failureCode === "MODEL_ROUTE_UNAVAILABLE" ? modelReadiness : null);
  if (!readiness || readiness.status === "READY") return `${message}${code}`;
  const issues = (readiness.issueCodes ?? []).map(label).join(", ");
  return `${message}${code} Model readiness: ${label(readiness.status)}${issues ? ` (${issues})` : ""}.`;
}

async function waitForRun(runId) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const response = await fetch(`/api/v2/runs/${encodeURIComponent(runId)}`);
    const run = await response.json();
    if (runId !== activeRunId) return;
    if (!response.ok) throw new Error(run.detail || run.error || "Cognitive run status is unavailable");
    setProgress("Evidence-gated AI analysis", progressText(run));
    if (run.status === "COMPLETED") return run;
    if (["FAILED", "PURGED", "CANCELLED", "INTERRUPTED", "RECOVERY_REQUIRES_REUPLOAD"].includes(run.status)) throw new Error(`${run.error || "Cognitive analysis did not complete."}${run.failureCode ? ` (${label(run.failureCode)})` : ""}`);
    await new Promise((resolve) => window.setTimeout(resolve, 1200));
  }
  throw new Error("Cognitive analysis exceeded the browser waiting limit. The server may still be processing the run.");
}

function intakeApprovalRequest() {
  const dossier = dossierFromForm();
  return { dossier, resolutions: intakeResolutions(dossier), documentationEdits: documentationEdits() };
}

async function approveContent(event) {
  event.preventDefault();
  if (!activeRunId || approvedIntakeRevision || $("assess-button").disabled) return;
  const runId = activeRunId;
  const sourceHash = latestDiscoveryContext.sourceIngestion.manifestHash;
  $("error").classList.add("hidden");
  $("assess-button").disabled = true;
  try {
    const input = intakeApprovalRequest();
    for (const id of ["name", "owner"]) $(id).removeAttribute("aria-invalid");
    const missing = missingAnalysisFields(input.dossier);
    if (missing.length) {
      for (const field of missing) $(field.uiControlId)?.setAttribute("aria-invalid", "true");
      const first = $(missing[0].uiControlId);
      first?.focus(); first?.scrollIntoView({ behavior: "smooth", block: "center" });
      throw new Error(`Complete the two required Intake fields before analysis: ${missing.map((field) => label(field.id)).join(", ")}.`);
    }
    if (!await requestIntakeApproval(input.resolutions)) return;
    if (runId !== activeRunId || JSON.stringify(input) !== JSON.stringify(intakeApprovalRequest())) throw new Error("Intake or the source selection changed. Review and approve the current draft.");
    intakeApprovalStarted = true;
    const confirmed = await postJson(`/api/v2/runs/${encodeURIComponent(runId)}/confirm`, {
      ...input,
      ...(lastApprovedSnapshotHash ? { priorRevisionRef: lastApprovedSnapshotHash } : {}),
      expectedAcquisitionManifestHash: sourceHash,
      approval: { confirmed: true }
    });
    if (runId !== activeRunId) return;
    if (JSON.stringify(input) !== JSON.stringify(intakeApprovalRequest())) {
      intakeApprovalStarted = false;
      lastApprovedSnapshotHash = confirmed.approvedIntake.snapshotHash;
      throw new Error("The draft changed during approval. Review and select Approve content again.");
    }
    approvedIntakeRevision = { runId, snapshotHash: confirmed.approvedIntake.snapshotHash };
    lastApprovedSnapshotHash = confirmed.approvedIntake.snapshotHash;
    const assessmentFiles = describeAssessmentBoundFiles(confirmed.acquisitionStageCounts?.assessmentBoundFiles);
    $("intake-approval-status").textContent = `Content approved (revision ${confirmed.approvedIntake.revision}). ${assessmentFiles} ${reviewedBudgets ? "Review the analysis budget when ready." : "Select Start analysis when ready."}`;
    $("start-analysis-button").disabled = false;
    $("intake-enrichment-choice").classList.add("hidden");
    updateAcquisitionActions();
  } catch (error) {
    intakeApprovalStarted = false;
    $("error").textContent = error.message;
    $("error").classList.remove("hidden");
  } finally {
    $("assess-button").disabled = Boolean(approvedIntakeRevision) || !activeRunId || !latestDiscoveryContext?.sourceIngestion?.parsedCount;
  }
}

const budgetScenarioNames = { NONE: "No extra attempts", HALF: "Half of extra attempts", MAXIMUM: "Maximum extra attempts" };

function displayBudgetValue(metric, value) {
  return metric === "elapsedMs" ? `${Math.ceil(value / 1_000).toLocaleString()} s` : value.toLocaleString();
}

function requestBudgetChoice(preview) {
  const dialog = $("budget-review-dialog");
  const options = $("budget-review-option");
  const eligible = preview.scenarios.filter(({ offeredLimits }) => offeredLimits);
  const recommended = eligible.findLast(({ status }) => status === "FITS_DEFAULT") ?? eligible[0] ?? preview.scenarios[0];
  options.replaceChildren(...preview.scenarios.map(({ id, extraAttempts }) => {
    const option = el("option", "", `${budgetScenarioNames[id]} (${extraAttempts})`);
    option.value = id;
    return option;
  }));
  options.value = recommended.id;
  const outcome = (scenario) => ({ FITS_DEFAULT: "Fits default caps", HIGHER_BUDGET_REQUIRED: "Higher caps available", BLOCKED: "Unavailable" })[scenario.status];
  const scenarioList = el("ul", "compact-list");
  for (const scenario of preview.scenarios) {
    const { calls, tokens, elapsedMs } = scenario.required.run;
    scenarioList.append(el("li", "", `${budgetScenarioNames[scenario.id]} · ${calls.toLocaleString()} calls · ${tokens.toLocaleString()} reserved tokens · ${displayBudgetValue("elapsedMs", elapsedMs)} estimated · ${outcome(scenario)}`));
  }
  $("budget-review-scenarios").replaceChildren(scenarioList);
  const domainWork = renderBudgetDomainWork(el, preview.domainWork);
  $("budget-review-domain-work").replaceChildren(...(domainWork ? [domainWork] : []));
  function showOption() {
    const scenario = preview.scenarios.find(({ id }) => id === options.value);
    const message = [outcome(scenario), `${preview.plannedBatchCount} planned batches and up to ${preview.claimBound} claim checks. Elapsed time and response-dependent requests are estimates.`];
    if (scenario.extraAttempts < preview.scenarios.at(-1).extraAttempts) message.push("This choice limits recovery attempts. Work left open will be reported as incomplete.");
    if (preview.unboundItemCount) message.push(`${preview.unboundItemCount} items lack a local evidence binding.`);
    for (const { domain, reason, itemCount } of preview.batchesBlocked) message.push(`Domain ${domain}, ${itemCount} items · ${label(reason)}`);
    $("budget-review-status").textContent = message.join(" · ");
    const wrap = el("div", "report-table-scroll");
    const table = el("table", "report-table");
    const head = el("thead");
    const header = el("tr");
    for (const title of ["Scope", "Calls", "Reserved tokens", "Estimated time"]) {
      const cell = el("th", "", title);
      cell.scope = "col";
      header.append(cell);
    }
    head.append(header);
    const body = el("tbody");
    const capSelection = scenario.offeredLimits ?? preview.limits.maxima;
    for (const [scope, need] of [["Run", scenario.required.run], ...Object.entries(scenario.required.stages)]) {
      const caps = scope === "Run" ? preview.limits.defaults.run : preview.limits.defaults.stages[scope];
      const offered = scope === "Run" ? capSelection.run : capSelection.stages[scope];
      const row = el("tr");
      row.append(el("td", "", label(scope)));
      for (const metric of ["calls", "tokens", "elapsedMs"]) {
        const selected = offered[metric] === caps[metric] ? "" : ` · ${scenario.offeredLimits ? "offered" : "maximum"} ${displayBudgetValue(metric, offered[metric])}`;
        row.append(el("td", "", `${displayBudgetValue(metric, need[metric])} / ${displayBudgetValue(metric, caps[metric])}${selected}`));
      }
      body.append(row);
    }
    table.append(head, body);
    wrap.append(table);
    const shortfalls = el("ul", "compact-list");
    for (const { scope, metric, required, limit } of scenario.defaultShortfalls) {
      const name = { calls: "calls", tokens: "reserved tokens", elapsedMs: "estimated time" }[metric];
      shortfalls.append(el("li", "", `${label(scope)} needs ${displayBudgetValue(metric, required)} ${name} · default cap ${displayBudgetValue(metric, limit)}`));
    }
    $("budget-review-details").replaceChildren(el("p", "field-hint", "Each cell shows estimated need / default cap."), wrap, shortfalls);
    $("budget-review-continue").disabled = !scenario.offeredLimits;
  }
  options.onchange = showOption;
  showOption();
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => {
    resolve(dialog.returnValue === "continue" ? { expectedBudgetPreviewHash: preview.previewHash, budgetScenarioId: options.value } : dialog.returnValue);
  }, { once: true }));
}

async function runAssessment() {
  if (!approvedIntakeRevision || $("start-analysis-button").disabled) return;
  const { runId, snapshotHash } = approvedIntakeRevision;
  $("error").classList.add("hidden");
  $("start-analysis-button").disabled = true;
  $("progress").classList.remove("hidden");
  setProgress("Checking whether analysis can start", "Checking the approved Intake revision and evidence.");
  try {
    const currentRunResponse = await fetch(`/api/v2/runs/${encodeURIComponent(runId)}`);
    const currentRun = await currentRunResponse.json();
    if (runId !== activeRunId) return;
    if (!currentRunResponse.ok) throw new Error(requestFailureMessage(currentRun));
    if (currentRun.status === "RECOVERY_REQUIRES_REUPLOAD" || currentRun.recovery?.requiresReupload) {
      throw new Error(currentRun.error || "Raw evidence is unavailable after recovery. Re-upload source material to create a new Intake draft.");
    }
    if (approvedIntakeRevision?.snapshotHash !== snapshotHash || currentRun.approvedIntake?.snapshotHash !== snapshotHash) throw new Error("The approved Intake revision is no longer current.");
    if (currentRun.status !== "COMPLETED") {
      if (!["QUEUED", "RUNNING"].includes(currentRun.status)) {
        let selection = {};
        if (reviewedBudgets) {
          const preview = await postJson(`/api/v2/runs/${encodeURIComponent(runId)}/budget-review`, { expectedSnapshotHash: snapshotHash });
          if (runId !== activeRunId || approvedIntakeRevision?.snapshotHash !== snapshotHash) return;
          selection = await requestBudgetChoice(preview);
          if (selection === "edit") {
            clearIntakeApproval();
            $("assess-button").disabled = !latestDiscoveryContext?.sourceIngestion?.parsedCount;
            $("source-intake").scrollIntoView({ behavior: "smooth" });
            return;
          }
          if (!selection || typeof selection !== "object" || runId !== activeRunId || approvedIntakeRevision?.snapshotHash !== snapshotHash) return;
        }
        await postJson(`/api/v2/runs/${encodeURIComponent(runId)}/execute`, { expectedSnapshotHash: snapshotHash, ...selection });
        if (runId !== activeRunId) return;
      }
      setIntakeFlow("ASSESSMENT");
      await waitForRun(runId);
    }
    if (runId !== activeRunId) return;
    const response = await fetch(`/api/v2/runs/${encodeURIComponent(runId)}/result`);
    const body = await response.json();
    if (runId !== activeRunId) return;
    if (!response.ok) throw new Error(body.detail || body.error || "Cognitive result is unavailable");
    renderPackage(body);
    setIntakeFlow(null);
    if (activeRunId === runId) {
      activeRunId = null;
      clearIntakeApproval({ resetHistory: true });
    }
  } catch (error) {
    if (runId === activeRunId) { $("error").textContent = error.message; $("error").classList.remove("hidden"); }
  } finally {
    if (!activeRunId || runId === activeRunId) $("progress").classList.add("hidden");
    $("start-analysis-button").disabled = !approvedIntakeRevision;
    updateDocumentationHandoffAction();
  }
}

function download(content, type, suffix) {
  if (!lastPackage) return;
  const blob = new Blob([content], { type }); const url = URL.createObjectURL(blob); const link = document.createElement("a");
  const solutionName = lastPackage.solution.name ?? lastPackage.solution.declared?.name ?? lastPackage.solution.intendedPurpose ?? lastPackage.solution.declared?.intendedPurpose ?? "ai-governance";
  const base = solutionName.slice(0, 42).replace(/\W+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "ai-governance";
  link.href = url; link.download = `${base}-${suffix}`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
}

function downloadPackage() { download(JSON.stringify(lastPackage, null, 2), "application/json", "readiness.json"); }
function downloadHtml() { download(standaloneReportHtml(lastPackage), "text/html;charset=utf-8", "assurance-summary.html"); }
function printReport() {
  if (!lastPackage) return;
  const previousTitle = document.title;
  const name = lastPackage.assessmentIntake?.identity?.name ?? lastPackage.solution?.name ?? "AI solution";
  document.title = `${name} — Assurance Summary`;
  window.addEventListener("afterprint", () => { document.title = previousTitle; }, { once: true });
  window.print();
}

stageOptions();
function renderKnowledgeDiagnostics(kb, diagnostics) {
  const status = diagnostics?.status ?? "UNKNOWN";
  $("knowledge-status").textContent = `${kb.playbookStatus === "APPROVED" && kb.assessmentObjectsStatus === "NOT_PUBLISHED" ? "Playbook approved · objects unpublished" : (kb.releaseStatus ?? "UNSPECIFIED")} · ${kb.source} · ${status} · ${kb.version}`;
  const content = $("knowledge-diagnostics-content"); content.replaceChildren();
  const summary = el("div", "knowledge-diagnostics-summary");
  summary.append(el("strong", "", `${kb.source} connection: ${status}`), el("span", "", `${diagnostics?.errorCount ?? 0} error(s) · ${diagnostics?.warningCount ?? 0} warning(s) · manifest ${String(kb.manifestHash ?? "not available").slice(0, 12)}`));
  content.append(summary);
  const issues = diagnostics?.issues ?? [];
  if (!issues.length) content.append(el("p", "", "All configured reference and hash checks passed."));
  else {
    const list = el("ul", "knowledge-diagnostics-issues");
    for (const issue of issues.slice(0, 8)) list.append(el("li", "", `${issue.severity}: ${issue.message}`));
    content.append(list);
  }
  content.append(el("p", "knowledge-diagnostics-note", "The runtime fetches the manifest and referenced JSON documents at startup, verifies configured SHA-256 hashes, validates cross-document IDs, and fails closed on integrity errors. The approved Playbook is loaded; capability and anti-pattern Knowledge Base objects remain the unpublished gap."));
}

Promise.all([
  fetch("/api/knowledge").then((response) => response.json()),
  fetch("/api/config").then((response) => response.json()).catch(() => ({ assuranceSummaryEnabled: true })),
  fetch("/api/knowledge/diagnostics").then((response) => response.json()).catch(() => ({ status: "UNKNOWN", issues: [] })),
  fetch("/api/intake-questionnaire").then((response) => response.json()).catch(() => ({ version: "unavailable", sections: [], questions: [] })),
  fetch("/api/intake-field-registry").then((response) => {
    if (!response.ok) throw new Error("Intake field registry is unavailable");
    return response.json();
  }),
  fetch("/api/v2/models").then((response) => response.ok ? response.json() : { profiles: [] }).catch(() => ({ profiles: [] })),
  fetch("/api/v2/session").then((response) => response.ok ? response.json() : { writeAccess: "OPEN", unlocked: true }).catch(() => ({ writeAccess: "OPEN", unlocked: true }))
]).then(([kb, config, diagnostics, questionnaire, registry, models, session]) => {
  renderKnowledgeDiagnostics(kb, diagnostics);
  summaryEnabled = config.assuranceSummaryEnabled !== false;
  reviewedBudgets = config.reviewedBudgets === true;
  if (reviewedBudgets) $("start-analysis-button").textContent = "Review analysis budget";
  writeAccess = session.writeAccess === "REQUIRED" || config.writeAccess === "REQUIRED" ? "REQUIRED" : "OPEN";
  writeUnlocked = writeAccess === "OPEN" || session.unlocked === true;
  intakeQuestionnaire = questionnaire;
  intakeFieldRegistry = registry;
  modelReadiness = models.readiness ?? modelReadiness;
  retrievalPlanningProviders = [...new Set((models.profiles ?? []).filter((profile) => profile.stage === "RETRIEVAL_PLANNING" && profile.credentialAvailable).map((profile) => profile.provider))];
  proposalProviders = [...new Set((models.profiles ?? []).filter((profile) => profile.stage === "SOLUTION_UNDERSTANDING" && profile.credentialAvailable).map((profile) => profile.provider))];
  INTAKE_CONTROL_FIELDS = Object.freeze(Object.fromEntries(registry.fields.filter((field) => field.uiControlId).map((field) => {
    if (!$(field.uiControlId)) throw new Error(`Registered Intake control is missing: ${field.uiControlId}`);
    return [field.uiControlId, field.id];
  })));
  renderQuestionnaire();
}).catch(() => { $("knowledge-status").textContent = "Knowledge unavailable"; $("knowledge-diagnostics-content").textContent = "Knowledge connection diagnostics are unavailable."; });
$("sample-button").addEventListener("click", loadSample); $("discover-button").addEventListener("click", discoverCaseInformation); $("request-retrieval-plan").addEventListener("click", requestRetrievalPlan); $("execute-local-reread").addEventListener("click", executeLocalReread); $("request-ai-proposals").addEventListener("click", requestAiProposals); $("skip-ai-proposals").addEventListener("click", skipAiProposals); $("dossier-form").addEventListener("submit", approveContent);
$("start-analysis-button").addEventListener("click", runAssessment);
$("documentation-handoff-file").addEventListener("change", reviewDocumentationHandoff);
renderDeclaredTopics();
function invalidateApprovedDraftOnEdit() {
  if (!approvedIntakeRevision) return;
  clearIntakeApproval();
  intakeApprovalStarted = false;
  $("assess-button").disabled = !activeRunId || !latestDiscoveryContext?.sourceIngestion?.parsedCount;
  $("intake-approval-status").textContent = "Content edited. Select Approve content to approve the updated revision before starting analysis.";
}

$("dossier-form").addEventListener("focusin", (event) => {
  if ((event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) && isNoInformationOffered(event.target.value)) {
    event.target.select();
  }
});
$("dossier-form").addEventListener("change", invalidateApprovedDraftOnEdit);
$("dossier-form").addEventListener("input", (event) => {
  invalidateApprovedDraftOnEdit();
  const controlId = event.target.id || event.target.closest("#data-categories")?.id;
  const field = INTAKE_CONTROL_FIELDS[controlId];
  if (field && latestSolutionProfile) {
    if (isNoInformationOffered(event.target.value)) noInformationOfferedFields.add(field);
    else noInformationOfferedFields.delete(field);
    const acceptedAcquired = acceptedAcquiredCandidateByField.get(field);
    const currentValue = dossierPathValue(dossierFromForm(), field);
    if (acceptedAcquired && !sameIntakeValue(acceptedAcquired.sanitizedCandidate, currentValue)) {
      acceptedAcquiredCandidateByField.delete(field);
      editedAcquiredCandidateByField.set(field, acceptedAcquired);
    }
    if (acceptedAcquiredCandidateByField.has(field) || noInformationOfferedFields.has(field) || intakeControlValue(controlId) === intakeControlBaseline.get(controlId)) editedIntakeFields.delete(field);
    else editedIntakeFields.add(field);
    renderIntakeWorkspace(latestSolutionProfile, latestDiscoveryRecheck);
  }
});
$("summary-tab").addEventListener("click", () => selectView("summary")); $("workspace-tab").addEventListener("click", () => selectView("workspace"));
$("print-button").addEventListener("click", printReport); $("html-button").addEventListener("click", downloadHtml); $("download-button").addEventListener("click", downloadPackage);
function invalidateRepositoryReview(previewOptions) {
  discoveryAttempt++;
  clearIntakeApproval({ resetHistory: true });
  sampleSources = []; preparedSources = null; activeRunId = null; latestDiscoveryContext = null; latestDeclaredTopicDraft = {}; intakeApprovalStarted = false;
  latestSolutionProfile = null;
  latestDiscoveryRecheck = null;
  for (const id of ["request-retrieval-plan", "execute-local-reread", "intake-enrichment-choice", "discovery-results"]) $(id).classList.add("hidden");
  $("repository-scope-reviewed").checked = false;
  $("progress").classList.add("hidden");
  $("assess-button").disabled = true; setIntakeFlow("UPLOAD");
  updateDocumentationHandoffAction();
  previewSelectedSources(previewOptions);
}
for (const [control, summary, kind] of [["source-files", "file-summary", "individual"], ["source-folder", "folder-summary", "folder"]]) {
  $(control).addEventListener("change", () => {
    if (control === "source-folder" || !($("source-folder").files.length + $("source-files").files.length)) {
      $("repository-scope-exclusions").value = "";
      scopeExclusionDrafts.clear();
    } else {
      const selected = new Set([...$("source-folder").files, ...$("source-files").files]);
      for (const file of scopeExclusionDrafts.keys()) if (!selected.has(file)) scopeExclusionDrafts.delete(file);
    }
    $(summary).textContent = `${$(control).files.length} ${kind} file(s) selected`;
    invalidateRepositoryReview();
  });
}
$("repository-scope-exclusions").addEventListener("input", () => invalidateRepositoryReview());
$("repository-scope-reviewed").addEventListener("change", () => {
  if (!$("repository-scope-reviewed").checked) invalidateRepositoryReview();
});
document.addEventListener("click", async (event) => {
  if (writeAccess !== "REQUIRED" || writeUnlocked || resumingGuardedClick) return;
  if (!isGuardedWriteTarget(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  const resume = event.target.closest("input, textarea, select, button, label.upload-box, a.brand-link");
  if (await ensureWriteAccess() && resume) {
    resumingGuardedClick = true;
    resume.click();
    resumingGuardedClick = false;
  }
}, true);
document.addEventListener("focusin", async (event) => {
  if (writeAccess !== "REQUIRED" || writeUnlocked) return;
  if (event.target.matches?.('input[type="file"]')) return;
  if (!isGuardedWriteTarget(event.target)) return;
  event.target.blur();
  if (await ensureWriteAccess()) event.target.focus();
}, true);
document.addEventListener("keydown", async (event) => {
  if (writeAccess !== "REQUIRED" || writeUnlocked) return;
  if (!isGuardedWriteTarget(event.target)) return;
  event.preventDefault();
  await ensureWriteAccess();
}, true);
