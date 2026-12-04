import { sanitizeRestrictedText, sanitizeRestrictedValue } from "./content-policy.js";
import { projectSourceOmissions, SOURCE_OMISSION_DIAGNOSTICS_UNKNOWN } from "./source-omissions.js";

export const REPORT_VERSION = "assurance-report-1.9.0";

const array = (value) => Array.isArray(value) ? value : [];
const label = (value) => String(value ?? "").replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase());
const escapeHtml = (value) => sanitizeRestrictedText(String(value ?? ""))
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function solutionName(pkg) {
  return pkg.assessmentIntake?.identity?.name ?? pkg.solution?.name ?? pkg.solution?.declared?.name ?? "AI solution";
}

function displayValue(value) {
  if (value === true) return "Yes";
  if (value === false) return "No";
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) return "Unknown";
  if (Array.isArray(value)) return value.map((item) => label(item)).join(", ");
  return typeof value === "string" && /^[A-Z][A-Z0-9_]+$/.test(value) ? label(value) : String(value);
}

function publicationLabel(pkg) {
  const gate = pkg.publicationGate ?? pkg.cognitive?.publicationGate ?? pkg.assuranceSummary?.publicationQuality;
  const limits = array(gate?.limitations);
  if (!gate || limits.includes("COGNITIVE_PUBLICATION_GATE_NOT_RUN")) return "Publication check not run.";
  const skipped = pkg.cognitive?.factCheck?.limitation === "NO_ELIGIBLE_NARRATIVE_ITEMS";
  const text = {
    REPORT_READY: skipped ? "Deterministic report available." : "Passed narrative publication checks.",
    REPORT_WITH_LIMITATIONS: "Report returned with publication limitations.",
    REPORT_WITHHELD: "Generated narrative withheld."
  }[gate.status] ?? "Publication status not recorded.";
  return [text, skipped && "Final fact check not run: no generated narrative was eligible for independent checking.",
    limits.includes("NARRATIVE_ITEMS_QUARANTINED") && "Quarantined narrative items are not shown."].filter(Boolean).join(" ");
}

function solutionFactStatus(cognitive) {
  if (!cognitive) return "Not requested in this deterministic assessment.";
  const failed = array(cognitive.coverage?.failedStages);
  const trace = cognitive.modelExecutionTrace;
  if (failed.includes("SOLUTION_FACT_VERIFICATION")) {
    if (array(trace).some(({ schemaName }) => schemaName === "solution_fact_verification")) return "Verification attempt failed.";
    return Array.isArray(trace) ? "Verification did not reach provider transport." : "Verification failed; provider attempt not recorded.";
  }
  if (failed.includes("SOLUTION_FACT_VERIFICATION_INCOMPLETE")) return "Verification returned incomplete or inconsistent results.";
  if (failed.includes("SOLUTION_UNDERSTANDING")) return "Not reached; solution understanding did not complete.";
  const model = cognitive.solutionModel;
  if (!Array.isArray(model?.candidateFacts) || !Array.isArray(model.verifiedFacts)) return "Verification outcome not recorded.";
  const eligible = model.candidateFacts.filter(({ status }) => status === "CANDIDATE").length;
  const verified = model.verifiedFacts.filter(({ status }) => status === "VERIFIED").length;
  if (!eligible) {
    const unresolved = array(model.unresolvedFacts).length;
    return `No eligible solution facts; verification was not attempted.${unresolved ? ` ${unresolved} candidate(s) remained unresolved after local checks.` : ""}`;
  }
  if (verified === eligible) return `${verified} of ${eligible} eligible solution fact(s) independently verified.`;
  return `${verified} of ${eligible} eligible solution fact(s) independently verified; the rest were not accepted.`;
}

function claimVerificationStatus(cognitive, summary) {
  if (!cognitive) return "Not requested in this deterministic assessment.";
  if (!Array.isArray(cognitive.lockedFindings)) return "Finding lock results not recorded.";
  const locked = cognitive.lockedFindings.length;
  if (!locked && cognitive.claimLedger?.length === 0) return "No eligible domain claims reached independent verification.";
  const shown = Array.isArray(summary?.domainSummaries)
    ? new Set(summary.domainSummaries.flatMap(({ verifiedFindingIds }) => array(verifiedFindingIds))).size : null;
  const count = `${locked} locked finding(s) in canonical JSON${shown === null ? "" : `; ${shown} shown in the domain overview`}.`;
  const failed = array(cognitive.coverage?.failedStages).some((stage) => stage.startsWith("CROSS_PROVIDER_VERIFICATION:"));
  if (failed && !locked) return `Independent claim verification did not complete. ${count}`;
  const checks = array(cognitive.verificationRecords);
  if (!locked && checks.length && checks.every(({ verifierProvider }) => verifierProvider === "LOCAL")) {
    return "No domain claims passed local citation checks for independent verification.";
  }
  if (locked && cognitive.coverage?.complete === false) return `Verified work retained in an incomplete assessment. ${count}`;
  if (locked && cognitive.coverage?.complete === true && cognitive.unresolvedClaims?.length === 0) return `Recorded claim verification completed. ${count}`;
  return count;
}

function criterionCoverage(pkg) {
  if (!pkg.cognitive) return "Cognitive criterion coverage not requested.";
  const matrix = pkg.coverageMatrix ?? pkg.cognitive.coverageMatrix;
  if (!Array.isArray(matrix?.entries)) return "Criterion coverage not recorded.";
  const mandatory = matrix.entries.filter(({ mandatory }) => mandatory);
  const machine = mandatory.filter(({ status }) => status !== "HUMAN_INTERPRETATION_REQUIRED");
  const searchScopes = itemSearchScopes(pkg.cognitive);
  const deferred = mandatory.filter(isScopeDeferral).length;
  if (!deferred && machine.length && machine.every(({ domain, objectId, evidenceStatus }) => evidenceStatus === "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING"
    || evidenceStatus === "NO_RELEVANT_EVIDENCE_PACKET"
    || searchScopes.get(itemSearchKey(domain, objectId)) === "NO_RELEVANT_EVIDENCE_PACKET")) {
    return "No eligible evidence was routed for domain assessment. This does not establish absence or a pass.";
  }
  const searchedEmpty = ({ status, evidenceStatus }) => evidenceStatus === "NO_EVIDENCE_FOUND" && (status === "UNKNOWN" || status === "ASSESSED");
  const unknown = mandatory.filter((item) => item.status === "UNKNOWN" || (item.status === "ASSESSED" && item.evidenceStatus === "NO_EVIDENCE_FOUND")).length;
  const failed = mandatory.filter(({ status }) => status === "FAILED").length;
  const humanReview = mandatory.length - machine.length;
  const searched = mandatory.filter(searchedEmpty).length;
  const notes = [
    searched ? `${searched} searched with no retained result` : "",
    deferred ? `${deferred} deferred by approved scope` : ""
  ].filter(Boolean);
  const note = notes.length ? ` (${notes.join("; ")})` : "";
  return `${mandatory.length} mandatory item(s): ${unknown} unknown${note}, ${failed} failed, ${humanReview} require human interpretation. Coverage does not establish assurance.`;
}

const criterionMappings = {
  REQUIREMENT: "requirementIds", CONTROL: "controlIds", ANTIPATTERN: "antiPatternIds",
  ASSESSMENT: "assessmentObjectIds", FINDING: "findingDefinitionIds"
};
const criterionKey = (domain, kind, id) => `${domain}:${kind}:${id}`;
const itemSearchKey = (domain, objectId) => `${domain}:${objectId}`;
const budgetStops = new Set(["COGNITIVE_BUDGET_EXHAUSTED", "COGNITIVE_PROTECTED_HEADROOM", "COGNITIVE_RETRY_ALLOWANCE_EXHAUSTED"]);
const isScopeDeferral = ({ status, evidenceStatus }) => status === "UNKNOWN" && evidenceStatus === "DEFERRED_BY_SCOPE";

function itemSearchScopes(cognitive) {
  return new Map(array(cognitive.coverage?.itemSearchScopes).map(({ domain, objectId, scope }) => [itemSearchKey(domain, objectId), scope]));
}

export function criterionOutcomeRows(pkg) {
  const cognitive = pkg.cognitive;
  if (!cognitive) return [];
  const matrix = pkg.coverageMatrix ?? cognitive.coverageMatrix;
  const searchScopes = itemSearchScopes(cognitive);
  const locked = new Set();
  for (const finding of array(cognitive.lockedFindings)) {
    for (const domain of array(finding.domains)) {
      for (const [kind, field] of Object.entries(criterionMappings)) {
        for (const id of array(finding[field])) locked.add(criterionKey(domain, kind, id));
      }
    }
  }
  return array(matrix?.entries).map((entry) => {
    const { objectId, title, kind, domain, status, evidenceStatus } = entry;
    const scope = searchScopes.get(itemSearchKey(domain, objectId));
    let outcome = "Unknown — outcome not established";
    if (status === "NOT_APPLICABLE") outcome = "Not applicable to the lifecycle scope";
    else if (status === "HUMAN_INTERPRETATION_REQUIRED") outcome = "Human interpretation required";
    else if (status === "FAILED") {
      outcome = budgetStops.has(evidenceStatus) ? "Stopped by a budget limit"
        : evidenceStatus ? "Assessment failed" : "Domain assessment failed — item outcome unavailable";
    } else if (isScopeDeferral(entry)) outcome = "Deferred by approved assessment scope";
    else if (evidenceStatus === "NOT_ATTEMPTED_AFTER_BATCH_FAILURE") outcome = "Not attempted after an earlier batch stopped";
    else if (evidenceStatus === "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING") outcome = "No local evidence binding for this item";
    else if (evidenceStatus === "NO_RELEVANT_EVIDENCE_PACKET" || scope === "NO_RELEVANT_EVIDENCE_PACKET") outcome = "No eligible evidence routed";
    else if (status === "ASSESSED" && evidenceStatus === "CLAIM_PROPOSED") {
      if (locked.has(criterionKey(domain, kind, objectId))) outcome = "Independently verified work recorded";
      else outcome = Array.isArray(cognitive.lockedFindings) ? "Provisional claim — no locked finding" : "Claim proposed — lock outcome not recorded";
    } else if (evidenceStatus === "NO_EVIDENCE_FOUND" && (status === "UNKNOWN" || status === "ASSESSED")) {
      outcome = scope === "BOUNDED_EVIDENCE_BATCH" ? "Searched in a bounded batch — no supported result retained"
        : "No supported result recorded — search not established";
    }
    return { objectId, title, kind, domain, outcome };
  });
}

export function criterionOutcomesMarkup(pkg) {
  const rows = criterionOutcomeRows(pkg);
  if (!rows.length) return "";
  const body = rows.map(({ title, kind, domain, outcome }) => `<tr><td>${escapeHtml(domain)}</td><td>${escapeHtml(title)}<small class="report-trace">${escapeHtml(label(kind))}</small></td><td>${escapeHtml(outcome)}</td></tr>`).join("");
  return `<p class="report-lead">These outcomes describe assessment work. Consult the findings for assurance conclusions. A budget limit can stop a first attempt or a retry.</p><div class="report-table-scroll"><table class="report-table criterion-table"><thead><tr><th scope="col">Domain</th><th scope="col">Criterion</th><th scope="col">Recorded outcome</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

export function assessmentStatusRows(pkg) {
  const { cognitive, assuranceSummary: summary, sourceIngestion: sources } = pkg;
  const omissions = sources?.relevantExclusionCount;
  const sourceStatus = Number.isInteger(omissions) && omissions > 0
    ? `${omissions} source omission(s) flagged for coverage review · ${sources.humanCoverageAcceptance ? "Human coverage decision recorded" : "Review required"}.`
    : sources?.coverageStatus ? `${label(sources.coverageStatus)} · limited to the submitted scope.` : "Source coverage not recorded.";
  const execution = !cognitive ? "Deterministic result returned." : cognitive.coverage?.complete === false
    ? "Cognitive result returned; assessment incomplete." : "Cognitive result returned; see coverage and verification.";
  return [
    ["Execution", execution],
    ["Evidence coverage", criterionCoverage(pkg)],
    ["Source coverage", sourceStatus],
    ["Independent verification", claimVerificationStatus(cognitive, summary)],
    ["Solution fact verification", solutionFactStatus(cognitive)],
    ["Publication", publicationLabel(pkg)],
    ["Readiness recommendation", label(pkg.recommendation?.outcome ?? summary?.decision?.outcome ?? "UNKNOWN")],
    ["Knowledge release", `${label(pkg.knowledge?.releaseStatus ?? "UNSPECIFIED")} · ${pkg.knowledge?.version ?? "Unknown"}`]
  ];
}

export function playbookAvailabilityMessage(pkg) {
  const availability = pkg.assuranceSummary?.actionAvailability;
  if (availability?.status !== "NO_APPROVED_TACTIC_AVAILABLE") return availability?.message ?? "No playbook action was activated.";
  const locked = pkg.cognitive?.lockedFindings;
  if (!pkg.cognitive || locked?.length === 0) return "No locked findings are available to retrieve Playbook tactics.";
  return "No approved Playbook tactic was retrieved for this result.";
}

function shortTrace(item = {}) {
  const values = [...array(item.findingIds), ...array(item.gateIds), ...array(item.controlIds), ...array(item.evidenceIds), ...array(item.ruleIds)];
  if (!values.length) return "Deterministic report rule";
  const visible = values.slice(0, 3);
  return `${visible.join(" · ")}${values.length > 3 ? ` · +${values.length - 3} more in JSON` : ""}`;
}

function status(value) {
  return `<span class="report-status status-${escapeHtml(String(value ?? "unknown").toLowerCase().replaceAll("_", "-"))}">${escapeHtml(label(value ?? "UNKNOWN"))}</span>`;
}

function section(number, eyebrow, title, content) {
  return `<section class="report-section" data-report-section="${escapeHtml(number)}"><header class="report-heading"><p class="report-eyebrow">${escapeHtml(`${number} · ${eyebrow}`)}</p><h2>${escapeHtml(title)}</h2></header>${content}</section>`;
}

function listItems(items, emptyText) {
  if (!items.length) return `<p class="report-empty">${escapeHtml(emptyText)}</p>`;
  return `<div class="report-list">${items.map((item) => `<article class="report-list-item"><p>${escapeHtml(item.text ?? item.statement ?? "")}</p><small class="report-trace">Trace: ${escapeHtml(shortTrace(item.basis ? { ...item, ...item.basis } : item))}</small></article>`).join("")}</div>`;
}

function caseGroup(title, fields) {
  return `<article class="case-group"><h3>${escapeHtml(title)}</h3><dl>${array(fields).map((field) => `<div class="case-row"><dt>${escapeHtml(field.label ?? label(field.field))}</dt><dd><span>${escapeHtml(displayValue(field.value))}</span>${status(field.status ?? "UNKNOWN")}</dd></div>`).join("")}</dl></article>`;
}

function decisionMarkup(pkg, summary) {
  const profile = summary.caseProfile ?? {};
  const owner = array(profile.identityAndIntent).find((item) => item.field === "accountableOwner")?.value;
  const doc = summary.documentationAlignment ?? {};
  const transition = summary.transitionBoundary;
  const heroFacts = [
    ["Accountable owner", displayValue(owner)],
    ["Lifecycle transition", `${label(transition.currentStage)} → ${label(transition.targetStage)}`],
    ["Assessment date", pkg.generatedAt ? new Date(pkg.generatedAt).toISOString().slice(0, 10) : "Unknown"],
    ...assessmentStatusRows(pkg),
    ["Documentation alignment", label(doc.status ?? "UNKNOWN")]
  ];
  const dimensions = [
    ["Deterministic controls evaluated", `${summary.dimensions.assessmentCoverage ?? summary.dimensions.indicatorCoverage ?? summary.dimensions.evidenceCoverage}%`],
    ["Verified evidence", `${summary.dimensions.verifiedEvidenceCoverage ?? 0}%`],
    ["Control assurance", `${summary.dimensions.controlAssurance}%`],
    ["Assurance deficit", label(summary.dimensions.assuranceDeficit ?? summary.dimensions.residualRisk)],
    ["Risk determination", label(summary.dimensions.riskDetermination ?? summary.dimensions.residualRisk)],
    ["Gate status", label(summary.dimensions.gateStatus)]
  ];
  const drivers = array(summary.dimensions.riskDrivers);
  const driverMarkup = drivers.length ? `<div class="risk-driver-list"><strong>Leading decision drivers</strong><ul>${drivers.map((item) => `<li>${escapeHtml(`${item.title} — ${label(item.basisStatus)}`)}<small class="report-trace">Trace: ${escapeHtml(shortTrace(item))}</small></li>`).join("")}</ul></div>` : "";
  return `<section class="report-decision-hero" data-report-section="01"><div class="report-decision-top"><div><p class="report-eyebrow report-eyebrow-light">01 · Decision</p><h1>${escapeHtml(solutionName(pkg))}</h1><h2>${escapeHtml(label(summary.decision.outcome))}</h2></div>${status(summary.humanAuthority.formalDecisionStatus)}</div><p class="report-decision-rationale">${escapeHtml(summary.decision.rationale)}</p><div class="hero-case-facts">${heroFacts.map(([name, value]) => `<div><span>${escapeHtml(name)}</span><strong>${escapeHtml(value)}</strong></div>`).join("")}</div><div class="report-metrics">${dimensions.map(([name, value]) => `<div class="report-metric"><span>${escapeHtml(name)}</span><strong>${escapeHtml(value)}</strong></div>`).join("")}</div>${driverMarkup}<p class="report-authority-note">${escapeHtml(summary.humanAuthority.boundary)}</p>${summary.knowledgeNotice ? `<div class="report-pilot-banner">${escapeHtml(summary.knowledgeNotice)}</div>` : ""}</section>`;
}

function caseProfileMarkup(summary) {
  const profile = summary.caseProfile ?? {};
  return section("02", "Case identification", "Case Profile and Assessment Scope", `<div class="case-grid">${caseGroup("Identity and intent", profile.identityAndIntent)}${caseGroup("Assessment scope", profile.assessmentScope)}${caseGroup("Declared operating boundary", profile.operatingBoundary)}${caseGroup("Risk-relevant declarations", profile.riskDeclarations)}${caseGroup("Applicability and classification screening", profile.classificationScreening)}</div>`);
}

function sourceComparisonMarkup(comparison) {
  if (!comparison) return "";
  const rank = (rowStatus) => rowStatus === "CONTRADICTED" ? 3 : rowStatus === "UNVERIFIED_IN_CODE" ? 2 : rowStatus === "ALIGNED" ? 1 : 0;
  const rows = array(comparison.rows).toSorted((left, right) => rank(right.status) - rank(left.status));
  const refChecks = array(comparison.referenceChecks);
  const missingRefs = refChecks.filter((item) => item.snapshotStatus === "MISSING_FROM_SNAPSHOT");
  const refSummary = refChecks.length
    ? `<p><strong>Declared reference verification:</strong> ${refChecks.length - missingRefs.length} located in submitted snapshot · ${missingRefs.length} missing from snapshot.</p>`
    : "";
  return `<details open class="report-collapsible"><summary>Approved Intake compared with submitted sources</summary>${refSummary}${rows.length ? rows.map((row) => `<article><h4>${escapeHtml(label(row.field))} · ${escapeHtml(label(row.evidenceTier))} ${status(row.status)}</h4><p>Approved: ${escapeHtml(displayValue(row.declared))}</p>${row.observations.map((item) => `<p>Source: ${escapeHtml(displayValue(item.value))}${item.citations?.length ? ` · ${item.citations.map((cite) => escapeHtml(`${cite.path} · ${cite.locator}`)).join(", ")}` : ""}</p>`).join("")}</article>`).join("") : "<p>No comparison evidence was established in scope.</p>"}${comparison.limitations.map((item) => `<p>${escapeHtml(item)}</p>`).join("")}</details>`;
}

function declaredRisksMarkup(documentation, comparison) {
  if (!documentation?.failureModes?.length) return "";
  const refMap = new Map(array(comparison?.referenceChecks)
    .filter((item) => item.ownerType === "FAILURE_MODE_MITIGATION")
    .map((item) => [`${item.ownerId}:${item.mitigationIndex}:${item.refKind}`, item]));
  return `<details class="report-collapsible"><summary>Declared failure modes (${documentation.failureModes.length})</summary><p>These scenarios guide verification. The evidence status shown here was supplied by the user; snapshot checks indicate whether referenced files were present in the submitted sources.</p>${documentation.failureModes.map((row) => `<article><h4>${escapeHtml(row.id)} · ${escapeHtml(row.title)} ${status(row.severity_user)}</h4><p>${escapeHtml(row.effect_summary)} · ${escapeHtml(row.mapped_objects.join(", ") || "Unmapped")}</p>${row.claimed_mitigations.map((item, index) => {
    const codeCheck = refMap.get(`${row.id}:${index}:CODE_REF`);
    const evdCheck = refMap.get(`${row.id}:${index}:EVIDENCE_REF`);
    const refs = [
      codeCheck ? `Code ref (${escapeHtml(codeCheck.reference)}): ${escapeHtml(label(codeCheck.snapshotStatus))}` : "",
      evdCheck ? `Evidence ref (${escapeHtml(evdCheck.reference)}): ${escapeHtml(label(evdCheck.snapshotStatus))}` : ""
    ].filter(Boolean).join(" · ");
    return `<p>${escapeHtml(item.control)} · ${status(item.evidence_status_observed)}${refs ? ` · ${refs}` : ""}</p>`;
  }).join("")}</article>`).join("")}</details>`;
}

function documentationMarkup(summary, intake) {
  const doc = summary.documentationAlignment ?? {};
  const unknown = array(doc.unknownFields);
  const conflicts = array(doc.contradictions).map((item) => item.statement);
  const declaredOnly = array(doc.selfDeclaredIntakeFields ?? doc.selfDeclaredOnlyFields ?? doc.userDeclaredOnlyFields);
  const metrics = [
    ["Overall status", label(doc.status ?? "UNKNOWN")],
    ["Deployment-profile completeness", `${doc.satisfiedFieldCount ?? doc.documentedAndConfirmedCount ?? 0} / ${doc.mandatoryFieldCount ?? 0}`],
    ["Documentation-to-code alignment", label(doc.documentationToCodeAlignment ?? "UNKNOWN")],
    ["Deployment ready", doc.deploymentReady === true ? "Yes" : "No"],
    ["Source coverage", label(doc.sourceCoverageStatus ?? "SUBMITTED_SCOPE_ONLY")]
  ];
  const issues = [
    ["Unknown fields", unknown], ["Self-Declared only", declaredOnly], ["Contradictions", conflicts]
  ];
  return section("03", "Documentation gate", "Documentation Alignment", `<div class="documentation-summary">${metrics.map(([name, value]) => `<div><span>${escapeHtml(name)}</span><strong>${escapeHtml(value)}</strong></div>`).join("")}</div><div class="documentation-issues">${issues.map(([name, values]) => `<article><h3>${escapeHtml(name)}</h3><p>${values.length ? escapeHtml(values.map(label).join(", ")) : "None recorded"}</p></article>`).join("")}</div>${doc.sandboxRequired ? `<p class="boundary-warning"><strong>Effective boundary:</strong> Isolated Sandbox until the critical documentation conditions are resolved.</p>` : ""}${sourceComparisonMarkup(doc.sourceComparison)}${declaredRisksMarkup(intake?.declaredDocumentation, doc.sourceComparison)}`);
}

function boundaryMarkup(summary) {
  const boundary = summary.transitionBoundary;
  const columns = [
    ["Documented operating limits", boundary.permittedUses, "No permitted operation is established by this assessment."],
    ["Not allowed", boundary.prohibitedUses], ["Conditions to progress", boundary.conditions]
  ];
  return section("04", "Deterministic decision boundary", boundary.label, `<div class="boundary-summary"><div class="boundary-summary-head"><div><h3>${escapeHtml(boundary.headline)}</h3><p>${escapeHtml(`${label(boundary.currentStage)} → ${label(boundary.targetStage)}`)}</p></div>${status(boundary.status)}</div><div class="boundary-columns">${columns.map(([title, items, emptyText = "No additional statement recorded."]) => `<div class="boundary-column"><h4>${escapeHtml(title)}</h4>${listItems(array(items), emptyText)}</div>`).join("")}</div></div>`);
}

function interpretationMarkup(summary) {
  return section("05", "Assurance language", "Evidence Interpretation", `<div class="interpretation-grid">${array(summary.evidenceInterpretation).map((item) => `<article class="interpretation-card">${status(item.evidenceClass)}<h3>${escapeHtml(item.title)}</h3><p>${escapeHtml(item.description)}</p></article>`).join("")}</div>`);
}

function gatesMarkup(summary) {
  const rows = array(summary.gateRows);
  const content = rows.length ? `<div class="report-table-scroll"><table class="report-table"><thead><tr><th>Gate</th><th>State and basis</th><th>Source references</th><th>Clearance requirement</th><th>Authority</th></tr></thead><tbody>${rows.map((gate) => `<tr><td><strong>${escapeHtml(gate.title)}</strong><small class="report-trace">${escapeHtml(gate.code ?? gate.id)}</small></td><td>${status(gate.state)} ${status(gate.basisStatus ?? "DETERMINISTIC_RULE")}</td><td>${escapeHtml(array(gate.availableEvidence).slice(0, 3).map((item) => item.path).join("; ") || (gate.basisStatus === "DECLARED" ? "Submitted declaration" : "No verified evidence recorded"))}</td><td>${array(gate.clearanceCriteria).length ? `<ul class="compact-list">${array(gate.clearanceCriteria).map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : "No additional clearance criterion"}</td><td>${escapeHtml(array(gate.requiredHumanAuthorities).map(label).join(", ") || "Deterministic rule")}</td></tr>`).join("")}</tbody></table></div>` : `<p class="report-empty">No deterministic hard gate was triggered.</p>`;
  return section("06", "Deterministic controls", "Hard-Gate Matrix", content);
}

function domainsMarkup(summary) {
  return section("07", "Governance assurance model", "A–F Domain Overview", `<div class="report-domain-grid">${array(summary.domainSummaries).map((domain) => `<article class="report-domain-card"><div class="report-domain-head"><h3><span class="report-domain-letter">${escapeHtml(domain.id)}</span>${escapeHtml(domain.title)}</h3>${status(domain.status)}</div><p><strong>${domain.controlsMet} of ${domain.applicableControls}</strong> applicable controls meet target · ${domain.unknownCount} unknown</p><p>${escapeHtml(domain.narrative || "No fact-checked domain narrative is available; consult the deterministic findings in the audit package.")}</p><small class="report-trace">${escapeHtml(`${array(domain.verifiedFindingIds).length} verified finding(s) · ${array(domain.gapIds).length} gap(s)`)}</small></article>`).join("")}</div>`);
}

function actionsMarkup(pkg, summary) {
  const actions = array(summary.actions);
  return section("10", "Approved response patterns", "Governance Action Playbook", `<div class="action-availability">${status(summary.actionAvailability.status)}<p>${escapeHtml(playbookAvailabilityMessage(pkg))}</p></div>${actions.map((action) => `<article class="report-action-card"><h3>${escapeHtml(`${action.tacticId} · ${action.title}`)}</h3><p>${escapeHtml(action.activationReason)}</p><ul>${array(action.activities).map((activity) => `<li>${escapeHtml(activity)}</li>`).join("")}</ul><small class="report-trace">Owners: ${escapeHtml(array(action.ownerRoles).map(label).join(", ") || "Not assigned")} · State: ${escapeHtml(label(action.state))}</small></article>`).join("")}`);
}

function authorityMarkup(summary) {
  const requirements = array(summary.humanAuthority.requirements);
  return section("11", "Formal decision rights", "Human Authority", `<p class="report-lead">${escapeHtml(summary.humanAuthority.boundary)}</p><div class="authority-grid">${requirements.length ? requirements.map((item) => `<article class="authority-card"><div><h3>${escapeHtml(label(item.authority))}</h3>${status(item.status)}</div><p>${escapeHtml(array(item.reasons).join(" · "))}</p></article>`).join("") : `<p class="report-empty">No additional named authority review was triggered. Formal approval remains external to the Engine.</p>`}</div>`);
}

function sourceOmissionsMarkup(pkg, summary) {
  const view = summary.sourceOmissions ?? projectSourceOmissions(pkg.sourceIngestion);
  if (!view) return `<h3>Source omissions and limitations</h3><p class="report-empty">Source omission records are unavailable for this result.</p>`;
  const rows = view.sources.flatMap(({ path, issues }) => issues.map(({ label: issueLabel, reasonCodes, recoveryAction }) =>
    `<tr><td><span class="report-trace">${escapeHtml(path)}</span></td><td>${escapeHtml([issueLabel, ...reasonCodes.map(label)].join(" · "))}</td><td>${escapeHtml(recoveryAction)}</td></tr>`));
  const diagnostics = view.diagnosticsAvailable ? "" : `<p class="report-empty">${escapeHtml(SOURCE_OMISSION_DIAGNOSTICS_UNKNOWN)}</p>`;
  const body = rows.length
    ? `<div class="report-table-scroll"><table class="report-table"><thead><tr><th>Source</th><th>Reason</th><th>Recovery action</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`
    : `<p class="report-empty">No source omissions or limitations were recorded in the available records.</p>`;
  return `<h3>Source omissions and limitations</h3>${diagnostics}${body}`;
}

function auditMarkup(pkg, summary) {
  const values = [
    ["Package hash", pkg.packageHash], ["Ruleset", pkg.rulesetVersion], ["Knowledge version", pkg.knowledge?.version],
    ["Knowledge release status", pkg.knowledge?.releaseStatus ?? "UNSPECIFIED"], ["Knowledge manifest hash", pkg.knowledge?.manifestHash],
    ["Assessment mode", summary.assessmentMode], ["Package schema", pkg.schemaVersion], ["Summary contract", summary.version],
    ["Report generator", REPORT_VERSION], ["Source-ingestion manifest", pkg.sourceIngestion?.manifestHash],
    ["Complete evidence", `${summary.auditReference?.evidenceCount ?? 0} record(s) in canonical JSON ${summary.auditReference?.canonicalJsonPath ?? "$.evidence"}`]
  ];
  return section("12", "Audit reference", "Audit Identity", `<div class="trace-meta">${values.map(([name, value]) => `<div><span>${escapeHtml(name)}</span><code>${escapeHtml(displayValue(value))}</code></div>`).join("")}</div><p class="report-empty">The protected canonical JSON is the complete audit artifact. Raw evidence and full identifiers are intentionally excluded from HTML and PDF.</p>${sourceOmissionsMarkup(pkg, summary)}`);
}

function reportBodyMarkup(pkg) {
  const summary = pkg.assuranceSummary;
  if (!summary) throw new Error("Assurance Summary is unavailable for this package");
  const strengths = section("08", "Independently verified support", "Confirmed Strengths", listItems(array(summary.strengths), "No independently verified strengths are displayed. Automated indicators are not confirmed strengths."));
  const executiveGaps = array(summary.executiveGapGroups).length ? summary.executiveGapGroups : summary.blockingFindings;
  const blockers = section("09", "Confidence and progression conditions", "Blocking Gaps and Unknowns", listItems(array(executiveGaps), "No blocking gap or unknown was recorded for the declared transition."));
  const limitations = section("13", "Scope and interpretation", "Limitations", listItems(array(summary.limitations).map((text) => ({ text })), "No additional limitation was recorded."));
  const criteria = criterionOutcomesMarkup(pkg);
  const appendix = criteria ? section("14", "Coverage appendix", "Criterion Outcomes", criteria) : "";
  return `<div class="assurance-report">${decisionMarkup(pkg, summary)}${caseProfileMarkup(summary)}${documentationMarkup(summary, pkg.assessmentIntake)}${boundaryMarkup(summary)}${interpretationMarkup(summary)}${gatesMarkup(summary)}${domainsMarkup(summary)}${strengths}${blockers}${actionsMarkup(pkg, summary)}${authorityMarkup(summary)}${auditMarkup(pkg, summary)}${limitations}${appendix}</div>`;
}

export function renderAssuranceSummary(root, pkg) {
  pkg = sanitizeRestrictedValue(pkg);
  root.replaceChildren();
  if (!pkg.assuranceSummary) {
    const message = document.createElement("p");
    message.className = "report-empty";
    message.textContent = "This package predates the Assurance Summary contract. Re-run the assessment to create the decision-ready view.";
    root.append(message);
    return;
  }
  root.innerHTML = reportBodyMarkup(pkg);
}

const staticCss = `
:root{--ink:#15342d;--forest:#123a31;--forest2:#1f5145;--lime:#c8ef68;--cream:#f4f5ef;--paper:#fffef9;--line:#d7dfd4;--muted:#667a73;--red:#8f2d38;--amber:#8a5a00;--blue:#245a7a}*{box-sizing:border-box}body{margin:0;background:var(--cream);color:var(--ink);font:14px/1.48 Arial,sans-serif}.assurance-report{max-width:1120px;margin:0 auto;padding:30px}.report-decision-hero{background:var(--forest);color:#fff;border-radius:20px;padding:30px}.report-decision-top,.boundary-summary-head,.report-domain-head{display:flex;justify-content:space-between;gap:18px;align-items:flex-start}.report-eyebrow{text-transform:uppercase;letter-spacing:.14em;font-size:10px;font-weight:800;color:var(--forest2);margin:0 0 5px}.report-eyebrow-light{color:var(--lime)}h1{font-size:34px;margin:5px 0 0}h2{margin:3px 0 18px}h3{margin:4px 0 8px}.report-decision-hero h2{font-size:22px;color:var(--lime)}.report-status{display:inline-block;border:1px solid currentColor;border-radius:999px;padding:4px 8px;font-size:9px;font-weight:800;text-transform:uppercase;white-space:nowrap}.hero-case-facts,.report-metrics,.documentation-summary,.trace-meta{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:18px}.report-metrics{grid-template-columns:repeat(5,1fr)}.hero-case-facts>div,.report-metric{background:var(--forest2);border-radius:11px;padding:11px}.hero-case-facts span,.report-metric span,.documentation-summary span,.trace-meta span{display:block;font-size:9px;text-transform:uppercase;opacity:.82}.report-metric strong{font-size:17px}.risk-driver-list{background:#244d43;border-radius:11px;padding:12px;margin-top:12px}.risk-driver-list ul,.compact-list{margin:6px 0 0;padding-left:18px}.report-pilot-banner{background:#fff4d7;color:#644600;border-radius:10px;padding:10px;margin-top:14px;font-weight:800}.report-section{background:var(--paper);border:1px solid var(--line);border-radius:18px;padding:24px;margin-top:18px}.case-grid,.interpretation-grid,.report-domain-grid,.documentation-issues,.authority-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}.case-group,.interpretation-card,.report-domain-card,.documentation-issues article,.authority-card,.report-action-card{border:1px solid var(--line);border-radius:12px;padding:14px}.case-group dl{margin:0}.case-row{border-top:1px solid var(--line);padding:9px 0}.case-row:first-of-type{border-top:0}.case-row dt{font-size:10px;text-transform:uppercase;color:var(--muted);font-weight:700}.case-row dd{margin:3px 0 0;display:flex;justify-content:space-between;align-items:flex-start;gap:8px}.case-row dd>span:first-child{overflow-wrap:anywhere}.documentation-summary>div,.trace-meta>div{border:1px solid var(--line);border-radius:10px;padding:10px}.documentation-issues{margin-top:12px;grid-template-columns:repeat(3,1fr)}.boundary-warning{background:#fff4d7;border-left:5px solid var(--amber);padding:12px}.boundary-summary{background:#edf3ee;border-left:5px solid var(--lime);padding:18px;border-radius:12px}.boundary-columns{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:14px}.boundary-column{background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:13px}.report-list-item{border-top:1px solid var(--line);padding:9px 0}.report-list-item:first-child{border-top:0}.report-trace{display:block;color:var(--muted);font-size:9px;overflow-wrap:anywhere}.report-table-scroll{overflow-x:auto}.report-table{width:100%;border-collapse:collapse}.report-table th,.report-table td{text-align:left;vertical-align:top;border-bottom:1px solid var(--line);padding:9px;font-size:10px}.report-table th{background:#e9eee9;text-transform:uppercase}.report-domain-letter{display:inline-grid;place-items:center;width:28px;height:28px;background:var(--lime);border-radius:7px;font-weight:800;margin-right:8px}.action-availability{background:#edf3ee;border-radius:11px;padding:12px;margin-bottom:12px}.trace-meta code{display:block;overflow-wrap:anywhere;font-size:9px}.report-empty{color:var(--muted);font-style:italic}.report-authority-note{font-weight:700}.status-progression-blocked,.status-block,.status-hard-gate-blocked,.status-conflicting{color:var(--red)}.status-conditionally-allowed,.status-review,.status-human-review-required,.status-remediation-required,.status-insufficient-evidence,.status-incomplete{color:var(--amber)}@media(max-width:900px){.report-metrics{grid-template-columns:repeat(2,1fr)}}@media(max-width:760px){.assurance-report{padding:12px}.hero-case-facts,.report-metrics,.documentation-summary,.trace-meta,.case-grid,.interpretation-grid,.report-domain-grid,.documentation-issues,.authority-grid,.boundary-columns{grid-template-columns:1fr}.report-decision-hero{border-radius:14px}.report-decision-top,.boundary-summary-head{display:block}}@page{size:A4;margin:13mm}@media print{body{background:white}.assurance-report{max-width:none;padding:0}.report-decision-hero,.report-section{box-shadow:none;break-inside:auto}.report-section{border-radius:0}.report-heading,.case-group,.interpretation-card,.report-domain-card,.documentation-issues article,.authority-card,.report-action-card,.report-list-item,tr{break-inside:avoid}thead{display:table-header-group}}
`;

export function standaloneReportHtml(pkg) {
  pkg = sanitizeRestrictedValue(pkg);
  const body = reportBodyMarkup(pkg);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(solutionName(pkg))} — Assurance Summary</title><style>${staticCss}</style></head><body>${body}</body></html>`;
}
