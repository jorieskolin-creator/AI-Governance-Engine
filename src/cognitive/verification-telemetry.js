export const VERIFICATION_BRANCHES = Object.freeze([
  "SOLUTION_FACT_VERIFICATION", "EVIDENCE_VERIFICATION", "TARGETED_RESCAN",
  "EVIDENCE_VERIFICATION_RECHECK", "ADJUDICATION", "FINAL_FACT_CHECK",
  "FACT_CHECK_CLAIM_REANALYSIS", "FINAL_FACT_CHECK_REPAIR"
]);

export function createVerificationTelemetry(client) {
  const branches = Object.fromEntries(VERIFICATION_BRANCHES.map((branch) => [branch, {
    completedChecks: 0, failedChecks: 0, failedBeforeTransport: 0,
    providerAttempts: 0, failedProviderAttempts: 0, attemptsWithUsage: 0, attemptsWithTotalTokens: 0
  }]));

  function unavailable(branch) {
    branches[branch].failedChecks += 1;
    branches[branch].failedBeforeTransport += 1;
  }

  async function check(branch, operation) {
    const counts = branches[branch];
    // Verification branches run serially and the client traces each actual transport attempt.
    const traceStart = client.traces.length;
    try {
      const result = await operation();
      counts.completedChecks += 1;
      return result;
    } catch (error) {
      if (client.traces.length === traceStart) unavailable(branch);
      else counts.failedChecks += 1;
      throw error;
    } finally {
      for (const attempt of client.traces.slice(traceStart)) {
        counts.providerAttempts += 1;
        if (attempt.status === "FAILED") counts.failedProviderAttempts += 1;
        if (attempt.usage) counts.attemptsWithUsage += 1;
        if (Number.isSafeInteger(attempt.usage?.totalTokens)) counts.attemptsWithTotalTokens += 1;
      }
    }
  }

  function snapshot(skippedReasons) {
    return Object.fromEntries(VERIFICATION_BRANCHES.map((branch) => {
      const counts = branches[branch];
      const { completedChecks, failedChecks, providerAttempts, attemptsWithUsage, attemptsWithTotalTokens } = counts;
      const status = failedChecks ? (completedChecks ? "PARTIAL" : "FAILED") : completedChecks ? "COMPLETED" : "SKIPPED";
      const usageAvailability = !providerAttempts ? "NOT_ATTEMPTED" : !attemptsWithUsage ? "UNAVAILABLE"
        : attemptsWithTotalTokens === providerAttempts ? "AVAILABLE" : "PARTIAL";
      return [branch, { status, skipReason: status === "SKIPPED" ? skippedReasons[branch] ?? "BRANCH_NOT_ENTERED" : null, ...counts, usageAvailability }];
    }));
  }

  return { check, unavailable, snapshot };
}
