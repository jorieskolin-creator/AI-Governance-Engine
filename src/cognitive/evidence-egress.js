import { invariant } from "../contracts.js";
import { sha256, stableId, stableStringify } from "../core/hash.js";
import { redactText, screenSensitiveValue } from "../core/privacy.js";
import { validateSourceIngestionManifest } from "../core/source-ingestion.js";
import { createAcquiredFactSelectionUnit } from "../intake/acquired-facts.js";
import { validateCodeEvidenceSummary } from "../intake/code-evidence.js";
import { APPROVED_INTAKE_SNAPSHOT_VERSION } from "../intake/contracts.js";
import { validateDocumentEvidenceSummary } from "../intake/document-evidence.js";
import { validateDomainGovernanceExcerpt } from "../intake/domain-stage-packets.js";
import { EVIDENCE_ROLES, hasValidEvidenceQualification } from "../intake/evidence-qualification.js";
import { validateImplementationGovernanceEvidence } from "../intake/implementation-governance-evidence.js";
import { validateMediaEvidenceSummary } from "../intake/media-evidence.js";
import { sanitizePromptExcerpt, validatePromptSchemaEvidence } from "../intake/prompt-schema-evidence.js";
import { validateSemanticIntakeEvidence } from "../intake/semantic-intake-evidence.js";
import { validateTabularEvidenceSummary } from "../intake/tabular-evidence.js";

const kindsByLane = new Map([
  ["CODE_CONFIGURATION_LOCAL_ANALYSIS", new Set(["CODE_SUMMARY", "SEMANTIC_INTAKE_SUMMARY", "PROMPT_SCHEMA_EVIDENCE", "IMPLEMENTATION_GOVERNANCE_EVIDENCE"])],
  ["DOCUMENT_LOCAL_ANALYSIS", new Set(["DOCUMENT_SUMMARY", "SEMANTIC_INTAKE_SUMMARY"])],
  ["DOCUMENT_LOCAL_OCR_ANALYSIS", new Set(["DOCUMENT_SUMMARY", "SEMANTIC_INTAKE_SUMMARY"])],
  ["MEDIA_LOCAL_OCR_ANALYSIS", new Set(["MEDIA_SUMMARY"])], ["TABULAR_LOCAL_ANALYSIS", new Set(["TABULAR_SUMMARY"])]
]);

const validators = new Map([
  ["CODE_SUMMARY", validateCodeEvidenceSummary], ["DOCUMENT_SUMMARY", validateDocumentEvidenceSummary],
  ["MEDIA_SUMMARY", validateMediaEvidenceSummary], ["TABULAR_SUMMARY", validateTabularEvidenceSummary],
  ["SEMANTIC_INTAKE_SUMMARY", validateSemanticIntakeEvidence], ["PROMPT_SCHEMA_EVIDENCE", validatePromptSchemaEvidence],
  ["IMPLEMENTATION_GOVERNANCE_EVIDENCE", validateImplementationGovernanceEvidence], ["DOMAIN_GOVERNANCE_EXCERPT", validateDomainGovernanceExcerpt]
]);

export const evidencePacketHash = (units) => sha256(units.map(({ id, sha256: hash }) => ({ id, hash })));
// Bind the exact representation, excluding mutable delivery state.
const binding = ({ transmissionState, ...unit }) => unit;
export const qualificationHash = (packets) => sha256(packets.flatMap((packet) => packet.sourceUnits.map(binding)));

function validateUnit(run, unit, sources, inventory) {
  invariant(!unit.media, "Provider-eligible packets must not contain media bytes or media attachments");
  invariant(typeof unit.content === "string" && unit.content.length > 0 && sha256(unit.content) === unit.sha256, "Provider unit content hash is stale");
  invariant(unit.derivation?.rawContentIncluded === false, "Provider evidence must be a safe derivative or approved Intake");
  const source = sources.get(unit.sourceId);
  invariant(source, "Provider unit does not resolve to a pinned source");
  // Older checkpoints can still be read, but unqualified evidence must be re-uploaded before sending.
  invariant(hasValidEvidenceQualification(source) && hasValidEvidenceQualification(unit) && unit.evidenceRole === source.evidenceRole && source.evidenceRole !== EVIDENCE_ROLES.REFERENCE_ONLY, "Provider evidence role is invalid or was not qualified; re-upload evidence");
  invariant(redactText(unit.path).text === unit.path && redactText(unit.locator).text === unit.locator, "Provider unit includes an unsafe path or locator");
  if (unit.evidenceKind === "DECLARATION") {
    invariant(run.approvedIntake && unit.path === "intended-use-dossier.json" && source.path === unit.path && source.acquisitionLane === "APPROVED_INTAKE"
      && unit.evidenceRole === EVIDENCE_ROLES.SOLUTION_DECLARATION && unit.derivation.contractVersion === APPROVED_INTAKE_SNAPSHOT_VERSION
      && sha256(JSON.parse(unit.content)) === sha256(run.approvedIntake.effectiveDossier) && source.sha256 === unit.sha256
      && redactText(unit.content).text === unit.content, "Provider Intake is not the approved canonical declaration");
    return;
  }
  const item = inventory.get(source.path);
  invariant(item?.disposition === "PARSED" && (!item.sourceHash || item.sourceHash === source.sha256)
    && source.egressPolicy === "DETERMINISTIC_SUMMARY_ONLY" && item.acquisitionLane === source.acquisitionLane && unit.derivation.parentSourceId === source.id
    && unit.derivation.parentSha256 === source.sha256, "Provider unit provenance or source scope is invalid");
  const validate = validators.get(unit.evidenceKind);
  invariant(validate && unit.format === "TEXT" && unit.mimeType === "application/json" && unit.path.startsWith("derived/"), "Provider derivative type is not allowed");
  const summary = validate(JSON.parse(unit.content));
  invariant(stableStringify(summary) === unit.content && summary.sourceRef === source.id && summary.schemaVersion === unit.derivation.contractVersion,
    "Provider derivative does not match its safe schema and provenance");
  if (unit.evidenceKind !== "SEMANTIC_INTAKE_SUMMARY") invariant(unit.assuranceCeiling === source.assuranceCeiling, "Provider derivative assurance ceiling differs from its qualified source");
  invariant(stableStringify(screenSensitiveValue(summary)) === unit.content, "Provider derivative contains unscreened sensitive content");
  if (unit.evidenceKind === "PROMPT_SCHEMA_EVIDENCE") {
    invariant([...summary.promptArtifacts.map((item) => item.sanitizedExcerpt), ...summary.schemaArtifacts.map((item) => item.sanitizedDescription)]
      .every((text) => sanitizePromptExcerpt(text).sanitizedExcerpt === text), "Provider prompt evidence contains unscreened excerpts");
  }
  if (unit.evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT") {
    invariant([EVIDENCE_ROLES.SOLUTION_DECLARATION, EVIDENCE_ROLES.EXECUTED_TEST_RECORD, EVIDENCE_ROLES.OPERATIONAL_RECORD, EVIDENCE_ROLES.HUMAN_GOVERNANCE_RECORD].includes(unit.evidenceRole)
      && summary.locator === unit.locator && summary.assuranceCeiling === unit.assuranceCeiling
      && sanitizePromptExcerpt(summary.sanitizedExcerpt, summary.sanitizedExcerpt.length).sanitizedExcerpt === summary.sanitizedExcerpt,
      "Provider excerpt has an invalid role, locator, or unsafe content");
  } else {
    invariant(kindsByLane.get(source.acquisitionLane)?.has(unit.evidenceKind)
      && item.derivedUnitIds.includes(unit.id) && source.derivedUnitIds.includes(unit.id), "Provider derivative type or acquisition lineage is invalid");
  }
}

function evidenceIndex(run) {
  validateSourceIngestionManifest(run.sourceIngestion);
  return [new Map(run.registeredSources.map((source) => [source.id, source])), new Map(run.sourceIngestion.items.map((item) => [item.path, item]))];
}

export function validatePacketEvidence(run) {
  const index = evidenceIndex(run);
  const ids = new Set();
  for (const packet of run.packets) {
    invariant(packet.sourceUnits.length > 0 && packet.hash === evidencePacketHash(packet.sourceUnits) && packet.id === stableId("packet", packet.hash), "Provider packet hash is stale");
    for (const unit of packet.sourceUnits) {
      invariant(!ids.has(unit.id), "Provider packets contain duplicate evidence IDs");
      ids.add(unit.id);
      validateUnit(run, unit, ...index);
    }
  }
}

// The prompt is made from these same subset objects. Never select new units on fallback.
export function validateProviderEvidence(run, packets, provider, { approval = run.approval, acquiredFactUnit = null } = {}) {
  const index = evidenceIndex(run);
  const approved = new Map(approval.approvedPackets.map((item) => [item.packetId, item.providers]));
  const originals = new Map(run.packets.map((packet) => [packet.id, packet]));
  const ids = new Set();
  for (const packet of packets) {
    const original = originals.get(packet.id);
    invariant(original && original.hash === evidencePacketHash(original.sourceUnits) && approved.get(packet.id)?.includes(provider), "Provider route is not authorized for the selected packet");
    const byId = new Map(original.sourceUnits.map((unit) => [unit.id, unit]));
    for (const unit of packet.sourceUnits) {
      invariant(!ids.has(unit.id), "Provider request contains duplicate evidence IDs");
      ids.add(unit.id);
      if (acquiredFactUnit && unit.id === acquiredFactUnit.id) {
        const selection = JSON.parse(unit.content);
        const expected = createAcquiredFactSelectionUnit(run.acquiredFacts, selection.facts.map((fact) => fact.id));
        invariant(sha256(expected) === sha256(unit) && sha256(acquiredFactUnit) === sha256(unit), "Provider acquired-fact selection was not approved");
      } else {
        const pinned = byId.get(unit.id);
        invariant(pinned && sha256(binding(pinned)) === sha256(binding(unit)), "Provider request contains an unapproved source unit");
        validateUnit(run, unit, ...index);
      }
    }
  }
}
