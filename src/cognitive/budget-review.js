import { DOMAINS, invariant } from "../contracts.js";
import { sha256 } from "../core/hash.js";
import { CLAIM_REVIEW_STEPS } from "./claim-review-timing.js";
import { PARTIAL_BUDGET_APPROVAL_VERSION } from "./contracts.js";
import { buildOfflineDomainExecutionPlan, buildOfflinePartialDomainProposal, domainExecutionWorkHash } from "./domain-execution-plan.js";
import { measureReviewedOpening } from "./pipeline.js";
import { ModelBudget } from "./provider-client.js";

const metrics = ["calls", "tokens", "elapsedMs"];
const stages = ["SOLUTION_UNDERSTANDING", "DOMAIN_ASSESSMENT", "VERIFICATION", "ADJUDICATION", "SYNTHESIS", "FACT_CHECK"];
const empty = () => ({ calls: 0, tokens: 0, elapsedMs: 0 });
const add = (a, b) => Object.fromEntries(metrics.map((key) => [key, a[key] + b[key]]));
const resource = (attempt, elapsedMs) => ({ calls: 1, tokens: attempt.estimatedInputTokens + attempt.reservedOutputTokens, elapsedMs });
const addMany = (rows) => rows.reduce(add, empty());

export function budgetReviewLimits(budget, overrides = {}) {
  const defaults = {
    run: { calls: budget.maxCalls, tokens: budget.maxTokens, elapsedMs: budget.maxMs },
    stages: Object.fromEntries(stages.map((stage) => [stage, {
      calls: budget.maxCallsByStage[stage], tokens: budget.maxTokensByStage[stage], elapsedMs: budget.maxMsByStage[stage]
    }]))
  };
  function extend(values, limits = {}) {
    invariant(limits && typeof limits === "object" && !Array.isArray(limits) && Object.keys(limits).every((key) => metrics.includes(key)), "Invalid reviewed budget ceiling metric");
    const result = { ...values, ...limits };
    invariant(metrics.every((key) => Number.isSafeInteger(result[key]) && result[key] >= values[key]), "Reviewed ceilings must be whole numbers at least as large as default budgets");
    return result;
  }
  invariant(overrides && typeof overrides === "object" && !Array.isArray(overrides) && Object.keys(overrides).every((key) => ["run", "stages"].includes(key)), "Invalid reviewed budget ceilings");
  const stageOverrides = overrides.stages ?? {};
  invariant(typeof stageOverrides === "object" && !Array.isArray(stageOverrides) && Object.keys(stageOverrides).every((key) => stages.includes(key)), "Invalid reviewed budget ceiling stage");
  return { defaults, maxima: { run: extend(defaults.run, overrides.run), stages: Object.fromEntries(stages.map((stage) => [stage, extend(defaults.stages[stage], stageOverrides[stage])])) } };
}

function largest(rows, count, metric) {
  return rows.map((row) => row[metric]).sort((a, b) => b - a).slice(0, count).reduce((a, b) => a + b, 0);
}

function withExtra(base, extras, count) {
  return Object.fromEntries(metrics.map((metric) => [metric, base[metric] + largest(extras, count, metric)]));
}

function shortfalls(required, limits) {
  return [["RUN", required.run, limits.run], ...stages.map((stage) => [stage, required.stages[stage], limits.stages[stage]])]
    .flatMap(([scope, need, caps]) => metrics.filter((key) => need[key] > caps[key])
      .map((metric) => ({ scope, metric, required: need[metric], limit: caps[metric] })));
}

function raisedLimits(defaults, required) {
  const raise = (caps, need) => Object.fromEntries(metrics.map((key) => [key, Math.max(caps[key], need[key])]));
  return { run: raise(defaults.run, required.run), stages: Object.fromEntries(stages.map((stage) => [stage, raise(defaults.stages[stage], required.stages[stage])])) };
}

function reviewedDomainWork(plan) {
  return {
    version: "reviewed-domain-work-1.0.0",
    mode: "ADAPTIVE",
    domains: Object.keys(DOMAINS).map((domain) => ({
      domain,
      batches: plan.batches.filter((batch) => batch.domain === domain).map(({ id, status, reason, workItemIds, sourceUnitIds, routes }) => {
        const primary = status === "PLANNED" ? routes[0].normal : null;
        return { id, status, reason: reason ?? null, workItemIds, sourceUnitIds,
          primaryAttempt: primary && { estimatedInputTokens: primary.estimatedInputTokens, reservedOutputTokens: primary.reservedOutputTokens },
          maxRepairInputTokens: routes.length ? Math.max(...routes.map(({ repair }) => repair.estimatedInputTokens)) : null };
      })
    })),
    omissions: plan.omissions.map(({ sourceUnitId, reason }) => ({ sourceUnitId, reason }))
  };
}

function forecastPlanBudget(run, plan, { policy, knowledge, limits, maxDomainClaimsPerBatch, maxExtraAttempts }) {
  invariant(Number.isSafeInteger(maxExtraAttempts) && maxExtraAttempts >= 0, "Invalid reviewed additional-attempt allowance");
  const planned = plan.batches.filter(({ status }) => status === "PLANNED");
  const batchesBlocked = plan.batches.filter(({ status }) => status === "BLOCKED").map(({ domain, reason, workItemIds }) => ({ domain, reason, itemCount: workItemIds.length }));
  const claimBound = planned.length * maxDomainClaimsPerBatch;
  invariant(Number.isSafeInteger(claimBound), "Invalid reviewed claim bound");
  const opening = measureReviewedOpening(run, policy);
  const phases = [];
  const extras = [];
  let elapsed = 0;
  function schedule(repeats, ...steps) {
    if (!repeats) return;
    const active = steps.filter(({ calls }) => calls !== 0);
    const cycleMs = active.reduce((sum, step) => sum + step.elapsedMs, 0);
    invariant(Number.isSafeInteger(elapsed + repeats * cycleMs), "Invalid reviewed schedule length");
    let offsetMs = 0;
    for (const { stage, calls, tokens, elapsedMs } of active) {
      const demand = { calls: repeats * calls, tokens: repeats * tokens, elapsedMs: repeats * elapsedMs };
      invariant(metrics.every((key) => Number.isSafeInteger(demand[key]) && demand[key] >= 0), "Invalid reviewed workload size");
      // Repeated serial steps share a span from first start to last finish.
      phases.push({ stage, ...demand, startMs: elapsed + offsetMs,
        finishMs: elapsed + (repeats - 1) * cycleMs + offsetMs + elapsedMs });
      offsetMs += elapsedMs;
    }
    elapsed += repeats * cycleMs;
  }
  function extra(stage, demand, count = 1) {
    // At most the approved allowance can be used, even if a large job has many eligible branches.
    for (let index = 0; index < Math.min(count, maxExtraAttempts); index++) extras.push({ stage, ...demand });
  }
  function rendered(stage, item, elapsedMs) {
    const repair = item.repair.reduce((max, attempt) => Math.max(max, resource(attempt, elapsedMs).tokens), 0);
    if (repair) extra(stage, { calls: 1, tokens: repair, elapsedMs });
    if (item.fallback) extra(stage, resource(item.fallback, elapsedMs));
  }
  function estimated(stage, count, inputTokens, elapsedMs, flexOnly = false) {
    const output = Math.max(0, ...policy.profiles.filter(({ role }) => role === stage).map(({ maxOutputTokens }) => maxOutputTokens));
    const demand = { calls: 1, tokens: inputTokens + output, elapsedMs };
    // The dynamic request may include repair instructions and route-specific overhead.
    extra(stage, { ...demand, tokens: demand.tokens + 256 }, count * (flexOnly ? 3 : 2));
    return { stage, ...demand };
  }

  schedule(1, { stage: "SOLUTION_UNDERSTANDING", ...resource(opening.primary, 45_000) },
    estimated("VERIFICATION", 1, Math.max(2_000, opening.primary.estimatedInputTokens), 30_000),
    { stage: "DOMAIN_ASSESSMENT", calls: planned.length, tokens: plan.feasibility.primaryTokens, elapsedMs: plan.feasibility.targetDomainMs });
  rendered("SOLUTION_UNDERSTANDING", opening, 45_000);
  for (const { routes } of planned) {
    rendered("DOMAIN_ASSESSMENT", { repair: routes.slice(0, 2).map((route) => route.repair), fallback: routes[1]?.normal }, 45_000);
  }
  const largestBatch = Math.max(0, ...planned.map(({ routes }) => routes[0].normal.estimatedInputTokens));
  const verifyInput = Math.max(3_500, largestBatch);
  const { PRIMARY, RESCAN, RECHECK, ADJUDICATION } = CLAIM_REVIEW_STEPS;
  const verification = estimated(PRIMARY.stage, claimBound, verifyInput, PRIMARY.elapsedMs);
  const rescan = estimated(RESCAN.stage, claimBound, verifyInput + 1_000, RESCAN.elapsedMs);
  const recheck = estimated(RECHECK.stage, claimBound, verifyInput, RECHECK.elapsedMs);
  const adjudication = estimated(ADJUDICATION.stage, claimBound, verifyInput + 2_000, ADJUDICATION.elapsedMs);
  schedule(claimBound, verification, rescan, recheck, adjudication);
  schedule(1, estimated("SYNTHESIS", 1, 13_500 + claimBound * 800, 45_000),
    estimated("FACT_CHECK", 1, 24_000 + claimBound * 1_000, 45_000));
  estimated("ADJUDICATION", claimBound, verifyInput + 2_000, 20_000, true);
  estimated("FACT_CHECK", 1, 24_000 + claimBound * 1_000, 45_000, true);
  const holds = {
    VERIFICATION: { calls: claimBound, tokens: claimBound * verification.tokens },
    ADJUDICATION: { calls: claimBound, tokens: claimBound * adjudication.tokens }
  };
  const baseRun = { ...addMany(phases), elapsedMs: elapsed };
  const baseStages = Object.fromEntries(stages.map((stage) => {
    const rows = phases.filter((row) => row.stage === stage);
    const last = rows.at(-1);
    return [stage, { ...addMany(rows), elapsedMs: last ? last.finishMs - rows[0].startMs : 0 }];
  }));
  const inputTargetExceeded = plan.feasibility?.issues?.includes("DOMAIN_INPUT_TARGET_EXCEEDED") === true;
  const planBlocked = batchesBlocked.length > 0 || inputTargetExceeded;
  const scenarios = [["NONE", 0], ["HALF", Math.floor(maxExtraAttempts / 2)], ["MAXIMUM", maxExtraAttempts]].map(([id, extraAttempts]) => {
    const run = withExtra(baseRun, extras, extraAttempts);
    const required = { run, stages: Object.fromEntries(stages.map((stage) => {
      const need = withExtra(baseStages[stage], extras.filter((row) => row.stage === stage), extraAttempts);
      // The stage clock includes other stages' delays after its first call.
      if (baseStages[stage].calls > 0) need.elapsedMs = Math.min(run.elapsedMs, baseStages[stage].elapsedMs + largest(extras, extraAttempts, "elapsedMs"));
      return [stage, need];
    })) };
    const defaultShortfalls = shortfalls(required, limits.defaults);
    const maximumShortfalls = shortfalls(required, limits.maxima);
    return { id, extraAttempts, required, defaultShortfalls, maximumShortfalls,
      status: planBlocked || maximumShortfalls.length ? "BLOCKED" : defaultShortfalls.length ? "HIGHER_BUDGET_REQUIRED" : "FITS_DEFAULT",
      offeredLimits: planBlocked || maximumShortfalls.length ? null : raisedLimits(limits.defaults, required) };
  });
  return {
    runId: run.id, snapshotHash: run.approvedIntake.snapshotHash,
    packetManifestHash: run.executionPacketManifest.manifestHash, comparisonHash: sha256(run.declarationComparison ?? null),
    routeHash: sha256(policy.profiles), knowledgeHash: knowledge.manifestHash,
    limits, scenarios, holds, batchesBlocked, claimBound, plannedBatchCount: planned.length,
    unboundItemCount: plan.batches.filter(({ status }) => status === "NO_ROUTED_EVIDENCE").reduce((n, batch) => n + batch.workItemIds.length, 0),
    estimatedResponseDependentWork: true,
    ...(inputTargetExceeded ? {
      planBlocks: ["DOMAIN_INPUT_TARGET_EXCEEDED"],
      domainInput: { p95InputTokens: plan.feasibility.p95InputTokens, inputTarget: plan.feasibility.limits.inputTarget }
    } : {})
  };
}

export function buildBudgetReview(run, options) {
  const plan = buildOfflineDomainExecutionPlan(run, options);
  const preview = { version: "budget-review-1.0.0", ...forecastPlanBudget(run, plan, options), planHash: plan.manifestHash };
  // planHash already binds these work details. The projection preserves existing preview hashes for queued approvals.
  return { ...preview, previewHash: sha256(preview), workPlanHash: domainExecutionWorkHash(plan), domainWork: reviewedDomainWork(plan) };
}

function buildPartialBudgetReview(run, options, selection) {
  const proposal = buildOfflinePartialDomainProposal(run, options, selection);
  const { scenarios, ...estimates } = forecastPlanBudget(run, proposal, options);
  const forecast = {
    version: "partial-budget-forecast-1.0.0",
    authorizesExecution: false,
    proposalHash: proposal.proposalHash,
    fullWorkPlanHash: proposal.fullWorkPlanHash,
    deferredBatchIds: proposal.deferredBatchIds,
    deferredBatches: proposal.batches.filter(({ status }) => status === "PROPOSED_DEFERRAL")
      .map(({ id, domain, status, reason, workItemIds, sourceUnitIds }) => ({ id, domain, status, reason, workItemIds, sourceUnitIds })),
    ...estimates,
    scenarios: scenarios.map(({ offeredLimits, ...scenario }) => ({ ...scenario, candidateLimits: offeredLimits }))
  };
  return { proposal, forecast: { ...forecast, forecastHash: sha256(forecast) } };
}

export function buildOfflinePartialBudgetForecast(run, options, selection) {
  return buildPartialBudgetReview(run, options, selection).forecast;
}

function partialApprovalMismatch(message) {
  return Object.assign(new Error(message), { statusCode: 409, failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
}

function resolvePartialApproval(run, options, { snapshotHash, fullWorkPlanHash, forecastHash, scenarioId, deferredBatchIds }) {
  if (!snapshotHash || snapshotHash !== run.approvedIntake?.snapshotHash) {
    throw partialApprovalMismatch("Review the current confirmed Intake before approving a partial assessment.");
  }
  const { proposal, forecast } = buildPartialBudgetReview(run, options, { expectedWorkPlanHash: fullWorkPlanHash, deferredBatchIds });
  if (forecastHash !== forecast.forecastHash) {
    throw partialApprovalMismatch("The partial budget forecast changed. Review it again before continuing.");
  }
  const scenario = forecast.scenarios.find(({ id }) => id === scenarioId);
  if (!scenario?.candidateLimits) throw unavailableBudget(forecast, "This budget is unavailable for the proposed partial scope.");
  const binding = {
    version: PARTIAL_BUDGET_APPROVAL_VERSION, confirmed: true, runId: forecast.runId, snapshotHash: forecast.snapshotHash,
    packetManifestHash: forecast.packetManifestHash, fullWorkPlanHash: forecast.fullWorkPlanHash,
    proposalHash: forecast.proposalHash, forecastHash: forecast.forecastHash, deferredBatchIds: forecast.deferredBatchIds,
    scenarioId: scenario.id, limits: scenario.candidateLimits, extraAttempts: scenario.extraAttempts
  };
  return { approval: { ...binding, approvalHash: sha256(binding) }, proposal, deferredBatches: forecast.deferredBatches,
    budget: reviewedModelBudget(binding.limits, forecast.holds, binding.extraAttempts) };
}

export function preparePartialBudgetApproval(run, options, input) {
  if (input?.confirmed !== true) {
    throw Object.assign(new Error("Confirm the exact partial scope and budget before approving them."), { statusCode: 422, failureCode: "PARTIAL_SCOPE_APPROVAL_REQUIRED" });
  }
  return resolvePartialApproval(run, options, input);
}

export function createPartialBudgetApproval(run, options, input) {
  return preparePartialBudgetApproval(run, options, input).approval;
}

export function revalidatePartialBudgetApproval(run, options, approval) {
  if (approval?.version !== PARTIAL_BUDGET_APPROVAL_VERSION || approval.confirmed !== true || approval.runId !== run.id) {
    throw partialApprovalMismatch("The stored partial budget approval requires a new review.");
  }
  const current = resolvePartialApproval(run, options, approval);
  if (sha256(current.approval) !== sha256(approval)) {
    throw partialApprovalMismatch("The stored partial budget approval differs from the current reviewed plan.");
  }
  return current;
}

export function approvedBudgetScenario(preview, hash, scenarioId) {
  if (preview.previewHash !== hash) throw Object.assign(new Error("The budget preview changed. Review the current limits before continuing."), { statusCode: 409, failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
  const scenario = preview.scenarios.find(({ id }) => id === scenarioId);
  if (!scenario?.offeredLimits) throw unavailableBudget(preview, "This budget is unavailable for the reviewed scope. Edit Intake or review another allowance.");
  return scenario;
}

function unavailableBudget(preview, fallback) {
  const blocked = preview?.planBlocks?.includes("DOMAIN_INPUT_TARGET_EXCEEDED") === true;
  const measured = preview?.domainInput?.p95InputTokens;
  const target = preview?.domainInput?.inputTarget;
  const message = blocked && Number.isSafeInteger(measured) && Number.isSafeInteger(target)
    ? `This budget is unavailable because the domain request p95 is ${measured} estimated input tokens, above the ${target} target. Raising call, token, or time caps does not clear this block.`
    : fallback;
  return Object.assign(new Error(message), { statusCode: 409, failureCode: "COGNITIVE_PLAN_INFEASIBLE" });
}

export function modelBudgetForReview(preview, scenario) {
  return reviewedModelBudget(scenario.offeredLimits, preview.holds, scenario.extraAttempts);
}

function reviewedModelBudget({ run, stages }, holds, extraAttempts) {
  const byStage = (metric) => Object.fromEntries(Object.entries(stages).map(([stage, cap]) => [stage, cap[metric]]));
  return new ModelBudget({ maxCalls: run.calls, maxTokens: run.tokens, maxMs: run.elapsedMs,
    maxCallsByStage: byStage("calls"), maxTokensByStage: byStage("tokens"), maxMsByStage: byStage("elapsedMs"),
    protectedHeadroomByStage: holds, protectedReviewClaims: holds.VERIFICATION.calls,
    maxAdditionalAttempts: extraAttempts, reviewedAttemptPolicy: true });
}
