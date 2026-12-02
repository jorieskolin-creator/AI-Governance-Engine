import { HANDOFF_REVIEW_INSTRUCTION, HANDOFF_REVIEW_ONLY } from "./documentation-handoff.js";

const guidance = {
  EXCLUDED_BY_SCOPE: ["Excluded by reviewed scope", "If the file is material, revise the scope selection and confirm the new Intake."],
  KNOWN_IRRELEVANT: ["Automatically skipped", "No action is needed for routine metadata. Verify the selected scope if the file is material."],
  UNSUPPORTED_FORMAT: ["Unsupported format", "If the file is material, export the relevant content to a supported format and submit it in a new Intake."],
  UNSUPPORTED_CONTAINER: ["Unsupported source container", "Review the archive locally and select the supported files that belong in scope."],
  SOURCE_SIZE_LIMIT: ["Source exceeds the size limit", "Submit a smaller supported export or split the relevant material into smaller files."],
  SOURCE_PARSE_FAILED: ["Source parsing failed", "Open the file locally and re-export the relevant material in a supported format."],
  SOURCE_UNAVAILABLE: ["Source unavailable", "Check that the file can be read locally. Submit a readable copy or the relevant text in a supported format."],
  PARTIAL_EXTRACTION: ["Partial extraction", "Review which content was missed and supply a readable export of the missing portion if it is material."],
  REJECTED_UNSAFE: ["Rejected by source screening", "Review the file locally and use a safe export from a trusted copy that passes screening."],
  PRIVACY_BLOCKED: ["Privacy blocked", "Review the screening findings locally. Use an approved sanitized copy or independent evidence that passes screening."],
  DECLARATION_ONLY_HANDOFF: ["Declaration-only handoff", HANDOFF_REVIEW_INSTRUCTION],
  CONTEXT_ONLY: ["Context only", "Source content stays local. Review matching screened Intake declarations and supply independent evidence for other assessment claims."],
  REFERENCE_ONLY: ["Reference only", "Supply evidence from the assessed solution to support its facts and claims."],
  TEST_IMPLEMENTATION: ["Test implementation only", "Supply a passing test result with its execution scope to support tested assurance."],
  UNKNOWN: ["Source status unknown", "Review Intake and confirm what was submitted and available for assessment."]
};

function manifestIssue({ disposition, reasonCode, limitedEvidenceRole }) {
  if (reasonCode === HANDOFF_REVIEW_ONLY) return "DECLARATION_ONLY_HANDOFF";
  if (reasonCode === "UNSUPPORTED_SOURCE_CONTAINER") return "UNSUPPORTED_CONTAINER";
  if (["UNSUPPORTED_SOURCE_LIKE", "UNSUPPORTED_BINARY"].includes(disposition) || reasonCode === "UNSUPPORTED_BINARY_FORMAT") return "UNSUPPORTED_FORMAT";
  if (["EXCLUDED_BY_SCOPE", "KNOWN_IRRELEVANT", "REJECTED_UNSAFE"].includes(disposition)) return disposition;
  if (["SOURCE_SIZE_LIMIT", "SOURCE_PARSE_FAILED"].includes(reasonCode)) return reasonCode;
  if (disposition === "PARSE_FAILED") return "SOURCE_UNAVAILABLE";
  if (["PARSED", "LIMITED_EVIDENCE_ROLE"].includes(disposition) && Object.hasOwn(guidance, limitedEvidenceRole)) return limitedEvidenceRole;
  if (disposition !== "PARSED") return "UNKNOWN";
  return null;
}

export function projectSourceOmissions(ingestion, diagnostics) {
  if (!Array.isArray(ingestion?.items)) return null;
  const diagnosticsAvailable = Array.isArray(diagnostics?.items);
  const byPath = new Map(diagnosticsAvailable ? diagnostics.items.map((item) => [item.path, item]) : []);
  const sources = [];
  for (const item of ingestion.items) {
    const diagnostic = byPath.get(item.path);
    const issues = [];
    const addIssue = (code, reasonCodes = []) => {
      const [label, recoveryAction] = guidance[code];
      issues.push({ code, label, reasonCodes, recoveryAction });
    };
    const manifestCode = manifestIssue(item);
    const technicalLoss = diagnostic?.technicalLossReasonCodes ?? [];
    if (manifestCode) {
      const reasons = item.disposition === "PARSED" ? [] : [item.reasonCode].filter(Boolean);
      const detail = manifestCode === "SOURCE_UNAVAILABLE" ? [...new Set([...reasons, ...technicalLoss])] : reasons;
      addIssue(manifestCode, detail);
    }
    if (diagnostic?.technicalLossScope === "PARTIAL_SOURCE_EXTRACTION") addIssue("PARTIAL_EXTRACTION", technicalLoss);
    if (diagnostic?.technicalLossScope === "SOURCE_UNAVAILABLE" && item.disposition === "PARSED") addIssue("SOURCE_UNAVAILABLE", technicalLoss);
    if (diagnostic?.states?.includes("PRIVACY_BLOCKED")) addIssue("PRIVACY_BLOCKED");
    if (issues.length) sources.push({ path: item.path, issues });
  }
  return { diagnosticsAvailable, sources };
}

export const SOURCE_OMISSION_DIAGNOSTICS_UNKNOWN = "Per-file extraction and privacy diagnostics are unavailable for this result.";
