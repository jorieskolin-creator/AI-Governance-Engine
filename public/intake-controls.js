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

export function renderIntakeAcquisitionSummary(root, el, { ingestion, diagnostics, screeningCount }) {
  const counts = diagnostics?.counts;
  const parsed = counts?.PARSED ?? ingestion?.parsedCount;
  const heading = el("div", "discovery-heading");
  heading.append(el("strong", "", "Detected Assessment Intake draft"),
    el("span", "", `${parsed == null ? "Parsed file count unavailable" : `${parsed} files parsed`} · ${screeningCount} local screening indicator(s)`));
  root.append(heading);
  if (!counts) return;

  const items = ingestion?.items;
  const card = el("div", "discovery-fact");
  card.append(el("strong", "", "Evidence acquisition diagnostics"),
    el("span", "", `${counts.SELECTED} files inventoried · ${counts.CONTENT_EXTRACTED} with extracted text · ${counts.INTAKE_USEFUL} contributed local Intake evidence · ${counts.PRIVACY_BLOCKED} blocked by privacy screening`),
    el("small", "", "The total number of files qualified for local Intake search is not reported. Files can qualify without contributing evidence. Assessment criterion coverage is separate and is not shown here."),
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

export function applyQuestionCheckboxChoice(changed, choices) {
  if (!changed.checked) return;
  for (const choice of choices) {
    if (choice !== changed && (exclusiveQuestionChoices.has(changed.value) || exclusiveQuestionChoices.has(choice.value))) {
      choice.checked = false;
    }
  }
}
