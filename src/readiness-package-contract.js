import { DOMAINS, HUMAN_AUTHORITIES, READINESS_OUTCOMES, invariant } from "./contracts.js";
import { sha256, stableId } from "./core/hash.js";
import { EVIDENCE_ACQUISITION_VERSION, INGESTION_DISPOSITIONS, LIMITED_SOURCE_ROLES } from "./core/source-ingestion.js";
import { REPOSITORY_SCOPE_VERSION, SOURCE_INGESTION_VERSION } from "../public/upload-types.js";
import { COGNITIVE_CONTRACT_VERSION, COVERAGE_STATES, PARTIAL_BUDGET_APPROVAL_VERSION, PUBLICATION_STATES } from "./cognitive/contracts.js";
import { VERIFICATION_BRANCHES } from "./cognitive/verification-telemetry.js";

export const READINESS_PACKAGE_VERSIONS = Object.freeze(["1.4.0", "2.6.0"]);

const COMMON_FIELDS = Object.freeze([
  "actionGroundingRecords", "actions", "adjudicatedClaims", "applicability", "assessmentIntake", "assuranceSummary",
  "coverageMatrix", "derivedSourceUnits", "dimensions", "documentationContradictions", "documentationGate", "domains",
  "documentationReadiness", "engineVersion", "evidence", "findingLockRecords", "generatedAt", "hardGates",
  "humanDecisionRequirements", "knowledge", "packageHash", "packageId", "publicationGate", "reanalysisTrace",
  "reassessmentTriggers", "recommendation", "rulesetVersion", "runId", "schemaVersion", "solution", "solutionProfile",
  "sourceIngestion", "trace", "transitionBoundary", "unresolvedClaims"
]);

const ARRAY_FIELDS = Object.freeze([
  "actionGroundingRecords", "actions", "adjudicatedClaims", "applicability", "derivedSourceUnits", "documentationContradictions", "domains",
  "evidence", "findingLockRecords", "hardGates", "humanDecisionRequirements", "reanalysisTrace", "reassessmentTriggers",
  "unresolvedClaims"
]);

const NULLABLE_OBJECT_FIELDS = Object.freeze(["coverageMatrix", "documentationGate", "publicationGate"]);

const STRING_ARRAY_SCHEMA = Object.freeze({ type: "array", items: { type: "string" } });
const SHA256_SCHEMA = Object.freeze({ type: "string", pattern: "^[a-f0-9]{64}$" });

const EVIDENCE_ITEM_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["id", "sourceId", "path", "kind", "sha256", "excerpt", "signal", "domainIds", "controlIds", "antiPatternIds", "assuranceState", "polarity", "stale", "capturedAt"],
  properties: {
    id: { type: "string", minLength: 1 }, sourceId: { type: "string", minLength: 1 }, path: { type: "string" }, kind: { type: "string", minLength: 1 },
    sha256: SHA256_SCHEMA, excerpt: { type: "string" }, signal: { type: "string", minLength: 1 },
    domainIds: STRING_ARRAY_SCHEMA, controlIds: STRING_ARRAY_SCHEMA, antiPatternIds: STRING_ARRAY_SCHEMA,
    assuranceState: { type: "string", minLength: 1 }, polarity: { type: "string", minLength: 1 }, stale: { type: "boolean" },
    capturedAt: { type: "string", format: "date-time" }, eligibleForAssurance: { type: "boolean" }, evidenceClass: { type: "string", minLength: 1 }
  }
});

const SOURCE_INGESTION_ITEM_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["path", "size", "mimeType", "format", "artifactClass", "disposition", "reasonCode", "riskClass"],
  properties: {
    path: { type: "string" }, size: { type: ["number", "null"], minimum: 0 }, mimeType: { type: "string" }, format: { type: ["string", "null"] },
    artifactClass: { type: "string" }, disposition: { type: "string", enum: INGESTION_DISPOSITIONS }, reasonCode: { type: "string" }, riskClass: { type: "string" },
    acquisitionLane: { type: "string" }, rawContentPolicy: { type: "string" }, egressPolicy: { type: "string" },
    derivedUnitIds: STRING_ARRAY_SCHEMA, analyzerVersion: { type: ["string", "null"] },
    sourceHash: SHA256_SCHEMA, scopeRulePath: { type: "string" }, limitedEvidenceRole: { enum: LIMITED_SOURCE_ROLES }
  }
});

const SOURCE_INGESTION_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["version", "acquisitionContractVersion", "selectionMode", "selectionCompleteness", "selectedCount", "acceptedCount", "parsedCount", "excludedCount", "failedCount", "unsafeCount", "laneCounts", "coverageStatus", "relevantExclusionCount", "items", "humanCoverageAcceptance", "manifestHash"],
  properties: {
    version: { const: SOURCE_INGESTION_VERSION }, acquisitionContractVersion: { const: EVIDENCE_ACQUISITION_VERSION },
    selectionMode: { type: "string" }, selectionCompleteness: { type: "string" },
    selectedCount: { type: "integer", minimum: 0 }, acceptedCount: { type: "integer", minimum: 0 }, parsedCount: { type: "integer", minimum: 0 },
    excludedCount: { type: "integer", minimum: 0 }, failedCount: { type: "integer", minimum: 0 }, unsafeCount: { type: "integer", minimum: 0 },
    laneCounts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } }, coverageStatus: { type: "string" }, relevantExclusionCount: { type: "integer", minimum: 0 },
    items: { type: "array", items: SOURCE_INGESTION_ITEM_SCHEMA }, humanCoverageAcceptance: { type: ["object", "null"] },
    manifestHash: SHA256_SCHEMA,
    repositoryScope: {
      type: "object", additionalProperties: false,
      required: ["version", "reviewed", "assessedRoot", "exclusions", "declarationHandoffHash"],
      properties: {
        version: { const: REPOSITORY_SCOPE_VERSION }, reviewed: { const: true }, assessedRoot: { type: ["string", "null"] },
        exclusions: { type: "array", items: {
          type: "object", additionalProperties: false, required: ["path", "reason"],
          properties: { path: { type: "string", minLength: 1, maxLength: 1024 }, reason: { type: "string", minLength: 1, maxLength: 240 } }
        } },
        declarationHandoffHash: { anyOf: [SHA256_SCHEMA, { type: "null" }] }
      }
    }
  }
});

const KNOWLEDGE_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["version", "source", "releaseStatus", "manifestHash", "manifestUrl", "diagnostics", "counts"],
  properties: {
    version: { type: "string", minLength: 1 },
    source: { type: "string", minLength: 1 },
    releaseStatus: { type: "string", minLength: 1 },
    playbookStatus: { type: "string", minLength: 1 },
    playbookVersion: { type: ["string", "null"] },
    instrumentStatus: { type: "string", minLength: 1 },
    knowledgeBaseStatus: { type: "string", minLength: 1 },
    assessmentObjectsStatus: { type: "string", minLength: 1 },
    manifestHash: SHA256_SCHEMA,
    manifestUrl: { type: ["string", "null"] },
    diagnostics: {
      type: "object", additionalProperties: false,
      required: ["version", "status", "errorCount", "warningCount"],
      properties: {
        version: { type: "string", minLength: 1 },
        status: { type: "string", minLength: 1 },
        errorCount: { type: ["integer", "null"], minimum: 0 },
        warningCount: { type: ["integer", "null"], minimum: 0 }
      }
    },
    counts: {
      type: "object", additionalProperties: false,
      required: ["normativeSources", "requirements", "controls", "antipatterns", "tactics", "intakeQuestions"],
      properties: {
        normativeSources: { type: "integer", minimum: 0 },
        requirements: { type: "integer", minimum: 0 },
        controls: { type: "integer", minimum: 0 },
        antipatterns: { type: "integer", minimum: 0 },
        tactics: { type: "integer", minimum: 0 },
        intakeQuestions: { type: "integer", minimum: 0 },
        assessmentQuestions: { type: "integer", minimum: 0 }
      }
    }
  }
});

const CITATION_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["sourceUnitId", "path", "locator", "sha256"],
  properties: {
    sourceUnitId: { type: "string", minLength: 1 },
    sourceId: { type: "string", minLength: 1 },
    path: { type: "string" },
    locator: { type: ["string", "null"] },
    sha256: SHA256_SCHEMA
  }
});

const SOURCE_COMPARISON_ROW_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["field", "evidenceTier", "declared", "observations", "status", "severity"],
  properties: {
    field: { type: "string", minLength: 1 },
    evidenceTier: {
      type: "string",
      enum: [
        "README_DOCUMENTATION",
        "ADDITIONAL_DOCUMENTATION",
        "STATIC_CONFIGURATION",
        "CODEBASE_IMPLEMENTATION",
        "DECLARED_REFERENCE_VERIFICATION"
      ]
    },
    declared: {},
    observations: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["value", "citations"],
        properties: { value: {}, citations: { type: "array", items: CITATION_SCHEMA } }
      }
    },
    status: { type: "string", enum: ["ALIGNED", "CONTRADICTED", "UNVERIFIED_IN_CODE", "INSUFFICIENT_EVIDENCE"] },
    severity: { type: ["string", "null"] }
  }
});

const SOURCE_COMPARISON_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["schemaVersion", "approvedIntakeHash", "acquisitionManifestHash", "sourceSnapshotHash", "status", "rows", "limitations", "comparisonHash"],
  properties: {
    schemaVersion: { type: "string", enum: ["intake-source-comparison/1.0.0", "intake-source-comparison/1.1.0"] },
    approvedIntakeHash: SHA256_SCHEMA,
    acquisitionManifestHash: SHA256_SCHEMA,
    sourceSnapshotHash: SHA256_SCHEMA,
    status: { type: "string", enum: ["SCOPED_COMPARISON", "LOCAL_EVIDENCE_UNAVAILABLE"] },
    rows: { type: "array", items: SOURCE_COMPARISON_ROW_SCHEMA },
    referenceChecks: { type: "array", items: { type: "object" } },
    limitations: STRING_ARRAY_SCHEMA,
    comparisonHash: SHA256_SCHEMA
  }
});

const DECLARED_DOCUMENTATION_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["schemaVersion", "evidenceCeiling", "handoff", "topics", "mapped", "evidenceRefs", "notApplicable", "failureModes", "evidenceReferences", "dataSources", "outstandingWork"],
  properties: {
    schemaVersion: { const: "declared-documentation/1.0.0" },
    evidenceCeiling: { const: "DECLARED" },
    handoff: { type: ["object", "null"] },
    topics: { type: "object" },
    mapped: { type: "object" },
    evidenceRefs: { type: "object" },
    notApplicable: { type: "object" },
    failureModes: { type: "array", items: { type: "object" } },
    evidenceReferences: { type: "array", items: { type: "object" } },
    dataSources: { type: "array", items: { type: "object" } },
    outstandingWork: { type: "array", items: { type: "object" } }
  }
});

const RISK_DRIVER_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["id", "type", "title", "severity", "basisStatus", "domain", "findingIds", "controlIds"],
  properties: {
    id: { type: "string", minLength: 1 },
    type: { type: "string", minLength: 1 },
    title: { type: "string" },
    severity: { type: "string", minLength: 1 },
    basisStatus: { type: "string", minLength: 1 },
    domain: { type: ["string", "null"] },
    findingIds: STRING_ARRAY_SCHEMA,
    controlIds: STRING_ARRAY_SCHEMA,
    ruleIds: STRING_ARRAY_SCHEMA
  }
});

const DIMENSIONS_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: [
    "indicatorCoverage", "assessmentCoverage", "verifiedEvidenceCoverage", "evidenceCoverage", "controlAssurance",
    "documentationAlignment", "assuranceDeficit", "riskDetermination", "residualRisk", "riskDrivers", "gateStatus", "explanation"
  ],
  properties: {
    indicatorCoverage: { type: "integer", minimum: 0, maximum: 100 },
    assessmentCoverage: { type: "integer", minimum: 0, maximum: 100 },
    verifiedEvidenceCoverage: { type: "integer", minimum: 0, maximum: 100 },
    evidenceCoverage: { type: "integer", minimum: 0, maximum: 100 },
    controlAssurance: { type: "integer", minimum: 0, maximum: 100 },
    documentationAlignment: { type: "string", minLength: 1 },
    assuranceDeficit: { type: "string", minLength: 1 },
    riskDetermination: { type: "string", minLength: 1 },
    residualRisk: { type: "string", minLength: 1 },
    riskDrivers: { type: "array", items: RISK_DRIVER_SCHEMA },
    gateStatus: { type: "string", minLength: 1 },
    explanation: { type: "string", minLength: 1 }
  }
});

const HARD_GATE_ITEM_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: [
    "id", "code", "outcome", "title", "rationale", "basisStatus", "evidenceIds", "requiredHumanAuthorities",
    "clearanceCriteria", "requiredEvidenceKinds", "blockedTransition", "reviewRequiredForTransition", "controlIds", "requirementIds", "ruleIds"
  ],
  properties: {
    id: { type: "string", minLength: 1 },
    code: { type: "string", minLength: 1 },
    outcome: { type: "string", minLength: 1 },
    title: { type: "string", minLength: 1 },
    rationale: { type: "string" },
    basisStatus: { type: "string", minLength: 1 },
    evidenceIds: STRING_ARRAY_SCHEMA,
    requiredHumanAuthorities: { type: "array", items: { type: "string", enum: HUMAN_AUTHORITIES } },
    clearanceCriteria: STRING_ARRAY_SCHEMA,
    requiredEvidenceKinds: STRING_ARRAY_SCHEMA,
    blockedTransition: { type: ["string", "null"] },
    reviewRequiredForTransition: { type: ["string", "null"] },
    controlIds: STRING_ARRAY_SCHEMA,
    requirementIds: STRING_ARRAY_SCHEMA,
    ruleIds: STRING_ARRAY_SCHEMA
  }
});

const HUMAN_DECISION_ITEM_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["authority", "reasons", "status"],
  properties: {
    authority: { type: "string", enum: HUMAN_AUTHORITIES },
    reasons: STRING_ARRAY_SCHEMA,
    status: { type: "string", minLength: 1 }
  }
});

const ACTION_GROUNDING_ITEM_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: [
    "id", "actionId", "tacticId", "tacticVersion", "lockedFindingIds", "findingDefinitionIds", "assessmentObjectIds",
    "requiredEvidence", "acceptanceCriteria", "verificationMethod", "status", "reason"
  ],
  properties: {
    id: { type: "string", minLength: 1 },
    actionId: { type: "string", minLength: 1 },
    tacticId: { type: "string", minLength: 1 },
    tacticVersion: { type: "string", minLength: 1 },
    lockedFindingIds: STRING_ARRAY_SCHEMA,
    findingDefinitionIds: STRING_ARRAY_SCHEMA,
    assessmentObjectIds: STRING_ARRAY_SCHEMA,
    requiredEvidence: STRING_ARRAY_SCHEMA,
    acceptanceCriteria: STRING_ARRAY_SCHEMA,
    verificationMethod: { type: "string" },
    status: { type: "string", minLength: 1 },
    reason: { type: "string", minLength: 1 }
  }
});

const COVERAGE_ENTRY_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["id", "objectId", "parentId", "kind", "domain", "lifecycleStages", "title", "status", "mandatory", "evidenceStatus"],
  properties: {
    id: { type: "string", minLength: 1 },
    objectId: { type: "string", minLength: 1 },
    parentId: { type: ["string", "null"] },
    kind: { type: "string", minLength: 1 },
    domain: { type: "string", minLength: 1 },
    lifecycleStages: STRING_ARRAY_SCHEMA,
    title: { type: "string" },
    status: { type: "string", enum: COVERAGE_STATES },
    mandatory: { type: "boolean" },
    evidenceStatus: { type: ["string", "null"] }
  }
});

const COVERAGE_MATRIX_SCHEMA = Object.freeze({
  type: ["object", "null"], additionalProperties: false,
  required: ["version", "complete", "entries", "counts", "domainStatus"],
  properties: {
    version: { type: "string", minLength: 1 },
    complete: { type: "boolean" },
    entries: { type: "array", items: COVERAGE_ENTRY_SCHEMA },
    counts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
    domainStatus: { type: "object", additionalProperties: { type: "string" } }
  }
});

const PUBLICATION_GATE_SCHEMA = Object.freeze({
  type: ["object", "null"], additionalProperties: false,
  required: ["version", "status", "blockers", "limitations", "readinessIndependent", "statement"],
  properties: {
    version: { type: "string", minLength: 1 },
    status: { type: "string", enum: PUBLICATION_STATES },
    blockers: STRING_ARRAY_SCHEMA,
    limitations: STRING_ARRAY_SCHEMA,
    readinessIndependent: { const: true },
    statement: { type: "string", minLength: 1 }
  }
});

const COGNITIVE_OBJECT_FIELDS = Object.freeze([
  "solutionModel", "coverage", "coverageMatrix", "narrative", "factCheck", "factCheckIntegrity", "publicationGate", "budget"
]);
const COGNITIVE_ARRAY_FIELDS = Object.freeze([
  "claimLedger", "contradictionGraph", "verificationRecords", "adjudicatedClaims", "unresolvedClaims", "lockedFindings",
  "findingLockRecords", "derivedSourceUnits", "reanalysisTrace", "actionGroundingRecords", "transmissionManifest",
  "modelExecutionTrace", "integrityIncidents"
]);

const APPROVED_BUDGET_METRICS = { calls: "maxCalls", tokens: "maxTokens", elapsedMs: "maxMs" };
const BUDGET_CAP_SCHEMA = {
  type: "object", additionalProperties: false, required: Object.keys(APPROVED_BUDGET_METRICS),
  properties: Object.fromEntries(Object.keys(APPROVED_BUDGET_METRICS).map((metric) => [metric, { type: "integer", minimum: 0 }]))
};
const APPROVAL_HASH_FIELDS = ["snapshotHash", "packetManifestHash", "fullWorkPlanHash", "proposalHash", "forecastHash", "approvalHash"];
const DISTINCT_IDS_SCHEMA = { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", minLength: 1 } };
const PARTIAL_APPROVAL_PROPERTIES = {
  version: { const: PARTIAL_BUDGET_APPROVAL_VERSION }, confirmed: { const: true }, runId: { type: "string", minLength: 1 },
  ...Object.fromEntries(APPROVAL_HASH_FIELDS.map((field) => [field, SHA256_SCHEMA])),
  deferredBatchIds: DISTINCT_IDS_SCHEMA, scenarioId: { enum: ["NONE", "HALF", "MAXIMUM"] },
  limits: { type: "object", additionalProperties: false, required: ["run", "stages"], properties: {
    run: BUDGET_CAP_SCHEMA, stages: { type: "object", minProperties: 1, additionalProperties: BUDGET_CAP_SCHEMA }
  } },
  extraAttempts: { type: "integer", minimum: 0 }
};
const DEFERRED_BATCH_PROPERTIES = {
  id: { type: "string", pattern: "^domain-batch-[a-f0-9]{24}$" }, domain: { enum: Object.keys(DOMAINS) },
  workItemIds: DISTINCT_IDS_SCHEMA, sourceUnitIds: { ...DISTINCT_IDS_SCHEMA, items: { type: "string", pattern: "^unit-[a-f0-9]{24}$" } }
};
const REVIEWED_PARTIAL_PROPERTIES = {
  approval: { type: "object", additionalProperties: false, required: Object.keys(PARTIAL_APPROVAL_PROPERTIES), properties: PARTIAL_APPROVAL_PROPERTIES },
  deferredBatches: { type: "array", minItems: 1, items: {
    type: "object", additionalProperties: false, required: Object.keys(DEFERRED_BATCH_PROPERTIES), properties: DEFERRED_BATCH_PROPERTIES
  } }
};

const VERIFICATION_BRANCH_COUNT_FIELDS = ["completedChecks", "failedChecks", "failedBeforeTransport", "providerAttempts", "failedProviderAttempts", "attemptsWithUsage", "attemptsWithTotalTokens"];
const VERIFICATION_BRANCH_SCHEMA = {
  type: "object", additionalProperties: false, required: ["status", "skipReason", "usageAvailability", ...VERIFICATION_BRANCH_COUNT_FIELDS],
  properties: {
    status: { enum: ["SKIPPED", "COMPLETED", "PARTIAL", "FAILED"], description: "Execution status of the checks in this branch. Verdicts are in the verification records." },
    skipReason: { type: ["string", "null"] },
    usageAvailability: { enum: ["NOT_ATTEMPTED", "UNAVAILABLE", "PARTIAL", "AVAILABLE"], description: "AVAILABLE requires measured total tokens for each provider attempt." },
    ...Object.fromEntries(VERIFICATION_BRANCH_COUNT_FIELDS.map((field) => [field, { type: "integer", minimum: 0 }]))
  }
};
const VERIFICATION_TELEMETRY_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["branches", "locallyRejectedClaimCount", "solutionFactIntegrityIssueCount", "narrativeFactCheckIntegrityValid"],
  properties: {
    branches: {
      type: "object", additionalProperties: false, required: [...VERIFICATION_BRANCHES],
      properties: Object.fromEntries(VERIFICATION_BRANCHES.map((branch) => [branch, VERIFICATION_BRANCH_SCHEMA]))
    },
    locallyRejectedClaimCount: { type: "integer", minimum: 0 },
    solutionFactIntegrityIssueCount: { type: ["integer", "null"], minimum: 0 },
    narrativeFactCheckIntegrityValid: { type: ["boolean", "null"] }
  }
};

const COGNITIVE_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["contractVersion", "rolloutMode", "authorityBoundary", ...COGNITIVE_OBJECT_FIELDS, ...COGNITIVE_ARRAY_FIELDS],
  properties: {
    contractVersion: { const: COGNITIVE_CONTRACT_VERSION },
    rolloutMode: { const: "ENABLED" },
    authorityBoundary: { type: "string", minLength: 1 },
    solutionModel: { type: "object" },
    coverage: {
      type: "object", required: ["complete"],
      properties: {
        complete: { type: "boolean" }, verificationTelemetry: VERIFICATION_TELEMETRY_SCHEMA,
        itemSearchScopes: {
          type: "array", items: {
            type: "object", additionalProperties: false, required: ["domain", "objectId", "scope"],
            properties: {
              domain: { type: "string", enum: ["A", "B", "C", "D", "E", "F"] },
              objectId: { type: "string", minLength: 1 },
              scope: { enum: ["BOUNDED_EVIDENCE_BATCH", "NO_RELEVANT_EVIDENCE_PACKET"] }
            }
          }
        }
      }
    },
    coverageMatrix: COVERAGE_MATRIX_SCHEMA,
    narrative: { type: "object" },
    factCheck: { type: "object" },
    factCheckIntegrity: { type: "object" },
    publicationGate: PUBLICATION_GATE_SCHEMA,
    budget: { type: "object", properties: { reviewedPartial: {
      type: "object", additionalProperties: false, required: Object.keys(REVIEWED_PARTIAL_PROPERTIES), properties: REVIEWED_PARTIAL_PROPERTIES
    } } },
    claimLedger: { type: "array" },
    contradictionGraph: { type: "array" },
    verificationRecords: { type: "array" },
    adjudicatedClaims: { type: "array" },
    unresolvedClaims: { type: "array" },
    lockedFindings: { type: "array" },
    findingLockRecords: { type: "array" },
    derivedSourceUnits: { type: "array" },
    reanalysisTrace: { type: "array" },
    actionGroundingRecords: { type: "array", items: ACTION_GROUNDING_ITEM_SCHEMA },
    transmissionManifest: { type: "array" },
    modelExecutionTrace: { type: "array" },
    integrityIncidents: { type: "array" }
  }
});

export function readinessPackageJsonSchema(schemaVersion = "2.6.0") {
  invariant(READINESS_PACKAGE_VERSIONS.includes(schemaVersion), "ReadinessPackage schemaVersion is unsupported");
  const fields = [...COMMON_FIELDS, ...(schemaVersion === "2.6.0" ? ["cognitive"] : [])];
  const properties = Object.fromEntries(fields.map((field) => {
    if (ARRAY_FIELDS.includes(field)) return [field, { type: "array" }];
    if (NULLABLE_OBJECT_FIELDS.includes(field)) return [field, { type: ["object", "null"] }];
    return [field, { type: "object" }];
  }));
  Object.assign(properties, {
    schemaVersion: { const: schemaVersion },
    packageId: { type: "string", pattern: "^readiness-package-" },
    runId: { type: "string", minLength: 1 },
    engineVersion: { type: "string", minLength: 1 },
    rulesetVersion: { type: "string", minLength: 1 },
    generatedAt: { type: "string", format: "date-time" },
    packageHash: SHA256_SCHEMA,
    knowledge: KNOWLEDGE_SCHEMA,
    assessmentIntake: {
      type: "object",
      required: ["version", "immutable"],
      properties: {
        version: { type: "string", minLength: 1 },
        immutable: { const: true },
        declaredDocumentation: DECLARED_DOCUMENTATION_SCHEMA
      }
    },
    documentationReadiness: {
      type: "object",
      required: ["version", "status", "documentationToCodeAlignment"],
      properties: {
        version: { type: "string", minLength: 1 },
        status: { type: "string", minLength: 1 },
        documentationToCodeAlignment: { type: "string", minLength: 1 },
        sourceComparison: SOURCE_COMPARISON_SCHEMA
      }
    },
    evidence: { type: "array", items: EVIDENCE_ITEM_SCHEMA },
    sourceIngestion: SOURCE_INGESTION_SCHEMA,
    assuranceSummary: {
      type: "object",
      properties: {
        sourceOmissions: {
          type: "object", additionalProperties: false, required: ["diagnosticsAvailable", "sources"],
          properties: {
            diagnosticsAvailable: { type: "boolean" },
            sources: { type: "array", items: {
              type: "object", additionalProperties: false, required: ["path", "issues"],
              properties: {
                path: { type: "string" },
                issues: { type: "array", minItems: 1, items: {
                  type: "object", additionalProperties: false, required: ["code", "label", "reasonCodes", "recoveryAction"],
                  properties: {
                    code: { type: "string" }, label: { type: "string" }, reasonCodes: STRING_ARRAY_SCHEMA, recoveryAction: { type: "string" }
                  }
                } }
              }
            } }
          }
        }
      }
    },
    dimensions: DIMENSIONS_SCHEMA,
    hardGates: { type: "array", items: HARD_GATE_ITEM_SCHEMA },
    humanDecisionRequirements: { type: "array", items: HUMAN_DECISION_ITEM_SCHEMA },
    actionGroundingRecords: { type: "array", items: ACTION_GROUNDING_ITEM_SCHEMA },
    coverageMatrix: COVERAGE_MATRIX_SCHEMA,
    publicationGate: PUBLICATION_GATE_SCHEMA,
    documentationGate: { ...HARD_GATE_ITEM_SCHEMA, type: ["object", "null"] },
    recommendation: {
      type: "object", additionalProperties: false,
      required: ["outcome", "rationale", "formalApproval", "boundary"],
      properties: {
        outcome: { type: "string", enum: READINESS_OUTCOMES }, rationale: { type: "string" },
        formalApproval: { const: false }, boundary: { type: "string", minLength: 1 }
      }
    },
    transitionBoundary: {
      type: "object", required: ["immutable"], properties: { immutable: { const: true } }
    },
    trace: {
      type: "object", additionalProperties: false,
      required: ["inputHash", "evidenceSnapshotHash", "stages", "startedAt", "completedAt"],
      properties: {
        inputHash: { type: "string", minLength: 1 }, evidenceSnapshotHash: { type: "string", minLength: 1 },
        stages: { type: "array" }, startedAt: { type: "string", format: "date-time" }, completedAt: { type: "string", format: "date-time" }
      }
    }
  });
  if (schemaVersion === "2.6.0") properties.cognitive = COGNITIVE_SCHEMA;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://ai-governance-engine.invalid/contracts/readiness-package/${schemaVersion}`,
    title: `ReadinessPackage ${schemaVersion}`,
    description: "Nested integration contract for published ledgers and cognitive required keys. Local runtime validation additionally enforces cross-ledger hashes, package integrity, JSON safety, and nested cognitive invariants.",
    "x-contract-coverage": "NESTED_LEDGERS_AND_GOVERNANCE_INVARIANTS",
    type: "object",
    additionalProperties: false,
    required: fields,
    properties
  };
}

function objectValue(value, path) {
  invariant(value && typeof value === "object" && !Array.isArray(value), `${path} must be an object`);
}

function jsonSafe(value, path = "$") {
  invariant(value !== undefined, `${path} must not be undefined`);
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    invariant(Number.isFinite(value), `${path} must be a finite number`);
    return;
  }
  invariant(typeof value === "object", `${path} contains a non-JSON value`);
  if (Array.isArray(value)) {
    value.forEach((item, index) => jsonSafe(item, `${path}[${index}]`));
    return;
  }
  invariant(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null, `${path} must be a plain object`);
  for (const [key, child] of Object.entries(value)) jsonSafe(child, `${path}.${key}`);
}

function exactFields(value, properties, path) {
  objectValue(value, path);
  invariant(Object.keys(value).length === Object.keys(properties).length && Object.keys(properties).every((field) => Object.hasOwn(value, field)),
    `${path} contains missing or unregistered fields`);
}

function validateReviewedPartial(pkg) {
  const { budget } = pkg.cognitive;
  if (!Object.hasOwn(budget, "reviewedPartial")) return;
  exactFields(budget.reviewedPartial, REVIEWED_PARTIAL_PROPERTIES, "package.cognitive.budget.reviewedPartial");
  const { approval, deferredBatches } = budget.reviewedPartial;
  exactFields(approval, PARTIAL_APPROVAL_PROPERTIES, "partial budget approval");
  const { approvalHash, ...binding } = approval;
  invariant(!Object.hasOwn(budget, "reviewed") && approval.confirmed === true && approval.version === PARTIAL_BUDGET_APPROVAL_VERSION
    && approval.runId === pkg.runId && PARTIAL_APPROVAL_PROPERTIES.scenarioId.enum.includes(approval.scenarioId)
    && APPROVAL_HASH_FIELDS.every((field) => typeof approval[field] === "string" && /^[a-f0-9]{64}$/.test(approval[field]))
    && approvalHash === sha256(binding), "Partial budget approval failed its integrity check");
  invariant(Number.isSafeInteger(approval.extraAttempts) && approval.extraAttempts >= 0
    && approval.extraAttempts === budget.executionAllowances?.maxAdditionalAttempts, "Partial budget approval attempt allowance differs from execution");
  objectValue(approval.limits?.stages, "partial budget stage limits");
  for (const [metric, cap] of Object.entries(APPROVED_BUDGET_METRICS)) {
    const stageCaps = Object.fromEntries(Object.entries(approval.limits.stages).map(([stage, limits]) => [stage, limits?.[metric]]));
    invariant(Number.isSafeInteger(approval.limits.run?.[metric]) && approval.limits.run[metric] === budget[cap]
      && sha256(stageCaps) === sha256(budget[`${cap}ByStage`]), "Partial budget approval caps differ from execution");
  }
  invariant(Array.isArray(deferredBatches) && deferredBatches.length > 0, "Partial budget approval requires deferred batches");
  const deferredItemKeys = deferredBatches.flatMap((batch) => {
    exactFields(batch, DEFERRED_BATCH_PROPERTIES, "deferred batch");
    invariant(Object.hasOwn(DOMAINS, batch.domain) && Array.isArray(batch.workItemIds) && batch.workItemIds.length > 0
      && batch.id === stableId("domain-batch", { domain: batch.domain, workItemIds: batch.workItemIds }), "Invalid deferred batch work identity");
    invariant(Array.isArray(batch.sourceUnitIds) && batch.sourceUnitIds.length > 0 && new Set(batch.sourceUnitIds).size === batch.sourceUnitIds.length
      && batch.sourceUnitIds.every((id) => typeof id === "string" && /^unit-[a-f0-9]{24}$/.test(id)), "Deferred batches must reference opaque evidence IDs");
    return batch.workItemIds.map((id) => `${batch.domain}:${id}`);
  });
  invariant(sha256(deferredBatches.map(({ id }) => id)) === sha256(approval.deferredBatchIds), "Deferred batches differ from the approved list");
  const rows = pkg.coverageMatrix.entries.filter(({ evidenceStatus }) => evidenceStatus === "DEFERRED_BY_SCOPE");
  invariant(new Set(deferredItemKeys).size === deferredItemKeys.length && rows.every(({ status, mandatory }) => status === "UNKNOWN" && mandatory === true)
    && sha256(rows.map(({ domain, objectId }) => `${domain}:${objectId}`).sort()) === sha256(deferredItemKeys.sort()), "Deferred criteria differ from the coverage matrix");
}

function validateCognitiveContract(pkg) {
  if (pkg.schemaVersion === "1.4.0") {
    invariant(!Object.hasOwn(pkg, "cognitive"), "ReadinessPackage 1.4.0 must not contain a cognitive contract");
    return;
  }
  objectValue(pkg.cognitive, "package.cognitive");
  invariant(pkg.cognitive.contractVersion === "3.1.0", "package.cognitive.contractVersion is unsupported");
  invariant(pkg.cognitive.rolloutMode === "ENABLED", "package.cognitive.rolloutMode must be ENABLED");
  for (const field of ["solutionModel", "coverage", "coverageMatrix", "narrative", "factCheck", "factCheckIntegrity", "publicationGate", "budget"]) objectValue(pkg.cognitive[field], `package.cognitive.${field}`);
  for (const field of ["claimLedger", "contradictionGraph", "verificationRecords", "adjudicatedClaims", "unresolvedClaims", "lockedFindings", "findingLockRecords", "derivedSourceUnits", "reanalysisTrace", "actionGroundingRecords", "transmissionManifest", "modelExecutionTrace", "integrityIncidents"]) {
    invariant(Array.isArray(pkg.cognitive[field]), `package.cognitive.${field} must be an array`);
  }
  invariant(typeof pkg.cognitive.coverage.complete === "boolean", "package.cognitive.coverage.complete must be a boolean");
  invariant(typeof pkg.cognitive.authorityBoundary === "string" && pkg.cognitive.authorityBoundary.length > 0, "package.cognitive.authorityBoundary is required");
  invariant(sha256(pkg.coverageMatrix) === sha256(pkg.cognitive.coverageMatrix), "package.coverageMatrix must match the cognitive coverage matrix");
  validateReviewedPartial(pkg);
  invariant(sha256(pkg.derivedSourceUnits) === sha256(pkg.cognitive.derivedSourceUnits), "package.derivedSourceUnits must match the cognitive derived-source ledger");
  invariant(sha256(pkg.adjudicatedClaims) === sha256(pkg.cognitive.adjudicatedClaims), "package.adjudicatedClaims must match the cognitive claim ledger");
  invariant(sha256(pkg.unresolvedClaims) === sha256(pkg.cognitive.unresolvedClaims), "package.unresolvedClaims must match the cognitive unresolved ledger");
  invariant(sha256(pkg.findingLockRecords) === sha256(pkg.cognitive.findingLockRecords), "package.findingLockRecords must match the cognitive finding locks");
  invariant(sha256(pkg.reanalysisTrace) === sha256(pkg.cognitive.reanalysisTrace), "package.reanalysisTrace must match the cognitive reanalysis ledger");
  invariant(sha256(pkg.actionGroundingRecords) === sha256(pkg.cognitive.actionGroundingRecords), "package.actionGroundingRecords must match the cognitive action-grounding ledger");
  invariant(sha256(pkg.publicationGate) === sha256(pkg.cognitive.publicationGate), "package.publicationGate must match the cognitive publication gate");
}

export function validateReadinessPackage(pkg) {
  objectValue(pkg, "package");
  invariant(READINESS_PACKAGE_VERSIONS.includes(pkg.schemaVersion), "ReadinessPackage schemaVersion is unsupported");
  const expectedFields = [...COMMON_FIELDS, ...(pkg.schemaVersion === "2.6.0" ? ["cognitive"] : [])].sort();
  invariant(Object.keys(pkg).sort().join("|") === expectedFields.join("|"), `ReadinessPackage ${pkg.schemaVersion} contains missing or unregistered fields`);
  jsonSafe(pkg);

  invariant(typeof pkg.packageId === "string" && pkg.packageId.startsWith("readiness-package-"), "package.packageId is invalid");
  invariant(typeof pkg.runId === "string" && pkg.runId.length > 0, "package.runId is required");
  invariant(typeof pkg.engineVersion === "string" && pkg.engineVersion.length > 0, "package.engineVersion is required");
  invariant(typeof pkg.rulesetVersion === "string" && pkg.rulesetVersion.length > 0, "package.rulesetVersion is required");
  invariant(typeof pkg.generatedAt === "string" && !Number.isNaN(Date.parse(pkg.generatedAt)), "package.generatedAt must be an ISO date-time");
  for (const field of ["knowledge", "solution", "assessmentIntake", "solutionProfile", "documentationReadiness", "sourceIngestion", "recommendation", "dimensions", "transitionBoundary", "assuranceSummary", "trace"]) objectValue(pkg[field], `package.${field}`);
  for (const field of ARRAY_FIELDS) invariant(Array.isArray(pkg[field]), `package.${field} must be an array`);
  invariant(pkg.documentationGate === null || (pkg.documentationGate && typeof pkg.documentationGate === "object" && !Array.isArray(pkg.documentationGate)), "package.documentationGate must be an object or null");
  invariant(pkg.publicationGate === null || (pkg.publicationGate && typeof pkg.publicationGate === "object" && !Array.isArray(pkg.publicationGate)), "package.publicationGate must be an object or null");
  invariant(pkg.coverageMatrix === null || (pkg.coverageMatrix && typeof pkg.coverageMatrix === "object" && !Array.isArray(pkg.coverageMatrix)), "package.coverageMatrix must be an object or null");
  invariant(READINESS_OUTCOMES.includes(pkg.recommendation.outcome), "package.recommendation.outcome is invalid");
  invariant(pkg.recommendation.formalApproval === false, "package.recommendation.formalApproval must remain false");
  invariant(pkg.transitionBoundary.immutable === true, "package.transitionBoundary must be immutable");
  if (pkg.assessmentIntake.declaredDocumentation !== undefined) {
    objectValue(pkg.assessmentIntake.declaredDocumentation, "package.assessmentIntake.declaredDocumentation");
    invariant(pkg.assessmentIntake.declaredDocumentation.schemaVersion === "declared-documentation/1.0.0" && pkg.assessmentIntake.declaredDocumentation.evidenceCeiling === "DECLARED", "package.assessmentIntake.declaredDocumentation is invalid");
  }
  if (pkg.documentationReadiness.sourceComparison !== undefined) {
    objectValue(pkg.documentationReadiness.sourceComparison, "package.documentationReadiness.sourceComparison");
    invariant(["intake-source-comparison/1.0.0", "intake-source-comparison/1.1.0"].includes(pkg.documentationReadiness.sourceComparison.schemaVersion), "package.documentationReadiness.sourceComparison.schemaVersion is unsupported");
  }
  invariant(Array.isArray(pkg.trace.stages), "package.trace.stages must be an array");
  invariant(typeof pkg.trace.inputHash === "string" && typeof pkg.trace.evidenceSnapshotHash === "string", "package trace hashes are required");
  validateCognitiveContract(pkg);

  const { packageHash, ...payload } = pkg;
  invariant(typeof packageHash === "string" && packageHash === sha256(payload), "ReadinessPackage failed its integrity check");
  return pkg;
}
