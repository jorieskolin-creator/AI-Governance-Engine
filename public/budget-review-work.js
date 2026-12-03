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
