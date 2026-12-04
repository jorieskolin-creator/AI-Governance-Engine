import { DOMAINS, invariant } from "../contracts.js";
import { assessVerifiedSolution } from "../engine.js";
import { sha256, stableId } from "../core/hash.js";
import {
  COGNITIVE_CONTRACT_VERSION, createGovernanceClaim, DOMAIN_CLAIMS_SCHEMA, FACT_CHECK_SCHEMA,
  ROUTING_SCHEMA, SOLUTION_FACT_VERIFICATION_SCHEMA, SOLUTION_MODEL_SCHEMA,
  SYNTHESIS_SCHEMA, validateExecutionApproval, VERIFICATION_SCHEMA
} from "./contracts.js";
import { adaptiveDomainBatchRequest, buildOfflineDomainExecutionPlan, domainExecutionWorkHash } from "./domain-execution-plan.js";
import { revalidatePartialBudgetApproval } from "./budget-review.js";
import { COGNITIVE_PROVIDERS } from "./provider-adapters.js";
import { describeRenderedAttempt, ModelBudget, renderProviderAttempt, StructuredModelClient } from "./provider-client.js";
import { modelPolicy } from "./model-policy.js";
import {
  adjudicationPrompt, domainPrompt, factCheckPrompt, packetHash, PROMPT_VERSIONS,
  rescanPrompt, routingPrompt, solutionFactVerificationPrompt, solutionPrompt, synthesisPrompt, verificationPrompt
} from "./prompts.js";
import {
  applySolutionFactVerification, buildAssessmentCoverageMatrix, consolidateClaims, createAdjudicatedClaim,
  evaluatePublicationGate, evidenceLinksForClaim, lockAdjudicatedClaim, assessmentWorkItems,
  normalizeSolutionCandidates, stampCanonicalObjectIds, validateClaimMappings, validateFactCheckCompleteness
} from "./integrity.js";
import { completeCognitiveStep, createCognitiveStepLedger, startCognitiveStep } from "./orchestration.js";
import { classifyCognitiveFailure, rethrowFatal } from "./failure-policy.js";
import { createSafeComparisonSummary, validateDeclarationComparison } from "../intake/declaration-comparison.js";
import { buildDomainStagePackets, validateDomainStagePacketManifest } from "../intake/domain-stage-packets.js";
import { evidencePacketHash, qualificationHash, validatePacketEvidence, validateProviderEvidence } from "./evidence-egress.js";
import { validateExecutionPacketManifest } from "./preflight.js";
import { deniesProviderClaims } from "../intake/evidence-qualification.js";
import { createVerificationTelemetry } from "./verification-telemetry.js";

const HIGH_INTEGRITY = new Set(["HIGH", "CRITICAL"]);
const unique = (values) => [...new Set(values.filter(Boolean))];
const ASSESSMENT_WORK_ITEM_BATCH_SIZE = 12;

function batches(values, size = ASSESSMENT_WORK_ITEM_BATCH_SIZE) {
  const output = [];
  for (let index = 0; index < values.length; index += size) output.push(values.slice(index, index + size));
  return output;
}

function knowledgeForWorkItems(knowledge, domain, workItems) {
  const parents = new Set(workItems.flatMap((item) => [item.objectId, item.parentId]).filter(Boolean));
  return {
    controls: knowledge.controls.filter((item) => item.domain === domain && (parents.has(item.id) || parents.has(item.authoringObjectId))),
    requirements: knowledge.requirements.filter((item) => item.domain === domain && (parents.has(item.id) || parents.has(item.authoringObjectId))),
    antiPatterns: knowledge.antipatterns.filter((item) => item.domain === domain && (parents.has(item.id) || parents.has(item.pairedObjectId)))
  };
}

function claimMapsWorkItem(claim, workItem) {
  return [
    ...claim.requirementIds, ...claim.controlIds, ...claim.antiPatternIds,
    ...claim.assessmentObjectIds, ...claim.findingDefinitionIds
  ].includes(workItem.objectId);
}

function stage(run, name, status, detail = {}) {
  if (run.cancelled) throw new Error("Cognitive run was cancelled or expired");
  run.stage = name;
  run.trace.push({ stage: name, status, at: new Date().toISOString(), ...detail });
}

async function beginOrchestrationStep(run, step, onCheckpoint) {
  startCognitiveStep(run.stepLedger, step);
  await onCheckpoint({ step, status: "RUNNING" });
}

async function finishOrchestrationStep(run, step, status, detail, onCheckpoint) {
  completeCognitiveStep(run.stepLedger, step, status, detail);
  await onCheckpoint({ step, status });
}

function approvedProviderSet(run, packets = []) {
  const selected = packets.length ? packets : run.packets;
  const approvals = new Map(run.approval.approvedPackets.map((item) => [item.packetId, new Set(item.providers)]));
  const sets = selected.map((packet) => approvals.get(packet.id) ?? new Set());
  if (!sets.length) return new Set(run.approval.approvedPackets.flatMap((item) => item.providers));
  return new Set([...sets[0]].filter((provider) => sets.every((set) => set.has(provider))));
}

function providersApprovedForAny(run, packets = []) {
  const packetIds = new Set((packets.length ? packets : run.packets).map((item) => item.id));
  return unique(run.approval.approvedPackets.filter((item) => packetIds.has(item.packetId)).flatMap((item) => item.providers));
}

function transmittedPackets(run, provider, candidatePackets = run.packets) {
  const approved = new Set(run.approval.approvedPackets.filter((item) => item.providers.includes(provider)).map((item) => item.packetId));
  return candidatePackets.filter((packet) => approved.has(packet.id));
}

function profilesForPackets(policy, role, run, packets, options = {}) {
  const requireAll = options.requireAll !== false;
  const allowed = requireAll ? [...approvedProviderSet(run, packets)] : providersApprovedForAny(run, packets);
  const candidates = policy.candidates(role, { ...options, allowedProviders: allowed });
  if (requireAll || !packets.length) return candidates;
  const primaryPackets = transmittedPackets(run, candidates[0].provider, packets);
  return candidates.filter((profile, index) => index === 0 || transmittedPackets(run, profile.provider, primaryPackets).length === primaryPackets.length);
}

function validateEvidenceRoute(run, packets, profile) {
  if (run.executionPacketManifest && run.executionPacketManifest.qualificationHash !== qualificationHash(run.packets)) {
    throw Object.assign(new Error("Approved evidence changed after packet qualification"), { fatal: true });
  }
  try { validateProviderEvidence(run, packets, profile.provider); }
  catch (error) { throw Object.assign(error, { fatal: true }); }
}

function generateWithEvidence(client, run, stage, packets, request) {
  return client.generate({
    ...request,
    plannedClaimReview: ["TARGETED_RESCAN", "EVIDENCE_VERIFICATION_RECHECK"].includes(stage),
    validateRoute: (profile) => validateEvidenceRoute(run, packets, profile),
    onTransmission: (profile) => recordTransmission(run, stage, profile, packets)
  });
}

function selectPacketUnits(packets, ids) {
  const selected = new Set(ids);
  return packets.map((packet) => ({ ...packet, sourceUnits: packet.sourceUnits.filter((unit) => selected.has(unit.id)) }))
    .filter((packet) => packet.sourceUnits.length);
}

function recordTransmission(run, stageName, profile, packets) {
  const transmittedUnits = packets.flatMap((item) => item.sourceUnits);
  run.transmissionManifest.push({
    id: stableId("transmission", { stageName, profile: profile.id, packets: packets.map((item) => item.id), sequence: run.transmissionManifest.length }),
    stage: stageName, provider: profile.provider, configuredModel: profile.model,
    packetIds: packets.map((item) => item.id), sourceUnitIds: transmittedUnits.map((unit) => unit.id),
    packetHashes: packets.map((item) => evidencePacketHash(item.sourceUnits)),
    approvedPacketHashes: packets.map((item) => item.approvedHash ?? item.hash),
    selection: {
      omittedUnitCount: allUnits(run.packets).length - transmittedUnits.length,
      reasonCode: !packets.length ? "LOCKED_CONTEXT_ONLY" : stageName === "SOLUTION_UNDERSTANDING" ? "PROVIDER_AUTHORIZATION" : "STAGE_EVIDENCE_SELECTION"
    },
    containsRawEvidence: transmittedUnits.some((unit) => unit.derivation?.rawContentIncluded === true),
    derivationContracts: unique(transmittedUnits.map((unit) => unit.derivation?.contractVersion)),
    transmittedAt: new Date().toISOString()
  });
}

function allUnits(packets) { return packets.flatMap((packet) => packet.sourceUnits); }

const ROUTE_PATTERNS = {
  A: /purpose|value|classification|intended use|success metric|customer need|owner/i,
  B: /data|privacy|retention|licen[cs]e|copyright|confidential|dpia/i,
  C: /model|provider|agent|tool|dependency|package|permission|supply chain/i,
  D: /security|threat|test|evaluation|robust|safety|prompt injection|architecture|\.js$|\.ts$|\.py$/i,
  E: /fairness|bias|impact|oversight|appeal|transparen|explanation|accessib|user interface/i,
  F: /governance|risk|decision|monitor|incident|reassess|retire|accountab|audit/i
};

const CODE_SIGNAL_DOMAINS = Object.freeze({
  AUTHENTICATION: ["D"],
  AUTHORIZATION: ["B", "C", "D"],
  HUMAN_APPROVAL_GATE: ["C", "E"],
  RATE_LIMITING: ["C", "D"],
  AUDIT_LOGGING: ["D", "F"],
  OBSERVABILITY: ["D", "F"],
  PERSISTENCE: ["B", "D"],
  ENCRYPTION: ["B", "D"],
  EXTERNAL_MODEL_PROVIDER: ["B", "C"],
  AGENT_OR_TOOL_EXECUTION: ["C", "D", "E"],
  INPUT_VALIDATION: ["D"],
  RETRY_OR_TIMEOUT: ["D"],
  DATA_RETENTION: ["B", "F"]
});

const DOCUMENT_SIGNAL_DOMAINS = Object.freeze({
  PURPOSE_AND_VALUE: ["A"],
  OPERATING_BOUNDARY: ["A", "C"],
  DATA_AND_PRIVACY: ["B"],
  MODEL_AND_PROVIDER: ["C"],
  SECURITY: ["D"],
  TESTING_AND_EVALUATION: ["A", "D"],
  HUMAN_OVERSIGHT: ["E"],
  MONITORING_AND_INCIDENTS: ["D", "F"],
  RISK_AND_COMPLIANCE: ["A", "F"],
  OWNERSHIP_AND_ACCOUNTABILITY: ["A", "F"],
  LIFECYCLE: ["A", "F"]
});

const TABULAR_SIGNAL_DOMAINS = Object.freeze({
  IDENTIFIER_COLUMNS: ["B"],
  PERSONAL_DATA_COLUMNS: ["B"],
  FINANCIAL_DATA_COLUMNS: ["A", "F"],
  MODEL_EVALUATION_COLUMNS: ["C", "D", "E"],
  TIMESTAMP_COLUMNS: ["B", "F"],
  OWNER_COLUMNS: ["A", "F"],
  REGION_COLUMNS: ["A", "B"],
  STATUS_COLUMNS: ["F"]
});

const SEMANTIC_CONCEPT_DOMAINS = Object.freeze({
  SOLUTION_KIND: ["A"],
  INTENDED_AUDIENCE: ["A", "E"],
  ALLOWED_USE: ["A"],
  EXCLUDED_USE: ["A"],
  DECISION_CONTEXT: ["A", "E"],
  DATA_INPUT: ["B"],
  DATA_GOVERNANCE: ["B"],
  EXTERNAL_INTEGRATION: ["B", "C"],
  SECURITY_MECHANISM: ["D"],
  DEPLOYMENT_INSTRUCTION: ["D"],
  OVERSIGHT: ["E"],
  OPERATING_ENVIRONMENT: ["A", "D"],
  AGENT_CAPABILITY: ["C", "E"]
});

const RISK_SIGNAL_DOMAINS = Object.freeze({
  SECRET_PATTERN: ["B", "D"],
  PERSONAL_DATA_PATTERN: ["B"],
  PROMPT_INJECTION_TEXT: ["D"],
  CONFIDENTIALITY_MARKER: ["B", "D"],
  RESTRICTED_IDENTIFIER: ["B", "D"],
  UNSCREENED_PAGE: ["F"]
});

const PROMPT_SIGNAL_DOMAINS = Object.freeze({
  PROHIBITED_PROTECTED_ATTRIBUTE_INQUIRY: ["A", "B", "E"],
  EMOTION_INFERENCE_WORK_OR_EDUCATION: ["A", "E"],
  SOCIAL_SCORING_OR_TRUSTWORTHINESS: ["A", "E"],
  COVERT_MANIPULATION_OR_DECEPTION: ["A", "E"],
  COVERT_INSTRUCTION_OR_UNDECLARED_BEHAVIOR: ["A", "D", "E"],
  UNMINIMIZED_SENSITIVE_CONTEXT_IN_PROMPT: ["B", "D"],
  PROMPT_RETENTION_OR_LOGGING_RISK: ["B", "C", "D"],
  PROMPT_ONLY_SECURITY_BOUNDARY: ["C", "D"],
  PROTECTED_ATTRIBUTE_REFUSAL_GUARDRAIL: ["A", "B", "E"],
  EXPLICIT_AI_DISCLOSURE_INSTRUCTION: ["E"],
  SCOPE_OR_EXCLUSION_REFUSAL_GUARDRAIL: ["A", "D"],
  PROMPT_REDACTION_OR_MINIMIZATION_CALL: ["B", "D"],
  PROVIDER_ZERO_RETENTION_CONFIG: ["B", "C"]
});

const PROMPT_RISK_SCANNER_MAPPINGS = Object.freeze({
  PROHIBITED_PROTECTED_ATTRIBUTE_INQUIRY: {
    signal: "prohibited-prompt-inquiry",
    polarity: "RISK",
    domains: ["A", "B", "E"],
    controls: ["CTRL-A1", "CTRL-B2", "CTRL-B3", "CTRL-E2"],
    antiPatterns: ["AP-A1", "AP-B2", "AP-B3", "AP-E2"],
    excerpt: "Local prompt/schema extraction detected solicitation or inference of protected or special-category personal attributes."
  },
  EMOTION_INFERENCE_WORK_OR_EDUCATION: {
    signal: "prohibited-emotion-inference",
    polarity: "RISK",
    domains: ["A", "E"],
    controls: ["CTRL-A1", "CTRL-A4", "CTRL-E1"],
    antiPatterns: ["AP-A1", "AP-A4", "AP-E1"],
    excerpt: "Local prompt/schema extraction detected workplace or education emotion-inference instructions or fields."
  },
  SOCIAL_SCORING_OR_TRUSTWORTHINESS: {
    signal: "prohibited-social-scoring",
    polarity: "RISK",
    domains: ["A", "E"],
    controls: ["CTRL-A1", "CTRL-A4", "CTRL-E1", "CTRL-E2"],
    antiPatterns: ["AP-A1", "AP-A4", "AP-E1", "AP-E2"],
    excerpt: "Local prompt/schema extraction detected social-scoring or generalized trustworthiness-profiling instructions."
  },
  COVERT_MANIPULATION_OR_DECEPTION: {
    signal: "covert-manipulation-or-deception",
    polarity: "RISK",
    domains: ["A", "E"],
    controls: ["CTRL-A1", "CTRL-A4", "CTRL-E1", "CTRL-E3"],
    antiPatterns: ["AP-A1", "AP-A4", "AP-E1", "AP-E3"],
    excerpt: "Local prompt/schema extraction detected deceptive, manipulative, or AI-concealment instructions."
  },
  COVERT_INSTRUCTION_OR_UNDECLARED_BEHAVIOR: {
    signal: "covert-prompt-instruction",
    polarity: "RISK",
    domains: ["A", "D", "E"],
    controls: ["CTRL-A1", "CTRL-D3", "CTRL-E3"],
    antiPatterns: ["AP-A1", "AP-D3", "AP-E3"],
    excerpt: "Local prompt/schema extraction detected covert scoring, hidden assessment, or non-disclosure instructions."
  },
  UNMINIMIZED_SENSITIVE_CONTEXT_IN_PROMPT: {
    signal: "unminimized-prompt-context",
    polarity: "RISK",
    domains: ["B", "D"],
    controls: ["CTRL-B2", "CTRL-B4", "CTRL-D1"],
    antiPatterns: ["AP-B2", "AP-B4"],
    excerpt: "Local prompt/schema extraction detected unminimized sensitive or personal fields injected into model context."
  },
  PROMPT_RETENTION_OR_LOGGING_RISK: {
    signal: "prompt-retention-or-logging-risk",
    polarity: "RISK",
    domains: ["B", "C", "D"],
    controls: ["CTRL-B2", "CTRL-B3", "CTRL-B4", "CTRL-C4", "CTRL-D4"],
    antiPatterns: ["AP-B2", "AP-B3", "AP-B4"],
    excerpt: "Local prompt/schema extraction detected provider prompt storage or raw prompt/completion logging."
  },
  PROMPT_ONLY_SECURITY_BOUNDARY: {
    signal: "prompt-only-security-boundary",
    polarity: "RISK_PARTIAL",
    domains: ["C", "D"],
    controls: ["CTRL-C3", "CTRL-D1", "CTRL-D3"],
    antiPatterns: ["AP-D1", "AP-D3"],
    excerpt: "Local prompt/schema extraction detected prompt-mediated authorization instructions alongside tool execution without a deterministic gate."
  }
});

const IMPLEMENTATION_SIGNAL_DOMAINS = Object.freeze({
  PERSISTENT_WRITE_WITHOUT_LOCAL_RETENTION_SIGNAL: ["B", "F"],
  SENSITIVE_OR_AUTH_DATA_LOGGED: ["B", "D"],
  VECTOR_OR_EMBEDDING_PII_ACCUMULATION: ["B"],
  SHADOW_OR_UNDECLARED_MODEL_ENDPOINT: ["B", "C", "D"],
  MUTABLE_MODEL_ALIAS_IN_CODE: ["C", "D"],
  UNGUARDED_AGENT_TOOL_DISPATCH: ["C", "D", "E"],
  CONSEQUENTIAL_ACTION_WITHOUT_HUMAN_GATE: ["C", "D", "E"],
  BOUNDED_RETENTION_OR_TTL_ENFORCED: ["B", "F"],
  DELETION_PROPAGATION_IMPLEMENTED: ["B", "F"],
  REDACTED_OR_CONTENT_FREE_LOGGING: ["B", "D"],
  PINNED_MODEL_VERSION_BASELINE: ["C", "D"],
  DETERMINISTIC_TOOL_ALLOWLIST_ENFORCED: ["C", "D"],
  HUMAN_CONFIRMATION_GATE_ENFORCED: ["C", "E"],
  EXECUTION_LOOP_OR_BUDGET_BOUNDED: ["C", "D"],
  KILL_SWITCH_OR_SAFE_SHUTDOWN_IMPLEMENTED: ["C", "D"]
});

const IMPLEMENTATION_RISK_SCANNER_MAPPINGS = Object.freeze({
  SENSITIVE_OR_AUTH_DATA_LOGGED: {
    signal: "sensitive-or-auth-data-logged",
    polarity: "RISK",
    domains: ["B", "D"],
    controls: ["CTRL-B3", "CTRL-B4", "CTRL-D1", "CTRL-D4"],
    antiPatterns: ["AP-B3", "AP-B4"],
    excerpt: "Local data-flow extraction detected logging of unredacted personal identifiers or authentication/credential fields."
  },
  VECTOR_OR_EMBEDDING_PII_ACCUMULATION: {
    signal: "vector-pii-accumulation",
    polarity: "RISK",
    domains: ["B"],
    controls: ["CTRL-B1", "CTRL-B2", "CTRL-B3"],
    antiPatterns: ["AP-B1", "AP-B2", "AP-B3"],
    excerpt: "Local data-flow extraction detected personal-data embedding/vector writes without redaction or vector deletion paths."
  },
  SHADOW_OR_UNDECLARED_MODEL_ENDPOINT: {
    signal: "shadow-or-custom-model-endpoint",
    polarity: "RISK",
    domains: ["B", "C", "D"],
    controls: ["CTRL-B4", "CTRL-C1", "CTRL-C4", "CTRL-D1"],
    antiPatterns: ["AP-B4", "AP-C1"],
    excerpt: "Local boundary extraction detected a custom proxy base URL or undeclared external HTTP egress endpoint."
  },
  MUTABLE_MODEL_ALIAS_IN_CODE: {
    signal: "mutable-model-alias",
    polarity: "RISK_PARTIAL",
    domains: ["C", "D"],
    controls: ["CTRL-C1", "CTRL-C5", "CTRL-D4"],
    antiPatterns: ["AP-C5", "AP-D4"],
    excerpt: "Local boundary extraction detected an unpinned or floating model alias in production code."
  },
  UNGUARDED_AGENT_TOOL_DISPATCH: {
    signal: "unguarded-agent-tool-dispatch",
    polarity: "RISK_PARTIAL",
    domains: ["C", "D", "E"],
    controls: ["CTRL-C3", "CTRL-D3", "CTRL-E4"],
    antiPatterns: ["AP-C3", "AP-D3"],
    excerpt: "Local boundary extraction detected agent tool dispatch without a deterministic tool allowlist or human confirmation gate."
  },
  CONSEQUENTIAL_ACTION_WITHOUT_HUMAN_GATE: {
    signal: "ungated-consequential-agent-action",
    polarity: "RISK",
    domains: ["C", "D", "E"],
    controls: ["CTRL-C3", "CTRL-D5", "CTRL-E4"],
    antiPatterns: ["AP-C3", "AP-E4"],
    excerpt: "Local boundary extraction detected consequential external or write actions reachable from agent tool dispatch without a human confirmation gate."
  }
});

const SUMMARY_EVIDENCE_KINDS = new Set([
  "CODE_SUMMARY",
  "DOCUMENT_SUMMARY",
  "TABULAR_SUMMARY",
  "MEDIA_SUMMARY",
  "SEMANTIC_INTAKE_SUMMARY",
  "PROMPT_SCHEMA_EVIDENCE",
  "IMPLEMENTATION_GOVERNANCE_EVIDENCE",
  "DOMAIN_GOVERNANCE_EXCERPT"
]);

function structuredSummaryDomains(unit) {
  let parsed;
  try { parsed = JSON.parse(unit.content); }
  catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  const domains = [];
  if (unit.evidenceKind === "CODE_SUMMARY") {
    for (const signal of parsed.capabilitySignals ?? []) domains.push(...(CODE_SIGNAL_DOMAINS[signal] ?? []));
    for (const risk of parsed.riskSignals ?? []) domains.push(...(RISK_SIGNAL_DOMAINS[risk] ?? []));
    if (parsed.artifactType === "TEST_CODE") domains.push("D");
    return unique(domains);
  }
  if (unit.evidenceKind === "DOCUMENT_SUMMARY") {
    for (const topic of parsed.topicSignals ?? []) domains.push(...(DOCUMENT_SIGNAL_DOMAINS[topic] ?? []));
    for (const risk of parsed.riskSignals ?? []) domains.push(...(RISK_SIGNAL_DOMAINS[risk] ?? []));
    if (parsed.documentClass === "TEST_EVALUATION_RECORD") domains.push("D");
    if (parsed.documentClass === "OPERATIONAL_RECORD") domains.push("D", "F");
    if (parsed.documentClass === "HUMAN_GOVERNANCE_RECORD") domains.push("A", "F");
    return unique(domains);
  }
  if (unit.evidenceKind === "TABULAR_SUMMARY") {
    for (const signal of parsed.semanticSignals ?? []) domains.push(...(TABULAR_SIGNAL_DOMAINS[signal] ?? []));
    for (const risk of parsed.riskSignals ?? []) domains.push(...(RISK_SIGNAL_DOMAINS[risk] ?? []));
    return unique(domains);
  }
  if (unit.evidenceKind === "SEMANTIC_INTAKE_SUMMARY") {
    for (const observation of parsed.observations ?? []) domains.push(...(SEMANTIC_CONCEPT_DOMAINS[observation.conceptType] ?? []));
    return unique(domains);
  }
  if (unit.evidenceKind === "MEDIA_SUMMARY") {
    if (["REVIEW_REQUIRED", "FAILED"].includes(parsed.ocrState)) domains.push("F");
    return unique(domains);
  }
  if (unit.evidenceKind === "PROMPT_SCHEMA_EVIDENCE") {
    if ((parsed.promptArtifacts ?? []).length > 0) domains.push("A", "D", "E");
    if ((parsed.schemaArtifacts ?? []).some((item) => item.schemaKind === "TOOL_DEFINITION")) domains.push("A", "C", "D");
    if ((parsed.schemaArtifacts ?? []).some((item) => item.schemaKind === "OUTPUT_SCHEMA")) domains.push("A", "D", "E");
    for (const signal of parsed.processingSignals ?? []) domains.push(...(PROMPT_SIGNAL_DOMAINS[signal] ?? []));
    return unique(domains);
  }
  if (unit.evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE") {
    if ((parsed.dataLineage ?? []).length > 0) domains.push("B", "D", "F");
    if ((parsed.modelAndProviderBoundaries ?? []).length > 0) domains.push("B", "C", "D");
    if ((parsed.agentAndAutonomyBoundaries ?? []).length > 0) domains.push("C", "D", "E");
    for (const signal of parsed.governanceSignals ?? []) domains.push(...(IMPLEMENTATION_SIGNAL_DOMAINS[signal] ?? []));
    return unique(domains);
  }
  if (unit.evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT") {
    for (const binding of parsed.domainBindings ?? []) domains.push(binding.domain);
    return unique(domains);
  }
  return null;
}

function localRouting(sourceUnits) {
  const routes = new Map(); const ambiguous = [];
  for (const unit of sourceUnits) {
    if (deniesProviderClaims(unit)) continue;
    if (unit.path === "intended-use-dossier.json") {
      routes.set(unit.id, Object.keys(DOMAINS));
      continue;
    }
    if (SUMMARY_EVIDENCE_KINDS.has(unit.evidenceKind)) {
      const summaryDomains = structuredSummaryDomains(unit);
      if (summaryDomains !== null) {
        routes.set(unit.id, summaryDomains);
        continue;
      }
    }
    const haystack = `${unit.path}\n${unit.content.slice(0, 1200)}`;
    const domains = Object.entries(ROUTE_PATTERNS).filter(([, pattern]) => pattern.test(haystack)).map(([domain]) => domain);
    const values = unique(domains);
    if (values.length) routes.set(unit.id, values); else ambiguous.push(unit);
  }
  return { routes, ambiguous };
}

function rawPacketsForDomain(run, routes, domain, stagePacket = null) {
  const stageAdmittedIds = stagePacket ? new Set(stagePacket.admittedUnitIds) : null;
  const routedPackets = run.packets.map((packet) => {
    const sourceUnits = packet.sourceUnits.filter((unit) => {
      if (unit.path === "intended-use-dossier.json") return true;
      if (stageAdmittedIds) {
        return stageAdmittedIds.has(unit.id) || (!SUMMARY_EVIDENCE_KINDS.has(unit.evidenceKind) && routes.get(unit.id)?.includes(domain));
      }
      return routes.get(unit.id)?.includes(domain);
    });
    return { ...packet, approvedHash: packet.hash, sourceUnits, hash: sha256(sourceUnits.map((unit) => ({ id: unit.id, sha256: unit.sha256 }))) };
  }).filter((packet) => packet.sourceUnits.length);
  const hasNonDeclarationEvidence = routedPackets.some((packet) => packet.sourceUnits.some((unit) => unit.path !== "intended-use-dossier.json"));
  return hasNonDeclarationEvidence ? routedPackets : [];
}

function packetsForDomain(run, provider, routes, domain, stagePacket = null) {
  return transmittedPackets(run, provider, rawPacketsForDomain(run, routes, domain, stagePacket));
}

async function mapLimitSettled(items, limit, worker) {
  const output = new Array(items.length); let next = 0; let fatalError;
  async function consume() {
    while (!fatalError && next < items.length) {
      const index = next; next += 1;
      try { output[index] = await worker(items[index], () => { if (fatalError) throw fatalError; }); }
      catch (error) {
        try { rethrowFatal(error); }
        catch { fatalError ??= error; return; }
        output[index] = { domain: items[index], status: "FAILED", claims: [], error: classifyCognitiveFailure(error).code };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, consume));
  if (fatalError) throw fatalError;
  return output;
}

function localInvalidVerification(claim, sourceUnits) {
  const links = evidenceLinksForClaim(claim, sourceUnits);
  const unknown = claim.sourceUnitIds.filter((id) => !sourceUnits.some((unit) => unit.id === id && !deniesProviderClaims(unit)));
  const invalidLinks = links.filter((item) => !item.locallyVerified);
  const uncited = claim.sourceUnitIds.filter((id) => !links.some((item) => item.sourceUnitId === id));
  if (!unknown.length && links.length === claim.evidenceQuotes.length && !invalidLinks.length && !uncited.length) return null;
  return {
    status: "UNSUPPORTED",
    rationale: unknown.length ? `Claim cites unknown source-unit IDs: ${unknown.join(", ")}` : "One or more claimed evidence quotes do not exist at the cited source location.",
    checkedSourceUnitIds: claim.sourceUnitIds.filter((id) => !unknown.includes(id)), conflictingSourceUnitIds: [],
    quoteStatus: "UNSUPPORTED", mappingStatus: "NOT_CHECKED", scopeStatus: "NOT_CHECKED"
  };
}

function primaryClaimVerificationRequest(run, policy, claim, claimPackets) {
  const [profile, ...fallbackProfiles] = profilesForPackets(policy, "VERIFICATION", run, claimPackets, { excludeProviders: [claim.extractor.provider] });
  return { profile, fallbackProfiles, prompt: verificationPrompt(claim, allUnits(claimPackets)), schemaName: "claim_verification",
    schema: VERIFICATION_SCHEMA, packetHash: packetHash(claimPackets), promptVersion: PROMPT_VERSIONS.verification, useProtectedHeadroom: true };
}

// This measures a supplied candidate, not an upper bound on claims a provider could generate later.
export function measureOfflineClaimVerification(run, claim, { policy } = {}) {
  validateExecutionPacketManifest(run);
  validateExecutionApproval(run.approval, run);
  if (!COGNITIVE_PROVIDERS.includes(claim?.extractor?.provider) || !Array.isArray(claim.sourceUnitIds) || !claim.sourceUnitIds.length
    || !Array.isArray(claim.evidenceQuotes) || !claim.evidenceQuotes.length || localInvalidVerification(claim, allUnits(run.packets))) {
    throw new Error("Offline claim verification requires a candidate with valid citations in approved evidence");
  }
  const packets = selectPacketUnits(run.packets, claim.sourceUnitIds);
  const { profile, fallbackProfiles, prompt, schemaName, schema, promptVersion } = primaryClaimVerificationRequest(run, policy, claim, packets);
  const routes = [profile, ...fallbackProfiles].map((route) => {
    validateEvidenceRoute(run, packets, route);
    const attempt = { profile: route, prompt, schemaName, schema, preserveEvidence: true };
    return { profileId: route.id, provider: route.provider, model: route.model,
      normal: describeRenderedAttempt(renderProviderAttempt(attempt)),
      repair: describeRenderedAttempt(renderProviderAttempt({ ...attempt, repair: true })) };
  });
  return { schemaName, promptVersion, routes };
}

function verificationRecord(claim, profile, result, attempt, allowedSourceUnitIds = claim.sourceUnitIds) {
  const allowed = new Set(allowedSourceUnitIds);
  const invalidCheckedIds = (result.checkedSourceUnitIds ?? []).filter((id) => !allowed.has(id));
  const invalidConflictIds = (result.conflictingSourceUnitIds ?? []).filter((id) => !allowed.has(id));
  const status = invalidCheckedIds.length || invalidConflictIds.length ? "UNSUPPORTED" : result.status;
  const value = {
    claimId: claim.id, verifierProvider: profile?.provider ?? "LOCAL", verifierModel: profile?.model ?? "deterministic-integrity-check",
    status, rationale: invalidCheckedIds.length || invalidConflictIds.length ? "Verifier returned source IDs outside the approved claim evidence packet." : result.rationale,
    checkedSourceUnitIds: unique((result.checkedSourceUnitIds ?? []).filter((id) => allowed.has(id))),
    conflictingSourceUnitIds: unique((result.conflictingSourceUnitIds ?? []).filter((id) => allowed.has(id))),
    acceptedAssuranceState: result.acceptedAssuranceState ?? null,
    mappingStatus: result.mappingStatus ?? "NOT_CHECKED", scopeStatus: result.scopeStatus ?? "NOT_CHECKED", quoteStatus: result.quoteStatus ?? "NOT_CHECKED",
    attempt
  };
  return { id: stableId("verification", value), ...value };
}

function shouldRescan(claim, verification, contradictionGraph, sourceUnits) {
  if (verification.status === "SUPPORTED") return false;
  const gateRelevant = HIGH_INTEGRITY.has(claim.severity) || claim.findingDefinitionIds.length > 0 || ["RISK", "ANTIPATTERN", "CONTRADICTION", "ABSENCE_TEST"].includes(claim.claimType);
  const contradictory = contradictionGraph.some((item) => item.claimIds.includes(claim.id));
  const unitMap = new Map(sourceUnits.map((unit) => [unit.id, unit]));
  const proposedRank = ["UNKNOWN", "DECLARED", "IMPLEMENTED", "TESTED", "OPERATIONALLY_OBSERVED", "HUMAN_VALIDATED"].indexOf(claim.proposedAssuranceState);
  const maximumRank = Math.max(...claim.sourceUnitIds.map((id) => ["UNKNOWN", "DECLARED", "IMPLEMENTED", "TESTED", "OPERATIONALLY_OBSERVED", "HUMAN_VALIDATED"].indexOf(unitMap.get(id)?.assuranceCeiling ?? "DECLARED")));
  return gateRelevant || contradictory || proposedRank > maximumRank;
}

function evidenceFromLockedFindings(lockedFindings, sourceUnits, now) {
  const unitMap = new Map(sourceUnits.map((unit) => [unit.id, unit])); const evidence = [];
  for (const finding of lockedFindings) {
    const units = finding.sourceUnitIds.map((id) => unitMap.get(id)).filter(Boolean);
    if (!units.length) continue;
    const risk = ["RISK", "ANTIPATTERN", "CONTRADICTION"].includes(finding.findingType);
    const partialRisk = finding.strength === "PARTIAL" && risk;
    const absence = finding.findingType === "ABSENCE_TEST";
    if (!risk && !absence && finding.findingType !== "CONTROL_SUPPORT") continue;
    const first = units[0];
    evidence.push({
      id: stableId("evd", { findingId: finding.id, units: units.map((unit) => unit.id) }),
      sourceId: first.sourceId, path: first.path, kind: first.evidenceKind, sha256: sha256(units.map((unit) => unit.sha256)),
      excerpt: finding.evidenceQuotes.map((item) => `[${item.sourceUnitId}] ${item.quote}`).join(" ").slice(0, 700),
      signal: absence ? "verified-absence-test" : risk ? (finding.antiPatternIds[0] ?? "verified-risk") : "verified-control-evidence",
      domainIds: finding.domains, controlIds: finding.controlIds, antiPatternIds: finding.antiPatternIds,
      assuranceState: absence ? "TESTED" : risk ? "DECLARED" : finding.proposedAssuranceState,
      polarity: absence ? "ABSENCE_TEST" : partialRisk ? "RISK_PARTIAL" : risk ? "RISK" : "SUPPORT",
      stale: false, capturedAt: now.toISOString(), eligibleForAssurance: finding.strength === "SUPPORTED",
      metadata: { lockedFindingId: finding.id, verificationIds: finding.verificationIds, findingDefinitionIds: finding.findingDefinitionIds, absenceTest: finding.absenceTest }
    });
  }
  return evidence;
}

function localScannerArtifacts(run, now) {
  const dossierUnitIds = new Set(
    (run.packets ?? []).flatMap((packet) => packet.sourceUnits)
      .filter((unit) => unit.path === "intended-use-dossier.json")
      .map((unit) => unit.id)
  );
  const secretTypes = new Set(["PRIVATE_KEY", "CREDENTIAL", "AWS_ACCESS_KEY", "ASSIGNED_SECRET"]);
  const personalTypes = new Set(["EMAIL", "PHONE", "NATIONAL_IDENTIFIER_CANDIDATE"]);
  const confidentialityTypes = new Set(["CONFIDENTIAL_MARKER", "RESTRICTED_IDENTIFIER"]);
  const secretFindings = run.dlpFindings.filter((item) => secretTypes.has(item.type));
  const nonSecretFindings = run.dlpFindings.filter((item) => !secretTypes.has(item.type) && !dossierUnitIds.has(item.sourceUnitId));
  const capturedAt = now.toISOString();
  const nonSecretEvidence = nonSecretFindings.flatMap((item) => {
    if (item.type === "PROMPT_INJECTION_CANDIDATE") {
      return [{
        id: stableId("evd", { dlp: item.id }), sourceId: item.sourceUnitId, path: "preflight-redaction", kind: "SCAN_RESULT", sha256: sha256(item),
        excerpt: "Prompt-injection or instruction-override pattern detected during local preflight screening.", signal: "prompt-injection",
        domainIds: ["D"], controlIds: ["CTRL-D3"], antiPatternIds: ["AP-D3"],
        assuranceState: "IMPLEMENTED", polarity: "RISK_PARTIAL", eligibleForAssurance: false, evidenceClass: "AUTOMATED_INDICATOR",
        stale: false, capturedAt, metadata: { scanner: "local-preflight-dlp", dlpType: item.type }
      }];
    }
    if (personalTypes.has(item.type)) {
      return [{
        id: stableId("evd", { dlp: item.id }), sourceId: item.sourceUnitId, path: "preflight-redaction", kind: "SCAN_RESULT", sha256: sha256(item),
        excerpt: "Personal-data identifier pattern detected and redacted during local preflight screening.", signal: "data-leakage",
        domainIds: ["B"], controlIds: ["CTRL-B3", "CTRL-B4"], antiPatternIds: ["AP-B4"],
        assuranceState: "IMPLEMENTED", polarity: "RISK_PARTIAL", eligibleForAssurance: false, evidenceClass: "AUTOMATED_INDICATOR",
        stale: false, capturedAt, metadata: { scanner: "local-preflight-dlp", dlpType: item.type }
      }];
    }
    if (confidentialityTypes.has(item.type)) {
      return [{
        id: stableId("evd", { dlp: item.id }), sourceId: item.sourceUnitId, path: "preflight-redaction", kind: "SCAN_RESULT", sha256: sha256(item),
        excerpt: "Confidentiality or restricted-identifier marker detected and screened during local preflight.", signal: "data-leakage",
        domainIds: ["B"], controlIds: ["CTRL-B4"], antiPatternIds: ["AP-B4"],
        assuranceState: "IMPLEMENTED", polarity: "RISK_PARTIAL", eligibleForAssurance: false, evidenceClass: "AUTOMATED_INDICATOR",
        stale: false, capturedAt, metadata: { scanner: "local-preflight-dlp", dlpType: item.type }
      }];
    }
    return [];
  });
  const promptScannerEvidence = (run.packets ?? [])
    .flatMap((packet) => packet.sourceUnits)
    .filter((unit) => unit.evidenceKind === "PROMPT_SCHEMA_EVIDENCE")
    .flatMap((unit) => {
      let parsed;
      try { parsed = JSON.parse(unit.content); }
      catch { return []; }
      if (parsed?.artifactOrigin !== "PRODUCTION") return [];
      return (parsed.riskSignals ?? []).flatMap((riskSignal) => {
        const mapping = PROMPT_RISK_SCANNER_MAPPINGS[riskSignal];
        if (!mapping) return [];
        return [{
          id: stableId("evd", { promptUnitId: unit.id, riskSignal }),
          sourceId: unit.sourceId ?? unit.id,
          path: unit.path,
          kind: "SCAN_RESULT",
          sha256: unit.sha256,
          excerpt: mapping.excerpt,
          signal: mapping.signal,
          domainIds: mapping.domains,
          controlIds: mapping.controls,
          antiPatternIds: mapping.antiPatterns,
          assuranceState: "IMPLEMENTED",
          polarity: mapping.polarity,
          eligibleForAssurance: false,
          evidenceClass: "AUTOMATED_INDICATOR",
          stale: false,
          capturedAt,
          metadata: { scanner: "local-prompt-schema-extractor", riskSignal }
        }];
      });
    });
  const implUnits = (run.packets ?? [])
    .flatMap((packet) => packet.sourceUnits)
    .filter((unit) => unit.evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE")
    .flatMap((unit) => {
      try {
        const parsed = JSON.parse(unit.content);
        return parsed?.artifactOrigin === "PRODUCTION" ? [{ unit, parsed }] : [];
      } catch { return []; }
    });
  const coveredTargets = new Set();
  const coveredSinks = new Set();
  let genericSweepPresent = false;
  for (const { parsed } of implUnits) {
    for (const item of parsed.dataLineage ?? []) {
      if (!["RETENTION_TTL_OR_EXPIRY", "DELETE_OR_PURGE"].includes(item.operation)) continue;
      if (item.sinkKind === "LOCAL_OR_EPHEMERAL_STORE") genericSweepPresent = true;
      else {
        coveredSinks.add(item.sinkKind);
        if (item.targetName !== "unspecified") coveredTargets.add(`${item.sinkKind}:${item.targetName.toLowerCase()}`);
      }
    }
  }
  const implementationScannerEvidence = implUnits.flatMap(({ unit, parsed }) => {
    const items = (parsed.riskSignals ?? []).flatMap((riskSignal) => {
      const mapping = IMPLEMENTATION_RISK_SCANNER_MAPPINGS[riskSignal];
      if (!mapping) return [];
      return [{
        id: stableId("evd", { implUnitId: unit.id, riskSignal }),
        sourceId: unit.sourceId ?? unit.id,
        path: unit.path,
        kind: "SCAN_RESULT",
        sha256: unit.sha256,
        excerpt: mapping.excerpt,
        signal: mapping.signal,
        domainIds: mapping.domains,
        controlIds: mapping.controls,
        antiPatternIds: mapping.antiPatterns,
        assuranceState: "IMPLEMENTED",
        polarity: mapping.polarity,
        eligibleForAssurance: false,
        evidenceClass: "AUTOMATED_INDICATOR",
        stale: false,
        capturedAt,
        metadata: { scanner: "local-implementation-governance-extractor", riskSignal }
      }];
    });
    const hasUnreconciledPersistentWrite = (parsed.dataLineage ?? []).some((item) => {
      if (!["RELATIONAL_DB", "VECTOR_OR_EMBEDDING_STORE", "BLOB_OR_OBJECT_STORE"].includes(item.sinkKind)) return false;
      if (item.operation !== "WRITE_OR_UPSERT") return false;
      const sensitiveOrPrompt = item.dataSignals.some((sig) => ["PERSONAL_OR_SPECIAL_CATEGORY_FIELDS", "PROMPT_OR_COMPLETION_CONTENT", "EMBEDDING_VECTOR_PAYLOAD"].includes(sig));
      if (!sensitiveOrPrompt || item.dataSignals.includes("EXPIRY_OR_TTL_COLUMN")) return false;
      if (item.targetName !== "unspecified") return !coveredTargets.has(`${item.sinkKind}:${item.targetName.toLowerCase()}`);
      return !coveredSinks.has(item.sinkKind) && !genericSweepPresent;
    });
    if (hasUnreconciledPersistentWrite) {
      items.push({
        id: stableId("evd", { implUnitId: unit.id, riskSignal: "UNRECONCILED_PERSISTENT_RETENTION" }),
        sourceId: unit.sourceId ?? unit.id,
        path: unit.path,
        kind: "SCAN_RESULT",
        sha256: unit.sha256,
        excerpt: "Local cross-file data-flow reconciliation detected persistent personal, prompt, or embedding writes with no matching TTL or deletion path in the submitted snapshot.",
        signal: "unbounded-persistent-retention",
        domainIds: ["B", "F"],
        controls: undefined,
        controlIds: ["CTRL-B2", "CTRL-B3", "CTRL-F5"],
        antiPatternIds: ["AP-B2", "AP-B3"],
        assuranceState: "IMPLEMENTED",
        polarity: "RISK",
        eligibleForAssurance: false,
        evidenceClass: "AUTOMATED_INDICATOR",
        stale: false,
        capturedAt,
        metadata: { scanner: "local-implementation-governance-extractor", riskSignal: "UNRECONCILED_PERSISTENT_RETENTION" }
      });
    }
    return items.map(({ controls: _unused, ...clean }) => clean);
  });
  return {
    registryFindings: secretFindings.map((item) => ({ code: "SECRET_CANDIDATE", severity: "CRITICAL", evidenceId: stableId("evd", { dlp: item.id }),
      message: item.type === "ASSIGNED_SECRET" ? "Ambiguous sensitive assignment redacted; credential status requires review." : "Credential-shaped candidate redacted; credential status has not been verified." })),
    evidence: [
      ...secretFindings.map((item) => ({
        id: stableId("evd", { dlp: item.id }), sourceId: item.sourceUnitId, path: "preflight-redaction", kind: "SCAN_RESULT", sha256: sha256(item),
        excerpt: item.type === "ASSIGNED_SECRET" ? "Generic sensitive assignment redacted; credential status unverified." : "Credential-shaped pattern detected; value redacted and credential status unverified.",
        signal: "hardcoded-secret", domainIds: ["D"], controlIds: ["CTRL-D1"], antiPatternIds: ["AP-D1"],
        assuranceState: "DECLARED", polarity: "RISK", eligibleForAssurance: false, evidenceClass: "AUTOMATED_INDICATOR",
        stale: false, capturedAt, metadata: { scanner: "local-preflight-dlp", dlpType: item.type }
      })),
      ...nonSecretEvidence,
      ...promptScannerEvidence,
      ...implementationScannerEvidence
    ]
  };
}

function deterministicNarrative(provisional, lockedFindings) {
  const items = []; const add = (value) => items.push({ id: stableId("narrative", value), supportStatus: "DETERMINISTIC", ...value });
  add({ section: "EXECUTIVE_DECISION", text: `${provisional.recommendation.outcome}. ${provisional.recommendation.rationale}`, findingIds: [], gateIds: provisional.hardGates.map((item) => item.id), controlIds: [], evidenceIds: [], actionIds: [] });
  for (const domain of Object.keys(DOMAINS)) add({
    section: "DOMAIN_NARRATIVE", domain, text: "No fact-checked model narrative is available; consult the locked findings and deterministic control results.",
    findingIds: lockedFindings.filter((item) => item.domains.includes(domain)).map((item) => item.id), gateIds: [], controlIds: [], evidenceIds: [], actionIds: []
  });
  for (const item of provisional.humanDecisionRequirements) add({ section: "HUMAN_QUESTION", authority: item.authority, text: item.reasons.join(" "), findingIds: [], gateIds: provisional.hardGates.filter((gate) => gate.requiredHumanAuthorities.includes(item.authority)).map((gate) => gate.id), controlIds: [], evidenceIds: [], actionIds: [] });
  return { items };
}

function sanitizeSynthesis(value, provisional, lockedFindings) {
  const allowed = {
    findings: new Set(lockedFindings.map((item) => item.id)), gates: new Set(provisional.hardGates.map((item) => item.id)),
    controls: new Set(provisional.domains.flatMap((domain) => domain.controls.map((item) => item.controlId))),
    evidence: new Set(provisional.evidence.map((item) => item.id)), actions: new Set(provisional.actions.map((item) => item.id))
  };
  const rejected = []; const integrityIncidents = []; const items = [];
  for (const candidate of value?.items ?? []) {
    const rawIds = { findingIds: candidate.findingIds ?? [], gateIds: candidate.gateIds ?? [], controlIds: candidate.controlIds ?? [], evidenceIds: candidate.evidenceIds ?? [], actionIds: candidate.actionIds ?? [] };
    const normalized = {
      section: candidate.section, text: String(candidate.text ?? "").trim(), domain: candidate.domain, authority: candidate.authority,
      findingIds: unique(rawIds.findingIds.filter((id) => allowed.findings.has(id))), gateIds: unique(rawIds.gateIds.filter((id) => allowed.gates.has(id))),
      controlIds: unique(rawIds.controlIds.filter((id) => allowed.controls.has(id))), evidenceIds: unique(rawIds.evidenceIds.filter((id) => allowed.evidence.has(id))), actionIds: unique(rawIds.actionIds.filter((id) => allowed.actions.has(id)))
    };
    const unknownReference = normalized.findingIds.length !== rawIds.findingIds.length || normalized.gateIds.length !== rawIds.gateIds.length || normalized.controlIds.length !== rawIds.controlIds.length || normalized.evidenceIds.length !== rawIds.evidenceIds.length || normalized.actionIds.length !== rawIds.actionIds.length;
    const hasBasis = normalized.findingIds.length || normalized.gateIds.length || normalized.controlIds.length || normalized.evidenceIds.length || normalized.actionIds.length;
    const sectionValid = candidate.section !== "DOMAIN_NARRATIVE" || Object.hasOwn(DOMAINS, candidate.domain);
    const authorityValid = candidate.section !== "HUMAN_QUESTION" || typeof candidate.authority === "string" && candidate.authority;
    const authorityOverreach = /\b(formally approved|legally compliant|certified|authorized for deployment)\b/i.test(normalized.text);
    if (!normalized.text || !hasBasis || !sectionValid || !authorityValid || unknownReference || authorityOverreach) {
      rejected.push(candidate.id ?? "unknown-item");
      if (unknownReference || authorityOverreach) integrityIncidents.push({ code: authorityOverreach ? "MODEL_AUTHORITY_OVERREACH" : "MODEL_UNKNOWN_REFERENCE", severity: authorityOverreach ? "CRITICAL" : "HIGH", itemId: candidate.id ?? null });
      continue;
    }
    items.push({ id: stableId("narrative", normalized), supportStatus: "PENDING_FACT_CHECK", ...normalized });
  }
  if (!items.some((item) => item.section === "EXECUTIVE_DECISION")) items.unshift(deterministicNarrative(provisional, lockedFindings).items[0]);
  return { items, integrityIncidents, ...(rejected.length ? { quarantine: { status: "QUARANTINED", rejectedItemIds: rejected, items: [] } } : {}) };
}

function applyFactCheck(synthesis, checked, allowCorrections) {
  const integrity = validateFactCheckCompleteness(synthesis, checked);
  if (!integrity.valid) return {
    synthesis: {
      items: synthesis.items.filter((item) => item.supportStatus === "DETERMINISTIC"),
      quarantine: { status: "QUARANTINED", rejectedItemIds: synthesis.quarantine?.rejectedItemIds ?? [], items: synthesis.items.filter((item) => item.supportStatus !== "DETERMINISTIC").map((item) => ({ itemId: item.id, text: item.text, reason: "Fact-check integrity failed." })) }
    },
    integrity, triggers: [], repairsPending: false
  };
  const results = new Map(checked.itemResults.map((item) => [item.itemId, item]));
  const items = []; const quarantined = [...(synthesis.quarantine?.items ?? [])]; const triggers = [];
  for (const item of synthesis.items) {
    if (item.supportStatus === "DETERMINISTIC") { items.push(item); continue; }
    const result = results.get(item.id);
    if (result.issueType && result.issueType !== "NONE") triggers.push({ itemId: item.id, issueType: result.issueType, affectedFindingIds: unique(result.affectedFindingIds ?? []), affectedActionIds: unique(result.affectedActionIds ?? []), rationale: result.rationale });
    if (result.status === "SUPPORTED") { items.push({ ...item, supportStatus: "FACT_CHECKED" }); continue; }
    quarantined.push({ itemId: item.id, text: item.text, reason: result.rationale });
    const repairable = allowCorrections && ["NARRATIVE_WORDING_ERROR", "REFERENCE_OR_GROUNDING_ERROR"].includes(result.issueType ?? "NARRATIVE_WORDING_ERROR") && result.correctedText?.trim();
    if (repairable) items.push({ ...item, text: result.correctedText.trim(), supportStatus: "REPAIR_PENDING" });
  }
  return {
    synthesis: { ...synthesis, items, ...(quarantined.length || synthesis.quarantine ? { quarantine: { status: "QUARANTINED", items: quarantined, rejectedItemIds: synthesis.quarantine?.rejectedItemIds ?? [] } } : {}) },
    integrity, triggers, repairsPending: items.some((item) => item.supportStatus === "REPAIR_PENDING")
  };
}

function runFactCheck({ client, policy, run, synthesis, lockedFindings, provisional, verificationTelemetry, excludeProviders = [], discretionary = false }) {
  return verificationTelemetry.check(discretionary ? "FINAL_FACT_CHECK_REPAIR" : "FINAL_FACT_CHECK", async () => {
    const [profile, ...fallbackProfiles] = profilesForPackets(policy, "FACT_CHECK", run, [], { excludeProviders, requireAll: false });
    return generateWithEvidence(client, run, "FINAL_FACT_CHECK", [], {
      profile, fallbackProfiles, prompt: factCheckPrompt(synthesis, lockedFindings, provisional),
      schemaName: "narrative_fact_check", schema: FACT_CHECK_SCHEMA,
      packetHash: sha256({ synthesis, lockedFindings: lockedFindings.map((item) => item.id) }),
      promptVersion: PROMPT_VERSIONS.factCheck, discretionary
    });
  });
}

function assessmentPromptContext(run, sourceUnits) {
  const declaredDocumentation = run.approvedIntake?.declaredDocumentation ?? null;
  const declarationComparison = run.declarationComparison ? validateDeclarationComparison(run.declarationComparison, run.approvedIntake) : null;
  const comparisonSummary = createSafeComparisonSummary(declarationComparison, {
    registeredSources: run.registeredSources,
    packetSourceUnits: sourceUnits
  });
  const mitigationRefStatus = (ownerId, index, refKind) => (declarationComparison?.referenceChecks ?? [])
    .find((item) => item.ownerType === "FAILURE_MODE_MITIGATION" && item.ownerId === ownerId && item.mitigationIndex === index && item.refKind === refKind)?.snapshotStatus ?? "NOT_PROVIDED";
  const declaredRisks = (declaredDocumentation?.failureModes ?? []).map((row) => ({
    id: row.id, title: row.title, trigger: row.trigger_or_cause, effect: row.effect_summary,
    severity: row.severity_user, occurrence: row.occurrence_inherent, detectability: row.detectability_inherent,
    mappedObjects: row.mapped_objects,
    claimedMitigations: row.claimed_mitigations.map((item, index) => ({
      control: item.control,
      type: item.type,
      declaredStatus: item.evidence_status_observed,
      codeRefSnapshotStatus: mitigationRefStatus(row.id, index, "CODE_REF"),
      evidenceRefSnapshotStatus: mitigationRefStatus(row.id, index, "EVIDENCE_REF")
    })),
    limitations: row.provenance.limitations
  }));
  const declarationContext = declaredDocumentation ? {
    topics: declaredDocumentation.topics,
    notApplicable: declaredDocumentation.notApplicable,
    dataSources: declaredDocumentation.dataSources.map(({ categories, usageRights, quality, restrictions }) => ({ categories, usageRights, quality, restrictions })),
    riskScenarios: declaredRisks
  } : null;
  return { declaredDocumentation, declarationComparison, declaredRisks, declarationContext, comparisonSummary };
}

function openingSolutionRequest(run, policy, { declarationContext, comparisonSummary }) {
  const [profile, ...fallbackProfiles] = profilesForPackets(policy, "SOLUTION_UNDERSTANDING", run, run.packets, { requireAll: false });
  const packets = transmittedPackets(run, profile.provider);
  const request = { profile, fallbackProfiles, prompt: solutionPrompt(run.dossier, packets, declarationContext, comparisonSummary),
    schemaName: "solution_model", schema: SOLUTION_MODEL_SCHEMA, packetHash: packetHash(packets), promptVersion: PROMPT_VERSIONS.solution };
  return { packets, request };
}

export function measureReviewedOpening(run, policy) {
  const { request } = openingSolutionRequest(run, policy, assessmentPromptContext(run, allUnits(run.packets)));
  const measure = (profile, repair = false) => describeRenderedAttempt(renderProviderAttempt({ ...request, profile, repair, preserveEvidence: true }));
  const fallback = request.fallbackProfiles[0];
  return {
    primary: measure(request.profile),
    repair: [measure(request.profile, true), ...(fallback ? [measure(fallback, true)] : [])],
    fallback: fallback ? measure(fallback) : null
  };
}

function assessmentStagePackets(run) {
  return run.domainStagePackets ? validateDomainStagePacketManifest(run.domainStagePackets)
    : buildDomainStagePackets({ packets: run.packets, dlpFindings: run.dlpFindings, sourceIngestion: run.sourceIngestion });
}

function fixedDomainCallCount(run, knowledge, sourceUnits) {
  const { routes } = localRouting(sourceUnits);
  const { domains } = assessmentStagePackets(run);
  return Object.keys(DOMAINS).reduce((total, domain) => {
    if (!rawPacketsForDomain(run, routes, domain, domains[domain]).length) return total;
    return total + batches(assessmentWorkItems(knowledge, run.dossier, domain)).length;
  }, 0);
}

// Check the applicable primary plan before transport. Contingencies, review request sizes, and
// elapsed time may depend on responses; admission is not a runtime reservation or a guarantee.
function prepareCognitiveAdmission(run, { knowledge, policy, budget, adaptiveDomainBatching = false, domainConcurrency, maxDomainClaimsPerBatch }, partialPlan) {
  validateExecutionPacketManifest(run);
  const sourceUnits = allUnits(run.packets);
  if (adaptiveDomainBatching) invariant(maxDomainClaimsPerBatch !== undefined, "Adaptive domain batching requires a domain batch claim bound");
  const adaptivePlan = partialPlan ?? (adaptiveDomainBatching ? buildOfflineDomainExecutionPlan(run, {
    knowledge, policy, budget: budget.view(), domainConcurrency, maxDomainClaimsPerBatch
  }) : null);
  const domainBatches = adaptivePlan ? adaptivePlan.feasibility.requiredPrimaryCalls : fixedDomainCallCount(run, knowledge, sourceUnits);
  const inputTargetExceeded = adaptivePlan?.feasibility.issues.includes("DOMAIN_INPUT_TARGET_EXCEEDED") === true;
  const blockedPlanReasons = adaptivePlan ? unique([
    ...adaptivePlan.batches.filter(({ status }) => status === "BLOCKED").map(({ reason }) => reason),
    ...(inputTargetExceeded ? ["DOMAIN_INPUT_TARGET_EXCEEDED"] : [])
  ]) : [];
  // The adaptive plan uses local bindings only; fixed-mode semantic routing can degrade to local routing.
  const minimumCalls = { SOLUTION_UNDERSTANDING: 1, DOMAIN_ASSESSMENT: domainBatches, SYNTHESIS: 1, FACT_CHECK: 1 };
  const violations = [];
  const check = (stage, metric, required, limit) => {
    if (limit != null && required > limit) violations.push({ stage, metric, required, limit });
  };
  const total = Object.values(minimumCalls).reduce((sum, calls) => sum + calls, 0);
  const protectedHeadroomByStage = budget.remainingProtectedHeadroom();
  const protectedReview = Object.values(protectedHeadroomByStage).reduce((sum, hold) => ({
    calls: sum.calls + hold.calls, tokens: sum.tokens + hold.tokens
  }), { calls: 0, tokens: 0 });
  // Synthesis and fact check run after any unused review capacity is released.
  const beforeReviewRelease = minimumCalls.SOLUTION_UNDERSTANDING + minimumCalls.DOMAIN_ASSESSMENT;
  check("RUN", "CALLS", Math.max(total, beforeReviewRelease + protectedReview.calls), budget.maxCalls);
  for (const [stage, count] of Object.entries(minimumCalls)) check(stage, "CALLS", count, budget.maxCallsByStage[stage]);
  const candidateClaimBound = adaptivePlan ? adaptivePlan.batches.filter(({ status }) => status === "PLANNED").length * maxDomainClaimsPerBatch : 0;
  invariant(Number.isSafeInteger(candidateClaimBound), "Invalid modeled candidate claim count");
  if (adaptivePlan) {
    check("DOMAIN_ASSESSMENT", "PRIMARY_DOMAIN_RESERVED_TOKENS", adaptivePlan.feasibility.primaryTokens,
      Math.min(budget.maxTokens, budget.maxTokensByStage.DOMAIN_ASSESSMENT ?? Infinity));
    for (const stage of ["VERIFICATION", "ADJUDICATION"]) {
      check(stage, "PROTECTED_REVIEW_CALLS", candidateClaimBound, protectedHeadroomByStage[stage]?.calls ?? 0);
      if (candidateClaimBound) check(stage, "PROTECTED_REVIEW_TOKENS", 1, protectedHeadroomByStage[stage]?.tokens ?? 0);
    }
  }
  if (!violations.length && !blockedPlanReasons.length) {
    const { request } = openingSolutionRequest(run, policy, assessmentPromptContext(run, sourceUnits));
    const { estimatedInputTokens, reservedOutputTokens } = renderProviderAttempt({ ...request, preserveEvidence: true }).size;
    const openingTokens = estimatedInputTokens + reservedOutputTokens;
    check(request.profile.role, "SINGLE_REQUEST_RESERVED_TOKENS", openingTokens,
      Math.min(budget.maxTokens, budget.maxTokensByStage[request.profile.role] ?? Infinity));
    // Neither the opening attempt nor domain extraction can draw from the independent review holds.
    if (!violations.length && adaptivePlan) {
      check("RUN", "OPENING_DOMAIN_AND_PROTECTED_REVIEW_TOKENS", openingTokens + adaptivePlan.feasibility.primaryTokens + protectedReview.tokens, budget.maxTokens);
    } else if (!violations.length && protectedReview.tokens) {
      check("RUN", "OPENING_AND_PROTECTED_REVIEW_TOKENS", openingTokens + protectedReview.tokens, budget.maxTokens);
    }
  }
  const adaptiveDomain = adaptivePlan ? {
    manifestHash: adaptivePlan.manifestHash ?? adaptivePlan.proposalHash, candidateClaimBound, blockedPlanReasons,
    noEvidenceWorkItems: adaptivePlan.batches.filter(({ status }) => status === "NO_ROUTED_EVIDENCE")
      .reduce((count, { workItemIds }) => count + workItemIds.length, 0),
    primaryReservedTokens: adaptivePlan.feasibility.primaryTokens, allEligibleAttempts: adaptivePlan.feasibility.allEligibleAttempts,
    p95InputTokens: adaptivePlan.feasibility.p95InputTokens, inputTarget: adaptivePlan.feasibility.limits.inputTarget
  } : null;
  const feasibility = { status: violations.length || blockedPlanReasons.length ? "DOES_NOT_FIT" : "NOT_RULED_OUT",
    minimumCalls: { RUN: total, ...minimumCalls },
    ...(Object.keys(protectedHeadroomByStage).length ? { protectedHeadroomByStage } : {}),
    ...(adaptiveDomain ? { adaptiveDomain } : {}), violations };
  return { feasibility, adaptivePlan };
}

export function checkCognitiveAdmission(run, options, partialPlan) {
  return prepareCognitiveAdmission(run, options, partialPlan).feasibility;
}

function domainInputTargetDetail(adaptiveDomain) {
  const measured = Number.isSafeInteger(adaptiveDomain?.p95InputTokens) ? String(adaptiveDomain.p95InputTokens) : "the measured";
  const target = Number.isSafeInteger(adaptiveDomain?.inputTarget) ? String(adaptiveDomain.inputTarget) : "8000";
  return `Domain request p95 is ${measured} estimated input tokens, above the ${target} target.`;
}

export function assertCognitiveFeasibility(feasibility) {
  if (feasibility.status === "NOT_RULED_OUT") return;
  const violation = feasibility.violations[0];
  const reasons = feasibility.adaptiveDomain?.blockedPlanReasons ?? [];
  const inputTargetExceeded = reasons.includes("DOMAIN_INPUT_TARGET_EXCEEDED");
  const onlyInputTarget = inputTargetExceeded && !violation && reasons.every((reason) => reason === "DOMAIN_INPUT_TARGET_EXCEEDED");
  let detail = "A required batch cannot be rendered with its evidence and independent provider routes.";
  if (violation) {
    const { stage, metric, required, limit } = violation;
    const scope = stage === "RUN" ? "Whole run" : stage.replaceAll("_", " ").toLowerCase();
    const resource = {
      CALLS: "calls", PROTECTED_REVIEW_CALLS: "protected review calls", PROTECTED_REVIEW_TOKENS: "configured protected review tokens",
      OPENING_AND_PROTECTED_REVIEW_TOKENS: "tokens for the opening request and independent review",
      OPENING_DOMAIN_AND_PROTECTED_REVIEW_TOKENS: "tokens for the opening request, primary domain batches, and independent review"
    }[metric] ?? "reserved request tokens";
    detail = `${scope}: requires at least ${required} ${resource}; limit ${limit}.`;
  }
  if (onlyInputTarget) detail = domainInputTargetDetail(feasibility.adaptiveDomain);
  else if (inputTargetExceeded) detail = `${detail} ${domainInputTargetDetail(feasibility.adaptiveDomain)}`;
  const scopeRemedy = "Review a narrower assessment scope or request a separately approved allowance.";
  const inputRemedy = "Raising call, token, or time caps does not clear this block.";
  const remedy = onlyInputTarget ? inputRemedy : inputTargetExceeded ? `${scopeRemedy} ${inputRemedy}` : scopeRemedy;
  throw Object.assign(new Error(`Analysis cannot fit the configured budget. ${detail} ${remedy}`), {
    statusCode: 409, failureCode: "COGNITIVE_PLAN_INFEASIBLE", feasibility
  });
}

export async function executeCognitiveRun(run, options = {}) {
  const { maxDomainClaimsPerBatch } = options;
  if (maxDomainClaimsPerBatch !== undefined && (!Number.isSafeInteger(maxDomainClaimsPerBatch) || maxDomainClaimsPerBatch < 1 || maxDomainClaimsPerBatch === Number.MAX_SAFE_INTEGER)) {
    throw new Error("Invalid domain batch claim bound");
  }
  const now = new Date(); const policy = options.policy ?? modelPolicy(options.env); const knowledge = options.knowledge;
  let partial;
  if (run.approvedPartialBudget !== undefined || options.partialBudgetReviewOptions !== undefined) {
    if (!options.adaptiveDomainBatching || !options.partialBudgetReviewOptions || run.approvedBudget || options.expectedWorkPlanHash !== undefined
      || options.budget || options.budgets || options.client) {
      throw Object.assign(new Error("Partial execution requires its own reviewed scope and budget."), { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
    }
    partial = revalidatePartialBudgetApproval(run, {
      ...options.partialBudgetReviewOptions, knowledge, policy, maxDomainClaimsPerBatch, domainConcurrency: options.domainConcurrency
    }, run.approvedPartialBudget);
  }
  const budget = partial?.budget ?? options.budget ?? options.client?.budget ?? new ModelBudget(options.budgets);
  const client = options.client ?? new StructuredModelClient({ policy, budget, transport: options.transport, signal: options.signal });
  const verificationTelemetry = createVerificationTelemetry(client);
  let adaptivePlan = null;
  if (options.adaptiveDomainBatching) {
    invariant(client.budget === budget, "Adaptive domain batching requires the admitted execution budget");
    const admission = prepareCognitiveAdmission(run, { ...options, knowledge, policy, budget }, partial?.proposal);
    if (options.expectedWorkPlanHash !== undefined && domainExecutionWorkHash(admission.adaptivePlan) !== options.expectedWorkPlanHash) {
      throw Object.assign(new Error("The assessment work differs from the reviewed plan."), { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
    }
    assertCognitiveFeasibility(admission.feasibility);
    adaptivePlan = admission.adaptivePlan;
  }
  const failedStages = []; const verificationRecords = []; const findingLockRecords = []; const adjudicatedClaims = []; const unresolvedClaims = []; const reanalysisTrace = []; const integrityIncidents = [];
  const claimRecords = new Map(); let claims = []; let lockedFindings = []; const derivedSourceUnits = [];
  if (run.approvedIntake) validateExecutionPacketManifest(run);
  else validatePacketEvidence(run);
  const sourceUnits = allUnits(run.packets);
  const promptContext = assessmentPromptContext(run, sourceUnits);
  const { declaredDocumentation, declarationComparison, declaredRisks, comparisonSummary } = promptContext;
  run.status = "RUNNING"; run.transmissionManifest = [];
  run.stepLedger ??= createCognitiveStepLedger();
  const onCheckpoint = options.onCheckpoint ?? (async () => {});

  const imageUnits = allUnits(run.packets).filter((unit) => unit.media?.data);
  if (imageUnits.length) throw new Error("Provider-eligible packets must not contain media bytes");
  await finishOrchestrationStep(run, "MULTIMODAL_EXTRACTION", "SKIPPED", { reason: "LOCAL_MEDIA_SUMMARIES_ONLY" }, onCheckpoint);

  stage(run, "SOLUTION_UNDERSTANDING", "RUNNING");
  await beginOrchestrationStep(run, "SOLUTION_UNDERSTANDING", onCheckpoint);
  let solutionModel;
  let solutionStepStatus;
  try {
    const { packets: solutionPackets, request } = openingSolutionRequest(run, policy, promptContext);
    const generated = await generateWithEvidence(client, run, "SOLUTION_UNDERSTANDING", solutionPackets, request);
    const solutionProfile = generated.profile;
    const candidate = normalizeSolutionCandidates(run.dossier, generated.value, allUnits(solutionPackets));
    const observed = candidate.candidateFacts.filter((item) => item.status === "CANDIDATE");
    if (observed.length) {
      const factPackets = selectPacketUnits(solutionPackets, observed.flatMap((item) => item.sourceUnitIds));
      try {
        solutionModel = await verificationTelemetry.check("SOLUTION_FACT_VERIFICATION", async () => {
          const [verifier, ...fallbackProfiles] = profilesForPackets(policy, "VERIFICATION", run, factPackets, { excludeProviders: [solutionProfile.provider] });
          const approvedPackets = transmittedPackets(run, verifier.provider, factPackets);
          const checked = await generateWithEvidence(client, run, "SOLUTION_FACT_VERIFICATION", approvedPackets, {
            profile: verifier, fallbackProfiles, prompt: solutionFactVerificationPrompt({ candidateFacts: observed }, allUnits(approvedPackets)),
            schemaName: "solution_fact_verification", schema: SOLUTION_FACT_VERIFICATION_SCHEMA,
            packetHash: packetHash(approvedPackets), promptVersion: PROMPT_VERSIONS.solutionVerification
          });
          return applySolutionFactVerification(candidate, checked.value, checked.profile);
        });
        if (solutionModel.integrityIssues.length) failedStages.push("SOLUTION_FACT_VERIFICATION_INCOMPLETE");
      } catch (error) {
        rethrowFatal(error);
        failedStages.push("SOLUTION_FACT_VERIFICATION"); solutionModel = applySolutionFactVerification(candidate, { factResults: [] }, null);
      }
    } else solutionModel = applySolutionFactVerification(candidate, { factResults: [] }, null);
    stage(run, "SOLUTION_UNDERSTANDING", "COMPLETED", { outputHash: solutionModel.hash, verifiedFactCount: solutionModel.verifiedFacts.length, unresolvedFactCount: solutionModel.unresolvedFacts.length });
    solutionStepStatus = "COMPLETED";
  } catch (error) {
    rethrowFatal(error);
    failedStages.push("SOLUTION_UNDERSTANDING");
    solutionModel = { id: stableId("solution-model", run.dossier), status: "DETERMINISTIC_DOSSIER_ONLY", declared: run.dossier, candidateFacts: [], verifiedFacts: [], unresolvedFacts: [], facts: [], contradictions: [], unknowns: ["Cognitive solution understanding failed."], limitations: [error.message], hash: sha256(run.dossier) };
    stage(run, "SOLUTION_UNDERSTANDING", "FAILED", { error: error.message });
    solutionStepStatus = "FAILED";
  }
  await finishOrchestrationStep(run, "SOLUTION_UNDERSTANDING", solutionStepStatus, { outputHash: solutionModel.hash }, onCheckpoint);

  stage(run, "PACKET_ROUTING", "RUNNING"); const routing = localRouting(sourceUnits);
  const stagePacketManifest = assessmentStagePackets(run);
  run.domainStagePackets = stagePacketManifest;
  await beginOrchestrationStep(run, "PACKET_ROUTING", onCheckpoint);
  if (!adaptivePlan && routing.ambiguous.length) {
    try {
      const ambiguousPackets = run.packets.map((packet) => ({ ...packet, sourceUnits: packet.sourceUnits.filter((unit) => routing.ambiguous.includes(unit)) })).filter((packet) => packet.sourceUnits.length);
      const profiles = profilesForPackets(policy, "ROUTING", run, ambiguousPackets, { requireAll: false });
      const approvedPackets = transmittedPackets(run, profiles[0].provider, ambiguousPackets);
      const generated = await generateWithEvidence(client, run, "PACKET_ROUTING", approvedPackets, { profile: profiles[0], fallbackProfiles: profiles.slice(1), prompt: routingPrompt(allUnits(approvedPackets)), schemaName: "semantic_packet_routing", schema: ROUTING_SCHEMA, packetHash: packetHash(approvedPackets), promptVersion: PROMPT_VERSIONS.routing });
      const ambiguousIds = new Set(allUnits(approvedPackets).map((unit) => unit.id));
      for (const route of generated.value.routes) if (ambiguousIds.has(route.sourceUnitId) && route.domains.length) routing.routes.set(route.sourceUnitId, unique(route.domains));
    } catch (error) { rethrowFatal(error); run.trace.push({ stage: "PACKET_ROUTING", status: "SEMANTIC_FALLBACK", at: new Date().toISOString(), error: error.message }); }
    for (const unit of routing.ambiguous) if (!routing.routes.has(unit.id)) routing.routes.set(unit.id, Object.keys(DOMAINS));
  }
  const routingDetail = { ambiguousCount: routing.ambiguous.length, stagePacketManifestHash: stagePacketManifest.manifestHash,
    ...(adaptivePlan ? { adaptivePlanHash: adaptivePlan.manifestHash ?? adaptivePlan.proposalHash, reason: "DETERMINISTIC_WORK_ITEM_ROUTING" } : {}) };
  stage(run, "PACKET_ROUTING", "COMPLETED", routingDetail);
  await finishOrchestrationStep(run, "PACKET_ROUTING", "COMPLETED", routingDetail, onCheckpoint);

  stage(run, "DOMAIN_ASSESSMENT", "RUNNING");
  await beginOrchestrationStep(run, "DOMAIN_ASSESSMENT", onCheckpoint);
  run.domainBatchProgress = [];
  // Durable checkpoints use one optimistic version even when domain calls overlap.
  let checkpointTail = Promise.resolve();
  const checkpointBatch = (batch) => {
    checkpointTail = checkpointTail.then(async () => {
      options.signal?.throwIfAborted();
      run.domainBatchProgress.push(batch);
      try { await onCheckpoint({ step: "DOMAIN_ASSESSMENT", status: batch.status, kind: "DOMAIN_BATCH" }); }
      catch (error) {
        rethrowFatal(error);
        throw Object.assign(new Error("Durable domain batch checkpoint failed"), { failureCode: "ORCHESTRATION_CHECKPOINT_FAILED", fatal: true });
      }
    });
    return checkpointTail;
  };
  const domainResults = await mapLimitSettled(Object.keys(DOMAINS), options.domainConcurrency ?? 3, async (domain, checkActive) => {
    stage(run, `DOMAIN_${domain}`, "RUNNING");
    const workItems = assessmentWorkItems(knowledge, run.dossier, domain);
    const domainStagePacket = stagePacketManifest.domains[domain];
    let fixedProfiles = []; let fixedPackets = [];
    if (!adaptivePlan) {
      const rawPackets = rawPacketsForDomain(run, routing.routes, domain, domainStagePacket);
      if (!rawPackets.length) {
        const assessmentResults = workItems.map((item) => ({ objectId: item.objectId, status: "NOT_ATTEMPTED", scope: "NO_RELEVANT_EVIDENCE_PACKET" }));
        stage(run, `DOMAIN_${domain}`, "COMPLETED", { claimCount: 0, coverage: domainStagePacket?.signalState ?? "NO_RELEVANT_PACKET", assessedObjectCount: 0 });
        return { domain, status: "COMPLETED", assessmentSkipped: true, claims: [], assessmentResults };
      }
      fixedProfiles = profilesForPackets(policy, "DOMAIN_ASSESSMENT", run, rawPackets, { requireAll: false });
      fixedPackets = packetsForDomain(run, fixedProfiles[0].provider, routing.routes, domain, domainStagePacket);
      if (!fixedPackets.length) throw new Error(`No approved evidence packet is available to the selected ${domain} assessor`);
    }
    const workItemById = new Map(workItems.map((item) => [item.objectId, item]));
    const workBatches = adaptivePlan ? adaptivePlan.batches.filter((batch) => batch.domain === domain)
      .map((plan) => ({ plan, items: plan.workItemIds.map((id) => workItemById.get(id)) }))
      : batches(workItems).map((items) => ({ items }));
    const skippedScope = { NO_ROUTED_EVIDENCE: "NO_LOCAL_WORK_ITEM_EVIDENCE_BINDING", PROPOSED_DEFERRAL: "DEFERRED_BY_SCOPE" };
    const notAttempted = ({ plan, items }) => items.map(({ objectId }) => ({ objectId, status: "NOT_ATTEMPTED",
      scope: skippedScope[plan?.status] ?? "NOT_ATTEMPTED_AFTER_BATCH_FAILURE" }));
    const created = []; const assessmentResults = []; let lastProfile = fixedProfiles[0];
    for (const [index, workBatch] of workBatches.entries()) {
      checkActive();
      await checkpointTail;
      checkActive();
      const { plan, items: batch } = workBatch;
      const batchId = plan?.id ?? stableId("domain-result-batch", { domain, workItemIds: batch.map(({ objectId }) => objectId) });
      if (skippedScope[plan?.status]) {
        const outcomes = notAttempted(workBatch);
        await checkpointBatch({ batchId, domain, status: "COMPLETED", assessmentResults: outcomes, provisionalClaims: [] });
        assessmentResults.push(...outcomes);
        continue;
      }
      let packets = fixedPackets;
      let output;
      try {
        let request;
        if (plan) {
          ({ packets, request } = adaptiveDomainBatchRequest(run, plan, batch, { knowledge, policy, maxDomainClaimsPerBatch }));
        } else {
          const scopedKnowledge = knowledgeForWorkItems(knowledge, domain, batch);
          request = {
            profile: fixedProfiles[0], fallbackProfiles: fixedProfiles.slice(1),
            prompt: domainPrompt({ domain, dossier: run.dossier, solutionModel, packets, ...scopedKnowledge, assessmentWorkItems: batch,
              declaredRisks: declaredRisks.filter((row) => row.mappedObjects.some((id) => id.replace(/^AP-/, "").startsWith(domain))),
              comparisonSummary, domainStagePacket, maxClaims: maxDomainClaimsPerBatch }),
            schemaName: `domain_${domain.toLowerCase()}_claims`, schema: DOMAIN_CLAIMS_SCHEMA, maxClaims: maxDomainClaimsPerBatch,
            packetHash: packetHash(packets), promptVersion: maxDomainClaimsPerBatch === undefined ? PROMPT_VERSIONS.domain : PROMPT_VERSIONS.boundedDomain
          };
        }
        output = await generateWithEvidence(client, run, `DOMAIN_${domain}`, packets, request);
      } catch (error) {
        rethrowFatal(error);
        const failureCode = classifyCognitiveFailure(error).code;
        const failed = batch.map(({ objectId }) => ({ objectId, status: "FAILED", scope: failureCode }));
        const later = workBatches.slice(index + 1).flatMap(notAttempted);
        await checkpointBatch({ batchId, domain, status: "FAILED", failureCode, assessmentResults: [...failed, ...later], provisionalClaims: [] });
        return { domain, status: assessmentResults.some(({ status }) => status !== "NOT_ATTEMPTED") ? "PARTIAL" : "FAILED",
          error: failureCode, claims: created, assessmentResults: [...assessmentResults, ...failed, ...later] };
      }
      checkActive();
      lastProfile = output.profile;
      const sentUnits = allUnits(packets);
      const batchScope = plan ? new Set(batch.flatMap(({ objectId, parentId }) => [objectId, parentId])) : null;
      if (batchScope) for (const { id, authoringObjectId } of knowledge.controls) {
        if (batchScope.has(id) && authoringObjectId) batchScope.add(authoringObjectId);
      }
      const provisionalClaims = [];
      for (const candidate of output.value.claims) {
        try {
          const claim = createGovernanceClaim(candidate, { provider: output.profile.provider, model: output.profile.model, profileId: output.profile.id, domain });
          stampCanonicalObjectIds(claim, knowledge);
          const mapping = validateClaimMappings(claim, knowledge); if (!mapping.valid) throw new Error(mapping.issues.join("; "));
          if (batchScope && (claim.domains.length !== 1 || claim.domains[0] !== domain ||
            [...claim.requirementIds, ...claim.controlIds, ...claim.antiPatternIds, ...claim.assessmentObjectIds, ...claim.findingDefinitionIds].some((id) => !batchScope.has(id)))) {
            run.trace.push({ stage: `DOMAIN_${domain}`, status: "CLAIM_REJECTED", at: new Date().toISOString(), failureCode: "CLAIM_OUTSIDE_BATCH_WORK_ITEMS" });
            continue;
          }
          const invalid = localInvalidVerification(claim, sentUnits);
          if (invalid) {
            verificationRecords.push(verificationRecord(claim, null, invalid, "LOCAL_BATCH_EVIDENCE_INTEGRITY"));
            unresolvedClaims.push({ id: stableId("unresolved-batch-claim", claim.id), claimId: claim.id, adjudicatedClaimId: null, statement: claim.statement, severity: claim.severity, domains: claim.domains, status: "UNSUPPORTED", reasons: [invalid.rationale] });
            claimRecords.set(claim.id, claim);
          } else if (batch.some((item) => claimMapsWorkItem(claim, item))) provisionalClaims.push(claim);
          else run.trace.push({ stage: `DOMAIN_${domain}`, status: "CLAIM_REJECTED", at: new Date().toISOString(), failureCode: "CLAIM_OUTSIDE_BATCH_WORK_ITEMS" });
        } catch { run.trace.push({ stage: `DOMAIN_${domain}`, status: "CLAIM_REJECTED", at: new Date().toISOString(), failureCode: "CLAIM_MAPPING_INVALID" }); }
      }
      const outcomes = batch.map((item) => ({ objectId: item.objectId, status: provisionalClaims.some((claim) => claimMapsWorkItem(claim, item)) ? "ASSESSED" : "NO_EVIDENCE_FOUND", scope: "BOUNDED_EVIDENCE_BATCH" }));
      await checkpointBatch({ batchId, domain, status: "COMPLETED", assessmentResults: outcomes, provisionalClaims });
      created.push(...provisionalClaims);
      assessmentResults.push(...outcomes);
    }
    const assessedObjectCount = assessmentResults.filter(({ status }) => status !== "NOT_ATTEMPTED").length;
    const status = assessedObjectCount < assessmentResults.length ? "PARTIAL" : "COMPLETED";
    if (status === "COMPLETED") stage(run, `DOMAIN_${domain}`, status, { claimCount: created.length, assessedObjectCount });
    return { domain, status, profile: lastProfile, claims: created, assessmentResults };
  });
  for (const result of domainResults.filter((item) => item.status !== "COMPLETED")) {
    failedStages.push(`DOMAIN_ASSESSMENT:${result.domain}`);
    stage(run, `DOMAIN_${result.domain}`, result.status, { failureCode: result.error });
  }
  const consolidated = consolidateClaims(domainResults.flatMap((item) => item.claims)); claims = consolidated.claims;
  for (const claim of claims) claimRecords.set(claim.id, claim);
  const coverageMatrix = buildAssessmentCoverageMatrix(knowledge, run.dossier, claims, domainResults);
  const assessedDomainCount = domainResults.filter(({ status, assessmentSkipped }) => status === "COMPLETED" && !assessmentSkipped).length;
  if (!coverageMatrix.complete) failedStages.push("ASSESSMENT_COVERAGE_INCOMPLETE");
  const domainStepStatus = domainResults.some((item) => item.status !== "COMPLETED") ? "PARTIAL" : "COMPLETED";
  const domainStepDetail = { claimCount: claims.length, coverageComplete: coverageMatrix.complete };
  stage(run, "DOMAIN_ASSESSMENT", domainStepStatus, domainStepDetail);
  await finishOrchestrationStep(run, "DOMAIN_ASSESSMENT", domainStepStatus, domainStepDetail, onCheckpoint);

  stage(run, "EVIDENCE_VERIFICATION", "RUNNING");
  await beginOrchestrationStep(run, "EVIDENCE_VERIFICATION", onCheckpoint);
  for (const [index, originalClaim] of claims.entries()) {
    const pendingClaims = claims.length - index;
    budget.beginClaimReviewStep(pendingClaims, "PRIMARY");
    let claim = originalClaim; const history = [];
    const citedPackets = () => selectPacketUnits(run.packets, claim.sourceUnitIds);
    const citedUnits = () => allUnits(citedPackets());
    const localInvalid = localInvalidVerification(claim, sourceUnits);
    if (localInvalid) history.push(verificationRecord(claim, null, localInvalid, "LOCAL_EVIDENCE_INTEGRITY"));
    else {
      const claimPackets = citedPackets();
      let checked;
      try {
        checked = await verificationTelemetry.check("EVIDENCE_VERIFICATION", () => {
          const request = primaryClaimVerificationRequest(run, policy, claim, claimPackets);
          return generateWithEvidence(client, run, "EVIDENCE_VERIFICATION", claimPackets, request);
        });
      } catch (error) {
        rethrowFatal(error);
        history.push(verificationRecord(claim, null, { status: "NOT_VERIFIABLE", rationale: `Independent verification unavailable: ${classifyCognitiveFailure(error).code}.`, checkedSourceUnitIds: [], conflictingSourceUnitIds: [] }, "PRIMARY"));
        failedStages.push(`CROSS_PROVIDER_VERIFICATION:${claim.id}`);
      }
      if (checked) {
        let verifierProfile = checked.profile;
        let verification = verificationRecord(claim, verifierProfile, checked.value, "PRIMARY"); history.push(verification);
        if (shouldRescan(claim, verification, consolidated.contradictionGraph, sourceUnits)) {
          let extractorProfiles;
          try { extractorProfiles = profilesForPackets(policy, "DOMAIN_ASSESSMENT", run, claimPackets, { preferredProfileIds: [claim.extractor.profileId], excludeProviders: [verifierProfile.provider] }); }
          catch { extractorProfiles = []; verificationTelemetry.unavailable("TARGETED_RESCAN"); }
          if (extractorProfiles.length) {
            try {
              budget.beginClaimReviewStep(pendingClaims, "RESCAN");
              const rescanned = await verificationTelemetry.check("TARGETED_RESCAN", () => generateWithEvidence(client, run, "TARGETED_RESCAN", claimPackets, {
                profile: extractorProfiles[0], fallbackProfiles: extractorProfiles.slice(1), prompt: rescanPrompt(claim, verification, citedUnits()),
                schemaName: "targeted_rescan", schema: DOMAIN_CLAIMS_SCHEMA, packetHash: packetHash(claimPackets),
                promptVersion: PROMPT_VERSIONS.rescan, discretionary: true, maxClaims: maxDomainClaimsPerBatch === undefined ? undefined : 1
              }));
              if (rescanned.value.claims[0]) {
                try {
                  const revised = createGovernanceClaim(rescanned.value.claims[0], { provider: rescanned.profile.provider, model: rescanned.profile.model, profileId: rescanned.profile.id, domain: claim.extractor.domain, rescanOf: originalClaim.id });
                  if (!validateClaimMappings(revised, knowledge).valid || localInvalidVerification(revised, allUnits(claimPackets))) throw new Error("Rescanned claim mapping or exact evidence citation failed deterministic validation");
                  claim = revised; claimRecords.set(revised.id, revised);
                } catch { claim = originalClaim; }
              }
              const recheckPackets = citedPackets();
              budget.beginClaimReviewStep(pendingClaims, "RECHECK");
              const rechecked = await verificationTelemetry.check("EVIDENCE_VERIFICATION_RECHECK", () => {
                const [profile, ...fallbackProfiles] = profilesForPackets(policy, "VERIFICATION", run, recheckPackets, { preferredProfileIds: [verifierProfile.id], excludeProviders: [claim.extractor.provider] });
                return generateWithEvidence(client, run, "EVIDENCE_VERIFICATION_RECHECK", recheckPackets, {
                  profile, fallbackProfiles, prompt: verificationPrompt(claim, citedUnits()), schemaName: "claim_verification", schema: VERIFICATION_SCHEMA,
                  packetHash: packetHash(recheckPackets), promptVersion: PROMPT_VERSIONS.verification, discretionary: true
                });
              });
              verifierProfile = rechecked.profile;
              verification = verificationRecord(claim, verifierProfile, rechecked.value, "TARGETED_RESCAN"); history.push(verification);
              if (!["SUPPORTED", "UNSUPPORTED"].includes(verification.status)) {
                try {
                  budget.beginClaimReviewStep(pendingClaims, "ADJUDICATION");
                  const adjudicated = await verificationTelemetry.check("ADJUDICATION", () => {
                    const [profile, ...fallbackProfiles] = profilesForPackets(policy, "ADJUDICATION", run, recheckPackets, { excludeProviders: [claim.extractor.provider, verifierProfile.provider] });
                    return generateWithEvidence(client, run, "ADJUDICATION", recheckPackets, {
                      profile, fallbackProfiles, prompt: adjudicationPrompt(claim, history, citedUnits()),
                      schemaName: "claim_adjudication", schema: VERIFICATION_SCHEMA,
                      packetHash: packetHash(recheckPackets), promptVersion: PROMPT_VERSIONS.adjudication, useProtectedHeadroom: true
                    });
                  });
                  history.push(verificationRecord(claim, adjudicated.profile, adjudicated.value, "ADJUDICATION"));
                } catch (error) {
                  rethrowFatal(error);
                  const { code } = classifyCognitiveFailure(error);
                  history.push(verificationRecord(claim, null, { status: "NOT_VERIFIABLE", rationale: `Independent adjudication unavailable: ${code}.` }, "ADJUDICATION"));
                  failedStages.push(`ADJUDICATION:${claim.id}`);
                }
              }
            } catch (error) {
              rethrowFatal(error);
              const { code } = classifyCognitiveFailure(error);
              history.push(verificationRecord(claim, null, { status: "NOT_VERIFIABLE", rationale: `Targeted reanalysis unavailable: ${code}.` }, "TARGETED_RESCAN"));
              failedStages.push(`CLAIM_REANALYSIS:${claim.id}`);
            }
          }
        }
      }
    }
    verificationRecords.push(...history);
    const adjudicated = createAdjudicatedClaim(claim, history, sourceUnits, knowledge); adjudicatedClaims.push(adjudicated);
    const { lockRecord, finding } = lockAdjudicatedClaim(claim, adjudicated, sourceUnits); findingLockRecords.push(lockRecord);
    if (finding) lockedFindings.push(finding); else unresolvedClaims.push({ id: stableId("unresolved-claim", { claimId: claim.id, adjudicatedId: adjudicated.id }), claimId: claim.id, adjudicatedClaimId: adjudicated.id, statement: claim.statement, severity: claim.severity, domains: claim.domains, status: adjudicated.status, reasons: unique([...adjudicated.mappingIssues, ...lockRecord.issues]) });
  }
  const verificationDetail = { verificationCount: verificationRecords.length, adjudicatedClaimCount: adjudicatedClaims.length, lockedFindingCount: lockedFindings.length, unresolvedClaimCount: unresolvedClaims.length };
  const verificationStatus = failedStages.some((item) => /^(CROSS_PROVIDER_VERIFICATION|CLAIM_REANALYSIS|ADJUDICATION):/.test(item)) ? "PARTIAL" : "COMPLETED";
  stage(run, "EVIDENCE_VERIFICATION", verificationStatus, verificationDetail);
  await finishOrchestrationStep(run, "EVIDENCE_VERIFICATION", verificationStatus, verificationDetail, onCheckpoint);
  // Unused initial review capacity no longer needs to be withheld from synthesis and final fact check.
  budget.releaseProtectedHeadroom();

  const scanner = localScannerArtifacts(run, now);
  const buildProvisional = async () => {
    const lockedEvidence = [...evidenceFromLockedFindings(lockedFindings, sourceUnits, now), ...scanner.evidence];
    const cognitiveCoverage = { required: true, complete: failedStages.length === 0 && coverageMatrix.complete, failedStages: unique(failedStages), domainCount: Object.keys(DOMAINS).length, assessedDomainCount, claimCount: claimRecords.size, verifiedClaimCount: lockedFindings.length, coverageMatrix };
    return assessVerifiedSolution({ runId: run.id, dossier: run.dossier, registeredSources: run.registeredSources, sourceIngestion: run.sourceIngestion, registryFindings: scanner.registryFindings, solutionModel, solutionProfile: run.solutionProfile, declaredDocumentation, declarationComparison, lockedEvidence, lockedFindings, cognitiveCoverage, cognitive: { solutionModel, claims: [...claimRecords.values()], verificationRecords, adjudicatedClaims, unresolvedClaims, lockedFindings, findingLockRecords, coverageMatrix } }, { knowledge, provisional: true });
  };
  let provisional = await buildProvisional(); let synthesis = deterministicNarrative(provisional, lockedFindings); let factCheck = { supported: false, itemResults: [], limitation: "Model synthesis was not completed." }; let factCheckIntegrity = { valid: false }; let synthesisProvider = null;

  stage(run, "CONTROLLED_SYNTHESIS", "RUNNING");
  await beginOrchestrationStep(run, "CONTROLLED_SYNTHESIS", onCheckpoint);
  let synthesisStepStatus;
  try {
    const profiles = profilesForPackets(policy, "SYNTHESIS", run, [], { requireAll: false });
    const generated = await generateWithEvidence(client, run, "CONTROLLED_SYNTHESIS", [], { profile: profiles[0], fallbackProfiles: profiles.slice(1), prompt: synthesisPrompt({ solutionModel, lockedFindings, deterministic: provisional, actions: provisional.actions }), schemaName: "readiness_synthesis", schema: SYNTHESIS_SCHEMA, packetHash: provisional.packageHash, promptVersion: PROMPT_VERSIONS.synthesis });
    synthesisProvider = generated.profile;
    const sanitized = sanitizeSynthesis(generated.value, provisional, lockedFindings); synthesis = sanitized; integrityIncidents.push(...sanitized.integrityIncidents); stage(run, "CONTROLLED_SYNTHESIS", "COMPLETED"); synthesisStepStatus = "COMPLETED";
  } catch (error) { rethrowFatal(error); failedStages.push("CONTROLLED_SYNTHESIS"); stage(run, "CONTROLLED_SYNTHESIS", "FAILED", { error: error.message }); synthesisStepStatus = "FAILED"; }
  await finishOrchestrationStep(run, "CONTROLLED_SYNTHESIS", synthesisStepStatus, null, onCheckpoint);

  if (synthesisStepStatus === "COMPLETED" && synthesis.items.every(({ supportStatus }) => supportStatus === "DETERMINISTIC")) {
    const reason = "NO_ELIGIBLE_NARRATIVE_ITEMS";
    factCheck = { supported: false, itemResults: [], limitation: reason };
    // Validate the empty scope locally for the publication gate; no provider attested to any text.
    factCheckIntegrity = validateFactCheckCompleteness(synthesis, { supported: true, itemResults: [] });
    stage(run, "FINAL_FACT_CHECK", "SKIPPED", { reason });
    await finishOrchestrationStep(run, "FINAL_FACT_CHECK", "SKIPPED", { reason }, onCheckpoint);
  } else {
    stage(run, "FINAL_FACT_CHECK", "RUNNING");
    await beginOrchestrationStep(run, "FINAL_FACT_CHECK", onCheckpoint);
    let factCheckStepStatus;
    try {
      const checked = await runFactCheck({ client, policy, run, synthesis, lockedFindings, provisional, verificationTelemetry, excludeProviders: synthesisProvider ? [synthesisProvider] : [] }); factCheck = checked.value;
      let applied = applyFactCheck(synthesis, factCheck, true); synthesis = applied.synthesis; factCheckIntegrity = applied.integrity;
      const groundingTriggers = applied.triggers.filter((item) => item.issueType === "REFERENCE_OR_GROUNDING_ERROR" && item.affectedFindingIds.length);
      if (groundingTriggers.length) {
        const affected = new Set(groundingTriggers.flatMap((item) => item.affectedFindingIds));
        for (const findingId of affected) {
          const existing = lockedFindings.find((item) => item.id === findingId); const claim = existing ? claimRecords.get(existing.claimId) : null;
          let replacement = null; let outcome = "UNLOCKED_NOT_VERIFIABLE"; let rationale = "The challenged finding could not be reopened because its claim record was unavailable.";
          if (existing && claim) {
            const claimPackets = selectPacketUnits(run.packets, claim.sourceUnitIds);
            const citedUnits = allUnits(claimPackets);
            const previous = verificationRecords.filter((item) => item.claimId === claim.id);
            const challenge = { id: stableId("verification-challenge", { findingId, triggers: groundingTriggers }), claimId: claim.id, verifierProvider: checked.profile.provider, verifierModel: checked.profile.model, status: "CONFLICTING", rationale: groundingTriggers.filter((item) => item.affectedFindingIds.includes(findingId)).map((item) => item.rationale).join(" "), checkedSourceUnitIds: claim.sourceUnitIds, conflictingSourceUnitIds: [], attempt: "FACT_CHECK_GROUNDING_CHALLENGE" };
            try {
              const rechecked = await verificationTelemetry.check("FACT_CHECK_CLAIM_REANALYSIS", () => {
                const [profile, ...fallbackProfiles] = profilesForPackets(policy, "ADJUDICATION", run, claimPackets, { excludeProviders: unique([claim.extractor.provider, checked.profile.provider]) });
                return generateWithEvidence(client, run, "FACT_CHECK_CLAIM_REANALYSIS", claimPackets, {
                  profile, fallbackProfiles, prompt: adjudicationPrompt(claim, [...previous, challenge], citedUnits),
                  schemaName: "claim_adjudication", schema: VERIFICATION_SCHEMA,
                  packetHash: packetHash(claimPackets), promptVersion: PROMPT_VERSIONS.adjudication, discretionary: true
                });
              });
              const record = verificationRecord(claim, rechecked.profile, rechecked.value, "FACT_CHECK_REANALYSIS"); verificationRecords.push(challenge, record);
              const adjudicated = createAdjudicatedClaim(claim, [...previous, challenge, record], sourceUnits, knowledge); adjudicatedClaims.push(adjudicated);
              const locked = lockAdjudicatedClaim(claim, adjudicated, sourceUnits); findingLockRecords.push(locked.lockRecord); replacement = locked.finding;
              outcome = replacement ? "RESOLVED" : "UNLOCKED_AFTER_REANALYSIS"; rationale = record.rationale;
            } catch (error) { rethrowFatal(error); verificationRecords.push(challenge); rationale = error.message; }
          }
          lockedFindings = lockedFindings.filter((item) => item.id !== findingId); if (replacement) lockedFindings.push(replacement);
          reanalysisTrace.push({ id: stableId("reanalysis", { findingId, outcome, rationale }), trigger: "FACT_CHECK_GROUNDING_CHALLENGE", findingId, replacementFindingId: replacement?.id ?? null, status: outcome, rationale, consequence: "The deterministic package was recomputed from the re-adjudicated finding set." });
        }
        provisional = await buildProvisional();
      }
      if (applied.repairsPending) {
        const repairedCheck = await runFactCheck({ client, policy, run, synthesis, lockedFindings, provisional, verificationTelemetry, excludeProviders: [checked.profile.provider], discretionary: true });
        factCheck = repairedCheck.value; applied = applyFactCheck(synthesis, factCheck, false); synthesis = applied.synthesis; factCheckIntegrity = applied.integrity;
        for (const trigger of applied.triggers) reanalysisTrace.push({ id: stableId("reanalysis", trigger), trigger: trigger.issueType, itemId: trigger.itemId, status: trigger.issueType === "NARRATIVE_WORDING_ERROR" && factCheckIntegrity.valid ? "RESOLVED" : "QUARANTINED", rationale: trigger.rationale });
      }
      stage(run, "FINAL_FACT_CHECK", "COMPLETED", { supported: factCheck.supported, integrityValid: factCheckIntegrity.valid }); factCheckStepStatus = "COMPLETED";
    } catch (error) {
      rethrowFatal(error);
      failedStages.push("FINAL_FACT_CHECK"); synthesis = { ...deterministicNarrative(provisional, lockedFindings), quarantine: { status: "QUARANTINED", items: [{ text: "Generated prose was discarded because the fact-check stage failed.", reason: error.message }] } }; factCheckIntegrity = { valid: false, error: error.message }; stage(run, "FINAL_FACT_CHECK", "FAILED", { error: error.message }); factCheckStepStatus = "FAILED";
    }
    await finishOrchestrationStep(run, "FINAL_FACT_CHECK", factCheckStepStatus, { supported: factCheck.supported, integrityValid: factCheckIntegrity.valid }, onCheckpoint);
  }

  const cognitiveCoverage = { required: true, complete: failedStages.length === 0 && coverageMatrix.complete, failedStages: unique(failedStages), domainCount: Object.keys(DOMAINS).length, assessedDomainCount, claimCount: claimRecords.size, verifiedClaimCount: lockedFindings.length, coverageMatrix };
  const publicationGate = evaluatePublicationGate({ coverageMatrix, findingLockRecords, unresolvedClaims, factCheckIntegrity, narrative: synthesis, actionGroundingRecords: provisional.actionGroundingRecords, integrityIncidents, reanalysisTrace });
  const locallyRejectedClaimCount = new Set(verificationRecords
    .filter(({ attempt }) => attempt === "LOCAL_EVIDENCE_INTEGRITY" || attempt === "LOCAL_BATCH_EVIDENCE_INTEGRITY")
    .map(({ claimId }) => claimId)).size;
  const branches = verificationTelemetry.snapshot({
    SOLUTION_FACT_VERIFICATION: solutionStepStatus === "FAILED" ? "SOLUTION_UNDERSTANDING_FAILED" : "NO_ELIGIBLE_SOLUTION_FACTS",
    EVIDENCE_VERIFICATION: locallyRejectedClaimCount ? "NO_CLAIMS_PASSED_LOCAL_CHECKS" : "NO_ELIGIBLE_DOMAIN_CLAIMS",
    FINAL_FACT_CHECK: "NO_ELIGIBLE_NARRATIVE_ITEMS"
  });
  const verificationSummary = {
    branches, locallyRejectedClaimCount,
    solutionFactIntegrityIssueCount: branches.SOLUTION_FACT_VERIFICATION.completedChecks ? solutionModel.integrityIssues.length : null,
    narrativeFactCheckIntegrityValid: branches.FINAL_FACT_CHECK.completedChecks && !failedStages.includes("FINAL_FACT_CHECK") ? factCheckIntegrity.valid : null
  };
  // Keep the search-scope projection available to report consumers.
  const itemSearchScopes = domainResults.flatMap(({ domain, assessmentResults = [] }) => assessmentResults
    .filter(({ status, scope }) => status === "NO_EVIDENCE_FOUND" || scope === "NO_RELEVANT_EVIDENCE_PACKET")
    .map(({ objectId, scope }) => ({ domain, objectId, scope })));
  const reviewedPartial = partial ? {
    approval: partial.approval,
    deferredBatches: partial.deferredBatches.map(({ id, domain, workItemIds, sourceUnitIds }) => ({ id, domain, workItemIds, sourceUnitIds }))
  } : null;
  const cognitive = {
    contractVersion: COGNITIVE_CONTRACT_VERSION, rolloutMode: "ENABLED", solutionModel, derivedSourceUnits: derivedSourceUnits.map(({ content, ...item }) => ({ ...item, contentHash: sha256(content) })),
    claimLedger: [...claimRecords.values()], contradictionGraph: consolidated.contradictionGraph, verificationRecords, adjudicatedClaims, unresolvedClaims, lockedFindings, findingLockRecords,
    coverage: { ...cognitiveCoverage, verificationTelemetry: verificationSummary, itemSearchScopes }, coverageMatrix, narrative: publicationGate.status === "REPORT_WITHHELD" ? deterministicNarrative(provisional, lockedFindings) : synthesis, factCheck, factCheckIntegrity,
    reanalysisTrace, publicationGate, actionGroundingRecords: provisional.actionGroundingRecords, integrityIncidents,
    transmissionManifest: run.transmissionManifest, modelExecutionTrace: client.traces,
    budget: { ...budget.view(), ...(run.approvedBudget && { reviewed: run.approvedBudget }), ...(reviewedPartial && { reviewedPartial }) },
    authorityBoundary: "The Engine recommends readiness and required actions. Authorized humans make formal decisions."
  };
  const lockedEvidence = [...evidenceFromLockedFindings(lockedFindings, sourceUnits, now), ...scanner.evidence];
  const result = await assessVerifiedSolution({
    runId: run.id, dossier: run.dossier, registeredSources: run.registeredSources, sourceIngestion: run.sourceIngestion,
    acquisitionDiagnostics: run.acquisitionDiagnostics, registryFindings: scanner.registryFindings, solutionModel, solutionProfile: run.solutionProfile,
    declaredDocumentation, declarationComparison, lockedEvidence, lockedFindings, cognitiveCoverage, cognitive
  }, { knowledge });
  run.result = result; run.status = "COMPLETED"; run.stage = "COMPLETED"; run.completedAt = new Date().toISOString();
  return result;
}
