import http from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadKnowledgeSnapshot, knowledgeManifestView } from "./knowledge/provider.js";
import { SAMPLE_REQUEST } from "./sample.js";
import { validateExecutionApproval } from "./cognitive/contracts.js";
import { confirmPreflightDossier, createPreflight, publicDiscoveryView, publicPreflightView, validateExecutionPacketManifest } from "./cognitive/preflight.js";
import { assertCognitiveFeasibility, checkCognitiveAdmission, executeCognitiveRun } from "./cognitive/pipeline.js";
import { ModelBudget } from "./cognitive/provider-client.js";
import { approvedBudgetScenario, budgetReviewLimits, buildBudgetReview, buildOfflinePartialBudgetForecast, modelBudgetForReview, preparePartialBudgetApproval } from "./cognitive/budget-review.js";
import { acquisitionAssistancePolicy, MODEL_POLICY_VIEW_VERSION, modelPolicy, modelPolicyReadiness, publicModelPolicy, publicModelRoleSlots, requiredGovernanceProviders } from "./cognitive/model-policy.js";
import { createRunStore } from "./cognitive/run-persistence.js";
import { recheckDiscovery } from "./cognitive/discovery-recheck.js";
import { suggestIntakeWording } from "./cognitive/intake-wording.js";
import { READINESS_PACKAGE_VERSIONS, readinessPackageJsonSchema } from "./readiness-package-contract.js";
import { publicJsonValue } from "../public/content-policy.js";
import { INTAKE_FIELD_REGISTRY, validateQuestionnaireAgainstRegistry } from "./intake/field-registry.js";
import { validateApprovedIntakeSnapshot } from "./intake/contracts.js";
import { buildDeclarationComparison, validateDeclarationComparison } from "./intake/declaration-comparison.js";
import { createAcquiredFactSelectionUnit, validateAcquiredFactPackage } from "./intake/acquired-facts.js";
import { acquisitionStageCounts, setAcquisitionGenAiStatus } from "./intake/acquisition-diagnostics.js";
import { planIntakeRetrieval, RETRIEVAL_PLANNING_PURPOSE } from "./cognitive/retrieval-planner.js";
import { DOMAIN_GAP_PLANNING_PURPOSE, DOMAIN_LOCAL_REREAD_PURPOSE, executeDomainGapReread, planDomainGapRetrieval } from "./cognitive/domain-gap-planner.js";
import { COGNITIVE_PROVIDERS } from "./cognitive/provider-adapters.js";
import { executeLocalReread, LOCAL_REREAD_PURPOSE } from "./intake/local-reread.js";
import { createCognitiveStepLedger, prepareInterruptedRunRestart, recoveredExecutionDataUnavailable, RECOVERY_RESTART_PURPOSE, releaseLocalEvidenceForCognitiveExecution } from "./cognitive/orchestration.js";
import { cancellationError, classifyCognitiveFailure } from "./cognitive/failure-policy.js";
import { allowUnlockAttempt, authorizeWriteAccess, configuredAdminSecret, createSessionToken, intakeApprovalActorRef, requestIsSecure, secretsMatch, sessionCookieHeader, writeAccessMode } from "./access-control.js";

const port = Number(process.env.PORT ?? 4174);
const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
const thinkingFlowFile = fileURLToPath(new URL("../docs/thinking-flow.html", import.meta.url));
const allowedOrigin = process.env.ALLOWED_ORIGIN ?? `http://localhost:${port}`;
const maxBodyBytes = 25 * 1024 * 1024;
const assuranceSummaryEnabled = process.env.ASSURANCE_SUMMARY_ENABLED !== "false";
const cognitiveContractVersion = "3.1.0";
const buildRevision = process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.GIT_COMMIT_SHA ?? "local";
function positiveEnvNumber(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
const cognitiveRateLimit = positiveEnvNumber("COGNITIVE_RATE_LIMIT_PER_MINUTE", 10);
const cognitiveMaxActiveRuns = positiveEnvNumber("COGNITIVE_MAX_ACTIVE_RUNS", 2);
const cognitiveQueuePollMs = positiveEnvNumber("COGNITIVE_QUEUE_POLL_MS", 1000);
const contentTypes = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml" };

const executionBudgetOptions = configuredExecutionBudgetOptions();
const domainExecutionOptions = configuredDomainExecutionOptions();
const reviewedBudgetOptions = configuredBudgetReview();
const knowledge = await loadKnowledgeSnapshot();
validateQuestionnaireAgainstRegistry(knowledge.intakeQuestionnaire);
const runStore = await createRunStore();
const defaultHeartbeatMs = Math.max(1_000, Math.min(30_000, Math.floor((runStore.leaseMs ?? 90_000) / 3)));
const cognitiveRunHeartbeatMs = positiveEnvNumber("COGNITIVE_RUN_HEARTBEAT_MS", defaultHeartbeatMs);
if (runStore.kind === "POSTGRESQL" && cognitiveRunHeartbeatMs >= runStore.leaseMs) throw new Error("COGNITIVE_RUN_HEARTBEAT_MS must be lower than COGNITIVE_RUN_LEASE_MS");
const rateWindows = new Map();
const activeExecutions = new Map();

const operationalLogFields = new Set([
  "requestId", "method", "route", "statusCode", "durationMs", "runId", "runStatus", "runStage",
  "failureCode", "retryDisposition", "selectedCount", "candidateCount", "parsedCount", "failedCount",
  "privacyBlockedCount", "recoveredCount", "conflictingCount", "remainingUnknownCount", "runStore",
  "provider", "configuredModel", "step", "stepStatus"
]);

function logOperational(level, event, fields = {}) {
  const record = { timestamp: new Date().toISOString(), level, event, buildRevision };
  for (const [key, value] of Object.entries(fields)) {
    if (operationalLogFields.has(key) && (["string", "number", "boolean"].includes(typeof value) || value === null)) record[key] = value;
  }
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function normalizedRoute(pathname) {
  if (pathname === "/api/v2/runs/preflight") return pathname;
  return pathname
    .replace(/^\/api\/v2\/runs\/[^/]+/, "/api/v2/runs/:runId")
    .replace(/^\/api\/v2\/contracts\/readiness-package\/[^/]+$/, "/api/v2/contracts/readiness-package/:version");
}

function routeRunId(pathname) {
  if (pathname === "/api/v2/runs/preflight") return null;
  return pathname.match(/^\/api\/v2\/runs\/([^/]+)/)?.[1] ?? null;
}

function sendJson(response, status, value) {
  const body = JSON.stringify(publicJsonValue(value));
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
  response.end(body);
}

async function readJson(request, { allowEmpty = false } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw Object.assign(new Error("Request exceeds 25 MB"), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!size && allowEmpty) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("Request body must be valid JSON"), { statusCode: 400 }); }
}

function securityHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
}

async function serveThinkingFlow(response) {
  const body = await readFile(thinkingFlowFile);
  response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com; frame-ancestors 'none'");
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(body);
}

function rateAllowed(request) {
  const key = request.socket.remoteAddress ?? "unknown";
  const now = Date.now();
  const window = rateWindows.get(key);
  if (!window || now - window.startedAt >= 60_000) {
    rateWindows.set(key, { startedAt: now, count: 1 });
    return true;
  }
  window.count += 1;
  return window.count <= cognitiveRateLimit;
}

function safeFailureCode(error) {
  return classifyCognitiveFailure(error).code;
}

function startLeaseHeartbeat(run, controller) {
  let renewing = false;
  const timer = setInterval(async () => {
    if (renewing || controller.signal.aborted) return;
    renewing = true;
    try {
      if (!await runStore.renewLease(run.id)) controller.abort(cancellationError("Cognitive execution ownership was lost"));
    } catch { controller.abort(cancellationError("Cognitive execution lease renewal failed")); }
    finally { renewing = false; }
  }, cognitiveRunHeartbeatMs);
  timer.unref?.();
  return timer;
}

function automaticApproval(run, policy = modelPolicy(), stage = null) {
  const providers = stage
    ? [...new Set(policy.profiles.filter((profile) => profile.stage === stage && profile.credentialAvailable).map((profile) => profile.provider))]
    : requiredGovernanceProviders(policy);
  if (!providers.length && stage) policy.choose(stage);
  return validateExecutionApproval({ approvedPackets: run.packets.map((packet) => ({ packetId: packet.id, providers })) }, run);
}

function staleScopeConsent(run, consent) {
  return run.sourceIngestion?.repositoryScope && consent?.acquisitionManifestHash !== run.sourceIngestion.manifestHash;
}

const intakeMutations = new Set();

async function withIntakeMutation(run, operation) {
  if (intakeMutations.has(run.id)) throw Object.assign(new Error("An Intake or execution request is already being processed"), { statusCode: 409 });
  intakeMutations.add(run.id);
  try { return await operation(); }
  finally { intakeMutations.delete(run.id); }
}

function configuredExecutionBudgetOptions() {
  const options = {
    maxCalls: positiveEnvNumber("COGNITIVE_MAX_CALLS_PER_RUN", 180),
    maxTokens: positiveEnvNumber("COGNITIVE_MAX_TOKENS_PER_RUN", 1500000),
    maxMs: positiveEnvNumber("COGNITIVE_MAX_RUN_MS", 900000)
  };
  const configured = process.env.COGNITIVE_PROTECTED_REVIEW_HEADROOM?.trim();
  if (!configured) return options;
  try {
    const headroom = JSON.parse(configured);
    if (!headroom || typeof headroom !== "object" || Array.isArray(headroom)) throw new Error();
    options.protectedHeadroomByStage = headroom;
    new ModelBudget(options); // Validate the allowance against the active run and stage caps at startup.
    return options;
  } catch {
    throw new Error("Invalid COGNITIVE_PROTECTED_REVIEW_HEADROOM: configure VERIFICATION or ADJUDICATION calls and tokens within the model budget");
  }
}

function configuredDomainExecutionOptions() {
  const domainConcurrency = positiveEnvNumber("COGNITIVE_MAX_CONCURRENCY", 3);
  const configured = process.env.COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH?.trim();
  if (!configured) return { domainConcurrency };
  const maxDomainClaimsPerBatch = Number(configured);
  if (!Number.isSafeInteger(maxDomainClaimsPerBatch) || maxDomainClaimsPerBatch < 1 || maxDomainClaimsPerBatch === Number.MAX_SAFE_INTEGER) {
    throw new Error("Invalid COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH: use a positive integer claim bound");
  }
  if (!Number.isInteger(domainConcurrency) || domainConcurrency > 6) throw new Error("Adaptive COGNITIVE_MAX_CONCURRENCY must be between 1 and 6");
  return { adaptiveDomainBatching: true, domainConcurrency, maxDomainClaimsPerBatch };
}

function newExecutionBudget() {
  return new ModelBudget(executionBudgetOptions);
}

function configuredBudgetReview() {
  if (process.env.COGNITIVE_REVIEWED_BUDGETS !== "true") return null;
  if (!domainExecutionOptions.adaptiveDomainBatching) throw new Error("Reviewed budgets require COGNITIVE_ADAPTIVE_DOMAIN_MAX_CLAIMS_PER_BATCH");
  const maxExtraAttempts = Number(process.env.COGNITIVE_REVIEWED_BUDGET_EXTRA_ATTEMPTS ?? 8);
  if (!Number.isSafeInteger(maxExtraAttempts) || maxExtraAttempts < 0 || maxExtraAttempts > 180) throw new Error("Configure between 0 and 180 reviewed extra attempts");
  const overrides = JSON.parse(process.env.COGNITIVE_REVIEWED_BUDGET_CEILINGS ?? "{}");
  return { maxExtraAttempts, limits: budgetReviewLimits(newExecutionBudget().view(), overrides) };
}

function currentBudgetReviewOptions(policy) {
  if (!reviewedBudgetOptions) throw Object.assign(new Error("Reviewed budgets are unavailable in this configuration."), { statusCode: 409, failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
  return { ...reviewedBudgetOptions, ...domainExecutionOptions, knowledge, policy, budget: newExecutionBudget().view() };
}

function buildRunBudgetReview(run, policy) {
  return buildBudgetReview(run, currentBudgetReviewOptions(policy));
}

function verifiedExecutionIntake(run, expectedSnapshotHash) {
  if (run.status !== "AWAITING_TRANSMISSION_APPROVAL") throw Object.assign(new Error(`Run cannot execute from status ${run.status}`), { statusCode: 409 });
  if (run.stage !== "INTAKE_CONFIRMED" || !run.approvedIntake?.snapshotHash) throw Object.assign(new Error("A user-approved immutable Intake snapshot is required before execution"), { statusCode: 409 });
  if (expectedSnapshotHash !== undefined && expectedSnapshotHash !== run.approvedIntake.snapshotHash) throw Object.assign(new Error("The approved Intake revision has changed"), { statusCode: 409 });
  try {
    validateApprovedIntakeSnapshot(run.approvedIntake, { acquisitionManifestHash: run.sourceIngestion.manifestHash });
    validateExecutionPacketManifest(run);
  } catch (error) { throw Object.assign(error, { statusCode: 409 }); }
  const blocking = run.dlpFindings.filter((item) => item.blocking);
  if (blocking.length) throw Object.assign(new Error("Preflight contains evidence that cannot be safely transmitted"), { statusCode: 400, blockingFindingIds: blocking.map((item) => item.id) });
}

function prospectiveExecution(run, policy) {
  let approval;
  try { approval = automaticApproval(run, policy); }
  catch (error) {
    error.statusCode ??= 503;
    error.failureCode ??= safeFailureCode(error);
    throw error;
  }
  const declarationComparison = validateDeclarationComparison(
    buildDeclarationComparison(run.approvedIntake, run.localSourceUnits ?? [], run.registeredSources), run.approvedIntake
  );
  return { ...run, dossier: structuredClone(run.approvedIntake.effectiveDossier), approval, declarationComparison };
}

function assertCognitiveAdmission(run, policy, budget = newExecutionBudget(), partialPlan) {
  try { assertCognitiveFeasibility(checkCognitiveAdmission(run, { knowledge, policy, budget, ...domainExecutionOptions }, partialPlan)); }
  catch (error) {
    if (safeFailureCode(error) === "MODEL_ROUTE_UNAVAILABLE") error.statusCode ??= 503;
    throw error;
  }
}

const partialApprovalFields = new Set(["confirmed", "snapshotHash", "fullWorkPlanHash", "forecastHash", "scenarioId", "deferredBatchIds"]);

async function enqueueCognitiveRun(run, request, input, partialScope) {
  if (!rateAllowed(request)) throw Object.assign(new Error("Cognitive assessment rate limit exceeded"), { statusCode: 429 });
  const { expectedSnapshotHash, expectedBudgetPreviewHash, budgetScenarioId } = input;
  if (partialScope && (typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !partialApprovalFields.has(key)))) {
    throw Object.assign(new Error("Submit only the reviewed partial scope and selected scenario."), { statusCode: 422, failureCode: "PARTIAL_SCOPE_SELECTION_INVALID" });
  }
  verifiedExecutionIntake(run, partialScope ? input.snapshotHash : expectedSnapshotHash);
  if (!reviewedBudgetOptions && (expectedBudgetPreviewHash !== undefined || budgetScenarioId !== undefined)) {
    throw Object.assign(new Error("The reviewed budget configuration changed. Review the current limits before continuing."), { statusCode: 409, failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
  }
  const policy = modelPolicy();
  if (!await runStore.acquireLease(run.id)) throw Object.assign(new Error("Run execution is already owned by another worker"), { statusCode: 409 });
  try {
    const execution = prospectiveExecution(run, policy);
    let budget;
    let partialPlan;
    if (partialScope) {
      const partial = preparePartialBudgetApproval(execution, currentBudgetReviewOptions(policy), input);
      budget = partial.budget;
      partialPlan = partial.proposal;
      execution.approvedPartialBudget = partial.approval;
    } else if (reviewedBudgetOptions) {
      const preview = buildRunBudgetReview(execution, policy);
      const scenario = approvedBudgetScenario(preview, expectedBudgetPreviewHash, budgetScenarioId);
      budget = modelBudgetForReview(preview, scenario);
      execution.approvedBudget = { previewHash: preview.previewHash, workPlanHash: preview.workPlanHash, scenarioId: scenario.id, limits: scenario.offeredLimits, extraAttempts: scenario.extraAttempts };
    }
    assertCognitiveAdmission(execution, policy, budget, partialPlan);
    const queuedAt = new Date();
    const stage = "COGNITIVE_EXECUTION_QUEUED";
    // Keep the Intake working set intact until the queue checkpoint succeeds.
    const queued = { ...execution, status: "QUEUED", stage, queueAttempt: (run.queueAttempt ?? 0) + 1,
      solutionProfile: structuredClone(run.approvedIntake.solutionProfile), stepLedger: createCognitiveStepLedger(),
      packets: run.packets.map((packet) => ({ ...packet, transmissionState: "APPROVED" })),
      localSourceUnits: (run.localSourceUnits ?? []).map((unit) => ({ ...unit, ...(unit.media && { media: { ...unit.media } }) })),
      trace: [...run.trace, { stage, status: "QUEUED", at: queuedAt.toISOString() }]
    };
    releaseLocalEvidenceForCognitiveExecution(queued, queuedAt);
    await runStore.checkpoint(queued, { leaseOwner: runStore.instanceId });
    releaseLocalEvidenceForCognitiveExecution(run, queuedAt);
    Object.assign(run, queued);
  } finally { await runStore.releaseLease(run.id); }
}

function requiresNewBudgetReview(run) {
  return run.approvedPartialBudget !== undefined || Boolean(run.approvedBudget || reviewedBudgetOptions);
}

async function startClaimedCognitiveRun(run) {
  if (recoveredExecutionDataUnavailable(run)) {
    run.status = "RECOVERY_REQUIRES_REUPLOAD";
    run.stage = "RECOVERY_MEDIA_REUPLOAD_REQUIRED";
    run.failureCode = "RAW_EVIDENCE_REUPLOAD_REQUIRED";
    run.retryDisposition = "REQUIRES_NEW_INTAKE";
    run.error = "The queued run requires memory-only media that is unavailable after recovery. Re-upload evidence to create a new Intake run.";
    await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
    await runStore.releaseLease(run.id);
    return;
  }
  const policy = modelPolicy();
  run.status = "RUNNING";
  run.stage = "COGNITIVE_EXECUTION_STARTING";
  run.executionStartedAt = new Date().toISOString();
  run.trace.push({ stage: run.stage, status: "RUNNING", at: run.executionStartedAt, queueAttempt: run.queueAttempt });
  logOperational("INFO", "cognitive_execution_started", { runId: run.id, runStatus: run.status, runStage: run.stage });
  try { await runStore.checkpoint(run, { leaseOwner: runStore.instanceId }); }
  catch (error) { await runStore.releaseLease(run.id); throw error; }
  const controller = new AbortController();
  const heartbeat = startLeaseHeartbeat(run, controller);
  activeExecutions.set(run.id, controller);
  void (async () => {
    let cancelled = false;
    try {
      // Recheck against the actual worker budget. Adaptive execution rechecks when it builds its bound plan.
      let budgetOptions;
      if (run.approvedPartialBudget !== undefined) {
        budgetOptions = { partialBudgetReviewOptions: currentBudgetReviewOptions(policy) };
      } else if (run.approvedBudget || reviewedBudgetOptions) {
        const preview = buildRunBudgetReview(run, policy);
        const scenario = approvedBudgetScenario(preview, run.approvedBudget?.previewHash, run.approvedBudget?.scenarioId);
        budgetOptions = { budget: modelBudgetForReview(preview, scenario), expectedWorkPlanHash: run.approvedBudget.workPlanHash ?? preview.workPlanHash };
      } else {
        const budget = newExecutionBudget();
        if (!domainExecutionOptions.adaptiveDomainBatching) assertCognitiveAdmission(run, policy, budget);
        budgetOptions = { budget };
      }
      await executeCognitiveRun(run, {
        knowledge,
        policy,
        ...domainExecutionOptions,
        ...budgetOptions,
        signal: controller.signal,
        onCheckpoint: async ({ step, status, kind }) => {
          if (!await runStore.renewLease(run.id)) throw Object.assign(new Error("Cognitive execution lease could not be renewed"), { failureCode: "ORCHESTRATION_LEASE_LOST", fatal: true });
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          const event = kind === "DOMAIN_BATCH" ? "cognitive_batch_checkpoint" : "cognitive_step_checkpoint";
          logOperational(status === "FAILED" ? "ERROR" : status === "PARTIAL" ? "WARN" : "INFO", event, { runId: run.id, runStatus: run.status, runStage: run.stage, step, stepStatus: status });
        }
      });
    } catch (error) {
      const failure = classifyCognitiveFailure(error);
      cancelled = failure.code === "RUN_CANCELLED" || run.cancelled;
      run.status = cancelled ? "CANCELLED" : "FAILED";
      run.stage = run.status;
      run.failureCode = failure.code;
      run.retryDisposition = failure.retryDisposition;
      run.error = cancelled ? "Cognitive analysis was cancelled."
        : failure.code === "COGNITIVE_PLAN_INFEASIBLE" ? error.message : "Cognitive analysis could not complete safely.";
      run.trace.push({ stage: run.stage, status: run.status, at: new Date().toISOString(), failureCode: run.failureCode, retryDisposition: run.retryDisposition, error: run.error });
    }
    try { await runStore.releaseRawEvidence(run, cancelled ? { checkpoint: false } : { leaseOwner: runStore.instanceId }); }
    catch {
      if (!cancelled) {
        run.status = "FAILED"; run.stage = "DURABLE_CHECKPOINT_FAILED"; run.failureCode = "ORCHESTRATION_CHECKPOINT_FAILED";
        run.retryDisposition = "REVIEW_REQUIRED";
        run.error = "The terminal run state could not be durably checkpointed.";
      }
    }
    clearInterval(heartbeat);
    activeExecutions.delete(run.id);
    logOperational(run.status === "COMPLETED" ? "INFO" : "ERROR", "cognitive_execution_finished", {
      runId: run.id, runStatus: run.status, runStage: run.stage, failureCode: run.failureCode ?? null, retryDisposition: run.retryDisposition ?? null
    });
    try { await runStore.releaseLease(run.id); }
    catch { /* The lease expires automatically; terminal state already failed closed above. */ }
  })();
}

let dispatchingQueue = false;
async function dispatchQueuedRuns() {
  if (dispatchingQueue) return;
  dispatchingQueue = true;
  try {
    while (activeExecutions.size < cognitiveMaxActiveRuns) {
      const run = await runStore.claimNextQueued();
      if (!run) break;
      try { await startClaimedCognitiveRun(run); }
      catch (error) {
        try { await runStore.releaseLease(run.id); } catch { /* The lease expires automatically. */ }
        throw error;
      }
    }
  } finally { dispatchingQueue = false; }
}

function dispatchQueuedRunsSafely() {
  void dispatchQueuedRuns().catch((error) => logOperational("ERROR", "cognitive_queue_dispatch_failed", { failureCode: safeFailureCode(error) }));
}

function publicRunView(run) {
  const domainProgress = Object.fromEntries(Object.keys({ A: 1, B: 1, C: 1, D: 1, E: 1, F: 1 }).map((domain) => {
    const latest = run.trace.filter((item) => item.stage === `DOMAIN_${domain}`).at(-1);
    return [domain, latest ? { status: latest.status, claimCount: latest.claimCount ?? null, coverage: latest.coverage ?? null, error: latest.error ?? null } : { status: "PENDING", claimCount: null, coverage: null, error: null }];
  }));
  return {
    runId: run.id, status: run.status, stage: run.stage, createdAt: run.createdAt, expiresAt: run.expiresAt,
    completedAt: run.completedAt ?? null, resultAvailable: Boolean(run.result), error: run.error, failureCode: run.failureCode ?? null, retryDisposition: run.retryDisposition ?? null,
    queueAttempt: run.queueAttempt ?? 0,
    ...(run.approvedBudget && { approvedBudget: run.approvedBudget }),
    ...(run.approvedPartialBudget && { approvedPartialBudget: run.approvedPartialBudget }),
    recovery: run.status === "INTERRUPTED"
      ? { restartEligible: !requiresNewBudgetReview(run) && !recoveredExecutionDataUnavailable(run), purpose: RECOVERY_RESTART_PURPOSE, requiresExplicitUserAcknowledgement: true, requiresReupload: false,
        ...(requiresNewBudgetReview(run) ? { requiresNewBudgetReview: true } : {}) }
      : run.status === "RECOVERY_REQUIRES_REUPLOAD" || ["RAW_EVIDENCE_UNAVAILABLE_AFTER_RECOVERY", "RECOVERY_MEDIA_REUPLOAD_REQUIRED"].includes(run.stage)
        ? { restartEligible: false, requiresReupload: true, requiresExplicitUserAcknowledgement: true }
        : null,
    approvedIntake: run.approvedIntake ? {
      schemaVersion: run.approvedIntake.schemaVersion,
      revision: run.approvedIntake.revision,
      approvedAt: run.approvedIntake.approval?.confirmedAt ?? null,
      snapshotHash: run.approvedIntake.snapshotHash
    } : null,
    packets: (run.packets ?? []).map((packet) => ({ id: packet.id, hash: packet.hash, transmissionState: packet.transmissionState })),
    executionPacketManifest: run.executionPacketManifest ?? null,
    domainStagePackets: run.domainStagePackets ? {
      schemaVersion: run.domainStagePackets.schemaVersion,
      manifestHash: run.domainStagePackets.manifestHash,
      domains: Object.fromEntries(Object.entries(run.domainStagePackets.domains).map(([domain, pkt]) => [domain, {
        signalState: pkt.signalState,
        includedUnitCount: pkt.density.includedUnitCount,
        targetedObjectCoveragePercent: pkt.density.targetedObjectCoveragePercent,
        assessmentEligible: pkt.density.assessmentEligible,
        stagePacketHash: pkt.stagePacketHash
      }]))
    } : null,
    solutionProfile: run.solutionProfile,
    stepLedger: run.stepLedger ? {
      schemaVersion: run.stepLedger.schemaVersion,
      records: run.stepLedger.records.map(({ step, sequence, status, attempt, startedAt, completedAt }) => ({ step, sequence, status, attempt, startedAt, completedAt }))
    } : null,
    cognitiveContractVersion: run.result?.cognitive?.contractVersion ?? cognitiveContractVersion,
    domainProgress,
    coverage: run.result?.coverageMatrix?.counts ?? null,
    publicationGate: run.result?.publicationGate?.status ?? null,
    progress: run.trace.map(({ stage, status, at, claimCount, verificationCount, adjudicatedClaimCount, lockedFindingCount, unresolvedClaimCount, coverageComplete }) => ({ stage, status, at, claimCount, verificationCount, adjudicatedClaimCount, lockedFindingCount, unresolvedClaimCount, coverageComplete }))
  };
}

async function serveStatic(pathname, response) {
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  if (!/^[a-zA-Z0-9._/-]+$/.test(relative) || relative.includes("..")) return false;
  try {
    const body = await readFile(join(publicDir, relative));
    const cacheControl = [".html", ".js", ".css"].includes(extname(relative)) ? "no-cache" : "public, max-age=300";
    response.writeHead(200, { "Content-Type": contentTypes[extname(relative)] ?? "application/octet-stream", "Cache-Control": cacheControl });
    response.end(body);
    return true;
  } catch { return false; }
}

const server = http.createServer(async (request, response) => {
  securityHeaders(response);
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const requestId = randomUUID();
  const startedAt = performance.now();
  const route = normalizedRoute(url.pathname);
  const runId = routeRunId(url.pathname);
  response.setHeader("X-Request-Id", requestId);
  response.once("finish", () => {
    if (url.pathname.startsWith("/api/") || url.pathname === "/health") logOperational(response.statusCode >= 500 ? "ERROR" : response.statusCode >= 400 ? "WARN" : "INFO", "http_request_completed", {
      requestId, method: request.method ?? "UNKNOWN", route, statusCode: response.statusCode,
      durationMs: Math.round(performance.now() - startedAt), runId
    });
  });
  if (request.headers.origin === allowedOrigin) {
    response.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Vary", "Origin");
  }
  try {
    if (request.method === "OPTIONS" && request.headers.origin === allowedOrigin) {
      response.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Credentials": "true", "Access-Control-Max-Age": "600" });
      return response.end();
    }
    if (request.method === "GET" && url.pathname === "/api/v2/session") {
      const decision = authorizeWriteAccess(request);
      return sendJson(response, 200, { writeAccess: writeAccessMode(), unlocked: decision.ok });
    }
    if (request.method === "POST" && url.pathname === "/api/v2/session") {
      const payload = await readJson(request);
      const secret = configuredAdminSecret();
      if (!secret) return sendJson(response, 200, { writeAccess: "OPEN", unlocked: true });
      const caller = request.socket?.remoteAddress ?? "unknown";
      if (!allowUnlockAttempt(caller)) {
        throw Object.assign(new Error("Too many password attempts. Try again later."), { statusCode: 429, failureCode: "WRITE_ACCESS_RATE_LIMITED" });
      }
      if (!secretsMatch(payload.secret, secret)) {
        throw Object.assign(new Error("The password is incorrect."), { statusCode: 401, failureCode: "WRITE_ACCESS_DENIED" });
      }
      response.setHeader("Set-Cookie", sessionCookieHeader(createSessionToken(secret), { secure: requestIsSecure(request) }));
      return sendJson(response, 200, { writeAccess: "REQUIRED", unlocked: true });
    }
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/thinking-flow") {
      const decision = authorizeWriteAccess(request);
      if (!decision.ok) {
        if (String(request.headers.accept ?? "").includes("text/html")) {
          const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Password required</title></head><body><p>The thinking-flow visual requires the shared access password.</p><p><a href="/">Return to Solution Assurance Engine</a></p></body></html>`;
          response.writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          return response.end(body);
        }
        throw Object.assign(new Error("Password required to view the thinking-flow visual."), { statusCode: decision.status, failureCode: decision.code });
      }
      return serveThinkingFlow(response);
    }
    const mutating = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
    if (mutating) {
      const decision = authorizeWriteAccess(request);
      if (!decision.ok) throw Object.assign(new Error(decision.message), { statusCode: decision.status, failureCode: decision.code });
    }
    if (request.method === "GET" && url.pathname === "/health") {
      const policy = modelPolicy();
      return sendJson(response, 200, { status: "ok", buildRevision, cognitiveContractVersion, runStore: runStore.kind, knowledge: knowledgeManifestView(knowledge), cognitiveReadiness: modelPolicyReadiness(policy) });
    }
    if (request.method === "GET" && url.pathname === "/api/sample") return sendJson(response, 200, SAMPLE_REQUEST);
    if (request.method === "GET" && url.pathname === "/api/config") return sendJson(response, 200, {
      assuranceSummaryEnabled,
      cognitiveMode: "ALWAYS_ON",
      cognitiveContractVersion,
      buildRevision,
      discoveryRecheckAvailable: true,
      retrievalPlannerAvailable: true,
      localRereadAvailable: true,
      reviewedBudgets: Boolean(reviewedBudgetOptions),
      writeAccess: writeAccessMode()
    });
    if (request.method === "GET" && url.pathname === "/api/knowledge") return sendJson(response, 200, knowledgeManifestView(knowledge));
    if (request.method === "GET" && url.pathname === "/api/intake-questionnaire") return sendJson(response, 200, { ...knowledge.intakeQuestionnaire, source: knowledge.intakeQuestionnaireSource ?? "BUNDLED" });
    if (request.method === "GET" && url.pathname === "/api/intake-field-registry") return sendJson(response, 200, INTAKE_FIELD_REGISTRY);
    if (request.method === "GET" && url.pathname === "/api/knowledge/diagnostics") return sendJson(response, 200, knowledge.diagnostics ?? { status: "UNKNOWN", issues: [{ severity: "WARNING", code: "DIAGNOSTICS_UNAVAILABLE", message: "Knowledge diagnostics were not generated at startup.", entryIds: [] }] });
    if (request.method === "POST" && url.pathname === "/api/discover") {
      const payload = await readJson(request);
      const run = await createPreflight({
        sources: payload.sources ?? [], sourceIngestion: payload.sourceIngestion,
        repositoryScope: payload.repositoryScope, documentationHandoff: payload.documentationHandoff
      });
      await runStore.create(run);
      let discoveryRecheck = { status: "NOT_REQUESTED", policy: "The deterministic Intake is returned without provider transmission. GenAI proposals require a separate explicit user request." };
      if (run.dlpFindings.some((item) => item.blocking)) {
        discoveryRecheck = { status: "BLOCKED_BY_LOCAL_DLP", policy: "AI recheck was not started because source transmission is blocked by local screening." };
        run.stage = "INTAKE_AI_VERIFICATION_BLOCKED";
        await runStore.checkpoint(run);
      }
      return sendJson(response, 200, {
        runId: run.id,
        solutionProfile: run.solutionProfile,
        sourceManifest: run.registeredSources,
        dlpFindings: run.dlpFindings,
        sourceIngestion: run.sourceIngestion,
        projectRootReview: run.projectRootReview,
        acquisitionDiagnostics: run.acquisitionDiagnostics,
        acquisitionStageCounts: acquisitionStageCounts(run),
        intakeGapAnalysis: run.intakeGapAnalysis,
        discoveryRecheck,
        citationIndex: run.packets.flatMap((packet) => packet.sourceUnits.map((unit) => ({ sourceUnitId: unit.id, path: unit.path, locator: unit.locator, sha256: unit.sha256 })))
      });
    }
    if (request.method === "POST" && url.pathname === "/api/assess") {
      return sendJson(response, 410, { error: "This compatibility endpoint cannot produce a confirmed Intake pipeline result. Use /api/v2/runs/preflight, /confirm and /execute." });
    }
    if (request.method === "GET" && url.pathname === "/api/v2/models") {
      const policy = modelPolicy();
      return sendJson(response, 200, { schemaVersion: MODEL_POLICY_VIEW_VERSION, mode: "ALWAYS_ON", readiness: modelPolicyReadiness(policy), roleSlots: publicModelRoleSlots(policy), profiles: publicModelPolicy(policy) });
    }
    const contractMatch = url.pathname.match(/^\/api\/v2\/contracts\/readiness-package\/([^/]+)$/);
    if (request.method === "GET" && contractMatch) {
      if (!READINESS_PACKAGE_VERSIONS.includes(contractMatch[1])) return sendJson(response, 404, { error: `ReadinessPackage schema ${contractMatch[1]} is not published` });
      return sendJson(response, 200, readinessPackageJsonSchema(contractMatch[1]));
    }
    if (request.method === "POST" && url.pathname === "/api/v2/runs/preflight") {
      const run = await createPreflight(await readJson(request));
      await runStore.create(run);
      logOperational("INFO", "intake_preflight_completed", {
        requestId, runId: run.id, runStatus: run.status, runStage: run.stage,
        parsedCount: run.acquisitionDiagnostics?.counts?.PARSED ?? 0,
        failedCount: run.acquisitionDiagnostics?.counts?.FAILED ?? 0,
        privacyBlockedCount: run.dlpFindings.filter((item) => item.blocking).length
      });
      return sendJson(response, 201, publicPreflightView(run));
    }
    const discoverMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/discover$/);
    if (request.method === "POST" && discoverMatch) {
      const run = await runStore.get(discoverMatch[1]);
      return run ? sendJson(response, 200, publicDiscoveryView(run)) : sendJson(response, 404, { error: "Run not found or expired" });
    }
    const retrievalPlanMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/retrieval-plan$/);
    if (request.method === "POST" && retrievalPlanMatch) {
      const run = await runStore.get(retrievalPlanMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      if (run.status === "RECOVERY_REQUIRES_REUPLOAD" || run.stage === "RAW_EVIDENCE_UNAVAILABLE_AFTER_RECOVERY") return sendJson(response, 409, { error: "This Intake run lost its process-local evidence during a service restart or worker transition. Re-upload the source material and run discovery again." });
      if (run.status !== "AWAITING_INTAKE_CONFIRMATION" || run.stage !== "DETERMINISTIC_DISCOVERY_COMPLETED") return sendJson(response, 409, { error: `Intake retrieval planning is not available while the run is ${run.status} at ${run.stage}` });
      const consent = await readJson(request);
      if (consent?.confirmed !== true || consent?.purpose !== RETRIEVAL_PLANNING_PURPOSE) return sendJson(response, 400, { error: "Explicit confirmation is required before requesting GenAI retrieval planning" });
      if (staleScopeConsent(run, consent)) return sendJson(response, 409, { error: "The reviewed source selection has changed" });
      if (consent.gapAnalysisHash !== run.intakeGapAnalysis?.analysisHash) return sendJson(response, 409, { error: "The reviewed Intake gap analysis is no longer current" });
      if (!Array.isArray(consent.providers) || !consent.providers.length || new Set(consent.providers).size !== consent.providers.length || consent.providers.some((provider) => !COGNITIVE_PROVIDERS.includes(provider))) return sendJson(response, 400, { error: "At least one unique, supported retrieval-planning provider must be explicitly approved" });
      if (!run.intakeGapAnalysis?.summary?.boundedRetrievalFieldCount) return sendJson(response, 409, { error: "No bounded Intake retrieval opportunity is available" });
      if (run.retrievalPlan) return sendJson(response, 200, run.retrievalPlan);
      if (!await runStore.acquireLease(run.id)) return sendJson(response, 409, { error: "Run mutation is already owned by another worker" });
      try {
        try {
          if (!rateAllowed(request)) throw Object.assign(new Error("Cognitive retrieval-planning rate limit exceeded"), { statusCode: 429 });
          const result = await planIntakeRetrieval(run, consent, { policy: acquisitionAssistancePolicy() });
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("INFO", "intake_retrieval_planning_completed", {
            requestId, runId: run.id, runStatus: run.status, runStage: run.stage,
            provider: result.plan?.provider, configuredModel: result.plan?.configuredModel,
            candidateCount: result.plan?.suggestions?.length ?? 0
          });
          return sendJson(response, 200, result);
        } catch (error) {
          if (!run.retrievalPlan) {
            run.retrievalPlan = { status: "UNAVAILABLE", failureCode: safeFailureCode(error), policy: "Deterministic Intake gaps remain unchanged; no retrieval suggestion was executed." };
            setAcquisitionGenAiStatus(run, "UNAVAILABLE", run.retrievalPlan.failureCode);
          }
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("WARN", "intake_retrieval_planning_unavailable", { requestId, runId: run.id, runStatus: run.status, runStage: run.stage, failureCode: run.retrievalPlan.failureCode });
          return sendJson(response, 200, run.retrievalPlan);
        }
      } finally { await runStore.releaseLease(run.id); }
    }
    const localRereadMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/retrieval-plan\/execute$/);
    if (request.method === "POST" && localRereadMatch) {
      const run = await runStore.get(localRereadMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      if (run.discoveryRecheck) return sendJson(response, 409, { error: "Local re-read must be completed before requesting GenAI Intake proposals" });
      if (run.status !== "AWAITING_INTAKE_CONFIRMATION" || run.stage !== "DETERMINISTIC_DISCOVERY_COMPLETED" || run.retrievalPlan?.status !== "COMPLETED" || run.localReread) return sendJson(response, 409, { error: "Local re-read is not available from the current run state" });
      const consent = await readJson(request);
      if (consent?.confirmed !== true || consent?.purpose !== LOCAL_REREAD_PURPOSE) return sendJson(response, 400, { error: "Explicit confirmation is required before executing the retrieval plan locally" });
      if (staleScopeConsent(run, consent)) return sendJson(response, 409, { error: "The reviewed source selection has changed" });
      if (consent.planHash !== run.retrievalPlan.plan.planHash) return sendJson(response, 409, { error: "The reviewed retrieval plan is no longer current" });
      if (!await runStore.acquireLease(run.id)) return sendJson(response, 409, { error: "Run mutation is already owned by another worker" });
      try {
        try {
          const result = executeLocalReread(run, consent);
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("INFO", "intake_local_reread_completed", {
            requestId, runId: run.id, runStatus: run.status, runStage: run.stage,
            recoveredCount: result.recoveredFieldIds.length, conflictingCount: result.conflictingFieldIds.length,
            remainingUnknownCount: result.remainingUnknownFieldIds.length
          });
          return sendJson(response, 200, result);
        } catch {
          logOperational("WARN", "intake_local_reread_failed", { requestId, runId: run.id, runStatus: run.status, runStage: run.stage, failureCode: "LOCAL_REREAD_VALIDATION_FAILED" });
          return sendJson(response, 422, { error: "The bounded local re-read did not complete; Intake candidates remain unchanged", failureCode: "LOCAL_REREAD_VALIDATION_FAILED" });
        }
      } finally { await runStore.releaseLease(run.id); }
    }
    const wordingMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/intake-wording$/);
    if (request.method === "POST" && wordingMatch) {
      const run = await runStore.get(wordingMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      const input = await readJson(request);
      if (input?.confirmed !== true || input.purpose !== "INTAKE_WORDING" || input.acquisitionManifestHash !== run.sourceIngestion?.manifestHash) {
        return sendJson(response, 400, { error: "Current Intake and explicit wording consent are required" });
      }
      if (!await runStore.acquireLease(run.id)) return sendJson(response, 409, { error: "Run mutation is already owned by another worker" });
      try {
        if (!["AWAITING_INTAKE_CONFIRMATION", "AWAITING_TRANSMISSION_APPROVAL"].includes(run.status) || run.dlpFindings.some((item) => item.blocking)) {
          return sendJson(response, 409, { error: "Wording suggestions are unavailable for this draft" });
        }
        if (!rateAllowed(request)) return sendJson(response, 429, { error: "Intake assistance rate limit exceeded" });
        const output = await suggestIntakeWording(input.items, { policy: acquisitionAssistancePolicy() });
        return sendJson(response, 200, output);
      } catch {
        return sendJson(response, 422, { error: "Wording suggestions are unavailable. Continue editing Intake manually." });
      } finally { await runStore.releaseLease(run.id); }
    }
    const recheckMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/discover-recheck$/);
    if (request.method === "POST" && recheckMatch) {
      const run = await runStore.get(recheckMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      if (run.status !== "AWAITING_INTAKE_CONFIRMATION" || run.stage !== "DETERMINISTIC_DISCOVERY_COMPLETED" || run.discoveryRecheck) return sendJson(response, 409, { error: "AI Intake verification is not available from the current run state" });
      const consent = await readJson(request);
      if (consent?.confirmed !== true || consent?.purpose !== "INTAKE_PROPOSALS_FROM_SAFE_SUMMARIES") return sendJson(response, 400, { error: "Explicit confirmation is required before requesting GenAI Intake proposals" });
      if (staleScopeConsent(run, consent)) return sendJson(response, 409, { error: "The reviewed source selection has changed" });
      const occupiedFieldIds = consent.occupiedFieldIds ?? [];
      if (!Array.isArray(occupiedFieldIds) || occupiedFieldIds.length > 200 || occupiedFieldIds.some((field) => typeof field !== "string" || field.length > 150)) return sendJson(response, 400, { error: "Invalid occupied Intake field IDs" });
      if (consent.acquiredFactPackageHash !== run.acquiredFacts?.packageHash) return sendJson(response, 409, { error: "The reviewed acquired fact package is no longer current" });
      validateAcquiredFactPackage(run.acquiredFacts);
      const acquiredFactUnit = createAcquiredFactSelectionUnit(run.acquiredFacts, consent.selectedAcquiredFactIds ?? []);
      if (!await runStore.acquireLease(run.id)) return sendJson(response, 409, { error: "Run mutation is already owned by another worker" });
      try {
        const blocking = run.dlpFindings.filter((item) => item.blocking);
        if (blocking.length) {
          run.stage = "INTAKE_AI_VERIFICATION_BLOCKED";
          run.discoveryRecheck = { status: "BLOCKED_BY_LOCAL_DLP", policy: "AI verification was not started because source transmission is blocked by local screening.", blockingFindingIds: blocking.map((item) => item.id) };
          setAcquisitionGenAiStatus(run, "BLOCKED_BY_PRIVACY");
          run.trace.push({ stage: "INTAKE_AI_VERIFICATION", status: "BLOCKED", at: new Date().toISOString(), blockingFindingIds: blocking.map((item) => item.id) });
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          return sendJson(response, 200, run.discoveryRecheck);
        }
        try {
          if (!rateAllowed(request)) throw Object.assign(new Error("Cognitive discovery rate limit exceeded"), { statusCode: 429 });
          run.trace.push({ stage: "INTAKE_AI_PROPOSAL_CONSENT", status: "CONFIRMED", purpose: consent.purpose, acquiredFactPackageHash: run.acquiredFacts.packageHash, selectedAcquiredFactIds: consent.selectedAcquiredFactIds ?? [], at: new Date().toISOString(), packetIds: run.packets.map((packet) => packet.id) });
          const assistancePolicy = acquisitionAssistancePolicy();
          const discoveryRecheck = await recheckDiscovery(run, automaticApproval(run, assistancePolicy, "SOLUTION_UNDERSTANDING"), { policy: assistancePolicy, acquiredFactUnit, occupiedFieldIds });
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("INFO", "intake_proposals_completed", {
            requestId, runId: run.id, runStatus: run.status, runStage: run.stage,
            provider: discoveryRecheck.provider, configuredModel: discoveryRecheck.configuredModel,
            selectedCount: consent.selectedAcquiredFactIds?.length ?? 0,
            candidateCount: discoveryRecheck.candidates?.filter((item) => item.status === "CANDIDATE").length ?? 0
          });
          return sendJson(response, 200, discoveryRecheck);
        } catch (error) {
          run.stage = "INTAKE_AI_VERIFICATION_UNAVAILABLE";
          run.discoveryRecheck = { status: "UNAVAILABLE", failureCode: safeFailureCode(error), policy: "The deterministic Intake draft remains available. AI candidates were not used." };
          setAcquisitionGenAiStatus(run, "UNAVAILABLE", run.discoveryRecheck.failureCode);
          run.trace.push({ stage: "INTAKE_AI_VERIFICATION", status: "UNAVAILABLE", at: new Date().toISOString(), failureCode: run.discoveryRecheck.failureCode });
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("WARN", "intake_proposals_unavailable", { requestId, runId: run.id, runStatus: run.status, runStage: run.stage, failureCode: run.discoveryRecheck.failureCode });
          return sendJson(response, 200, run.discoveryRecheck);
        }
      } finally { await runStore.releaseLease(run.id); }
    }
    const confirmMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/confirm$/);
    if (request.method === "POST" && confirmMatch) {
      const input = await readJson(request);
      const run = await runStore.get(confirmMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      return await withIntakeMutation(run, async () => {
        const expectedHash = input?.expectedAcquisitionManifestHash;
        if (run.sourceIngestion?.repositoryScope && expectedHash === undefined) return sendJson(response, 409, { error: "The reviewed source selection requires its expected acquisition manifest hash" });
        if (expectedHash !== undefined && expectedHash !== run.sourceIngestion?.manifestHash) return sendJson(response, 409, { error: "The reviewed source selection has changed" });
        if (!await runStore.acquireLease(run.id)) return sendJson(response, 409, { error: "Run mutation is already owned by another worker" });
        try {
          const approval = { ...input?.approval, actorRef: intakeApprovalActorRef(request) };
          await confirmPreflightDossier(run, { ...input, approval });
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("INFO", "intake_final_approval_completed", { requestId, runId: run.id, runStatus: run.status, runStage: run.stage });
          return sendJson(response, 200, publicPreflightView(run));
        } catch (error) {
          error.statusCode ??= 422;
          throw error;
        } finally { await runStore.releaseLease(run.id); }
      });
    }
    const domainGapPlanMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/domain-gap-plan$/);
    if (request.method === "POST" && domainGapPlanMatch) {
      const run = await runStore.get(domainGapPlanMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      if (run.status !== "AWAITING_TRANSMISSION_APPROVAL" || run.stage !== "INTAKE_CONFIRMED") return sendJson(response, 409, { error: `Domain gap retrieval planning is not available while the run is ${run.status} at ${run.stage}` });
      if (!run.localSourceUnits?.length) return sendJson(response, 409, { error: "Process-local source material is unavailable; re-upload evidence if semantic gap re-read is needed" });
      const consent = await readJson(request);
      if (consent?.confirmed !== true || consent?.purpose !== DOMAIN_GAP_PLANNING_PURPOSE) return sendJson(response, 400, { error: "Explicit confirmation is required before requesting GenAI domain gap planning" });
      if (staleScopeConsent(run, consent)) return sendJson(response, 409, { error: "The reviewed source selection has changed" });
      if (consent.domainGapAnalysisHash !== run.domainGapAnalysis?.analysisHash) return sendJson(response, 409, { error: "The reviewed domain gap analysis is no longer current" });
      if (!Array.isArray(consent.providers) || !consent.providers.length || new Set(consent.providers).size !== consent.providers.length || consent.providers.some((provider) => !COGNITIVE_PROVIDERS.includes(provider))) return sendJson(response, 400, { error: "At least one unique, supported provider must be explicitly approved" });
      if (!run.domainGapAnalysis?.summary?.rereadEligibleDomainCount) return sendJson(response, 409, { error: "No low-density domain retrieval opportunity is available" });
      if (run.domainRetrievalPlan) return sendJson(response, 200, run.domainRetrievalPlan);
      if (!await runStore.acquireLease(run.id)) return sendJson(response, 409, { error: "Run mutation is already owned by another worker" });
      try {
        try {
          if (!rateAllowed(request)) throw Object.assign(new Error("Cognitive domain gap planning rate limit exceeded"), { statusCode: 429 });
          const result = await planDomainGapRetrieval(run, consent, { policy: acquisitionAssistancePolicy(), knowledge });
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("INFO", "domain_gap_planning_completed", {
            requestId, runId: run.id, runStatus: run.status, runStage: run.stage,
            provider: result.plan?.provider, configuredModel: result.plan?.configuredModel,
            candidateCount: result.plan?.suggestions?.length ?? 0
          });
          return sendJson(response, 200, result);
        } catch (error) {
          if (!run.domainRetrievalPlan) {
            run.domainRetrievalPlan = { status: "UNAVAILABLE", failureCode: safeFailureCode(error), policy: "Deterministic domain stage packets remain unchanged." };
          }
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("WARN", "domain_gap_planning_unavailable", { requestId, runId: run.id, runStatus: run.status, runStage: run.stage, failureCode: run.domainRetrievalPlan.failureCode });
          return sendJson(response, 200, run.domainRetrievalPlan);
        }
      } finally { await runStore.releaseLease(run.id); }
    }
    const domainGapRereadMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/domain-gap-plan\/execute$/);
    if (request.method === "POST" && domainGapRereadMatch) {
      const run = await runStore.get(domainGapRereadMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      if (run.status !== "AWAITING_TRANSMISSION_APPROVAL" || run.stage !== "INTAKE_CONFIRMED" || run.domainRetrievalPlan?.status !== "COMPLETED" || run.domainLocalReread) return sendJson(response, 409, { error: "Domain local re-read is not available from the current run state" });
      if (!run.localSourceUnits?.length) return sendJson(response, 409, { error: "Process-local source material is unavailable" });
      const consent = await readJson(request);
      if (consent?.confirmed !== true || consent?.purpose !== DOMAIN_LOCAL_REREAD_PURPOSE) return sendJson(response, 400, { error: "Explicit confirmation is required before executing domain local re-read" });
      if (staleScopeConsent(run, consent)) return sendJson(response, 409, { error: "The reviewed source selection has changed" });
      if (consent.planHash !== run.domainRetrievalPlan.plan.planHash) return sendJson(response, 409, { error: "The reviewed domain retrieval plan is no longer current" });
      if (!await runStore.acquireLease(run.id)) return sendJson(response, 409, { error: "Run mutation is already owned by another worker" });
      try {
        try {
          const result = executeDomainGapReread(run, consent);
          await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
          logOperational("INFO", "domain_local_reread_completed", {
            requestId, runId: run.id, runStatus: run.status, runStage: run.stage,
            recoveredCount: result.recoveredDomainIds.length,
            remainingUnknownCount: result.remainingSilentDomainIds.length
          });
          return sendJson(response, 200, { reread: result, preflight: publicPreflightView(run) });
        } catch {
          logOperational("WARN", "domain_local_reread_failed", { requestId, runId: run.id, runStatus: run.status, runStage: run.stage, failureCode: "DOMAIN_LOCAL_REREAD_FAILED" });
          return sendJson(response, 422, { error: "The bounded domain local re-read did not complete; domain stage packets remain unchanged", failureCode: "DOMAIN_LOCAL_REREAD_FAILED" });
        }
      } finally { await runStore.releaseLease(run.id); }
    }
    const budgetReviewMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/(budget-review|partial-budget-review)$/);
    if (request.method === "POST" && budgetReviewMatch) {
      if (!reviewedBudgetOptions) return sendJson(response, 404, { error: "Reviewed budgets are unavailable in this configuration." });
      const input = await readJson(request);
      const run = await runStore.get(budgetReviewMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      if (typeof input?.expectedSnapshotHash !== "string") return sendJson(response, 409, { error: "Provide the approved Intake snapshot hash to preview a budget." });
      return await withIntakeMutation(run, () => {
        verifiedExecutionIntake(run, input.expectedSnapshotHash);
        const policy = modelPolicy();
        const execution = prospectiveExecution(run, policy);
        if (budgetReviewMatch[2] === "partial-budget-review") {
          const { expectedWorkPlanHash, deferredBatchIds } = input;
          return sendJson(response, 200, buildOfflinePartialBudgetForecast(execution, currentBudgetReviewOptions(policy), { expectedWorkPlanHash, deferredBatchIds }));
        }
        return sendJson(response, 200, buildRunBudgetReview(execution, policy));
      });
    }
    const executeMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/(execute|execute-partial)$/);
    if (request.method === "POST" && executeMatch) {
      const partialScope = executeMatch[2] === "execute-partial";
      if (partialScope && !reviewedBudgetOptions) return sendJson(response, 404, { error: "Reviewed budgets are unavailable in this configuration." });
      const input = await readJson(request, { allowEmpty: true });
      const run = await runStore.get(executeMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      if (!partialScope && run.sourceIngestion?.repositoryScope && input?.expectedSnapshotHash === undefined) return sendJson(response, 409, { error: "The reviewed source selection requires its expected approved Intake snapshot hash" });
      if (!partialScope && (input?.deferredBatchIds !== undefined || input?.forecastHash !== undefined || input?.proposalHash !== undefined)) {
        throw Object.assign(new Error("Partial scope requires its separate explicit approval."), { statusCode: 409, failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
      }
      await withIntakeMutation(run, () => enqueueCognitiveRun(run, request, input ?? {}, partialScope));
      logOperational("INFO", "cognitive_execution_queued", { requestId, runId: run.id, runStatus: run.status, runStage: run.stage });
      dispatchQueuedRunsSafely();
      return sendJson(response, 202, publicRunView(run));
    }
    const restartMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/restart$/);
    if (request.method === "POST" && restartMatch) {
      const run = await runStore.get(restartMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      const input = await readJson(request);
      if (input?.confirmed !== true || input?.purpose !== RECOVERY_RESTART_PURPOSE || !String(input.actorRef ?? "").trim()) return sendJson(response, 400, { error: "Explicit user acknowledgement, purpose and actorRef are required for recovery restart" });
      if (run.status !== "INTERRUPTED" || run.stage !== "RECOVERY_REQUIRES_USER_RESTART") return sendJson(response, 409, { error: "Run is not eligible for controlled recovery restart" });
      if (requiresNewBudgetReview(run)) return sendJson(response, 409, { error: "Create a new Intake run and review its budget before attempting analysis again." });
      if (recoveredExecutionDataUnavailable(run)) return sendJson(response, 409, { error: "Memory-only media is unavailable; re-upload evidence to create a new Intake run" });
      if (!await runStore.acquireLease(run.id)) return sendJson(response, 409, { error: "Run recovery is already owned by another worker" });
      try {
        try { validateExecutionPacketManifest(run); }
        catch (error) { throw Object.assign(error, { statusCode: 409 }); }
        assertCognitiveAdmission(run, modelPolicy());
        prepareInterruptedRunRestart(run, input);
        await runStore.checkpoint(run, { leaseOwner: runStore.instanceId });
      } finally { await runStore.releaseLease(run.id); }
      dispatchQueuedRunsSafely();
      return sendJson(response, 202, publicRunView(run));
    }
    const resultMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/result$/);
    if (request.method === "GET" && resultMatch) {
      const run = await runStore.get(resultMatch[1]);
      if (!run) return sendJson(response, 404, { error: "Run not found or expired" });
      if (!run.result) return sendJson(response, 409, { error: `Result is unavailable while run status is ${run.status}` });
      return sendJson(response, 200, run.result);
    }
    const runMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)$/);
    if (request.method === "GET" && runMatch) {
      const run = await runStore.get(runMatch[1]);
      return run ? sendJson(response, 200, publicRunView(run)) : sendJson(response, 404, { error: "Run not found or expired" });
    }
    if (request.method === "DELETE" && runMatch) {
      activeExecutions.get(runMatch[1])?.abort(cancellationError("Cognitive run was cancelled by the user"));
      return await runStore.purge(runMatch[1], "CANCELLED") ? sendJson(response, 200, { status: "PURGED" }) : sendJson(response, 404, { error: "Run not found or expired" });
    }
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/favicon.ico") {
      response.writeHead(204, { "Cache-Control": "public, max-age=300" });
      return response.end();
    }
    if (request.method === "GET" && await serveStatic(url.pathname, response)) return;
    sendJson(response, 404, { error: "Not found" });
  } catch (error) {
    const status = error.statusCode ?? 500;
    const classified = status === 500 || status === 503 ? safeFailureCode(error) : undefined;
    const preflightRoute = url.pathname === "/api/v2/runs/preflight" || url.pathname === "/api/discover";
    const failureCode = error.failureCode ?? (preflightRoute && classified === "COGNITIVE_RUN_FAILED" ? "PREFLIGHT_FAILED" : classified);
    logOperational("ERROR", "request_failed_safely", { requestId, method: request.method ?? "UNKNOWN", route, statusCode: status, runId, failureCode });
    sendJson(response, status, {
      error: status === 500 ? "Assessment failed safely" : error.message,
      failureCode,
      detail: process.env.NODE_ENV === "production" ? undefined : error.message,
      readiness: failureCode === "MODEL_ROUTE_UNAVAILABLE" ? modelPolicyReadiness(modelPolicy()) : undefined,
      feasibility: failureCode === "COGNITIVE_PLAN_INFEASIBLE" ? error.feasibility : undefined
    });
  }
});

server.listen(port, "0.0.0.0", () => logOperational("INFO", "service_started", { runStore: runStore.kind }));
const queueTimer = setInterval(dispatchQueuedRunsSafely, cognitiveQueuePollMs);
queueTimer.unref?.();
dispatchQueuedRunsSafely();

let expirySweep;
function sweepExpiredRuns() {
  if (!runStore.sweepExpired || expirySweep) return;
  expirySweep = runStore.sweepExpired()
    .catch((error) => logOperational("ERROR", "run_expiry_sweep_failed", { failureCode: safeFailureCode(error) }))
    .finally(() => { expirySweep = null; });
}
const expiryTimer = setInterval(sweepExpiredRuns, 60_000);
expiryTimer.unref?.();
sweepExpiredRuns();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    clearInterval(queueTimer);
    clearInterval(expiryTimer);
    for (const controller of activeExecutions.values()) controller.abort(cancellationError(`Cognitive run interrupted by ${signal}`));
    server.close(async () => { await expirySweep; await runStore.close(); process.exit(0); });
  });
}
