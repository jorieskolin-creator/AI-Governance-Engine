# Step C4 — offline synthesis and final fact-check benchmark

**Review checkpoint:** Benchmark only, from `main` at `c50ed08` after PR #52, using the revised User VFS plan at sequence 19. No production code, execution policy, API, durable contract, provider settings, budgets or deployment changes. Earlier reporting tests remain in place.

## Reproduce

- Run `node --test --test-reporter=tap test/sae-final-stage-benchmark.test.js` at benchmark commit `b664abd` (PR #53) to reproduce the pre-policy measurements below. On newer revisions, the same command checks current behavior.
- Repository gate after staging intended files: `pnpm run check`.

The benchmark runs real preflight, approval, evidence release, adaptive execution, publication and standalone report rendering with the bundled `ai-governance-instrument-1.0.0-kb-unpublished` snapshot and injected LEGACY transports; a fetch trap verifies isolation. The fixture holds the approved Intake, submitted synthetic material, routes and budgets constant. Its one parsed stylesheet supplies no eligible domain material; one source-like file is unavailable. No domain requests, candidate solution facts, locked findings or Playbook actions are produced in any case. No protected data or live services were used. The TAP diagnostics include only aggregate counts, timing, token metadata and safe scenario/status names, not prompt, evidence, response or error content.

## Measured current behavior

Each row is one mock run on Node `v24.21.0`. All four runs made one opening call plus **one synthesis and one independent fact-check call**, with no retry or fallback. Counts below refer to generated narrative items and exclude deterministic text.

| Injected scenario | Generated / eligible for checking / published | Narrative quarantine | Synthesis estimated input / reserved output tokens | Fact check estimated input / reserved output tokens | Synthesis / fact-check checkpoint ms |
|---|---:|---|---:|---:|---:|
| Empty synthesis | 0 / 0 / 0 | No | 6,854 / 16,000 | 19,216 / 8,000 | 1.98 / 3.54 |
| Local rejection: no supporting reference | 1 / 0 / 0 | Yes | 6,854 / 16,000 | 19,248 / 8,000 | 1.98 / 3.55 |
| Independent rejection: known gate reference, unsupported text | 1 / 1 / 0 | Yes | 6,854 / 16,000 | 19,334 / 8,000 | 3.44 / 3.44 |
| Positive control: independently supported gate-based text | 1 / 1 / 1 | No | 6,854 / 16,000 | 19,335 / 8,000 | 1.73 / 3.36 |

Token figures are the Engine’s rendered-input estimate and configured output reservation, not billed tokens. The mock reported 128 total tokens per final-stage attempt except the empty case’s fact check, whose usage was intentionally unavailable, not zero. Checkpoint times are local pipeline windows with injected replies; they do not estimate provider latency, cost, production rates, or p95. The plan’s request-size targets are for **domain extraction**; this fixture measures different stages and does not establish whole-run feasibility.

All four runs returned a result with incomplete cognitive and criterion coverage, source and cognitive coverage gates intact, no favorable readiness, no formal approval, and `REPORT_WITH_LIMITATIONS`. The independently rejected text never reached the HTML report. The positive control’s text was rendered only after the verifier from a different provider checked its exact generated item ID; the deterministic recommendation stayed the same.

## Deterministic rendering and the smallest safe follow-up

- **No eligible text after sanitization:** The empty and locally rejected cases already render the deterministic guidance, gates, and coverage limitations in the current Summary. On the exact pre-check input, test-only local validation of an empty item set preserved the publication decision and, where applicable, quarantine. The test still runs the actual provider call through its injected transport: the counterfactual does not change execution or claim a verification took place. It isolates one avoidable call on each of these paths: roughly 19.2k estimated input plus 8k reserved output on this fixture.
- **Eligible text, even if nothing ultimately publishes:** The independent rejection required a check; knowing afterward that nothing published does not make that check redundant. The same local empty-set result withheld publication for both cases with an eligible item. Zero locked findings and zero Playbook actions are not safe skip criteria: an item may reference a deterministic gate and be independently supported.
- **Next review:** Consider a separate policy PR limited to the **post-sanitization empty set after successful synthesis**. Require an explicit recorded skip reason distinct from successful independent verification, keep quarantine and readiness unchanged, and preserve independent checks for every eligible or repaired item. Review browser/report wording and persisted-run/schema compatibility before changing the ledger or any public contract. Skipping synthesis itself is not supported by these measurements; do not add another request just to narrate known coverage gaps. Provider/response failures and repair paths are not evaluated as skip candidates by this benchmark, and the policy is not enabled here.
