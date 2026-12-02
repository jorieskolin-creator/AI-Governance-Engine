import { DOMAINS, invariant } from "../contracts.js";
import { sha256 } from "../core/hash.js";
import { ASSESSMENT_INSTRUMENT } from "../knowledge/assessment-instrument.js";
import {
  buildDomainStagePackets,
  createDomainGapAnalysis,
  createDomainGovernanceExcerptUnits,
  DOMAIN_EVIDENCE_ROUTING_REGISTRY,
  DOMAIN_GAP_ANALYSIS_VERSION,
  isSubjectBoundIntakeExcerpt,
  validateDomainGapAnalysis,
  validateDomainStagePacketManifest
} from "../intake/domain-stage-packets.js";
import { DOMAIN_GAP_RETRIEVAL_SCHEMA } from "./contracts.js";
import { acquisitionAssistancePolicy } from "./model-policy.js";
import { createExecutionPacketManifest, packetize } from "./preflight.js";
import { domainGapPlanningPrompt, PROMPT_VERSIONS } from "./prompts.js";
import { COGNITIVE_PROVIDERS } from "./provider-adapters.js";
import { ModelBudget, StructuredModelClient } from "./provider-client.js";

export const DOMAIN_RETRIEVAL_PLAN_VERSION = "domain-retrieval-plan-1.0.0";
export const DOMAIN_LOCAL_REREAD_VERSION = "domain-local-bounded-reread-1.0.0";
export const DOMAIN_GAP_PLANNING_PURPOSE = "DOMAIN_SEMANTIC_GAP_RETRIEVAL_PLANNING";
export const DOMAIN_LOCAL_REREAD_PURPOSE = "EXECUTE_DOMAIN_SEMANTIC_GAP_REREAD_LOCALLY";

const PLAN_AUTHORITY = "DOMAIN_RETRIEVAL_SUGGESTION_ONLY_NO_FACT_CLAIM_FINDING_OR_APPROVAL_AUTHORITY";
const REREAD_AUTHORITY = "LOCAL_DOMAIN_EXCERPT_EXTRACTION_ONLY_NO_CLAIM_FINDING_OR_APPROVAL_AUTHORITY";

const PLAN_LIMITATIONS = Object.freeze([
  "THE_DOMAIN_PLAN_CONTAINS_SYNONYM_AND_THEME_SUGGESTIONS_ONLY",
  "NO_RAW_SOURCE_CONTENT_WAS_TRANSMITTED_TO_CREATE_THIS_PLAN",
  "SUGGESTIONS_EXECUTE_ONLY_THROUGH_ONE_BOUNDED_LOCAL_REREAD_BEFORE_RAW_EVIDENCE_RELEASE"
]);
const REREAD_LIMITATIONS = Object.freeze([
  "BOUNDED_SINGLE_ITERATION_LOCAL_REREAD_ONLY",
  "ADMITTED_EXCERPTS_ARE_DLP_REDACTED_AND_CARRY_NO_CLAIM_OR_APPROVAL_AUTHORITY",
  "REMAINING_SILENT_DOMAINS_STAY_UNKNOWN_AND_SKIP_GENAI_DOMAIN_ASSESSMENT"
]);

const SAFE_TERM = /^[\p{L}\p{N}][\p{L}\p{N} _/-]{1,79}$/u;
const ASSERTIVE_OR_UNSAFE_TERM = /\b(?:approved|compliant|certified|safe|verified|passed|satisfied|absent|present|true|false|yes|no|unknown)\b/i;

function termIsSafe(value) {
  return typeof value === "string"
    && value === value.trim()
    && SAFE_TERM.test(value)
    && value.split(/\s+/).length <= 6
    && !ASSERTIVE_OR_UNSAFE_TERM.test(value);
}

function uniqueSafeTerms(values) {
  const seen = new Set();
  const result = [];
  for (const raw of values ?? []) {
    const trimmed = String(raw ?? "").trim();
    const key = trimmed.toLocaleLowerCase();
    if (!termIsSafe(trimmed) || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length >= 8) break;
  }
  return result;
}

function objectTitleIndex(knowledge = null) {
  const controls = knowledge?.controls ?? ASSESSMENT_INSTRUMENT.controls;
  const antipatterns = knowledge?.antipatterns ?? ASSESSMENT_INSTRUMENT.antipatterns;
  const map = new Map();
  for (const item of controls) {
    const id = item.authoringObjectId ?? String(item.id).replace(/^CTRL-/, "");
    map.set(id, item.title);
  }
  for (const item of antipatterns) {
    map.set(item.id, item.title);
  }
  return map;
}

export function createDomainGapPlannerContext(run, knowledge = null) {
  const gap = validateDomainGapAnalysis(run?.domainGapAnalysis);
  const targetDomains = gap.domains.filter((entry) => entry.retrievalDisposition === "DOMAIN_SEMANTIC_REREAD_POSSIBLE");
  invariant(targetDomains.length > 0, "No domain semantic gap retrieval opportunity is available");
  const titles = objectTitleIndex(knowledge);

  return {
    schemaVersion: "domain-gap-planner-context-1.0.0",
    domainGapAnalysisVersion: gap.schemaVersion,
    domainGapAnalysisHash: gap.analysisHash,
    summary: structuredClone(gap.summary),
    targetDomains: targetDomains.map((entry) => ({
      domain: entry.domain,
      domainTitle: entry.domainTitle,
      signalState: entry.signalState,
      includedUnitCount: entry.includedUnitCount,
      targetedObjectCoveragePercent: entry.targetedObjectCoveragePercent,
      uncoveredObjects: entry.uncoveredObjectIds.map((id) => ({ id, title: titles.get(id) ?? id })),
      registeredSeedTerms: [...DOMAIN_EVIDENCE_ROUTING_REGISTRY[entry.domain].highTerms.slice(0, 8)]
    })),
    authority: PLAN_AUTHORITY
  };
}

export function validateDomainRetrievalPlan(plan, gapAnalysis = null) {
  invariant(plan?.schemaVersion === DOMAIN_RETRIEVAL_PLAN_VERSION, "Domain retrieval plan version is unsupported");
  invariant(plan.domainGapAnalysisVersion === DOMAIN_GAP_ANALYSIS_VERSION && /^[a-f0-9]{64}$/.test(plan.domainGapAnalysisHash), "Domain retrieval plan gap source is invalid");
  if (gapAnalysis) {
    validateDomainGapAnalysis(gapAnalysis);
    invariant(plan.domainGapAnalysisHash === gapAnalysis.analysisHash, "Domain retrieval plan gap source is stale");
  }
  invariant(plan.plannerRole === "WORKHORSE" && COGNITIVE_PROVIDERS.includes(plan.provider) && typeof plan.configuredModel === "string" && plan.configuredModel, "Domain retrieval planner identity is invalid");
  invariant(plan.authority === PLAN_AUTHORITY && JSON.stringify(plan.limitations) === JSON.stringify(PLAN_LIMITATIONS), "Domain retrieval plan authority is invalid");
  invariant(Array.isArray(plan.suggestions) && plan.suggestions.length > 0, "Domain retrieval plan suggestions are required");

  const expectedDomains = gapAnalysis
    ? gapAnalysis.domains.filter((entry) => entry.retrievalDisposition === "DOMAIN_SEMANTIC_REREAD_POSSIBLE").map((entry) => entry.domain)
    : plan.suggestions.map((item) => item.domain);
  invariant(plan.suggestions.length === expectedDomains.length && new Set(plan.suggestions.map((item) => item.domain)).size === plan.suggestions.length, "Domain retrieval plan coverage is incomplete");

  for (const suggestion of plan.suggestions) {
    invariant(Object.hasOwn(DOMAINS, suggestion.domain) && expectedDomains.includes(suggestion.domain), `Unsupported domain in retrieval plan: ${suggestion.domain}`);
    invariant(Array.isArray(suggestion.searchThemes) && suggestion.searchThemes.length <= 8 && suggestion.searchThemes.every(termIsSafe), `Invalid searchThemes for domain ${suggestion.domain}`);
    invariant(Array.isArray(suggestion.synonymTerms) && suggestion.synonymTerms.length <= 8 && suggestion.synonymTerms.every(termIsSafe), `Invalid synonymTerms for domain ${suggestion.domain}`);
    invariant(suggestion.searchThemes.length + suggestion.synonymTerms.length > 0, `Empty retrieval suggestion for domain ${suggestion.domain}`);
    invariant(Object.keys(suggestion).sort().join(",") === "domain,searchThemes,synonymTerms", `Domain suggestion ${suggestion.domain} contains unregistered fields`);
  }
  invariant(Object.keys(plan).sort().join(",") === ["authority", "configuredModel", "domainGapAnalysisHash", "domainGapAnalysisVersion", "limitations", "planHash", "plannerRole", "provider", "schemaVersion", "suggestions"].sort().join(","), "Domain retrieval plan contains unregistered fields");
  const { planHash, ...payload } = plan;
  invariant(typeof planHash === "string" && sha256(payload) === planHash, "Domain retrieval plan failed its integrity check");
  return plan;
}

export async function planDomainGapRetrieval(run, input, options = {}) {
  invariant(run?.status === "AWAITING_TRANSMISSION_APPROVAL" && run.stage === "INTAKE_CONFIRMED" && !run.domainRetrievalPlan, "Domain gap retrieval planning is not available from the current run state");
  invariant(Array.isArray(run.localSourceUnits) && run.localSourceUnits.length > 0, "Process-local evidence is required for domain gap retrieval planning");
  invariant(input?.confirmed === true && input.purpose === DOMAIN_GAP_PLANNING_PURPOSE, "Explicit domain gap planning confirmation is required");
  invariant(input.domainGapAnalysisHash === run.domainGapAnalysis?.analysisHash, "The reviewed domain gap analysis is no longer current");
  invariant(Array.isArray(input.providers) && input.providers.length > 0 && new Set(input.providers).size === input.providers.length && input.providers.every((provider) => COGNITIVE_PROVIDERS.includes(provider)), "Domain gap planning providers are invalid");

  const context = createDomainGapPlannerContext(run, options.knowledge);
  const contextHash = sha256(context);
  const policy = options.policy ?? acquisitionAssistancePolicy(options.env);
  const profiles = policy.candidates("ROUTING", { allowedProviders: input.providers });
  const client = options.client ?? new StructuredModelClient({ policy, budget: new ModelBudget({ maxCalls: 2, maxTokens: 40_000, maxMs: 120_000 }) });

  const generated = await client.generate({
    profile: profiles[0],
    fallbackProfiles: profiles.slice(1),
    prompt: domainGapPlanningPrompt(context),
    schemaName: "domain_gap_retrieval_plan",
    schema: DOMAIN_GAP_RETRIEVAL_SCHEMA,
    packetHash: contextHash,
    promptVersion: PROMPT_VERSIONS.domainGapPlanning,
    validateRoute: (profile) => invariant(input.providers.includes(profile.provider) && run.domainGapAnalysis?.analysisHash === input.domainGapAnalysisHash, "Domain gap planning route or consent is stale")
  });

  const returnedByDomain = new Map();
  for (const item of generated.value.suggestions ?? []) {
    if (!returnedByDomain.has(item.domain)) returnedByDomain.set(item.domain, item);
  }
  const normalizedSuggestions = context.targetDomains.map((target) => {
    const returned = returnedByDomain.get(target.domain);
    let searchThemes = uniqueSafeTerms(returned?.searchThemes ?? []);
    const synonymTerms = uniqueSafeTerms(returned?.synonymTerms ?? []);
    if (searchThemes.length + synonymTerms.length === 0) {
      searchThemes = [DOMAIN_EVIDENCE_ROUTING_REGISTRY[target.domain].highTerms[0]];
    }
    return { domain: target.domain, searchThemes, synonymTerms };
  });

  const payload = {
    schemaVersion: DOMAIN_RETRIEVAL_PLAN_VERSION,
    domainGapAnalysisVersion: run.domainGapAnalysis.schemaVersion,
    domainGapAnalysisHash: run.domainGapAnalysis.analysisHash,
    plannerRole: "WORKHORSE",
    provider: generated.profile.provider,
    configuredModel: generated.profile.model,
    authority: PLAN_AUTHORITY,
    limitations: [...PLAN_LIMITATIONS],
    suggestions: normalizedSuggestions
  };
  const plan = validateDomainRetrievalPlan({ ...payload, planHash: sha256(payload) }, run.domainGapAnalysis);

  run.transmissionManifest ??= [];
  run.transmissionManifest.push({
    id: `transmission-domain-gap-${run.transmissionManifest.length + 1}`,
    stage: "DOMAIN_GAP_RETRIEVAL_PLANNING",
    provider: generated.profile.provider,
    configuredModel: generated.profile.model,
    packetIds: [],
    sourceUnitIds: [],
    packetHashes: [contextHash],
    approvedPacketHashes: [contextHash],
    containsRawEvidence: false,
    derivationContracts: [context.schemaVersion],
    transmittedAt: new Date().toISOString()
  });

  const record = { status: "COMPLETED", plan, trace: generated.trace };
  run.domainRetrievalPlan = record;
  run.trace.push({ stage: "DOMAIN_GAP_RETRIEVAL_PLANNING", status: "COMPLETED", at: new Date().toISOString(), outputHash: plan.planHash });
  return record;
}

export function validateDomainLocalReread(result) {
  invariant(result?.schemaVersion === DOMAIN_LOCAL_REREAD_VERSION && result.status === "COMPLETED", "Domain local re-read version or status is invalid");
  invariant(result.authority === REREAD_AUTHORITY && JSON.stringify(result.limitations) === JSON.stringify(REREAD_LIMITATIONS), "Domain local re-read authority is invalid");
  invariant(result.iterationCount === 1, "Domain local re-read iterationCount must be 1");
  for (const key of ["planHash", "inputStageManifestHash", "outputStageManifestHash", "outputGapAnalysisHash", "executionPacketManifestHash", "passHash"]) {
    invariant(/^[a-f0-9]{64}$/.test(result[key]), `Domain local re-read ${key} is invalid`);
  }
  for (const key of ["targetDomainIds", "recoveredDomainIds", "upgradedDomainIds", "unchangedWeakDomainIds", "remainingSilentDomainIds"]) {
    invariant(Array.isArray(result[key]) && result[key].every((domain) => Object.hasOwn(DOMAINS, domain)), `Domain local re-read ${key} are invalid`);
  }
  const partitioned = [
    ...result.recoveredDomainIds,
    ...result.upgradedDomainIds,
    ...result.unchangedWeakDomainIds,
    ...result.remainingSilentDomainIds
  ];
  invariant(
    new Set(partitioned).size === partitioned.length
      && partitioned.length === result.targetDomainIds.length
      && result.targetDomainIds.every((domain) => partitioned.includes(domain)),
    "Domain local re-read outcomes must partition targetDomainIds"
  );
  const { passHash, ...payload } = result;
  invariant(sha256(payload) === passHash, "Domain local re-read failed its integrity check");
  return result;
}

export function executeDomainGapReread(run, input, options = {}) {
  invariant(run?.status === "AWAITING_TRANSMISSION_APPROVAL" && run.stage === "INTAKE_CONFIRMED" && !run.domainLocalReread, "Domain local re-read is not available from the current run state");
  invariant(run.domainRetrievalPlan?.status === "COMPLETED", "A completed domain retrieval plan is required before local re-read");
  invariant(Array.isArray(run.localSourceUnits) && run.localSourceUnits.length > 0, "Process-local evidence is required for domain local re-read");
  invariant(input?.confirmed === true && input.purpose === DOMAIN_LOCAL_REREAD_PURPOSE, "Explicit domain local re-read confirmation is required");

  const plan = validateDomainRetrievalPlan(run.domainRetrievalPlan.plan, run.domainGapAnalysis);
  invariant(input.planHash === plan.planHash, "The reviewed domain retrieval plan is no longer current");
  const beforeStagePackets = validateDomainStagePacketManifest(run.domainStagePackets);

  const domainSearchOverrides = Object.fromEntries(
    plan.suggestions.map((suggestion) => [suggestion.domain, { searchThemes: suggestion.searchThemes, synonymTerms: suggestion.synonymTerms }])
  );
  const sourceUnits = run.packets.flatMap((packet) => packet.sourceUnits);
  const intakeExcerpts = sourceUnits.filter(isSubjectBoundIntakeExcerpt);
  const refreshedExcerpts = createDomainGovernanceExcerptUnits(run.localSourceUnits, run.registeredSources, {
    domainSearchOverrides, reservedExcerptCount: intakeExcerpts.length
  });
  const retainedUnits = sourceUnits.filter((unit) => unit.evidenceKind !== "DOMAIN_GOVERNANCE_EXCERPT");
  const dossierUnits = retainedUnits.filter((unit) => unit.path === "intended-use-dossier.json");
  const nonDossierUnits = retainedUnits.filter((unit) => unit.path !== "intended-use-dossier.json");

  const packets = packetize([...nonDossierUnits, ...refreshedExcerpts, ...intakeExcerpts, ...dossierUnits], options.maxPacketChars);
  const executionPacketManifest = createExecutionPacketManifest({ ...run, packets });
  const afterStagePackets = buildDomainStagePackets({
    packets,
    dlpFindings: run.dlpFindings,
    sourceIngestion: run.sourceIngestion
  });
  const afterGapAnalysis = createDomainGapAnalysis({
    domainStagePackets: afterStagePackets,
    localSourceUnits: run.localSourceUnits,
    registeredSources: run.registeredSources,
    dlpFindings: run.dlpFindings
  });
  run.packets = packets;
  run.domainStagePackets = afterStagePackets;
  run.domainGapAnalysis = afterGapAnalysis;
  run.executionPacketManifest = executionPacketManifest;

  const targetDomainIds = plan.suggestions.map((item) => item.domain);
  const recoveredDomainIds = [];
  const upgradedDomainIds = [];
  const unchangedWeakDomainIds = [];
  const remainingSilentDomainIds = [];

  for (const domain of targetDomainIds) {
    const before = beforeStagePackets.domains[domain];
    const after = afterStagePackets.domains[domain];
    if (!after.density.assessmentEligible) {
      remainingSilentDomainIds.push(domain);
    } else if (!before.density.assessmentEligible && after.density.assessmentEligible) {
      recoveredDomainIds.push(domain);
    } else if (
      after.density.includedUnitCount > before.density.includedUnitCount
      || after.density.highRelevanceCount > before.density.highRelevanceCount
      || after.density.targetedObjectCoveragePercent > before.density.targetedObjectCoveragePercent
    ) {
      upgradedDomainIds.push(domain);
    } else {
      unchangedWeakDomainIds.push(domain);
    }
  }

  const payload = {
    schemaVersion: DOMAIN_LOCAL_REREAD_VERSION,
    status: "COMPLETED",
    authority: REREAD_AUTHORITY,
    limitations: [...REREAD_LIMITATIONS],
    iterationCount: 1,
    planHash: plan.planHash,
    targetDomainIds,
    recoveredDomainIds,
    upgradedDomainIds,
    unchangedWeakDomainIds,
    remainingSilentDomainIds,
    admittedExcerptUnitCount: refreshedExcerpts.length,
    inputStageManifestHash: beforeStagePackets.manifestHash,
    outputStageManifestHash: afterStagePackets.manifestHash,
    outputGapAnalysisHash: afterGapAnalysis.analysisHash,
    executionPacketManifestHash: run.executionPacketManifest.manifestHash
  };
  const result = validateDomainLocalReread({ ...payload, passHash: sha256(payload) });
  run.domainLocalReread = result;
  run.trace.push({ stage: "DOMAIN_LOCAL_BOUNDED_REREAD", status: "COMPLETED", at: new Date().toISOString(), planHash: plan.planHash, outputHash: result.passHash });
  return result;
}
