import { sha256, stableId } from "../core/hash.js";
import { screenSensitiveValue } from "../core/privacy.js";
import { validatePreflightInput } from "./contracts.js";
import { parseAndScreenSources } from "./source-intake.js";
import { validateDossier } from "../contracts.js";
import { discoverSolutionProfile, flattenDossier } from "../core/solution-profile.js";
import { activeIntakeAnswers, INTAKE_QUESTIONNAIRE } from "../knowledge/intake-questionnaire.js";
import { buildSourceIngestionManifest, prepareRepositoryScope } from "../core/source-ingestion.js";
import { createApprovedIntakeSnapshot, validateApprovedIntakeSnapshot } from "../intake/contracts.js";
import { createAcquiredFactPackage } from "../intake/acquired-facts.js";
import { acquisitionStageCounts, createAcquisitionDiagnostics } from "../intake/acquisition-diagnostics.js";
import { createIntakeCandidatePackage, validateIntakeCandidatePackage } from "../intake/candidate-contract.js";
import { createIntakeGapAnalysis } from "../intake/gap-analysis.js";
import { buildDomainStagePackets, createDomainGapAnalysis, createDomainGovernanceExcerptUnits, createSubjectBoundIntakeExcerpts, isSubjectBoundIntakeExcerpt } from "../intake/domain-stage-packets.js";
import { approvedDocumentation, discoverDeclaredTopics, splitDocumentationInput } from "../intake/documentation-input.js";
import { preferredDocumentationDraft } from "../../public/documentation-handoff.js";
import { EVIDENCE_ROLES, permitsLocalDeclaration, permitsLocalIntake, qualificationForRole, qualifyLocalIntakeBriefs } from "../intake/evidence-qualification.js";
import { evidencePacketHash, qualificationHash, validatePacketEvidence } from "./evidence-egress.js";

const DEFAULT_PACKET_CHARS = 18_000;

export function createExecutionPacketManifest(run) {
  validatePacketEvidence(run);
  const payload = {
    snapshotHash: run.approvedIntake.snapshotHash,
    acquisitionManifestHash: run.sourceIngestion.manifestHash,
    qualificationHash: qualificationHash(run.packets),
    packets: run.packets.map((packet) => ({ id: packet.id, hash: packet.hash }))
  };
  return { ...payload, manifestHash: sha256(payload) };
}

export function validateExecutionPacketManifest(run) {
  const manifest = run.executionPacketManifest;
  if (!manifest?.manifestHash) throw Object.assign(new Error("Confirmed execution packets are unbound"), { statusCode: 409 });
  const payload = {
    snapshotHash: manifest.snapshotHash,
    acquisitionManifestHash: manifest.acquisitionManifestHash,
    qualificationHash: manifest.qualificationHash,
    packets: manifest.packets
  };
  if (sha256(payload) !== manifest.manifestHash) throw Object.assign(new Error("Execution packet manifest failed its integrity check"), { statusCode: 409 });
  if (manifest.snapshotHash !== run.approvedIntake?.snapshotHash) throw Object.assign(new Error("Execution packets are not bound to the approved Intake snapshot"), { statusCode: 409 });
  if (manifest.acquisitionManifestHash !== run.sourceIngestion?.manifestHash) throw Object.assign(new Error("Execution packets are not bound to the current acquisition manifest"), { statusCode: 409 });
  const current = (run.packets ?? []).map((packet) => ({ id: packet.id, hash: packet.hash }));
  if (sha256(manifest.packets) !== sha256(current)) throw Object.assign(new Error("Execution packets no longer match the confirmed packet manifest"), { statusCode: 409 });
  if (!manifest.qualificationHash) throw Object.assign(new Error("Execution packet qualification is unbound; re-upload evidence and confirm Intake again"), { statusCode: 409 });
  if (manifest.qualificationHash !== qualificationHash(run.packets)) throw Object.assign(new Error("Execution packet qualification no longer matches the confirmed manifest"), { statusCode: 409 });
  validateApprovedIntakeSnapshot(run.approvedIntake, { acquisitionManifestHash: run.sourceIngestion.manifestHash });
  if (sha256(run.dossier) !== sha256(run.approvedIntake.effectiveDossier)) throw Object.assign(new Error("Provider context no longer matches the approved Intake"), { statusCode: 409 });
  validatePacketEvidence(run);
  return manifest;
}

export function packetize(sourceUnits, maxChars = DEFAULT_PACKET_CHARS) {
  const packets = [];
  let units = [];
  let size = 0;
  const flush = () => {
    if (!units.length) return;
    const packetHash = evidencePacketHash(units);
    packets.push({ id: stableId("packet", packetHash), hash: packetHash, sourceUnits: units, transmissionState: "PENDING_APPROVAL" });
    units = []; size = 0;
  };
  for (const unit of sourceUnits) {
    const unitSize = unit.content.length + (unit.media?.data.length ?? 0);
    if (units.length && size + unitSize > maxChars) flush();
    units.push(unit); size += unitSize;
  }
  flush();
  return packets;
}

function citationIndex(run) {
  const sourceHashes = new Map(run.registeredSources.map((source) => [source.id, source.sha256]));
  return run.packets.flatMap((packet) => packet.sourceUnits.map((unit) => ({
    sourceUnitId: unit.id, sourceId: unit.sourceId, sourceSha256: sourceHashes.get(unit.sourceId),
    path: unit.path, locator: unit.locator, sha256: unit.sha256, evidenceRole: unit.evidenceRole
  })));
}

export function publicPreflightView(run) {
  return {
    runId: run.id,
    status: run.status,
    stage: run.stage,
    expiresAt: run.expiresAt,
    sourceManifest: run.registeredSources,
    dlpFindings: run.dlpFindings,
    packets: run.packets.map((packet) => ({
      id: packet.id, hash: packet.hash, transmissionState: packet.transmissionState,
      sourceUnitIds: packet.sourceUnits.map((unit) => unit.id),
      preview: packet.sourceUnits.map((unit) => ({ id: unit.id, path: unit.path, locator: unit.locator, sensitivity: unit.sensitivity, excerpt: unit.content.slice(0, 280) }))
    })),
    transmissionPolicy: "Only these reviewed packets may be sent to approved providers. Raw documents, code, configuration, tabular values and image pixels remain local; provider packets contain only versioned deterministic summaries and the user-approved Intake.",
    solutionProfile: run.solutionProfile,
    intakeCandidates: run.intakeCandidates,
    acquiredFacts: run.acquiredFacts,
    sourceIngestion: run.sourceIngestion,
    projectRootReview: run.projectRootReview ?? null,
    acquisitionDiagnostics: run.acquisitionDiagnostics ?? null,
    acquisitionStageCounts: acquisitionStageCounts(run),
    intakeGapAnalysis: run.intakeGapAnalysis ?? null,
    retrievalPlan: run.retrievalPlan ?? null,
    localReread: run.localReread ?? null,
    discoveryRecheck: run.discoveryRecheck ?? null,
    approvedIntake: run.approvedIntake ? {
      schemaVersion: run.approvedIntake.schemaVersion,
      fieldRegistryVersion: run.approvedIntake.fieldRegistryVersion,
      revision: run.approvedIntake.revision,
      approvedAt: run.approvedIntake.approval.confirmedAt,
      snapshotHash: run.approvedIntake.snapshotHash
    } : null,
    documentationHandoff: run.documentationHandoff ?? null,
    declaredTopicDraft: run.declaredTopicDraft ?? null,
    intakeDraft: (run.initialSolutionProfile ?? run.solutionProfile) ? preferredDocumentationDraft((run.initialSolutionProfile ?? run.solutionProfile).suggestedDossier, run.documentationHandoff) : null,
    domainStagePackets: run.domainStagePackets ?? null,
    domainGapAnalysis: run.domainGapAnalysis ?? null,
    domainRetrievalPlan: run.domainRetrievalPlan ?? null,
    domainLocalReread: run.domainLocalReread ?? null,
    executionPacketManifest: run.executionPacketManifest ?? null,
    citationIndex: citationIndex(run)
  };
}

export async function createPreflight(input, options = {}) {
  const { sources, scope, skippedMetadata } = prepareRepositoryScope(input);
  const validated = validatePreflightInput({ ...input, sources }, { dossierOptional: true, allowEmptySources: Boolean(scope) || input.documentationHandoff !== undefined });
  validated.dossier = screenSensitiveValue(validated.dossier);
  const { evidenceSources, handoffPaths, handoff } = await splitDocumentationInput(validated.sources, input.documentationHandoff);
  const screened = await parseAndScreenSources(evidenceSources, { continueOnError: true, ...options.sourceIntake, allowEmpty: Boolean(handoff || scope) });
  const submitted = handoffPaths.size && Array.isArray(input.sourceIngestion?.items)
    ? { ...input.sourceIngestion, items: input.sourceIngestion.items.filter((item) => !handoffPaths.has(String(item.path).replaceAll("\\", "/").replace(/^\.\//, ""))) }
    : input.sourceIngestion;
  const now = options.now ?? new Date();
  const ttlMs = options.ttlMs ?? 60 * 60 * 1000;
  const sourceIngestion = buildSourceIngestionManifest({
    submitted, parsedSources: screened.registeredSources.filter((item) => item.path !== "intended-use-dossier.json"), failedSources: screened.failedSources,
    scope, scopedSources: validated.sources, skippedMetadata, handoffPaths, declarationHandoffHash: handoff?.payloadHash ?? null
  });
  const run = {
    id: stableId("run", { dossier: validated.dossier, manifest: screened.registeredSources, handoffHash: handoff?.payloadHash ?? null, createdAt: now.toISOString(), ...(scope ? { acquisitionManifestHash: sourceIngestion.manifestHash } : {}) }),
    schemaVersion: "2.6.0", status: "AWAITING_INTAKE_CONFIRMATION", stage: "DETERMINISTIC_DISCOVERY_COMPLETED",
    createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + ttlMs).toISOString(), dossier: validated.dossier,
    registeredSources: screened.registeredSources, dlpFindings: screened.dlpFindings,
    documentationHandoff: handoff,
    sourceIngestion,
    localSourceUnits: screened.localSourceUnits,
    packets: packetize(screened.sourceUnits, options.maxPacketChars), trace: [], result: null, error: null
  };
  validatePacketEvidence(run);
  run.projectRootReview = qualifyLocalIntakeBriefs(run.localSourceUnits);
  const qualifiedUnits = screened.localSourceUnits.filter((item) => item.path !== "intended-use-dossier.json" && permitsLocalIntake(item));
  run.intakeQualifiedSourceCount = new Set(qualifiedUnits.map(({ sourceId }) => sourceId)).size;
  run.solutionProfile = discoverSolutionProfile(qualifiedUnits, validated.dossier);
  run.initialSolutionProfile = run.solutionProfile;
  run.declaredTopicDraft = discoverDeclaredTopics(screened.localSourceUnits.filter((unit) => unit.path !== "intended-use-dossier.json" && permitsLocalDeclaration(unit)));
  run.intakeCandidates = createIntakeCandidatePackage(run.solutionProfile, run.localSourceUnits, run.dlpFindings);
  run.acquiredFacts = createAcquiredFactPackage(run.intakeCandidates);
  run.acquisitionDiagnostics = createAcquisitionDiagnostics({
    sourceIngestion: run.sourceIngestion,
    registeredSources: run.registeredSources,
    localSourceUnits: run.localSourceUnits,
    dlpFindings: run.dlpFindings,
    acquiredFacts: run.acquiredFacts
  });
  run.intakeGapAnalysis = createIntakeGapAnalysis({
    candidatePackage: run.intakeCandidates,
    acquisitionDiagnostics: run.acquisitionDiagnostics,
    sourceIngestion: run.sourceIngestion,
    localSourceUnits: qualifiedUnits,
    providerUnits: run.packets.flatMap((packet) => packet.sourceUnits)
  });
  run.trace.push({ stage: "PREFLIGHT", status: "COMPLETED", at: now.toISOString(), outputHash: sha256({ manifest: run.registeredSources, ...(scope ? { acquisitionManifestHash: sourceIngestion.manifestHash } : {}), dlp: run.dlpFindings, packets: run.packets.map((item) => item.hash) }) });
  return run;
}

export function publicDiscoveryView(run) {
  return {
    runId: run.id,
    status: run.status,
    stage: run.stage,
    solutionProfile: run.solutionProfile,
    intakeCandidates: run.intakeCandidates,
    acquiredFacts: run.acquiredFacts,
    dlpFindings: run.dlpFindings,
    sourceManifest: run.registeredSources,
    sourceIngestion: run.sourceIngestion,
    projectRootReview: run.projectRootReview ?? null,
    acquisitionDiagnostics: run.acquisitionDiagnostics ?? null,
    acquisitionStageCounts: acquisitionStageCounts(run),
    intakeGapAnalysis: run.intakeGapAnalysis ?? null,
    retrievalPlan: run.retrievalPlan ?? null,
    localReread: run.localReread ?? null,
    discoveryRecheck: run.discoveryRecheck ?? null,
    citationIndex: citationIndex(run)
  };
}

export async function confirmPreflightDossier(run, input, options = {}) {
  const reapproving = run?.status === "AWAITING_TRANSMISSION_APPROVAL"
    && Boolean(run.approvedIntake?.snapshotHash)
    && input?.priorRevisionRef === run.approvedIntake.snapshotHash
    && Boolean(run.intakeCandidates);
  if (!run || (run.status !== "AWAITING_INTAKE_CONFIRMATION" && !reapproving)) {
    throw Object.assign(new Error("Run is not awaiting intake confirmation"), { statusCode: 409 });
  }
  if (run.stage === "INTAKE_AI_VERIFICATION_IN_PROGRESS") throw Object.assign(new Error("Intake cannot be confirmed while AI verification is in progress"), { statusCode: 409 });
  if (!(run.sourceIngestion?.parsedCount > 0)) throw Object.assign(new Error("At least one parsed evidence source is required before analysis"), { statusCode: 409 });
  let submittedDossier;
  try { submittedDossier = validateDossier(input?.dossier); }
  catch (error) { throw Object.assign(error, { statusCode: 422 }); }
  const userContent = { dossier: submittedDossier, documentationEdits: input?.documentationEdits, resolutions: input?.resolutions };
  if (sha256(userContent) !== sha256(screenSensitiveValue(userContent))) {
    throw Object.assign(new Error("Intake contains a restricted identifier or credential. Remove it and review the content before approving."), { statusCode: 422 });
  }
  const sourceProfile = run.initialSolutionProfile ?? run.solutionProfile;
  const candidatePackage = validateIntakeCandidatePackage(run.intakeCandidates);
  const acceptedAcquiredCandidate = (fieldId) => {
    const resolution = input?.resolutions?.[fieldId];
    if (resolution?.resolutionState !== "USER_ACCEPTED_ACQUIRED_CANDIDATE") return null;
    return candidatePackage.candidates.find((candidate) => candidate.id === resolution.acquiredCandidateRef && candidate.fieldId === fieldId) ?? null;
  };
  const allTransmissionUnits = run.packets.flatMap((packet) => packet.sourceUnits);
  const allLocalUnits = run.localSourceUnits ?? allTransmissionUnits;
  const oldDossierUnitIds = new Set([...allTransmissionUnits, ...allLocalUnits].filter((item) => item.path === "intended-use-dossier.json").map((item) => item.id));
  const transmissionUnits = allTransmissionUnits.filter((item) => item.path !== "intended-use-dossier.json" && item.evidenceKind !== "DOMAIN_GOVERNANCE_EXCERPT");
  const sourceUnits = allLocalUnits.filter((item) => item.path !== "intended-use-dossier.json");
  const submittedFields = flattenDossier(submittedDossier);
  const comparable = (value) => value === undefined || value === null || value === "" || value === "UNKNOWN" || Array.isArray(value) && value.length === 0 ? null : Array.isArray(value) ? [...value].sort() : value;
  const confirmationTime = new Date().toISOString();
  const confirmations = Object.fromEntries(Object.entries(submittedFields).map(([field, value]) => {
    const acquiredCandidate = acceptedAcquiredCandidate(field);
    const priorFact = acquiredCandidate ? {
      field,
      value: structuredClone(acquiredCandidate.sanitizedCandidate),
      factClass: "OBSERVED",
      status: "CANDIDATE",
      supportStrength: "EXPLICIT",
      sourceUnitIds: acquiredCandidate.sourceRefs.map((ref) => ref.sourceUnitId),
      limitations: [...acquiredCandidate.limitations]
    } : sourceProfile?.fields?.[field];
    const previous = acquiredCandidate?.sanitizedCandidate ?? (["currentStage", "targetStage"].includes(field) && priorFact?.status === "UNKNOWN" ? "UNKNOWN" : priorFact?.value);
    const userEdited = JSON.stringify(comparable(previous)) !== JSON.stringify(comparable(value));
    const resolutionState = input?.resolutions?.[field]?.resolutionState;
    const confirmed = ["USER_CONFIRMED", "USER_EDITED", "USER_ACCEPTED_ACQUIRED_CANDIDATE", "USER_ACCEPTED_PROPOSAL"].includes(resolutionState) && comparable(value) !== null;
    const selectedUnknown = resolutionState === "USER_SELECTED_UNKNOWN" && ["intendedPurpose", "currentStage", "targetStage"].includes(field);
    return [field, { confirmed, userEdited, selectedUnknown, priorFact, confirmedBy: confirmed ? "USER" : null, confirmedAt: confirmed ? confirmationTime : null }];
  }));
  const intakeAnswers = Object.fromEntries(INTAKE_QUESTIONNAIRE.questions.map((question) => {
    const submitted = submittedDossier.intakeAnswers?.[question.id] ?? { answerState: "UNKNOWN", values: [] };
    const previous = sourceProfile?.assessmentIntakeFacts?.[question.id];
    const resolution = input?.resolutions?.[`intakeAnswers.${question.id}`];
    const previousValues = previous?.value === previous?.answerState ? [] : previous?.value ?? [];
    const unchanged = previous && previous.answerState === submitted.answerState && JSON.stringify(previousValues) === JSON.stringify(submitted.values ?? []);
    if (unchanged && resolution?.resolutionState === "USER_CONFIRMED") return [question.id, {
      answerState: previous.answerState, values: previousValues, origin: previous.origin, supportStatus: previous.supportStatus,
      sourceUnitIds: previous.sourceUnitIds, evidenceLinks: previous.evidenceLinks, limitations: previous.limitations,
      explanation: submitted.explanation ?? null,
      confirmedBy: previous.answerState === "UNKNOWN" ? null : "USER", confirmedAt: previous.answerState === "UNKNOWN" ? null : confirmationTime
    }];
    if (resolution?.resolutionState === "USER_ACCEPTED_ACQUIRED_CANDIDATE") {
      const candidate = acceptedAcquiredCandidate(`intakeAnswers.${question.id}`);
      return [question.id, {
        answerState: submitted.answerState, values: submitted.values ?? [], origin: "OBSERVED", supportStatus: "PARTIAL",
        sourceUnitIds: candidate?.sourceRefs.map((ref) => ref.sourceUnitId) ?? [], evidenceLinks: [],
        limitations: [...(candidate?.limitations ?? []), "The user explicitly selected a validated deterministic acquisition candidate."],
        explanation: submitted.explanation ?? null,
        confirmedBy: "USER", confirmedAt: confirmationTime
      }];
    }
    if (resolution?.resolutionState === "USER_ACCEPTED_PROPOSAL") {
      const proposal = (run.discoveryRecheck?.candidates ?? []).find((candidate) => candidate.id === resolution.proposalRef);
      return [question.id, {
        answerState: submitted.answerState, values: submitted.values ?? [], origin: "AI_CANDIDATE", supportStatus: "PARTIAL",
        sourceUnitIds: proposal?.sourceUnitIds ?? [], evidenceLinks: proposal?.evidenceQuotes ?? [],
        limitations: ["The user accepted a source-grounded GenAI proposal; the resulting Intake value remains a user decision."],
        explanation: submitted.explanation ?? null,
        confirmedBy: "USER", confirmedAt: confirmationTime
      }];
    }
    return [question.id, {
      answerState: submitted.answerState, values: submitted.values ?? [], origin: "SELF_DECLARED",
      supportStatus: submitted.answerState === "UNKNOWN" ? "NOT_CHECKED" : "UNSUPPORTED", sourceUnitIds: [], evidenceLinks: [],
      limitations: submitted.answerState === "UNKNOWN" ? ["No answer was detected or declared."] : ["The user changed or added this answer; it is self-declared and not documentary evidence."],
      explanation: submitted.explanation ?? null,
      confirmedBy: submitted.answerState === "UNKNOWN" ? null : "USER", confirmedAt: submitted.answerState === "UNKNOWN" ? null : new Date().toISOString()
    }];
  }));
  const dossier = { ...submittedDossier, intakeAnswers };
  const solutionProfile = discoverSolutionProfile(sourceUnits, dossier, confirmations, { trustedIntakeProvenance: true });
  const effectiveDossier = { ...dossier, intakeAnswers: activeIntakeAnswers(dossier.intakeAnswers) };
  let approvedIntake;
  try {
    approvedIntake = createApprovedIntakeSnapshot({
      run,
      dossier,
      effectiveDossier,
      solutionProfile,
      sourceProfile,
      resolutions: input?.resolutions,
      approval: input?.approval,
      documentation: approvedDocumentation(run.documentationHandoff, input?.documentationEdits, dossier, run.declaredTopicDraft),
      priorRevisionRef: input?.priorRevisionRef ?? run.approvedIntake?.snapshotHash ?? null
    });
  } catch (error) { throw Object.assign(error, { statusCode: 422 }); }
  const dossierSource = await parseAndScreenSources([{
    path: "intended-use-dossier.json", mimeType: "application/json", format: "TEXT", encoding: "utf8",
    content: JSON.stringify(effectiveDossier), metadata: { kind: "DECLARATION" }
  }], { approvedIntake: true });
  const domainExcerptUnits = createDomainGovernanceExcerptUnits(sourceUnits, run.registeredSources);
  const intakeExcerpts = createSubjectBoundIntakeExcerpts(sourceUnits, run.registeredSources, effectiveDossier.name, domainExcerptUnits.length);
  const excerptsBySource = new Map(intakeExcerpts.map((unit) => [unit.sourceId, unit.id]));
  const previousExcerptSourceIds = new Set(allTransmissionUnits.filter(isSubjectBoundIntakeExcerpt).map(({ sourceId }) => sourceId));
  const registeredSources = run.registeredSources.filter((item) => item.path !== "intended-use-dossier.json").map((source) => {
    // Qualify the assessment descriptor for its one derivative. Keep the acquisition inventory and local unit unchanged.
    if (excerptsBySource.has(source.id)) return { ...source, ...qualificationForRole(EVIDENCE_ROLES.SOLUTION_DECLARATION), derivedUnitIds: [excerptsBySource.get(source.id)] };
    if (previousExcerptSourceIds.has(source.id)) return { ...source, ...qualificationForRole(EVIDENCE_ROLES.CONTEXT_ONLY), derivedUnitIds: [] };
    return source;
  }).concat(dossierSource.registeredSources);
  const packets = packetize([...transmissionUnits.filter(({ sourceId }) => !excerptsBySource.has(sourceId)), ...domainExcerptUnits, ...intakeExcerpts, ...dossierSource.sourceUnits], options.maxPacketChars);
  const executionPacketManifest = createExecutionPacketManifest({ ...run, approvedIntake, registeredSources, packets });
  run.solutionProfile = solutionProfile;
  run.dossier = structuredClone(effectiveDossier);
  run.approvedIntake = approvedIntake;
  run.registeredSources = registeredSources;
  run.dlpFindings = [...run.dlpFindings.filter((item) => !oldDossierUnitIds.has(item.sourceUnitId)), ...dossierSource.dlpFindings];
  run.localSourceUnits = [...sourceUnits, ...dossierSource.localSourceUnits];
  run.packets = packets;
  run.domainStagePackets = buildDomainStagePackets({
    packets: run.packets,
    dlpFindings: run.dlpFindings,
    sourceIngestion: run.sourceIngestion
  });
  run.domainGapAnalysis = createDomainGapAnalysis({
    domainStagePackets: run.domainStagePackets,
    localSourceUnits: sourceUnits,
    registeredSources: run.registeredSources,
    dlpFindings: run.dlpFindings
  });
  run.domainRetrievalPlan = null;
  run.domainLocalReread = null;
  run.executionPacketManifest = executionPacketManifest;
  run.status = "AWAITING_TRANSMISSION_APPROVAL";
  run.stage = "INTAKE_CONFIRMED";
  run.trace.push({ stage: "INTAKE_CONFIRMATION", status: "COMPLETED", at: confirmationTime, outputHash: run.approvedIntake.snapshotHash });
  return run;
}
