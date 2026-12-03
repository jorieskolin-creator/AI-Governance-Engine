// Execution completes each claim's dispute path before starting the next claim.
export const CLAIM_REVIEW_STEPS = Object.freeze({
  PRIMARY: Object.freeze({ stage: "VERIFICATION", elapsedMs: 15_000 }),
  RESCAN: Object.freeze({ stage: "DOMAIN_ASSESSMENT", elapsedMs: 20_000 }),
  RECHECK: Object.freeze({ stage: "VERIFICATION", elapsedMs: 15_000 }),
  ADJUDICATION: Object.freeze({ stage: "ADJUDICATION", elapsedMs: 20_000 })
});

const finishByStep = {};
const finishByStage = {};
let claimTimeMs = 0;
for (const [step, { stage, elapsedMs }] of Object.entries(CLAIM_REVIEW_STEPS)) {
  claimTimeMs += elapsedMs;
  finishByStep[step] = claimTimeMs;
  finishByStage[stage] = claimTimeMs;
}

export function remainingClaimReviewTime(claims, through = null) {
  const releasedMs = through === null ? 0 : finishByStep[through];
  const byStage = Object.fromEntries(Object.entries(finishByStage).map(([stage, finishMs]) =>
    [stage, Math.max(0, (claims - 1) * claimTimeMs + finishMs - releasedMs)]));
  return { runMs: claims * claimTimeMs - releasedMs, byStage };
}
