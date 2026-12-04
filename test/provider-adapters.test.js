import test from "node:test";
import assert from "node:assert/strict";
import { acquisitionAssistancePolicy, COGNITIVE_PROVIDERS, modelPolicy, modelPolicyReadiness, publicModelRoleSlots, requiredGovernanceProviders, validateGovernanceRouteTopology } from "../src/cognitive/model-policy.js";
import {
  normalizeProviderResponse, providerAdapter, providerHeaders, serializeProviderRequest
} from "../src/cognitive/provider-adapters.js";
import { describeRenderedAttempt, ModelBudget, PROVIDER_TIMEOUT_MS, renderProviderAttempt, StructuredModelClient } from "../src/cognitive/provider-client.js";
import {
  DISCOVERY_RECHECK_SCHEMA, DOMAIN_CLAIMS_SCHEMA, DOMAIN_GAP_RETRIEVAL_SCHEMA, FACT_CHECK_SCHEMA,
  INTAKE_RETRIEVAL_PLANNER_SCHEMA, ROUTING_SCHEMA, SOLUTION_FACT_VERIFICATION_SCHEMA,
  SOLUTION_MODEL_SCHEMA, SYNTHESIS_SCHEMA, VERIFICATION_SCHEMA
} from "../src/cognitive/contracts.js";

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["ok"],
  properties: { ok: { type: "boolean" } }
};

const credentials = {
  OPENAI_API_KEY: "openai-test-secret",
  XAI_API_KEY: "xai-test-secret",
  MOONSHOT_API_KEY: "moonshot-test-secret"
};
const candidatePolicy = (env) => modelPolicy(env);

test("reviewed execution shares an allowance and enforces one repair and one eligible fallback", async () => {
  const policy = candidatePolicy(credentials);
  const [profile, ...fallbackProfiles] = policy.candidates("SOLUTION_UNDERSTANDING");
  const input = { profile, fallbackProfiles, prompt: "Offline budget fixture", schemaName: "result", schema, packetHash: "hash", promptVersion: "1" };
  for (const [mode, extra, expected, code] of [
    ["invalid", 7, [[0, 0], [0, 1], [1, 0]], "STRUCTURED_OUTPUT_INVALID"],
    ["invalid", 0, [[0, 0]], "COGNITIVE_RETRY_ALLOWANCE_EXHAUSTED"],
    ["refused", 7, [[0, 0]], "PROVIDER_REFUSAL"],
    ["unauthorized", 7, [[0, 0]], "PROVIDER_REQUEST_FAILED"]
  ]) {
    const calls = [];
    const client = new StructuredModelClient({ policy, budget: new ModelBudget({ reviewedAttemptPolicy: true, maxAdditionalAttempts: extra }),
      transport: ({ profile, routeAttempt, retry }) => {
        calls.push([routeAttempt, retry]);
        if (mode === "refused") throw Object.assign(new Error("Fixture provider refused"), { refusal: true, failureCode: "PROVIDER_REFUSAL" });
        if (mode === "unauthorized") throw Object.assign(new Error("Provider request failed with HTTP 401"), { statusCode: 401 });
        return { responseModel: profile.model, value: {}, usage: { totalTokens: 10 } };
      }
    });
    await assert.rejects(client.generate(input), extra ? undefined : { failureCode: code });
    const failure = client.traces.at(-1).failureCode;
    if (extra) assert.equal(failure, code);
    else assert.equal(client.budget.view().executionAllowances.additionalAttempts, 0);
    assert.deepEqual(calls, expected);
  }
});

for (const [clock, maxMs, verificationMs, domainMs] of [
  ["run", 200_000, 300_000, 300_000],
  ["verification", 300_000, 180_000, 300_000],
  ["domain", 300_000, 300_000, 164_000]
]) {
  test(`reviewed execution protects the remaining disputes against the ${clock} clock`, async () => {
    let now = 0;
    const budget = new ModelBudget({ now: () => now, maxMs, maxMsByStage: { VERIFICATION: verificationMs, DOMAIN_ASSESSMENT: domainMs },
      reviewedAttemptPolicy: true, protectedReviewClaims: 2, maxAdditionalAttempts: 4 });
    const policy = candidatePolicy(credentials);
    const client = new StructuredModelClient({ policy, budget, transport: ({ profile, schemaName, retry }) => {
      if (schemaName === "early_domain" && retry) now = 60_000;
      else if (schemaName === "optional_recovery") now = 75_000;
      else now += 1_000;
      const value = schemaName === "early_domain" && !retry ? {} : { ok: true };
      return { value, responseModel: profile.model, usage: { totalTokens: 10 } };
    } });
    const request = (role, schemaName, options = {}) => {
      const [profile, ...fallbackProfiles] = policy.candidates(role);
      return client.generate({ profile, fallbackProfiles, prompt: "Offline time budget fixture", schemaName, schema, packetHash: "hash",
        promptVersion: "1", ...options });
    };

    await request("VERIFICATION", "opening_fact");
    await request("DOMAIN_ASSESSMENT", "first_domain");
    now = 58_000;
    await assert.rejects(request("DOMAIN_ASSESSMENT", "early_domain"), { failureCode: "COGNITIVE_PROTECTED_HEADROOM" });
    const domainAttempts = client.traces.filter(({ schemaName }) => schemaName === "early_domain");
    assert.deepEqual(domainAttempts.map(({ retry, routeAttempt, failureCode, parameters }) => [retry, routeAttempt, failureCode,
      parameters.timeoutSource, parameters.timeoutMs]), [
      [0, 0, "STRUCTURED_OUTPUT_INVALID", "PROTECTED_REVIEW_TIME", 2_000],
      [1, 0, "COGNITIVE_PROTECTED_HEADROOM", "PROTECTED_REVIEW_TIME", 1_000]
    ]);
    const attempts = budget.view().calls;
    await assert.rejects(request("DOMAIN_ASSESSMENT", "at_cutoff"), { failureCode: "COGNITIVE_PROTECTED_HEADROOM" });
    assert.equal(budget.view().calls, attempts);
    assert.ok(!client.traces.some(({ schemaName }) => schemaName === "at_cutoff"));

    budget.beginClaimReviewStep(2, "PRIMARY");
    const first = await request("VERIFICATION", "primary_claim", { useProtectedHeadroom: true });
    assert.equal(first.trace.parameters.timeoutSource, "PROTECTED_REVIEW_TIME");
    assert.equal(first.trace.parameters.timeoutMs, 15_000);
    await assert.rejects(request("DOMAIN_ASSESSMENT", "optional_recovery", { discretionary: true }), { failureCode: "COGNITIVE_PROTECTED_HEADROOM" });
    const recovery = client.traces.at(-1);
    assert.equal(recovery.parameters.timeoutSource, "PROTECTED_REVIEW_TIME");
    assert.equal(recovery.parameters.timeoutMs, 14_000);
    assert.equal(recovery.routeAttempt, 0);

    for (const [step, role, timeoutMs] of [
      ["RESCAN", "DOMAIN_ASSESSMENT", 20_000], ["RECHECK", "VERIFICATION", 34_000], ["ADJUDICATION", "ADJUDICATION", 53_000]
    ]) {
      budget.beginClaimReviewStep(2, step);
      const { trace } = await request(role, step.toLowerCase(), { plannedClaimReview: true, discretionary: true });
      assert.equal(trace.parameters.timeoutSource, "PROTECTED_REVIEW_TIME");
      assert.equal(trace.parameters.timeoutMs, timeoutMs);
    }

    now = 130_000;
    budget.beginClaimReviewStep(1, "PRIMARY");
    const last = await request("VERIFICATION", "last_claim", { useProtectedHeadroom: true });
    assert.equal(last.trace.parameters.timeoutSource, "PROTECTED_REVIEW_TIME");
    assert.equal(last.trace.parameters.timeoutMs, 15_000);
    now = 145_000;
    budget.releaseProtectedHeadroom();
    const synthesis = await request("SYNTHESIS", "synthesis");
    assert.notEqual(synthesis.trace.parameters.timeoutSource, "PROTECTED_REVIEW_TIME");
    assert.equal(budget.view().executionAllowances.additionalAttempts, 2);
    assert.equal(budget.view().inFlightTokens, 0);
  });
}

test("the active adjudication clock limits intervening dispute work and still governs the last adjudication", () => {
  let now = 0;
  const budget = new ModelBudget({ now: () => now, maxMs: 300_000, maxMsByStage: { ADJUDICATION: 90_000 }, protectedReviewClaims: 2 });
  const size = { estimatedInputTokens: 10, reservedOutputTokens: 10 };
  budget.beginClaimReviewStep(2, "ADJUDICATION");
  const settle = budget.reserve("ADJUDICATION", size);
  assert.equal(budget.attemptDeadline("ADJUDICATION", PROVIDER_TIMEOUT_MS).timeoutMs, 20_000);
  now = 19_000;
  settle({ totalTokens: 10 });
  budget.beginClaimReviewStep(1, "PRIMARY");
  const primary = budget.attemptDeadline("VERIFICATION", PROVIDER_TIMEOUT_MS);
  assert.equal(primary.source, "PROTECTED_REVIEW_TIME");
  assert.equal(primary.timeoutMs, 16_000);
  now = 35_000;
  assert.throws(() => budget.reserve("VERIFICATION", size), { failureCode: "COGNITIVE_PROTECTED_HEADROOM" });
  budget.beginClaimReviewStep(1, "ADJUDICATION");
  const last = budget.attemptDeadline("ADJUDICATION", PROVIDER_TIMEOUT_MS);
  assert.equal(last.source, "STAGE_BUDGET");
  assert.equal(last.at, 90_000);
});

test("outbound prompts and trace hashes are screened separately for each attempt", async () => {
  const policy = candidatePolicy(credentials);
  const routes = policy.candidates("SOLUTION_UNDERSTANDING");
  const prompt = "Review fictional-contact@example.invalid against the submitted facts.";
  const sent = [];
  const client = new StructuredModelClient({ policy, transport: async (request) => {
    sent.push(request.prompt);
    if (sent.length === 1) return { responseModel: request.profile.model, value: {} };
    if (sent.length === 2) throw Object.assign(new Error("Provider request timed out"), { statusCode: 504 });
    return { responseModel: request.profile.model, value: { ok: true } };
  } });
  const response = await client.generate({ profile: routes[0], fallbackProfiles: routes.slice(1), prompt, schemaName: "screened", schema, packetHash: "source-hash", promptVersion: "screened/1" });
  assert.equal(response.value.ok, true);
  assert.equal(sent.length, 3);
  assert.ok(sent.every((item) => item.includes("[REDACTED_EMAIL]") && !item.includes("example.invalid")));
  assert.equal(new Set(client.traces.map((item) => item.requestHash)).size, 3);
});

test("offline route sizing matches the exact screened UTF-8 body used by transport, including repair", async (t) => {
  const policy = candidatePolicy(credentials);
  const profile = policy.choose("VERIFICATION");
  const input = { profile, prompt: "Review résumé for fiction@example.invalid", schemaName: "result", schema, packetHash: "hash", promptVersion: "1" };
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    sent.push(options.body);
    return Response.json({ model: profile.model, output_text: sent.length === 1 ? "{" : '{"ok":true}', usage: { total_tokens: 12 } });
  });
  const client = new StructuredModelClient({ policy });
  await client.generate(input);
  assert.equal(sent.length, 2);
  for (const [index, body] of sent.entries()) {
    const planned = renderProviderAttempt({ ...input, repair: index > 0 });
    assert.equal(planned.body, body);
    assert.equal(client.traces[index].requestSize.serializedBytes, Buffer.byteLength(body));
    assert.match(body, /REDACTED_EMAIL/);
  }
  assert.ok(client.traces[1].requestSize.estimatedInputTokens > client.traces[0].requestSize.estimatedInputTokens);
  assert.equal(client.traces[0].failureCode, "STRUCTURED_OUTPUT_INVALID");
  assert.equal(client.budget.view().reportedTokens, 24);
});

test("budget holds rendered tokens across concurrent requests and releases them when usage settles", async () => {
  const policy = candidatePolicy(credentials);
  const profile = policy.choose("VERIFICATION");
  const input = { profile, prompt: "safe packet", schemaName: "result", schema, packetHash: "hash", promptVersion: "1" };
  const { estimatedInputTokens, reservedOutputTokens } = renderProviderAttempt(input).size;
  const fullReservation = estimatedInputTokens + reservedOutputTokens;
  const budget = new ModelBudget({ maxTokens: fullReservation * 2 - 1, maxTokensByStage: { VERIFICATION: fullReservation * 2 - 1 } });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const client = new StructuredModelClient({ policy, budget, transport: async () => {
    calls += 1;
    await gate;
    return { responseModel: profile.model, value: { ok: true }, usage: { totalTokens: 1 } };
  } });
  const pending = client.generate(input);
  try {
    assert.equal(budget.view().inFlightTokens, fullReservation);
    await assert.rejects(client.generate(input), /budget cannot safely reserve the rendered request/);
    assert.equal(calls, 1);
  } finally { release(); await pending; }
  assert.equal(budget.view().inFlightTokens, 0);
  await client.generate(input);
  assert.equal(budget.view().tokens, 2);
  assert.equal(calls, 2);
});

test("repair and fallback share an additional-attempt cap without blocking a later primary", async () => {
  const policy = candidatePolicy(credentials);
  const [profile, ...fallbackProfiles] = policy.candidates("DOMAIN_ASSESSMENT");
  const calls = [];
  const budget = new ModelBudget({ maxAdditionalAttempts: 1 });
  const client = new StructuredModelClient({ policy, budget, transport: async (request) => {
    calls.push([request.routeAttempt, request.retry]);
    if (calls.length === 2) throw Object.assign(new Error("Synthetic provider unavailable"), { statusCode: 503 });
    return { responseModel: request.profile.model, value: calls.length === 1 ? {} : { ok: true }, usage: { totalTokens: 1 } };
  } });
  const input = { profile, fallbackProfiles, prompt: "safe packet", schemaName: "result", schema, packetHash: "hash", promptVersion: "1" };
  await assert.rejects(client.generate(input), { failureCode: "COGNITIVE_RETRY_ALLOWANCE_EXHAUSTED" });
  assert.equal(client.traces.length, 2, "locally denied fallback did not attempt transport");
  assert.deepEqual(calls, [[0, 0], [0, 1]]);
  assert.equal(budget.view().executionAllowances.additionalAttempts, 1);
  assert.equal((await client.generate(input)).value.ok, true);
});

test("independent review holds survive in-flight work and cannot be spent on retries", () => {
  const size = (tokens) => ({ estimatedInputTokens: tokens, reservedOutputTokens: 0 });
  const budget = new ModelBudget({ maxCalls: 5, maxTokens: 300, maxCallsByStage: { VERIFICATION: 2 },
    protectedHeadroomByStage: { VERIFICATION: { calls: 2, tokens: 120 }, ADJUDICATION: { calls: 1, tokens: 60 } } });
  const domain = budget.reserve("DOMAIN_ASSESSMENT", size(110));
  assert.throws(() => budget.reserve("DOMAIN_ASSESSMENT", size(11)), { failureCode: "COGNITIVE_PROTECTED_HEADROOM" });
  assert.throws(() => budget.reserve("VERIFICATION", size(1), { useProtectedHeadroom: true, additionalAttempt: true }), { failureCode: "COGNITIVE_PROTECTED_HEADROOM" });
  const primary = { useProtectedHeadroom: true };
  const first = budget.reserve("VERIFICATION", size(60), primary);
  const second = budget.reserve("VERIFICATION", size(60), primary);
  second({ totalTokens: 65 });
  first({ totalTokens: 55 });
  assert.deepEqual(budget.view().executionAllowances.remainingProtectedHeadroom, { VERIFICATION: { calls: 0, tokens: 0 }, ADJUDICATION: { calls: 1, tokens: 60 } });
  domain({ totalTokens: 110 });
  budget.reserve("DOMAIN_ASSESSMENT", size(10))({ totalTokens: 10 });
  assert.throws(() => budget.reserve("DOMAIN_ASSESSMENT", size(1)), { failureCode: "COGNITIVE_PROTECTED_HEADROOM" });
  budget.reserve("ADJUDICATION", size(60), primary)({ totalTokens: 60 });
  assert.equal(budget.view().tokens, 300);
  assert.equal(budget.view().calls, 5);
});

test("remaining run time aborts response-body readout without a fallback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1000; let calls = 0; let readingBody;
  const bodyStarted = new Promise((resolve) => { readingBody = resolve; });
  const policy = candidatePolicy(credentials);
  const [profile, ...fallbackProfiles] = policy.candidates("VERIFICATION");
  const budget = new ModelBudget({ now: () => now, maxMs: 40, maxMsByStage: { VERIFICATION: 50 } });
  const client = new StructuredModelClient({ policy, budget });
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    calls += 1;
    return { ok: true, json: () => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      readingBody();
    }) };
  });
  now += 15;
  const pending = assert.rejects(client.generate({ profile, fallbackProfiles, prompt: "safe packet", schemaName: "result", schema }), /Model-time budget exhausted/);
  await bodyStarted;
  now += 25; t.mock.timers.tick(25);
  await pending;
  assert.equal(calls, 1);
  assert.equal(client.traces[0].failureCode, "COGNITIVE_BUDGET_EXHAUSTED");
  assert.equal(client.traces[0].parameters.timeoutSource, "RUN_BUDGET");
  assert.equal(client.traces[0].parameters.timeoutMs, 25);
  assert.equal(budget.view().inFlightTokens, 0);
  assert.equal(budget.view().unknownUsageAttempts, 1);
});

test("stage deadline rejects a late response, charges reported usage and keeps other stages available", async () => {
  let now = 0;
  const policy = candidatePolicy(credentials);
  const [profile, ...fallbackProfiles] = policy.candidates("VERIFICATION");
  const budget = new ModelBudget({ now: () => now, maxMs: 200, maxMsByStage: { VERIFICATION: 40 } });
  const calls = [];
  const client = new StructuredModelClient({ policy, budget, transport: async ({ profile }) => {
    calls.push(profile.role);
    if (calls.length === 1) now = 40; // Simulate a stale success before the timer callback is dispatched.
    return { value: { ok: true }, responseModel: profile.model, usage: { totalTokens: 7 } };
  } });
  const request = { profile, fallbackProfiles, prompt: "safe packet", schemaName: "result", schema };
  await assert.rejects(client.generate(request), /Model-time budget exhausted for VERIFICATION/);
  await assert.rejects(client.generate(request), /Model-time budget exhausted for VERIFICATION/);
  const success = await client.generate({ ...request, profile: policy.choose("ADJUDICATION"), fallbackProfiles: [] });
  assert.deepEqual(calls, ["VERIFICATION", "ADJUDICATION"]);
  assert.equal(client.traces[0].parameters.timeoutSource, "STAGE_BUDGET");
  assert.equal(client.traces[0].usage.totalTokens, 7);
  assert.equal(budget.view().reportedTokens, 14);
  assert.equal(success.value.ok, true);
});

test("an attempt-specific timeout can use a planned fallback within the run budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const policy = candidatePolicy(credentials);
  const [profile, ...fallbackProfiles] = policy.candidates("VERIFICATION");
  const budget = new ModelBudget({ now: () => now, maxMs: 200 });
  const client = new StructuredModelClient({ policy, budget, transport: ({ profile, routeAttempt, signal }) => {
    if (routeAttempt === 0) return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return { value: { ok: true }, responseModel: profile.model, usage: { totalTokens: 1 } };
  } });
  const pending = client.generate({ profile, fallbackProfiles, prompt: "safe packet", schemaName: "result", schema, attemptTimeoutMs: 10 });
  now += 10; t.mock.timers.tick(10);
  const result = await pending;
  assert.equal(result.profile.id, fallbackProfiles[0].id);
  assert.equal(client.traces[0].failureCode, "PROVIDER_TIMEOUT");
  assert.ok(client.traces.every(({ parameters }) => parameters.timeoutMs === 10 && parameters.timeoutSource === "PLANNED_ATTEMPT"));
});

test("planned rendered requests reject route, model, body, size and timeout drift before the affected transport", async () => {
  const policy = candidatePolicy({ ...credentials, COGNITIVE_PROVIDER_PROFILE: "OPENAI_ANTHROPIC_GOOGLE", ANTHROPIC_API_KEY: "[redacted]]", GEMINI_API_KEY: "[redacted]]" });
  const profiles = policy.candidates("DOMAIN_ASSESSMENT");
  const [profile, ...fallbackProfiles] = profiles;
  const input = { profile, fallbackProfiles, prompt: "safe packet", schemaName: "result", schema };
  const describe = (profile, repair) => describeRenderedAttempt(renderProviderAttempt({ ...input, profile, repair }));
  const plannedAttempts = profiles.map((route) => ({ profileId: route.id, provider: route.provider, model: route.model, normal: describe(route, false), repair: describe(route, true) }));
  const drift = structuredClone(plannedAttempts);
  drift[1].normal.estimatedInputTokens -= 1;
  const repairDrift = structuredClone(plannedAttempts);
  repairDrift[0].repair = repairDrift[0].normal;
  const changedFallbackModel = { ...fallbackProfiles[0], model: "different-fixture-model" };
  assert.equal(describe(changedFallbackModel, false).bodyHash, plannedAttempts[1].normal.bodyHash, "Google selects the model outside the JSON body");
  for (const [overrides, expectedCalls] of [
    [{ plannedAttempts }, 3], [{ plannedAttempts, prompt: "changed packet" }, 0], [{ plannedAttempts, attemptTimeoutMs: 30000 }, 0],
    [{ plannedAttempts: [...plannedAttempts].reverse() }, 0], [{ plannedAttempts, fallbackProfiles: [changedFallbackModel] }, 0],
    [{ plannedAttempts: repairDrift }, 1], [{ plannedAttempts: drift }, 2]
  ]) {
    const calls = [];
    const client = new StructuredModelClient({ policy, transport: ({ profile, routeAttempt, retry }) => {
      calls.push([routeAttempt, retry]);
      if (routeAttempt === 0 && retry > 0) throw Object.assign(new Error("Synthetic provider unavailable"), { statusCode: 503 });
      return { value: routeAttempt === 0 ? {} : { ok: true }, responseModel: profile.model, usage: { totalTokens: 1 } };
    } });
    const pending = client.generate({ ...input, ...overrides });
    if (expectedCalls === 3) assert.equal((await pending).value.ok, true);
    else await assert.rejects(pending, { failureCode: "EXECUTION_PLAN_ATTEMPT_MISMATCH" });
    assert.deepEqual(calls, [[0, 0], [0, 1], [1, 0]].slice(0, expectedCalls));
    assert.equal(client.budget.view().calls, expectedCalls);
  }
});

test("every adapter distinguishes invalid requests, incomplete output and timeout in safe traces", async (t) => {
  const env = { ...credentials, ANTHROPIC_API_KEY: "synthetic-adapter-only", GOOGLE_API_KEY: "synthetic-adapter-only" };
  const policies = [candidatePolicy(env), candidatePolicy({ ...env, COGNITIVE_PROVIDER_PROFILE: "OPENAI_ANTHROPIC_GOOGLE" })];
  const incomplete = {
    RESPONSES: (model) => ({ model, status: "incomplete", usage: { total_tokens: 12 } }),
    CHAT_COMPLETIONS: (model) => ({ model, choices: [{ finish_reason: "length" }], usage: { total_tokens: 12 } }),
    MESSAGES: (model) => ({ model, stop_reason: "max_tokens", usage: { input_tokens: 4, output_tokens: 8 } }),
    GENERATE_CONTENT: (model) => ({ modelVersion: `models/${model}`, candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: { totalTokenCount: 12 } })
  };
  let outcomes;
  const fetch = t.mock.method(globalThis, "fetch", async () => outcomes.shift()());
  for (const provider of COGNITIVE_PROVIDERS) {
    const policy = policies.find(({ profiles }) => profiles.some((profile) => profile.provider === provider));
    const profile = policy.profiles.find((route) => route.provider === provider);
    const protocol = providerAdapter(provider).protocol;
    const responseModel = `${profile.model}-fixture-revision`;
    const zeroUsage = protocol === "GENERATE_CONTENT" ? { usageMetadata: { totalTokenCount: 0 } }
      : protocol === "MESSAGES" ? { usage: { input_tokens: 0, output_tokens: 0 } } : { usage: { total_tokens: 0 } };
    outcomes = [
      () => Response.json({ ...zeroUsage, error: { message: "opaque-provider-detail" } }, { status: 400 }),
      () => Response.json(incomplete[protocol](responseModel)),
      () => { throw new DOMException("opaque-timeout-detail", "TimeoutError"); },
      () => Response.json(incomplete[protocol]("opaque-unexpected-model"))
    ];
    const input = { profile, prompt: "opaque-fixture-prompt", schemaName: "result", schema, packetHash: "hash", promptVersion: "1" };
    const client = new StructuredModelClient({ policy });
    for (let index = 0; index < 3; index += 1) await assert.rejects(client.generate(input));
    await assert.rejects(client.generate(input), (error) => error.responseModel === null);
    assert.deepEqual(client.traces.map((trace) => [trace.failureCode, trace.responseModel, trace.usage?.totalTokens ?? null]), [
      ["PROVIDER_INVALID_REQUEST", null, 0], ["PROVIDER_OUTPUT_INCOMPLETE", responseModel, 12], ["PROVIDER_TIMEOUT", null, null],
      ["PROVIDER_OUTPUT_INCOMPLETE", null, 12]
    ], provider);
    for (const trace of client.traces) {
      assert.equal(trace.status, "FAILED");
      assert.equal(trace.configuredModel, profile.model);
      assert.equal(trace.parameters.effort, profile.effort);
      assert.equal(trace.parameters.maxOutputTokens, profile.maxOutputTokens);
      assert.ok(trace.parameters.timeoutMs > 0 && trace.parameters.timeoutMs <= PROVIDER_TIMEOUT_MS);
      assert.ok(trace.latencyMs >= 0);
      assert.equal(trace.outputHash, null);
    }
    assert.doesNotMatch(JSON.stringify(client.traces), /opaque-|synthetic-adapter-only/);
    assert.equal(client.budget.view().reportedTokens, 24);
    assert.equal(client.budget.view().unknownUsageAttempts, 1);
    const { estimatedInputTokens, reservedOutputTokens } = client.traces[2].requestSize;
    assert.equal(client.budget.view().estimatedTokensCharged, estimatedInputTokens + reservedOutputTokens);
    assert.equal(client.budget.view().inFlightTokens, 0);
  }
  assert.equal(fetch.mock.callCount(), COGNITIVE_PROVIDERS.length * 4);
});

test("the canonical provider catalog contains the registered text-only adapters", () => {
  assert.deepEqual([...COGNITIVE_PROVIDERS].sort(), ["ANTHROPIC", "GOOGLE", "MOONSHOT", "OPENAI", "XAI"]);
  assert.ok(COGNITIVE_PROVIDERS.every((provider) => providerAdapter(provider).capabilities.imageInput === false));
  assert.throws(() => providerAdapter("LEGACY_PROVIDER"), /unsupported cognitive provider/i);
});

test("Anthropic Messages preserves structural requirements and uses native credentials", () => {
  const profile = { provider: "ANTHROPIC", model: "claude-sonnet-5-5", effort: "high", maxOutputTokens: 8000 };
  const canonical = { ...schema, properties: { ok: { type: ["string", "null"], maxLength: 80 } } };
  const request = serializeProviderRequest(profile, "safe packet", "result", canonical);
  assert.equal(request.url, "https://api.anthropic.com/v1/messages");
  assert.deepEqual(providerHeaders(profile.provider, "test"), { "Content-Type": "application/json", "x-api-key": "test", "anthropic-version": "2023-06-01" });
  assert.equal(request.body.output_config.effort, "high");
  assert.deepEqual(request.body.output_config.format.schema.properties.ok, { anyOf: [{ type: "string" }, { type: "null" }] });
  assert.deepEqual(normalizeProviderResponse(profile.provider, {
    model: profile.model, stop_reason: "end_turn", content: [{ type: "thinking", thinking: "Hidden" }, { type: "text", text: '{"ok":"yes"}' }], usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 4 }
  }), { responseModel: profile.model, text: '{"ok":"yes"}', usage: { inputTokens: 6, outputTokens: 3, totalTokens: 9 } });
  assert.throws(() => normalizeProviderResponse(profile.provider, { stop_reason: "max_tokens" }), /incomplete/);
  assert.throws(() => normalizeProviderResponse(profile.provider, { stop_reason: "refusal" }), { refusal: true });
});

test("Gemini GenerateContent requests structured results and excludes thought content", () => {
  const profile = { provider: "GOOGLE", model: "gemini-4-neon", effort: "high", maxOutputTokens: 8000 };
  const request = serializeProviderRequest(profile, "safe packet", "result", schema);
  assert.equal(request.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent");
  assert.deepEqual(providerHeaders(profile.provider, "test"), { "Content-Type": "application/json", "x-goog-api-key": "test" });
  assert.equal(request.body.generationConfig.responseJsonSchema, schema);
  assert.equal(request.body.generationConfig.thinkingConfig.thinkingLevel, "HIGH");
  assert.deepEqual(normalizeProviderResponse(profile.provider, {
    modelVersion: "models/gemini-4-neon", candidates: [{ finishReason: "STOP", content: { parts: [{ thought: true, text: "Hidden" }, { text: '{"ok":true}' }] } }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 4, totalTokenCount: 9 }
  }), { text: '{"ok":true}', responseModel: profile.model, usage: { inputTokens: 2, outputTokens: 7, totalTokens: 9 } });
  assert.throws(() => normalizeProviderResponse(profile.provider, { candidates: [{ finishReason: "MAX_TOKENS" }] }), /incomplete/);
  assert.throws(() => normalizeProviderResponse(profile.provider, { promptFeedback: { blockReason: "SAFETY" } }), { refusal: true });
});

test("role routing is deterministic and model identities are server-configurable", () => {
  const policy = candidatePolicy({
    ...credentials,
    WORKHORSE_PROVIDER: "OPENAI", WORKHORSE_MODEL: "openai-workhorse",
    WORKHORSE_FALLBACK_PROVIDER: "MOONSHOT", WORKHORSE_FALLBACK_MODEL: "moonshot-workhorse",
    REASONER_PROVIDER: "XAI", REASONER_MODEL: "xai-reasoner",
    REASONER_FALLBACK_PROVIDER: "OPENAI", REASONER_FALLBACK_MODEL: "openai-reasoner",
    QUALITY_CHECKER_PROVIDER: "MOONSHOT", QUALITY_CHECKER_MODEL: "moonshot-quality",
    QUALITY_CHECKER_FALLBACK_PROVIDER: "OPENAI", QUALITY_CHECKER_FALLBACK_MODEL: "openai-quality"
  });
  assert.deepEqual([
    policy.choose("ROUTING"),
    policy.choose("DOMAIN_ASSESSMENT"),
    policy.choose("SOLUTION_UNDERSTANDING"),
    policy.choose("SYNTHESIS"),
    policy.choose("VERIFICATION"),
    policy.choose("FACT_CHECK")
  ].map((profile) => [profile.operationalRole, profile.provider, profile.model]), [
    ["WORKHORSE", "OPENAI", "openai-workhorse"],
    ["WORKHORSE", "OPENAI", "openai-workhorse"],
    ["REASONER", "XAI", "xai-reasoner"],
    ["REASONER", "XAI", "xai-reasoner"],
    ["QUALITY_CHECKER", "MOONSHOT", "moonshot-quality"],
    ["QUALITY_CHECKER", "MOONSHOT", "moonshot-quality"]
  ]);
  assert.equal(policy.choose("VERIFICATION", { excludeProviders: ["MOONSHOT"] }).model, "openai-quality");
  assert.ok(policy.candidates("VERIFICATION", { excludeProviders: ["MOONSHOT"] }).every((profile) => profile.provider !== "MOONSHOT"));
  assert.throws(() => modelPolicy({ ...credentials, WORKHORSE_PROVIDER: "OPENAI" }), /configured together/i);
  const slots = publicModelRoleSlots(policy);
  assert.equal(slots.length, 6);
  assert.deepEqual(slots.find((slot) => slot.operationalRole === "WORKHORSE" && slot.routePriority === "PRIMARY").stages, ["DOMAIN_ASSESSMENT", "RETRIEVAL_PLANNING", "ROUTING"]);
  assert.deepEqual(slots.find((slot) => slot.operationalRole === "REASONER" && slot.routePriority === "PRIMARY").stages, ["ADJUDICATION", "SOLUTION_UNDERSTANDING", "SYNTHESIS"]);
  assert.deepEqual(slots.find((slot) => slot.operationalRole === "QUALITY_CHECKER" && slot.routePriority === "PRIMARY").stages, ["FACT_CHECK", "VERIFICATION"]);
});

test("acquisition and governance execution use the same configured role contract", () => {
  const assistance = acquisitionAssistancePolicy(credentials);
  assert.equal(assistance.choose("RETRIEVAL_PLANNING").operationalRole, "WORKHORSE");
  assert.equal(assistance.choose("SOLUTION_UNDERSTANDING").operationalRole, "REASONER");
  const governance = modelPolicy(credentials);
  assert.equal(governance.choose("SOLUTION_UNDERSTANDING").id, assistance.choose("SOLUTION_UNDERSTANDING").id);
  assert.deepEqual(requiredGovernanceProviders(governance).sort(), ["MOONSHOT", "OPENAI", "XAI"]);
});

test("the proposed profile uses three independent providers without legacy credentials", () => {
  const env = { COGNITIVE_PROVIDER_PROFILE: "OPENAI_ANTHROPIC_GOOGLE", OPENAI_API_KEY: "test", ANTHROPIC_API_KEY: "test", GEMINI_API_KEY: "test" };
  const policy = modelPolicy(env);
  assert.deepEqual(requiredGovernanceProviders(policy).sort(), ["ANTHROPIC", "GOOGLE", "OPENAI"]);
  assert.equal(modelPolicyReadiness(policy).status, "READY");
  assert.deepEqual(validateGovernanceRouteTopology(policy).claimFlow, { workhorse: "ANTHROPIC", verifier: "GOOGLE", adjudicator: "OPENAI" });
  assert.deepEqual(policy.candidates("DOMAIN_ASSESSMENT").map((route) => route.model), ["claude-sonnet-5-5", "gemini-4-neon"]);
  assert.deepEqual(policy.candidates("SOLUTION_UNDERSTANDING").map((route) => route.model), ["gpt-6.2-sol", "claude-sonnet-5-5"]);
  assert.equal(policy.choose("VERIFICATION", { excludeProviders: ["GOOGLE"] }).model, "gpt-6.1-terra");
  assert.equal(policy.choose("ADJUDICATION", { excludeProviders: ["GOOGLE", "OPENAI"] }).model, "claude-sonnet-5-5");
  assert.throws(() => policy.choose("VERIFICATION", { excludeProviders: ["GOOGLE", "OPENAI"] }), /independent route/);
  assert.equal(modelPolicyReadiness(modelPolicy({ ...env, GEMINI_API_KEY: "" })).status, "CONFIGURATION_REQUIRED");
  assert.throws(() => modelPolicy({ COGNITIVE_PROVIDER_PROFILE: "unrecognized" }), /Unsupported COGNITIVE_PROVIDER_PROFILE/);
});

test("runtime readiness depends on credentials and an independent three-provider topology", () => {
  const configured = modelPolicy(credentials);
  assert.deepEqual(modelPolicyReadiness(configured), {
    status: "READY",
    issueCodes: [],
    credentials: { requiredProviderCount: 3, configuredProviderCount: 3 },
    roleSlots: { requiredSlotCount: 6, configuredSlotCount: 6 },
    topologyStatus: "VALID"
  });
  assert.equal(modelPolicy({ ...credentials, NODE_ENV: "development" }).choose("VERIFICATION").id, configured.choose("VERIFICATION").id);
  assert.deepEqual(modelPolicyReadiness(modelPolicy({})), {
    status: "CONFIGURATION_REQUIRED",
    issueCodes: ["MODEL_CREDENTIALS_MISSING"],
    credentials: { requiredProviderCount: 3, configuredProviderCount: 0 },
    roleSlots: { requiredSlotCount: 6, configuredSlotCount: 6 },
    topologyStatus: "NOT_EVALUATED"
  });
});

test("provider execution falls back in route order and reports the actual model used", async () => {
  const policy = candidatePolicy(credentials);
  const profiles = policy.candidates("VERIFICATION");
  const calls = [];
  const client = new StructuredModelClient({
    policy,
    transport: async ({ profile, routeAttempt }) => {
      calls.push([profile.provider, routeAttempt]);
      if (routeAttempt === 0) throw Object.assign(new Error("primary timed out"), { name: "TimeoutError" });
      return { value: { ok: true }, responseModel: profile.model, usage: { totalTokens: 1 } };
    }
  });
  const result = await client.generate({ profile: profiles[0], fallbackProfiles: profiles.slice(1), prompt: "safe packet", schemaName: "result", schema, packetHash: "hash", promptVersion: "1" });
  assert.equal(result.profile.id, profiles[1].id);
  assert.deepEqual(calls, [[profiles[0].provider, 0], [profiles[1].provider, 1]]);
  assert.deepEqual(client.traces.map((trace) => [trace.status, trace.routeAttempt, trace.routePriority]), [["FAILED", 0, "PRIMARY"], ["COMPLETED", 1, "FALLBACK"]]);
});

test("role topology requires independent verification and a third-provider adjudicator", () => {
  const valid = validateGovernanceRouteTopology(candidatePolicy(credentials));
  assert.deepEqual(valid.claimFlow, { workhorse: "MOONSHOT", verifier: "OPENAI", adjudicator: "XAI" });
  assert.notEqual(valid.solutionFlow.reasoner, valid.solutionFlow.verifier);
  assert.notEqual(valid.publicationFlow.reasoner, valid.publicationFlow.qualityChecker);
  const policy = candidatePolicy(credentials);
  const assessor = policy.choose("DOMAIN_ASSESSMENT");
  const verifier = policy.choose("VERIFICATION", { excludeProviders: [assessor.provider] });
  assert.ok(policy.candidates("ADJUDICATION", { excludeProviders: [assessor.provider, verifier.provider] }).every((profile) => ![assessor.provider, verifier.provider].includes(profile.provider)));

  const twoProviderPolicy = candidatePolicy({
    ...credentials,
    WORKHORSE_PROVIDER: "OPENAI", WORKHORSE_MODEL: "workhorse",
    WORKHORSE_FALLBACK_PROVIDER: "XAI", WORKHORSE_FALLBACK_MODEL: "workhorse-fallback",
    REASONER_PROVIDER: "OPENAI", REASONER_MODEL: "reasoner",
    REASONER_FALLBACK_PROVIDER: "XAI", REASONER_FALLBACK_MODEL: "reasoner-fallback",
    QUALITY_CHECKER_PROVIDER: "XAI", QUALITY_CHECKER_MODEL: "quality",
    QUALITY_CHECKER_FALLBACK_PROVIDER: "OPENAI", QUALITY_CHECKER_FALLBACK_MODEL: "quality-fallback"
  });
  assert.throws(() => validateGovernanceRouteTopology(twoProviderPolicy), /independent route for ADJUDICATION/i);
  assert.throws(() => requiredGovernanceProviders(twoProviderPolicy), /independent route for ADJUDICATION/i);
});

test("both presets serialize the real schemas on every configured primary and fallback slot", () => {
  const stageSchemas = {
    ROUTING: [ROUTING_SCHEMA, DOMAIN_GAP_RETRIEVAL_SCHEMA], RETRIEVAL_PLANNING: [INTAKE_RETRIEVAL_PLANNER_SCHEMA],
    SOLUTION_UNDERSTANDING: [SOLUTION_MODEL_SCHEMA, DISCOVERY_RECHECK_SCHEMA], DOMAIN_ASSESSMENT: [DOMAIN_CLAIMS_SCHEMA],
    VERIFICATION: [VERIFICATION_SCHEMA, SOLUTION_FACT_VERIFICATION_SCHEMA], ADJUDICATION: [VERIFICATION_SCHEMA],
    SYNTHESIS: [SYNTHESIS_SCHEMA], FACT_CHECK: [FACT_CHECK_SCHEMA]
  };
  for (const preset of ["LEGACY", "OPENAI_ANTHROPIC_GOOGLE"]) {
    const { profiles } = modelPolicy({ COGNITIVE_PROVIDER_PROFILE: preset });
    assert.equal(profiles.length, Object.keys(stageSchemas).length * 2);
    for (const profile of profiles) for (const canonical of stageSchemas[profile.stage]) {
      const request = renderProviderAttempt({ profile, prompt: "Safe synthetic packet", schemaName: "result", schema: canonical });
      const body = JSON.parse(request.body);
      const protocol = providerAdapter(profile.provider).protocol;
      if (protocol === "GENERATE_CONTENT") {
        assert.ok(request.url.endsWith(`/${encodeURIComponent(profile.model)}:generateContent`));
        assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: profile.effort.toUpperCase(), includeThoughts: false });
        assert.equal(body.generationConfig.responseMimeType, "application/json");
        assert.deepEqual(body.generationConfig.responseJsonSchema, canonical);
      } else {
        assert.equal(body.model, profile.model);
        if (protocol === "MESSAGES") {
          assert.deepEqual(body.thinking, { type: "adaptive" });
          assert.equal(body.output_config.effort, profile.effort);
          assert.equal(body.output_config.format.type, "json_schema");
          assert.deepEqual(body.output_config.format.schema.required, canonical.required);
        } else {
          const format = protocol === "RESPONSES" ? body.text.format : body.response_format.json_schema;
          assert.equal(protocol === "RESPONSES" ? body.reasoning.effort : body.reasoning_effort, profile.effort);
          assert.equal(format.strict, true);
          assert.deepEqual(format.schema, canonical);
        }
      }
      assert.equal(body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens ?? body.generationConfig?.maxOutputTokens, profile.maxOutputTokens);
      assert.ok(!request.body.includes('"temperature":'));
      assert.equal(request.size.serializedBytes, Buffer.byteLength(request.body));
      assert.equal(request.size.reservedOutputTokens, profile.maxOutputTokens);
    }
  }
});

test("provider adapters translate one canonical schema without changing it", () => {
  const policy = candidatePolicy(credentials);
  const openai = serializeProviderRequest(policy.choose("VERIFICATION"), "safe packet", "result", schema);
  const xai = serializeProviderRequest(policy.choose("ADJUDICATION", { excludeProviders: ["MOONSHOT"] }), "safe packet", "result", schema);
  const moonshot = serializeProviderRequest(policy.choose("SOLUTION_UNDERSTANDING"), "safe packet", "result", schema);

  for (const request of [openai, xai]) {
    assert.equal(request.body.store, false);
    assert.strictEqual(request.body.text.format.schema, schema);
    assert.deepEqual(request.body.input[0].content, [{ type: "input_text", text: "safe packet" }]);
  }
  assert.strictEqual(moonshot.body.response_format.json_schema.schema, schema);
  assert.equal(moonshot.body.messages[0].content, "safe packet");
  assert.equal(moonshot.body.max_completion_tokens, policy.choose("SOLUTION_UNDERSTANDING").maxOutputTokens);
});

test("media bytes fail closed before adapters or custom transports can receive them", async () => {
  const policy = candidatePolicy(credentials);
  const profile = policy.choose("VERIFICATION");
  const media = [{ mimeType: "image/png", data: "AA==" }];
  assert.throws(() => serializeProviderRequest(profile, "safe packet", "result", schema, media), /cannot contain media/i);

  let transportCalled = false;
  const client = new StructuredModelClient({
    policy,
    transport: async () => { transportCalled = true; throw new Error("must not be called"); }
  });
  await assert.rejects(client.generate({ profile, prompt: "safe packet", schemaName: "result", schema, packetHash: "hash", promptVersion: "1", media }), /cannot contain media/i);
  assert.equal(transportCalled, false);
  assert.equal(client.traces.length, 0);
});

test("provider response shapes normalize to the same usage contract", () => {
  const responsesBody = {
    status: "completed", model: "approved-model", output_text: "{\"ok\":true}",
    usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 }
  };
  const chatBody = {
    model: "approved-model", choices: [{ finish_reason: "stop", message: { content: "{\"ok\":true}" } }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
  };
  assert.deepEqual(normalizeProviderResponse("OPENAI", responsesBody).usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 });
  assert.deepEqual(normalizeProviderResponse("XAI", responsesBody).usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 });
  assert.deepEqual(normalizeProviderResponse("MOONSHOT", chatBody).usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 });
  assert.throws(() => normalizeProviderResponse("MOONSHOT", { ...chatBody, choices: [{ finish_reason: "length", message: { content: "{" } }] }), /incomplete structured output/i);
});

test("OpenAI and Moonshot trace reasoning counts without charging them twice", async (t) => {
  const policy = candidatePolicy(credentials);
  const cases = [
    { name: "complete with breakdown", input: 100, generated: 31, total: 131, reasoning: 24,
      expected: { inputTokens: 100, outputTokens: 31, totalTokens: 131, reasoningTokens: 24, visibleOutputTokens: 7 } },
    { name: "incomplete with reasoning only", input: 59, generated: 36, reasoning: 36, incomplete: true,
      expected: { inputTokens: 59, outputTokens: 36, totalTokens: 95, reasoningTokens: 36, visibleOutputTokens: 0 } },
    { name: "explicit zero reasoning", input: 24, generated: 9, total: 33, reasoning: 0,
      expected: { inputTokens: 24, outputTokens: 9, totalTokens: 33, reasoningTokens: 0, visibleOutputTokens: 9 } },
    { name: "aggregate only", input: 15, generated: 8, total: 23,
      expected: { inputTokens: 15, outputTokens: 8, totalTokens: 23 } },
    { name: "inconsistent reasoning detail", input: 15, generated: 8, total: 23, reasoning: 9,
      expected: { inputTokens: 15, outputTokens: 8, totalTokens: 23 } },
    { name: "incomplete with missing generation", input: 59, reasoning: 36, incomplete: true,
      expected: { inputTokens: 59, outputTokens: null, totalTokens: null } },
    { name: "missing usage", noUsage: true, expected: null }
  ];
  let response;
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(response));
  for (const profile of policy.candidates("DOMAIN_ASSESSMENT")) {
    const client = new StructuredModelClient({ policy });
    const request = { profile, prompt: "Offline usage fixture", schemaName: "result", schema, packetHash: "hash", promptVersion: "1" };
    for (const fixture of cases) {
      const { name, input, generated, total, reasoning, incomplete, noUsage, expected } = fixture;
      const context = `${profile.provider}: ${name}`;
      const details = reasoning === undefined ? undefined : { reasoning_tokens: reasoning };
      const content = incomplete ? "opaque-incomplete-output" : '{"ok":true}';
      response = profile.provider === "OPENAI" ? {
        model: profile.model, status: incomplete ? "incomplete" : "completed", output_text: content,
        incomplete_details: incomplete ? { reason: "max_output_tokens" } : undefined,
        usage: noUsage ? undefined : { input_tokens: input, output_tokens: generated, total_tokens: total, output_tokens_details: details }
      } : {
        model: profile.model, choices: [{ finish_reason: incomplete ? "length" : "stop",
          message: { content, reasoning_content: "opaque-reasoning-text" } }],
        usage: noUsage ? undefined : { prompt_tokens: input, completion_tokens: generated, total_tokens: total, completion_tokens_details: details }
      };
      const before = client.budget.view();
      if (incomplete) await assert.rejects(client.generate(request), /incomplete structured output/);
      else assert.deepEqual((await client.generate(request)).value, { ok: true }, context);
      const trace = client.traces.at(-1);
      assert.deepEqual(trace.usage, expected, context);
      assert.equal(trace.failureCode, incomplete ? "PROVIDER_OUTPUT_INCOMPLETE" : null, context);
      assert.doesNotMatch(JSON.stringify(trace), /opaque-reasoning-text|opaque-incomplete-output/);
      const after = client.budget.view();
      const reported = expected?.totalTokens ?? null;
      const { estimatedInputTokens, reservedOutputTokens } = trace.requestSize;
      const charged = reported ?? estimatedInputTokens + reservedOutputTokens;
      assert.equal(after.calls - before.calls, 1, context);
      assert.equal(after.tokens - before.tokens, charged, context);
      assert.equal(after.tokensByStage.DOMAIN_ASSESSMENT - (before.tokensByStage.DOMAIN_ASSESSMENT ?? 0), charged, context);
      assert.equal(after.reportedTokens - before.reportedTokens, reported ?? 0, context);
      assert.equal(after.estimatedTokensCharged - before.estimatedTokensCharged, reported === null ? charged : 0, context);
      assert.equal(after.unknownUsageAttempts - before.unknownUsageAttempts, Number(reported === null), context);
      assert.equal(after.inFlightTokens, 0, context);
    }
  }
  assert.equal(fetch.mock.callCount(), 2 * cases.length);
});

test("strict schema and provider HTTP failures fail closed without exposing response bodies", async () => {
  const profile = candidatePolicy(credentials).choose("VERIFICATION");
  assert.throws(() => serializeProviderRequest(profile, "safe packet", "invalid", {
    type: "object", properties: { ok: { type: "boolean" } }, required: []
  }), /additionalProperties|required every declared/i);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: { message: "provider-internal body with endpoint and supplied evidence" } })
  });
  try {
    const client = new StructuredModelClient({ policy: candidatePolicy(credentials), budget: new ModelBudget({ maxCalls: 2, maxTokens: 10000 }) });
    await assert.rejects(
      client.generate({ profile, prompt: "safe packet", schemaName: "result", schema, packetHash: "hash", promptVersion: "1" }),
      (error) => error.message === "Provider request failed with HTTP 401"
    );
    assert.doesNotMatch(JSON.stringify(client.traces), /provider-internal|supplied evidence|api\.openai\.com|test-secret/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
