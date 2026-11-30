import { sha256, stableStringify } from "../core/hash.js";
import { redactText, screenSensitiveValue } from "../core/privacy.js";
import { classifyCognitiveFailure } from "./failure-policy.js";
import { assertStrictSchema, normalizeProviderResponse, providerHeaders, readProviderUsage, serializeProviderRequest } from "./provider-adapters.js";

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

async function providerRequest(profile, credential, request, signal) {
  if (!credential) throw new Error(`The server credential required for ${profile.provider} is unavailable`);
  const timeoutSignal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
  const response = await fetch(request.url, {
    method: "POST", headers: providerHeaders(profile.provider, credential), body: request.body,
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  });
  const body = await response.json().catch((error) => {
    if (!(error instanceof SyntaxError)) throw error;
    return {};
  }) ?? {};
  const usage = readProviderUsage(profile.provider, body);
  if (!response.ok) throw Object.assign(new Error(`Provider request failed with HTTP ${response.status}`), { statusCode: response.status, usage });
  let normalized;
  try {
    normalized = normalizeProviderResponse(profile.provider, body);
    return { ...normalized, value: parseJson(normalized.text, profile.provider) };
  } catch (error) {
    throw Object.assign(error, { usage, responseModel: normalized?.responseModel });
  }
}

function normalizedUsage(usage) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const inputTokens = count(usage?.inputTokens); const outputTokens = count(usage?.outputTokens);
  const totalTokens = count(usage?.totalTokens) ?? (inputTokens !== null && outputTokens !== null ? count(inputTokens + outputTokens) : null);
  return inputTokens === null && outputTokens === null && totalTokens === null ? null : { inputTokens, outputTokens, totalTokens };
}

export class ModelBudget {
  constructor(options = {}) {
    this.maxCalls = options.maxCalls ?? 180;
    this.maxTokens = options.maxTokens ?? 1_500_000;
    this.maxMs = options.maxMs ?? 15 * 60 * 1000;
    this.startedAt = Date.now();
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
  }

  reserve(stage, { estimatedInputTokens, reservedOutputTokens }) {
    const reserved = estimatedInputTokens + reservedOutputTokens;
    if (!Number.isSafeInteger(reserved) || estimatedInputTokens < 0 || reservedOutputTokens < 0) throw new Error("Invalid token reservation");
    if (this.calls >= this.maxCalls) throw new Error("Model-call budget exhausted");
    if (this.tokens + this.inFlightTokens + reserved > this.maxTokens) throw new Error("Model-token budget cannot safely reserve the rendered request");
    if (Date.now() - this.startedAt >= this.maxMs) throw new Error("Model-time budget exhausted");
    const stageCalls = this.callsByStage.get(stage) ?? 0;
    const stageLimit = this.maxCallsByStage[stage];
    if (stageLimit != null && stageCalls >= stageLimit) throw new Error(`Model-call budget exhausted for ${stage}`);
    const stageTokens = this.tokensByStage.get(stage) ?? 0;
    const stageInFlight = this.inFlightTokensByStage.get(stage) ?? 0;
    const stageTokenLimit = this.maxTokensByStage[stage];
    if (stageTokenLimit != null && stageTokens + stageInFlight + reserved > stageTokenLimit) throw new Error(`Model-token budget cannot safely reserve the rendered request for ${stage}`);
    const stageStartedAt = this.startedAtByStage.get(stage) ?? Date.now();
    const stageTimeLimit = this.maxMsByStage[stage];
    if (stageTimeLimit != null && Date.now() - stageStartedAt >= stageTimeLimit) throw new Error(`Model-time budget exhausted for ${stage}`);
    this.startedAtByStage.set(stage, stageStartedAt);
    this.calls += 1;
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
      this.reportedTokens += reported ?? 0;
      this.estimatedTokensCharged += reported === null ? charged : 0;
      this.unknownUsageAttempts += Number(reported === null);
      this.tokens += charged;
      this.tokensByStage.set(stage, (this.tokensByStage.get(stage) ?? 0) + charged);
      if (this.tokens > this.maxTokens) throw new Error("Model-token budget exhausted");
      if (stageTokenLimit != null && this.tokensByStage.get(stage) > stageTokenLimit) throw new Error(`Model-token budget exhausted for ${stage}`);
    };
  }
  view() {
    return {
      calls: this.calls, tokens: this.tokens, elapsedMs: Date.now() - this.startedAt,
      inFlightTokens: this.inFlightTokens, reportedTokens: this.reportedTokens,
      estimatedTokensCharged: this.estimatedTokensCharged, unknownUsageAttempts: this.unknownUsageAttempts,
      maxCalls: this.maxCalls, maxTokens: this.maxTokens, maxMs: this.maxMs,
      callsByStage: Object.fromEntries(this.callsByStage), tokensByStage: Object.fromEntries(this.tokensByStage),
      inFlightTokensByStage: Object.fromEntries(this.inFlightTokensByStage),
      maxCallsByStage: this.maxCallsByStage, maxTokensByStage: this.maxTokensByStage, maxMsByStage: this.maxMsByStage
    };
  }
}

function responseModelMatches(configured, returned) {
  if (typeof returned !== "string") return false;
  return returned === configured || (returned.startsWith(`${configured}-`) && /^[a-z\d._:-]{1,96}$/i.test(returned.slice(configured.length + 1)));
}

function fallbackAllowed(error) {
  const failure = classifyCognitiveFailure(error);
  return !error?.fatal && !["RUN_CANCELLED", "ORCHESTRATION_LEASE_LOST", "COGNITIVE_BUDGET_EXHAUSTED"].includes(failure.code);
}

export class StructuredModelClient {
  constructor({ policy, budget, transport, signal } = {}) {
    this.policy = policy;
    this.budget = budget ?? new ModelBudget();
    this.transport = transport;
    this.signal = signal;
    this.traces = [];
  }

  async generate({ profile, fallbackProfiles = [], prompt, schemaName, schema, packetHash, promptVersion, media = [], validateRoute, onTransmission }) {
    if (media.length) throw new Error("Provider transmission cannot contain media; only local deterministic media summaries are allowed");
    const profiles = [...new Map([profile, ...fallbackProfiles].map((item) => [item.id, item])).values()];
    let lastError;
    for (let routeAttempt = 0; routeAttempt < profiles.length; routeAttempt += 1) {
      const selectedProfile = profiles[routeAttempt];
      for (let retry = 0; retry <= 1; retry += 1) {
        this.signal?.throwIfAborted();
        validateRoute?.(selectedProfile);
        const started = Date.now();
        const request = renderProviderAttempt({ profile: selectedProfile, prompt, schemaName, schema, preserveEvidence: Boolean(validateRoute), repair: retry > 0 });
        const requestHash = sha256({ profile: selectedProfile.id, prompt: request.prompt, schemaName, schema, packetHash, promptVersion });
        let settle; let response;
        try {
          settle = this.budget.reserve(selectedProfile.role, request.size);
          onTransmission?.(selectedProfile);
          response = this.transport
            ? await this.transport({ profile: selectedProfile, prompt: request.prompt, schemaName, schema, media: [], retry, routeAttempt, signal: this.signal })
            : await providerRequest(selectedProfile, this.policy.credentials[selectedProfile.provider], request, this.signal);
          settle(response.usage);
          this.signal?.throwIfAborted();
          if (!responseModelMatches(selectedProfile.model, response.responseModel)) throw new Error("Provider returned unexpected model");
          validateSchema(response.value, schema);
          response.value = screenSensitiveValue(response.value);
          validateSchema(response.value, schema);
          const trace = this.trace(selectedProfile, promptVersion, schemaName, packetHash, requestHash, started, response, request.size, retry, routeAttempt, null);
          this.traces.push(trace);
          return { value: response.value, trace, profile: selectedProfile };
        } catch (error) {
          const attemptOutcome = response ?? { usage: error?.usage, responseModel: error?.responseModel };
          try { settle?.(attemptOutcome.usage); }
          catch (budgetError) { error = budgetError; }
          lastError = error;
          this.traces.push(this.trace(selectedProfile, promptVersion, schemaName, packetHash, requestHash, started, attemptOutcome, request.size, retry, routeAttempt, error));
          if (classifyCognitiveFailure(error).code !== "STRUCTURED_OUTPUT_INVALID") break;
        }
      }
      if (!fallbackAllowed(lastError)) throw lastError;
    }
    throw lastError;
  }

  trace(profile, promptVersion, schemaName, packetHash, requestHash, started, response, requestSize, retry, routeAttempt, error) {
    const failure = error ? classifyCognitiveFailure(error) : null;
    return {
      id: `model-event-${sha256({ requestHash, retry, started }).slice(0, 24)}`,
      requestId: `model-request-${requestHash.slice(0, 24)}`, provider: profile.provider, configuredModel: profile.model,
      responseModel: responseModelMatches(profile.model, response?.responseModel) ? response.responseModel : null,
      parameters: { effort: profile.effort, maxOutputTokens: profile.maxOutputTokens, timeoutMs: PROVIDER_TIMEOUT_MS },
      promptVersion, schemaName, schemaVersion: "3.1.0", packetHash, requestHash, requestSize,
      usage: normalizedUsage(response?.usage), latencyMs: Date.now() - started,
      retry, routeAttempt, routePriority: profile.routePriority, refusal: Boolean(error?.refusal), status: error ? "FAILED" : "COMPLETED", error: failure?.code ?? null,
      failureCode: failure?.code ?? null,
      retryDisposition: failure?.code === "STRUCTURED_OUTPUT_INVALID" && retry > 0 ? "REVIEW_REQUIRED" : failure?.retryDisposition ?? null,
      outputHash: !error && response ? sha256(stableStringify(response.value)) : null
    };
  }
}
