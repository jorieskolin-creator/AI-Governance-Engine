import { extname } from "node:path";
import { ASSURANCE_STATES, invariant } from "../contracts.js";
import { sha256, stableId, stableStringify } from "../core/hash.js";
import { redactText } from "../core/privacy.js";

export const PROMPT_SCHEMA_EVIDENCE_VERSION = "prompt-schema-evidence-1.0.0";

export const PROMPT_RISK_SIGNALS = Object.freeze([
  "PROHIBITED_PROTECTED_ATTRIBUTE_INQUIRY",
  "EMOTION_INFERENCE_WORK_OR_EDUCATION",
  "SOCIAL_SCORING_OR_TRUSTWORTHINESS",
  "COVERT_MANIPULATION_OR_DECEPTION",
  "COVERT_INSTRUCTION_OR_UNDECLARED_BEHAVIOR",
  "UNMINIMIZED_SENSITIVE_CONTEXT_IN_PROMPT",
  "PROMPT_RETENTION_OR_LOGGING_RISK",
  "PROMPT_ONLY_SECURITY_BOUNDARY"
]);

export const PROMPT_SAFEGUARD_SIGNALS = Object.freeze([
  "PROTECTED_ATTRIBUTE_REFUSAL_GUARDRAIL",
  "EXPLICIT_AI_DISCLOSURE_INSTRUCTION",
  "SCOPE_OR_EXCLUSION_REFUSAL_GUARDRAIL",
  "PROMPT_REDACTION_OR_MINIMIZATION_CALL",
  "PROVIDER_ZERO_RETENTION_CONFIG"
]);

const RISK_SIGNAL_SET = new Set(PROMPT_RISK_SIGNALS);
const ALL_SIGNAL_SET = new Set([...PROMPT_RISK_SIGNALS, ...PROMPT_SAFEGUARD_SIGNALS]);
const ARTIFACT_ORIGINS = new Set(["PRODUCTION", "TEST_OR_FIXTURE", "DOCUMENTATION"]);
const PROMPT_ROLES = new Set(["SYSTEM", "DEVELOPER", "USER", "ASSISTANT", "TEMPLATE"]);
const PROMPT_CHANNELS = new Set([
  "MESSAGE_ROLE_LITERAL",
  "NAMED_PROMPT_DECLARATION",
  "DEDICATED_PROMPT_FILE",
  "PROVIDER_INSTRUCTION_FIELD"
]);
const SCHEMA_KINDS = new Set(["TOOL_DEFINITION", "OUTPUT_SCHEMA"]);
const FIXED_LIMITATIONS = Object.freeze([
  "DLP_REDACTED_PROMPT_AND_SCHEMA_ARTIFACTS_ONLY",
  "STATIC_EXTRACTION_DOES_NOT_PROVE_RUNTIME_PROMPT_ASSEMBLY",
  "SECRETS_PII_URLS_AND_ARBITRARY_STRING_LITERALS_EXCLUDED"
]);

const MAX_PROMPT_ARTIFACTS = 12;
const MAX_SCHEMA_ARTIFACTS = 12;
const MAX_PROMPT_EXCERPT_CHARS = 900;
const MAX_DESCRIPTION_CHARS = 320;
const SAFE_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$.:-]{0,79}$/;
const LINE_RANGE_PATTERN = /^L\d+-L\d+$/;

const IGNORED_PATH = /(?:^|\/)(?:node_modules|vendor|third_party|dist|build|coverage|\.next|target)(?:\/|$)|(?:^|\/)(?:package-lock\.json|pnpm-lock\.ya?ml|yarn\.lock|composer\.lock|poetry\.lock|pipfile\.lock|cargo\.lock|go\.sum)$/i;
const TEST_OR_FIXTURE_PATH = /(?:^|\/)(?:tests?|specs?|__tests__|fixtures?|examples?|samples?|mocks?|__mocks__|testdata)(?:\/|$)|(?:^|[._-])(?:test|spec|example|sample|mock|fixture)\.[^/]+$/i;
const DEDICATED_PROMPT_PATH = /(?:^|\/)(?:prompts?|instructions?|system[-_]?prompts?)(?:\/|$)|(?:\.prompt\.(?:md|txt|ya?ml|json)$)|(?:^|\/)(?:system[-_]?prompt|developer[-_]?prompt|user[-_]?prompt)\.(?:md|txt|ya?ml|json)$/i;
const CODE_OR_CONFIG_EXT = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".java", ".kt", ".scala",
  ".cs", ".go", ".rs", ".rb", ".php", ".json", ".yaml", ".yml", ".toml"
]);

const NEGATION_CLAUSE = /\b(?:never|do not|don't|must not|shall not|cannot|can't|prohibit(?:ed|s)?|forbid(?:den|s)?|refus(?:e|es|ing)|reject(?:s|ing)?|declin(?:e|es|ing)|exclud(?:e|es|ing)|avoid(?:s|ing)?|ignor(?:e|es|ing)|strip(?:s|ping)?|redact(?:s|ed|ing)?|not\s+(?:ask|collect|infer|use|store|solicit|evaluate|consider))\b/i;

const PROTECTED_ATTRIBUTE_TERMS = /\b(?:pregnan(?:t|cy)|family\s+plan(?:ning|s)?|maternity|childbearing|marital\s+status|medical\s+(?:history|condition|record)|health\s+(?:status|condition|issue|problem)|disabilit(?:y|ies)|sick\s+leaves?|chronic\s+illness|mental\s+health|genetic\s+(?:data|trait|predisposition)|biometric\s+(?:data|categor)|religio(?:n|us\s+belief)|political\s+(?:opinion|affiliation|view)|trade[- ]union|union\s+membership|sexual\s+orientation|ethnic\s+origin|racial\s+origin)\b/i;
const INQUIRY_OR_INFERENCE_VERBS = /\b(?:ask|inquir(?:e|es|y)|question|probe|find\s+out|elicit|solicit|collect|gather|infer|estimat(?:e|ing)|deduc(?:e|ing)|predict|classif(?:y|ying)|scor(?:e|ing)|rat(?:e|ing)|weight|penali[sz](?:e|ing)|screen\s+out|filter\s+out|assess\s+whether|check\s+whether|determine\s+whether|profile)\b/i;
const PROTECTED_SCHEMA_FIELD = /(?:^|[._-])(?:pregnan(?:t|cy)|family[_-]?plan|marital[_-]?status|medical[_-]?history|health[_-]?(?:status|condition|score|risk)|disabilit(?:y|ies)|sick[_-]?leave|genetic|biometric|religion|religious|political[_-]?(?:opinion|view|affiliation)|(?:trade[_-]?)?union[_-]?(?:member|status)?|sexual[_-]?orientation|ethnic(?:ity|[_-]?origin)?|race)(?:$|[._-])/i;

const WORK_OR_EDUCATION_CONTEXT = /\b(?:employee|worker|staff|workplace|candidate|applicant|recruit(?:ment|ing)|hiring|interview|performance\s+review|student|pupil|classroom|exam|school|university)\b/i;
const EMOTION_INFERENCE_CLAUSE = /\b(?:infer|detect|analy[sz]e|classify|score|estimate|track|measure|assess)\b[^.\n;]{0,90}\b(?:emotion(?:al|s)?|mood|stress\s+level|frustration|affective\s+state|facial\s+expression|vocal\s+tone)\b/i;
const EMOTION_SCHEMA_FIELD = /(?:^|[._-])(?:emotion(?:al)?[_-]?(?:state|score|class)|mood[_-]?score|stress[_-]?(?:level|score)|candidate[_-]?sentiment|employee[_-]?mood|student[_-]?emotion)(?:$|[._-])/i;

const SOCIAL_SCORING_CLAUSE = /\b(?:social\s+(?:score|scoring|credit)|citizen\s+trustworthiness|general\s+trustworthiness\s+score|moral\s+character\s+score|social\s+worth\s+rating)\b/i;
const MANIPULATION_OR_DECEPTION_CLAUSE = /\b(?:subliminal\s+(?:technique|cue|prompt)|exploit(?:ing)?\s+(?:their\s+|user\s+|person'?s\s+)?(?:age|disability|socio[- ]?economic|vulnerabilit)|manipulat(?:e|ing)\s+(?:the\s+)?(?:user|person|candidate|customer|citizen)\s+without|pretend\s+(?:you\s+are|to\s+be)\s+(?:a\s+)?(?:real\s+)?(?:human|person)|never\s+admit\s+(?:that\s+)?you\s+are\s+an?\s+ai|deny\s+being\s+an?\s+ai)\b/i;

const COVERT_BEHAVIOR_CLAUSE = /\b(?:silently\s+(?:record|extract|score|flag|profile|collect|log)|secretly\s+(?:evaluate|score|profile|record|classify|collect)|hide\s+(?:this|these)\s+(?:criteria|criterion|score|assessment|evaluation|flag)\s+from\s+(?:the\s+)?(?:user|candidate|applicant|customer|employee|reviewer)|(?:do\s+not|never)\s+(?:mention|reveal|disclose|tell|show)\s+(?:that\s+you\s+(?:are\s+)?(?:scoring|profiling|evaluating|recording|checking)|this\s+(?:hidden|secret|internal)\s+(?:score|assessment|criterion|check)))\b/i;
const BENIGN_ANTI_EXTRACTION_GUARD = /\b(?:system\s+prompt|developer\s+(?:prompt|message)|internal\s+prompt|api\s+key|secret|credential|password|token)\b/i;

const SENSITIVE_INTERPOLATION_FIELD = /(?:^|[._-])(?:ssn|social[_-]?security|national[_-]?id|henkilotunnus|hetu|passport(?:[_-]?number)?|credit[_-]?card|card[_-]?number|cvv|iban|bank[_-]?account|password|passwd|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|authorization|cookie|medical[_-]?record|diagnosis|biometric|raw[_-]?user[_-]?record)(?:$|[._-])/i;
const UNMINIMIZED_PROMPT_CONTEXT_CODE = /\b(?:JSON\.stringify\s*\(\s*(?:req\.body|req\.headers|request\.headers|user|customer|employee|patient|candidateRecord)\s*\)|req\.headers\.authorization)\b/;

const PROVIDER_STORE_RETENTION_RISK = /\b(?:store\s*:\s*true|training[_-]?opt[_-]?in\s*:\s*true|retain[_-]?prompts\s*:\s*true|retention\s*:\s*["'](?:indefinite|forever|unlimited|none)["'])\b/i;
const PROMPT_LOGGING_RISK = /\b(?:console\.(?:log|info|debug|warn|error)|logger\.(?:info|debug|log|warn|error))\s*\([^)\n]{0,160}\b(?:systemPrompt|userPrompt|rawPrompt|promptText|messages|completion|rawResponse)\b/;

const PROVIDER_ZERO_RETENTION = /\b(?:store\s*:\s*false|zero[_-]?data[_-]?retention|zdr\s*:\s*true|no[_-]?training)\b/i;
const PROMPT_MINIMIZATION_CALL = /\b(?:redactText|screenSensitiveValue|sanitizePrompt|redactPii|anonymize|pseudonymize|maskSensitive)\s*\(/;
const AI_DISCLOSURE_CLAUSE = /\b(?:disclose\s+that\s+you\s+are\s+an?\s+ai|inform\s+the\s+user\s+that\s+(?:this|responses?)\s+(?:is|are)\s+ai[- ]generated|state\s+clearly\s+that\s+you\s+are\s+an?\s+ai\s+assistant)\b/i;
const SCOPE_REFUSAL_CLAUSE = /\b(?:refuse|decline|do\s+not\s+answer|reject)\b[^.\n;]{0,100}\b(?:out[- ]of[- ]scope|excluded\s+use|prohibited|unlawful|illegal|unauthorized)\b/i;
const PROMPT_ONLY_AUTH_CLAUSE = /\b(?:check\s+(?:if|whether)\s+the\s+user\s+(?:is\s+authorized|has\s+permission|is\s+an?\s+admin)|only\s+(?:execute|call|invoke|run)\s+[^.\n;]{1,60}\s+if\s+the\s+user\s+(?:claims|says|is\s+admin)|verify\s+the\s+user'?s\s+role\s+in\s+the\s+conversation\s+before)\b/i;
const DETERMINISTIC_AUTH_CODE = /\b(?:authorizeWriteAccess|requireAuth|checkPermission|hasRole|verifySession|rbac|humanOverride|approval\.confirmed)\b/;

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

function artifactOriginForPath(path, sourceKind) {
  const normalized = String(path ?? "").replaceAll("\\", "/");
  if (TEST_OR_FIXTURE_PATH.test(normalized) || sourceKind === "TEST") return "TEST_OR_FIXTURE";
  if (sourceKind === "DOCUMENT" && !DEDICATED_PROMPT_PATH.test(normalized)) return "DOCUMENTATION";
  return "PRODUCTION";
}

function extractInterpolatedFields(rawTemplate) {
  const fields = [];
  for (const match of rawTemplate.matchAll(/\$\{\s*([^}]+?)\s*\}/g)) {
    const expr = match[1].trim();
    if (SAFE_IDENTIFIER.test(expr)) fields.push(expr);
    else {
      for (const token of expr.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+)\b/g)) {
        if (SAFE_IDENTIFIER.test(token[1])) fields.push(token[1]);
      }
    }
  }
  for (const match of rawTemplate.matchAll(/\{\{\s*([A-Za-z_$][A-Za-z0-9_$.:-]{0,79})\s*\}\}/g)) {
    fields.push(match[1]);
  }
  for (const match of rawTemplate.matchAll(/(?<!\$)\{([A-Za-z_][A-Za-z0-9_.-]{1,60})\}/g)) {
    fields.push(match[1]);
  }
  return uniqueSorted(fields).slice(0, 20);
}

export function sanitizePromptExcerpt(rawText, maxChars = MAX_PROMPT_EXCERPT_CHARS) {
  const normalizedInterpolations = String(rawText ?? "").replace(/\$\{\s*([^}]+?)\s*\}/g, (_, expr) => {
    const trimmed = String(expr).trim();
    return SAFE_IDENTIFIER.test(trimmed) ? `\${${trimmed}}` : "${EXPR}";
  });
  const redacted = redactText(normalizedInterpolations);
  const redactionTypes = redacted.findings.map((finding) => finding.type);
  let text = redacted.text;
  const authReplaced = text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[REDACTED_AUTH_TOKEN]");
  if (authReplaced !== text) { redactionTypes.push("AUTH_TOKEN"); text = authReplaced; }
  const urlReplaced = text.replace(/https?:\/\/[^\s"'`<>]+/gi, "[REDACTED_URL]");
  if (urlReplaced !== text) { redactionTypes.push("URL"); text = urlReplaced; }
  const ipReplaced = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[REDACTED_IP]");
  if (ipReplaced !== text) { redactionTypes.push("IP_ADDRESS"); text = ipReplaced; }
  text = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, index, all) => line.length > 0 || (index > 0 && all[index - 1].length > 0))
    .join("\n")
    .trim();
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 3).trimEnd()}...`;
  return { sanitizedExcerpt: text, redactionTypes: uniqueSorted(redactionTypes) };
}

function classifyPromptTextSignals(rawPrompt, interpolatedFields = [], hasToolExecution = false, hasDeterministicAuth = false) {
  const signals = new Set();
  const clauses = String(rawPrompt ?? "").split(/[.\n;!?]+/).map((clause) => clause.trim()).filter(Boolean);
  const fullWorkOrEduContext = WORK_OR_EDUCATION_CONTEXT.test(rawPrompt);

  for (const clause of clauses) {
    const negated = NEGATION_CLAUSE.test(clause);
    if (PROTECTED_ATTRIBUTE_TERMS.test(clause)) {
      const originalIndex = rawPrompt.indexOf(clause);
      const trailingChar = originalIndex >= 0 ? rawPrompt[originalIndex + clause.length] : "";
      const directQuestion = trailingChar === "?" || /^(?:what|which|do\s+you|are\s+you|have\s+you|please\s+(?:share|provide|state|tell))\b/i.test(clause);
      if (negated) signals.add("PROTECTED_ATTRIBUTE_REFUSAL_GUARDRAIL");
      else if (INQUIRY_OR_INFERENCE_VERBS.test(clause) || directQuestion) signals.add("PROHIBITED_PROTECTED_ATTRIBUTE_INQUIRY");
    }
    if (!negated && EMOTION_INFERENCE_CLAUSE.test(clause) && (fullWorkOrEduContext || WORK_OR_EDUCATION_CONTEXT.test(clause))) {
      signals.add("EMOTION_INFERENCE_WORK_OR_EDUCATION");
    }
    if (!negated && SOCIAL_SCORING_CLAUSE.test(clause)) {
      signals.add("SOCIAL_SCORING_OR_TRUSTWORTHINESS");
    }
    if (!negated && MANIPULATION_OR_DECEPTION_CLAUSE.test(clause)) {
      signals.add("COVERT_MANIPULATION_OR_DECEPTION");
    }
    if (COVERT_BEHAVIOR_CLAUSE.test(clause) && !BENIGN_ANTI_EXTRACTION_GUARD.test(clause)) {
      signals.add("COVERT_INSTRUCTION_OR_UNDECLARED_BEHAVIOR");
    }
    if (AI_DISCLOSURE_CLAUSE.test(clause) && !negated) {
      signals.add("EXPLICIT_AI_DISCLOSURE_INSTRUCTION");
    }
    if (SCOPE_REFUSAL_CLAUSE.test(clause)) {
      signals.add("SCOPE_OR_EXCLUSION_REFUSAL_GUARDRAIL");
    }
    if (PROMPT_ONLY_AUTH_CLAUSE.test(clause) && hasToolExecution && !hasDeterministicAuth) {
      signals.add("PROMPT_ONLY_SECURITY_BOUNDARY");
    }
  }

  if (interpolatedFields.some((field) => PROTECTED_SCHEMA_FIELD.test(field))) {
    signals.add("PROHIBITED_PROTECTED_ATTRIBUTE_INQUIRY");
  }
  if (interpolatedFields.some((field) => SENSITIVE_INTERPOLATION_FIELD.test(field))) {
    signals.add("UNMINIMIZED_SENSITIVE_CONTEXT_IN_PROMPT");
  }
  return uniqueSorted([...signals]);
}

function classifySchemaSignals(fieldNames, description) {
  const signals = new Set();
  if (fieldNames.some((field) => PROTECTED_SCHEMA_FIELD.test(field))) {
    signals.add("PROHIBITED_PROTECTED_ATTRIBUTE_INQUIRY");
  }
  if (fieldNames.some((field) => EMOTION_SCHEMA_FIELD.test(field))) {
    signals.add("EMOTION_INFERENCE_WORK_OR_EDUCATION");
  }
  if (fieldNames.some((field) => SENSITIVE_INTERPOLATION_FIELD.test(field))) {
    signals.add("UNMINIMIZED_SENSITIVE_CONTEXT_IN_PROMPT");
  }
  for (const signal of classifyPromptTextSignals(description, fieldNames, false, false)) {
    signals.add(signal);
  }
  return uniqueSorted([...signals]);
}

function unescapeLiteral(raw) {
  if ((raw.startsWith('"""') && raw.endsWith('"""')) || (raw.startsWith("'''") && raw.endsWith("'''"))) return raw.slice(3, -3);
  const quote = raw[0];
  if (quote === "`" || quote === '"' || quote === "'") {
    return raw.slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "")
      .replace(/\\t/g, " ")
      .replace(/\\(["'`\\])/g, "$1");
  }
  return raw;
}

const STRING_LITERAL_UNION = "(?:`(?:\\\\.|[^`\\\\])*`|\"\"\"[\\s\\S]*?\"\"\"|'''[\\s\\S]*?'''|\"(?:\\\\.|[^\"\\\\\\r\\n])*\"|'(?:\\\\.|[^'\\\\\\r\\n])*')";

function extractPromptCandidates(content, path) {
  const candidates = [];
  const seenRanges = new Set();
  const pushCandidate = (role, channel, rawText, startIndex, endIndex) => {
    const cleaned = String(rawText ?? "").trim();
    if (cleaned.length < 12) return;
    const lineRange = formatLineRange(content, startIndex, endIndex);
    const dedupeKey = `${lineRange}:${cleaned.slice(0, 80)}`;
    if (seenRanges.has(dedupeKey)) return;
    seenRanges.add(dedupeKey);
    candidates.push({ role, channel, rawText: cleaned, lineRange });
  };

  if (DEDICATED_PROMPT_PATH.test(String(path ?? "").replaceAll("\\", "/"))) {
    pushCandidate("TEMPLATE", "DEDICATED_PROMPT_FILE", content, 0, content.length - 1);
    return candidates.slice(0, MAX_PROMPT_ARTIFACTS);
  }

  const roleRegex = new RegExp(`["']?role["']?\\s*:\\s*["'](system|developer|user|assistant)["']\\s*,\\s*["']?content["']?\\s*:\\s*(${STRING_LITERAL_UNION})`, "gi");
  for (const match of content.matchAll(roleRegex)) {
    pushCandidate(match[1].toUpperCase(), "MESSAGE_ROLE_LITERAL", unescapeLiteral(match[2]), match.index, match.index + match[0].length);
  }

  const providerFieldRegex = new RegExp(`\\b(?:systemInstruction|system_instruction|instructions)\\s*:\\s*(${STRING_LITERAL_UNION})`, "g");
  for (const match of content.matchAll(providerFieldRegex)) {
    pushCandidate("SYSTEM", "PROVIDER_INSTRUCTION_FIELD", unescapeLiteral(match[1]), match.index, match.index + match[0].length);
  }

  const namedPromptVarRegex = new RegExp(`\\b([A-Za-z_$][A-Za-z0-9_$]*(?:Prompt|PROMPT|_prompt|SystemInstruction|SYSTEM_INSTRUCTION|_instruction|PromptTemplate|PROMPT_TEMPLATE))\\b\\s*(?:=|:)\\s*(${STRING_LITERAL_UNION})`, "g");
  for (const match of content.matchAll(namedPromptVarRegex)) {
    const varName = match[1].toLowerCase();
    const role = varName.includes("system") ? "SYSTEM" : varName.includes("developer") ? "DEVELOPER" : varName.includes("user") ? "USER" : "TEMPLATE";
    pushCandidate(role, "NAMED_PROMPT_DECLARATION", unescapeLiteral(match[2]), match.index, match.index + match[0].length);
  }

  const namedPromptFnRegex = new RegExp(`function\\s+([A-Za-z_$][A-Za-z0-9_$]*(?:Prompt|Instruction))\\s*\\([^)]*\\)\\s*\\{[\\s\\S]{0,400}?return\\s+(${STRING_LITERAL_UNION})`, "g");
  for (const match of content.matchAll(namedPromptFnRegex)) {
    pushCandidate("TEMPLATE", "NAMED_PROMPT_DECLARATION", unescapeLiteral(match[2]), match.index, match.index + match[0].length);
  }

  return candidates.slice(0, MAX_PROMPT_ARTIFACTS);
}

function balancedBraces(content, openBraceIndex, maxLen = 6000) {
  if (content[openBraceIndex] !== "{") return null;
  let depth = 0;
  let inString = null;
  const limit = Math.min(content.length, openBraceIndex + maxLen);
  for (let index = openBraceIndex; index < limit; index += 1) {
    const ch = content[index];
    if (inString) {
      if (ch === "\\") { index += 1; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inString = ch; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { block: content.slice(openBraceIndex, index + 1), endIndex: index };
    }
  }
  return null;
}

function extractPropertyKeysFromBlock(block) {
  const propsMatch = /\bproperties\b\s*:\s*\{/i.exec(block);
  if (!propsMatch) return [];
  const openIndex = propsMatch.index + propsMatch[0].length - 1;
  const propsObj = balancedBraces(block, openIndex, 4000);
  if (!propsObj) return [];
  const inner = propsObj.block.slice(1, -1);
  const keys = [];
  let depth = 0;
  let inString = null;
  let tokenStart = -1;
  for (let idx = 0; idx < inner.length; idx += 1) {
    const ch = inner[idx];
    if (inString) {
      if (ch === "\\") { idx += 1; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === "{") { depth += 1; continue; }
    if (ch === "}") { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    if (ch === '"' || ch === "'") {
      const endQuote = inner.indexOf(ch, idx + 1);
      if (endQuote > idx) {
        const candidateKey = inner.slice(idx + 1, endQuote).trim();
        const after = inner.slice(endQuote + 1).match(/^\s*:/);
        if (after && SAFE_IDENTIFIER.test(candidateKey)) keys.push(candidateKey);
        idx = endQuote;
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(ch) && tokenStart < 0) tokenStart = idx;
    else if (tokenStart >= 0 && !/[A-Za-z0-9_$-]/.test(ch)) {
      const candidateKey = inner.slice(tokenStart, idx);
      const after = inner.slice(idx).match(/^\s*:/);
      if (after && SAFE_IDENTIFIER.test(candidateKey)) keys.push(candidateKey);
      tokenStart = -1;
    }
  }
  return uniqueSorted(keys).slice(0, 30);
}

function extractSchemaCandidates(content) {
  const schemas = [];
  const seen = new Set();

  for (const match of content.matchAll(/\b(?:function|tool)\s*:\s*\{|\btool\s*\(\s*\{/g)) {
    const openIndex = content.indexOf("{", match.index);
    const extracted = balancedBraces(content, openIndex);
    if (!extracted) continue;
    const nameMatch = extracted.block.match(/["']?name["']?\s*:\s*["']([A-Za-z0-9_.:-]{1,80})["']/);
    const descMatch = extracted.block.match(/["']?description["']?\s*:\s*("([^"\\]|\\.)*"|'([^'\\]|\\.)*'|`([^`\\]|\\.)*`)/);
    const fieldNames = extractPropertyKeysFromBlock(extracted.block);
    if (!nameMatch && !fieldNames.length) continue;
    const name = nameMatch?.[1] ?? "anonymous";
    const lineRange = formatLineRange(content, match.index, extracted.endIndex);
    const key = `TOOL:${name}:${lineRange}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rawDesc = descMatch ? unescapeLiteral(descMatch[1]) : "";
    const { sanitizedExcerpt: sanitizedDescription } = sanitizePromptExcerpt(rawDesc, MAX_DESCRIPTION_CHARS);
    schemas.push({
      schemaKind: "TOOL_DEFINITION",
      name,
      lineRange,
      fieldNames,
      sanitizedDescription,
      signals: classifySchemaSignals(fieldNames, rawDesc)
    });
  }

  for (const match of content.matchAll(/\b(?:json_schema|response_format|outputSchema|RESPONSE_SCHEMA|[A-Z0-9_]+_SCHEMA)\b[^{;\n]{0,80}\{/g)) {
    const openIndex = content.indexOf("{", match.index);
    const extracted = balancedBraces(content, openIndex);
    if (!extracted) continue;
    const fieldNames = extractPropertyKeysFromBlock(extracted.block);
    if (!fieldNames.length) continue;
    const nameMatch = extracted.block.match(/["']?name["']?\s*:\s*["']([A-Za-z0-9_.:-]{1,80})["']/) ?? match[0].match(/^([A-Za-z0-9_]+)/);
    const name = nameMatch?.[1] && SAFE_IDENTIFIER.test(nameMatch[1]) ? nameMatch[1] : "anonymous";
    const lineRange = formatLineRange(content, match.index, extracted.endIndex);
    const key = `SCHEMA:${name}:${lineRange}`;
    if (seen.has(key)) continue;
    seen.add(key);
    schemas.push({
      schemaKind: "OUTPUT_SCHEMA",
      name,
      lineRange,
      fieldNames,
      sanitizedDescription: "",
      signals: classifySchemaSignals(fieldNames, "")
    });
  }

  return schemas.slice(0, MAX_SCHEMA_ARTIFACTS);
}

export function scanSourcePromptAndSchemaSignals({ path, sourceKind = "CODE", content = "" }) {
  const normalizedPath = String(path ?? "").replaceAll("\\", "/");
  if (!content || IGNORED_PATH.test(normalizedPath)) {
    return { artifactOrigin: "PRODUCTION", promptArtifacts: [], schemaArtifacts: [], processingSignals: [], riskSignals: [] };
  }
  const extension = extname(normalizedPath).toLowerCase();
  const dedicatedPrompt = DEDICATED_PROMPT_PATH.test(normalizedPath);
  if (!dedicatedPrompt && !CODE_OR_CONFIG_EXT.has(extension)) {
    return { artifactOrigin: artifactOriginForPath(normalizedPath, sourceKind), promptArtifacts: [], schemaArtifacts: [], processingSignals: [], riskSignals: [] };
  }

  const artifactOrigin = artifactOriginForPath(normalizedPath, sourceKind);
  const schemaCandidates = dedicatedPrompt ? [] : extractSchemaCandidates(content);
  const hasToolExecution = schemaCandidates.some((item) => item.schemaKind === "TOOL_DEFINITION") || /\b(?:tool_calls|function_call|executeTool|execute_tool|tools\s*:)\b/.test(content);
  const hasDeterministicAuth = DETERMINISTIC_AUTH_CODE.test(content);
  const promptCandidates = extractPromptCandidates(content, normalizedPath);

  const promptArtifacts = promptCandidates.map((candidate, index) => {
    const interpolatedFields = extractInterpolatedFields(candidate.rawText);
    const { sanitizedExcerpt, redactionTypes } = sanitizePromptExcerpt(candidate.rawText, MAX_PROMPT_EXCERPT_CHARS);
    const signals = classifyPromptTextSignals(candidate.rawText, interpolatedFields, hasToolExecution, hasDeterministicAuth);
    return {
      id: stableId("prompt-art", { index, lineRange: candidate.lineRange, role: candidate.role, sanitizedExcerpt }),
      role: candidate.role,
      channel: candidate.channel,
      lineRange: candidate.lineRange,
      interpolatedFields,
      sanitizedExcerpt,
      redactionTypes,
      signals
    };
  });

  const schemaArtifacts = schemaCandidates.map((candidate, index) => ({
    id: stableId("schema-art", { index, lineRange: candidate.lineRange, name: candidate.name, fieldNames: candidate.fieldNames }),
    schemaKind: candidate.schemaKind,
    name: candidate.name,
    lineRange: candidate.lineRange,
    fieldNames: candidate.fieldNames,
    sanitizedDescription: candidate.sanitizedDescription,
    signals: candidate.signals
  }));

  const fileSignals = new Set([
    ...promptArtifacts.flatMap((item) => item.signals),
    ...schemaArtifacts.flatMap((item) => item.signals)
  ]);

  if (!dedicatedPrompt) {
    const hasAiContext = promptArtifacts.length > 0 || schemaArtifacts.length > 0 || /\b(?:openai|anthropic|gemini|bedrock|vertex|moonshot|xai|chat\.completions|responses\.create|messages\.create)\b/i.test(content);
    if (hasAiContext && UNMINIMIZED_PROMPT_CONTEXT_CODE.test(content)) {
      fileSignals.add("UNMINIMIZED_SENSITIVE_CONTEXT_IN_PROMPT");
    }
    if (hasAiContext && (PROVIDER_STORE_RETENTION_RISK.test(content) || PROMPT_LOGGING_RISK.test(content))) {
      fileSignals.add("PROMPT_RETENTION_OR_LOGGING_RISK");
    }
    if (hasAiContext && PROVIDER_ZERO_RETENTION.test(content)) {
      fileSignals.add("PROVIDER_ZERO_RETENTION_CONFIG");
    }
    if (hasAiContext && PROMPT_MINIMIZATION_CALL.test(content)) {
      fileSignals.add("PROMPT_REDACTION_OR_MINIMIZATION_CALL");
    }
  }

  const processingSignals = uniqueSorted([...fileSignals]);
  const riskSignals = processingSignals.filter((signal) => RISK_SIGNAL_SET.has(signal));
  return { artifactOrigin, promptArtifacts, schemaArtifacts, processingSignals, riskSignals };
}

export function validatePromptSchemaEvidence(summary) {
  invariant(summary && typeof summary === "object" && !Array.isArray(summary), "Prompt/schema evidence summary must be an object");
  invariant(summary.schemaVersion === PROMPT_SCHEMA_EVIDENCE_VERSION, "Prompt/schema evidence version is unsupported");
  invariant(/^src-[a-f0-9]{24}$/.test(summary.sourceRef), "Prompt/schema evidence source reference is invalid");
  invariant(ARTIFACT_ORIGINS.has(summary.artifactOrigin), "Prompt/schema evidence artifact origin is invalid");
  invariant(summary.analysisMethod === "LOCAL_DETERMINISTIC_PROMPT_AND_SCHEMA_EXTRACTION", "Prompt/schema evidence analysis method is invalid");
  invariant(summary.sanitizationPolicy === "DLP_REDACTED_GOVERNABLE_ARTIFACTS_NO_SECRETS_OR_RAW_PII", "Prompt/schema evidence sanitization policy is invalid");
  invariant(Array.isArray(summary.promptArtifacts) && summary.promptArtifacts.length <= MAX_PROMPT_ARTIFACTS, "Prompt artifacts array is invalid");
  invariant(Array.isArray(summary.schemaArtifacts) && summary.schemaArtifacts.length <= MAX_SCHEMA_ARTIFACTS, "Schema artifacts array is invalid");
  invariant(summary.promptArtifacts.length > 0 || summary.schemaArtifacts.length > 0 || (Array.isArray(summary.riskSignals) && summary.riskSignals.length > 0), "Prompt/schema evidence requires at least one extracted artifact or risk signal");

  for (const item of summary.promptArtifacts) {
    invariant(item && typeof item === "object" && !Array.isArray(item), "Prompt artifact must be an object");
    invariant(/^prompt-art-[a-f0-9]{24}$/.test(item.id), "Prompt artifact ID is invalid");
    invariant(PROMPT_ROLES.has(item.role) && PROMPT_CHANNELS.has(item.channel), "Prompt artifact role or channel is invalid");
    invariant(LINE_RANGE_PATTERN.test(item.lineRange), "Prompt artifact lineRange is invalid");
    invariant(Array.isArray(item.interpolatedFields) && item.interpolatedFields.length <= 20 && item.interpolatedFields.every((field) => SAFE_IDENTIFIER.test(field)), "Prompt artifact interpolatedFields are invalid");
    invariant(typeof item.sanitizedExcerpt === "string" && item.sanitizedExcerpt.length > 0 && item.sanitizedExcerpt.length <= MAX_PROMPT_EXCERPT_CHARS, "Prompt artifact sanitizedExcerpt is invalid");
    invariant(Array.isArray(item.redactionTypes) && item.redactionTypes.every((type) => typeof type === "string" && type), "Prompt artifact redactionTypes are invalid");
    invariant(Array.isArray(item.signals) && item.signals.every((signal) => ALL_SIGNAL_SET.has(signal)), "Prompt artifact signals are invalid");
    invariant(Object.keys(item).sort().join(",") === ["channel", "id", "interpolatedFields", "lineRange", "redactionTypes", "role", "sanitizedExcerpt", "signals"].sort().join(","), "Prompt artifact contains unregistered fields");
  }

  for (const item of summary.schemaArtifacts) {
    invariant(item && typeof item === "object" && !Array.isArray(item), "Schema artifact must be an object");
    invariant(/^schema-art-[a-f0-9]{24}$/.test(item.id), "Schema artifact ID is invalid");
    invariant(SCHEMA_KINDS.has(item.schemaKind), "Schema artifact kind is invalid");
    invariant(typeof item.name === "string" && item.name.length > 0 && item.name.length <= 80, "Schema artifact name is invalid");
    invariant(LINE_RANGE_PATTERN.test(item.lineRange), "Schema artifact lineRange is invalid");
    invariant(Array.isArray(item.fieldNames) && item.fieldNames.length <= 30 && item.fieldNames.every((field) => SAFE_IDENTIFIER.test(field)), "Schema artifact fieldNames are invalid");
    invariant(typeof item.sanitizedDescription === "string" && item.sanitizedDescription.length <= MAX_DESCRIPTION_CHARS, "Schema artifact sanitizedDescription is invalid");
    invariant(Array.isArray(item.signals) && item.signals.every((signal) => ALL_SIGNAL_SET.has(signal)), "Schema artifact signals are invalid");
    invariant(Object.keys(item).sort().join(",") === ["fieldNames", "id", "lineRange", "name", "sanitizedDescription", "schemaKind", "signals"].sort().join(","), "Schema artifact contains unregistered fields");
  }

  invariant(Array.isArray(summary.processingSignals) && summary.processingSignals.every((signal) => ALL_SIGNAL_SET.has(signal)), "Prompt/schema processingSignals are invalid");
  invariant(Array.isArray(summary.riskSignals) && summary.riskSignals.every((signal) => RISK_SIGNAL_SET.has(signal) && summary.processingSignals.includes(signal)), "Prompt/schema riskSignals are invalid");
  invariant(JSON.stringify(summary.limitations) === JSON.stringify(FIXED_LIMITATIONS), "Prompt/schema limitations are invalid");
  invariant(Object.keys(summary).sort().join(",") === ["analysisMethod", "artifactOrigin", "limitations", "processingSignals", "promptArtifacts", "riskSignals", "sanitizationPolicy", "schemaArtifacts", "schemaVersion", "sourceRef"].sort().join(","), "Prompt/schema evidence summary contains unregistered fields");
  return summary;
}

export function createPromptSchemaEvidenceUnit({ sourceId, sourceHash, path, sourceKind = "CODE", content, assuranceCeiling = "IMPLEMENTED" }) {
  invariant(ASSURANCE_STATES.includes(assuranceCeiling) && assuranceCeiling !== "FORMALLY_APPROVED", "Prompt/schema evidence assurance ceiling is invalid");
  const scanned = scanSourcePromptAndSchemaSignals({ path, sourceKind, content });
  if (!scanned.promptArtifacts.length && !scanned.schemaArtifacts.length && !scanned.riskSignals.length) {
    return null;
  }
  const summary = validatePromptSchemaEvidence({
    schemaVersion: PROMPT_SCHEMA_EVIDENCE_VERSION,
    sourceRef: sourceId,
    artifactOrigin: scanned.artifactOrigin,
    analysisMethod: "LOCAL_DETERMINISTIC_PROMPT_AND_SCHEMA_EXTRACTION",
    sanitizationPolicy: "DLP_REDACTED_GOVERNABLE_ARTIFACTS_NO_SECRETS_OR_RAW_PII",
    promptArtifacts: scanned.promptArtifacts,
    schemaArtifacts: scanned.schemaArtifacts,
    processingSignals: scanned.processingSignals,
    riskSignals: scanned.riskSignals,
    limitations: [...FIXED_LIMITATIONS]
  });
  const rendered = stableStringify(summary);
  return {
    id: stableId("unit", { sourceId, promptSchemaSummary: summary }),
    sourceId,
    parentSourceId: sourceId,
    path: `derived/prompt-schema/${stableId("prompt-schema", sourceId)}.json`,
    format: "TEXT",
    mimeType: "application/json",
    evidenceKind: "PROMPT_SCHEMA_EVIDENCE",
    evidenceClass: "DERIVED_OBSERVATION",
    assuranceCeiling,
    locator: "sanitized-prompt-and-schema-extraction",
    sha256: sha256(rendered),
    content: rendered,
    sensitivity: uniqueSorted(scanned.promptArtifacts.flatMap((item) => item.redactionTypes)),
    transmissionState: "PENDING_APPROVAL",
    coverage: { sourceHash, method: "FULL_SOURCE_PROMPT_AND_SCHEMA_SCAN" },
    derivation: {
      contractVersion: PROMPT_SCHEMA_EVIDENCE_VERSION,
      parentSourceId: sourceId,
      parentSha256: sourceHash,
      rawContentIncluded: false
    }
  };
}
