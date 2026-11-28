import { extname } from "node:path";
import { sanitizeRestrictedText } from "../../public/content-policy.js";
import { ASSURANCE_STATES, invariant } from "../contracts.js";
import { sha256, stableId, stableStringify } from "../core/hash.js";

export const IMPLEMENTATION_GOVERNANCE_EVIDENCE_VERSION = "implementation-governance-evidence-1.0.0";

export const IMPLEMENTATION_RISK_SIGNALS = Object.freeze([
  "PERSISTENT_WRITE_WITHOUT_LOCAL_RETENTION_SIGNAL",
  "SENSITIVE_OR_AUTH_DATA_LOGGED",
  "VECTOR_OR_EMBEDDING_PII_ACCUMULATION",
  "SHADOW_OR_UNDECLARED_MODEL_ENDPOINT",
  "MUTABLE_MODEL_ALIAS_IN_CODE",
  "UNGUARDED_AGENT_TOOL_DISPATCH",
  "CONSEQUENTIAL_ACTION_WITHOUT_HUMAN_GATE"
]);

export const IMPLEMENTATION_SAFEGUARD_SIGNALS = Object.freeze([
  "BOUNDED_RETENTION_OR_TTL_ENFORCED",
  "DELETION_PROPAGATION_IMPLEMENTED",
  "REDACTED_OR_CONTENT_FREE_LOGGING",
  "PINNED_MODEL_VERSION_BASELINE",
  "DETERMINISTIC_TOOL_ALLOWLIST_ENFORCED",
  "HUMAN_CONFIRMATION_GATE_ENFORCED",
  "EXECUTION_LOOP_OR_BUDGET_BOUNDED",
  "KILL_SWITCH_OR_SAFE_SHUTDOWN_IMPLEMENTED"
]);

const RISK_SIGNAL_SET = new Set(IMPLEMENTATION_RISK_SIGNALS);
const ALL_SIGNAL_SET = new Set([...IMPLEMENTATION_RISK_SIGNALS, ...IMPLEMENTATION_SAFEGUARD_SIGNALS]);
const ARTIFACT_ORIGINS = new Set(["PRODUCTION", "TEST_OR_FIXTURE"]);

const SINK_KINDS = new Set([
  "RELATIONAL_DB",
  "VECTOR_OR_EMBEDDING_STORE",
  "BLOB_OR_OBJECT_STORE",
  "CACHE_OR_KV_STORE",
  "AUDIT_OR_APP_LOG",
  "LOCAL_OR_EPHEMERAL_STORE"
]);
const LINEAGE_OPERATIONS = new Set([
  "SCHEMA_DEFINITION",
  "WRITE_OR_UPSERT",
  "READ_OR_QUERY",
  "RETENTION_TTL_OR_EXPIRY",
  "DELETE_OR_PURGE"
]);
const LINEAGE_DATA_SIGNALS = new Set([
  "PERSONAL_OR_SPECIAL_CATEGORY_FIELDS",
  "PROMPT_OR_COMPLETION_CONTENT",
  "AUTH_OR_CREDENTIAL_MATERIAL",
  "EMBEDDING_VECTOR_PAYLOAD",
  "EXPIRY_OR_TTL_COLUMN",
  "REDACTED_OR_HASHED_PAYLOAD"
]);

const PROVIDER_KINDS = new Set([
  "OPENAI",
  "ANTHROPIC",
  "GOOGLE_GEMINI",
  "XAI",
  "MOONSHOT",
  "AWS_BEDROCK",
  "AZURE_OPENAI",
  "VERTEX_AI",
  "OPEN_SOURCE_OR_LOCAL",
  "UNDECLARED_OR_CUSTOM_ENDPOINT"
]);
const ENDPOINT_CLASSIFICATIONS = new Set([
  "KNOWN_PROVIDER_SDK_DEFAULT",
  "CUSTOM_OR_PROXY_BASE_URL",
  "LOCALHOST_OR_INTERNAL",
  "ARBITRARY_EXTERNAL_HTTP_EGRESS"
]);
const VERSION_PINNING_STATES = new Set([
  "PINNED_VERSION_OR_SNAPSHOT",
  "MUTABLE_LATEST_OR_ALIAS",
  "DYNAMIC_OR_ENV",
  "UNSPECIFIED"
]);
const PROVIDER_BOUNDARY_SIGNALS = new Set([
  "SHADOW_OR_CUSTOM_BASE_URL",
  "MUTABLE_MODEL_ALIAS",
  "EXPLICIT_FALLBACK_OR_RETRY",
  "TIMEOUT_OR_ABORT_SIGNAL",
  "ZERO_RETENTION_OR_NO_STORE",
  "PROVIDER_PROMPT_STORAGE_ENABLED"
]);

const AUTONOMY_BOUNDARY_KINDS = new Set([
  "TOOL_DISPATCH_SITE",
  "CONSEQUENTIAL_WRITE_OR_EXTERNAL_ACTION",
  "HUMAN_CONFIRMATION_GATE",
  "TOOL_ALLOWLIST_OR_PERMISSION_CHECK",
  "EXECUTION_BUDGET_OR_LOOP_CAP",
  "KILL_SWITCH_OR_SAFE_SHUTDOWN"
]);
const ENFORCEMENT_MODES = new Set([
  "DETERMINISTIC_CODE_GATE",
  "UNBOUNDED_OR_DIRECT_MODEL_DISPATCH",
  "OBSERVED_ACTION_SINK"
]);

const FIXED_LIMITATIONS = Object.freeze([
  "STRUCTURAL_STATIC_EXTRACTION_ONLY",
  "NO_RAW_RECORDS_CREDENTIALS_ENDPOINTS_OR_SECRETS_INCLUDED",
  "CROSS_SERVICE_OR_RUNTIME_INFRASTRUCTURE_RETENTION_REQUIRES_OPERATIONAL_EVIDENCE"
]);

const MAX_LINEAGE_ITEMS = 20;
const MAX_PROVIDER_ITEMS = 16;
const MAX_AUTONOMY_ITEMS = 16;
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,79}$/;
const LINE_RANGE_PATTERN = /^L\d+-L\d+$/;

const IGNORED_PATH = /(?:^|\/)(?:node_modules|vendor|third_party|dist|build|coverage|\.next|target)(?:\/|$)|(?:^|\/)(?:package-lock\.json|pnpm-lock\.ya?ml|yarn\.lock|composer\.lock|poetry\.lock|pipfile\.lock|cargo\.lock|go\.sum)$/i;
const TEST_OR_FIXTURE_PATH = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures?|examples?|samples?|mocks?|__mocks__|testdata)(?:\/|$)|(?:^|[._-])(?:test|spec|example|sample|mock|fixture)\.[^/]+$/i;
const SUPPORTED_EXT = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".java", ".kt", ".scala",
  ".cs", ".go", ".rs", ".rb", ".php", ".sql", ".prisma", ".graphql", ".gql",
  ".tf", ".yaml", ".yml", ".toml", ".json"
]);
const SKIP_CONFIG_NAMES = /(?:^|\/)(?:package\.json|tsconfig\.json|jsconfig\.json|railway\.json|vercel\.json|\.eslintrc.*|biome\.json)$/i;

const PERSONAL_FIELD_PATTERN = /\b(?:email|phone|mobile|ssn|social[_-]?security|national[_-]?id|henkilotunnus|hetu|birth[_-]?date|dob|address|full[_-]?name|first[_-]?name|last[_-]?name|candidate|applicant|patient|employee[_-]?id|health|medical|pregnan|religion|union[_-]?member|biometric)\b/i;
const PROMPT_CONTENT_PATTERN = /\b(?:prompt|system[_-]?prompt|user[_-]?prompt|messages|completion|chat[_-]?history|conversation|transcript|raw[_-]?response)\b/i;
const AUTH_MATERIAL_PATTERN = /\b(?:authorization|bearer|api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|session[_-]?token|cookie|private[_-]?key)\b/i;
const EXPIRY_COLUMN_PATTERN = /\b(?:expires[_-]?at|expired[_-]?at|ttl|retention[_-]?until|delete[_-]?after|purge[_-]?at|valid[_-]?until)\b/i;
const REDACTED_PAYLOAD_PATTERN = /\b(?:redact(?:Text|ed|Pii)?|screenSensitiveValue|sha256|hash(?:ed)?|anonymi[sz]e|pseudonymi[sz]e|allowlist|operationalLogFields)\b/i;

const KNOWN_OFFICIAL_PROVIDER_HOST = /^(?:api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.x\.ai|api\.moonshot\.(?:cn|ai)|[a-z0-9-]+\.openai\.azure\.com|[a-z0-9-]+-aiplatform\.googleapis\.com|bedrock(?:-runtime)?\.[a-z0-9-]+\.amazonaws\.com)$/i;
const LOCALHOST_OR_INTERNAL_HOST = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal|[a-z0-9-]+(?:\.internal|\.local|\.svc\.cluster\.local))$/i;

const uniqueSorted = (values) => [...new Set(values.filter(Boolean))].sort();

function lineNumberAt(content, index) {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < content.length; cursor += 1) {
    if (content.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function formatLineRange(content, startIndex, endIndex) {
  const start = lineNumberAt(content, Math.max(0, startIndex));
  const end = lineNumberAt(content, Math.max(startIndex, endIndex));
  return `L${start}-L${Math.max(start, end)}`;
}

function safeToken(raw, fallback = "unspecified") {
  const cleaned = sanitizeRestrictedText(String(raw ?? "").trim()).replace(/[^A-Za-z0-9_.:/-]/g, "");
  if (!cleaned || !SAFE_TOKEN.test(cleaned)) return fallback;
  return cleaned.slice(0, 80);
}

function dataSignalsInSnippet(snippet) {
  const signals = [];
  if (PERSONAL_FIELD_PATTERN.test(snippet)) signals.push("PERSONAL_OR_SPECIAL_CATEGORY_FIELDS");
  if (PROMPT_CONTENT_PATTERN.test(snippet)) signals.push("PROMPT_OR_COMPLETION_CONTENT");
  if (AUTH_MATERIAL_PATTERN.test(snippet)) signals.push("AUTH_OR_CREDENTIAL_MATERIAL");
  if (/\b(?:embedding|embeddings|vector|pgvector|cosine)\b/i.test(snippet)) signals.push("EMBEDDING_VECTOR_PAYLOAD");
  if (EXPIRY_COLUMN_PATTERN.test(snippet)) signals.push("EXPIRY_OR_TTL_COLUMN");
  if (REDACTED_PAYLOAD_PATTERN.test(snippet)) signals.push("REDACTED_OR_HASHED_PAYLOAD");
  return uniqueSorted(signals);
}

function extractDataLineage(content) {
  const items = [];
  const seen = new Set();
  const push = (sinkKind, operation, rawTarget, startIndex, endIndex, snippet) => {
    const targetName = safeToken(rawTarget);
    const lineRange = formatLineRange(content, startIndex, endIndex);
    const key = `${sinkKind}:${operation}:${targetName}:${lineRange}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      sinkKind,
      operation,
      targetName,
      lineRange,
      dataSignals: dataSignalsInSnippet(snippet)
    });
  };

  for (const match of content.matchAll(/\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+["`]?([A-Za-z0-9_.]{1,80})["`]?([\s\S]{0,800}?);/gi)) {
    const table = match[1];
    const body = match[0];
    push("RELATIONAL_DB", "SCHEMA_DEFINITION", table, match.index, match.index + body.length, body);
    if (EXPIRY_COLUMN_PATTERN.test(body)) {
      push("RELATIONAL_DB", "RETENTION_TTL_OR_EXPIRY", table, match.index, match.index + body.length, body);
    }
  }

  for (const match of content.matchAll(/\bmodel\s+([A-Za-z][A-Za-z0-9_]{1,60})\s*\{([\s\S]{0,1200}?)\}/g)) {
    if (!/@id|@default|String|DateTime|Int/.test(match[2])) continue;
    push("RELATIONAL_DB", "SCHEMA_DEFINITION", match[1], match.index, match.index + match[0].length, match[0]);
    if (EXPIRY_COLUMN_PATTERN.test(match[2])) {
      push("RELATIONAL_DB", "RETENTION_TTL_OR_EXPIRY", match[1], match.index, match.index + match[0].length, match[0]);
    }
  }

  for (const match of content.matchAll(/\bINSERT\s+INTO\s+["`]?([A-Za-z0-9_.]{1,80})["`]?[^\n;]{0,320}/gi)) {
    push("RELATIONAL_DB", "WRITE_OR_UPSERT", match[1], match.index, match.index + match[0].length, match[0]);
  }

  for (const match of content.matchAll(/\bUPDATE\s+["`]?([A-Za-z0-9_.]{1,80})["`]?\s+SET\s+([\s\S]{0,280}?)(?:WHERE|RETURNING|;|\n\n)/gi)) {
    const snippet = match[0];
    const isExpiryPurge = /\b(?:deleted_at|state\s*=\s*NULL|status\s*=\s*['"]EXPIRED['"]|purge)\b/i.test(snippet) && EXPIRY_COLUMN_PATTERN.test(snippet);
    push("RELATIONAL_DB", isExpiryPurge ? "DELETE_OR_PURGE" : "WRITE_OR_UPSERT", match[1], match.index, match.index + snippet.length, snippet);
  }

  for (const match of content.matchAll(/\b(?:DELETE\s+FROM|TRUNCATE\s+TABLE?)\s+["`]?([A-Za-z0-9_.]{1,80})["`]?[^\n;]{0,260}/gi)) {
    push("RELATIONAL_DB", "DELETE_OR_PURGE", match[1], match.index, match.index + match[0].length, match[0]);
  }

  for (const match of content.matchAll(/\b(?:prisma|db|knex|sequelize)\.([A-Za-z0-9_]{1,60})\.(create|createMany|upsert|update|updateMany|delete|deleteMany)\s*\(([\s\S]{0,260}?)\)/g)) {
    const modelName = match[1];
    const method = match[2];
    const op = method.startsWith("delete") ? "DELETE_OR_PURGE" : "WRITE_OR_UPSERT";
    push("RELATIONAL_DB", op, modelName, match.index, match.index + match[0].length, match[0]);
  }

  for (const match of content.matchAll(/\b([A-Za-z0-9_]*(?:vector|pinecone|qdrant|weaviate|chroma|milvus|index|collection)[A-Za-z0-9_]*)\.(upsert|add|addDocuments|insert|delete|deleteMany|purge)\s*\(([\s\S]{0,260}?)\)/gi)) {
    const op = /^(?:delete|deleteMany|purge)$/i.test(match[2]) ? "DELETE_OR_PURGE" : "WRITE_OR_UPSERT";
    push("VECTOR_OR_EMBEDDING_STORE", op, match[1], match.index, match.index + match[0].length, match[0]);
  }

  for (const match of content.matchAll(/\b(?:putObject|upload|put|del|deleteObject|removeObject)\s*\(([\s\S]{0,220}?)\)/g)) {
    const contextSlice = content.slice(Math.max(0, match.index - 80), match.index + match[0].length);
    if (!/\b(?:s3|blob|bucket|storage|gcs|r2|vercel\/blob)\b/i.test(contextSlice)) continue;
    const isDelete = /\b(?:del|deleteObject|removeObject)\s*\(/.test(match[0]);
    push("BLOB_OR_OBJECT_STORE", isDelete ? "DELETE_OR_PURGE" : "WRITE_OR_UPSERT", "object_store", match.index, match.index + match[0].length, contextSlice);
  }

  for (const match of content.matchAll(/\b(?:redis|cache|kv)\.(set|setex|hset|expire|pexpire|del|unlink)\s*\(([^\n;]{0,200})/gi)) {
    const method = match[1].toLowerCase();
    const op = method === "del" || method === "unlink" ? "DELETE_OR_PURGE"
      : method === "expire" || method === "pexpire" || method === "setex" ? "RETENTION_TTL_OR_EXPIRY"
        : "WRITE_OR_UPSERT";
    push("CACHE_OR_KV_STORE", op, "kv_cache", match.index, match.index + match[0].length, match[0]);
  }

  for (const match of content.matchAll(/\b(?:sweepExpired|purgeExpired|deleteExpired|cleanupExpired|retentionSweep|releaseRawEvidence|purgeRunMaterial)\b\s*\(/g)) {
    const contextSlice = content.slice(match.index, Math.min(content.length, match.index + 280));
    push("LOCAL_OR_EPHEMERAL_STORE", "DELETE_OR_PURGE", match[0].replace(/\s*\($/, ""), match.index, match.index + match[0].length, contextSlice);
  }

  for (const match of content.matchAll(/\b(?:console\.(?:log|info|warn|error|debug)|logger\.(?:log|info|warn|error|debug)|process\.stdout\.write)\s*\(([^\n;]{1,260})/g)) {
    const snippet = match[0];
    const signals = dataSignalsInSnippet(snippet);
    if (!signals.length) continue;
    push("AUDIT_OR_APP_LOG", "WRITE_OR_UPSERT", "application_log", match.index, match.index + snippet.length, snippet);
  }

  return items.slice(0, MAX_LINEAGE_ITEMS).map((item, index) => ({
    id: stableId("lineage-art", { index, ...item }),
    ...item
  }));
}

function classifyModelVersionPinning(modelSpec) {
  if (!modelSpec || modelSpec === "UNSPECIFIED") return "UNSPECIFIED";
  if (modelSpec === "DYNAMIC_OR_ENV") return "DYNAMIC_OR_ENV";
  if (/(?:^|[-_:])latest$/i.test(modelSpec)) return "MUTABLE_LATEST_OR_ALIAS";
  if (/\d{4}[-_]?\d{2}[-_]?\d{2}|\b20\d{6}\b|@[a-f0-9]{7,64}$/i.test(modelSpec)) return "PINNED_VERSION_OR_SNAPSHOT";
  if (/^(?:gpt-4o|gpt-4o-mini|gpt-4-turbo|gpt-4|gpt-5|o1|o3|claude-3-5-sonnet|claude-3-7-sonnet|claude-sonnet-4|claude-opus-4|gemini-1\.5-pro|gemini-1\.5-flash|gemini-2\.0-flash|gemini-2\.5-pro|gemini-2\.5-flash|grok-2|grok-3|kimi-latest)$/i.test(modelSpec)) {
    return "MUTABLE_LATEST_OR_ALIAS";
  }
  return "UNSPECIFIED";
}

function inferProviderFromModelOrSdk(text) {
  if (/\b(?:azure\s*openai|AzureOpenAI|openai\.azure\.com)\b/i.test(text)) return "AZURE_OPENAI";
  if (/\b(?:@aws-sdk\/client-bedrock|BedrockRuntimeClient|InvokeModelCommand)\b/i.test(text)) return "AWS_BEDROCK";
  if (/\b(?:@google-cloud\/vertexai|VertexAI|aiplatform\.googleapis\.com)\b/i.test(text)) return "VERTEX_AI";
  if (/\b(?:@anthropic-ai\/sdk|new\s+Anthropic|api\.anthropic\.com|claude-)\b/i.test(text)) return "ANTHROPIC";
  if (/\b(?:@google\/genai|GoogleGenAI|GoogleGenerativeAI|generativelanguage\.googleapis\.com|gemini-)\b/i.test(text)) return "GOOGLE_GEMINI";
  if (/\b(?:api\.x\.ai|grok-)\b/i.test(text)) return "XAI";
  if (/\b(?:api\.moonshot\.|moonshot-v1|kimi-)\b/i.test(text)) return "MOONSHOT";
  if (/\b(?:ollama|vllm|llama\.cpp|huggingface|transformers)\b/i.test(text)) return "OPEN_SOURCE_OR_LOCAL";
  if (/\b(?:new\s+OpenAI|from\s+["']openai["']|api\.openai\.com|gpt-[345]|o[134]-mini)\b/i.test(text)) return "OPENAI";
  return "UNDECLARED_OR_CUSTOM_ENDPOINT";
}

function classifyHostEndpoint(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (LOCALHOST_OR_INTERNAL_HOST.test(host)) return "LOCALHOST_OR_INTERNAL";
    if (KNOWN_OFFICIAL_PROVIDER_HOST.test(host)) return "KNOWN_PROVIDER_SDK_DEFAULT";
    return "CUSTOM_OR_PROXY_BASE_URL";
  } catch {
    return "CUSTOM_OR_PROXY_BASE_URL";
  }
}

function extractModelAndProviderBoundaries(content) {
  const items = [];
  const seen = new Set();
  const hasFallbackOrRetry = /\b(?:fallbackProfiles|fallbackModel|retry|backoff)\b/i.test(content);
  const hasTimeoutOrAbort = /\b(?:AbortSignal\.timeout|AbortController|timeoutMs|signal\s*:)\b/.test(content);
  const hasZeroRetention = /\b(?:store\s*:\s*false|zero[_-]?data[_-]?retention|zdr\s*:\s*true)\b/i.test(content);
  const hasPromptStoreEnabled = /\b(?:store\s*:\s*true|retain[_-]?prompts\s*:\s*true)\b/i.test(content);

  const buildSignals = (endpointClassification, versionPinning) => {
    const signals = [];
    if (endpointClassification === "CUSTOM_OR_PROXY_BASE_URL" || endpointClassification === "ARBITRARY_EXTERNAL_HTTP_EGRESS") {
      signals.push("SHADOW_OR_CUSTOM_BASE_URL");
    }
    if (versionPinning === "MUTABLE_LATEST_OR_ALIAS") signals.push("MUTABLE_MODEL_ALIAS");
    if (hasFallbackOrRetry) signals.push("EXPLICIT_FALLBACK_OR_RETRY");
    if (hasTimeoutOrAbort) signals.push("TIMEOUT_OR_ABORT_SIGNAL");
    if (hasZeroRetention) signals.push("ZERO_RETENTION_OR_NO_STORE");
    if (hasPromptStoreEnabled) signals.push("PROVIDER_PROMPT_STORAGE_ENABLED");
    return uniqueSorted(signals);
  };

  const push = (providerKind, endpointClassification, rawModelSpec, startIndex, endIndex) => {
    const modelSpec = safeToken(rawModelSpec, "UNSPECIFIED");
    const versionPinning = classifyModelVersionPinning(modelSpec);
    const lineRange = formatLineRange(content, startIndex, endIndex);
    const key = `${providerKind}:${endpointClassification}:${modelSpec}:${lineRange}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      providerKind,
      endpointClassification,
      modelSpec,
      versionPinning,
      lineRange,
      signals: buildSignals(endpointClassification, versionPinning)
    });
  };

  for (const match of content.matchAll(/\bnew\s+(OpenAI|AzureOpenAI|Anthropic|GoogleGenAI|GoogleGenerativeAI|BedrockRuntimeClient|VertexAI)\s*\(([\s\S]{0,360}?)\)/g)) {
    const sdkName = match[1];
    const configBlock = match[2] ?? "";
    const baseUrlMatch = configBlock.match(/\b(?:baseURL|baseUrl|endpoint|apiEndpoint)\s*:\s*["'`](https?:\/\/[^"'`\s]+)["'`]/);
    const dynamicBaseUrl = !baseUrlMatch && /\b(?:baseURL|baseUrl|endpoint)\s*:\s*(?:process\.env|[A-Za-z_$])/.test(configBlock);
    const endpointClassification = baseUrlMatch
      ? classifyHostEndpoint(baseUrlMatch[1])
      : dynamicBaseUrl ? "CUSTOM_OR_PROXY_BASE_URL" : "KNOWN_PROVIDER_SDK_DEFAULT";
    const providerKind = endpointClassification === "CUSTOM_OR_PROXY_BASE_URL" && sdkName === "OpenAI" && baseUrlMatch && !KNOWN_OFFICIAL_PROVIDER_HOST.test(new URL(baseUrlMatch[1]).hostname)
      ? inferProviderFromModelOrSdk(baseUrlMatch[1])
      : inferProviderFromModelOrSdk(sdkName);
    push(providerKind, endpointClassification, "UNSPECIFIED", match.index, match.index + match[0].length);
  }

  for (const match of content.matchAll(/\b(?:model|modelId|deploymentName)\s*:\s*(?:["']([A-Za-z0-9_.:/-]{2,80})["']|(process\.env\.[A-Z0-9_]+))/g)) {
    const literalModel = match[1];
    const envModel = match[2];
    const contextSlice = content.slice(Math.max(0, match.index - 160), Math.min(content.length, match.index + 200));
    if (literalModel && /^(?:string|object|number|boolean|array)$/i.test(literalModel)) continue;
    const providerKind = inferProviderFromModelOrSdk(`${literalModel ?? ""} ${contextSlice}`);
    if (providerKind === "UNDECLARED_OR_CUSTOM_ENDPOINT" && !/\b(?:responses\.create|chat\.completions|messages\.create|generateContent|InvokeModel|llm|completion)\b/i.test(contextSlice)) {
      continue;
    }
    push(
      providerKind,
      "KNOWN_PROVIDER_SDK_DEFAULT",
      envModel ? "DYNAMIC_OR_ENV" : literalModel,
      match.index,
      match.index + match[0].length
    );
  }

  for (const match of content.matchAll(/\bfetch\s*\(\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g)) {
    const url = match[1];
    const classification = classifyHostEndpoint(url);
    if (classification === "LOCALHOST_OR_INTERNAL") continue;
    const providerKind = inferProviderFromModelOrSdk(url);
    const effectiveClass = classification === "KNOWN_PROVIDER_SDK_DEFAULT"
      ? "KNOWN_PROVIDER_SDK_DEFAULT"
      : providerKind === "UNDECLARED_OR_CUSTOM_ENDPOINT" ? "ARBITRARY_EXTERNAL_HTTP_EGRESS" : "CUSTOM_OR_PROXY_BASE_URL";
    push(providerKind, effectiveClass, "UNSPECIFIED", match.index, match.index + match[0].length);
  }

  return items.slice(0, MAX_PROVIDER_ITEMS).map((item, index) => ({
    id: stableId("provider-art", { index, ...item }),
    ...item
  }));
}

function extractAgentAndAutonomyBoundaries(content) {
  const items = [];
  const seen = new Set();

  const hasHumanGate = /\b(?:humanOverride|manualReview|requiresConfirmation|authorizeWriteAccess|approval\.confirmed|HUMAN_APPROVAL|awaitHumanApproval|confirmAction)\b/.test(content);
  const hasToolAllowlist = /\b(?:allowedTools|toolAllowlist|TOOL_ALLOWLIST|ALLOWED_TOOLS|permittedTools|checkToolPermission|validateToolCall)\b/.test(content);

  const push = (boundaryKind, rawTarget, startIndex, endIndex, enforcementMode) => {
    const targetName = safeToken(rawTarget);
    const lineRange = formatLineRange(content, startIndex, endIndex);
    const key = `${boundaryKind}:${targetName}:${lineRange}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ boundaryKind, targetName, lineRange, enforcementMode });
  };

  for (const match of content.matchAll(/\b(executeTool|execute_tool|AgentExecutor|createReactAgent|runToolCall)\b|\b(?:message|choice|response|output)\.(tool_calls|function_call)\b/g)) {
    const target = match[1] ?? match[2] ?? "tool_dispatch";
    const mode = hasHumanGate || hasToolAllowlist ? "DETERMINISTIC_CODE_GATE" : "UNBOUNDED_OR_DIRECT_MODEL_DISPATCH";
    push("TOOL_DISPATCH_SITE", target, match.index, match.index + match[0].length, mode);
  }

  for (const match of content.matchAll(/\b(humanOverride|manualReview|requiresConfirmation|authorizeWriteAccess|awaitHumanApproval|confirmAction|approval\.confirmed)\b/g)) {
    push("HUMAN_CONFIRMATION_GATE", match[1], match.index, match.index + match[0].length, "DETERMINISTIC_CODE_GATE");
  }

  for (const match of content.matchAll(/\b(allowedTools|toolAllowlist|TOOL_ALLOWLIST|ALLOWED_TOOLS|permittedTools|checkToolPermission|validateToolCall)\b/g)) {
    push("TOOL_ALLOWLIST_OR_PERMISSION_CHECK", match[1], match.index, match.index + match[0].length, "DETERMINISTIC_CODE_GATE");
  }

  for (const match of content.matchAll(/\b(maxSteps|maxIterations|maxToolCalls|ModelBudget|MAX_AGENT_STEPS)\b/g)) {
    push("EXECUTION_BUDGET_OR_LOOP_CAP", match[1], match.index, match.index + match[0].length, "DETERMINISTIC_CODE_GATE");
  }

  for (const match of content.matchAll(/\b(killSwitch|emergencyStop|disableAgent|safeShutdown)\b|controller\.abort\s*\(/g)) {
    const target = match[1] ?? "controller.abort";
    push("KILL_SWITCH_OR_SAFE_SHUTDOWN", target, match.index, match.index + match[0].length, "DETERMINISTIC_CODE_GATE");
  }

  if (items.some((item) => item.boundaryKind === "TOOL_DISPATCH_SITE")) {
    for (const match of content.matchAll(/\b(sendEmail|sendSlackMessage|postWebhook|chargeCard|createPayment|transferFunds|deployService|dropTable|execSync|spawnSync)\s*\(/g)) {
      push("CONSEQUENTIAL_WRITE_OR_EXTERNAL_ACTION", match[1], match.index, match.index + match[0].length, hasHumanGate ? "DETERMINISTIC_CODE_GATE" : "OBSERVED_ACTION_SINK");
    }
  }

  return items.slice(0, MAX_AUTONOMY_ITEMS).map((item, index) => ({
    id: stableId("autonomy-art", { index, ...item }),
    ...item
  }));
}

export function scanImplementationGovernance({ path, sourceKind = "CODE", content = "" }) {
  const normalizedPath = String(path ?? "").replaceAll("\\", "/");
  if (!content || IGNORED_PATH.test(normalizedPath) || SKIP_CONFIG_NAMES.test(normalizedPath)) {
    return {
      artifactOrigin: "PRODUCTION",
      dataLineage: [],
      modelAndProviderBoundaries: [],
      agentAndAutonomyBoundaries: [],
      governanceSignals: [],
      riskSignals: []
    };
  }
  const extension = extname(normalizedPath).toLowerCase();
  if (!SUPPORTED_EXT.has(extension)) {
    return {
      artifactOrigin: TEST_OR_FIXTURE_PATH.test(normalizedPath) || sourceKind === "TEST" ? "TEST_OR_FIXTURE" : "PRODUCTION",
      dataLineage: [],
      modelAndProviderBoundaries: [],
      agentAndAutonomyBoundaries: [],
      governanceSignals: [],
      riskSignals: []
    };
  }

  const artifactOrigin = TEST_OR_FIXTURE_PATH.test(normalizedPath) || sourceKind === "TEST" ? "TEST_OR_FIXTURE" : "PRODUCTION";
  const dataLineage = extractDataLineage(content);
  const modelAndProviderBoundaries = extractModelAndProviderBoundaries(content);
  const agentAndAutonomyBoundaries = extractAgentAndAutonomyBoundaries(content);

  const signals = new Set();

  const persistentWrites = dataLineage.filter((item) =>
    ["RELATIONAL_DB", "VECTOR_OR_EMBEDDING_STORE", "BLOB_OR_OBJECT_STORE"].includes(item.sinkKind)
    && item.operation === "WRITE_OR_UPSERT"
  );
  const sensitiveOrAiWrites = persistentWrites.filter((item) =>
    item.dataSignals.some((sig) => ["PERSONAL_OR_SPECIAL_CATEGORY_FIELDS", "PROMPT_OR_COMPLETION_CONTENT", "EMBEDDING_VECTOR_PAYLOAD"].includes(sig))
  );
  const hasRetentionOrDelete = dataLineage.some((item) => ["RETENTION_TTL_OR_EXPIRY", "DELETE_OR_PURGE"].includes(item.operation));
  const hasDeletePropagation = new Set(
    dataLineage.filter((item) => item.operation === "DELETE_OR_PURGE").map((item) => item.sinkKind)
  ).size >= 2;

  if (hasRetentionOrDelete) signals.add("BOUNDED_RETENTION_OR_TTL_ENFORCED");
  if (hasDeletePropagation) signals.add("DELETION_PROPAGATION_IMPLEMENTED");
  if (sensitiveOrAiWrites.length > 0 && !hasRetentionOrDelete) {
    signals.add("PERSISTENT_WRITE_WITHOUT_LOCAL_RETENTION_SIGNAL");
  }

  const vectorPersonalWrites = dataLineage.filter((item) =>
    item.sinkKind === "VECTOR_OR_EMBEDDING_STORE"
    && item.operation === "WRITE_OR_UPSERT"
    && item.dataSignals.includes("PERSONAL_OR_SPECIAL_CATEGORY_FIELDS")
    && !item.dataSignals.includes("REDACTED_OR_HASHED_PAYLOAD")
  );
  if (vectorPersonalWrites.length > 0 && !dataLineage.some((item) => item.sinkKind === "VECTOR_OR_EMBEDDING_STORE" && item.operation === "DELETE_OR_PURGE")) {
    signals.add("VECTOR_OR_EMBEDDING_PII_ACCUMULATION");
  }

  const logWrites = dataLineage.filter((item) => item.sinkKind === "AUDIT_OR_APP_LOG");
  if (logWrites.some((item) => !item.dataSignals.includes("REDACTED_OR_HASHED_PAYLOAD") && (item.dataSignals.includes("AUTH_OR_CREDENTIAL_MATERIAL") || item.dataSignals.includes("PERSONAL_OR_SPECIAL_CATEGORY_FIELDS")))) {
    signals.add("SENSITIVE_OR_AUTH_DATA_LOGGED");
  }
  if (logWrites.length > 0 && logWrites.every((item) => item.dataSignals.includes("REDACTED_OR_HASHED_PAYLOAD"))) {
    signals.add("REDACTED_OR_CONTENT_FREE_LOGGING");
  }

  if (modelAndProviderBoundaries.some((item) => item.signals.includes("SHADOW_OR_CUSTOM_BASE_URL"))) {
    signals.add("SHADOW_OR_UNDECLARED_MODEL_ENDPOINT");
  }
  if (modelAndProviderBoundaries.some((item) => item.versionPinning === "MUTABLE_LATEST_OR_ALIAS")) {
    signals.add("MUTABLE_MODEL_ALIAS_IN_CODE");
  }
  if (modelAndProviderBoundaries.some((item) => item.versionPinning === "PINNED_VERSION_OR_SNAPSHOT")) {
    signals.add("PINNED_MODEL_VERSION_BASELINE");
  }

  const hasToolDispatch = agentAndAutonomyBoundaries.some((item) => item.boundaryKind === "TOOL_DISPATCH_SITE");
  const hasAllowlist = agentAndAutonomyBoundaries.some((item) => item.boundaryKind === "TOOL_ALLOWLIST_OR_PERMISSION_CHECK");
  const hasHumanGate = agentAndAutonomyBoundaries.some((item) => item.boundaryKind === "HUMAN_CONFIRMATION_GATE");
  const hasBudgetCap = agentAndAutonomyBoundaries.some((item) => item.boundaryKind === "EXECUTION_BUDGET_OR_LOOP_CAP");
  const hasKillSwitch = agentAndAutonomyBoundaries.some((item) => item.boundaryKind === "KILL_SWITCH_OR_SAFE_SHUTDOWN");
  const hasUngatedConsequentialAction = agentAndAutonomyBoundaries.some((item) =>
    item.boundaryKind === "CONSEQUENTIAL_WRITE_OR_EXTERNAL_ACTION" && item.enforcementMode === "OBSERVED_ACTION_SINK"
  );

  if (hasAllowlist) signals.add("DETERMINISTIC_TOOL_ALLOWLIST_ENFORCED");
  if (hasHumanGate) signals.add("HUMAN_CONFIRMATION_GATE_ENFORCED");
  if (hasBudgetCap) signals.add("EXECUTION_LOOP_OR_BUDGET_BOUNDED");
  if (hasKillSwitch) signals.add("KILL_SWITCH_OR_SAFE_SHUTDOWN_IMPLEMENTED");
  if (hasToolDispatch && !hasAllowlist && !hasHumanGate) {
    signals.add("UNGUARDED_AGENT_TOOL_DISPATCH");
  }
  if (hasToolDispatch && hasUngatedConsequentialAction) {
    signals.add("CONSEQUENTIAL_ACTION_WITHOUT_HUMAN_GATE");
  }

  const governanceSignals = uniqueSorted([...signals]);
  const riskSignals = governanceSignals.filter((signal) => RISK_SIGNAL_SET.has(signal));

  return {
    artifactOrigin,
    dataLineage,
    modelAndProviderBoundaries,
    agentAndAutonomyBoundaries,
    governanceSignals,
    riskSignals
  };
}

export function validateImplementationGovernanceEvidence(summary) {
  invariant(summary && typeof summary === "object" && !Array.isArray(summary), "Implementation governance summary must be an object");
  invariant(summary.schemaVersion === IMPLEMENTATION_GOVERNANCE_EVIDENCE_VERSION, "Implementation governance version is unsupported");
  invariant(/^src-[a-f0-9]{24}$/.test(summary.sourceRef), "Implementation governance sourceRef is invalid");
  invariant(ARTIFACT_ORIGINS.has(summary.artifactOrigin), "Implementation governance artifactOrigin is invalid");
  invariant(summary.analysisMethod === "LOCAL_DETERMINISTIC_DATAFLOW_AND_BOUNDARY_EXTRACTION", "Implementation governance analysisMethod is invalid");
  invariant(summary.sanitizationPolicy === "STRUCTURAL_LINEAGE_AND_BOUNDARY_ARTIFACTS_NO_SECRETS_OR_RAW_VALUES", "Implementation governance sanitizationPolicy is invalid");
  invariant(Array.isArray(summary.dataLineage) && summary.dataLineage.length <= MAX_LINEAGE_ITEMS, "Implementation governance dataLineage is invalid");
  invariant(Array.isArray(summary.modelAndProviderBoundaries) && summary.modelAndProviderBoundaries.length <= MAX_PROVIDER_ITEMS, "Implementation governance modelAndProviderBoundaries is invalid");
  invariant(Array.isArray(summary.agentAndAutonomyBoundaries) && summary.agentAndAutonomyBoundaries.length <= MAX_AUTONOMY_ITEMS, "Implementation governance agentAndAutonomyBoundaries is invalid");
  invariant(
    summary.dataLineage.length > 0 || summary.modelAndProviderBoundaries.length > 0 || summary.agentAndAutonomyBoundaries.length > 0,
    "Implementation governance summary requires at least one extracted boundary or lineage item"
  );

  for (const item of summary.dataLineage) {
    invariant(item && typeof item === "object" && !Array.isArray(item), "Data lineage item must be an object");
    invariant(/^lineage-art-[a-f0-9]{24}$/.test(item.id), "Data lineage item ID is invalid");
    invariant(SINK_KINDS.has(item.sinkKind) && LINEAGE_OPERATIONS.has(item.operation), "Data lineage sinkKind or operation is invalid");
    invariant(SAFE_TOKEN.test(item.targetName), "Data lineage targetName is invalid");
    invariant(LINE_RANGE_PATTERN.test(item.lineRange), "Data lineage lineRange is invalid");
    invariant(Array.isArray(item.dataSignals) && item.dataSignals.every((sig) => LINEAGE_DATA_SIGNALS.has(sig)), "Data lineage dataSignals are invalid");
    invariant(Object.keys(item).sort().join(",") === ["dataSignals", "id", "lineRange", "operation", "sinkKind", "targetName"].sort().join(","), "Data lineage item contains unregistered fields");
  }

  for (const item of summary.modelAndProviderBoundaries) {
    invariant(item && typeof item === "object" && !Array.isArray(item), "Provider boundary item must be an object");
    invariant(/^provider-art-[a-f0-9]{24}$/.test(item.id), "Provider boundary item ID is invalid");
    invariant(PROVIDER_KINDS.has(item.providerKind) && ENDPOINT_CLASSIFICATIONS.has(item.endpointClassification), "Provider boundary providerKind or endpointClassification is invalid");
    invariant(SAFE_TOKEN.test(item.modelSpec), "Provider boundary modelSpec is invalid");
    invariant(VERSION_PINNING_STATES.has(item.versionPinning), "Provider boundary versionPinning is invalid");
    invariant(LINE_RANGE_PATTERN.test(item.lineRange), "Provider boundary lineRange is invalid");
    invariant(Array.isArray(item.signals) && item.signals.every((sig) => PROVIDER_BOUNDARY_SIGNALS.has(sig)), "Provider boundary signals are invalid");
    invariant(Object.keys(item).sort().join(",") === ["endpointClassification", "id", "lineRange", "modelSpec", "providerKind", "signals", "versionPinning"].sort().join(","), "Provider boundary item contains unregistered fields");
  }

  for (const item of summary.agentAndAutonomyBoundaries) {
    invariant(item && typeof item === "object" && !Array.isArray(item), "Autonomy boundary item must be an object");
    invariant(/^autonomy-art-[a-f0-9]{24}$/.test(item.id), "Autonomy boundary item ID is invalid");
    invariant(AUTONOMY_BOUNDARY_KINDS.has(item.boundaryKind) && ENFORCEMENT_MODES.has(item.enforcementMode), "Autonomy boundary kind or enforcementMode is invalid");
    invariant(SAFE_TOKEN.test(item.targetName), "Autonomy boundary targetName is invalid");
    invariant(LINE_RANGE_PATTERN.test(item.lineRange), "Autonomy boundary lineRange is invalid");
    invariant(Object.keys(item).sort().join(",") === ["boundaryKind", "enforcementMode", "id", "lineRange", "targetName"].sort().join(","), "Autonomy boundary item contains unregistered fields");
  }

  invariant(Array.isArray(summary.governanceSignals) && summary.governanceSignals.every((sig) => ALL_SIGNAL_SET.has(sig)), "Implementation governanceSignals are invalid");
  invariant(Array.isArray(summary.riskSignals) && summary.riskSignals.every((sig) => RISK_SIGNAL_SET.has(sig) && summary.governanceSignals.includes(sig)), "Implementation riskSignals are invalid");
  invariant(JSON.stringify(summary.limitations) === JSON.stringify(FIXED_LIMITATIONS), "Implementation governance limitations are invalid");
  invariant(Object.keys(summary).sort().join(",") === ["agentAndAutonomyBoundaries", "analysisMethod", "artifactOrigin", "dataLineage", "governanceSignals", "limitations", "modelAndProviderBoundaries", "riskSignals", "sanitizationPolicy", "schemaVersion", "sourceRef"].sort().join(","), "Implementation governance summary contains unregistered fields");
  return summary;
}

export function createImplementationGovernanceEvidenceUnit({ sourceId, sourceHash, path, sourceKind = "CODE", content, assuranceCeiling = "IMPLEMENTED" }) {
  invariant(ASSURANCE_STATES.includes(assuranceCeiling) && assuranceCeiling !== "FORMALLY_APPROVED", "Implementation governance assurance ceiling is invalid");
  const scanned = scanImplementationGovernance({ path, sourceKind, content });
  if (!scanned.dataLineage.length && !scanned.modelAndProviderBoundaries.length && !scanned.agentAndAutonomyBoundaries.length) {
    return null;
  }
  const summary = validateImplementationGovernanceEvidence({
    schemaVersion: IMPLEMENTATION_GOVERNANCE_EVIDENCE_VERSION,
    sourceRef: sourceId,
    artifactOrigin: scanned.artifactOrigin,
    analysisMethod: "LOCAL_DETERMINISTIC_DATAFLOW_AND_BOUNDARY_EXTRACTION",
    sanitizationPolicy: "STRUCTURAL_LINEAGE_AND_BOUNDARY_ARTIFACTS_NO_SECRETS_OR_RAW_VALUES",
    dataLineage: scanned.dataLineage,
    modelAndProviderBoundaries: scanned.modelAndProviderBoundaries,
    agentAndAutonomyBoundaries: scanned.agentAndAutonomyBoundaries,
    governanceSignals: scanned.governanceSignals,
    riskSignals: scanned.riskSignals,
    limitations: [...FIXED_LIMITATIONS]
  });
  const rendered = stableStringify(summary);
  return {
    id: stableId("unit", { sourceId, implementationGovernance: summary }),
    sourceId,
    parentSourceId: sourceId,
    path: `derived/implementation-governance/${stableId("impl-gov", sourceId)}.json`,
    format: "TEXT",
    mimeType: "application/json",
    evidenceKind: "IMPLEMENTATION_GOVERNANCE_EVIDENCE",
    evidenceClass: "DERIVED_OBSERVATION",
    assuranceCeiling,
    locator: "structural-lineage-and-boundary-extraction",
    sha256: sha256(rendered),
    content: rendered,
    sensitivity: [],
    transmissionState: "PENDING_APPROVAL",
    coverage: { sourceHash, method: "FULL_SOURCE_DATAFLOW_AND_BOUNDARY_SCAN" },
    derivation: {
      contractVersion: IMPLEMENTATION_GOVERNANCE_EVIDENCE_VERSION,
      parentSourceId: sourceId,
      parentSha256: sourceHash,
      rawContentIncluded: false
    }
  };
}
