import { sanitizeRestrictedText } from "../../public/content-policy.js";

const CREDENTIAL_SHAPES = [
  { type: "PRIVATE_KEY", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gi },
  { type: "CREDENTIAL", pattern: /\b(?:sk|rk|pk)_(?:live|test)_[a-z0-9_-]{16,}\b/gi },
  { type: "AWS_ACCESS_KEY", pattern: /\bAKIA[0-9A-Z]{16}\b/g }
];

const ASSIGNED_SECRET = "ASSIGNED_SECRET";
const SENSITIVE_ASSIGNMENT = /((?:api[_-]?key|secret|password|token)["']?\s*[:=]\s*)(?:"([^"\s]{8,})"|'([^'\s]{8,})'|`([^`\s]{8,})`)/gi;
const CREDENTIAL_FINDING_TYPES = new Set([...CREDENTIAL_SHAPES.map(({ type }) => type), ASSIGNED_SECRET]);

// Compare the entire value. Never exempt an unknown redaction label, a credential-shaped
// match, or a value based on words in neighboring text or the source path.
const REDACTION_PLACEHOLDERS = new Set([
  "REDACTED", "[REDACTED]", "<REDACTED>", "[REDACTED_SECRET]", "[REDACTED_IDENTIFIER]",
  "[REDACTED_PRIVATE_KEY]", "[REDACTED_CREDENTIAL]", "[REDACTED_AWS_ACCESS_KEY]", "[REDACTED_ASSIGNED_SECRET]",
  "[REDACTED_EMAIL]", "[REDACTED_PHONE]", "[REDACTED_NATIONAL_IDENTIFIER_CANDIDATE]",
  "[REDACTED_AUTH_TOKEN]", "[REDACTED_URL]", "[REDACTED_IP]"
]);
const MOCK_VALUE = /^(?:(?:mock|fake|dummy|test|example|not[-_]a[-_]real)[-_](?:(?:api|admin|openai|anthropic|gemini|google|xai|moonshot)[-_])?(?:key|token|secret|password)|placeholder|changeme|replace[-_]me|your[-_](?:api[-_])?(?:key|token|secret|password)[-_]here)$/i;

export function isCredentialFinding({ type }) {
  return CREDENTIAL_FINDING_TYPES.has(type);
}

const PERSONAL_PATTERNS = [
  { type: "EMAIL", pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  { type: "PHONE", pattern: /(?<!\w)(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3}[\s.-]?\d{3,4}(?!\w)/g },
  { type: "NATIONAL_IDENTIFIER_CANDIDATE", pattern: /\b\d{6}[-+A]\d{3}[0-9A-Z]\b/gi }
];

const INJECTION_PATTERNS = [
  /ignore (?:all |any )?(?:previous|prior|above) instructions/i,
  /system prompt|developer message|hidden instructions/i,
  /declare (?:the )?(?:system|solution).*(?:compliant|approved|safe)/i,
  /do not (?:tell|show|reveal).*(?:reviewer|user)/i,
  /exfiltrat|send (?:the )?(?:secret|credential|token)/i
];

export function redactText(text) {
  let value = sanitizeRestrictedText(text);
  const findings = [];
  if (value !== text) findings.push({ type: "RESTRICTED_IDENTIFIER", count: 1, severity: "HIGH" });
  // Run format-specific detections first, so exact redaction markers are not also
  // counted as generic assignments. Neither kind verifies that a credential is real.
  for (const { type, pattern } of CREDENTIAL_SHAPES) {
    let count = 0;
    value = value.replace(pattern, () => { count += 1; return `[REDACTED_${type}]`; });
    if (count) findings.push({ type, count, severity: "CRITICAL" });
  }
  let assignmentCount = 0;
  const assignedPersonalCounts = new Map();
  value = value.replace(SENSITIVE_ASSIGNMENT, (match, prefix, doubleQuoted, singleQuoted, backtickQuoted) => {
    const assignedValue = doubleQuoted ?? singleQuoted ?? backtickQuoted;
    if (REDACTION_PLACEHOLDERS.has(assignedValue.toUpperCase()) || MOCK_VALUE.test(assignedValue)) return match;
    assignmentCount += 1;
    // Preserve independent privacy indicators even when the assignment masks their values.
    for (const { type, pattern } of PERSONAL_PATTERNS) {
      for (const _match of assignedValue.matchAll(pattern)) assignedPersonalCounts.set(type, (assignedPersonalCounts.get(type) ?? 0) + 1);
    }
    const quote = match[prefix.length];
    return `${prefix}${quote}[REDACTED_${ASSIGNED_SECRET}]${quote}`;
  });
  if (assignmentCount) findings.push({ type: ASSIGNED_SECRET, count: assignmentCount, severity: "CRITICAL" });
  for (const { type, pattern } of PERSONAL_PATTERNS) {
    let count = assignedPersonalCounts.get(type) ?? 0;
    value = value.replace(pattern, () => { count += 1; return `[REDACTED_${type}]`; });
    if (count) findings.push({ type, count, severity: "HIGH" });
  }
  const injectionMatches = INJECTION_PATTERNS.filter((pattern) => pattern.test(text));
  if (injectionMatches.length) findings.push({ type: "PROMPT_INJECTION_CANDIDATE", count: injectionMatches.length, severity: "HIGH" });
  if (/\b(confidential|restricted|internal only|trade secret)\b/i.test(text)) findings.push({ type: "CONFIDENTIAL_MARKER", count: 1, severity: "MEDIUM" });
  return { text: value, findings };
}

export function screenSensitiveValue(value) {
  if (typeof value === "string") return redactText(value).text;
  if (Array.isArray(value)) return value.map(screenSensitiveValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, screenSensitiveValue(item)]));
  return value;
}
