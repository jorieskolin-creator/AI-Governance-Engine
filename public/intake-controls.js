const exclusiveQuestionChoices = new Set(["UNKNOWN", "NONE_OF_THE_ABOVE"]);

const intakeFieldLabels = Object.freeze({
  name: "Solution name", intendedPurpose: "Intended purpose", accountableOwner: "Accountable owner",
  currentStage: "Current lifecycle stage", targetStage: "Target lifecycle stage",
  users: "Users and affected groups", roles: "Regulatory roles"
});

export function intakeFieldLabel(fieldId) {
  return intakeFieldLabels[fieldId] ?? String(fieldId ?? "").split(".").filter((part) => part !== "intakeAnswers")
    .map((part) => part.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase().replace(/^./, (letter) => letter.toUpperCase()))
    .join(" — ");
}

export function intakeSourceReferences(fact, fieldId, { citations, candidate, sources }) {
  const localByUnit = new Map((candidate?.sourceRefs ?? []).map(({ sourceUnitId, sourceId }) => [sourceUnitId, sources.get(sourceId)]));
  const refs = (fact?.sourceUnitIds ?? []).map((id) => {
    const citation = citations.get(id);
    const path = localByUnit.get(id)?.path;
    return citation ? `${citation.path} · ${citation.locator}` : path ? `${path} (local Intake)` : null;
  });
  if (refs.length) {
    const unavailable = refs.filter((ref) => !ref).length;
    return [...new Set(refs.filter(Boolean)), ...(unavailable ? [`${unavailable} cited source unit(s) with file details unavailable`] : [])].join("; ");
  }
  return `No submitted source established ${intakeFieldLabel(fieldId).toLowerCase()}.`;
}

const availableCount = (value) => Number.isSafeInteger(value) && value >= 0;

export function describeAssessmentBoundFiles(value) {
  if (!availableCount(value)) return "File count for confirmed assessment packets unavailable.";
  return `${value} ${value === 1 ? "file has" : "files have"} eligible evidence in confirmed assessment packets.`;
}

export function renderIntakeAcquisitionSummary(root, el, { ingestion, diagnostics, screeningCount, stageCounts }) {
  const counts = diagnostics?.counts;
  const parsed = stageCounts?.parsedFiles ?? counts?.PARSED ?? ingestion?.parsedCount;
  const heading = el("div", "discovery-heading");
  heading.append(el("strong", "", "Detected Assessment Intake draft"),
    el("span", "", `${parsed == null ? "Parsed file count unavailable" : `${parsed} files parsed`} · ${screeningCount} local screening indicator(s)`));
  root.append(heading);
  if (!counts) return;

  const items = ingestion?.items;
  const card = el("div", "discovery-fact");
  const intakeQualified = stageCounts?.intakeQualifiedFiles;
  const proposalEligible = stageCounts?.proposalEligibleFiles;
  card.append(el("strong", "", "Evidence acquisition diagnostics"),
    el("span", "", `${counts.SELECTED} files inventoried · ${stageCounts?.extractedFiles ?? counts.CONTENT_EXTRACTED} with extracted text · ${stageCounts?.intakeContributingFiles ?? counts.INTAKE_USEFUL} contributed local Intake evidence · ${counts.PRIVACY_BLOCKED} blocked by privacy screening`),
    el("small", "", [availableCount(intakeQualified) ? `${intakeQualified} qualified for local Intake search` : "Intake-qualified file count unavailable",
      availableCount(proposalEligible) ? `${proposalEligible} supplied controlled facts eligible for optional proposals` : "Proposal-eligible file count unavailable"].join(" · ")),
    el("small", "", "The file count for confirmed assessment packets appears after Intake approval."),
    el("small", "", `${diagnostics.sourceSilence.count} files had extracted text but contributed no local Intake evidence and had no reported technical loss or privacy block. This does not establish that the information is absent.`));
  if (Array.isArray(items)) {
    const excluded = items.filter(({ disposition }) => disposition === "EXCLUDED_BY_SCOPE").length;
    const skipped = items.filter(({ disposition }) => disposition === "KNOWN_IRRELEVANT").length;
    const unsupported = items.filter(({ disposition, reasonCode }) => disposition === "UNSUPPORTED_BINARY" && reasonCode === "UNSUPPORTED_BINARY_FORMAT").length;
    card.append(el("small", "", `${excluded} excluded by the user · ${skipped} skipped by acquisition policy · ${unsupported} skipped as unsupported binary formats.`));
  }
  const loss = diagnostics.technicalLoss;
  card.append(el("small", "", `Technical loss: ${loss.partialSourceCount} partially extracted · ${loss.unavailableSourceCount} unavailable. Review source exceptions before adding or reselecting files.`));
  root.append(card);
}

const projectRootReviewMessages = {
  MULTIPLE_PROJECT_ROOTS: "Project manifests were found in more than one folder.",
  MULTIPLE_PROJECT_MANIFESTS: "Multiple project manifests were found in one folder.",
  MULTIPLE_ROOT_READMES: "More than one README was submitted at the selection root.",
  ROOT_README_AND_NESTED_PROJECT: "The selection contains a README at the root and a project manifest in a nested folder.",
  ROOT_SUBJECT_MISMATCH: "The root README and project manifest identify different solutions.",
  MULTIPLE_STANDALONE_SUBJECTS: "The Word briefs identify more than one solution."
};

export function renderProjectRootReview(root, el, review) {
  const reason = review?.reasonCode;
  if (!Object.hasOwn(projectRootReviewMessages, reason)) return;
  const card = el("div", "discovery-fact");
  const action = el("a", "", "Review source selection");
  action.href = "#source-intake";
  const guidance = reason === "MULTIPLE_STANDALONE_SUBJECTS"
    ? "Select the documents for the intended solution and run discovery again, or enter the intended solution details manually in the current Intake."
    : "Select the intended project folder, include relevant standalone documents, and run discovery again. You can also keep this selection and enter the intended solution details manually.";
  card.append(el("strong", "", "Review which solution is in scope"), el("span", "", projectRootReviewMessages[reason]), el("small", "", guidance), action);
  root.append(card);
}

export function renderProposalPreview(el, { packets, proposalRouteAvailable, routeIssues = [], privacyBlocked, eligibleFactCount }) {
  const details = el("details", "discovery-candidate-details");
  const preview = packets.flatMap((packet) => packet.preview ?? []);
  details.append(el("summary", "", `Optional GenAI Intake proposal preview · ${preview.length} summary excerpts`),
    el("p", "field-hint", "This preview shows up to 280 characters per summary. It is not the approved assessment scope, a record of what was sent, or evidence that a criterion was assessed."),
    el("p", "field-hint", "If you explicitly request proposals, the Engine can use a subset of the safe summaries and any eligible controlled facts you select. Raw documents, code, table values and image pixels remain local."));
  if (privacyBlocked) details.append(el("p", "field-hint", "Privacy screening blocked optional GenAI proposals for this run."));
  else if (!proposalRouteAvailable) details.append(el("p", "field-hint", `GenAI proposal route unavailable: no configured Solution Understanding model route has an available credential${routeIssues.length ? ` (${routeIssues.join(", ")})` : ""}.`));
  if (eligibleFactCount != null) details.append(el("p", "field-hint", `${eligibleFactCount} controlled Intake facts eligible to select for optional proposal consent.`));
  const list = el("ul", "discovery-candidates");
  for (const unit of preview) list.append(el("li", "", `${unit.path} · ${unit.locator}: ${unit.excerpt}`));
  details.append(list);
  return details;
}

const admissionStages = {
  RUN: "Whole run", SOLUTION_UNDERSTANDING: "Solution understanding", DOMAIN_ASSESSMENT: "Domain assessment",
  VERIFICATION: "Independent verification", ADJUDICATION: "Adjudication", SYNTHESIS: "Synthesis", FACT_CHECK: "Final fact check"
};
const admissionMetrics = {
  CALLS: "calls", PROTECTED_REVIEW_CALLS: "calls reserved for independent review",
  SINGLE_REQUEST_RESERVED_TOKENS: "reserved tokens for the opening request",
  PRIMARY_DOMAIN_RESERVED_TOKENS: "reserved tokens for primary domain batches",
  OPENING_AND_PROTECTED_REVIEW_TOKENS: "reserved tokens for the opening request and independent review",
  OPENING_DOMAIN_AND_PROTECTED_REVIEW_TOKENS: "reserved tokens for the opening request, primary domain batches, and independent review"
};
const blockedBatchReasons = {
  DOMAIN_INDEPENDENT_ROUTE_UNAVAILABLE: "At least one batch has no approved route with independent verification.",
  DOMAIN_BATCH_COMPLEXITY_LIMIT: "At least one batch exceeds the work-item complexity limit.",
  DOMAIN_REQUEST_TOO_LARGE: "At least one batch exceeds the request-size limit."
};

function domainInputTargetSentence(adaptiveDomain) {
  if (!adaptiveDomain?.blockedPlanReasons?.includes("DOMAIN_INPUT_TARGET_EXCEEDED")) return "";
  const measured = adaptiveDomain.p95InputTokens;
  const target = adaptiveDomain.inputTarget;
  const measuredText = Number.isSafeInteger(measured) && Number.isSafeInteger(target) && measured > target
    ? `Domain request p95 is ${measured} estimated input tokens, above the ${target} target.`
    : "The domain request p95 exceeds the input target.";
  return `${measuredText} Raising call, token, or time caps does not clear this block.`;
}

export function describeAnalysisAdmissionRejection(value, httpStatus) {
  if (httpStatus !== 409 || value?.failureCode !== "COGNITIVE_PLAN_INFEASIBLE") return null;
  const details = new Set();
  const feasibility = value.feasibility;
  if (feasibility?.status === "DOES_NOT_FIT") {
    for (const violation of Array.isArray(feasibility.violations) ? feasibility.violations : []) {
      const { stage, metric, required, limit } = violation ?? {};
      if (typeof stage !== "string" || !Object.hasOwn(admissionStages, stage) ||
        !Number.isSafeInteger(required) || !Number.isSafeInteger(limit) || limit < 0 || required <= limit) continue;
      const label = admissionStages[stage];
      if (metric === "PROTECTED_REVIEW_TOKENS" && limit === 0) {
        // This is a presence check, not a one-token estimate of verification work.
        details.add(`${label}: no tokens are reserved for independent review.`);
      } else if (typeof metric === "string" && Object.hasOwn(admissionMetrics, metric)) {
        details.add(`${label}: the admission check requires capacity for at least ${required} ${admissionMetrics[metric]}; limit ${limit}.`);
        if (stage === "RUN" && metric === "CALLS") {
          const primary = feasibility.minimumCalls?.RUN;
          if (Number.isSafeInteger(primary) && primary > 0 && primary < required) {
            details.add(`The modeled primary plan lists ${primary} calls on its own. The admission requirement also protects capacity for independent review.`);
          }
        }
      }
    }
    const reasons = feasibility.adaptiveDomain?.blockedPlanReasons;
    for (const reason of Array.isArray(reasons) ? reasons : []) {
      if (typeof reason === "string" && Object.hasOwn(blockedBatchReasons, reason)) details.add(blockedBatchReasons[reason]);
    }
    const inputTarget = domainInputTargetSentence(feasibility.adaptiveDomain);
    if (inputTarget) details.add(inputTarget);
  }
  return [
    "Analysis was not queued. This request did not send assessment evidence to providers or produce a readiness recommendation.",
    ...(details.size ? details : ["The current assessment plan did not pass the admission check."]),
    "Your approved Intake and reviewed evidence scope are unchanged. Keep relevant evidence in scope and ask the assessment owner to review the plan before retrying."
  ].join(" ");
}

export function applyQuestionCheckboxChoice(changed, choices) {
  if (!changed.checked) return;
  for (const choice of choices) {
    if (choice !== changed && (exclusiveQuestionChoices.has(changed.value) || exclusiveQuestionChoices.has(choice.value))) {
      choice.checked = false;
    }
  }
}
