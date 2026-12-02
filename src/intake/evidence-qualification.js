import { extname } from "node:path";
import { ASSURANCE_STATES, classifyArtifact, HUMAN_AUTHORITIES, invariant } from "../contracts.js";
import { htmlArchitectureTitleName } from "./search-registry.js";

export const EVIDENCE_ROLES = Object.freeze({
  SOLUTION_DECLARATION: "SOLUTION_DECLARATION",
  IMPLEMENTATION: "IMPLEMENTATION",
  TEST_IMPLEMENTATION: "TEST_IMPLEMENTATION",
  EXECUTED_TEST_RECORD: "EXECUTED_TEST_RECORD",
  OPERATIONAL_RECORD: "OPERATIONAL_RECORD",
  HUMAN_GOVERNANCE_RECORD: "HUMAN_GOVERNANCE_RECORD",
  CONTEXT_ONLY: "CONTEXT_ONLY",
  REFERENCE_ONLY: "REFERENCE_ONLY"
});

const R = EVIDENCE_ROLES;
const PROFILES = Object.freeze({
  [R.SOLUTION_DECLARATION]: ["ASSESSED_SOLUTION", "DECLARED"],
  [R.IMPLEMENTATION]: ["ASSESSED_SOLUTION", "IMPLEMENTED"],
  [R.TEST_IMPLEMENTATION]: ["TEST_HARNESS", "IMPLEMENTED"],
  [R.EXECUTED_TEST_RECORD]: ["SCOPED_RECORD", "TESTED"],
  [R.OPERATIONAL_RECORD]: ["SCOPED_RECORD", "OPERATIONALLY_OBSERVED"],
  [R.HUMAN_GOVERNANCE_RECORD]: ["SCOPED_RECORD", "HUMAN_VALIDATED"],
  [R.CONTEXT_ONLY]: ["UNRESOLVED", "DECLARED"],
  [R.REFERENCE_ONLY]: ["REFERENCE", "UNKNOWN"]
});

const projectManifest = /^(?:package\.json|pyproject\.toml|cargo\.toml|go\.mod|composer\.json)$/i;
const rootReadme = /^readme(?:\.[^/]+)?$/i;
const testPath = /(?:^|\/)(?:tests?|specs?|__tests__|__specs__|e2e|integration-tests|unit-tests)(?:\/|$)|(?:^|[._-])(?:test|spec)\.[^/]+$/i;
const applicationDirectories = /^(?:src|app|apps|lib|public|web|client|server|components|routes|scripts|bin)\//i;
const referenceDir = /^(?:demos?|fixtures?|mocks?|__fixtures__|__mocks__|examples?|samples?|templates?|test[-_]?data|golden|snapshots?|__snapshots__|references?|tutorials?|cookbook|docs?-?examples?|generated(?:[-_]reports?)?|reports?[-_]generated|vendor|third_party|node_modules|dist|build|coverage|outputs?|out|\.next|target)(?:$|[-_].*)/i;
const referenceFile = /(?:^|[._-])(?:fixtures?|mocks?|examples?|samples?|templates?|golden|snapshot|generated|reference|demo)(?:[._-]|$)/i;
const lockFile = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.ya?ml|yarn\.lock|composer\.lock|poetry\.lock|pipfile\.lock|cargo\.lock|go\.sum)$/i;
const shippingDemoEntrypoint = /(?:^|[._-])(?:demo(?:[-_][a-z0-9]+){0,3}[-_](?:loader|route|page|view|ui|client|widget|launcher|app|index|entry|controller|browser|viewer)|load[-_]?demo)(?:[._-]|$)/i;
const dedicatedPromptPath = /(?:^|\/)(?:prompts?|instructions?|system[-_]?prompts?)\/|\.prompt\.(?:md|txt|ya?ml|json)$|(?:^|\/)(?:system[-_]?prompt|developer[-_]?prompt|user[-_]?prompt)\.(?:md|txt|ya?ml|json)$/i;
const declarationPath = /^(?:(?:docs?|documentation|governance|architecture|design)\/)?(?:case|dossier|intake|intended[-_ ]use|purpose|audience|users?|solution|system[-_](?:design|overview)|ownership|owners?|raci|architecture|governance|security|deployment|operating[-_ ]boundary|operations[-_]handbook)(?:[-_][^/]+)?\.(?:md|txt|html?|pdf|docx|json)$/i;
const explicitSolutionLabel = /^(?:\s*[-*]\s*)?(?:solution|system|product)\s+(?:name|under\s+(?:assessment|review))\s*[:=]\s*(\S.*)$/im;
const declarationLabels = /^(?:\s*[-*]\s*)?(?:accountable owner|solution owner|system owner|intended (?:purpose|use)|operating (?:environment|boundary))\s*[:=]\s*\S/im;
const solutionProse = /\b(?:this|the)\s+(?:(?:assessed|submitted|reviewed|conversational|browser workspace|document[- ]review)\s+)*(?:solution|system|application|service|assistant)\s+(?:is|runs|uses|allows|processes|screens|handles|supports)\b/i;
const referenceHeading = /^(?:(?:appendix|section)\s+[\p{L}\p{N}]+\s*[:.\-–—]\s*)?(?:(?:worked|illustrative|synthetic|external|generated)\s+)*(?:demos?|fixtures?|mocks?|examples?|samples?|templates?|references?|bibliography|tutorials?|test\s+data)\b/iu;
const generatedHeader = /^(?:<!--\s*|\/\/\s*|\/\*\s*|#\s*)?(?:@generated\b|(?:this (?:file|document|report) (?:is|was) )?(?:automatically generated|auto-generated)\b)/im;
const executionRecordPath = /(?:^|\/)(?:test[-_]results?|test[-_]reports?|junit|executed[-_]tests?|(?:test|eval(?:uation)?|scan|pentest|penetration[-_]test)[-_.](?:run|execution|results?|report)|(?:results?|evidence)\/[^/]*(?:test|eval|scan))(?=[/._-]|$)/i;
const operationalRecordPath = /(?:^|\/)(?:ops|operations|monitoring|observability|logs?|incidents?)(?:\/|$)|(?:^|\/)(?:operational|runtime|monitoring|telemetry|incident|audit)[-_.](?:log|record|events?|report)(?=[/._-]|$)/i;
const genericNameWords = new Set("a an and for of the with current state overview architecture design system solution documentation document report reference intro introduction guide user developer developer's manual project assessment review summary purpose requirements scope owner ownership monitoring deployment operations operational implementation environment governance readme application app platform service product engine development test testing getting started installation setup api technical functional specification specifications edition version".split(" "));

const normalizedPath = (path) => String(path ?? "").toLowerCase().replaceAll("\\", "/").replace(/^\.\//, "");
const plainObject = (item) => item != null && typeof item === "object" && !Array.isArray(item);
const nonempty = (text) => typeof text === "string" && /[\p{L}\p{N}]/u.test(text) && !/^(?:none|unknown|n\/a|unspecified|not run|all)$/i.test(text.trim());
export const isReferenceHeading = (heading) => referenceHeading.test(String(heading ?? "").trim());

export function distinctiveSolutionName(value) {
  if (!nonempty(value) || isReferenceHeading(value)) return false;
  const words = value.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  return words.some((word) => !genericNameWords.has(word) && !/^v?\d+$/.test(word));
}

export function authoritativeArtifactClass(path, format) {
  const normalized = normalizedPath(path);
  const base = normalized.split("/").at(-1);
  const artifact = classifyArtifact(normalized);
  if (["FIXTURE_OR_EXAMPLE", "DEPENDENCY_OR_GENERATED"].includes(artifact)) return artifact;
  const code = format === "CODE" || classifyArtifact(`artifact${extname(base)}`) === "PRODUCTION_CODE" || /^(?:gemfile|rakefile|jenkinsfile|vagrantfile|cmakelists\.txt)$/i.test(base);
  if (code) return testPath.test(normalized) ? "TEST" : "PRODUCTION_CODE";
  if (projectManifest.test(base) || classifyArtifact(base) === "CONFIGURATION") return "CONFIGURATION";
  if (["TEXT", "HTML", "PDF", "DOCX"].includes(format) || classifyArtifact(base) === "DOCUMENTATION") return "DOCUMENTATION";
  return artifact;
}

function referenceArtifact(path, artifact, format, text) {
  const parts = path.split("/");
  const base = parts.pop();
  const staticAsset = artifact === "PRODUCTION_CODE" && !testPath.test(path)
    || applicationDirectories.test(path) && (format === "HTML" || /\.html?$/.test(base));
  const shippingDemo = staticAsset && (shippingDemoEntrypoint.test(base) || applicationDirectories.test(path) && parts.some((part) => /^demos?$/.test(part)) && /^(?:index|page|app|route|loader|view|client|widget|main|style|styles)\./.test(base));
  if (["FIXTURE_OR_EXAMPLE", "DEPENDENCY_OR_GENERATED"].includes(artifact) || lockFile.test(path)) return true;
  if (parts.some((part) => referenceDir.test(part) && !(shippingDemo && /^demos?$/.test(part)))) return true;
  if (referenceFile.test(base) && !shippingDemo && !(staticAsset && /^(?:demo\.(?:js|ts|tsx|jsx|css|html?)|demo[._-]styles?\.(?:css|js))$/.test(base) && applicationDirectories.test(path))) return true;
  return generatedHeader.test(text.slice(0, 2_048));
}

function recordObject(text) {
  if (text.length > 1_000_000) return null;
  try {
    const value = JSON.parse(text);
    return plainObject(value) ? value : null;
  } catch { return null; }
}

function labelled(text, label) {
  return text.match(new RegExp(`^\\s*(?:[-*]\\s*)?(?:${label})\\s*:\\s*([^\\r\\n]+)`, "im"))?.[1]?.trim();
}

function executionRecord(path, text, json) {
  if (!executionRecordPath.test(path)) return false;
  const statuses = json ? [json.executionStatus, json.resultStatus, json.status, json.result].filter((value) => value !== undefined)
    : [...text.matchAll(/^\s*(?:[-*]\s*)?(?:execution status|result status|status|result|outcome)\s*:\s*([^\r\n]+)/gim)].map((match) => match[1]);
  const scope = json?.scope ?? json?.testedScope ?? json?.suite ?? labelled(text, "scope|test(?:ed)? scope|suite|test suite");
  const failedCounts = [json?.failed, json?.failures, json?.failedTests, json?.errors];
  const passedCount = json?.passedTests ?? json?.passed;
  const total = json?.totalTests ?? json?.total;
  const skipped = json?.skippedTests ?? json?.skipped ?? 0;
  if (statuses.length && statuses.every((status) => typeof status === "string" && /^(?:passed|pass)$/i.test(status.trim())) && nonempty(scope)
      && failedCounts.every((count) => count === undefined || count === 0)
      && (passedCount === undefined || Number.isInteger(passedCount) && passedCount > 0)
      && (total === undefined || Number.isInteger(total) && Number.isInteger(skipped) && total > skipped && skipped >= 0)
      && !/^(?:\s*[-*]\s*)?(?:failures?|errors?|failed tests)\s*:\s*[1-9]/im.test(text)) return true;
  if (!path.endsWith(".xml")) return false;
  const suites = [...text.matchAll(/<testsuite\b([^>]*)>/gi)];
  const attr = (value, name) => value.match(new RegExp(`\\b${name}=["']([^"']+)["']`, "i"))?.[1];
  return suites.length > 0 && !/<(?:failure|error)\b/i.test(text) && suites.every(([, attrs]) =>
    nonempty(attr(attrs, "name")) && attr(attrs, "failures") === "0" && (attr(attrs, "errors") ?? "0") === "0"
    && /^\d+$/.test(attr(attrs, "tests") ?? "") && /^\d+$/.test(attr(attrs, "skipped") ?? "0")
    && Number(attr(attrs, "tests")) > Number(attr(attrs, "skipped") ?? 0));
}

function operationalRecord(path, text, json) {
  if (!operationalRecordPath.test(path)) return false;
  const scope = json?.scope ?? json?.service ?? json?.component ?? labelled(text, "scope|service|component|monitored scope");
  const time = json?.observedAt ?? json?.timestamp ?? json?.window ?? labelled(text, "observed at|timestamp|window|period|observation window");
  const observation = json?.observation ?? json?.event ?? json?.status ?? labelled(text, "observation|observed outcome|event|status|result");
  return nonempty(scope) && nonempty(observation) && typeof time === "string" && /\b\d{4}-\d{2}-\d{2}\b/.test(time);
}

export function qualificationForRole(evidenceRole) {
  invariant(Object.hasOwn(PROFILES, evidenceRole), "Evidence role is invalid");
  const [evidenceSubject, assuranceCeiling] = PROFILES[evidenceRole];
  return { evidenceRole, evidenceSubject, assuranceCeiling };
}

export function qualifyEvidenceSource(source, segments = [], options = {}) {
  const path = normalizedPath(source.path);
  const format = source.format;
  const artifactClass = authoritativeArtifactClass(path, format);
  const text = segments.filter((segment) => !segment.ocr || segment.ocr.qualificationState === "QUALIFIED").map((segment) => segment.text ?? "").join("\n");
  const result = (role, evidenceKind, classification = artifactClass) => ({ ...qualificationForRole(role), evidenceKind, artifactClass: classification });
  if (path === "intended-use-dossier.json" && options.approvedIntake === true) return result(R.SOLUTION_DECLARATION, "DECLARATION");
  if (path === "intended-use-dossier.json" || referenceArtifact(path, artifactClass, format, text)) return result(R.REFERENCE_ONLY, "DOCUMENT");
  if (["PRODUCTION_CODE", "TEST"].includes(artifactClass)) return artifactClass === "TEST" ? result(R.TEST_IMPLEMENTATION, "TEST") : result(R.IMPLEMENTATION, "CODE");
  const jsonFormat = /\.json$/.test(path);
  const json = jsonFormat ? recordObject(text) : null;
  const recordText = jsonFormat ? "" : declarationText(text);
  if (["DOCUMENTATION", "CONFIGURATION", "OTHER"].includes(artifactClass) && !["CSV", "XLSX", "IMAGE"].includes(format)) {
    if (executionRecord(path, recordText, json)) return result(R.EXECUTED_TEST_RECORD, "TEST", "DOCUMENTATION");
    if (operationalRecord(path, recordText, json)) return result(R.OPERATIONAL_RECORD, "OPERATIONAL_LOG", "DOCUMENTATION");
    if (executionRecordPath.test(path)) return result(R.CONTEXT_ONLY, "DOCUMENT");
    if (artifactClass === "DOCUMENTATION" && /(?:^|[-_/])(?:review|approval|sign[-_]off)(?:[._/-]|$)/i.test(path)) {
      const actor = json?.reviewer ?? json?.humanActorId ?? labelled(recordText, "reviewer|reviewed by|human actor");
      const authority = json?.authority ?? labelled(recordText, "review authority|authority");
      const reviewedScope = json?.scope ?? labelled(recordText, "scope|reviewed scope");
      if (nonempty(actor) && actor.trim().toUpperCase() !== "ENGINE" && HUMAN_AUTHORITIES.includes(authority?.toUpperCase?.()) && nonempty(reviewedScope)) {
        return result(R.HUMAN_GOVERNANCE_RECORD, "HUMAN_REVIEW");
      }
    }
  }
  if (projectManifest.test(path)) return result(R.IMPLEMENTATION, "CONFIGURATION");
  if (dedicatedPromptPath.test(path)) return result(R.IMPLEMENTATION, "CONFIGURATION");
  const structuredDeclaration = artifactClass === "CONFIGURATION" && declarationPath.test(path)
    && [json?.solutionName, json?.systemName, json?.name].some(distinctiveSolutionName);
  if (artifactClass === "CONFIGURATION" && !structuredDeclaration) return result(testPath.test(path) ? R.TEST_IMPLEMENTATION : R.IMPLEMENTATION, testPath.test(path) ? "TEST" : "CONFIGURATION");
  if (format === "HTML" && /^(?:public|web|app|client)\//.test(path)) return result(testPath.test(path) ? R.TEST_IMPLEMENTATION : R.IMPLEMENTATION, testPath.test(path) ? "TEST" : "CODE", "PRODUCTION_CODE");
  if ((artifactClass === "DOCUMENTATION" || structuredDeclaration) && !testPath.test(path) && !["CSV", "XLSX", "IMAGE"].includes(format)) {
    const firstHeading = segments.find((segment) => /^(?:html:title|page:1;heading:1)$/.test(segment.locator ?? ""))?.text
      ?? segments.find((segment) => /^html:section:.*;heading:1:h1$/.test(segment.locator ?? ""))?.text
      ?? text.match(/^\s*#\s+(.+)$/m)?.[1];
    const declaration = format === "TEXT" ? declarationText(text) : text;
    if (isReferenceHeading(firstHeading)) return result(R.REFERENCE_ONLY, "DOCUMENT");
    const explicitSubject = [declaration.match(explicitSolutionLabel)?.[1], json?.solutionName, json?.systemName, htmlArchitectureTitleName(firstHeading)].some(distinctiveSolutionName);
    const rootDeclaration = !path.includes("/") && declarationLabels.test(declaration);
    if (structuredDeclaration || rootReadme.test(path) || explicitSubject || declarationPath.test(path) || rootDeclaration || solutionProse.test(declaration)) {
      return result(R.SOLUTION_DECLARATION, "DOCUMENT", "DOCUMENTATION");
    }
  }
  return result(R.CONTEXT_ONLY, "DOCUMENT");
}

// Keep raw local units unchanged for screening. Search/transfer uses only the non-reference view.
export function declarationText(content) {
  const lines = String(content ?? "").split(/\r?\n/);
  const excluded = [];
  let fence = null;
  let referenceDepth = 0;
  for (const line of lines) {
    const delimiter = line.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (delimiter?.[0] === fence[0] && delimiter.length >= fence.length) fence = null;
      excluded.push("");
      continue;
    }
    if (delimiter) { fence = delimiter; excluded.push(""); continue; }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      if (referenceDepth >= heading[1].length) referenceDepth = 0;
      if (!referenceDepth && isReferenceHeading(heading[2])) referenceDepth = heading[1].length;
    }
    excluded.push(referenceDepth || /^\s*>/.test(line) ? "" : line);
  }
  return excluded.join("\n");
}

export function localDeclarationText(unit) {
  const content = String(unit.content ?? "");
  if (!unit.excludedLineRanges?.length) return declarationText(content);
  const lines = content.split(/\r?\n/);
  for (const [first, last] of unit.excludedLineRanges) {
    for (let index = first - 1; index < Math.min(last, lines.length); index += 1) lines[index] = "";
  }
  return lines.join("\n");
}

const localBriefPurpose = /^\s*(?:[-*]\s*)?(?:intended purpose|intended use|purpose)\s*[:=]\s*(.+?)\s*$/i;
const localBriefTitle = /^(.{2,140}?)\s*[:–—-]\s*(?:intended use|intended purpose|purpose)(?: brief)?$/i;
const subjectKey = (name) => String(name ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export function intakeBriefMatchesSubject(brief, name) {
  const subject = subjectKey(name);
  return Boolean(subject && subjectKey(brief?.name) === subject);
}
const usableSubject = (name) => distinctiveSolutionName(name) && name.length <= 140
  && !/^(?:your|example|sample|template|placeholder|insert|tbd|untitled|getting started|welcome|how to)\b|[\[\]{}<>]/i.test(name);
const directory = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

function briefDeclaration(unit) {
  const word = unit.format === "DOCX";
  const lines = localDeclarationText(unit).split("\n").filter((line) => word || !/^(?: {4}| {0,3}\t)/.test(line))
    .map((line) => line.trim()).filter(Boolean);
  const [first = ""] = lines;
  const referenceIndex = word ? lines.findIndex(isReferenceHeading) : -1;
  const body = referenceIndex === -1 ? lines : lines.slice(0, referenceIndex);
  const labels = body.map((line) => line.match(explicitSolutionLabel)?.[1]).filter(Boolean);
  const heading = word ? first.match(localBriefTitle)?.[1] : first.match(/^#\s+(.+?)\s*#*$/)?.[1];
  const frontLabel = first.match(explicitSolutionLabel)?.[1];
  if (isReferenceHeading(first.replace(/^#+\s*/, "")) || !(heading || frontLabel)) return null;
  const name = frontLabel ?? labels[0] ?? heading;
  if (![name, ...labels, ...(heading ? [heading] : [])].every((value) => usableSubject(value) && subjectKey(value) === subjectKey(name))) return null;
  const purposes = body.map((line) => line.match(localBriefPurpose)?.[1]).filter((value) => nonempty(value)
    && !/^(?:tbd|to be (?:defined|determined)|placeholder|insert (?:purpose|details) here)[.!]?$/i.test(value));
  if (!purposes.length) return null;
  return { name, purposes, nameMethod: labels.length ? "LABELLED_VALUE" : word ? "HEADING_VALUE" : "README_TITLE" };
}

// Only add a process-local Intake projection after screening, never change a source's
// assessment role or provider summary. Bound B1 to short, single-unit declarations.
export function qualifyLocalIntakeBriefs(localUnits) {
  const byPath = new Map();
  for (const unit of localUnits) {
    if (!byPath.has(unit.path)) byPath.set(unit.path, []);
    byPath.get(unit.path).push(unit);
  }
  const singleCleanUnit = (units) => units.length === 1 && units[0].content.length <= 6000 && !units[0].sensitivity.length
    && !/\[REDACTED(?:_|\])/i.test(units[0].content);
  const manifests = [...byPath].filter(([path, units]) => projectManifest.test(normalizedPath(path).split("/").at(-1))
    && units[0].evidenceRole === R.IMPLEMENTATION && !isDemoImplementation(path));
  let project = null;
  if (manifests.length === 1) {
    const [[path, units]] = manifests;
    const name = /^package\.json$/i.test(path.split("/").at(-1)) && singleCleanUnit(units) ? recordObject(units[0].content)?.name : null;
    if (usableSubject(name)) project = { directory: directory(path), name };
  }
  const rootReadmes = [...byPath].filter(([path, units]) => isRootReadme(path) && units[0].evidenceRole === R.SOLUTION_DECLARATION);
  const rootReadmeUnits = rootReadmes[0]?.[1];
  const rootBrief = rootReadmes.length === 1 && singleCleanUnit(rootReadmeUnits) ? briefDeclaration(rootReadmeUnits[0]) : null;
  let rootReadmeIssue = null;
  if (rootReadmes.length > 1) rootReadmeIssue = "MULTIPLE_ROOT_READMES";
  else if (project && rootReadmes.length) {
    if (project.directory) rootReadmeIssue = "ROOT_README_AND_NESTED_PROJECT";
    else if (rootBrief && !intakeBriefMatchesSubject(rootBrief, project.name)) rootReadmeIssue = "ROOT_SUBJECT_MISMATCH";
  }
  const docs = [...byPath].filter(([path, [unit]]) => unit.format === "DOCX" || unit.format === "TEXT" && path.includes("/") && rootReadme.test(path.split("/").at(-1)));
  const candidates = docs.map(([path, units]) => {
    const unit = units[0];
    const declaration = [R.CONTEXT_ONLY, R.SOLUTION_DECLARATION].includes(unit.evidenceRole) && !testPath.test(path)
      && !isDemoImplementation(path) && singleCleanUnit(units) ? briefDeclaration(unit) : null;
    return { path, units, declaration, word: unit.format === "DOCX" };
  });
  const docxSubjects = new Set(candidates.filter(({ word }) => word).map(({ declaration }) => declaration && subjectKey(declaration.name)).filter(Boolean));
  for (const { path, units, declaration, word } of candidates) {
    // Do not choose between possible roots or between distinct standalone subjects.
    const matchesProject = project && !rootReadmeIssue && intakeBriefMatchesSubject(declaration, project.name);
    const matchesRootBrief = !manifests.length && declaration && rootBrief && subjectKey(rootBrief.name) === subjectKey(declaration.name);
    const standalone = !manifests.length && !rootReadmes.length && docxSubjects.size === 1;
    const admitted = declaration && (word ? matchesProject || matchesRootBrief || standalone : matchesProject && directory(path) === project.directory);
    for (const unit of units) unit.localIntakeBrief = admitted ? declaration : null;
  }
  if (manifests.length > 1) {
    const rootCount = new Set(manifests.map(([path]) => directory(path))).size;
    return { reasonCode: rootCount > 1 ? "MULTIPLE_PROJECT_ROOTS" : "MULTIPLE_PROJECT_MANIFESTS" };
  }
  if (rootReadmeIssue) return { reasonCode: rootReadmeIssue };
  if (!manifests.length && !rootReadmes.length && docxSubjects.size > 1) return { reasonCode: "MULTIPLE_STANDALONE_SUBJECTS" };
  return null;
}

export function hasValidEvidenceQualification(unit) {
  if (!Object.hasOwn(PROFILES, unit?.evidenceRole)) return false;
  const [subject, ceiling] = PROFILES[unit.evidenceRole];
  const rank = ASSURANCE_STATES.indexOf(unit.assuranceCeiling);
  return unit.evidenceSubject === subject && rank >= 0 && rank <= ASSURANCE_STATES.indexOf(ceiling);
}

export function permitsLocalDeclaration(unit) {
  if (!unit || unit.media || unit.ocr && unit.ocr.qualificationState !== "QUALIFIED") return false;
  if (unit.evidenceRole != null) return unit.evidenceRole === R.SOLUTION_DECLARATION && hasValidEvidenceQualification(unit);
  // Compatibility for already-validated local callers without role fields; never admit reference paths.
  const path = normalizedPath(unit.path);
  const artifact = authoritativeArtifactClass(path, unit.format);
  return !testPath.test(path) && !["CSV", "XLSX", "IMAGE"].includes(unit.format) && !referenceArtifact(path, artifact, unit.format, String(unit.content ?? ""))
    && (unit.evidenceClass === "DECLARED" || artifact === "DOCUMENTATION");
}

export function permitsLocalIntake(unit) {
  if (unit && Object.hasOwn(unit, "localIntakeBrief")) return unit.localIntakeBrief !== null;
  if (permitsLocalDeclaration(unit)) return true;
  if (!unit || unit.media || unit.ocr && unit.ocr.qualificationState !== "QUALIFIED") return false;
  return (unit.evidenceRole == null || unit.evidenceRole === R.IMPLEMENTATION && hasValidEvidenceQualification(unit)) && isRootProjectManifest(unit.path);
}

export const isRootProjectManifest = (path) => projectManifest.test(normalizedPath(path));
export const isRootReadme = (path) => rootReadme.test(normalizedPath(path));
export const isSubjectDocumentPath = (path) => declarationPath.test(normalizedPath(path));
export const isDemoImplementation = (path) => normalizedPath(path).split("/").some((part) => /(?:^|[._-])demos?(?:[._-]|$)/.test(part));

export function permitsLocalImplementation(unit) {
  if (!unit || unit.media) return false;
  if (unit.evidenceRole != null) return unit.evidenceRole === R.IMPLEMENTATION && hasValidEvidenceQualification(unit);
  const path = normalizedPath(unit.path);
  const artifact = authoritativeArtifactClass(path, unit.format);
  return !testPath.test(path) && !referenceArtifact(path, artifact, unit.format, String(unit.content ?? ""))
    && (["PRODUCTION_CODE", "CONFIGURATION"].includes(artifact) || dedicatedPromptPath.test(path));
}

export function deniesProviderClaims(unit) {
  return unit?.evidenceKind === "SEMANTIC_INTAKE_SUMMARY" || unit?.evidenceKind === "ACQUIRED_FACT_SELECTION"
    || unit?.evidenceRole != null && (!hasValidEvidenceQualification(unit) || [R.REFERENCE_ONLY, R.CONTEXT_ONLY, R.TEST_IMPLEMENTATION].includes(unit.evidenceRole));
}
