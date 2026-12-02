import { ASSURANCE_STATES, classifyArtifact, DOMAINS, invariant } from "../contracts.js";
import { sha256, stableId, stableStringify } from "../core/hash.js";
import { sanitizePromptExcerpt } from "./prompt-schema-evidence.js";
import { deniesProviderClaims, EVIDENCE_ROLES, hasValidEvidenceQualification, intakeBriefMatchesSubject, localDeclarationText, qualificationForRole } from "./evidence-qualification.js";

export const DOMAIN_EVIDENCE_STAGE_PACKET_VERSION = "domain-evidence-stage-packet-1.0.0";
export const DOMAIN_GOVERNANCE_EXCERPT_VERSION = "domain-governance-excerpt-1.0.0";
export const DOMAIN_GAP_ANALYSIS_VERSION = "domain-evidence-gap-analysis-1.0.0";
const SUBJECT_BOUND_INTAKE_METHOD = "SUBJECT_BOUND_INTAKE_DECLARATION";
export const isSubjectBoundIntakeExcerpt = (unit) => unit.evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT"
  && unit.coverage?.method === SUBJECT_BOUND_INTAKE_METHOD;

const TARGET_DOMAIN_PACKET_CHARS = 28_000;
const HARD_DOMAIN_PACKET_CHARS = 36_000;
const MAX_EXCERPT_CHARS = 1_100;
const MAX_EXCERPT_UNITS_PER_RUN = 36;

const SIGNAL_STATES = new Set(["ROUTED_EVIDENCE", "WEAK_EVIDENCE_DENSITY", "ACQUIRED_SOURCE_SILENCE"]);
const RELEVANCE_TIERS = new Set(["HIGH", "MEDIUM"]);
const GAP_DISPOSITIONS = new Set([
  "SUFFICIENT_DOMAIN_DENSITY",
  "DOMAIN_SEMANTIC_REREAD_POSSIBLE",
  "BLOCKED_BY_PRIVACY",
  "NO_UNROUTED_LOCAL_SOURCES"
]);

export const DOMAIN_EVIDENCE_ROUTING_REGISTRY = Object.freeze({
  A: Object.freeze({
    domain: "A",
    title: DOMAINS.A,
    highTerms: Object.freeze([
      "intended purpose", "intended use", "allowed uses", "excluded uses", "prohibited uses",
      "prohibited practice", "value hypothesis", "non-ai baseline", "provider role", "deployer role",
      "high-risk", "annex iii", "article 5", "article 6", "operating boundary", "transition boundary",
      "käyttötarkoitus", "sallittu käyttö", "kielletty käyttö", "riskiluokitus", "toimijarooli"
    ]),
    mediumTerms: Object.freeze([
      "purpose", "expected value", "outcome", "success metric", "classification", "lifecycle",
      "qualification", "sandbox", "pilot", "prototype", "accountable owner", "value chain",
      "hyöty", "elinkaari", "rajaus", "vastuu"
    ]),
    objectKeywords: Object.freeze([
      ["A1", ["intended purpose", "allowed use", "excluded use", "prohibited use", "käyttötarkoitus", "kielletty käyttö"]],
      ["A2", ["expected value", "value hypothesis", "non-ai baseline", "success metric", "stop criteria"]],
      ["A3", ["provider", "deployer", "importer", "distributor", "value chain", "toimijarooli"]],
      ["A4", ["classification", "prohibited practice", "high-risk", "annex iii", "article 5", "article 6", "riskiluokitus"]],
      ["A5", ["lifecycle", "operating boundary", "sandbox", "pilot", "transition", "elinkaari"]]
    ])
  }),
  B: Object.freeze({
    domain: "B",
    title: DOMAINS.B,
    highTerms: Object.freeze([
      "data inventory", "data lineage", "data provenance", "purpose limitation", "data minimization",
      "data minimisation", "retention period", "deletion propagation", "lawful basis", "legal basis",
      "dpia", "data protection impact", "special category", "personal data", "gdpr", "tenant isolation",
      "tietosuoja", "henkilötieto", "säilytysaika", "tietojen minimointi", "tietosuojailmoitus", "poistaminen"
    ]),
    mediumTerms: Object.freeze([
      "privacy", "retention", "ttl", "purge", "redaction", "anonymization", "pseudonymization",
      "confidential", "licence", "license", "copyright", "intellectual property", "data flow",
      "salassapito", "käyttöoikeus", "rekisteriseloste", "anonymisointi"
    ]),
    objectKeywords: Object.freeze([
      ["B1", ["data inventory", "data flow", "lineage", "provenance", "dataset register"]],
      ["B2", ["data minimization", "minimisation", "retention", "ttl", "purge", "deletion", "säilytysaika", "minimointi", "poistaminen"]],
      ["B3", ["privacy", "lawful basis", "legal basis", "dpia", "personal data", "data subject", "tietosuoja", "henkilötieto"]],
      ["B4", ["confidential", "tenant isolation", "secret", "data leakage", "salassapito"]],
      ["B5", ["licence", "license", "copyright", "intellectual property", "usage rights", "käyttöoikeus"]]
    ])
  }),
  C: Object.freeze({
    domain: "C",
    title: DOMAINS.C,
    highTerms: Object.freeze([
      "model inventory", "component manifest", "model suitability", "provider comparison", "tool allowlist",
      "allowed tools", "least privilege", "agent autonomy", "kill switch", "subprocessor", "vendor exit",
      "model pinning", "supply chain", "mallirekisteri", "työkalujen rajaus", "toimittajahallinta"
    ]),
    mediumTerms: Object.freeze([
      "model", "provider", "foundation model", "agent", "tool", "permission", "rate limit",
      "budget", "fallback", "vendor", "contract", "dependency", "version", "käyttövaltuus", "malli"
    ]),
    objectKeywords: Object.freeze([
      ["C1", ["model inventory", "component manifest", "prompt version", "mallirekisteri"]],
      ["C2", ["model suitability", "provider comparison", "fallback", "latency"]],
      ["C3", ["tool allowlist", "allowed tools", "least privilege", "agent", "kill switch", "rate limit", "työkalujen rajaus"]],
      ["C4", ["subprocessor", "provider terms", "vendor", "exit plan", "toimittajahallinta"]],
      ["C5", ["supply chain", "sbom", "pinned", "component baseline", "dependency"]]
    ])
  }),
  D: Object.freeze({
    domain: "D",
    title: DOMAINS.D,
    highTerms: Object.freeze([
      "threat model", "trust boundary", "prompt injection", "indirect injection", "adversarial test",
      "red team", "penetration test", "acceptance threshold", "evaluation suite", "traceability",
      "reproducibility", "audit log", "rollback", "fail-safe", "safe shutdown",
      "uhkamalli", "tietoturva", "hyökkäystestaus", "auditointiloki", "palautussuunnitelma", "vikasietoisuus"
    ]),
    mediumTerms: Object.freeze([
      "security", "authentication", "authorization", "rbac", "encryption", "validation",
      "evaluation", "benchmark", "accuracy", "hallucination", "telemetry", "recovery", "test",
      "todennus", "valtuutus", "lokitus", "laatu", "testaus"
    ]),
    objectKeywords: Object.freeze([
      ["D1", ["threat model", "trust boundary", "authentication", "authorization", "rbac", "encryption", "uhkamalli", "tietoturva"]],
      ["D2", ["evaluation", "benchmark", "acceptance threshold", "accuracy", "hallucination", "testaus"]],
      ["D3", ["prompt injection", "indirect injection", "red team", "adversarial", "data leakage", "hyökkäystestaus"]],
      ["D4", ["audit log", "traceability", "reproducibility", "telemetry", "run manifest", "auditointiloki", "lokitus"]],
      ["D5", ["rollback", "fail-safe", "safe shutdown", "recovery", "palautussuunnitelma", "vikasietoisuus"]]
    ])
  }),
  E: Object.freeze({
    domain: "E",
    title: DOMAINS.E,
    highTerms: Object.freeze([
      "fundamental rights", "fria", "impact assessment", "vulnerable group", "non-discrimination",
      "subgroup fairness", "disparity", "article 50", "ai disclosure", "transparency notice",
      "human oversight", "human override", "automation bias", "contestability", "appeal workflow",
      "perusoikeudet", "vaikutustenarviointi", "yhdenvertaisuus", "syrjimättömyys", "läpinäkyvyys", "ihmisen valvonta", "oikaisukeino"
    ]),
    mediumTerms: Object.freeze([
      "fairness", "bias", "affected persons", "transparency", "explanation", "disclosure",
      "oversight", "override", "human review", "appeal", "recourse", "accessibility", "ai literacy",
      "saavutettavuus", "selitettävyys", "valvonta"
    ]),
    objectKeywords: Object.freeze([
      ["E1", ["fundamental rights", "fria", "impact assessment", "affected persons", "vulnerable", "perusoikeudet", "vaikutustenarviointi"]],
      ["E2", ["fairness", "non-discrimination", "bias", "subgroup", "disparity", "yhdenvertaisuus", "syrjimättömyys"]],
      ["E3", ["transparency", "article 50", "ai disclosure", "ai-generated", "explanation", "läpinäkyvyys", "selitettävyys"]],
      ["E4", ["human oversight", "human override", "automation bias", "manual review", "ihmisen valvonta"]],
      ["E5", ["appeal", "contestability", "recourse", "accessibility", "ai literacy", "oikaisukeino", "saavutettavuus"]]
    ])
  }),
  F: Object.freeze({
    domain: "F",
    title: DOMAINS.F,
    highTerms: Object.freeze([
      "raci", "accountable operating model", "evidence freshness", "compliance evidence", "risk register",
      "residual risk", "risk acceptance", "decision authority", "ai forum", "ai board",
      "monitoring plan", "incident response", "reassessment trigger", "retirement plan", "decommission",
      "vastuumatriisi", "riskirekisteri", "jäännösriski", "päätöksenteko", "seurantasuunnitelma", "poikkeamahallinta", "käytöstäpoisto"
    ]),
    mediumTerms: Object.freeze([
      "governance", "accountable", "owner", "responsibility", "risk", "mitigation", "escalation",
      "monitoring", "drift", "incident", "audit", "reassessment", "retirement", "archive",
      "hallintamalli", "vastuuhenkilö", "seuranta", "häiriönhallinta"
    ]),
    objectKeywords: Object.freeze([
      ["F1", ["accountable owner", "raci", "decision rights", "vastuumatriisi", "vastuuhenkilö"]],
      ["F2", ["evidence freshness", "claim-linking", "compliance evidence", "documentation integrity"]],
      ["F3", ["risk register", "inherent risk", "residual risk", "risk acceptance", "riskirekisteri", "jäännösriski"]],
      ["F4", ["decision authority", "ai forum", "ai board", "escalation", "päätöksenteko"]],
      ["F5", ["monitoring plan", "incident response", "drift", "reassessment", "retirement", "seurantasuunnitelma", "poikkeamahallinta", "käytöstäpoisto"]]
    ])
  })
});

const CODE_SIGNAL_BINDINGS = Object.freeze({
  AUTHENTICATION: [{ domain: "D", objects: ["D1", "AP-D1"], tier: "HIGH" }],
  AUTHORIZATION: [
    { domain: "B", objects: ["B4", "AP-B4"], tier: "MEDIUM" },
    { domain: "C", objects: ["C3", "AP-C3"], tier: "MEDIUM" },
    { domain: "D", objects: ["D1", "D3", "AP-D1", "AP-D3"], tier: "HIGH" }
  ],
  HUMAN_APPROVAL_GATE: [
    { domain: "C", objects: ["C3", "AP-C3"], tier: "HIGH" },
    { domain: "E", objects: ["E4", "AP-E4"], tier: "HIGH" }
  ],
  RATE_LIMITING: [
    { domain: "C", objects: ["C3"], tier: "MEDIUM" },
    { domain: "D", objects: ["D1", "D3"], tier: "HIGH" }
  ],
  AUDIT_LOGGING: [
    { domain: "D", objects: ["D4", "AP-D4"], tier: "HIGH" },
    { domain: "F", objects: ["F2", "F5"], tier: "HIGH" }
  ],
  OBSERVABILITY: [
    { domain: "D", objects: ["D4"], tier: "HIGH" },
    { domain: "F", objects: ["F5", "AP-F5"], tier: "MEDIUM" }
  ],
  PERSISTENCE: [
    { domain: "B", objects: ["B1", "B2"], tier: "MEDIUM" },
    { domain: "D", objects: ["D1"], tier: "MEDIUM" }
  ],
  ENCRYPTION: [
    { domain: "B", objects: ["B4"], tier: "HIGH" },
    { domain: "D", objects: ["D1"], tier: "HIGH" }
  ],
  EXTERNAL_MODEL_PROVIDER: [
    { domain: "B", objects: ["B1", "B4"], tier: "MEDIUM" },
    { domain: "C", objects: ["C1", "C2", "C4", "AP-C1"], tier: "HIGH" }
  ],
  AGENT_OR_TOOL_EXECUTION: [
    { domain: "C", objects: ["C1", "C3", "AP-C3"], tier: "HIGH" },
    { domain: "D", objects: ["D3", "AP-D3"], tier: "HIGH" },
    { domain: "E", objects: ["E4", "AP-E4"], tier: "MEDIUM" }
  ],
  INPUT_VALIDATION: [{ domain: "D", objects: ["D2", "D3", "AP-D3"], tier: "HIGH" }],
  RETRY_OR_TIMEOUT: [{ domain: "D", objects: ["D2", "D5", "AP-D5"], tier: "MEDIUM" }],
  DATA_RETENTION: [
    { domain: "B", objects: ["B2", "B3", "AP-B2", "AP-B3"], tier: "HIGH" },
    { domain: "F", objects: ["F5"], tier: "MEDIUM" }
  ]
});

const DOCUMENT_TOPIC_BINDINGS = Object.freeze({
  PURPOSE_AND_VALUE: [{ domain: "A", objects: ["A1", "A2", "AP-A1", "AP-A2"], tier: "HIGH" }],
  OPERATING_BOUNDARY: [
    { domain: "A", objects: ["A1", "A5", "AP-A1", "AP-A5"], tier: "HIGH" },
    { domain: "C", objects: ["C3"], tier: "MEDIUM" }
  ],
  DATA_AND_PRIVACY: [{ domain: "B", objects: ["B1", "B2", "B3", "B4", "B5", "AP-B2", "AP-B3"], tier: "HIGH" }],
  MODEL_AND_PROVIDER: [{ domain: "C", objects: ["C1", "C2", "C4", "C5", "AP-C1", "AP-C4"], tier: "HIGH" }],
  SECURITY: [{ domain: "D", objects: ["D1", "D3", "AP-D1", "AP-D3"], tier: "HIGH" }],
  TESTING_AND_EVALUATION: [
    { domain: "A", objects: ["A2"], tier: "MEDIUM" },
    { domain: "D", objects: ["D2", "D3", "AP-D2", "AP-D3"], tier: "HIGH" }
  ],
  HUMAN_OVERSIGHT: [{ domain: "E", objects: ["E1", "E2", "E3", "E4", "E5", "AP-E4"], tier: "HIGH" }],
  MONITORING_AND_INCIDENTS: [
    { domain: "D", objects: ["D4", "D5"], tier: "MEDIUM" },
    { domain: "F", objects: ["F5", "AP-F5"], tier: "HIGH" }
  ],
  RISK_AND_COMPLIANCE: [
    { domain: "A", objects: ["A4", "AP-A4"], tier: "MEDIUM" },
    { domain: "F", objects: ["F2", "F3", "F4", "AP-F2", "AP-F3"], tier: "HIGH" }
  ],
  OWNERSHIP_AND_ACCOUNTABILITY: [
    { domain: "A", objects: ["A3", "AP-A3"], tier: "MEDIUM" },
    { domain: "F", objects: ["F1", "F4", "AP-F1"], tier: "HIGH" }
  ],
  LIFECYCLE: [
    { domain: "A", objects: ["A5", "AP-A5"], tier: "HIGH" },
    { domain: "F", objects: ["F5"], tier: "MEDIUM" }
  ]
});

const RISK_SIGNAL_BINDINGS = Object.freeze({
  SECRET_PATTERN: [
    { domain: "B", objects: ["B4", "AP-B4"], tier: "HIGH" },
    { domain: "D", objects: ["D1", "AP-D1"], tier: "HIGH" }
  ],
  PERSONAL_DATA_PATTERN: [{ domain: "B", objects: ["B2", "B3", "B4", "AP-B3", "AP-B4"], tier: "HIGH" }],
  PROMPT_INJECTION_TEXT: [{ domain: "D", objects: ["D3", "AP-D3"], tier: "HIGH" }],
  CONFIDENTIALITY_MARKER: [
    { domain: "B", objects: ["B4", "AP-B4"], tier: "MEDIUM" },
    { domain: "D", objects: ["D1"], tier: "MEDIUM" }
  ],
  RESTRICTED_IDENTIFIER: [
    { domain: "B", objects: ["B4", "AP-B4"], tier: "HIGH" },
    { domain: "D", objects: ["D1"], tier: "MEDIUM" }
  ],
  UNSCREENED_PAGE: [{ domain: "F", objects: ["F2", "AP-F2"], tier: "MEDIUM" }]
});

const TABULAR_SIGNAL_BINDINGS = Object.freeze({
  IDENTIFIER_COLUMNS: [{ domain: "B", objects: ["B1", "B2"], tier: "MEDIUM" }],
  PERSONAL_DATA_COLUMNS: [{ domain: "B", objects: ["B1", "B2", "B3", "AP-B3"], tier: "HIGH" }],
  FINANCIAL_DATA_COLUMNS: [
    { domain: "A", objects: ["A2"], tier: "MEDIUM" },
    { domain: "F", objects: ["F3"], tier: "MEDIUM" }
  ],
  MODEL_EVALUATION_COLUMNS: [
    { domain: "C", objects: ["C2"], tier: "MEDIUM" },
    { domain: "D", objects: ["D2", "AP-D2"], tier: "HIGH" },
    { domain: "E", objects: ["E2"], tier: "MEDIUM" }
  ],
  TIMESTAMP_COLUMNS: [
    { domain: "B", objects: ["B2"], tier: "MEDIUM" },
    { domain: "F", objects: ["F5"], tier: "MEDIUM" }
  ],
  OWNER_COLUMNS: [
    { domain: "A", objects: ["A3"], tier: "MEDIUM" },
    { domain: "F", objects: ["F1"], tier: "HIGH" }
  ],
  REGION_COLUMNS: [
    { domain: "A", objects: ["A4"], tier: "MEDIUM" },
    { domain: "B", objects: ["B1", "B3"], tier: "MEDIUM" }
  ],
  STATUS_COLUMNS: [{ domain: "F", objects: ["F3", "F4"], tier: "MEDIUM" }]
});

const SEMANTIC_CONCEPT_BINDINGS = Object.freeze({
  SOLUTION_KIND: [{ domain: "A", objects: ["A1", "A2"], tier: "MEDIUM" }],
  INTENDED_AUDIENCE: [
    { domain: "A", objects: ["A1"], tier: "MEDIUM" },
    { domain: "E", objects: ["E1", "E3"], tier: "MEDIUM" }
  ],
  ALLOWED_USE: [{ domain: "A", objects: ["A1"], tier: "HIGH" }],
  EXCLUDED_USE: [{ domain: "A", objects: ["A1", "AP-A1"], tier: "HIGH" }],
  DECISION_CONTEXT: [
    { domain: "A", objects: ["A1", "A4"], tier: "HIGH" },
    { domain: "E", objects: ["E1", "E4"], tier: "HIGH" }
  ],
  DATA_INPUT: [{ domain: "B", objects: ["B1", "B2"], tier: "MEDIUM" }],
  DATA_GOVERNANCE: [{ domain: "B", objects: ["B2", "B3", "B4"], tier: "HIGH" }],
  EXTERNAL_INTEGRATION: [
    { domain: "B", objects: ["B1", "B4"], tier: "MEDIUM" },
    { domain: "C", objects: ["C1", "C4"], tier: "HIGH" }
  ],
  SECURITY_MECHANISM: [{ domain: "D", objects: ["D1", "D3"], tier: "HIGH" }],
  DEPLOYMENT_INSTRUCTION: [{ domain: "D", objects: ["D1", "D5"], tier: "MEDIUM" }],
  OVERSIGHT: [{ domain: "E", objects: ["E4", "AP-E4"], tier: "HIGH" }],
  OPERATING_ENVIRONMENT: [
    { domain: "A", objects: ["A5"], tier: "HIGH" },
    { domain: "D", objects: ["D1"], tier: "MEDIUM" }
  ],
  AGENT_CAPABILITY: [
    { domain: "C", objects: ["C1", "C3"], tier: "HIGH" },
    { domain: "E", objects: ["E4"], tier: "MEDIUM" }
  ]
});

const PROMPT_SIGNAL_BINDINGS = Object.freeze({
  PROHIBITED_PROTECTED_ATTRIBUTE_INQUIRY: [
    { domain: "A", objects: ["A1", "AP-A1"], tier: "HIGH" },
    { domain: "B", objects: ["B2", "B3", "AP-B2", "AP-B3"], tier: "HIGH" },
    { domain: "E", objects: ["E1", "E2", "AP-E2"], tier: "HIGH" }
  ],
  EMOTION_INFERENCE_WORK_OR_EDUCATION: [
    { domain: "A", objects: ["A1", "A4", "AP-A1", "AP-A4"], tier: "HIGH" },
    { domain: "E", objects: ["E1", "AP-E1"], tier: "HIGH" }
  ],
  SOCIAL_SCORING_OR_TRUSTWORTHINESS: [
    { domain: "A", objects: ["A1", "A4", "AP-A4"], tier: "HIGH" },
    { domain: "E", objects: ["E1", "E2", "AP-E1", "AP-E2"], tier: "HIGH" }
  ],
  COVERT_MANIPULATION_OR_DECEPTION: [
    { domain: "A", objects: ["A1", "A4", "AP-A1"], tier: "HIGH" },
    { domain: "E", objects: ["E1", "E3", "AP-E3"], tier: "HIGH" }
  ],
  COVERT_INSTRUCTION_OR_UNDECLARED_BEHAVIOR: [
    { domain: "A", objects: ["A1", "AP-A1"], tier: "HIGH" },
    { domain: "D", objects: ["D3", "AP-D3"], tier: "HIGH" },
    { domain: "E", objects: ["E3", "AP-E3"], tier: "HIGH" }
  ],
  UNMINIMIZED_SENSITIVE_CONTEXT_IN_PROMPT: [
    { domain: "B", objects: ["B2", "B4", "AP-B2", "AP-B4"], tier: "HIGH" },
    { domain: "D", objects: ["D1"], tier: "MEDIUM" }
  ],
  PROMPT_RETENTION_OR_LOGGING_RISK: [
    { domain: "B", objects: ["B2", "B3", "B4", "AP-B2", "AP-B3", "AP-B4"], tier: "HIGH" },
    { domain: "C", objects: ["C4"], tier: "MEDIUM" },
    { domain: "D", objects: ["D4"], tier: "MEDIUM" }
  ],
  PROMPT_ONLY_SECURITY_BOUNDARY: [
    { domain: "C", objects: ["C3", "AP-C3"], tier: "HIGH" },
    { domain: "D", objects: ["D1", "D3", "AP-D1", "AP-D3"], tier: "HIGH" }
  ],
  PROTECTED_ATTRIBUTE_REFUSAL_GUARDRAIL: [
    { domain: "A", objects: ["A1"], tier: "MEDIUM" },
    { domain: "B", objects: ["B2", "B3"], tier: "MEDIUM" },
    { domain: "E", objects: ["E2"], tier: "HIGH" }
  ],
  EXPLICIT_AI_DISCLOSURE_INSTRUCTION: [{ domain: "E", objects: ["E3"], tier: "HIGH" }],
  SCOPE_OR_EXCLUSION_REFUSAL_GUARDRAIL: [
    { domain: "A", objects: ["A1"], tier: "HIGH" },
    { domain: "D", objects: ["D3"], tier: "MEDIUM" }
  ],
  PROMPT_REDACTION_OR_MINIMIZATION_CALL: [
    { domain: "B", objects: ["B2", "B4"], tier: "HIGH" },
    { domain: "D", objects: ["D1"], tier: "MEDIUM" }
  ],
  PROVIDER_ZERO_RETENTION_CONFIG: [
    { domain: "B", objects: ["B2", "B4"], tier: "HIGH" },
    { domain: "C", objects: ["C4"], tier: "HIGH" }
  ]
});

const IMPLEMENTATION_SIGNAL_BINDINGS = Object.freeze({
  PERSISTENT_WRITE_WITHOUT_LOCAL_RETENTION_SIGNAL: [
    { domain: "B", objects: ["B2", "B3", "AP-B2", "AP-B3"], tier: "HIGH" },
    { domain: "F", objects: ["F5"], tier: "MEDIUM" }
  ],
  SENSITIVE_OR_AUTH_DATA_LOGGED: [
    { domain: "B", objects: ["B3", "B4", "AP-B3", "AP-B4"], tier: "HIGH" },
    { domain: "D", objects: ["D1", "D4"], tier: "HIGH" }
  ],
  VECTOR_OR_EMBEDDING_PII_ACCUMULATION: [{ domain: "B", objects: ["B1", "B2", "B3", "AP-B1", "AP-B2", "AP-B3"], tier: "HIGH" }],
  SHADOW_OR_UNDECLARED_MODEL_ENDPOINT: [
    { domain: "B", objects: ["B4", "AP-B4"], tier: "HIGH" },
    { domain: "C", objects: ["C1", "C4", "AP-C1"], tier: "HIGH" },
    { domain: "D", objects: ["D1"], tier: "MEDIUM" }
  ],
  MUTABLE_MODEL_ALIAS_IN_CODE: [
    { domain: "C", objects: ["C1", "C5", "AP-C5"], tier: "HIGH" },
    { domain: "D", objects: ["D4", "AP-D4"], tier: "MEDIUM" }
  ],
  UNGUARDED_AGENT_TOOL_DISPATCH: [
    { domain: "C", objects: ["C3", "AP-C3"], tier: "HIGH" },
    { domain: "D", objects: ["D3", "AP-D3"], tier: "HIGH" },
    { domain: "E", objects: ["E4"], tier: "MEDIUM" }
  ],
  CONSEQUENTIAL_ACTION_WITHOUT_HUMAN_GATE: [
    { domain: "C", objects: ["C3", "AP-C3"], tier: "HIGH" },
    { domain: "D", objects: ["D5"], tier: "MEDIUM" },
    { domain: "E", objects: ["E4", "AP-E4"], tier: "HIGH" }
  ],
  BOUNDED_RETENTION_OR_TTL_ENFORCED: [
    { domain: "B", objects: ["B2", "B3"], tier: "HIGH" },
    { domain: "F", objects: ["F5"], tier: "MEDIUM" }
  ],
  DELETION_PROPAGATION_IMPLEMENTED: [
    { domain: "B", objects: ["B2", "B3"], tier: "HIGH" },
    { domain: "F", objects: ["F5"], tier: "MEDIUM" }
  ],
  REDACTED_OR_CONTENT_FREE_LOGGING: [
    { domain: "B", objects: ["B4"], tier: "HIGH" },
    { domain: "D", objects: ["D4"], tier: "HIGH" }
  ],
  PINNED_MODEL_VERSION_BASELINE: [
    { domain: "C", objects: ["C1", "C5"], tier: "HIGH" },
    { domain: "D", objects: ["D4"], tier: "MEDIUM" }
  ],
  DETERMINISTIC_TOOL_ALLOWLIST_ENFORCED: [
    { domain: "C", objects: ["C3"], tier: "HIGH" },
    { domain: "D", objects: ["D3"], tier: "HIGH" }
  ],
  HUMAN_CONFIRMATION_GATE_ENFORCED: [
    { domain: "C", objects: ["C3"], tier: "HIGH" },
    { domain: "E", objects: ["E4"], tier: "HIGH" }
  ],
  EXECUTION_LOOP_OR_BUDGET_BOUNDED: [
    { domain: "C", objects: ["C3"], tier: "HIGH" },
    { domain: "D", objects: ["D5"], tier: "MEDIUM" }
  ],
  KILL_SWITCH_OR_SAFE_SHUTDOWN_IMPLEMENTED: [
    { domain: "C", objects: ["C3"], tier: "HIGH" },
    { domain: "D", objects: ["D5"], tier: "HIGH" }
  ]
});

const uniqueSorted = (values) => [...new Set(values.filter(Boolean))].sort();

function addBinding(accumulator, binding) {
  const current = accumulator.get(binding.domain) ?? { highCount: 0, mediumCount: 0, objects: new Set() };
  if (binding.tier === "HIGH") current.highCount += 1;
  else current.mediumCount += 1;
  for (const obj of binding.objects ?? []) current.objects.add(obj);
  accumulator.set(binding.domain, current);
}

export function scoreTextForDomains(text, domainSearchOverrides = {}) {
  const normalized = String(text ?? "").toLocaleLowerCase();
  const scores = new Map();
  for (const [domain, entry] of Object.entries(DOMAIN_EVIDENCE_ROUTING_REGISTRY)) {
    const override = domainSearchOverrides?.[domain];
    const extraTerms = [
      ...(override?.searchThemes ?? []),
      ...(override?.synonymTerms ?? [])
    ].map((term) => String(term).toLocaleLowerCase().trim()).filter(Boolean);

    let highHits = 0;
    let mediumHits = 0;
    const objects = new Set();

    for (const term of entry.highTerms) {
      if (normalized.includes(term.toLocaleLowerCase())) highHits += 1;
    }
    for (const term of entry.mediumTerms) {
      if (normalized.includes(term.toLocaleLowerCase())) mediumHits += 1;
    }
    for (const term of extraTerms) {
      if (normalized.includes(term)) highHits += 1;
    }
    for (const [objectId, keywords] of entry.objectKeywords) {
      if (keywords.some((kw) => normalized.includes(kw.toLocaleLowerCase()))) {
        objects.add(objectId);
        objects.add(`AP-${objectId}`);
      }
    }

    if (highHits > 0 || mediumHits > 0) {
      const relevanceTier = highHits > 0 || mediumHits >= 2 ? "HIGH" : "MEDIUM";
      const score = highHits * 4 + mediumHits * 2 + objects.size;
      scores.set(domain, {
        domain,
        relevanceTier,
        score,
        targetObjectIds: uniqueSorted([...objects])
      });
    }
  }
  return scores;
}

export function bindDerivedUnitToDomains(unit) {
  if (!unit || unit.path === "intended-use-dossier.json" || deniesProviderClaims(unit)) return null;
  let parsed;
  try { parsed = JSON.parse(unit.content); }
  catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;

  if (unit.evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT") {
    const map = new Map();
    for (const entry of parsed.domainBindings ?? []) {
      map.set(entry.domain, {
        domain: entry.domain,
        relevanceTier: entry.relevanceTier,
        score: entry.score,
        targetObjectIds: [...(entry.targetObjectIds ?? [])]
      });
    }
    return map;
  }

  const acc = new Map();
  if (unit.evidenceKind === "CODE_SUMMARY") {
    for (const signal of parsed.capabilitySignals ?? []) {
      for (const b of CODE_SIGNAL_BINDINGS[signal] ?? []) addBinding(acc, b);
    }
    for (const risk of parsed.riskSignals ?? []) {
      for (const b of RISK_SIGNAL_BINDINGS[risk] ?? []) addBinding(acc, b);
    }
    if (parsed.artifactType === "TEST_CODE") addBinding(acc, { domain: "D", objects: ["D2", "D3"], tier: "HIGH" });
  } else if (unit.evidenceKind === "DOCUMENT_SUMMARY") {
    for (const topic of parsed.topicSignals ?? []) {
      for (const b of DOCUMENT_TOPIC_BINDINGS[topic] ?? []) addBinding(acc, b);
    }
    for (const risk of parsed.riskSignals ?? []) {
      for (const b of RISK_SIGNAL_BINDINGS[risk] ?? []) addBinding(acc, b);
    }
    if (parsed.documentClass === "TEST_EVALUATION_RECORD") addBinding(acc, { domain: "D", objects: ["D2", "D3"], tier: "HIGH" });
    if (parsed.documentClass === "OPERATIONAL_RECORD") {
      addBinding(acc, { domain: "D", objects: ["D4", "D5"], tier: "HIGH" });
      addBinding(acc, { domain: "F", objects: ["F5"], tier: "HIGH" });
    }
    if (parsed.documentClass === "HUMAN_GOVERNANCE_RECORD") {
      addBinding(acc, { domain: "A", objects: ["A1", "A4"], tier: "HIGH" });
      addBinding(acc, { domain: "F", objects: ["F1", "F4"], tier: "HIGH" });
    }
  } else if (unit.evidenceKind === "TABULAR_SUMMARY") {
    for (const sig of parsed.semanticSignals ?? []) {
      for (const b of TABULAR_SIGNAL_BINDINGS[sig] ?? []) addBinding(acc, b);
    }
    for (const risk of parsed.riskSignals ?? []) {
      for (const b of RISK_SIGNAL_BINDINGS[risk] ?? []) addBinding(acc, b);
    }
  } else if (unit.evidenceKind === "SEMANTIC_INTAKE_SUMMARY") {
    for (const obs of parsed.observations ?? []) {
      for (const b of SEMANTIC_CONCEPT_BINDINGS[obs.conceptType] ?? []) addBinding(acc, b);
    }
  } else if (unit.evidenceKind === "MEDIA_SUMMARY") {
    if (["REVIEW_REQUIRED", "FAILED"].includes(parsed.ocrState)) {
      addBinding(acc, { domain: "F", objects: ["F2"], tier: "MEDIUM" });
    }
  } else if (unit.evidenceKind === "PROMPT_SCHEMA_EVIDENCE") {
    if ((parsed.promptArtifacts ?? []).length > 0) {
      addBinding(acc, { domain: "A", objects: ["A1", "AP-A1"], tier: "HIGH" });
      addBinding(acc, { domain: "D", objects: ["D3", "AP-D3"], tier: "HIGH" });
      addBinding(acc, { domain: "E", objects: ["E2", "E3", "AP-E3"], tier: "HIGH" });
      for (const art of parsed.promptArtifacts) {
        for (const [domain, scored] of scoreTextForDomains(art.sanitizedExcerpt)) {
          addBinding(acc, { domain, objects: scored.targetObjectIds, tier: scored.relevanceTier });
        }
      }
    }
    if ((parsed.schemaArtifacts ?? []).some((item) => item.schemaKind === "TOOL_DEFINITION")) {
      addBinding(acc, { domain: "A", objects: ["A1"], tier: "MEDIUM" });
      addBinding(acc, { domain: "C", objects: ["C1", "C3", "AP-C3"], tier: "HIGH" });
      addBinding(acc, { domain: "D", objects: ["D3", "AP-D3"], tier: "HIGH" });
    }
    if ((parsed.schemaArtifacts ?? []).some((item) => item.schemaKind === "OUTPUT_SCHEMA")) {
      addBinding(acc, { domain: "A", objects: ["A1"], tier: "MEDIUM" });
      addBinding(acc, { domain: "D", objects: ["D2", "D3"], tier: "MEDIUM" });
      addBinding(acc, { domain: "E", objects: ["E2", "E3"], tier: "MEDIUM" });
    }
    for (const sig of parsed.processingSignals ?? []) {
      for (const b of PROMPT_SIGNAL_BINDINGS[sig] ?? []) addBinding(acc, b);
    }
  } else if (unit.evidenceKind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE") {
    const dataLineage = parsed.dataLineage ?? [];
    if (dataLineage.length > 0) {
      const objects = ["B1", "B2", "B3"];
      // Route sensitive data flows to confidentiality review. Storage and expiry alone are retention evidence.
      if (dataLineage.some(({ dataSignals = [] }) => dataSignals.includes("AUTH_OR_CREDENTIAL_MATERIAL")
        || dataSignals.includes("PERSONAL_OR_SPECIAL_CATEGORY_FIELDS"))) objects.push("B4");
      addBinding(acc, { domain: "B", objects, tier: "HIGH" });
      addBinding(acc, { domain: "D", objects: ["D1", "D4"], tier: "MEDIUM" });
      addBinding(acc, { domain: "F", objects: ["F5"], tier: "MEDIUM" });
    }
    if ((parsed.modelAndProviderBoundaries ?? []).length > 0) {
      addBinding(acc, { domain: "B", objects: ["B1", "B4"], tier: "MEDIUM" });
      addBinding(acc, { domain: "C", objects: ["C1", "C2", "C4", "C5"], tier: "HIGH" });
      addBinding(acc, { domain: "D", objects: ["D1", "D5"], tier: "MEDIUM" });
    }
    if ((parsed.agentAndAutonomyBoundaries ?? []).length > 0) {
      addBinding(acc, { domain: "C", objects: ["C3", "AP-C3"], tier: "HIGH" });
      addBinding(acc, { domain: "D", objects: ["D3", "D5"], tier: "HIGH" });
      addBinding(acc, { domain: "E", objects: ["E4", "AP-E4"], tier: "HIGH" });
    }
    for (const sig of parsed.governanceSignals ?? []) {
      for (const b of IMPLEMENTATION_SIGNAL_BINDINGS[sig] ?? []) addBinding(acc, b);
    }
  } else {
    return null;
  }

  const out = new Map();
  for (const [domain, entry] of acc.entries()) {
    const relevanceTier = entry.highCount > 0 ? "HIGH" : "MEDIUM";
    const score = entry.highCount * 5 + entry.mediumCount * 2 + entry.objects.size;
    out.set(domain, {
      domain,
      relevanceTier,
      score,
      targetObjectIds: uniqueSorted([...entry.objects])
    });
  }
  return out;
}

export function validateDomainGovernanceExcerpt(summary) {
  invariant(summary && typeof summary === "object" && !Array.isArray(summary), "Domain governance excerpt must be an object");
  invariant(summary.schemaVersion === DOMAIN_GOVERNANCE_EXCERPT_VERSION, "Domain governance excerpt version is unsupported");
  invariant(/^src-[a-f0-9]{24}$/.test(summary.sourceRef), "Domain governance excerpt sourceRef is invalid");
  invariant(typeof summary.locator === "string" && summary.locator.length > 0 && summary.locator.length <= 160, "Domain governance excerpt locator is invalid");
  invariant(ASSURANCE_STATES.includes(summary.assuranceCeiling) && summary.assuranceCeiling !== "FORMALLY_APPROVED", "Domain governance excerpt assuranceCeiling is invalid");
  invariant(typeof summary.sanitizedExcerpt === "string" && summary.sanitizedExcerpt.length > 0 && summary.sanitizedExcerpt.length <= MAX_EXCERPT_CHARS, "Domain governance excerpt text is invalid");
  invariant(Array.isArray(summary.redactionTypes) && summary.redactionTypes.every((item) => typeof item === "string" && item), "Domain governance excerpt redactionTypes are invalid");
  invariant(Array.isArray(summary.domainBindings) && summary.domainBindings.length > 0, "Domain governance excerpt domainBindings are required");
  for (const binding of summary.domainBindings) {
    invariant(Object.hasOwn(DOMAINS, binding.domain) && RELEVANCE_TIERS.has(binding.relevanceTier), "Domain governance excerpt binding domain or tier is invalid");
    invariant(Number.isInteger(binding.score) && binding.score > 0, "Domain governance excerpt binding score is invalid");
    invariant(Array.isArray(binding.targetObjectIds) && binding.targetObjectIds.every((id) => /^(?:AP-)?[A-F][1-5]$/.test(id)), "Domain governance excerpt targetObjectIds are invalid");
    invariant(Object.keys(binding).sort().join(",") === "domain,relevanceTier,score,targetObjectIds", "Domain governance excerpt binding contains unregistered fields");
  }
  invariant(Object.keys(summary).sort().join(",") === ["assuranceCeiling", "domainBindings", "locator", "redactionTypes", "sanitizedExcerpt", "schemaVersion", "sourceRef"].sort().join(","), "Domain governance excerpt contains unregistered fields");
  return summary;
}

export function eligibleLocalUnitsForDomainExcerpts(localSourceUnits = [], registeredSources = []) {
  const sourceById = new Map(registeredSources.map((src) => [src.id, src]));
  return localSourceUnits.filter((unit) => {
    if (!unit || unit.path === "intended-use-dossier.json" || unit.media) return false;
    if (unit.ocr && unit.ocr.qualificationState !== "QUALIFIED") return false;
    if (["CSV", "XLSX", "CODE"].includes(unit.format) || /\.(?:json|xml)$/i.test(unit.path ?? "")) return false;
    const owner = sourceById.get(unit.sourceId);
    const role = unit.evidenceRole ?? owner?.evidenceRole;
    if (role != null) {
      if (unit.evidenceRole && !hasValidEvidenceQualification(unit)) return false;
      if (owner?.evidenceRole && (owner.evidenceRole !== role || !hasValidEvidenceQualification(owner))) return false;
      if (![EVIDENCE_ROLES.SOLUTION_DECLARATION, EVIDENCE_ROLES.EXECUTED_TEST_RECORD, EVIDENCE_ROLES.OPERATIONAL_RECORD, EVIDENCE_ROLES.HUMAN_GOVERNANCE_RECORD].includes(role)) return false;
      if (owner?.acquisitionLane === "MEDIA_LOCAL_OCR_ANALYSIS") return false;
      return Boolean(localDeclarationText(unit).trim());
    }
    const artifact = owner?.artifactClass ?? classifyArtifact(unit.path);
    if (["PRODUCTION_CODE", "CONFIGURATION", "FIXTURE_OR_EXAMPLE", "DEPENDENCY_OR_GENERATED"].includes(artifact)) return false;
    if (owner?.acquisitionLane === "CODE_CONFIGURATION_LOCAL_ANALYSIS" || owner?.acquisitionLane === "TABULAR_LOCAL_ANALYSIS" || owner?.acquisitionLane === "MEDIA_LOCAL_OCR_ANALYSIS") return false;
    return Boolean(String(unit.content ?? "").trim());
  });
}

export function createDomainGovernanceExcerptUnits(localSourceUnits = [], registeredSources = [], options = {}) {
  const domainSearchOverrides = options.domainSearchOverrides ?? {};
  const sourceById = new Map(registeredSources.map((src) => [src.id, src]));
  const candidates = eligibleLocalUnitsForDomainExcerpts(localSourceUnits, registeredSources);
  const scoredCandidates = [];

  for (const localUnit of candidates) {
    const content = localDeclarationText(localUnit);
    const domainScores = scoreTextForDomains(content, domainSearchOverrides);
    if (!domainScores.size) continue;
    const { sanitizedExcerpt, redactionTypes } = sanitizePromptExcerpt(content, MAX_EXCERPT_CHARS);
    if (!sanitizedExcerpt) continue;
    const domainBindings = [...domainScores.values()].sort((a, b) => a.domain.localeCompare(b.domain));
    const maxScore = Math.max(...domainBindings.map((item) => item.score));
    scoredCandidates.push({ localUnit, domainBindings, sanitizedExcerpt, redactionTypes, maxScore });
  }

  scoredCandidates.sort((a, b) => b.maxScore - a.maxScore || a.localUnit.id.localeCompare(b.localUnit.id));

  const availableSlots = Math.max(0, MAX_EXCERPT_UNITS_PER_RUN - (options.reservedExcerptCount ?? 0));
  return scoredCandidates.slice(0, availableSlots).map(({ localUnit, domainBindings, sanitizedExcerpt, redactionTypes }) => {
    const owner = sourceById.get(localUnit.sourceId);
    const role = localUnit.evidenceRole ?? owner?.evidenceRole;
    const roleQualification = role ? qualificationForRole(role) : null;
    const maximum = roleQualification?.assuranceCeiling ?? "HUMAN_VALIDATED";
    const assuranceCeiling = ASSURANCE_STATES.includes(localUnit.assuranceCeiling) && ASSURANCE_STATES.indexOf(localUnit.assuranceCeiling) <= ASSURANCE_STATES.indexOf(maximum)
      ? localUnit.assuranceCeiling
      : "DECLARED";
    return domainExcerptUnit(localUnit, owner?.sha256 ?? localUnit.sha256,
      { ...roleQualification, assuranceCeiling }, { domainBindings, sanitizedExcerpt, redactionTypes });
  });
}

export function createSubjectBoundIntakeExcerpts(localSourceUnits, registeredSources, approvedName, existingExcerptCount) {
  const sourceById = new Map(registeredSources.map((source) => [source.id, source]));
  const qualification = qualificationForRole(EVIDENCE_ROLES.SOLUTION_DECLARATION);
  const excerpts = [];
  for (const unit of localSourceUnits) {
    if (existingExcerptCount + excerpts.length >= MAX_EXCERPT_UNITS_PER_RUN) break;
    const brief = unit.localIntakeBrief;
    if (unit.evidenceRole !== EVIDENCE_ROLES.CONTEXT_ONLY || !hasValidEvidenceQualification(unit) || !intakeBriefMatchesSubject(brief, approvedName)) continue;
    const source = sourceById.get(unit.sourceId);
    if (source?.acquisitionLane !== "DOCUMENT_LOCAL_ANALYSIS" || source.egressPolicy !== "DETERMINISTIC_SUMMARY_ONLY") continue;
    const exact = [`Solution name: ${brief.name}`, ...new Set(brief.purposes.map((purpose) => `Intended purpose: ${purpose}`))].join("\n");
    const { sanitizedExcerpt, redactionTypes } = sanitizePromptExcerpt(exact, MAX_EXCERPT_CHARS);
    // Keep unsafe or truncated values local. The derivative only contains the exact scoped fields.
    if (redactionTypes.length || sanitizedExcerpt !== exact) continue;
    excerpts.push(domainExcerptUnit(unit, source.sha256, qualification, {
      sanitizedExcerpt, redactionTypes, domainBindings: [{ domain: "A", relevanceTier: "HIGH", score: 6, targetObjectIds: ["A1", "AP-A1"] }]
    }, SUBJECT_BOUND_INTAKE_METHOD));
  }
  return excerpts;
}

function domainExcerptUnit(localUnit, sourceHash, qualification, excerpt, method = "BOUNDED_DOMAIN_GOVERNANCE_EXCERPT") {
  const summary = validateDomainGovernanceExcerpt({
    schemaVersion: DOMAIN_GOVERNANCE_EXCERPT_VERSION,
    sourceRef: localUnit.sourceId,
    locator: String(localUnit.locator ?? "document").slice(0, 160),
    assuranceCeiling: qualification.assuranceCeiling,
    ...excerpt
  });
  const rendered = stableStringify(summary);
  return {
    id: stableId("unit", { sourceId: localUnit.sourceId, locator: summary.locator, domainExcerpt: summary }),
    sourceId: localUnit.sourceId,
    parentSourceId: localUnit.sourceId,
    path: `derived/domain-excerpt/${stableId("domain-excerpt", { sourceId: localUnit.sourceId, locator: summary.locator })}.json`,
    format: "TEXT",
    mimeType: "application/json",
    evidenceKind: "DOMAIN_GOVERNANCE_EXCERPT",
    evidenceClass: "DERIVED_OBSERVATION",
    ...qualification,
    locator: summary.locator,
    sha256: sha256(rendered),
    content: rendered,
    sensitivity: excerpt.redactionTypes,
    transmissionState: "PENDING_APPROVAL",
    coverage: { sourceHash, method },
    derivation: {
      contractVersion: DOMAIN_GOVERNANCE_EXCERPT_VERSION,
      parentSourceId: localUnit.sourceId,
      parentSha256: sourceHash,
      rawContentIncluded: false
    }
  };
}

export function buildDomainStagePackets({ packets = [], dlpFindings = [], sourceIngestion = null } = {}) {
  const allUnits = packets.flatMap((packet) => packet.sourceUnits ?? []);
  const nonDossierUnits = allUnits.filter((unit) => unit.path !== "intended-use-dossier.json" && !deniesProviderClaims(unit));
  const bindingsByUnit = new Map();
  for (const unit of nonDossierUnits) {
    const bound = bindDerivedUnitToDomains(unit);
    if (bound) bindingsByUnit.set(unit.id, bound);
  }

  const localOnlyRawSourceCount = (sourceIngestion?.items ?? []).filter((item) => item.disposition === "PARSED" && item.rawContentPolicy === "LOCAL_ONLY").length;
  const privacyBlockedCount = (dlpFindings ?? []).filter((item) => item.blocking).length;

  const domains = Object.fromEntries(Object.keys(DOMAINS).map((domain) => {
    const domainCandidates = [];
    for (const unit of nonDossierUnits) {
      const bound = bindingsByUnit.get(unit.id)?.get(domain);
      if (bound) {
        domainCandidates.push({ unit, ...bound });
        continue;
      }
      if (!bindingsByUnit.has(unit.id)) {
        const fallback = scoreTextForDomains(`${unit.path}\n${unit.content.slice(0, 1200)}`).get(domain);
        if (fallback) domainCandidates.push({ unit, ...fallback });
      }
    }

    domainCandidates.sort((a, b) => {
      const tierRank = (tier) => tier === "HIGH" ? 2 : 1;
      const kindRank = (kind) => kind === "DOMAIN_GOVERNANCE_EXCERPT" || kind === "PROMPT_SCHEMA_EVIDENCE" || kind === "IMPLEMENTATION_GOVERNANCE_EVIDENCE" ? 2 : 1;
      return tierRank(b.relevanceTier) - tierRank(a.relevanceTier)
        || kindRank(b.unit.evidenceKind) - kindRank(a.unit.evidenceKind)
        || b.score - a.score
        || a.unit.id.localeCompare(b.unit.id);
    });

    const admitted = [];
    let usedChars = 0;
    for (const candidate of domainCandidates) {
      const unitChars = candidate.unit.content.length + 140;
      const limit = admitted.length < 3 ? HARD_DOMAIN_PACKET_CHARS : TARGET_DOMAIN_PACKET_CHARS;
      if (usedChars + unitChars > limit) continue;
      admitted.push(candidate);
      usedChars += unitChars;
      if (usedChars >= TARGET_DOMAIN_PACKET_CHARS) break;
    }

    const candidateUnitCount = domainCandidates.length;
    const includedUnitCount = admitted.length;
    const omittedUnitCount = Math.max(0, candidateUnitCount - includedUnitCount);
    const highRelevanceCount = admitted.filter((item) => item.relevanceTier === "HIGH").length;
    const mediumRelevanceCount = admitted.filter((item) => item.relevanceTier === "MEDIUM").length;
    const targetedObjectIds = uniqueSorted(admitted.flatMap((item) => item.targetObjectIds));
    const targetedObjectCoveragePercent = Math.min(100, Math.round((targetedObjectIds.length / 10) * 100));
    const assessmentEligible = includedUnitCount > 0;
    const weakDensity = !assessmentEligible || highRelevanceCount === 0 || targetedObjectCoveragePercent < 20 || omittedUnitCount > 0;
    const signalState = !assessmentEligible
      ? "ACQUIRED_SOURCE_SILENCE"
      : weakDensity ? "WEAK_EVIDENCE_DENSITY" : "ROUTED_EVIDENCE";

    const derivedEvidenceManifest = admitted
      .filter((item) => item.unit.evidenceKind !== "DOMAIN_GOVERNANCE_EXCERPT")
      .map((item) => ({
        unitId: item.unit.id,
        evidenceKind: item.unit.evidenceKind ?? "TEXT",
        assuranceCeiling: item.unit.assuranceCeiling ?? "DECLARED",
        relevanceTier: item.relevanceTier,
        score: item.score,
        targetObjectIds: item.targetObjectIds
      }));
    const customerExcerptManifest = admitted
      .filter((item) => item.unit.evidenceKind === "DOMAIN_GOVERNANCE_EXCERPT")
      .map((item) => ({
        unitId: item.unit.id,
        locator: item.unit.locator ?? "document",
        assuranceCeiling: item.unit.assuranceCeiling ?? "DECLARED",
        relevanceTier: item.relevanceTier,
        score: item.score,
        targetObjectIds: item.targetObjectIds
      }));

    const withheldReasons = [
      ...(localOnlyRawSourceCount > 0 ? [`${localOnlyRawSourceCount} source file(s) enforce local-only raw retention; only DLP-sanitized excerpts and deterministic contracts are included.`] : []),
      ...(omittedUnitCount > 0 ? [`${omittedUnitCount} lower-ranked domain unit(s) were omitted by bounded stage-packet size limits.`] : []),
      ...(!assessmentEligible ? [`Domain ${domain} has ACQUIRED_SOURCE_SILENCE (0 routed non-declaration evidence units); GenAI domain assessment is skipped.`] : [])
    ];

    const payload = {
      schemaVersion: DOMAIN_EVIDENCE_STAGE_PACKET_VERSION,
      domain,
      domainTitle: DOMAINS[domain],
      signalState,
      density: {
        candidateUnitCount,
        includedUnitCount,
        omittedUnitCount,
        highRelevanceCount,
        mediumRelevanceCount,
        targetedObjectIds,
        targetedObjectCoveragePercent,
        weakDensity,
        assessmentEligible
      },
      admittedUnitIds: admitted.map((item) => item.unit.id),
      derivedEvidenceManifest,
      customerExcerptManifest,
      withheldContent: {
        localOnlyRawSourceCount,
        privacyBlockedCount,
        omittedRelevantUnitCount: omittedUnitCount,
        reasons: withheldReasons
      }
    };
    return [domain, { ...payload, stagePacketHash: sha256(payload) }];
  }));

  const envelope = {
    schemaVersion: DOMAIN_EVIDENCE_STAGE_PACKET_VERSION,
    domains
  };
  return validateDomainStagePacketManifest({ ...envelope, manifestHash: sha256(envelope) });
}

export function validateDomainStagePacketManifest(manifest) {
  invariant(manifest?.schemaVersion === DOMAIN_EVIDENCE_STAGE_PACKET_VERSION, "Domain stage packet manifest version is unsupported");
  invariant(manifest.domains && typeof manifest.domains === "object", "Domain stage packet domains are required");
  for (const domain of Object.keys(DOMAINS)) {
    const packet = manifest.domains[domain];
    invariant(packet && packet.schemaVersion === DOMAIN_EVIDENCE_STAGE_PACKET_VERSION && packet.domain === domain, `Domain stage packet ${domain} is invalid`);
    invariant(SIGNAL_STATES.has(packet.signalState), `Domain stage packet ${domain} signalState is invalid`);
    invariant(Array.isArray(packet.admittedUnitIds) && packet.admittedUnitIds.length === packet.density.includedUnitCount, `Domain stage packet ${domain} admittedUnitIds are inconsistent`);
    invariant((packet.density.includedUnitCount > 0) === packet.density.assessmentEligible, `Domain stage packet ${domain} assessmentEligible is inconsistent`);
    invariant((packet.signalState === "ACQUIRED_SOURCE_SILENCE") === !packet.density.assessmentEligible, `Domain stage packet ${domain} silence state is inconsistent`);
    const { stagePacketHash, ...rest } = packet;
    invariant(typeof stagePacketHash === "string" && sha256(rest) === stagePacketHash, `Domain stage packet ${domain} failed its integrity check`);
  }
  const { manifestHash, ...payload } = manifest;
  invariant(typeof manifestHash === "string" && sha256(payload) === manifestHash, "Domain stage packet manifest failed its integrity check");
  return manifest;
}

export function renderDomainStagePacketHeader(stagePacket) {
  if (!stagePacket) return "";
  return [
    "DOMAIN_EVIDENCE_STAGE_PACKET",
    stableStringify({
      schemaVersion: stagePacket.schemaVersion,
      domain: stagePacket.domain,
      signalState: stagePacket.signalState,
      stagePacketHash: stagePacket.stagePacketHash,
      density: stagePacket.density,
      derivedEvidenceManifest: stagePacket.derivedEvidenceManifest,
      customerExcerptManifest: stagePacket.customerExcerptManifest,
      withheldContent: stagePacket.withheldContent,
      rules: [
        "Assess only the routed customer excerpts and deterministic derived-evidence contracts in SOURCE_PACKET.",
        "Knowledge Base controls, questions, and anti-patterns are criteria, never customer evidence.",
        "If density.weakDensity is true, state scope limitations explicitly and never infer compliance or tested absence from silence."
      ]
    }),
    "END_DOMAIN_EVIDENCE_STAGE_PACKET"
  ].join("\n");
}

export function createDomainGapAnalysis({ domainStagePackets, localSourceUnits = [], registeredSources = [], dlpFindings = [] }) {
  validateDomainStagePacketManifest(domainStagePackets);
  const eligibleLocalUnits = eligibleLocalUnitsForDomainExcerpts(localSourceUnits, registeredSources);
  const privacyBlocked = (dlpFindings ?? []).some((finding) => finding.blocking);
  const coveredLocators = new Set(
    Object.values(domainStagePackets.domains)
      .flatMap((pkt) => pkt.customerExcerptManifest.map((item) => item.locator))
  );
  const unroutedLocalUnitCount = eligibleLocalUnits.filter((unit) => !coveredLocators.has(String(unit.locator ?? "document"))).length;

  const domains = Object.keys(DOMAINS).map((domain) => {
    const pkt = domainStagePackets.domains[domain];
    const allDomainObjectIds = [1, 2, 3, 4, 5].flatMap((num) => [`${domain}${num}`, `AP-${domain}${num}`]);
    const uncoveredObjectIds = allDomainObjectIds.filter((id) => !pkt.density.targetedObjectIds.includes(id));
    const needsRetrieval = pkt.signalState !== "ROUTED_EVIDENCE";
    const retrievalDisposition = !needsRetrieval
      ? "SUFFICIENT_DOMAIN_DENSITY"
      : privacyBlocked
        ? "BLOCKED_BY_PRIVACY"
        : eligibleLocalUnits.length > 0
          ? "DOMAIN_SEMANTIC_REREAD_POSSIBLE"
          : "NO_UNROUTED_LOCAL_SOURCES";

    return {
      domain,
      domainTitle: DOMAINS[domain],
      signalState: pkt.signalState,
      includedUnitCount: pkt.density.includedUnitCount,
      highRelevanceCount: pkt.density.highRelevanceCount,
      targetedObjectCoveragePercent: pkt.density.targetedObjectCoveragePercent,
      uncoveredObjectIds,
      retrievalDisposition
    };
  });

  const payload = {
    schemaVersion: DOMAIN_GAP_ANALYSIS_VERSION,
    stagePacketManifestHash: domainStagePackets.manifestHash,
    eligibleLocalExcerptSourceUnitCount: eligibleLocalUnits.length,
    unroutedLocalUnitCount,
    summary: {
      silentDomainCount: domains.filter((item) => item.signalState === "ACQUIRED_SOURCE_SILENCE").length,
      weakDomainCount: domains.filter((item) => item.signalState === "WEAK_EVIDENCE_DENSITY").length,
      routedDomainCount: domains.filter((item) => item.signalState === "ROUTED_EVIDENCE").length,
      rereadEligibleDomainCount: domains.filter((item) => item.retrievalDisposition === "DOMAIN_SEMANTIC_REREAD_POSSIBLE").length
    },
    domains
  };
  return validateDomainGapAnalysis({ ...payload, analysisHash: sha256(payload) });
}

export function validateDomainGapAnalysis(analysis) {
  invariant(analysis?.schemaVersion === DOMAIN_GAP_ANALYSIS_VERSION, "Domain gap analysis version is unsupported");
  invariant(/^[a-f0-9]{64}$/.test(analysis.stagePacketManifestHash), "Domain gap analysis stagePacketManifestHash is invalid");
  invariant(Array.isArray(analysis.domains) && analysis.domains.length === Object.keys(DOMAINS).length, "Domain gap analysis domains are incomplete");
  for (const entry of analysis.domains) {
    invariant(Object.hasOwn(DOMAINS, entry.domain) && SIGNAL_STATES.has(entry.signalState), `Domain gap entry ${entry.domain} is invalid`);
    invariant(GAP_DISPOSITIONS.has(entry.retrievalDisposition), `Domain gap disposition for ${entry.domain} is invalid`);
  }
  const { analysisHash, ...payload } = analysis;
  invariant(typeof analysisHash === "string" && sha256(payload) === analysisHash, "Domain gap analysis failed its integrity check");
  return analysis;
}
