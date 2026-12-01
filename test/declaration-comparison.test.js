import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPreflight, confirmPreflightDossier } from "../src/cognitive/preflight.js";
import { validateDossier } from "../src/contracts.js";
import { createIntakeResolutionDraft } from "../src/intake/contracts.js";
import { buildDeclarationComparison, createSafeComparisonSummary, validateDeclarationComparison } from "../src/intake/declaration-comparison.js";
import { assessVerifiedSolution } from "../src/engine.js";
import { renderAssuranceSummary, standaloneReportHtml } from "../public/report.js";
import { serializeDurableRun, deserializeDurableRun } from "../src/cognitive/run-persistence.js";

const goldenHandoff = await readFile(new URL("./fixtures/doc-support-handoff.golden.json", import.meta.url), "utf8");

test("submitted README and configuration can disagree independently with the approved content", async () => {
  const run = await createPreflight({ sources: [
    { path: "README.md", mimeType: "text/markdown", content: "# Landing case\n\nIntended purpose: Provision cloud changes." },
    { path: "config/permissions.json", mimeType: "application/json", content: "{\"agent\":{\"canTakeActions\":true}}" },
    { path: "examples/permissions.json", mimeType: "application/json", content: "{\"humanOverride\":true}" }
  ] });
  const dossier = validateDossier({
    name: "Landing case", accountableOwner: "Service owner", intendedPurpose: "Read-only assessment.",
    agent: { canTakeActions: false, humanOverride: true }
  });
  await confirmPreflightDossier(run, {
    dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile),
    approval: { confirmed: true, actorRef: "TEST_USER" }
  });
  const comparison = buildDeclarationComparison(run.approvedIntake, run.localSourceUnits, run.registeredSources);
  validateDeclarationComparison(comparison, run.approvedIntake);
  const readme = comparison.rows.find(({ field }) => field === "intendedPurpose");
  assert.equal(readme.status, "CONTRADICTED");
  assert.equal(readme.observations[0].citations[0].path, "README.md");
  const code = comparison.rows.find(({ field, evidenceTier }) => field === "agent.canTakeActions" && evidenceTier === "STATIC_CONFIGURATION");
  assert.equal(code.status, "CONTRADICTED");
  assert.equal(code.declared, false);
  assert.equal(code.observations[0].value, true);
  assert.equal(code.observations[0].citations[0].path, "config/permissions.json");
  assert.equal(comparison.rows.find(({ field }) => field === "agent.humanOverride").status, "INSUFFICIENT_EVIDENCE");
  assert.throws(() => validateDeclarationComparison({ ...comparison, rows: [] }, run.approvedIntake), /integrity check/);
  const result = await assessVerifiedSolution({
    dossier, runId: run.id, registeredSources: run.registeredSources,
    sourceIngestion: run.sourceIngestion, solutionProfile: run.solutionProfile,
    solutionModel: { facts: [] }, declarationComparison: comparison
  }, { provisional: true });
  assert.equal(result.assuranceSummary.documentationAlignment.sourceComparison.comparisonHash, comparison.comparisonHash);
  assert.equal(result.assuranceSummary.documentationAlignment.documentationToCodeAlignment, "CONFLICTING");
  assert.equal(result.assessmentIntake.intendedUse.intendedPurpose, dossier.intendedPurpose);
  assert.equal(result.solutionProfile.fields.intendedPurpose.factClass, "SELF_DECLARED");
  assert.equal(result.assessmentIntake.documentationAlignment.fieldStatuses.intendedPurpose, "CONFLICTING");
  const html = standaloneReportHtml(result);
  assert.match(html, /Approved Intake compared with submitted sources/);
  assert.match(html, /README\.md/);
  assert.match(html, /config\/permissions\.json/);
});

test("approved purpose and lifecycle distinguish sourced, self-declared, and Unknown values in JSON and both report views", async () => {
  const sources = [{ path: "README.md", mimeType: "text/markdown", content: [
    "# Ticket Review Assistant", "Intended purpose: Suggest labels for synthetic tickets.",
    "Current lifecycle stage: Design and Development", "Target lifecycle stage: not DEPLOYMENT"
  ].join("\n") }];
  for (const leaveUnknown of [false, true]) {
    const run = await createPreflight({ sources: leaveUnknown ? [...sources, {
      path: "docs/purpose.md", mimeType: "text/markdown", content: "Intended purpose: Route synthetic tickets."
    }] : sources });
    const dossier = validateDossier({
      name: "Ticket Review Assistant", accountableOwner: "Service owner",
      intendedPurpose: leaveUnknown ? "" : "Suggest labels for synthetic tickets.",
      currentStage: leaveUnknown ? "UNKNOWN" : "DESIGN_AND_DEVELOPMENT", targetStage: leaveUnknown ? "UNKNOWN" : "DEPLOYMENT",
      operatingBoundary: { allowedUses: ["Synthetic ticket review"], environment: "ISOLATED_SANDBOX" }
    });
    await confirmPreflightDossier(run, {
      dossier, resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile),
      approval: { confirmed: true, actorRef: "TEST_USER" }
    });
    const snapshot = run.approvedIntake;
    const comparison = buildDeclarationComparison(snapshot, run.localSourceUnits, run.registeredSources);
    validateDeclarationComparison(comparison, snapshot);
    const result = await assessVerifiedSolution({
      dossier: snapshot.effectiveDossier, runId: run.id, registeredSources: run.registeredSources,
      sourceIngestion: run.sourceIngestion, solutionProfile: snapshot.solutionProfile,
      solutionModel: { declared: snapshot.effectiveDossier, facts: [] }, declarationComparison: comparison
    }, { provisional: true });
    const { assessmentIntake, transitionBoundary, assuranceSummary } = result;
    const fields = ["intendedPurpose", "currentStage", "targetStage"];
    const records = fields.map((fieldId) => snapshot.fields.find((field) => field.fieldId === fieldId));
    const statuses = fields.map((field) => assessmentIntake.documentationAlignment.fieldStatuses[field]);
    const reportRows = [...assuranceSummary.caseProfile.identityAndIntent, ...assuranceSummary.caseProfile.assessmentScope];
    const reportValues = fields.map((field) => reportRows.find((row) => row.field === field).value);
    assert.deepEqual(fields.map((field) => reportRows.find((row) => row.field === field).status), statuses);
    assert.deepEqual(reportValues, [assessmentIntake.intendedUse.intendedPurpose, assessmentIntake.lifecycle.currentStage, assessmentIntake.lifecycle.targetStage]);
    assert.deepEqual(assessmentIntake.lifecycle, { currentStage: dossier.currentStage, targetStage: dossier.targetStage });
    assert.deepEqual([transitionBoundary.currentStage, transitionBoundary.targetStage], reportValues.slice(1));
    const root = { replaceChildren() {}, innerHTML: "" };
    renderAssuranceSummary(root, result);
    const html = standaloneReportHtml(result);
    assert.ok(html.includes(root.innerHTML));
    assert.equal(result.recommendation.formalApproval, false);
    if (leaveUnknown) {
      assert.deepEqual(records.map(({ valueState, value }) => [valueState, value]), fields.map(() => ["UNKNOWN", null]));
      assert.deepEqual(reportValues, ["", "UNKNOWN", "UNKNOWN"]);
      assert.deepEqual(statuses, ["UNKNOWN", "UNKNOWN", "UNKNOWN"]);
      const conflicts = result.documentationReadiness.contradictions.filter((item) => fields.includes(item.field));
      assert.deepEqual(conflicts.map(({ field, statement }) => [field, statement]), [["intendedPurpose", "Submitted sources disagree on the intended purpose."]]);
      assert.deepEqual(new Set(conflicts[0].observedCandidates), new Set(["Suggest labels for synthetic tickets.", "Route synthetic tickets."]));
      assert.equal(comparison.rows.some((row) => fields.includes(row.field)), false);
      assert.deepEqual(transitionBoundary.permittedUses, []);
      assert.equal(transitionBoundary.status, "HUMAN_DECISION_REQUIRED");
      assert.match(html, /No permitted operation is established by this assessment/);
      for (const label of ["intended purpose", "current lifecycle stage", "target lifecycle stage"]) assert.match(html, new RegExp(`Declare the ${label} and reassess`));
      assert.doesNotMatch(html, /Continue only within|Do not enter Unknown/);
    } else {
      assert.deepEqual(records.map(({ valueState }) => valueState), ["OBSERVED", "OBSERVED", "DECLARED"]);
      assert.deepEqual(statuses, ["DOCUMENTED_AND_CONFIRMED", "DOCUMENTED_AND_CONFIRMED", "SELF_DECLARED_ONLY"]);
      assert.deepEqual(fields.map((field) => comparison.rows.find((row) => row.field === field)?.status), ["ALIGNED", "ALIGNED", undefined]);
      assert.equal(comparison.rows.find((row) => row.field === "currentStage").observations[0].citations[0].path, "README.md");
      assert.ok(result.hardGates.some((gate) => gate.code === "DOCUMENTATION_ALIGNMENT_REQUIRED" && gate.outcome === "BLOCK"));
      assert.equal(transitionBoundary.status, "PROGRESSION_BLOCKED");
      assert.match(html, /Suggest labels for synthetic tickets\./);
      assert.match(html, /Self Declared Only/);
    }
  }
});

test("multi-tier comparison verifies additional docs, codebase implementation signals, and Documentation Support mitigation references end to end", async () => {
  const run = await createPreflight({
    documentationHandoff: goldenHandoff,
    sources: [
      {
        path: "README.md",
        mimeType: "text/markdown",
        content: "# Record review assistant\n\nIntended purpose: Autonomous external enforcement."
      },
      {
        path: "docs/architecture.md",
        mimeType: "text/markdown",
        content: "# Architecture\n\nRecord owner: Platform Governance Team\nMinimisation and retention: Purge transient uploads after 24 hours"
      },
      {
        path: "src/filter.ts",
        mimeType: "text/typescript",
        content: "const key = process.env.OPENAI_API_KEY;\nexport function runAgent(input: string) { return executeTool(input); }\nexport function sweepExpired() { return true; }"
      }
    ]
  });
  const dossier = validateDossier({
    name: "Record review assistant",
    accountableOwner: "Service Lead",
    intendedPurpose: "Help the review team find the right records.",
    targetStage: "VERIFICATION_AND_VALIDATION",
    agent: { usesAgents: false, canTakeActions: false, humanOverride: true },
    operatingBoundary: {
      allowedUses: ["Internal record search"],
      excludedUses: ["External enforcement"],
      environment: "ISOLATED_SANDBOX",
      integrationScope: "Offline-only local processing with no external integrations"
    }
  });
  await confirmPreflightDossier(run, {
    dossier,
    resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile),
    documentationEdits: { minimization: "Purge transient uploads after 60 minutes" },
    approval: { confirmed: true, actorRef: "TEST_USER" }
  });

  const comparison = buildDeclarationComparison(run.approvedIntake, run.localSourceUnits, run.registeredSources);
  validateDeclarationComparison(comparison, run.approvedIntake);

  assert.equal(comparison.rows.find((row) => row.field === "intendedPurpose" && row.evidenceTier === "README_DOCUMENTATION")?.status, "CONTRADICTED");
  assert.equal(comparison.rows.find((row) => row.field === "declaredTopics.recordOwner" && row.evidenceTier === "ADDITIONAL_DOCUMENTATION")?.status, "CONTRADICTED");
  assert.equal(comparison.rows.find((row) => row.field === "declaredTopics.minimization" && row.evidenceTier === "ADDITIONAL_DOCUMENTATION")?.status, "CONTRADICTED");
  assert.equal(comparison.rows.find((row) => row.field === "declaredTopics.minimization" && row.evidenceTier === "CODEBASE_IMPLEMENTATION")?.status, "ALIGNED");
  assert.equal(comparison.rows.find((row) => row.field === "agent.canTakeActions" && row.evidenceTier === "CODEBASE_IMPLEMENTATION")?.status, "CONTRADICTED");
  assert.equal(comparison.rows.find((row) => row.field === "operatingBoundary.integrationScope" && row.evidenceTier === "CODEBASE_IMPLEMENTATION")?.status, "CONTRADICTED");
  assert.equal(comparison.rows.find((row) => row.field === "agent.humanOverride" && row.evidenceTier === "CODEBASE_IMPLEMENTATION")?.status, "UNVERIFIED_IN_CODE");

  const locatedFilter = comparison.referenceChecks.find((check) => check.ownerId === "FM-03" && check.refKind === "CODE_REF");
  const missingReview = comparison.referenceChecks.find((check) => check.ownerId === "FM-06" && check.refKind === "CODE_REF");
  assert.equal(locatedFilter?.snapshotStatus, "LOCATED_IN_SNAPSHOT");
  assert.equal(missingReview?.snapshotStatus, "MISSING_FROM_SNAPSHOT");
  assert.equal(comparison.rows.find((row) => row.field === "failureModes.FM-06.codeRef")?.status, "CONTRADICTED");

  const safeSummary = createSafeComparisonSummary(comparison);
  assert.equal(safeSummary.rawContentIncluded, false);
  assert.doesNotMatch(JSON.stringify(safeSummary), /src\/filter\.ts|src\/review\.ts|Platform Governance Team|executeTool/);

  run.declarationComparison = comparison;
  const recovered = deserializeDurableRun(serializeDurableRun(run));
  assert.equal(recovered.declarationComparison.comparisonHash, comparison.comparisonHash);

  const pkg = await assessVerifiedSolution({
    dossier: run.approvedIntake.effectiveDossier,
    runId: run.id,
    registeredSources: run.registeredSources,
    sourceIngestion: run.sourceIngestion,
    solutionProfile: run.solutionProfile,
    solutionModel: { facts: [] },
    declaredDocumentation: run.approvedIntake.declaredDocumentation,
    declarationComparison: comparison
  }, { provisional: true });

  assert.equal(pkg.documentationReadiness.documentationToCodeAlignment, "CONFLICTING");
  assert.ok(pkg.dimensions.riskDrivers.some((driver) => driver.type === "DOCUMENTATION_CONTRADICTION"));
  assert.match(pkg.assuranceSummary.executiveGapGroups[0].text, /Intake vs\. codebase comparison:/);
  assert.ok(pkg.evidence.some((item) => item.signal === "declared-topic-minimization" && item.eligibleForAssurance === false));
  assert.ok(pkg.evidence.some((item) => item.signal === "declared-failure-mode-fm-06" && item.evidenceClass === "DECLARED_RISK"));

  const html = standaloneReportHtml(pkg);
  assert.match(html, /Declared reference verification:/);
  assert.match(html, /Located in submitted snapshot|Located In Snapshot/i);
  assert.match(html, /Missing from snapshot|Missing From Snapshot/i);
});

test("safe comparison summary resolves packet unit IDs after raw-evidence release and UNVERIFIED_IN_CODE prevents false alignment", async () => {
  const run = await createPreflight({
    sources: [
      {
        path: "src/agent-runner.ts",
        mimeType: "text/typescript",
        content: "export function run(task: string) { return executeTool(task); }"
      }
    ]
  });
  const dossier = validateDossier({
    name: "Bounded Agent",
    accountableOwner: "Agent Lead",
    intendedPurpose: "Execute bounded internal tasks with human override.",
    targetStage: "DEPLOYMENT",
    agent: { usesAgents: true, canTakeActions: true, irreversibleActions: false, humanOverride: true }
  });
  await confirmPreflightDossier(run, {
    dossier,
    resolutions: createIntakeResolutionDraft(dossier, run.solutionProfile),
    approval: { confirmed: true, actorRef: "TEST_USER" }
  });

  const comparison = buildDeclarationComparison(run.approvedIntake, run.localSourceUnits, run.registeredSources);
  const localIds = new Set(run.localSourceUnits.map((unit) => unit.id));
  const packetUnits = run.packets.flatMap((packet) => packet.sourceUnits);
  const packetIds = new Set(packetUnits.map((unit) => unit.id));

  const safeSummary = createSafeComparisonSummary(comparison, {
    registeredSources: run.registeredSources,
    packetSourceUnits: packetUnits
  });
  const overrideFinding = safeSummary.findings.find((item) => item.field === "agent.humanOverride" && item.evidenceTier === "CODEBASE_IMPLEMENTATION");
  assert.equal(overrideFinding?.status, "UNVERIFIED_IN_CODE");
  assert.ok(overrideFinding.sourceUnitIds.length > 0);
  assert.ok(overrideFinding.sourceUnitIds.every((id) => packetIds.has(id) && !localIds.has(id)));
  assert.doesNotMatch(JSON.stringify(safeSummary), /src\/agent-runner\.ts|executeTool/);

  const pkg = await assessVerifiedSolution({
    dossier: run.approvedIntake.effectiveDossier,
    runId: run.id,
    registeredSources: run.registeredSources,
    sourceIngestion: run.sourceIngestion,
    solutionProfile: run.solutionProfile,
    solutionModel: { facts: [] },
    declarationComparison: comparison
  }, { provisional: true });

  assert.equal(pkg.documentationReadiness.documentationToCodeAlignment, "INCOMPLETE");
  assert.equal(pkg.documentationReadiness.deploymentReady, false);
  assert.ok(pkg.hardGates.some((gate) => gate.code === "DOCUMENTATION_ALIGNMENT_REQUIRED" && gate.outcome === "BLOCK"));
  assert.ok(pkg.evidence.some((item) => item.signal === "unverified-human-override-gate" && item.polarity === "RISK_PARTIAL"));
  const domainC = pkg.domains.find((item) => item.id === "C");
  assert.equal(domainC.antiPatterns.find((item) => item.antiPatternId === "AP-C3")?.state, "PARTIALLY_PRESENT");
});
