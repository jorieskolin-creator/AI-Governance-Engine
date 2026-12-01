import { invariant } from "../contracts.js";
import { sha256 } from "../core/hash.js";
import { buildOfflineDomainExecutionPlan, domainScheduleMs } from "./domain-execution-plan.js";
import { measureOfflineClaimVerification } from "./pipeline.js";
import { ModelBudget } from "./provider-client.js";

const VERSION = "offline-whole-run-execution-plan-1.3.0";
const DOMAIN = "DOMAIN_ASSESSMENT";
const countIsValid = (value) => Number.isSafeInteger(value) && value >= 0;
const cost = (attempt) => attempt.estimatedInputTokens + attempt.reservedOutputTokens;
const sum = (items, getValue) => items.reduce((total, item) => total + getValue(item), 0);
const fallbackAttempts = (batch) => batch.routes.flatMap(({ normal, repair }) => [normal, repair]);
const addCapacity = (a, b) => ({ calls: (a?.calls ?? 0) + (b?.calls ?? 0), tokens: (a?.tokens ?? 0) + (b?.tokens ?? 0) });

function addPhase(path, stage, { calls, tokens, elapsedMs }) {
  if (!calls) return;
  invariant([calls, tokens, elapsedMs].every(countIsValid), "Invalid offline workload estimate");
  const entry = path.stages[stage] ??= { calls: 0, tokens: 0, firstStartMs: path.elapsedMs, elapsedMs: 0 };
  path.elapsedMs += elapsedMs;
  path.calls += calls;
  path.tokens += tokens;
  entry.calls += calls;
  entry.tokens += tokens;
  // ModelBudget measures from the first attempt in a stage, even when that stage is revisited later.
  entry.elapsedMs = path.elapsedMs - entry.firstStartMs;
}

function addOperation(path, operation, stage, count, estimate, contingency) {
  if (count === 0) return;
  if (count == null) path.missing.push(`${operation}:COUNT`);
  const attempts = contingency ? estimate?.allEligibleAttempts : estimate?.primary ? [estimate.primary] : null;
  if (attempts == null) path.missing.push(`${operation}:ATTEMPTS`);
  else {
    invariant(Array.isArray(attempts) && attempts.length > 0 && attempts.every((attempt) =>
      attempt && [attempt.estimatedInputTokens, attempt.reservedOutputTokens, attempt.elapsedMs].every(countIsValid)),
    `Invalid offline attempt estimate for ${operation}`);
    if (contingency) invariant(attempts.length % 2 === 0 && estimate.primary && attempts.some((attempt) =>
      attempt.estimatedInputTokens >= estimate.primary.estimatedInputTokens && attempt.reservedOutputTokens >= estimate.primary.reservedOutputTokens
      && attempt.elapsedMs >= estimate.primary.elapsedMs), `Contingency requires a normal/repair pair per modeled route for ${operation}`);
  }
  // A known operation still requires call capacity when its request size or timings are unknown.
  if (count != null) addPhase(path, stage, {
    calls: count * (attempts?.length ?? (contingency ? 2 : 1)),
    tokens: count * sum(attempts ?? [], cost),
    elapsedMs: count * sum(attempts ?? [], (attempt) => attempt.elapsedMs)
  });
}

function findLimitViolations(path, budget, { includeElapsed = true } = {}) {
  const collect = (scope, value, limits) => Object.entries(limits).flatMap(([metric, limit]) =>
    (includeElapsed || metric !== "elapsedMs") && limit != null && value[metric] > limit ? [{ scope, metric, required: value[metric], limit }] : []);
  return [
    ...collect("RUN", path, { calls: budget.maxCalls, tokens: budget.maxTokens, elapsedMs: budget.maxMs }),
    ...Object.entries(path.stages).flatMap(([stage, entry]) => collect(stage, entry, {
      calls: budget.maxCallsByStage[stage], tokens: budget.maxTokensByStage[stage], elapsedMs: budget.maxMsByStage[stage]
    }))
  ];
}

function capacityDiagnostic(path, budget) {
  invariant([path.calls, path.tokens].every(countIsValid), "Invalid offline call/token capacity total");
  const violations = findLimitViolations(path, budget, { includeElapsed: false });
  const status = violations.length ? "EXCEEDS_CONFIGURED_CAPS"
    : path.missing.length ? "WORKLOAD_BOUNDS_REQUIRED" : "FITS_CONFIGURED_CAPS";
  return { status, missing: path.missing, violations };
}

function estimateBeforeClaimReview(path, hold, budget) {
  const required = addCapacity(path, hold);
  const stages = { ...path.stages };
  for (const [stage, capacity] of Object.entries(hold.stages)) stages[stage] = addCapacity(stages[stage], capacity);
  const missing = [...path.missing, ...hold.missing];
  return { ...capacityDiagnostic({ ...required, stages, missing }, budget), work: addCapacity(path), required };
}

function estimatePath(domainPlan, budget, workload, hold, contingency) {
  const path = { calls: 0, tokens: 0, elapsedMs: 0, stages: {}, missing: [] };
  const { candidateClaims, ambiguousRouting, solutionFactVerification, estimates } = workload;
  const optionalCall = (value) => value == null ? null : Number(value);
  const add = (operation, stage, count) => addOperation(path, operation, stage, count, estimates?.[operation], contingency);
  add("solutionUnderstanding", "SOLUTION_UNDERSTANDING", 1);
  add("solutionFactVerification", "VERIFICATION", optionalCall(solutionFactVerification));
  add("semanticRouting", "ROUTING", optionalCall(ambiguousRouting));

  const planned = domainPlan.batches.filter(({ status }) => status === "PLANNED");
  const { configuredAttemptTimeoutMs, targetDomainMs, domainConcurrency, requiredPrimaryCalls } = domainPlan.feasibility;
  const batchAttempts = contingency ? fallbackAttempts : ({ routes }) => [routes[0].normal];
  const blockedCalls = requiredPrimaryCalls - planned.length;
  addPhase(path, DOMAIN, {
    calls: blockedCalls + sum(planned, (batch) => batchAttempts(batch).length),
    tokens: sum(planned, (batch) => sum(batchAttempts(batch), cost)),
    elapsedMs: contingency ? domainScheduleMs(planned, domainConcurrency, (batch) => batchAttempts(batch).length * configuredAttemptTimeoutMs) : targetDomainMs
  });

  if (blockedCalls) path.missing.push("domainAssessment:BLOCKED_BATCHES");
  // At this point no claim attempt has drawn from either hold. Review and publication
  // are already in the whole-run totals below; adding both holds there would double count.
  const beforeClaimReview = estimateBeforeClaimReview(path, hold, budget);
  const claimBlockStartMs = path.elapsedMs;
  add("claimVerification", "VERIFICATION", candidateClaims);
  // In the stress case each claim can take the dispute path; operations interleave across roles.
  if (contingency) {
    add("targetedRescan", DOMAIN, candidateClaims);
    add("claimVerificationRecheck", "VERIFICATION", candidateClaims);
    add("claimAdjudication", "ADJUDICATION", candidateClaims);
    if (candidateClaims > 0) for (const stage of [DOMAIN, "VERIFICATION", "ADJUDICATION"]) {
      const entry = path.stages[stage];
      entry.firstStartMs = Math.min(entry.firstStartMs, claimBlockStartMs);
      entry.elapsedMs = path.elapsedMs - entry.firstStartMs;
    }
  }
  add("synthesis", "SYNTHESIS", 1);
  add("factCheck", "FACT_CHECK", 1);
  if (contingency) {
    add("factCheckClaimReanalysis", "ADJUDICATION", candidateClaims);
    add("factCheckRepairedNarrative", "FACT_CHECK", 1);
  }
  invariant([path.calls, path.tokens, path.elapsedMs].every(countIsValid), "Invalid offline workload total");
  path.violations = findLimitViolations(path, budget);
  path.stages = Object.fromEntries(Object.entries(path.stages).map(([stage, { firstStartMs, ...entry }]) => [stage, entry]));
  return { ...path, beforeClaimReview };
}

function estimateIndependentReviewHeadroom(candidateClaims, estimates) {
  const path = { calls: 0, tokens: 0, elapsedMs: 0, stages: {}, missing: [] };
  // The runtime pool may be used only by the first independent verification or dispute adjudication attempt.
  // Until disputes can be bounded separately, every candidate could require adjudication.
  addOperation(path, "claimVerification", "VERIFICATION", candidateClaims, estimates?.claimVerification, false);
  addOperation(path, "claimAdjudication", "ADJUDICATION", candidateClaims, estimates?.claimAdjudication, false);
  return path;
}

function estimateSampledClaimVerification(run, policy, samples) {
  const { claims, primaryElapsedMs, contingencyAttemptElapsedMs } = samples;
  invariant(Array.isArray(claims) && claims.length > 0, "Claim verification samples require at least one cited candidate");
  invariant([primaryElapsedMs, contingencyAttemptElapsedMs].every(countIsValid) && primaryElapsedMs > 0
    && contingencyAttemptElapsedMs >= primaryElapsedMs, "Claim verification samples require explicit primary and contingency attempt times");
  const allEligibleAttempts = [];
  for (const claim of claims) {
    const measured = measureOfflineClaimVerification(run, claim, { policy });
    // Align by actual attempt position (normal then repair). An alternate verifier may be first for another claim.
    for (const [index, attempt] of fallbackAttempts(measured).entries()) {
      const previous = allEligibleAttempts[index];
      allEligibleAttempts[index] = {
        estimatedInputTokens: Math.max(previous?.estimatedInputTokens ?? 0, attempt.estimatedInputTokens),
        reservedOutputTokens: Math.max(previous?.reservedOutputTokens ?? 0, attempt.reservedOutputTokens),
        elapsedMs: contingencyAttemptElapsedMs
      };
    }
  }
  return { sampleCount: claims.length, primary: { ...allEligibleAttempts[0], elapsedMs: primaryElapsedMs }, allEligibleAttempts };
}

// Non-domain estimates are scenario inputs: one rendered-size/time budget per primary attempt and a
// normal/repair pair for each modeled route. Use upper estimates across the operation's possible packets.
export function buildOfflineWholeRunExecutionPlan(run, { budget = new ModelBudget().view(), workload = {}, ...options } = {}) {
  const { ambiguousRouting, solutionFactVerification, maxDomainClaimsPerBatch, claimVerificationSamples } = workload;
  let { candidateClaims } = workload;
  invariant(candidateClaims == null || countIsValid(candidateClaims), "Invalid modeled candidate claim count");
  invariant(maxDomainClaimsPerBatch == null || (countIsValid(maxDomainClaimsPerBatch) && maxDomainClaimsPerBatch > 0
    && maxDomainClaimsPerBatch < Number.MAX_SAFE_INTEGER), "Invalid modeled domain batch claim bound");
  invariant(candidateClaims == null || maxDomainClaimsPerBatch == null, "Specify either a candidate claim count or a domain batch claim bound");
  invariant([ambiguousRouting, solutionFactVerification].every((value) => value == null || typeof value === "boolean"),
    "Optional pre-domain calls require a Boolean workload assumption");
  invariant(claimVerificationSamples == null || workload.estimates?.claimVerification == null,
    "Specify either claim verification samples or a supplied claimVerification estimate");
  const domainPlan = buildOfflineDomainExecutionPlan(run, { ...options, budget, maxDomainClaimsPerBatch: maxDomainClaimsPerBatch ?? undefined });
  if (maxDomainClaimsPerBatch != null) {
    candidateClaims = domainPlan.batches.filter(({ status }) => status === "PLANNED").length * maxDomainClaimsPerBatch;
    invariant(countIsValid(candidateClaims), "Invalid modeled candidate claim count");
  }
  const sampledClaimVerification = claimVerificationSamples == null ? null : estimateSampledClaimVerification(run, options.policy, claimVerificationSamples);
  const estimates = sampledClaimVerification ? { ...workload.estimates, claimVerification: sampledClaimVerification } : workload.estimates;
  const scenario = { ...workload, candidateClaims, estimates };
  const hold = estimateIndependentReviewHeadroom(candidateClaims, estimates);
  const independentReviewHeadroom = { ...capacityDiagnostic(hold, budget), requiredByStage: hold.missing.length ? null
    : Object.fromEntries(Object.entries(hold.stages).map(([stage, capacity]) => [stage, addCapacity(capacity)])) };
  const primary = estimatePath(domainPlan, budget, scenario, hold, false);
  const contingency = estimatePath(domainPlan, budget, scenario, hold, true);
  const domainIssues = domainPlan.feasibility.issues;
  const checks = [primary, contingency, primary.beforeClaimReview, contingency.beforeClaimReview];
  const status = domainIssues.length || checks.some(({ violations }) => violations.length) ? "DOES_NOT_FIT_MODELED_LIMITS"
    : checks.some(({ missing }) => missing.length) ? "WORKLOAD_BOUNDS_REQUIRED" : "MODELED_ENVELOPE_FITS_OFFLINE";
  const summary = {
    version: VERSION, domainPlanHash: domainPlan.manifestHash, status, domainIssues,
    volumeAssumptions: { candidateClaims: candidateClaims ?? null, maxDomainClaimsPerBatch: maxDomainClaimsPerBatch ?? null,
      ambiguousRouting: ambiguousRouting ?? null, solutionFactVerification: solutionFactVerification ?? null },
    limits: { calls: budget.maxCalls, tokens: budget.maxTokens, elapsedMs: budget.maxMs,
      callsByStage: budget.maxCallsByStage, tokensByStage: budget.maxTokensByStage, elapsedMsByStage: budget.maxMsByStage },
    primary, contingency, independentReviewHeadroom,
    ...(sampledClaimVerification ? { sampledClaimVerification } : {}),
    // These are scenario estimates, not enforced response bounds or runtime reservations.
    authorizesExecution: false
  };
  return { ...summary, manifestHash: sha256(summary) };
}
