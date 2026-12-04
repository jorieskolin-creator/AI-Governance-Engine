# SAE bounded canary readiness

The pinned Juniper A1 and D2 partial assessment meets its offline sizing and budget checks. Live execution remains pending confirmation of the provider models and spend controls, followed by separate owner approval. The candidate uses synthetic inputs and the executable renderer. It can test scoped evidence handling, independent review, publication and provider telemetry.

## Candidate and scope

- Runtime baseline `007c51da62aca3c8ffbc7101e8b0a1223994b700` on `main`, through PR #113. Reproduce with the [Juniper canary replay](../test/sae-step-a-planning.test.js) against the full nested Juniper fixture and bundled `LOCAL_BOOTSTRAP` Knowledge Base, version `ai-governance-instrument-1.0.0-kb-unpublished`. This Knowledge Base supports a synthetic canary. Its assessment objects are unpublished.
- Keep all 11 fixture sources in Intake. Approve only the exact assessment scope selected through the reviewed partial-budget flow. The A1 batch carries the README and DOCX declarations and the conflicting addendum. D2 has the scoped executed test record. The synthetic D2 transcript returns no finding.
- Retain batches `domain-batch-c894c99016eec692ccd6721c` (A1 and AP-A1 family, nine items) and `domain-batch-7a6b2ca036810f113d419f16` (D2 and AP-D2 family, nine items). Defer the other 16 planned batches, covering 189 items, with exact IDs bound in the proposal. Leave the 63 items without a route unassessed. The approved report shows both reasons for incomplete coverage.

| Offline identity | SHA-256 |
|---|---|
| Knowledge Base manifest | `e1aa5f0c559535ef160fa99b6014e7bf269d6375b93ec627af7c88c6e69370b0` |
| Acquisition manifest | `162b006b9dc09b95e107ee25018ed6caa68b73614a84c3fce9aae341464254cc` |
| Confirmed Intake snapshot | `e2f9f9fe1deb69b1242501ce58293acbd3ea9ed157cadc9156ddd6b7c27363b4` |
| Execution packet manifest | `d57818994b8860f4f0f8acbe04f33516cd724aaa129f3d8f7727866e9f9989f1` |
| Full work plan | `d2b09b1c2cdc0793f4118009627c70af072406dfec52f90fff11ddae997ec49c` |
| Partial proposal | `e723fb6fe3dd2ee2198993a18a4e9a574627e8adac0bdf71edecf9ae5400e4a0` |
| Reviewed forecast | `5ea1eafff4a694d6c79363cde349842112587787bf94ef95276c30f7a50bb9ec` |
| Configured routes | `2eb7c6dd21a52337e5584e186795be1ec1542f1e4503aa44fb533601282c15b9` |
| Simulated approval | `9ff2ca10181d31e15614a1ef9d0f7303362fd0bb901bc7f6f4e1dc2f422374e9` |

These are reproducible reference hashes for the fixture's fixed clock and confirmer. A fresh canary must bind its own run and snapshot to its forecast and approval. Rebuild and compare the fixture, policy, selected work, evidence bindings and limits before approving it. A changed model ID, packet selection or scope requires a new forecast and review.

## Limits and stop conditions

Set the isolated process's run caps through `COGNITIVE_MAX_CALLS_PER_RUN=14`, `COGNITIVE_MAX_TOKENS_PER_RUN=400000` and `COGNITIVE_MAX_RUN_MS=420000`. Use existing stage caps, reviewed budgets, adaptive mode with one claim per batch and concurrency three. Choose `NONE` on the partial forecast to allow zero discretionary repairs or provider fallbacks. The two potential claims still have protected independent review and dispute work. Retain the Engine's existing per-attempt limit of at most 120 seconds, subject to tighter active deadlines.

| Scope | Forecast calls | Reserved tokens | Modeled elapsed |
|---|---:|---:|---:|
| Whole run | 14 | 306,635 | 350 s |
| Solution understanding | 1 | 28,441 | 45 s |
| Domain assessment, including possible rescans | 4 | 109,277 | 150 s |
| Verification | 5 | 70,025 | 195 s |
| Adjudication | 2 | 33,792 | 90 s |
| Synthesis | 1 | 31,100 | 45 s |
| Final fact check | 1 | 34,000 | 45 s |

Stage elapsed spans can overlap. The replay makes 10 injected attempts with one dispute and records one A1 finding at `DECLARED`. The two primary batches reserve 53,485 tokens. Their p95 and maximum rendered input estimates are both 6,962 tokens. The separate eight-attempt domain stress estimate is 214,205 tokens.

| Role in this candidate | Provider and model | Configured output allowance |
|---|---|---:|
| Solution understanding and synthesis | Moonshot `kimi-k3` | 16,000 each |
| Domain extraction and planned rescan | Moonshot `kimi-k3` | 20,000 each |
| Opening and claim verification | OpenAI `gpt-5.6` | 6,000 each |
| Independent adjudication if disputed | xAI `grok-4.6` | 8,000 |
| Independent final fact check if applicable | OpenAI `gpt-5.6` | 8,000 |

All selected routes request high effort and leave temperature unset. Treat the xAI adjudication route as planned dispute work. Record which steps ran, since an undisputed response can legitimately leave adjudication unused.

Use one isolated run. Stop before queueing on any candidate binding, route, evidence or budget mismatch. During execution, enforce the reviewed run caps and abort on a route mismatch or unauthorized evidence crossing the packet boundary. If the run is interrupted, preserve only allowable counters and follow the existing cancellation or recovery path. A second attempt needs new review. The elapsed cap covers the cognitive run. The token ledger includes estimates and settles provider usage after responses.

## Spend approval and interpretation

Propose a combined maximum of USD 15 for one isolated run. Verify the exact account-visible model IDs and applicable billing rates first. The public OpenAI pricing lists `gpt-5.6-sol`, so the configured `gpt-5.6` alias and its rate require account confirmation. Confirm a spend control that bounds the candidate across all three providers before requesting authorization. SAE's token cap and response settlement do not enforce a currency maximum. Authorized spend is currently zero. [OpenAI pricing](https://developers.openai.com/api/docs/pricing?latest-pricing-expanded=true) · [Kimi pricing](https://platform.kimi.ai/docs/pricing/chat) · [xAI pricing](https://docs.x.ai/developers/pricing)

Evaluate the retained scope by checking exact sent-unit citations and source hashes, the distinction between the competing A1 declarations, the D2 record's scope and assurance ceiling, independent reviews where applicable, publication disposition and visible deferrals. Record per-stage calls and elapsed times, domain-attempt latency and sample count, actual model identity, reported and estimated usage, available reasoning splits, and any truncation or timeout. A run with two primary batches provides a latency sample for this scope. It cannot establish production p95.

Full Juniper still blocks under the default whole-run budget and estimates 8,400 input tokens at p95. Raising call, token, or time caps does not approve that full plan. The B2 batch alone reaches 8,106 on its largest eligible repair, which excluded it from this scope. The augmented D4 row experiment still exceeds its primary reservation target by 12,448 tokens and needs separate output-quality validation. The candidate uses the executable renderer and current stage defaults. Follow-up policy changes need separate evidence and approval. [Juniper budget replay](sae-juniper-reviewed-budget-replay.md) · [D4 measurements](sae-step-d4-domain-request-sizing.md)

Reproduce the candidate offline with:

```bash
node --test --test-name-pattern='offline canary readiness' test/sae-step-a-planning.test.js
```
