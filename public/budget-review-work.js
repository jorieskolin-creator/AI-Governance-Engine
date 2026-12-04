const batchLabels = {
  PLANNED: "Planned",
  BLOCKED: "Blocked",
  NO_ROUTED_EVIDENCE: "Unrouted"
};

const blockReasons = {
  DOMAIN_INDEPENDENT_ROUTE_UNAVAILABLE: "No approved route with independent review",
  DOMAIN_BATCH_COMPLEXITY_LIMIT: "Batch exceeds the work-item limit",
  DOMAIN_REQUEST_TOO_LARGE: "Request exceeds the hard input limit"
};

const omissionReasons = {
  IN_BLOCKED_BATCH: "Selected only by blocked batches",
  NO_APPLICABLE_WORK_ITEM_BINDING: "No applicable work-item binding",
  NO_LOCAL_DOMAIN_BINDING: "No local domain binding"
};

const count = (value, label) => `${value.toLocaleString()} ${label}${value === 1 ? "" : "s"}`;

export function budgetInputTargetNotice(preview) {
  if (!preview?.planBlocks?.includes("DOMAIN_INPUT_TARGET_EXCEEDED")) return "";
  const measured = preview.domainInput?.p95InputTokens;
  const target = preview.domainInput?.inputTarget;
  const measuredText = Number.isSafeInteger(measured) && Number.isSafeInteger(target) && measured > target
    ? `Domain request p95 is ${measured} estimated input tokens, above the ${target} target.`
    : "The domain request p95 exceeds the input target.";
  return `${measuredText} Raising call, token, or time caps does not clear this block.`;
}

export const budgetScenarioNames = { NONE: "No extra attempts", HALF: "Half of extra attempts", MAXIMUM: "Maximum extra attempts" };
export const budgetScenarioOutcome = ({ status }) => ({ FITS_DEFAULT: "Fits default caps", HIGHER_BUDGET_REQUIRED: "Fits within higher caps", BLOCKED: "Unavailable" })[status];

export function budgetReviewWorkSummary({ plannedBatchCount, claimBound, unboundItemCount, batchesBlocked }) {
  if (plannedBatchCount === 0 && unboundItemCount > 0 && batchesBlocked.length === 0) {
    return "No domain batches have a local evidence binding. The budget includes solution understanding, synthesis, and checks for eligible solution facts and generated narrative. Domain criteria without a binding will remain unassessed.";
  }
  return `${count(plannedBatchCount, "planned batch")} and up to ${count(claimBound, "claim check")}.`;
}

function displayBudgetValue(metric, value) {
  return metric === "elapsedMs" ? `${Math.ceil(value / 1_000).toLocaleString()} s` : value.toLocaleString();
}

const budgetScopeLabel = (scope) => scope.toLowerCase().replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());

export function renderBudgetScenarioList(el, scenarios) {
  const list = el("ul", "compact-list");
  for (const scenario of scenarios) {
    const { calls, tokens, elapsedMs } = scenario.required.run;
    list.append(el("li", "", `${budgetScenarioNames[scenario.id]} · ${count(calls, "call")} · ${tokens.toLocaleString()} reserved tokens · ${displayBudgetValue("elapsedMs", elapsedMs)} estimated · ${budgetScenarioOutcome(scenario)}`));
  }
  return list;
}

export function renderBudgetScenarioDetails(el, scenario, limits, candidate = scenario.offeredLimits, capLabel = "offered") {
  const wrap = el("div", "report-table-scroll");
  const table = el("table", "report-table");
  const head = el("thead");
  const header = el("tr");
  for (const title of ["Scope", "Calls", "Reserved tokens", "Estimated time"]) {
    const cell = el("th", "", title);
    cell.scope = "col";
    header.append(cell);
  }
  head.append(header);
  const body = el("tbody");
  const capSelection = candidate ?? limits.maxima;
  for (const [scope, need] of [["Run", scenario.required.run], ...Object.entries(scenario.required.stages)]) {
    const caps = scope === "Run" ? limits.defaults.run : limits.defaults.stages[scope];
    const offered = scope === "Run" ? capSelection.run : capSelection.stages[scope];
    const row = el("tr");
    row.append(el("td", "", budgetScopeLabel(scope)));
    for (const metric of ["calls", "tokens", "elapsedMs"]) {
      const selected = offered[metric] === caps[metric] ? "" : ` · ${candidate ? capLabel : "maximum"} ${displayBudgetValue(metric, offered[metric])}`;
      row.append(el("td", "", `${displayBudgetValue(metric, need[metric])} / ${displayBudgetValue(metric, caps[metric])}${selected}`));
    }
    body.append(row);
  }
  table.append(head, body);
  wrap.append(table);
  const notices = [];
  if (scenario.defaultShortfalls.length && scenario.defaultShortfalls.every(({ scope }) => scope !== "RUN")) {
    notices.push(el("p", "", "Whole-run estimates fit default caps. The stages below exceed their default caps."));
  }
  const shortfalls = el("ul", "compact-list");
  for (const { scope, metric, required, limit } of scenario.defaultShortfalls) {
    const name = { calls: "calls", tokens: "reserved tokens", elapsedMs: "estimated time" }[metric];
    shortfalls.append(el("li", "", `${budgetScopeLabel(scope)} needs ${displayBudgetValue(metric, required)} ${name} · default cap ${displayBudgetValue(metric, limit)}`));
  }
  if (scenario.defaultShortfalls.length) notices.push(shortfalls);
  if (scenario.defaultShortfalls.some(({ scope, metric }) => scope !== "RUN" && metric === "elapsedMs")) {
    notices.push(el("p", "field-hint", "Stage time includes work by other stages between its first and last calls."));
  }
  return [...notices, el("p", "field-hint", "Each cell shows estimated need / default cap."), wrap];
}

export function renderBudgetDomainWork(el, work) {
  if (work?.version !== "reviewed-domain-work-1.0.0") return null;

  const section = el("details", "budget-domain-work");
  section.append(el("summary", "", "Domain work"));
  if (work.mode === "ADAPTIVE") section.append(el("p", "field-hint", "Adaptive batching · Estimates per batch"));

  for (const { domain, batches } of work.domains) {
    const statuses = Object.entries(batchLabels).flatMap(([status, label]) => {
      const total = batches.filter((batch) => batch.status === status).length;
      return total ? [`${total.toLocaleString()} ${label.toLowerCase()}`] : [];
    });
    const domainSection = el("details", "budget-domain-section");
    domainSection.append(el("summary", "", `Domain ${domain} · ${statuses.join(" · ") || "No work items"}`));
    if (batches.length) {
      const list = el("ul", "compact-list budget-domain-batches");
      for (const { status, reason, workItemIds, sourceUnitIds, primaryAttempt, maxRepairInputTokens } of batches) {
        const row = el("li");
        const explanation = status === "NO_ROUTED_EVIDENCE" ? "No local evidence binding" : blockReasons[reason] ?? reason;
        row.append(el("strong", "", batchLabels[status] ?? status));
        if (explanation) row.append(el("span", "", ` · ${explanation}`));
        row.append(el("div", "", workItemIds.join(", ")));
        const estimates = [count(sourceUnitIds.length, "evidence unit")];
        if (primaryAttempt) {
          const { estimatedInputTokens, reservedOutputTokens } = primaryAttempt;
          estimates.push(`Primary ${estimatedInputTokens.toLocaleString()} input + ${reservedOutputTokens.toLocaleString()} reserved output tokens`);
        }
        if (maxRepairInputTokens != null) estimates.push(`Largest repair ${maxRepairInputTokens.toLocaleString()} input tokens`);
        row.append(el("div", "field-hint", estimates.join(" · ")));
        list.append(row);
      }
      domainSection.append(list);
    }
    section.append(domainSection);
  }

  const byReason = new Map();
  for (const { sourceUnitId, reason } of work.omissions) {
    if (!byReason.has(reason)) byReason.set(reason, []);
    byReason.get(reason).push(sourceUnitId);
  }
  if (byReason.size) {
    const omitted = el("details", "budget-domain-section");
    omitted.append(el("summary", "", count(work.omissions.length, "omitted evidence unit")));
    const list = el("ul", "compact-list budget-domain-batches");
    for (const [reason, ids] of byReason) {
      const row = el("li");
      row.append(el("strong", "", `${omissionReasons[reason] ?? reason} · ${count(ids.length, "unit")}`), el("div", "field-hint", ids.join(", ")));
      list.append(row);
    }
    omitted.append(list);
    section.append(omitted);
  } else {
    section.append(el("p", "field-hint", count(0, "omitted evidence unit")));
  }
  return section;
}

function renderPartialForecast(el, forecast, onApprove) {
  const result = el("div", "budget-partial-forecast");
  result.append(el("h3", "", "Partial budget estimate"));
  result.append(el("p", "field-hint", `${count(forecast.plannedBatchCount, "retained batch")} · Up to ${count(forecast.claimBound, "claim check")}`));
  const deferrals = el("ul", "compact-list budget-domain-batches");
  for (const { domain, workItemIds, sourceUnitIds } of forecast.deferredBatches) {
    deferrals.append(el("li", "", `Proposed deferral · Domain ${domain} · ${workItemIds.join(", ")} · ${count(sourceUnitIds.length, "evidence unit")}`));
  }
  result.append(deferrals, renderBudgetScenarioList(el, forecast.scenarios));
  for (const { domain, reason, itemCount } of forecast.batchesBlocked) {
    result.append(el("p", "field-hint", `Domain ${domain} remains blocked · ${count(itemCount, "item")} · ${blockReasons[reason] ?? reason}`));
  }
  const inputTarget = budgetInputTargetNotice(forecast);
  if (inputTarget) result.append(el("p", "field-hint", inputTarget));
  for (const [stage, { calls, tokens }] of Object.entries(forecast.holds)) {
    result.append(el("p", "field-hint", `${budgetScopeLabel(stage)} reserve · ${count(calls, "call")} · ${tokens.toLocaleString()} tokens`));
  }
  const options = el("select");
  options.id = "partial-budget-scenario";
  const placeholder = el("option", "", "Select a scenario");
  placeholder.value = "";
  options.append(placeholder);
  for (const { id } of forecast.scenarios) {
    const option = el("option", "", budgetScenarioNames[id]);
    option.value = id;
    options.append(option);
  }
  options.value = "";
  const label = el("label", "", "Partial budget scenario");
  label.htmlFor = options.id;
  const details = el("div");
  const confirmation = el("input");
  confirmation.type = "checkbox";
  const confirmationLabel = el("label", "budget-partial-confirmation");
  confirmationLabel.append(confirmation, el("span", "", "I approve these deferrals and the selected budget."));
  const start = el("button", "primary-button", "Start partial assessment");
  start.type = "button";
  const selectedScenario = () => forecast.scenarios.find(({ id }) => id === options.value);
  let confirmedScenarioId;
  function showScenario() {
    const scenario = selectedScenario();
    details.replaceChildren(...(scenario ? renderBudgetScenarioDetails(el, scenario, forecast.limits, scenario.candidateLimits, "candidate") : []));
    confirmedScenarioId = undefined;
    confirmation.checked = false;
    confirmation.disabled = !scenario?.candidateLimits;
    start.disabled = true;
  }
  options.onchange = showScenario;
  confirmation.addEventListener("change", () => {
    confirmedScenarioId = confirmation.checked && !confirmation.disabled ? options.value : undefined;
    start.disabled = !confirmedScenarioId;
  });
  start.addEventListener("click", () => {
    const scenario = selectedScenario();
    if (!scenario?.candidateLimits || !confirmation.checked || confirmedScenarioId !== scenario.id) return;
    const { snapshotHash, fullWorkPlanHash, forecastHash, deferredBatchIds } = forecast;
    onApprove({ confirmed: true, snapshotHash, fullWorkPlanHash, forecastHash, scenarioId: scenario.id, deferredBatchIds });
  });
  showScenario();
  result.append(label, options, details,
    el("p", "field-hint", "Deferred criteria remain unassessed. Deferring a mandatory criterion prevents a favorable readiness recommendation."),
    confirmationLabel, start);
  return result;
}

export function renderPartialBudgetReview(el, preview, { requestForecast, isCurrent, onSelectionChange, onApprove }) {
  if (!preview.workPlanHash || preview.domainWork?.version !== "reviewed-domain-work-1.0.0") return null;
  const planned = preview.domainWork.domains.flatMap(({ domain, batches }) => batches
    .filter(({ status }) => status === "PLANNED").map((batch) => ({ domain, ...batch })));
  if (!planned.length) return null;

  const section = el("details", "budget-domain-work budget-partial-review");
  section.append(el("summary", "", "Review a partial scope"), el("p", "field-hint", "Select whole batches to defer for this read-only estimate. The approved evidence inventory stays in scope."));
  const list = el("fieldset", "budget-partial-batches");
  list.append(el("legend", "", "Proposed deferrals"));
  const inputs = planned.map(({ id, domain, workItemIds, sourceUnitIds }) => {
    const checkbox = el("input");
    checkbox.type = "checkbox";
    checkbox.value = id;
    checkbox.addEventListener("change", updateSelection);
    const label = el("label");
    label.append(checkbox, el("span", "", `Domain ${domain} · ${workItemIds.join(", ")} · ${count(sourceUnitIds.length, "evidence unit")}`));
    list.append(label);
    return checkbox;
  });
  const estimate = el("button", "secondary-button", "Preview partial budget");
  const clear = el("button", "secondary-button", "Clear deferrals");
  estimate.type = clear.type = "button";
  estimate.disabled = clear.disabled = true;
  const status = el("p", "field-hint");
  status.setAttribute("role", "status");
  const result = el("div");
  const actions = el("div", "budget-partial-actions");
  actions.append(estimate, clear);
  section.append(list, actions, status, result);

  let requestRevision = 0;
  const selectedIds = () => inputs.filter(({ checked }) => checked).map(({ value }) => value);
  function updateSelection() {
    requestRevision += 1;
    const selected = selectedIds().length;
    estimate.disabled = clear.disabled = !selected;
    result.replaceChildren();
    status.textContent = selected ? "Clear deferrals to return to full-scope approval." : "";
    onSelectionChange(selected > 0);
  }
  clear.addEventListener("click", () => {
    for (const input of inputs) input.checked = false;
    updateSelection();
    inputs[0].focus();
  });
  estimate.addEventListener("click", async () => {
    const deferredBatchIds = selectedIds();
    if (!deferredBatchIds.length) return;
    const revision = ++requestRevision;
    const awaiting = () => revision === requestRevision && section.isConnected && isCurrent();
    estimate.disabled = true;
    result.replaceChildren();
    status.textContent = "Estimating the proposed partial scope…";
    try {
      const forecast = await requestForecast(deferredBatchIds);
      if (!awaiting()) return;
      if (forecast.version !== "partial-budget-forecast-1.0.0" || forecast.authorizesExecution !== false
        || forecast.snapshotHash !== preview.snapshotHash || forecast.fullWorkPlanHash !== preview.workPlanHash
        || forecast.packetManifestHash !== preview.packetManifestHash
        || !/^[a-f0-9]{64}$/.test(forecast.forecastHash)
        || JSON.stringify(forecast.deferredBatchIds) !== JSON.stringify(deferredBatchIds)) {
        throw new Error("The partial forecast changed. Reopen budget review and try again.");
      }
      result.append(renderPartialForecast(el, forecast, (approval) => {
        if (awaiting()) onApprove(approval);
      }));
      const inputTarget = budgetInputTargetNotice(forecast);
      status.textContent = forecast.scenarios.some(({ candidateLimits }) => candidateLimits)
        ? "Review the deferrals and select a partial budget scenario."
        : inputTarget || "No budget scenario is available for this scope.";
    } catch (error) {
      if (awaiting()) status.textContent = error.message;
    } finally {
      if (awaiting()) estimate.disabled = false;
    }
  });
  return section;
}
