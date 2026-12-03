import { DOMAINS, invariant } from "../contracts.js";
import { sha256, stableId } from "../core/hash.js";
import { bindDerivedUnitToDomains, scoreTextForDomains } from "../intake/domain-stage-packets.js";
import { deniesProviderClaims, EVIDENCE_ROLES } from "../intake/evidence-qualification.js";
import { DOMAIN_CLAIMS_SCHEMA, validateExecutionApproval } from "./contracts.js";
import { assessmentWorkItems } from "./integrity.js";
import { validateExecutionPacketManifest } from "./preflight.js";
import { packetHash, plannedDomainPrompt, PROMPT_VERSIONS } from "./prompts.js";
import { describeRenderedAttempt, ModelBudget, PROVIDER_TIMEOUT_MS, renderProviderAttempt } from "./provider-client.js";

export const DOMAIN_EXECUTION_PLAN_VERSION = "domain-execution-plan-1.1.0";
const TARGET_INPUT_TOKENS = 8_000;
const MAX_INPUT_TOKENS = 12_000;
const MAX_WORK_ITEMS = 24;
const TARGET_ATTEMPT_MS = 45_000;
const MAX_PRIMARY_CALLS = 36;
const MAX_PRIMARY_TOKENS = 525_000;
const DOMAIN_STAGE = "DOMAIN_ASSESSMENT";
const objectFamily = (id) => id?.replace(/^(?:CTRL-|AP-)/, "");
const sorted = (values) => [...new Set(values)].sort();

function routeCandidates(policy, stage, allowedProviders, excludeProviders = []) {
  try { return policy.candidates(stage, { allowedProviders, excludeProviders }); }
  catch { return []; }
}

function measuredAttempt(request) {
  return describeRenderedAttempt(renderProviderAttempt(request));
}

function batchRoutes(policy, approval, packets) {
  const allowed = [...approval.get(packets[0].id)].filter((provider) => packets.every(({ id }) => approval.get(id).has(provider)));
  const assessors = routeCandidates(policy, DOMAIN_STAGE, allowed);
  return assessors.filter((profile, index) => assessors.findIndex((route) => route.provider === profile.provider) === index).flatMap((profile) => {
    const verifierRoutes = routeCandidates(policy, "VERIFICATION", allowed, [profile.provider]).flatMap((verifier) => {
      const adjudicators = routeCandidates(policy, "ADJUDICATION", allowed, [profile.provider, verifier.provider]);
      return adjudicators.length ? [{ profileId: verifier.id, adjudicatorProfileIds: adjudicators.map(({ id }) => id) }] : [];
    });
    return verifierRoutes.length ? [{ profile, verifierRoutes }] : [];
  });
}

function scopedCriteria(knowledge, domain, workItems) {
  const ids = new Set(workItems.flatMap(({ objectId, parentId }) => [objectId, parentId]));
  const object = ({ id, authoringObjectId, title, definition, severity, indicators, evidenceRules }) => ({
    id, authoringObjectId, title, definition, severity, indicators, evidenceRules
  });
  return {
    controls: knowledge.controls.filter((item) => item.domain === domain && (ids.has(item.id) || ids.has(item.authoringObjectId))).map(object),
    antiPatterns: knowledge.antipatterns.filter((item) => item.domain === domain && ids.has(item.id)).map(object),
    requirements: knowledge.requirements.filter((item) => item.domain === domain && ids.has(item.id))
      .map(({ id, title, authority, interpretation, applicability }) => ({ id, title, authority, interpretation, applicability }))
  };
}

function selectedPackets(run, sourceUnitIds) {
  const selected = new Set(sourceUnitIds);
  return run.packets.map((packet) => ({ ...packet, sourceUnits: packet.sourceUnits.filter((unit) => selected.has(unit.id)) }))
    .filter((packet) => packet.sourceUnits.length);
}

function batchRequest(domain, workItems, packets, knowledge, maxClaims) {
  return {
    prompt: plannedDomainPrompt({ domain, assessmentWorkItems: workItems, packets, criteria: scopedCriteria(knowledge, domain, workItems), maxClaims }),
    schemaName: `domain_${domain.toLowerCase()}_claims`, schema: DOMAIN_CLAIMS_SCHEMA, maxClaims,
    packetHash: packetHash(packets), promptVersion: PROMPT_VERSIONS.adaptiveDomain
  };
}

export function adaptiveDomainBatchRequest(run, batch, workItems, { knowledge, policy, maxDomainClaimsPerBatch }) {
  invariant(batch.status === "PLANNED", "Adaptive domain requests require a planned batch");
  const packets = selectedPackets(run, batch.sourceUnitIds);
  const allowed = new Set(batch.routes.map(({ profileId }) => profileId));
  const candidates = policy.candidates(DOMAIN_STAGE, { allowedProviders: sorted(batch.routes.map(({ provider }) => provider)) });
  const profiles = batch.routes.map(({ profileId }) => candidates.find(({ id }) => id === profileId));
  invariant(profiles.length && profiles.every(Boolean) && allowed.size === profiles.length, "Adaptive domain batch routes changed");
  const [profile, ...fallbackProfiles] = profiles;
  return { packets, request: { ...batchRequest(batch.domain, workItems, packets, knowledge, maxDomainClaimsPerBatch), profile, fallbackProfiles, plannedAttempts: batch.routes } };
}

function workGroups(workItems, criterionObjects) {
  const groups = new Map();
  for (const item of workItems) {
    const parent = item.parentId ?? item.objectId;
    const key = objectFamily(criterionObjects.get(parent) ?? parent);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()];
}

function domainBindingInputs(run, knowledge, f5ExcerptIds) {
  const allUnits = run.packets.flatMap(({ sourceUnits }) => sourceUnits);
  const declaration = allUnits.find(({ evidenceKind }) => evidenceKind === "DECLARATION");
  const evidence = allUnits.filter((unit) => unit !== declaration && !deniesProviderClaims(unit)).map((unit) => {
    const derived = bindDerivedUnitToDomains(unit);
    if (f5ExcerptIds?.has(unit.id)) {
      derived.set("F", { ...derived.get("F"), targetObjectIds: ["F5"] });
    }
    return {
      unit, origin: derived ? "DERIVED_UNIT_SIGNALS" : "LOCAL_TEXT_FALLBACK",
      domains: derived ?? scoreTextForDomains(`${unit.path}\n${unit.content.slice(0, 1200)}`)
    };
  });
  const criterionObjects = new Map([...knowledge.controls, ...knowledge.requirements].filter(({ authoringObjectId }) => authoringObjectId)
    .map(({ id, authoringObjectId }) => [id, authoringObjectId]));
  return { declaration, evidence, criterionObjects };
}

function selectGroupEvidence(domain, workItems, evidence, criterionObjects) {
  const ids = new Set(workItems.flatMap(({ objectId, parentId }) => [objectId, parentId])
    .flatMap((id) => [id, objectFamily(id), criterionObjects.get(id)]));
  const selected = [];
  for (const { unit, domains } of evidence) {
    const signal = domains.get(domain);
    if (!signal) continue;
    if (!signal.targetObjectIds.length) selected.push({ sourceUnitId: unit.id, binding: "DOMAIN_ONLY" });
    else if (signal.targetObjectIds.some((id) => ids.has(id) || ids.has(objectFamily(id)))) {
      selected.push({ sourceUnitId: unit.id, binding: "CRITERION_TARGETED" });
    }
  }
  return selected;
}

// Offline diagnostic of the current routing rules, before work groups are merged into batches.
// A routing signal is not verified relevance, a claim, or approval to send evidence.
export function auditOfflineDomainBindings(run, { knowledge }) {
  validateExecutionPacketManifest(run);
  const { evidence, criterionObjects } = domainBindingInputs(run, knowledge);
  return {
    units: evidence.map(({ unit, origin, domains }) => ({
      sourceUnitId: unit.id, origin,
      signals: [...domains.values()].map(({ domain, targetObjectIds }) => ({ domain, targetObjectIds }))
    })),
    groups: Object.keys(DOMAINS).flatMap((domain) => workGroups(
      assessmentWorkItems(knowledge, run.approvedIntake.effectiveDossier, domain), criterionObjects
    ).map((group) => ({
      domain, workItemIds: group.map(({ objectId }) => objectId),
      bindings: selectGroupEvidence(domain, group, evidence, criterionObjects)
    })))
  };
}

export function domainScheduleMs(batches, domainConcurrency, attemptTime = () => TARGET_ATTEMPT_MS) {
  const lanes = Array.from({ length: domainConcurrency }, () => 0);
  for (const domain of Object.keys(DOMAINS)) {
    const lane = lanes.indexOf(Math.min(...lanes));
    lanes[lane] += batches.filter((batch) => batch.domain === domain).reduce((total, batch) => total + attemptTime(batch), 0);
  }
  return Math.max(...lanes);
}

export function evaluateDomainFeasibility(batches, budget, { domainConcurrency = 3 } = {}) {
  invariant(Number.isInteger(domainConcurrency) && domainConcurrency > 0 && domainConcurrency <= Object.keys(DOMAINS).length,
    "Domain planning concurrency must be between 1 and 6");
  const hardCalls = Math.min(budget.maxCalls, budget.maxCallsByStage[DOMAIN_STAGE] ?? Infinity);
  const hardTokens = Math.min(budget.maxTokens, budget.maxTokensByStage[DOMAIN_STAGE] ?? Infinity);
  const hardMs = Math.min(budget.maxMs, budget.maxMsByStage[DOMAIN_STAGE] ?? Infinity);
  const callTarget = Math.min(MAX_PRIMARY_CALLS, Math.floor(hardCalls * 0.75));
  const tokenTarget = Math.min(MAX_PRIMARY_TOKENS, Math.floor(hardTokens * 0.75));
  const blockedBatches = batches.filter((batch) => batch.status === "BLOCKED");
  const planned = batches.filter((batch) => batch.status === "PLANNED");
  const inputEstimates = [...planned, ...blockedBatches].filter(({ routes }) => routes.length)
    .map(({ routes }) => Math.max(...routes.map(({ repair }) => repair.estimatedInputTokens))).sort((a, b) => a - b);
  const totalTokens = ({ estimatedInputTokens, reservedOutputTokens }) => estimatedInputTokens + reservedOutputTokens;
  const primaryTokens = planned.reduce((sum, { routes: [route] }) => sum + totalTokens(route.normal), 0);
  const allEligibleAttempts = planned.reduce((totals, { routes }) => ({
    calls: totals.calls + routes.length * 2,
    tokens: totals.tokens + routes.reduce((sum, route) => sum + totalTokens(route.normal) + totalTokens(route.repair), 0)
  }), { calls: 0, tokens: 0 });
  const p95InputTokens = inputEstimates[Math.ceil(inputEstimates.length * 0.95) - 1] ?? 0;
  const targetDomainMs = domainScheduleMs(planned, domainConcurrency);
  const issues = sorted([
    ...blockedBatches.map(({ reason }) => reason),
    ...((planned.length + blockedBatches.length) > hardCalls ? ["DOMAIN_CALL_LIMIT_EXCEEDED"] : planned.length > callTarget ? ["DOMAIN_CALL_HEADROOM_INSUFFICIENT"] : []),
    ...(primaryTokens > hardTokens ? ["DOMAIN_TOKEN_LIMIT_EXCEEDED"] : primaryTokens > tokenTarget ? ["DOMAIN_TOKEN_HEADROOM_INSUFFICIENT"] : []),
    ...(p95InputTokens > TARGET_INPUT_TOKENS ? ["DOMAIN_INPUT_TARGET_EXCEEDED"] : []),
    ...(targetDomainMs > hardMs ? ["DOMAIN_TIME_TARGET_EXCEEDS_LIMIT"] : [])
  ]);
  return {
    status: issues.length ? "DOES_NOT_FIT_DOMAIN_TARGETS" : "DOMAIN_TARGETS_MET_OFFLINE",
    issues, requiredPrimaryCalls: planned.length + blockedBatches.length, primaryTokens,
    p95InputTokens, maxInputTokens: inputEstimates.at(-1) ?? 0,
    targetDomainMs, domainConcurrency, configuredAttemptTimeoutMs: PROVIDER_TIMEOUT_MS,
    allEligibleAttempts: { ...allEligibleAttempts, fitsDomainHardCaps: allEligibleAttempts.calls <= hardCalls && allEligibleAttempts.tokens <= hardTokens },
    limits: { hardCalls, hardTokens, hardMs, callTarget, tokenTarget, inputTarget: TARGET_INPUT_TOKENS, inputHardLimit: MAX_INPUT_TOKENS },
    // These are domain-stage estimates only, not a reservation for the rest of the pipeline.
    wholeRunValidated: false
  };
}

export function buildOfflineDomainExecutionPlan(run, options) {
  return buildDomainExecutionPlan(run, options, false);
}

// Approval can change budget caps without changing evidence, routes, or the execution schedule.
export function domainExecutionWorkHash({ manifestHash, feasibility, ...work }) {
  return sha256({ ...work, domainConcurrency: feasibility.domainConcurrency });
}

function invalidDeferralSelection(message) {
  return Object.assign(new Error(message), { statusCode: 422, failureCode: "PARTIAL_SCOPE_SELECTION_INVALID" });
}

export function buildOfflinePartialDomainProposal(run, { budget = new ModelBudget().view(), ...options }, { expectedWorkPlanHash, deferredBatchIds }) {
  if (!Array.isArray(deferredBatchIds) || !deferredBatchIds.length) throw invalidDeferralSelection("Identify at least one batch to defer");
  const requested = new Set(deferredBatchIds);
  if (requested.size !== deferredBatchIds.length) throw invalidDeferralSelection("Deferral batch IDs must be unique");
  const fullPlan = buildOfflineDomainExecutionPlan(run, { ...options, budget });
  const fullWorkPlanHash = domainExecutionWorkHash(fullPlan);
  if (expectedWorkPlanHash !== fullWorkPlanHash) {
    throw Object.assign(new Error("The full assessment work plan changed before proposing deferrals"), { statusCode: 409, failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
  }
  const deferrals = fullPlan.batches.filter(({ id, status }) => status === "PLANNED" && requested.has(id));
  if (deferrals.length !== requested.size) throw invalidDeferralSelection("Only existing planned batches can be proposed for deferral");

  const batches = fullPlan.batches.map((batch) => requested.has(batch.id)
    ? { ...batch, status: "PROPOSED_DEFERRAL", reason: "DEFERRED_BY_SCOPE" }
    : batch);
  const identity = { version: "partial-domain-proposal-1.0.0", fullWorkPlanHash, deferredBatchIds: deferrals.map(({ id }) => id) };
  return {
    ...identity,
    proposalHash: sha256(identity),
    authorizesExecution: false,
    executionPacketManifestHash: fullPlan.executionPacketManifestHash,
    acquisitionManifestHash: run.executionPacketManifest.acquisitionManifestHash,
    batches,
    fullPlanOmissions: fullPlan.omissions,
    feasibility: evaluateDomainFeasibility(batches, budget, { domainConcurrency: fullPlan.feasibility.domainConcurrency })
  };
}

// A summary can narrow the search, but the approved excerpt itself must state an
// obligation or exemption. A negative declaration is as relevant as a positive one.
function isF5ReviewExcerpt(unit) {
  if (unit.evidenceKind !== "DOMAIN_GOVERNANCE_EXCERPT" || unit.evidenceRole !== EVIDENCE_ROLES.SOLUTION_DECLARATION) return false;
  const { sanitizedExcerpt } = JSON.parse(unit.content); // Already validated by the execution manifest.
  return /\bmonitoring[ \t]+review[ \t]+is(?:[ \t]+not)?[ \t]+required\b/i.test(sanitizedExcerpt);
}

// Compare offline alternatives using the real batching, rendering, and route checks.
// The optional F5 experiment does not modify packets or the executable plan.
export function compareOfflineBroadHintReview(run, options, { reviewF5Excerpts = false } = {}) {
  const baseline = buildOfflineDomainExecutionPlan(run, options);
  const audit = auditOfflineDomainBindings(run, options);
  const unitById = new Map(run.packets.flatMap(({ sourceUnits }) => sourceUnits.map((unit) => [unit.id, unit])));
  const targetedBySourceAndDomain = new Map();
  const groups = audit.groups.map(({ domain, workItemIds, bindings }) => {
    const targeted = bindings.filter(({ binding }) => binding === "CRITERION_TARGETED");
    for (const { sourceUnitId } of targeted) {
      const key = `${unitById.get(sourceUnitId).sourceId}:${domain}`;
      const references = targetedBySourceAndDomain.get(key) ?? [];
      references.push({ sourceUnitId, workItemIds });
      targetedBySourceAndDomain.set(key, references);
    }
    return { domain, workItemIds, disposition: targeted.length ? "CRITERION_TARGETED"
      : bindings.length ? "BROAD_HINT_REVIEW_ONLY" : "NO_LOCAL_BINDING" };
  });
  // Limit local review to same-domain targets from already-qualified units of the same pinned source.
  // A sibling is only a review lead: it cannot establish relevance of an exact excerpt.
  const review = audit.units.flatMap(({ sourceUnitId, signals }) => signals.filter(({ targetObjectIds }) => !targetObjectIds.length)
    .map(({ domain }) => ({ sourceUnitId, domain,
      sameSourceTargets: targetedBySourceAndDomain.get(`${unitById.get(sourceUnitId).sourceId}:${domain}`) ?? [] })));
  const f5ExcerptIds = new Set((reviewF5Excerpts ? review : []).filter(({ sourceUnitId, domain, sameSourceTargets }) =>
    domain === "F" && sameSourceTargets.some(({ sourceUnitId: siblingId, workItemIds }) =>
      unitById.get(siblingId).evidenceKind === "DOCUMENT_SUMMARY" && workItemIds.includes("CTRL-F5"))
    && isF5ReviewExcerpt(unitById.get(sourceUnitId))).map(({ sourceUnitId }) => sourceUnitId));
  const trial = buildDomainExecutionPlan(run, options, true, f5ExcerptIds);
  // Leave no-request items in `groups`, rather than presenting review-only work as no evidence.
  const summarize = ({ feasibility, batches }) => ({ feasibility, batches: batches.filter(({ status }) => status !== "NO_ROUTED_EVIDENCE") });
  return { authorizesExecution: false, baseline: summarize(baseline), trial: summarize(trial), groups, review,
    ...(reviewF5Excerpts ? { f5ExcerptIds: sorted(f5ExcerptIds) } : {}) };
}

function buildDomainExecutionPlan(run, { knowledge, policy, budget = new ModelBudget().view(), domainConcurrency = 3, maxDomainClaimsPerBatch } = {}, criterionTargetedOnly, f5ExcerptIds) {
  invariant(maxDomainClaimsPerBatch === undefined || (Number.isSafeInteger(maxDomainClaimsPerBatch) && maxDomainClaimsPerBatch > 0
    && maxDomainClaimsPerBatch < Number.MAX_SAFE_INTEGER), "Invalid domain batch claim bound");
  validateExecutionPacketManifest(run);
  const approval = new Map(validateExecutionApproval(run.approval, run).approvedPackets.map(({ packetId, providers }) => [packetId, new Set(providers)]));
  const { declaration, evidence, criterionObjects } = domainBindingInputs(run, knowledge, f5ExcerptIds);
  const batches = []; const workItemsByDomain = {};
  const createBatch = (domain, workItems, selection) => {
    const selectedIds = new Set(selection);
    const workItemIds = workItems.map(({ objectId }) => objectId);
    const base = { id: stableId("domain-batch", { domain, workItemIds }), domain, workItemIds };
    if (!selectedIds.size) return { ...base, status: "NO_ROUTED_EVIDENCE", sourceUnitIds: [], routes: [] };
    if (declaration) selectedIds.add(declaration.id);
    const packets = selectedPackets(run, selectedIds);
    const baseRequest = batchRequest(domain, workItems, packets, knowledge, maxDomainClaimsPerBatch);
    const routes = batchRoutes(policy, approval, packets).map(({ profile, verifierRoutes }) => {
      const request = { ...baseRequest, profile, preserveEvidence: true };
      return {
        profileId: profile.id, provider: profile.provider, model: profile.model, verifierRoutes,
        normal: measuredAttempt(request), repair: measuredAttempt({ ...request, repair: true })
      };
    });
    const reason = !routes.length ? "DOMAIN_INDEPENDENT_ROUTE_UNAVAILABLE"
      : workItems.length > MAX_WORK_ITEMS ? "DOMAIN_BATCH_COMPLEXITY_LIMIT"
        : routes.some(({ repair }) => repair.estimatedInputTokens > MAX_INPUT_TOKENS) ? "DOMAIN_REQUEST_TOO_LARGE" : null;
    return { ...base, status: reason ? "BLOCKED" : "PLANNED", reason, sourceUnitIds: sorted(selectedIds), routes };
  };
  for (const domain of Object.keys(DOMAINS)) {
    const items = assessmentWorkItems(knowledge, run.approvedIntake.effectiveDossier, domain);
    workItemsByDomain[domain] = items;
    let pending = []; let pendingSelection = []; let pendingBatch = null;
    for (const group of workGroups(items, criterionObjects)) {
      const bindings = selectGroupEvidence(domain, group, evidence, criterionObjects);
      const selection = (criterionTargetedOnly ? bindings.filter(({ binding }) => binding === "CRITERION_TARGETED") : bindings)
        .map(({ sourceUnitId }) => sourceUnitId);
      const canCombine = pendingBatch?.status === "PLANNED" && selection.length && pending.length + group.length <= MAX_WORK_ITEMS;
      const combined = canCombine ? createBatch(domain, [...pending, ...group], [...pendingSelection, ...selection]) : null;
      if (combined?.status === "PLANNED" && combined.routes.every(({ repair }) => repair.estimatedInputTokens <= TARGET_INPUT_TOKENS)) {
        pending.push(...group);
        pendingSelection.push(...selection);
        pendingBatch = combined;
      } else {
        if (pendingBatch) batches.push(pendingBatch);
        pending = group;
        pendingSelection = selection;
        pendingBatch = createBatch(domain, group, selection);
      }
    }
    if (pendingBatch) batches.push(pendingBatch);
  }
  const usedIds = new Set(batches.filter(({ status }) => status === "PLANNED").flatMap(({ sourceUnitIds }) => sourceUnitIds));
  const payload = {
    version: DOMAIN_EXECUTION_PLAN_VERSION, snapshotHash: run.approvedIntake.snapshotHash,
    ...(maxDomainClaimsPerBatch === undefined ? {} : { maxDomainClaimsPerBatch }),
    executionPacketManifestHash: run.executionPacketManifest.manifestHash,
    providerApprovalHash: sha256([...approval.entries()].map(([id, providers]) => [id, sorted(providers)])),
    criteriaHash: sha256({ version: knowledge.version, workItemsByDomain, controls: knowledge.controls, requirements: knowledge.requirements, antiPatterns: knowledge.antipatterns }),
    batches,
    omissions: evidence.filter(({ unit }) => !usedIds.has(unit.id)).map(({ unit, domains }) => ({
      sourceUnitId: unit.id, reason: batches.some(({ status, sourceUnitIds }) => status === "BLOCKED" && sourceUnitIds.includes(unit.id))
        ? "IN_BLOCKED_BATCH" : domains.size ? "NO_APPLICABLE_WORK_ITEM_BINDING" : "NO_LOCAL_DOMAIN_BINDING"
    })),
    feasibility: evaluateDomainFeasibility(batches, budget, { domainConcurrency })
  };
  return { ...payload, manifestHash: sha256(payload) };
}
