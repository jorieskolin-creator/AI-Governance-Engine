const PROVIDER_ADAPTERS = Object.freeze({
  OPENAI: Object.freeze({
    provider: "OPENAI",
    endpoint: "https://api.openai.com/v1/responses",
    protocol: "RESPONSES",
    capabilities: Object.freeze({ strictJsonSchema: true, imageInput: false, reasoningEffort: true })
  }),
  XAI: Object.freeze({
    provider: "XAI",
    endpoint: "https://api.x.ai/v1/responses",
    protocol: "RESPONSES",
    capabilities: Object.freeze({ strictJsonSchema: true, imageInput: false, reasoningEffort: true })
  }),
  MOONSHOT: Object.freeze({
    provider: "MOONSHOT",
    endpoint: "https://api.moonshot.ai/v1/chat/completions",
    protocol: "CHAT_COMPLETIONS",
    capabilities: Object.freeze({ strictJsonSchema: true, imageInput: false, reasoningEffort: true })
  }),
  ANTHROPIC: Object.freeze({
    provider: "ANTHROPIC",
    endpoint: "https://api.anthropic.com/v1/messages",
    protocol: "MESSAGES",
    capabilities: Object.freeze({ strictJsonSchema: true, imageInput: false, reasoningEffort: true })
  }),
  GOOGLE: Object.freeze({
    provider: "GOOGLE",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/models",
    protocol: "GENERATE_CONTENT",
    capabilities: Object.freeze({ strictJsonSchema: true, imageInput: false, reasoningEffort: true })
  })
});

export const COGNITIVE_PROVIDERS = Object.freeze(Object.keys(PROVIDER_ADAPTERS));

export function providerAdapter(provider) {
  const adapter = PROVIDER_ADAPTERS[provider];
  if (!adapter) throw new Error(`Unsupported cognitive provider: ${provider}`);
  return adapter;
}

export function assertStrictSchema(schema, path = "$") {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (path === "$" && !types.includes("object")) throw new Error("$ must be an object for strict structured output");
  if (types.includes("object")) {
    const propertyNames = Object.keys(schema.properties ?? {}).sort();
    const requiredNames = [...(schema.required ?? [])].sort();
    if (schema.additionalProperties !== false) throw new Error(`${path} must set additionalProperties to false for strict structured output`);
    if (propertyNames.join("|") !== requiredNames.join("|")) throw new Error(`${path} must require every declared object property for strict structured output`);
    for (const [name, child] of Object.entries(schema.properties ?? {})) assertStrictSchema(child, `${path}.${name}`);
  }
  if (types.includes("array")) {
    if (!schema.items) throw new Error(`${path} must declare array items for strict structured output`);
    assertStrictSchema(schema.items, `${path}[]`);
  }
}

function responsesRequest(profile, prompt, schemaName, schema) {
  return {
    model: profile.model,
    input: [{
      role: "developer",
      content: [{ type: "input_text", text: prompt }]
    }],
    reasoning: { effort: profile.effort },
    text: { verbosity: "low", format: { type: "json_schema", name: schemaName, strict: true, schema } },
    max_output_tokens: profile.maxOutputTokens,
    store: false
  };
}

function chatCompletionsRequest(profile, prompt, schemaName, schema) {
  return {
    model: profile.model,
    messages: [{ role: "user", content: prompt }],
    reasoning_effort: profile.effort,
    response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
    max_completion_tokens: profile.maxOutputTokens
  };
}

function anthropicSchema(schema) {
  // The client validates the original schema, including bounds excluded by the API.
  const { type, properties, items, maxItems, maxLength, ...annotations } = schema;
  const shape = { ...annotations, type };
  if (properties) shape.properties = Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, anthropicSchema(value)]));
  if (items) shape.items = anthropicSchema(items);
  if (!Array.isArray(type)) return shape;
  const { enum: allowed, ...nonNull } = shape;
  const choices = type.filter((entry) => entry !== "null").map((entry) => ({
    ...nonNull, type: entry, ...(allowed ? { enum: allowed.filter((value) => value !== null) } : {})
  }));
  if (type.includes("null")) choices.push({ type: "null" });
  return { anyOf: choices };
}

export function providerHeaders(provider, credential) {
  const headers = { "Content-Type": "application/json" };
  if (provider === "ANTHROPIC") return { ...headers, "x-api-key": credential, "anthropic-version": "2023-06-01" };
  if (provider === "GOOGLE") return { ...headers, "x-goog-api-key": credential };
  return { ...headers, Authorization: `Bearer ${credential}` };
}

export function serializeProviderRequest(profile, prompt, schemaName, schema, media = []) {
  const adapter = providerAdapter(profile.provider);
  assertStrictSchema(schema);
  if (media.length) throw new Error("Provider transmission cannot contain media; only local deterministic media summaries are allowed");
  if (adapter.protocol === "MESSAGES") return {
    url: adapter.endpoint,
    body: {
      model: profile.model, max_tokens: profile.maxOutputTokens,
      messages: [{ role: "user", content: prompt }],
      thinking: { type: "adaptive" },
      output_config: { effort: profile.effort, format: { type: "json_schema", schema: anthropicSchema(schema) } }
    }
  };
  if (adapter.protocol === "GENERATE_CONTENT") return {
    url: `${adapter.endpoint}/${encodeURIComponent(profile.model)}:generateContent`,
    body: {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json", responseJsonSchema: schema, maxOutputTokens: profile.maxOutputTokens,
        thinkingConfig: { thinkingLevel: profile.effort.toUpperCase(), includeThoughts: false }
      }
    }
  };
  return {
    url: adapter.endpoint,
    body: adapter.protocol === "RESPONSES"
      ? responsesRequest(profile, prompt, schemaName, schema)
      : chatCompletionsRequest(profile, prompt, schemaName, schema)
  };
}

const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function normalizeUsageCounts(usage) {
  const inputTokens = tokenCount(usage?.inputTokens);
  const outputTokens = tokenCount(usage?.outputTokens);
  const totalTokens = tokenCount(usage?.totalTokens) ??
    (inputTokens !== null && outputTokens !== null ? tokenCount(inputTokens + outputTokens) : null);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  const reasoningTokens = tokenCount(usage?.reasoningTokens);
  const counts = { inputTokens, outputTokens, totalTokens };
  if (outputTokens !== null && reasoningTokens !== null && reasoningTokens <= outputTokens) {
    // Reasoning is a subset of the generated total. Only expose a split supported by both counts.
    counts.reasoningTokens = reasoningTokens;
    counts.visibleOutputTokens = outputTokens - reasoningTokens;
  }
  return counts;
}

// Usage can accompany refusals, incomplete output or unsuccessful HTTP responses.
export function readProviderUsage(provider, body) {
  const protocol = providerAdapter(provider).protocol;
  const raw = protocol === "GENERATE_CONTENT" ? body.usageMetadata : body.usage;
  if (!raw || typeof raw !== "object") return null;
  let inputTokens; let outputTokens; let totalTokens; let reasoningTokens;
  if (protocol === "GENERATE_CONTENT") {
    inputTokens = tokenCount(raw.promptTokenCount);
    const candidates = tokenCount(raw.candidatesTokenCount); const thoughts = tokenCount(raw.thoughtsTokenCount);
    outputTokens = candidates === null && thoughts === null ? null : (candidates ?? 0) + (thoughts ?? 0);
    totalTokens = raw.totalTokenCount;
  } else if (protocol === "MESSAGES") {
    const input = tokenCount(raw.input_tokens);
    inputTokens = input === null ? null : input + (tokenCount(raw.cache_creation_input_tokens) ?? 0) + (tokenCount(raw.cache_read_input_tokens) ?? 0);
    outputTokens = raw.output_tokens;
  } else {
    inputTokens = protocol === "RESPONSES" ? raw.input_tokens : raw.prompt_tokens;
    outputTokens = protocol === "RESPONSES" ? raw.output_tokens : raw.completion_tokens;
    totalTokens = raw.total_tokens;
    if (provider === "OPENAI") reasoningTokens = raw.output_tokens_details?.reasoning_tokens;
    if (provider === "MOONSHOT") reasoningTokens = raw.completion_tokens_details?.reasoning_tokens;
  }
  return normalizeUsageCounts({ inputTokens, outputTokens, totalTokens, reasoningTokens });
}

export function readProviderResponseModel(provider, body) {
  const generateContent = providerAdapter(provider).protocol === "GENERATE_CONTENT";
  const model = generateContent ? body?.modelVersion : body?.model;
  return typeof model === "string" ? (generateContent ? model.replace(/^models\//, "") : model) : null;
}

function responsesOutput(provider, body) {
  if (body.status === "incomplete") throw new Error(`${provider} returned incomplete structured output`);
  const content = (body.output ?? []).flatMap((item) => item.content ?? []);
  if (content.some((item) => item.type === "refusal")) throw Object.assign(new Error(`${provider} refused the structured assessment request`), { refusal: true });
  const text = typeof body.output_text === "string"
    ? body.output_text
    : content.filter((item) => item.type === "output_text").map((item) => item.text).join("");
  return {
    text,
    responseModel: readProviderResponseModel(provider, body),
    usage: readProviderUsage(provider, body)
  };
}

function chatCompletionsOutput(provider, body) {
  const choice = body.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error(`${provider} returned incomplete structured output`);
  if (choice?.message?.refusal) throw Object.assign(new Error(`${provider} refused the structured assessment request`), { refusal: true });
  return {
    text: choice?.message?.content ?? "",
    responseModel: readProviderResponseModel(provider, body),
    usage: readProviderUsage(provider, body)
  };
}

function generateContentOutput(provider, body) {
  const candidate = body.candidates?.[0];
  const stopReason = candidate?.finishReason;
  if (body.promptFeedback?.blockReason || ["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "RECITATION"].includes(stopReason)) {
    throw Object.assign(new Error(`${provider} refused the structured assessment request`), { refusal: true });
  }
  if (stopReason !== "STOP") throw new Error(`${provider} returned incomplete structured output`);
  return {
    text: (candidate.content?.parts ?? []).filter((item) => !item.thought && typeof item.text === "string").map((item) => item.text).join(""),
    responseModel: readProviderResponseModel(provider, body),
    usage: readProviderUsage(provider, body)
  };
}

export function normalizeProviderResponse(provider, body) {
  const adapter = providerAdapter(provider);
  if (adapter.protocol === "GENERATE_CONTENT") return generateContentOutput(provider, body);
  if (adapter.protocol === "MESSAGES") {
    if (body.stop_reason === "refusal") throw Object.assign(new Error(`${provider} refused the structured assessment request`), { refusal: true });
    if (body.stop_reason !== "end_turn") throw new Error(`${provider} returned incomplete structured output`);
    return {
      text: (body.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join(""), responseModel: readProviderResponseModel(provider, body),
      usage: readProviderUsage(provider, body)
    };
  }
  return adapter.protocol === "RESPONSES" ? responsesOutput(provider, body) : chatCompletionsOutput(provider, body);
}
