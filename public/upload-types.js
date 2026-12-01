export const SOURCE_INGESTION_VERSION = "source-ingestion-1.0.0";
export const REPOSITORY_SCOPE_VERSION = "repository-scope-1.0.0";
export const MAX_SCOPE_FILES = 10_000;
export const MAX_SCOPE_EXCLUSIONS = 200;
export const MAX_SOURCE_BYTES = 15 * 1024 * 1024;

// Keep path identity exact and case-sensitive. Do not resolve or decode ambiguous paths.
export function normalizeRepositoryPath(value, { allowDirectory = false } = {}) {
  if (typeof value !== "string" || !value || value.length > 1024 || /[\\:%*?<>|"\p{Cc}\p{Cf}]/u.test(value)) {
    throw new Error("Use a safe repository-relative path with forward slashes and no glob syntax.");
  }
  const path = allowDirectory && value.endsWith("/") ? value.slice(0, -1) : value;
  if (path.split("/").some((part) => !part || part.trim() !== part || part.endsWith("."))) {
    throw new Error("Use a repository-relative path without empty, dot or parent segments.");
  }
  return value;
}

export function normalizeScopeExclusions(exclusions) {
  if (!Array.isArray(exclusions) || exclusions.length > MAX_SCOPE_EXCLUSIONS) throw new Error("Provide at most 200 scope exclusions.");
  const seen = new Set();
  return exclusions.map((item) => {
    const path = normalizeRepositoryPath(item?.path, { allowDirectory: true });
    const reason = typeof item?.reason === "string" ? item.reason.trim() : "";
    if (!reason || reason.length > 240 || /[\p{Cc}\p{Cf}]/u.test(reason)) throw new Error("Each scope exclusion needs a reason of up to 240 characters.");
    if (seen.has(path)) throw new Error("Scope exclusion paths must be unique.");
    seen.add(path);
    return { path, reason };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export function repositoryScopeMatcher(rules) {
  const byPath = new Map(rules.map((rule) => [rule.path, rule]));
  return (path) => {
    if (byPath.has(path)) return byPath.get(path);
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const rule = byPath.get(path.slice(0, slash + 1));
      if (rule) return rule;
    }
    return null;
  };
}

export function repositoryFileSelection(folderFiles, individualFiles) {
  if (folderFiles.length + individualFiles.length > MAX_SCOPE_FILES) throw new Error("Review at most 10,000 selected files per preflight.");
  let assessedRoot = null;
  const seen = new Set();
  function entry(file, fromFolder) {
    let path = normalizeRepositoryPath(fromFolder ? file.webkitRelativePath : file.name);
    if (fromFolder) {
      const slash = path.indexOf("/");
      if (slash === -1) throw new Error("The folder picker did not provide a repository-relative path.");
      const root = path.slice(0, slash);
      assessedRoot ??= root;
      if (root !== assessedRoot) throw new Error("Review one folder root per preflight.");
      path = path.slice(slash + 1);
    }
    if (seen.has(path)) throw new Error(`The selection contains duplicate path ${path}. Remove the overlapping file or folder selection.`);
    seen.add(path);
    return { file, path };
  }
  const files = [...folderFiles.map((file) => entry(file, true)), ...individualFiles.map((file) => entry(file, false))];
  return { assessedRoot, files };
}

export function previewRepositoryFile(path, mimeType, size, matchRule) {
  const classification = classifyUploadPath(path, mimeType, { reviewedScope: true });
  if (classification.reasonCode === MACOS_METADATA_REASON) return classification;
  const rule = matchRule(path);
  if (rule) return { disposition: "EXCLUDED_BY_SCOPE", mimeType: "", reason: rule.reason };
  if (classification.disposition !== "ACCEPTED") return { ...classification, disposition: "UNAVAILABLE" };
  if (size > MAX_SOURCE_BYTES) return { ...classification, disposition: "UNAVAILABLE", reasonCode: "SOURCE_SIZE_LIMIT" };
  return classification;
}

export function previewRepositorySelection(files, advancedRules, exclusionDrafts) {
  const advanced = normalizeScopeExclusions(advancedRules);
  const matchRule = repositoryScopeMatcher(advanced);
  const exactRules = [];
  const usedAdvanced = new Set();
  const entries = files.map(({ path, file }) => {
    const preview = previewRepositoryFile(path, file.type, file.size, matchRule);
    if (preview.disposition === "EXCLUDED_BY_SCOPE") usedAdvanced.add(matchRule(path).path);
    const canToggle = preview.disposition === "ACCEPTED";
    const draftReason = canToggle ? exclusionDrafts.get(file) : undefined;
    if (draftReason !== undefined) {
      exactRules.push({ path, reason: draftReason });
      return { path, file, canToggle, draftReason, preview: { disposition: "EXCLUDED_BY_SCOPE", mimeType: "", reason: draftReason.trim() } };
    }
    return { path, file, canToggle, preview };
  });
  const unused = advanced.filter(({ path }) => !usedAdvanced.has(path));
  try {
    return { entries, unused, exclusions: normalizeScopeExclusions([...advanced, ...exactRules]), exclusionError: null };
  } catch (error) {
    return { entries, unused, exclusions: null, exclusionError: error.message };
  }
}

export async function readReviewedRepositoryFiles(entries, readSource, assertCurrent) {
  const sources = [];
  const inventory = [];
  for (const { file, path, preview } of entries) {
    assertCurrent();
    const item = { path, size: file.size, mimeType: preview.mimeType };
    if (preview.disposition === "ACCEPTED") {
      try { sources.push(await readSource(file, path, preview.mimeType)); }
      catch { item.reasonCode = "BROWSER_READ_FAILED"; }
    }
    inventory.push(item);
  }
  assertCurrent();
  return { sources, inventory };
}

export const acceptedFormatsByMime = Object.freeze({
  "text/plain": "TEXT",
  "text/markdown": "TEXT",
  "text/csv": "CSV",
  "text/html": "HTML",
  "application/xml": "TEXT",
  "text/xml": "TEXT",
  "application/json": "TEXT",
  "application/javascript": "CODE",
  "text/javascript": "CODE",
  "text/typescript": "CODE",
  "text/css": "CODE",
  "application/pdf": "PDF",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "XLSX",
  "image/png": "IMAGE",
  "image/jpeg": "IMAGE",
  "image/webp": "IMAGE"
});

export const mimeByExtension = Object.freeze({
  pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv", html: "text/html", htm: "text/html", md: "text/markdown", txt: "text/plain", json: "application/json", yaml: "text/plain", yml: "text/plain", toml: "text/plain", ini: "text/plain",
  js: "application/javascript", mjs: "application/javascript", cjs: "application/javascript", ts: "text/typescript", tsx: "text/typescript", jsx: "application/javascript", css: "text/css", py: "text/plain", java: "text/plain", go: "text/plain", rs: "text/plain", rb: "text/plain", php: "text/plain", cs: "text/plain", sql: "text/plain", tf: "text/plain",
  sh: "text/plain", bash: "text/plain", zsh: "text/plain", fish: "text/plain", ps1: "text/plain", psm1: "text/plain", bat: "text/plain", cmd: "text/plain",
  xml: "application/xml", properties: "text/plain", conf: "text/plain", cfg: "text/plain", lock: "text/plain",
  c: "text/plain", cc: "text/plain", cpp: "text/plain", cxx: "text/plain", h: "text/plain", hh: "text/plain", hpp: "text/plain",
  kt: "text/plain", kts: "text/plain", swift: "text/plain", scala: "text/plain", groovy: "text/plain", gradle: "text/plain",
  graphql: "text/plain", gql: "text/plain", prisma: "text/plain", proto: "text/plain", vue: "text/plain", svelte: "text/plain", astro: "text/plain",
  mod: "text/plain", sum: "text/plain", cmake: "text/plain",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp"
});

export const binaryMimeTypes = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "image/png", "image/jpeg", "image/webp"
]);

const recognizedTextName = /^(?:\.env(?:\..+)?|\.gitignore|\.gitattributes|\.dockerignore|\.npmrc|\.nvmrc|\.editorconfig|dockerfile(?:\..+)?|makefile|procfile|gemfile|rakefile|jenkinsfile|vagrantfile|cmakelists\.txt|readme(?:\..+)?|license(?:\..+)?|notice(?:\..+)?|changelog(?:\..+)?)$/i;
const irrelevantPath = /(?:^|\/)(?:\.git|\.svn|\.hg|node_modules|vendor|third_party|dist|build|coverage|generated|outputs?|out|\.next|target|\.cache|__pycache__)(?:\/|$)/i;
const knownBinaryExtension = new Set(["exe", "dll", "so", "dylib", "class", "jar", "war", "bin", "dat", "db", "sqlite", "pdb", "wasm", "zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "dmg", "iso", "woff", "woff2", "ttf", "otf", "ico", "bmp", "tif", "tiff", "mp3", "mp4", "mov", "avi"]);

function normalizedPath(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

export function resolveUploadMimeType(fileName, browserMimeType = "") {
  const path = normalizedPath(fileName);
  const baseName = path.split("/").pop() ?? "";
  if (recognizedTextName.test(baseName)) return "text/plain";
  const extension = baseName.includes(".") ? baseName.split(".").pop().toLowerCase() : "";
  if (Object.hasOwn(mimeByExtension, extension)) return mimeByExtension[extension];
  return Object.hasOwn(acceptedFormatsByMime, browserMimeType) ? browserMimeType : "";
}

export const MACOS_METADATA_REASON = "MACOS_FINDER_METADATA";

export function isMacosFinderMetadata(path) {
  return path.split("/").pop() === ".DS_Store";
}

export function classifyUploadPath(fileName, browserMimeType = "", { reviewedScope = false } = {}) {
  const path = normalizedPath(fileName);
  const baseName = path.split("/").pop() ?? "";
  const extension = baseName.includes(".") ? baseName.split(".").pop().toLowerCase() : "";
  if (isMacosFinderMetadata(path)) return { path, disposition: "KNOWN_IRRELEVANT", reasonCode: MACOS_METADATA_REASON, riskClass: "IRRELEVANT", mimeType: "", format: null };
  if (!reviewedScope && irrelevantPath.test(path)) return { path, disposition: "KNOWN_IRRELEVANT", reasonCode: "EXCLUDED_DIRECTORY", riskClass: "IRRELEVANT", mimeType: "", format: null };
  const mimeType = resolveUploadMimeType(path, browserMimeType);
  if (mimeType) return { path, disposition: "ACCEPTED", reasonCode: "SUPPORTED_FORMAT", riskClass: "RELEVANT", mimeType, format: acceptedFormatsByMime[mimeType] };
  if (extension === "zip") return { path, disposition: "UNSUPPORTED_BINARY", reasonCode: "UNSUPPORTED_SOURCE_CONTAINER", riskClass: "IRRELEVANT", mimeType: "", format: null };
  if (knownBinaryExtension.has(extension)) return { path, disposition: "UNSUPPORTED_BINARY", reasonCode: "UNSUPPORTED_BINARY_FORMAT", riskClass: "IRRELEVANT", mimeType: "", format: null };
  return { path, disposition: "UNSUPPORTED_SOURCE_LIKE", reasonCode: "UNSUPPORTED_OR_UNKNOWN_FORMAT", riskClass: "REVIEW_REQUIRED", mimeType: "", format: null };
}

export function ingestionCounts(items) {
  const count = (disposition) => items.filter((item) => item.disposition === disposition).length;
  return {
    selectedCount: items.length,
    acceptedCount: count("ACCEPTED") + count("PARSED"),
    parsedCount: count("PARSED"),
    excludedCount: count("KNOWN_IRRELEVANT") + count("UNSUPPORTED_BINARY") + count("EXCLUDED_BY_SCOPE"),
    failedCount: count("PARSE_FAILED") + count("UNSUPPORTED_SOURCE_LIKE"),
    unsafeCount: count("REJECTED_UNSAFE")
  };
}

export function provisionalIngestionManifest(items, selectionMode = "UNKNOWN") {
  const risky = items.some((item) => ["UNSUPPORTED_SOURCE_LIKE", "PARSE_FAILED", "REJECTED_UNSAFE"].includes(item.disposition));
  const excluded = items.some((item) => ["KNOWN_IRRELEVANT", "UNSUPPORTED_BINARY"].includes(item.disposition));
  return {
    version: SOURCE_INGESTION_VERSION,
    selectionMode,
    ...ingestionCounts(items),
    coverageStatus: risky ? "INCOMPLETE_REVIEW_REQUIRED" : excluded ? "COMPLETE_WITH_DISCLOSED_EXCLUSIONS" : "COMPLETE",
    items
  };
}
