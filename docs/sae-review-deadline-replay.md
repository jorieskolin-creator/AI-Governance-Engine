# Independent verification near the deadline

The pinned Landing replay uses the approved half-fallback scenario and an injected clock. It advances the clock between completed domain work and claim review. The domain batches finish after the scripted repair and fallback. The claim cites the same screened evidence as the regular Landing replay. [Original replay](sae-landing-reviewed-budget-replay.md)

```bash
node --test --test-name-pattern='Landing-style reviewed verification' test/domain-execution-plan.test.js
```

| Binding deadline | Run time left at claim review | Effective verification timeout | Simulated response time | Result |
|---|---:|---:|---:|---|
| Whole run | 5 s | 5 s | 10 s | Response rejected at the run deadline |
| Verification stage | 359 s | 5 s | 10 s | Response rejected at the stage deadline |

Both cases use a 1,340-second run cap and a 985-second verification-stage cap. The run-limited case omits an opening fact candidate, so the verification-stage clock begins at claim review. In the stage-limited case, solution-fact verification starts that same clock earlier. The already verified solution fact survives the later claim failure.

Both cases enter claim review with the approved holds of 11 verification calls and 11 adjudication calls, their associated token holds, and two extra attempts still available. Exactly one claim-verification request reaches the injected transport. SAE records the deadline source and reported usage, marks the claim `NOT_VERIFIABLE` with `COGNITIVE_BUDGET_EXHAUSTED`, records failed verification, and skips retry, fallback and adjudication. There is no locked finding. Readiness is `HUMAN_REVIEW_REQUIRED` and publication is `REPORT_WITHHELD`. The stage-limited case still runs synthesis under its independent stage cap and the remaining run time.

## What this establishes

Calls and tokens remain protected for independent review, while both elapsed clocks keep running. A completed domain plan and sufficient call and token headroom can therefore coexist with an unusably short review window. Simulation demonstrates the behavior and fail-closed result. It supplies no live latency or estimate of how often the condition occurs.

## Regression after dispute time protection

The historical measurements above predate the dispute reserve. The current Landing test repeats both five-second cases and stops before claim verification transport with `COGNITIVE_PROTECTED_HEADROOM`. The stage-limited case uses the corrected 1,185-second verification cap and has 159 seconds left on the run clock. Both cases retain the earlier evidence, leave the claim unresolved, and withhold publication.

Injected-clock tests exercise cutoffs for the run, domain and verification clocks, and an adjudication clock that continues across intervening work. They verify that repair and discretionary recovery leave time for the remaining dispute steps and later primary checks, that skipped steps release time before synthesis, and that the final adjudication respects its hard stage deadline. [Reviewed budget rules](sae-reviewed-budget-plan.md#3-enforce-the-approved-limits)
