import { sha256, stableStringify } from "../core/hash.js";
import { redactText, screenSensitiveValue } from "../core/privacy.js";
import { classifyCognitiveFailure } from "./failure-policy.js";
import { assertStrictSchema, normalizeProviderResponse, providerHeaders, readProviderResponseModel, readProviderUsage, serializeProviderRequest } from "./provider-adapters.js";

function parseJson(value, label) {
  try { return JSON.parse(value); }
  catch { throw new Error(`${label} returned malformed structured output`); }
}

function validateSchema(value, schema, path = "$") {
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${path} is outside the allowed enum`);
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (value === null && types.includes("null")) return;
  if (types.includes("object")) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key} is required`);
    if (schema.additionalProperties === false) for (const key of Object.keys(value)) if (!Object.hasOwn(schema.properties ?? {}, key)) throw new Error(`${path}.${key} is not allowed`);
    for (const [key, child] of Object.entries(schema.properties ?? {})) if (Object.hasOwn(value, key)) validateSchema(value[key], child, `${path}.${key}`);
  } else if (types.includes("array")) {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
    if (schema.maxItems != null && value.length > schema.maxItems) throw new Error(`${path} exceeds the allowed item count`);
    for (let index = 0; index < value.length; index += 1) validateSchema(value[index], schema.items, `${path}[${index}]`);
  } else if (types.includes("string") && typeof value !== "string") throw new Error(`${path} must be a string`);
  else if (types.includes("boolean") && typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
  else if (types.includes("integer") && (!Number.isInteger(value))) throw new Error(`${path} must be an integer`);
  else if (types.includes("number") && (typeof value !== "number" || !Number.isFinite(value))) throw new Error(`${path} must be a number`);
  if (typeof value === "string" && schema.maxLength != null && [...value].length > schema.maxLength) throw new Error(`${path} exceeds the allowed text length`);
}

export const assertOpenAiStrictSchema = assertStrictSchema;

export const PROVIDER_TIMEOUT_MS = 120_000;
const SCHEMA_REPAIR = "\n\nSCHEMA_REPAIR: The previous response was malformed or violated the schema. Return one complete JSON value that exactly matches the supplied schema.";

export function renderProviderAttempt({ profile, prompt, schemaName, schema, preserveEvidence = false, repair = false }) {
  // Source units are checked by the route validator and must not be rewritten here.
  const screenedPrompt = preserveEvidence
    ? prompt.split(/(^SOURCE_PACKET\n[\s\S]*?\nEND_SOURCE_PACKET$)/m).map((part, index) => index % 2 ? part : redactText(part).text).join("")
    : redactText(prompt).text;
  const attemptPrompt = repair ? `${screenedPrompt}${SCHEMA_REPAIR}` : screenedPrompt;
  const request = serializeProviderRequest(profile, attemptPrompt, schemaName, schema);
  const body = JSON.stringify(request.body);
  const serializedBytes = Buffer.byteLength(body, "utf8");
  // An offline planning heuristic, not a tokenizer or a provider context-window claim.
  const estimatedInputTokens = Math.ceil(serializedBytes / 3) + 64;
  const reservedOutputTokens = profile.maxOutputTokens ?? 0;
  return { prompt: attemptPrompt, url: request.url, body, size: { serializedBytes, estimatedInputTokens, reservedOutputTokens } };
}

export function describeRenderedAttempt({ body, size }, timeoutMs = PROVIDER_TIMEOUT_MS) {
  return { ...size, bodyHash: sha256(body), timeoutMs };
}

async function providerRequest(profile, credential, request, signal) {
  if (!credential) throw new Error(`The server credential required for ${profile.provider} is unavailable`);
  const response = await fetch(request.url, {
    method: "POST", headers: providerHeaders(profile.provider, credential), body: request.body, signal
  });
  const body = await response.json().catch((error) => {
    if (!(error instanceof SyntaxError)) throw error;
    return {};
  }) ?? {};
  const usage = readProviderUsage(profile.provider, body);
  if (!response.ok) throw Object.assign(new Error(`Provider request failed with HTTP ${response.status}`), { statusCode: response.status, usage });
  try {
    const normalized = normalizeProviderResponse(profile.provider, body);
    return { ...normalized, value: parseJson(normalized.text, profile.provider) };
  } catch (error) {
    const responseModel = readProviderResponseModel(profile.provider, body);
    throw Object.assign(error, { usage, responseModel: responseModelMatches(profile.model, responseModel) ? responseModel : null });
  }
}

function normalizedUsage(usage) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const inputTokens = count(usage?.inputTokens); const outputTokens = count(usage?.outputTokens);
  const totalTokens = count(usage?.totalTokens) ?? (inputTokens !== null && outputTokens !== null ? count(inputTokens + outputTokens) : null);
  return inputTokens === null && outputTokens === null && totalTokens === null ? null : { inputTokens, outputTokens, totalTokens };
}

const validCount = (value) => Number.isSafeInteger(value) && value >= 0;
const limitError = (failureCode, message) => Object.assign(new Error(message), { failureCode });
const emptyHeadroom = Object.freeze({ calls: 0, tokens: 0 });
export const CLAIM_VERIFICATION_ESTIMATE_MS = 15_000;

function protectedReviewTimeError() {
  return limitError("COGNITIVE_PROTECTED_HEADROOM", "This model attempt would use time protected for independent claim verification");
}

function watchAttemptDeadline({ at, reason, now }, parentSignal) {
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(reason), Math.max(0, Math.ceil(at - now())));
  return {
    signal,
    assertActive() {
      // Check the clock as well: transport or response parsing may complete before the timer callback runs.
      if (!signal.aborted && now() >= at) controller.abort(reason);
      signal.throwIfAborted();
    },
    close: () => clearTimeout(timer)
  };
}

function samePlannedRoute(route, profile) {
  // Some adapters route the model through the URL rather than the body.
  return route?.profileId === profile.id && route.provider === profile.provider && route.model === profile.model;
}

function assertPlannedAttempt(planned, request, timeoutMs) {
  if (!planned || Object.entries(describeRenderedAttempt(request, timeoutMs)).some(([key, value]) => planned[key] !== value)) {
    throw limitError("EXECUTION_PLAN_ATTEMPT_MISMATCH", "The rendered model attempt does not match the execution plan");
  }
}

export class ModelBudget {
  constructor(options = {}) {
    this.maxCalls = options.maxCalls ?? 180;
    this.maxTokens = options.maxTokens ?? 1_500_000;
    this.maxMs = options.maxMs ?? 15 * 60 * 1000;
    this.now = options.now ?? (() => performance.now());
    this.startedAt = this.now();
    this.calls = 0;
    this.tokens = 0;
    this.inFlightTokens = 0;
    this.reportedTokens = 0;
    this.estimatedTokensCharged = 0;
    this.unknownUsageAttempts = 0;
    this.callsByStage = new Map();
    this.tokensByStage = new Map();
    this.inFlightTokensByStage = new Map();
    this.startedAtByStage = new Map();
    this.maxCallsByStage = options.maxCallsByStage ?? { ROUTING: 4, RETRIEVAL_PLANNING: 4, SOLUTION_UNDERSTANDING: 4, DOMAIN_ASSESSMENT: 48, VERIFICATION: 160, ADJUDICATION: 32, SYNTHESIS: 4, FACT_CHECK: 4 };
    this.maxTokensByStage = options.maxTokensByStage ?? { ROUTING: 40000, RETRIEVAL_PLANNING: 60000, SOLUTION_UNDERSTANDING: 100000, DOMAIN_ASSESSMENT: 700000, VERIFICATION: 500000, ADJUDICATION: 200000, SYNTHESIS: 150000, FACT_CHECK: 100000 };
    this.maxMsByStage = options.maxMsByStage ?? { ROUTING: 120000, RETRIEVAL_PLANNING: 240000, SOLUTION_UNDERSTANDING: 480000, DOMAIN_ASSESSMENT: 600000, VERIFICATION: 600000, ADJUDICATION: 300000, SYNTHESIS: 480000, FACT_CHECK: 480000 };
    this.maxAdditionalAttempts = options.maxAdditionalAttempts ?? null;
    this.reviewedAttemptPolicy = options.reviewedAttemptPolicy === true;
    const protectedVerificationClaims = options.protectedVerificationClaims ?? 0;
    this.approvedVerificationTimeMs = protectedVerificationClaims * CLAIM_VERIFICATION_ESTIMATE_MS;
    if (!validCount(protectedVerificationClaims) || !validCount(this.approvedVerificationTimeMs) || this.approvedVerificationTimeMs > this.maxMs ||
        this.approvedVerificationTimeMs > (this.maxMsByStage.VERIFICATION ?? Infinity)) {
      throw new Error("Invalid protected verification time for the approved model budget");
    }
    this.protectedVerificationTimeMs = this.approvedVerificationTimeMs;
    if (this.maxAdditionalAttempts !== null && !validCount(this.maxAdditionalAttempts)) throw new Error("Invalid additional model-attempt allowance");
    this.additionalAttempts = 0;
    this.protectedHeadroom = new Map();
    for (const [stage, { calls, tokens }] of Object.entries(options.protectedHeadroomByStage ?? {})) {
      if (!["VERIFICATION", "ADJUDICATION"].includes(stage) || !validCount(calls) || !validCount(tokens)
        || calls > (this.maxCallsByStage[stage] ?? Infinity) || tokens > (this.maxTokensByStage[stage] ?? Infinity)) {
        throw new Error("Invalid protected model-budget headroom for independent review");
      }
      this.protectedHeadroom.set(stage, { calls, tokens });
    }
    if ([...this.protectedHeadroom.values()].reduce((total, hold) => total + hold.calls, 0) > this.maxCalls ||
        [...this.protectedHeadroom.values()].reduce((total, hold) => total + hold.tokens, 0) > this.maxTokens) {
      throw new Error("Protected model-budget headroom exceeds the run budget");
    }
  }

  beginClaimVerification(pendingClaims) {
    if (!this.approvedVerificationTimeMs) return;
    const elapsedMs = pendingClaims * CLAIM_VERIFICATION_ESTIMATE_MS;
    if (!validCount(pendingClaims) || !pendingClaims || !validCount(elapsedMs) || elapsedMs > this.approvedVerificationTimeMs) {
      throw new Error("Invalid pending claim verification count");
    }
    this.protectedVerificationTimeMs = elapsedMs - CLAIM_VERIFICATION_ESTIMATE_MS;
  }

  #protectedVerificationDeadline(stage, now) {
    if (!this.protectedVerificationTimeMs) return Infinity;
    const verificationStartedAt = this.startedAtByStage.get("VERIFICATION") ?? (stage === "VERIFICATION" ? now : undefined);
    const verificationAt = verificationStartedAt === undefined ? Infinity : verificationStartedAt + (this.maxMsByStage.VERIFICATION ?? Infinity);
    return Math.min(this.startedAt + this.maxMs, verificationAt) - this.protectedVerificationTimeMs;
  }

  attemptDeadline(stage, attemptTimeoutMs) {
    const started = this.now();
    const runAt = this.startedAt + this.maxMs;
    const stageAt = (this.startedAtByStage.get(stage) ?? started) + (this.maxMsByStage[stage] ?? Infinity);
    const protectedAt = this.#protectedVerificationDeadline(stage, started);
    const at = Math.min(runAt, stageAt, protectedAt, started + attemptTimeoutMs);
    const source = at === runAt ? "RUN_BUDGET" : at === stageAt ? "STAGE_BUDGET"
      : at === protectedAt ? "PROTECTED_REVIEW_TIME" : attemptTimeoutMs < PROVIDER_TIMEOUT_MS ? "PLANNED_ATTEMPT" : "PROVIDER";
    const reason = source === "RUN_BUDGET" ? new Error("Model-time budget exhausted")
      : source === "STAGE_BUDGET" ? new Error(`Model-time budget exhausted for ${stage}`)
        : source === "PROTECTED_REVIEW_TIME" ? protectedReviewTimeError() : new DOMException("Model attempt timed out", "TimeoutError");
    return { at, source, reason, now: this.now, timeoutMs: Math.max(0, Math.ceil(at - started)) };
  }

  reserve(stage, { estimatedInputTokens, reservedOutputTokens }, { additionalAttempt = false, useProtectedHeadroom = false } = {}) {
    const now = this.now();
    const reserved = estimatedInputTokens + reservedOutputTokens;
    if (!Number.isSafeInteger(reserved) || estimatedInputTokens < 0 || reservedOutputTokens < 0) throw new Error("Invalid token reservation");
    if (this.calls >= this.maxCalls) throw new Error("Model-call budget exhausted");
    if (this.tokens + this.inFlightTokens + reserved > this.maxTokens) throw new Error("Model-token budget cannot safely reserve the rendered request");
    if (now - this.startedAt >= this.maxMs) throw new Error("Model-time budget exhausted");
    const stageCalls = this.callsByStage.get(stage) ?? 0;
    const stageLimit = this.maxCallsByStage[stage];
    if (stageLimit != null && stageCalls >= stageLimit) throw new Error(`Model-call budget exhausted for ${stage}`);
    const stageTokens = this.tokensByStage.get(stage) ?? 0;
    const stageInFlight = this.inFlightTokensByStage.get(stage) ?? 0;
    const stageTokenLimit = this.maxTokensByStage[stage];
    if (stageTokenLimit != null && stageTokens + stageInFlight + reserved > stageTokenLimit) throw new Error(`Model-token budget cannot safely reserve the rendered request for ${stage}`);
    if (additionalAttempt && this.maxAdditionalAttempts !== null && this.additionalAttempts >= this.maxAdditionalAttempts) {
      throw limitError("COGNITIVE_RETRY_ALLOWANCE_EXHAUSTED", "The run's additional model-attempt allowance is exhausted");
    }
    const ownHold = this.protectedHeadroom.get(stage) ?? emptyHeadroom;
    const eligible = useProtectedHeadroom && !additionalAttempt;
    const usedCalls = eligible ? Math.min(1, ownHold.calls) : 0;
    const ownProtectedTokens = Math.max(0, ownHold.tokens);
    const usedTokens = eligible ? Math.min(reserved, ownProtectedTokens) : 0;
    const remaining = [...this.protectedHeadroom.values()].reduce((total, hold) => ({
      calls: total.calls + hold.calls, tokens: total.tokens + Math.max(0, hold.tokens)
    }), emptyHeadroom);
    if (this.calls + 1 + remaining.calls - usedCalls > this.maxCalls ||
        this.tokens + this.inFlightTokens + reserved + remaining.tokens - usedTokens > this.maxTokens ||
        stageCalls + 1 + ownHold.calls - usedCalls > (stageLimit ?? Infinity) ||
        stageTokens + stageInFlight + reserved + ownProtectedTokens - usedTokens > (stageTokenLimit ?? Infinity)) {
      throw limitError("COGNITIVE_PROTECTED_HEADROOM", "This model attempt would spend budget protected for independent review");
    }
    const stageStartedAt = this.startedAtByStage.get(stage) ?? now;
    const stageTimeLimit = this.maxMsByStage[stage];
    if (stageTimeLimit != null && now - stageStartedAt >= stageTimeLimit) throw new Error(`Model-time budget exhausted for ${stage}`);
    if (now >= this.#protectedVerificationDeadline(stage, now)) throw protectedReviewTimeError();
    this.startedAtByStage.set(stage, stageStartedAt);
    this.calls += 1;
    this.additionalAttempts += Number(additionalAttempt);
    if (this.protectedHeadroom.has(stage)) {
      ownHold.calls -= usedCalls;
      ownHold.tokens -= usedTokens;
    }
    this.callsByStage.set(stage, stageCalls + 1);
    this.inFlightTokens += reserved;
    this.inFlightTokensByStage.set(stage, stageInFlight + reserved);
    let settled = false;
    return (usage) => {
      if (settled) return;
      settled = true;
      this.inFlightTokens -= reserved;
      this.inFlightTokensByStage.set(stage, this.inFlightTokensByStage.get(stage) - reserved);
      const measured = normalizedUsage(usage);
      const reported = measured?.totalTokens ?? null;
      const charged = reported ?? Math.max(reserved, measured?.inputTokens ?? 0, measured?.outputTokens ?? 0);
      // Return unspent protected tokens, or debit excess reported use. An additional attempt never debits a protected pool.
      if (eligible && this.protectedHeadroom.has(stage)) ownHold.tokens += usedTokens - charged;
      this.reportedTokens += reported ?? 0;
      this.estimatedTokensCharged += reported === null ? charged : 0;
      this.unknownUsageAttempts += Number(reported === null);
      this.tokens += charged;
      this.tokensByStage.set(stage, (this.tokensByStage.get(stage) ?? 0) + charged);
      if (this.tokens > this.maxTokens) throw new Error("Model-token budget exhausted");
      if (stageTokenLimit != null && this.tokensByStage.get(stage) > stageTokenLimit) throw new Error(`Model-token budget exhausted for ${stage}`);
    };
  }
  remainingProtectedHeadroom() {
    return Object.fromEntries([...this.protectedHeadroom].map(([stage, { calls, tokens }]) => [stage, { calls, tokens: Math.max(0, tokens) }]));
  }

  releaseProtectedHeadroom() {
    for (const hold of this.protectedHeadroom.values()) Object.assign(hold, emptyHeadroom);
    this.protectedVerificationTimeMs = 0;
  }

  view() {
    return {
      calls: this.calls, tokens: this.tokens, elapsedMs: Math.floor(this.now() - this.startedAt),
      inFlightTokens: this.inFlightTokens, reportedTokens: this.reportedTokens,
      estimatedTokensCharged: this.estimatedTokensCharged, unknownUsageAttempts: this.unknownUsageAttempts,
      maxCalls: this.maxCalls, maxTokens: this.maxTokens, maxMs: this.maxMs,
      callsByStage: Object.fromEntries(this.callsByStage), tokensByStage: Object.fromEntries(this.tokensByStage),
      inFlightTokensByStage: Object.fromEntries(this.inFlightTokensByStage),
      maxCallsByStage: this.maxCallsByStage, maxTokensByStage: this.maxTokensByStage, maxMsByStage: this.maxMsByStage,
      ...(this.maxAdditionalAttempts !== null || this.protectedHeadroom.size ? { executionAllowances: {
        additionalAttempts: this.additionalAttempts, maxAdditionalAttempts: this.maxAdditionalAttempts,
        remainingProtectedHeadroom: this.remainingProtectedHeadroom()
      } } : {})
    };
  }
}

function responseModelMatches(configured, returned) {
  if (typeof returned !== "string") return false;
  return returned === configured || (returned.startsWith(`${configured}-`) && /^[a-z\d._:-]{1,96}$/i.test(returned.slice(configured.length + 1)));
}

function fallbackAllowed(error) {
  const failure = classifyCognitiveFailure(error);
  return !error?.fatal && !["RUN_CANCELLED", "ORCHESTRATION_LEASE_LOST", "COGNITIVE_BUDGET_EXHAUSTED", "PROVIDER_CLAIM_LIMIT_EXCEEDED"].includes(failure.code);
}

const reviewedFallbackCodes = new Set(["PROVIDER_TIMEOUT", "PROVIDER_RATE_LIMITED", "PROVIDER_REQUEST_FAILED", "STRUCTURED_OUTPUT_INVALID"]);

function reviewedFallbackAllowed(error) {
  const { code } = classifyCognitiveFailure(error);
  return reviewedFallbackCodes.has(code) && (code !== "PROVIDER_REQUEST_FAILED" || error?.statusCode >= 500);
}

export class StructuredModelClient {
  constructor({ policy, budget, transport, signal } = {}) {
    this.policy = policy;
    this.budget = budget ?? new ModelBudget();
    this.transport = transport;
    this.signal = signal;
    this.traces = [];
  }

  async generate({ profile, fallbackProfiles = [], prompt, schemaName, schema, packetHash, promptVersion, media = [], validateRoute, onTransmission,
    maxClaims, useProtectedHeadroom = false, discretionary = false, plannedClaimReview = false, plannedAttempts, attemptTimeoutMs = PROVIDER_TIMEOUT_MS }) {
    if (media.length) throw new Error("Provider transmission cannot contain media; only local deterministic media summaries are allowed");
    if (maxClaims !== undefined && !validCount(maxClaims)) throw new Error("Invalid model response claim bound");
    if (!validCount(attemptTimeoutMs) || attemptTimeoutMs === 0 || attemptTimeoutMs > PROVIDER_TIMEOUT_MS) throw new Error("Invalid model attempt time cap");
    const profiles = [...new Map([profile, ...fallbackProfiles].map((item) => [item.id, item])).values()];
    if (plannedAttempts !== undefined && (!Array.isArray(plannedAttempts) || plannedAttempts.length !== profiles.length ||
      profiles.some((route, index) => !samePlannedRoute(plannedAttempts[index], route)))) {
      throw limitError("EXECUTION_PLAN_ATTEMPT_MISMATCH", "The ordered model routes do not match the execution plan");
    }
    const reviewed = this.budget.reviewedAttemptPolicy;
    const routeCount = reviewed ? Math.min(profiles.length, 2) : profiles.length;
    let lastError;
    let usedRepair = false;
    for (let routeAttempt = 0; routeAttempt < routeCount; routeAttempt += 1) {
      const selectedProfile = profiles[routeAttempt];
      for (let retry = 0; retry <= 1 && (!retry || !reviewed || !usedRepair); retry += 1) {
        this.signal?.throwIfAborted();
        validateRoute?.(selectedProfile);
        const started = { at: Date.now(), tick: this.budget.now() };
        const request = renderProviderAttempt({ profile: selectedProfile, prompt, schemaName, schema, preserveEvidence: Boolean(validateRoute), repair: retry > 0 });
        if (plannedAttempts !== undefined) assertPlannedAttempt(plannedAttempts[routeAttempt][retry ? "repair" : "normal"], request, attemptTimeoutMs);
        const requestHash = sha256({ profile: selectedProfile.id, prompt: request.prompt, schemaName, schema, packetHash, promptVersion });
        const settle = this.budget.reserve(selectedProfile.role, request.size, {
          additionalAttempt: (discretionary && (!reviewed || !plannedClaimReview)) || routeAttempt > 0 || retry > 0, useProtectedHeadroom
        });
        usedRepair ||= retry > 0;
        const deadline = this.budget.attemptDeadline(selectedProfile.role, attemptTimeoutMs);
        const watch = watchAttemptDeadline(deadline, this.signal);
        let response; let attempted = false;
        try {
          watch.assertActive();
          onTransmission?.(selectedProfile);
          watch.assertActive();
          attempted = true;
          response = this.transport
            ? await this.transport({ profile: selectedProfile, prompt: request.prompt, schemaName, schema, media: [], retry, routeAttempt, signal: watch.signal })
            : await providerRequest(selectedProfile, this.policy.credentials[selectedProfile.provider], request, watch.signal);
          settle(response.usage);
          watch.assertActive();
          if (!responseModelMatches(selectedProfile.model, response.responseModel)) throw new Error("Provider returned unexpected model");
          if (maxClaims !== undefined && Array.isArray(response.value?.claims) && response.value.claims.length > maxClaims) {
            throw limitError("PROVIDER_CLAIM_LIMIT_EXCEEDED", "The model returned more candidate claims than the batch can independently verify");
          }
          validateSchema(response.value, schema);
          response.value = screenSensitiveValue(response.value);
          validateSchema(response.value, schema);
          watch.assertActive();
          const trace = this.trace(selectedProfile, promptVersion, schemaName, packetHash, requestHash, started, response, request.size, retry, routeAttempt, deadline, null);
          this.traces.push(trace);
          return { value: response.value, trace, profile: selectedProfile };
        } catch (error) {
          const attemptOutcome = response ?? { usage: error?.usage, responseModel: error?.responseModel };
          try { settle(attemptOutcome.usage); }
          catch (budgetError) { error = budgetError; }
          try { watch.assertActive(); }
          catch (abortReason) { error = abortReason; }
          lastError = error;
          if (attempted) this.traces.push(this.trace(selectedProfile, promptVersion, schemaName, packetHash, requestHash, started, attemptOutcome, request.size, retry, routeAttempt, deadline, error));
          if (classifyCognitiveFailure(error).code !== "STRUCTURED_OUTPUT_INVALID") break;
        } finally { watch.close(); }
      }
      if (!fallbackAllowed(lastError)) throw lastError;
      if (reviewed && !reviewedFallbackAllowed(lastError)) throw lastError;
    }
    throw lastError;
  }

  trace(profile, promptVersion, schemaName, packetHash, requestHash, started, response, requestSize, retry, routeAttempt, deadline, error) {
    const failure = error ? classifyCognitiveFailure(error) : null;
    return {
      id: `model-event-${sha256({ requestHash, retry, started: started.at }).slice(0, 24)}`,
      requestId: `model-request-${requestHash.slice(0, 24)}`, provider: profile.provider, configuredModel: profile.model,
      responseModel: responseModelMatches(profile.model, response?.responseModel) ? response.responseModel : null,
      parameters: { effort: profile.effort, maxOutputTokens: profile.maxOutputTokens, timeoutMs: deadline.timeoutMs, timeoutSource: deadline.source },
      promptVersion, schemaName, schemaVersion: "3.1.0", packetHash, requestHash, requestSize,
      usage: normalizedUsage(response?.usage), latencyMs: Math.floor(this.budget.now() - started.tick),
      retry, routeAttempt, routePriority: profile.routePriority, refusal: Boolean(error?.refusal), status: error ? "FAILED" : "COMPLETED", error: failure?.code ?? null,
      failureCode: failure?.code ?? null,
      retryDisposition: failure?.code === "STRUCTURED_OUTPUT_INVALID" && retry > 0 ? "REVIEW_REQUIRED" : failure?.retryDisposition ?? null,
      outputHash: !error && response ? sha256(stableStringify(response.value)) : null
    };
  }
}
