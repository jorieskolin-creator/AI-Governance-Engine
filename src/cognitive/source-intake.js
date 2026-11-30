import { createRequire } from "node:module";
import { dirname } from "node:path";
import { redactText } from "../core/privacy.js";
export { redactText } from "../core/privacy.js";
import { authoritativeArtifactClass, declarationText, EVIDENCE_ROLES, hasValidEvidenceQualification, isDemoImplementation, isReferenceHeading, localDeclarationText, qualificationForRole, qualifyEvidenceSource } from "../intake/evidence-qualification.js";
import { invariant } from "../contracts.js";
import { sha256, stableId } from "../core/hash.js";
import { sanitizeRestrictedText } from "../../public/content-policy.js";
import { HANDOFF_REVIEW_INSTRUCTION, HANDOFF_REVIEW_ONLY, isDocumentationHandoffJson } from "../../public/documentation-handoff.js";
import { CODE_EVIDENCE_SUMMARY_VERSION, createCodeEvidenceUnit } from "../intake/code-evidence.js";
import { createDocumentEvidenceUnit, DOCUMENT_EVIDENCE_SUMMARY_VERSION } from "../intake/document-evidence.js";
import { createMediaEvidenceUnit, MEDIA_EVIDENCE_SUMMARY_VERSION } from "../intake/media-evidence.js";
import { createTabularEvidenceUnit, TABULAR_EVIDENCE_SUMMARY_VERSION } from "../intake/tabular-evidence.js";
import { extractStructuredHtml } from "../intake/html-evidence.js";
import { createLocalOcrSession, imageDimensionsForOcr, OCR_ENGINE, OCR_ENGINE_VERSION, OCR_LANGUAGE, rasterizePdfPageForOcr } from "../intake/ocr-evidence.js";
import { createSemanticIntakeEvidenceUnit } from "../intake/semantic-intake-evidence.js";
import { createPromptSchemaEvidenceUnit } from "../intake/prompt-schema-evidence.js";
import { createImplementationGovernanceEvidenceUnit } from "../intake/implementation-governance-evidence.js";
import { APPROVED_INTAKE_SNAPSHOT_VERSION } from "../intake/contracts.js";

const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const MAX_EXTRACTED_CHARACTERS = 5_000_000;
const MAX_ARCHIVE_ENTRIES = 5_000;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MIN_NATIVE_PDF_TEXT_CHARACTERS = 40;
const require = createRequire(import.meta.url);
const STANDARD_FONT_DATA_URL = `${dirname(require.resolve("pdfjs-dist/package.json")).replaceAll("\\", "/")}/standard_fonts/`;

function bytesFor(source) {
  if (source.encoding === "base64") {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(source.content) || source.content.length % 4 !== 0) throw new Error(`Invalid base64 content: ${source.path}`);
    const value = Buffer.from(source.content, "base64");
    if (value.length === 0 && source.content.length) throw new Error(`Invalid base64 content: ${source.path}`);
    return value;
  }
  return Buffer.from(source.content, "utf8");
}

function assertFileSignature(source, bytes) {
  const ascii = bytes.subarray(0, 12).toString("ascii");
  const hex = bytes.subarray(0, 12).toString("hex");
  const valid = source.format === "PDF" ? ascii.startsWith("%PDF-")
    : ["DOCX", "XLSX"].includes(source.format) ? hex.startsWith("504b0304")
      : source.mimeType === "image/png" ? hex.startsWith("89504e470d0a1a0a")
        : source.mimeType === "image/jpeg" ? hex.startsWith("ffd8ff")
          : source.mimeType === "image/webp" ? ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP"
            : true;
  if (!valid) throw new Error(`${source.path} content does not match ${source.mimeType}`);
}

function pdfTextSegments(items, pageNumber) {
  const lines = [];
  let current = null;
  const flush = () => {
    const text = current?.text.replace(/\s+/g, " ").trim();
    if (text) lines.push({ ...current, text });
    current = null;
  };
  for (const item of items.filter((entry) => typeof entry.str === "string")) {
    const y = Number(item.transform?.[5] ?? 0);
    const x = Number(item.transform?.[4] ?? 0);
    const height = Math.abs(Number(item.height || item.transform?.[3] || 0));
    if (!current || Math.abs(current.y - y) > 2) {
      flush();
      current = { text: "", y, height, endX: x };
    }
    const gap = x - current.endX;
    if (current.text && !/\s$/.test(current.text) && gap > Math.max(2, height * 0.15)) current.text += " ";
    current.text += item.str;
    current.height = Math.max(current.height, height);
    current.endX = Math.max(current.endX, x + Number(item.width ?? 0));
  }
  flush();
  if (!lines.length) return [];
  const heights = lines.map((line) => line.height).filter((height) => height > 0).sort((a, b) => a - b);
  const bodyHeight = heights[Math.floor(heights.length / 2)] || 12;
  const segments = [];
  let paragraph = [];
  let paragraphNumber = 0;
  let headingNumber = 0;
  const flushParagraph = () => {
    if (!paragraph.length) return;
    paragraphNumber += 1;
    segments.push({ locator: `page:${pageNumber};paragraph:${paragraphNumber}`, text: paragraph.map((line) => line.text).join(" ") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const previous = lines[index - 1];
    const heading = line.text.length <= 180 && line.height >= bodyHeight * 1.35;
    const listItem = /^[•●▪◦*-]\s*/.test(line.text);
    const separated = previous && Math.abs(previous.y - line.y) > Math.max(22, bodyHeight * 1.8);
    if (heading) {
      flushParagraph();
      headingNumber += 1;
      segments.push({ locator: `page:${pageNumber};heading:${headingNumber}`, text: line.text });
      continue;
    }
    if (listItem || separated) flushParagraph();
    paragraph.push(line);
    if (listItem) flushParagraph();
  }
  flushParagraph();
  return segments;
}

async function extractPdf(bytes, ocrSession) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useWorkerFetch: false, standardFontDataUrl: STANDARD_FONT_DATA_URL }).promise;
  const segments = [];
  const limitationCodes = new Set();
  const ocr = { engine: OCR_ENGINE, engineVersion: OCR_ENGINE_VERSION, language: OCR_LANGUAGE, attemptedCount: 0, qualifiedCount: 0, reviewRequiredCount: 0, failedCount: 0 };
  let extractedCharacters = 0;
  try {
    if (document.numPages > 500) throw new Error("PDF exceeds the 500-page intake limit");
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const nativeSegments = pdfTextSegments(content.items, pageNumber);
        const nativeText = nativeSegments.map((segment) => segment.text).join("\n");
        extractedCharacters += nativeText.length;
        if (extractedCharacters > MAX_EXTRACTED_CHARACTERS) throw new Error("PDF extracted text exceeds the intake limit");
        segments.push(...nativeSegments);
        if (nativeText.replace(/\s/g, "").length < MIN_NATIVE_PDF_TEXT_CHARACTERS) {
          ocr.attemptedCount += 1;
          try {
            const rendered = await rasterizePdfPageForOcr(page);
            const result = await ocrSession.recognize(rendered.image, { sourceLocator: `page:${pageNumber}`, pageNumber, pixelWidth: rendered.pixelWidth, pixelHeight: rendered.pixelHeight });
            segments.push({ locator: `page:${pageNumber};ocr`, text: result.text.trim() ? result.text : "[OCR OUTPUT EMPTY — REVIEW REQUIRED]", ocr: result.provenance });
            if (result.provenance.qualificationState === "QUALIFIED") ocr.qualifiedCount += 1;
            else {
              ocr.reviewRequiredCount += 1;
              limitationCodes.add("LOW_CONFIDENCE_OCR_REVIEW_REQUIRED");
            }
          } catch (error) {
            ocr.failedCount += 1;
            const code = /BUDGET/.test(String(error?.message)) ? "LOCAL_OCR_BUDGET_EXCEEDED" : /TIMEOUT/.test(String(error?.message)) ? "LOCAL_OCR_TIMEOUT" : "LOCAL_OCR_FAILED";
            limitationCodes.add(code);
            segments.push({ locator: `page:${pageNumber};visual`, text: "", ocrFailureCode: code });
          }
        }
      } finally {
        page.cleanup();
      }
    }
    return { segments, limitationCodes: [...limitationCodes], ocrDiagnostics: ocr.attemptedCount ? ocr : null };
  } finally {
    await document.destroy();
  }
}

async function inspectOfficeArchive(bytes) {
  const imported = await import("unzipper");
  const unzipper = imported.default ?? imported;
  const directory = await unzipper.Open.buffer(bytes);
  if (directory.files.length > MAX_ARCHIVE_ENTRIES) throw new Error("Office document has too many archive entries");
  let total = 0;
  for (const file of directory.files) {
    const path = file.path.replaceAll("\\", "/");
    if (path.startsWith("/") || path.split("/").includes("..")) throw new Error("Office document contains an unsafe archive path");
    if (/vbaProject\.bin$|macros?/i.test(path)) throw new Error("Macro-bearing Office documents are not accepted");
    const uncompressed = Number(file.vars?.uncompressedSize ?? 0);
    const compressed = Math.max(1, Number(file.vars?.compressedSize ?? 1));
    total += uncompressed;
    if (uncompressed > 15 * 1024 * 1024 || uncompressed / compressed > 200) throw new Error("Office document contains a suspicious compressed entry");
  }
  if (total > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error("Office document exceeds the uncompressed intake limit");
}

async function extractDocx(bytes) {
  await inspectOfficeArchive(bytes);
  const mammoth = await import("mammoth");
  const result = await mammoth.extractRawText({ buffer: bytes });
  if (result.value.length > MAX_EXTRACTED_CHARACTERS) throw new Error("DOCX extracted text exceeds the intake limit");
  return [{ locator: "document", text: result.value }];
}

async function extractXlsx(bytes) {
  await inspectOfficeArchive(bytes);
  const imported = await import("read-excel-file/node");
  const workbookSheets = await imported.default(bytes);
  let extractedCharacters = 0;
  const sheets = [];
  for (const workbookSheet of workbookSheets) {
    const sheetName = workbookSheet.sheet;
    const data = workbookSheet.data;
    const rows = [];
    for (let rowIndex = 0; rowIndex < data.length; rowIndex += 1) {
      const cells = data[rowIndex].map((value, columnIndex) => {
        const rendered = `R${rowIndex + 1}C${columnIndex + 1}=${value ?? ""}`;
        extractedCharacters += rendered.length;
        if (extractedCharacters > MAX_EXTRACTED_CHARACTERS) throw new Error("XLSX extracted text exceeds the intake limit");
        return rendered;
      });
      rows.push(cells.join("\t"));
    }
    sheets.push({ locator: `sheet:${sheetName}`, text: rows.join("\n") });
  }
  return sheets;
}

async function extractSegments(source, bytes, ocrSession) {
  if (["TEXT", "CODE", "CSV"].includes(source.format)) return { segments: [{ locator: "text", text: bytes.toString("utf8") }], limitationCodes: [], ocrDiagnostics: null };
  if (source.format === "PDF") return extractPdf(bytes, ocrSession);
  if (source.format === "DOCX") return { segments: await extractDocx(bytes), limitationCodes: [], ocrDiagnostics: null };
  if (source.format === "XLSX") return { segments: await extractXlsx(bytes), limitationCodes: [], ocrDiagnostics: null };
  if (source.format === "IMAGE") {
    const segments = [{ locator: "image:1", text: "", media: { mimeType: source.mimeType, data: bytes.toString("base64") } }];
    const limitationCodes = [];
    const ocr = { engine: OCR_ENGINE, engineVersion: OCR_ENGINE_VERSION, language: OCR_LANGUAGE, attemptedCount: 1, qualifiedCount: 0, reviewRequiredCount: 0, failedCount: 0 };
    try {
      const dimensions = imageDimensionsForOcr(bytes, source.mimeType);
      const result = await ocrSession.recognize(bytes, { sourceLocator: "image:1", pageNumber: null, pixelWidth: dimensions.pixelWidth, pixelHeight: dimensions.pixelHeight });
      segments.push({ locator: "image:1;ocr", text: result.text.trim() ? result.text : "[OCR OUTPUT EMPTY — REVIEW REQUIRED]", ocr: result.provenance });
      if (result.provenance.qualificationState === "QUALIFIED") ocr.qualifiedCount += 1;
      else { ocr.reviewRequiredCount += 1; limitationCodes.push("LOW_CONFIDENCE_OCR_REVIEW_REQUIRED"); }
    } catch (error) {
      ocr.failedCount += 1;
      limitationCodes.push(/BUDGET/.test(String(error?.message)) ? "LOCAL_OCR_BUDGET_EXCEEDED" : /TIMEOUT/.test(String(error?.message)) ? "LOCAL_OCR_TIMEOUT" : "LOCAL_OCR_FAILED");
    }
    return { segments, limitationCodes, ocrDiagnostics: ocr };
  }
  throw new Error(`Unsupported format for ${source.path}`);
}

function chunkText(source, sourceId, segment, qualification, projectedText, maxChars = 6000) {
  const lines = segment.text.replaceAll("\r\n", "\n").split("\n");
  const projectedLines = projectedText == null ? null : projectedText.split("\n");
  const chunks = [];
  let buffer = [];
  let chars = 0;
  let startLine = 1;
  const flush = (endLine) => {
    if (!buffer.length) return;
    const raw = buffer.join("\n");
    const redacted = redactText(raw);
    const locator = `${segment.locator};lines:${startLine}-${endLine}`;
    const excludedLineRanges = [];
    if (projectedLines) for (let index = startLine - 1; index < endLine; index += 1) {
      if (projectedLines[index] !== "" || !lines[index]) continue;
      const relativeLine = index - startLine + 2;
      const last = excludedLineRanges.at(-1);
      if (last?.[1] === relativeLine - 1) last[1] = relativeLine;
      else excludedLineRanges.push([relativeLine, relativeLine]);
    }
    const unit = {
      id: stableId("unit", { sourceId, locator, text: redacted.text }), sourceId, path: sanitizeRestrictedText(source.path),
      format: source.format, mimeType: source.mimeType, ...qualification, evidenceClass: qualification.evidenceKind === "DECLARATION" ? "DECLARED" : "OBSERVED", locator, sha256: sha256(raw),
      content: redacted.text, sensitivity: redacted.findings.map((item) => item.type),
      ...(excludedLineRanges.length ? { excludedLineRanges } : {}),
      transmissionState: "PENDING_APPROVAL", coverage: { characters: raw.length, startLine, endLine },
      ...(segment.ocr ? { ocr: structuredClone(segment.ocr) } : {})
    };
    chunks.push({ unit, dlpFindings: redacted.findings });
    buffer = []; chars = 0; startLine = endLine + 1;
  };
  for (let index = 0; index < lines.length; index += 1) {
    if (buffer.length && chars + lines[index].length + 1 > maxChars) flush(index);
    if (!buffer.length) startLine = index + 1;
    buffer.push(lines[index]); chars += lines[index].length + 1;
  }
  flush(lines.length);
  return chunks;
}

function parseFailure(error, source) {
  const message = String(error?.message ?? "Source parsing failed");
  const unsafe = /macro|unsafe archive|suspicious compressed|does not match|invalid base64/i.test(message);
  return {
    path: sanitizeRestrictedText(source.path),
    mimeType: source.mimeType,
    format: source.format,
    size: source.encoding === "base64" ? null : String(source.content ?? "").length,
    disposition: unsafe ? "REJECTED_UNSAFE" : "PARSE_FAILED",
    reasonCode: error?.code === HANDOFF_REVIEW_ONLY ? HANDOFF_REVIEW_ONLY : unsafe ? "UNSAFE_OR_MISMATCHED_SOURCE" : "SOURCE_PARSE_FAILED",
    error: message.slice(0, 240)
  };
}

export async function parseAndScreenSources(sources, options = {}) {
  const sourceUnits = [];
  const localSourceUnits = [];
  const dlpFindings = [];
  const registeredSources = [];
  const parsedSourceIds = new Set();
  const failedSources = [];
  const ownsOcrSession = !options.ocrSession;
  const ocrSession = options.ocrSession ?? createLocalOcrSession({ budget: { pages: 0, pixels: 0 }, timeoutMs: options.ocrTimeoutMs });
  try {
  for (const source of sources) {
    try {
      const bytes = bytesFor(source);
      if (bytes.length > MAX_SOURCE_BYTES) throw new Error(`${source.path} exceeds the 15 MB per-source intake limit`);
      assertFileSignature(source, bytes);
      if (source.mimeType === "application/json" && isDocumentationHandoffJson(bytes.toString("utf8"))) {
        throw Object.assign(new Error(HANDOFF_REVIEW_INSTRUCTION), { code: HANDOFF_REVIEW_ONLY });
      }
      const sourceHash = sha256(bytes);
      const safePath = sanitizeRestrictedText(source.path);
      const sourceId = stableId("src", { path: source.path, sourceHash });
      if (parsedSourceIds.has(sourceId)) continue;
      const extraction = source.format === "HTML"
        ? { ...extractStructuredHtml(bytes.toString("utf8")), ocrDiagnostics: null }
        : await extractSegments(source, bytes, ocrSession);
      const segments = extraction.segments;
      const extractionLimitationCodes = extraction.limitationCodes;
      const qualification = qualifyEvidenceSource(source, segments, options);
      const { artifactClass, evidenceKind: sourceKind, evidenceRole, evidenceSubject, assuranceCeiling: sourceAssuranceCeiling } = qualification;
      const referenceOnly = evidenceRole === EVIDENCE_ROLES.REFERENCE_ONLY;
      const declarationSource = evidenceRole === EVIDENCE_ROLES.SOLUTION_DECLARATION;
      const approvedIntake = declarationSource && sourceKind === "DECLARATION";
      const localUnits = [];
      const sourceFindings = [];
      let referenceHeadingDepth = 0;
      for (const segment of segments) {
        const headingDepth = Number(segment.locator.match(/;heading:\d+:h([1-6])$/)?.[1]);
        if (headingDepth) {
          if (referenceHeadingDepth >= headingDepth) referenceHeadingDepth = 0;
          if (!referenceHeadingDepth && isReferenceHeading(segment.text)) referenceHeadingDepth = headingDepth;
        }
        const limitedSegment = declarationSource && (referenceHeadingDepth > 0 || segment.ocr && segment.ocr.qualificationState !== "QUALIFIED");
        const localQualification = limitedSegment
          ? { ...qualification, ...qualificationForRole(referenceHeadingDepth ? EVIDENCE_ROLES.REFERENCE_ONLY : EVIDENCE_ROLES.CONTEXT_ONLY) }
          : qualification;
        if (source.format === "PDF" && !segment.text.trim()) {
          const unit = {
            id: stableId("unit", { sourceId, locator: segment.locator, sourceHash, emptyVisualPage: true }), sourceId, path: safePath,
            format: source.format, mimeType: source.mimeType, ...qualification, ...qualificationForRole(referenceOnly ? EVIDENCE_ROLES.REFERENCE_ONLY : EVIDENCE_ROLES.CONTEXT_ONLY), evidenceClass: "OBSERVED", locator: segment.locator, sha256: sourceHash,
            content: "[PDF PAGE HAS NO EXTRACTABLE TEXT]", sensitivity: ["UNSCREENED_PDF_PAGE"], transmissionState: "PENDING_APPROVAL", coverage: { characters: 0 }
          };
          localUnits.push(unit);
          const finding = { id: stableId("dlp", { unitId: unit.id, type: "UNSCREENED_PDF_PAGE" }), sourceUnitId: unit.id, type: "UNSCREENED_PDF_PAGE", count: 1, severity: "HIGH", blocking: true };
          dlpFindings.push(finding); sourceFindings.push(finding);
          continue;
        }
        if (segment.media) {
          const sanitized = source.metadata?.sanitized === true;
          const unit = {
            id: stableId("unit", { sourceId, locator: segment.locator, sourceHash }), sourceId, path: safePath,
            format: source.format, mimeType: source.mimeType, ...qualification, evidenceClass: "OBSERVED", locator: segment.locator, sha256: sourceHash,
            content: "[IMAGE CONTENT — LOCAL ONLY]", media: segment.media,
            sensitivity: sanitized ? [] : ["UNSCREENED_IMAGE"], transmissionState: "PENDING_APPROVAL", coverage: { images: 1 }
          };
          localUnits.push(unit);
          if (!sanitized) {
            const finding = { id: stableId("dlp", { unitId: unit.id, type: "UNSCREENED_IMAGE" }), sourceUnitId: unit.id, type: "UNSCREENED_IMAGE", count: 1, severity: "HIGH", blocking: true };
            dlpFindings.push(finding); sourceFindings.push(finding);
          }
          continue;
        }
        const projectedText = declarationSource && !approvedIntake && source.format === "TEXT" ? declarationText(segment.text) : null;
        for (const item of chunkText(source, sourceId, segment, localQualification, projectedText)) {
          localUnits.push(item.unit);
          for (const finding of item.dlpFindings) {
            const record = { id: stableId("dlp", { unitId: item.unit.id, type: finding.type }), sourceUnitId: item.unit.id, ...finding, blocking: false };
            dlpFindings.push(record); sourceFindings.push(record);
          }
        }
      }
      const codeOrConfiguration = [EVIDENCE_ROLES.IMPLEMENTATION, EVIDENCE_ROLES.TEST_IMPLEMENTATION].includes(evidenceRole);
      const tabular = ["CSV", "XLSX"].includes(source.format);
      const media = source.format === "IMAGE";
      if (approvedIntake) {
        for (const unit of localUnits) {
          unit.derivation = { contractVersion: APPROVED_INTAKE_SNAPSHOT_VERSION, rawContentIncluded: false };
        }
      }
      const declarationUnits = declarationSource ? localUnits.filter((unit) => unit.evidenceRole === evidenceRole)
        .map((unit) => ({ ...unit, content: localDeclarationText(unit) })) : [];
      const egressUnits = referenceOnly ? [] : media
        ? [createMediaEvidenceUnit({ sourceId, sourceHash, mimeType: source.mimeType, byteSize: bytes.length, ocrDiagnostics: extraction.ocrDiagnostics, assuranceCeiling: sourceAssuranceCeiling })]
        : tabular
          ? [createTabularEvidenceUnit({ sourceId, sourceHash, format: source.format, segments, findings: sourceFindings, assuranceCeiling: sourceAssuranceCeiling })]
          : approvedIntake
            ? structuredClone(localUnits)
            : codeOrConfiguration
              ? [createCodeEvidenceUnit({ sourceId, sourceHash, path: source.path, sourceKind, content: bytes.toString("utf8"), findings: sourceFindings, assuranceCeiling: sourceAssuranceCeiling })]
              : [createDocumentEvidenceUnit({ sourceId, sourceHash, format: source.format, sourceKind, segments: declarationSource ? declarationUnits.map((unit) => ({ text: unit.content, ocr: unit.ocr })) : segments, findings: sourceFindings, assuranceCeiling: sourceAssuranceCeiling })];
      if (!approvedIntake && !tabular && !media && (declarationSource || evidenceRole === EVIDENCE_ROLES.IMPLEMENTATION && !isDemoImplementation(source.path))) {
        const semanticUnit = createSemanticIntakeEvidenceUnit({ sourceId, sourceHash, path: source.path, sourceKind, localUnits: declarationSource ? declarationUnits : localUnits });
        if (semanticUnit) egressUnits.push(semanticUnit);
      }
      if (codeOrConfiguration && !media && !tabular) {
        const content = bytes.toString("utf8");
        const promptSchemaUnit = createPromptSchemaEvidenceUnit({ sourceId, sourceHash, path: source.path, sourceKind, content, assuranceCeiling: sourceAssuranceCeiling });
        if (promptSchemaUnit) egressUnits.push(promptSchemaUnit);
        const implementationUnit = createImplementationGovernanceEvidenceUnit({ sourceId, sourceHash, path: source.path, sourceKind, content, assuranceCeiling: sourceAssuranceCeiling });
        if (implementationUnit) egressUnits.push(implementationUnit);
      }
      for (const unit of egressUnits) {
        Object.assign(unit, { evidenceRole, evidenceSubject });
        invariant(hasValidEvidenceQualification(unit), "Derived evidence exceeds its qualified role");
      }
      const acquisitionLane = media ? "MEDIA_LOCAL_OCR_ANALYSIS" : extraction.ocrDiagnostics ? "DOCUMENT_LOCAL_OCR_ANALYSIS" : tabular ? "TABULAR_LOCAL_ANALYSIS" : approvedIntake ? "APPROVED_INTAKE" : codeOrConfiguration ? "CODE_CONFIGURATION_LOCAL_ANALYSIS" : "DOCUMENT_LOCAL_ANALYSIS";
      const localOnly = !approvedIntake;
      localSourceUnits.push(...localUnits);
      sourceUnits.push(...egressUnits);
      registeredSources.push({
        id: sourceId, path: safePath, mimeType: source.mimeType, format: source.format, ...qualification, sha256: sourceHash, size: bytes.length,
        acquisitionLane,
        rawContentPolicy: localOnly ? "LOCAL_ONLY" : "REDACTED_CONTENT_REQUIRES_APPROVAL",
        egressPolicy: referenceOnly ? "NO_PROVIDER_EGRESS" : localOnly ? "DETERMINISTIC_SUMMARY_ONLY" : "REDACTED_SOURCE_UNITS",
        derivedUnitIds: localOnly ? egressUnits.map((unit) => unit.id) : [],
        analyzerVersion: media ? MEDIA_EVIDENCE_SUMMARY_VERSION : tabular ? TABULAR_EVIDENCE_SUMMARY_VERSION : codeOrConfiguration ? CODE_EVIDENCE_SUMMARY_VERSION : approvedIntake ? null : DOCUMENT_EVIDENCE_SUMMARY_VERSION,
        extractionDiagnostics: {
          extractedUnitCount: localUnits.length,
          extractedCharacters: segments.reduce((total, segment) => total + segment.text.length, 0),
          extractedMediaCount: segments.filter((segment) => segment.media).length,
          limitationCodes: extractionLimitationCodes,
          ocr: extraction.ocrDiagnostics
        }
      });
      parsedSourceIds.add(sourceId);
    } catch (error) {
      if (!options.continueOnError) throw error;
      failedSources.push(parseFailure(error, source));
    }
  }
  if (!options.allowEmpty && !sourceUnits.length && !registeredSources.length) {
    if (failedSources.some((item) => item.reasonCode === HANDOFF_REVIEW_ONLY)) {
      throw Object.assign(new Error(HANDOFF_REVIEW_INSTRUCTION), { statusCode: 422, failureCode: HANDOFF_REVIEW_ONLY });
    }
    throw Object.assign(new Error("No supported source could be parsed. Review the disclosed exclusions and provide at least one supported source."), { statusCode: 422, failureCode: "NO_SUPPORTED_SOURCE_PARSED" });
  }
  return { registeredSources, sourceUnits, localSourceUnits, dlpFindings, failedSources };
  } finally {
    if (ownsOcrSession) await ocrSession.terminate();
  }
}

export function sourceKindForUnit(unit) {
  const artifact = authoritativeArtifactClass(unit.path, unit.format);
  return unit.evidenceKind ?? ({ PRODUCTION_CODE: "CODE", CONFIGURATION: "CONFIGURATION", TEST: "TEST" })[artifact] ?? "DOCUMENT";
}
