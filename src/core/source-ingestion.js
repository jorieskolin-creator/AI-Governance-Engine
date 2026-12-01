import { classifyArtifact, invariant, normalizePath } from "../contracts.js";
import { CODE_EVIDENCE_SUMMARY_VERSION } from "../intake/code-evidence.js";
import { DOCUMENT_EVIDENCE_SUMMARY_VERSION } from "../intake/document-evidence.js";
import { MEDIA_EVIDENCE_SUMMARY_VERSION } from "../intake/media-evidence.js";
import { TABULAR_EVIDENCE_SUMMARY_VERSION } from "../intake/tabular-evidence.js";
import {
  acceptedFormatsByMime, classifyUploadPath, ingestionCounts, isMacosFinderMetadata, MACOS_METADATA_REASON, MAX_SCOPE_FILES,
  MAX_SOURCE_BYTES, normalizeRepositoryPath, normalizeScopeExclusions, REPOSITORY_SCOPE_VERSION, repositoryScopeMatcher, SOURCE_INGESTION_VERSION
} from "../../public/upload-types.js";
import { sha256 } from "./hash.js";
import { screenSensitiveValue } from "./privacy.js";

export const INGESTION_DISPOSITIONS = Object.freeze([
  "ACCEPTED", "PARSED", "KNOWN_IRRELEVANT", "UNSUPPORTED_SOURCE_LIKE", "UNSUPPORTED_BINARY", "PARSE_FAILED", "REJECTED_UNSAFE",
  "EXCLUDED_BY_SCOPE", "LIMITED_EVIDENCE_ROLE"
]);
export const EVIDENCE_ACQUISITION_VERSION = "evidence-acquisition-1.2.0";

const riskyDispositions = new Set(["UNSUPPORTED_SOURCE_LIKE", "PARSE_FAILED", "REJECTED_UNSAFE"]);

const selectionModes = new Set(["FOLDER_SELECTION", "FOLDER_AND_FILES", "INDIVIDUAL_FILES", "API_SUBMISSION"]);
const sha256Pattern = /^[a-f0-9]{64}$/;
export const LIMITED_SOURCE_ROLES = Object.freeze(["REFERENCE_ONLY", "CONTEXT_ONLY", "TEST_IMPLEMENTATION", "DECLARATION_ONLY_HANDOFF"]);
const sourceSize = (size) => Number.isSafeInteger(size) && size >= 0 ? size : null;

export function prepareRepositoryScope(input) {
  try {
    invariant(Array.isArray(input?.sources), "sources must be an array");
    const seen = new Set();
    const scoped = input.repositoryScope !== undefined;
    const sources = [];
    const skippedMetadata = [];
    for (const source of input.sources) {
      const path = normalizeRepositoryPath(source?.path);
      invariant(!seen.has(path), "Source paths must be unique");
      seen.add(path);
      if (isMacosFinderMetadata(path)) {
        if (!scoped) {
          invariant(screenSensitiveValue(path) === path, "Source paths must not contain restricted identifiers or sensitive values");
          skippedMetadata.push({ path });
        }
      } else sources.push({ ...source, path });
    }
    if (!scoped) return { sources, scope: null, skippedMetadata };

    const raw = input.repositoryScope;
    invariant(raw?.version === REPOSITORY_SCOPE_VERSION && raw.reviewed === true, "Explicit review of the supported repository scope version is required");
    invariant(input.sourceIngestion == null, "Use the reviewed scope inventory instead of a separate source-ingestion inventory");
    invariant(Array.isArray(raw.inventory) && raw.inventory.length > 0 && raw.inventory.length <= MAX_SCOPE_FILES, "Review between 1 and 10,000 inventory paths");
    const safeMetadata = (value) => {
      invariant(screenSensitiveValue(value) === value, "Scope paths, root and reasons must not contain restricted identifiers or sensitive values");
      return value;
    };
    const assessedRoot = raw.assessedRoot == null ? null : safeMetadata(normalizeRepositoryPath(raw.assessedRoot));
    invariant(!assessedRoot?.includes("/"), "The assessed root is a folder name, not a path");
    const exclusions = normalizeScopeExclusions(raw.exclusions).map(({ path, reason }) => ({ path: safeMetadata(path), reason: safeMetadata(reason) }));
    const inventory = new Map();
    for (const item of raw.inventory) {
      const path = safeMetadata(normalizeRepositoryPath(item?.path));
      invariant(path !== "intended-use-dossier.json", "The Engine's approved Intake path is reserved; add the source under another name");
      invariant(!inventory.has(path), "Inventory paths must be unique");
      const mimeType = typeof item.mimeType === "string" && Object.hasOwn(acceptedFormatsByMime, item.mimeType) ? item.mimeType : "";
      inventory.set(path, { path, size: sourceSize(item.size), mimeType, readFailed: item.reasonCode === "BROWSER_READ_FAILED" });
    }
    invariant([...seen].every((path) => inventory.has(path)), "Every submitted source must appear in the reviewed inventory");
    const matchRule = repositoryScopeMatcher(exclusions);
    return {
      sources: sources.filter(({ path }) => !matchRule(path)),
      scope: { assessedRoot, exclusions, inventory, matchRule, selectionMode: selectionModes.has(raw.selectionMode) ? raw.selectionMode : "API_SUBMISSION" }
    };
  } catch (error) {
    throw Object.assign(error, { statusCode: 422, failureCode: "PREFLIGHT_INPUT_INVALID" });
  }
}

function safeItem(raw, { failure = false, scoped = false } = {}) {
  const path = normalizePath(String(raw?.path ?? ""));
  const classified = classifyUploadPath(path, raw?.mimeType ?? "", { reviewedScope: scoped });
  let { disposition, reasonCode } = classified;
  if (failure) {
    disposition = raw.disposition === "REJECTED_UNSAFE" ? "REJECTED_UNSAFE" : "PARSE_FAILED";
    reasonCode = raw.reasonCode ?? disposition;
  } else if (disposition === "ACCEPTED" || scoped && disposition === "UNSUPPORTED_BINARY") {
    disposition = "PARSE_FAILED";
    reasonCode = raw.size > MAX_SOURCE_BYTES ? "SOURCE_SIZE_LIMIT" : raw.readFailed ? "BROWSER_READ_FAILED" : classified.disposition === "ACCEPTED" ? "SOURCE_NOT_SUBMITTED" : classified.reasonCode;
  }
  return {
    path, size: sourceSize(raw.size), mimeType: classified.mimeType, format: classified.format,
    artifactClass: classifyArtifact(path), disposition, reasonCode,
    riskClass: riskyDispositions.has(disposition) ? "REVIEW_REQUIRED" : "IRRELEVANT"
  };
}

function suppliedSourceHash(source) {
  if (source.encoding !== "base64") return sha256(source.content);
  if (source.content.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(source.content)) return sha256(Buffer.from(source.content, "base64"));
  return sha256({ encoding: source.encoding, content: source.content });
}

function reviewedScopeItems(scope, parsedByPath, failedSources, scopedSources, handoffPaths) {
  const failures = new Map(failedSources.map((item) => [item.path, item]));
  const supplied = new Map(scopedSources.map((item) => [item.path, item]));
  return [...scope.inventory.values()].map((item) => {
    if (isMacosFinderMetadata(item.path)) return safeItem(item, { scoped: true });
    const rule = scope.matchRule(item.path);
    if (rule) return {
      path: item.path, size: item.size, mimeType: "", format: null, artifactClass: classifyArtifact(item.path),
      disposition: "EXCLUDED_BY_SCOPE", reasonCode: "REVIEWED_SCOPE_EXCLUSION", riskClass: "REVIEW_REQUIRED", scopeRulePath: rule.path
    };
    const parsed = parsedByPath.get(item.path);
    if (parsed) return parsed;
    const source = supplied.get(item.path);
    const failure = failures.get(item.path);
    const value = safeItem({ ...item, ...failure }, { failure: Boolean(failure), scoped: true });
    if (handoffPaths.has(item.path)) Object.assign(value, {
      disposition: "LIMITED_EVIDENCE_ROLE", reasonCode: "DECLARATION_ONLY_HANDOFF", limitedEvidenceRole: "DECLARATION_ONLY_HANDOFF", riskClass: "RELEVANT"
    });
    if (source) value.sourceHash = suppliedSourceHash(source);
    return value;
  });
}

function acceptedItem(source) {
  const path = normalizePath(source.path);
  return {
    path,
    size: Number.isFinite(Number(source.size)) ? Number(source.size) : typeof source.content === "string" ? source.content.length : null,
    mimeType: source.mimeType ?? "text/plain",
    format: source.format ?? null,
    artifactClass: source.artifactClass ?? classifyArtifact(path, source.metadata),
    disposition: "PARSED",
    reasonCode: "PARSED_SUCCESSFULLY",
    riskClass: "RELEVANT",
    acquisitionLane: source.acquisitionLane ?? "DOCUMENT_MEDIA_SCREENING",
    rawContentPolicy: source.rawContentPolicy ?? "REDACTED_CONTENT_REQUIRES_APPROVAL",
    egressPolicy: source.egressPolicy ?? "REDACTED_SOURCE_UNITS",
    derivedUnitIds: Array.isArray(source.derivedUnitIds) ? [...source.derivedUnitIds] : [],
    analyzerVersion: source.analyzerVersion ?? null,
    ...(LIMITED_SOURCE_ROLES.includes(source.evidenceRole) ? { limitedEvidenceRole: source.evidenceRole } : {})
  };
}

export function buildSourceIngestionManifest({ submitted = null, parsedSources = [], failedSources = [], selectionMode = "API_SUBMISSION",
  scope = null, scopedSources = [], skippedMetadata = [], handoffPaths = new Set(), declarationHandoffHash = null } = {}) {
  const parsedByPath = new Map(parsedSources.map((item) => [normalizePath(item.path), {
    ...acceptedItem(item), ...(scope ? { sourceHash: item.sha256 } : {})
  }]));
  const resultByPath = new Map();
  if (!scope) {
    for (const raw of Array.isArray(submitted?.items) ? submitted.items : []) {
      const item = safeItem(raw ?? {});
      resultByPath.set(item.path, item);
    }
    for (const [path, item] of parsedByPath) resultByPath.set(path, item);
    for (const failure of failedSources) {
      const item = safeItem(failure, { failure: true });
      resultByPath.set(item.path, item);
    }
    for (const entry of skippedMetadata) {
      const item = safeItem(entry);
      resultByPath.set(item.path, item);
    }
  }
  const result = scope ? reviewedScopeItems(scope, parsedByPath, failedSources, scopedSources, handoffPaths) : [...resultByPath.values()];
  const counts = ingestionCounts(result);
  const requiresReview = result.filter((item) => riskyDispositions.has(item.disposition) || item.disposition === "EXCLUDED_BY_SCOPE");
  const disclosedExclusions = result.some((item) => ["KNOWN_IRRELEVANT", "UNSUPPORTED_BINARY"].includes(item.disposition));
  const coverageStatus = requiresReview.length ? "INCOMPLETE_REVIEW_REQUIRED" : scope ? "SUBMITTED_SCOPE_ONLY" : disclosedExclusions ? "COMPLETE_WITH_DISCLOSED_EXCLUSIONS" : "COMPLETE";
  const laneCounts = Object.fromEntries([...new Set(result.map((item) => item.acquisitionLane).filter(Boolean))].sort()
    .map((lane) => [lane, result.filter((item) => item.acquisitionLane === lane).length]));
  const manifest = {
    version: SOURCE_INGESTION_VERSION,
    acquisitionContractVersion: EVIDENCE_ACQUISITION_VERSION,
    selectionMode: scope?.selectionMode ?? submitted?.selectionMode ?? selectionMode,
    selectionCompleteness: submitted ? "CLIENT_DECLARED" : "SUBMITTED_SCOPE_ONLY",
    ...counts,
    laneCounts,
    coverageStatus,
    relevantExclusionCount: requiresReview.length,
    items: result.sort((a, b) => scope ? (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) : a.path.localeCompare(b.path)),
    humanCoverageAcceptance: null,
    ...(scope ? { repositoryScope: {
      version: REPOSITORY_SCOPE_VERSION, reviewed: true, assessedRoot: scope.assessedRoot,
      exclusions: scope.exclusions, declarationHandoffHash
    } } : {})
  };
  return validateSourceIngestionManifest({ ...manifest, manifestHash: sha256(manifest) });
}

export function validateSourceIngestionManifest(manifest) {
  invariant(manifest && typeof manifest === "object" && !Array.isArray(manifest), "Source ingestion manifest is required");
  invariant(manifest.version === SOURCE_INGESTION_VERSION, "Source ingestion manifest version is unsupported");
  invariant(manifest.acquisitionContractVersion === EVIDENCE_ACQUISITION_VERSION, "Evidence acquisition contract version is unsupported");
  invariant(Array.isArray(manifest.items), "Source ingestion manifest items are required");
  if (manifest.repositoryScope) {
    const scope = manifest.repositoryScope;
    invariant(scope.version === REPOSITORY_SCOPE_VERSION && scope.reviewed === true, "Unsupported or unreviewed repository scope");
    invariant(scope.assessedRoot === null || !normalizeRepositoryPath(scope.assessedRoot).includes("/"), "Invalid assessed root");
    invariant(scope.declarationHandoffHash === null || sha256Pattern.test(scope.declarationHandoffHash), "Invalid scope handoff hash");
    const rules = normalizeScopeExclusions(scope.exclusions);
    invariant(sha256(rules) === sha256(scope.exclusions), "Scope exclusions must be canonical");
    const matchRule = repositoryScopeMatcher(rules);
    invariant(manifest.items.length > 0 && manifest.items.length <= MAX_SCOPE_FILES, "Invalid scoped inventory size");
    const paths = new Set();
    for (const item of manifest.items) {
      invariant(!paths.has(normalizeRepositoryPath(item.path)), "Scoped inventory paths must be unique");
      paths.add(item.path);
      const rule = matchRule(item.path);
      const automaticSkip = item.reasonCode === MACOS_METADATA_REASON;
      const matchesScope = automaticSkip
        ? isMacosFinderMetadata(item.path) && item.disposition === "KNOWN_IRRELEVANT" && item.riskClass === "IRRELEVANT"
          && item.scopeRulePath === undefined && item.sourceHash === undefined
        : rule ? item.disposition === "EXCLUDED_BY_SCOPE" && item.scopeRulePath === rule.path && item.sourceHash === undefined
          : item.disposition !== "EXCLUDED_BY_SCOPE" && item.scopeRulePath === undefined;
      invariant(matchesScope, "Scoped inventory does not match the reviewed exclusions");
      if (["PARSED", "LIMITED_EVIDENCE_ROLE"].includes(item.disposition)) invariant(sha256Pattern.test(item.sourceHash), "Scoped evidence must bind its source hash");
    }
    const reviewCount = manifest.items.filter((item) => riskyDispositions.has(item.disposition) || item.disposition === "EXCLUDED_BY_SCOPE").length;
    invariant(manifest.relevantExclusionCount === reviewCount && manifest.coverageStatus === (reviewCount ? "INCOMPLETE_REVIEW_REQUIRED" : "SUBMITTED_SCOPE_ONLY"), "Invalid scope coverage status");
  }
  for (const item of manifest.items.filter((entry) => entry.disposition === "PARSED")) {
    invariant(Array.isArray(item.derivedUnitIds), `Acquisition lineage is required for ${item.path}`);
    const noProviderEgress = item.egressPolicy === "NO_PROVIDER_EGRESS";
    if (noProviderEgress) invariant(item.limitedEvidenceRole === "REFERENCE_ONLY" && item.derivedUnitIds.length === 0, `No-egress acquisition is valid for reference-only evidence: ${item.path}`);
    const localSummaryPolicy = item.rawContentPolicy === "LOCAL_ONLY" && (noProviderEgress || item.egressPolicy === "DETERMINISTIC_SUMMARY_ONLY");
    const derivedCount = (min, max = min) => noProviderEgress || item.derivedUnitIds.length >= min && item.derivedUnitIds.length <= max;
    if (item.acquisitionLane === "CODE_CONFIGURATION_LOCAL_ANALYSIS") {
      invariant(localSummaryPolicy, `Code/configuration acquisition policy is invalid for ${item.path}`);
      invariant(item.analyzerVersion === CODE_EVIDENCE_SUMMARY_VERSION && derivedCount(1, 4), `Code/configuration derivation is invalid for ${item.path}`);
    } else if (item.acquisitionLane === "TABULAR_LOCAL_ANALYSIS") {
      invariant(localSummaryPolicy, `Tabular acquisition policy is invalid for ${item.path}`);
      invariant(item.analyzerVersion === TABULAR_EVIDENCE_SUMMARY_VERSION && derivedCount(1), `Tabular derivation is invalid for ${item.path}`);
    } else if (item.acquisitionLane === "MEDIA_LOCAL_OCR_ANALYSIS") {
      invariant(localSummaryPolicy, `Media acquisition policy is invalid for ${item.path}`);
      invariant(item.analyzerVersion === MEDIA_EVIDENCE_SUMMARY_VERSION && derivedCount(1, 2), `Media derivation is invalid for ${item.path}`);
    } else if (["DOCUMENT_LOCAL_ANALYSIS", "DOCUMENT_LOCAL_OCR_ANALYSIS"].includes(item.acquisitionLane)) {
      invariant(localSummaryPolicy, `Document acquisition policy is invalid for ${item.path}`);
      invariant(item.analyzerVersion === DOCUMENT_EVIDENCE_SUMMARY_VERSION && derivedCount(1, 3), `Document derivation is invalid for ${item.path}`);
    } else {
      invariant(["APPROVED_INTAKE", "DOCUMENT_MEDIA_SCREENING"].includes(item.acquisitionLane), `Acquisition lane is invalid for ${item.path}`);
      invariant(item.rawContentPolicy === "REDACTED_CONTENT_REQUIRES_APPROVAL" && item.egressPolicy === "REDACTED_SOURCE_UNITS", `Document/media acquisition policy is invalid for ${item.path}`);
      invariant(item.analyzerVersion === null && item.derivedUnitIds.length === 0, `Document/media derivation is invalid for ${item.path}`);
    }
  }
  const expectedLaneCounts = Object.fromEntries([...new Set(manifest.items.map((item) => item.acquisitionLane).filter(Boolean))].sort()
    .map((lane) => [lane, manifest.items.filter((item) => item.acquisitionLane === lane).length]));
  invariant(JSON.stringify(manifest.laneCounts) === JSON.stringify(expectedLaneCounts), "Source ingestion lane counts are inconsistent");
  const { manifestHash, ...payload } = manifest;
  invariant(typeof manifestHash === "string" && sha256(payload) === manifestHash, "Source ingestion manifest failed its integrity check");
  return manifest;
}

export function sourceCoverageRequiresReview(manifest) {
  return Boolean(manifest?.items?.some((item) => riskyDispositions.has(item.disposition) || item.disposition === "EXCLUDED_BY_SCOPE") && !manifest?.humanCoverageAcceptance);
}
