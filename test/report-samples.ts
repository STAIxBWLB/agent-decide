// Fixed sample values for the human-report goldens (#14 T4). Ids, counts and metrics only.
export const NOW = Date.parse("2026-11-28T12:00:00Z");
export const ask = { id: "0f3a9c2e5b7d4e1f8a6b2c9d0e1f2a3b", questionId: "ahub.triage.v1", choice: "implement", probabilities: { review: 0.2, implement: 0.7, plan: 0.1 },
  margin: 0.5, abstain: false, reason: "ok", calibration: { fittedAt: "2026-11-25T12:00:00Z" }, decider: { provider: "local", model: "qwen3-8b", version: "2026-11", latencyMs: 312 } };
export const abstained = { ...ask, choice: null, abstain: true, reason: "low_margin", probabilities: { implement: 0.45, plan: 0.45, review: 0.1 }, margin: 0, calibration: undefined } as const;
const metrics = { accuracy: 0.8125, coverage: 0.9, macroF1: 0.79, ece: 0.071, brier: 0.29 };
export const evaluation = { questionId: "ahub.triage.v1", provider: "local", model: "qwen3-8b", version: "2026-11", n: 40, answered: 32, skipped: 2, ...metrics,
  abstained: { low_margin: 4, http: 2 }, latencyMs: { p50: 310, p95: 820 },
  slices: { ko: { n: 20, answered: 16, ...metrics }, "a-rather-long-slice-tag-name-for-clipping": { n: 4, answered: 4, ...metrics, accuracy: 1 } },
  flip: { n: 38, bothAnswered: 30, agreed: 27, agreement: 0.7105 } };
export const compare = { n: 40, bothCorrect: 25, aOnly: 3, bOnly: 6, bothWrong: 6, accuracyA: 0.7, accuracyB: 0.775, diff: 0.075, mcnemarP: 0.507812, agreement: 0.85,
  bootstrap: { seed: 1, resamples: 2000, lo: -0.05, hi: 0.2 }, slices: { ko: { n: 20, accuracyA: 0.7, accuracyB: 0.8, diff: 0.1 } } };
const paired = { n: 5, accuracyA: 0.4, accuracyB: 0.4, diff: 0 };
const fallback = { total: 5, excluded: 0, eligible: 5, missingOptionSets: 2, candidateAnswered: 3, candidateAbstained: { low_margin: 1, timeout: 1 },
  bothAbstained: 1, baselineCorrect: 2, composedCorrect: 3, gains: 2, losses: 1, candidateCoverage: 0.6, composedCoverage: 0.8, netCorrectFraction: 0.2 };
export const compareFallback = { ...paired, bothCorrect: 0, aOnly: 2, bOnly: 2, bothWrong: 1, agreement: 0, mcnemarP: 1,
  bootstrap: { seed: 1, resamples: 2000, lo: -0.8, hi: 0.8 }, slices: { ko: paired },
  fallbackToA: { ...fallback, total: 6, excluded: 1, slices: { ko: fallback } } };
const split = (a: number) => ({ n: 54, accuracy: a, coverage: 0.9, selectiveAccuracy: 0.88, ece: 0.05, brier: 0.3 });
export const fit = { questionId: "ahub.triage.v1", provider: "local", model: "qwen3-8b", n: 200, temperature: 1.578, minMargin: 0.485 as number | null, targetAccuracy: 0.9,
  metrics: { raw: split(0.796), calibrated: split(0.81) } };
export const route = { id: "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d", policyId: "chat", alias: "fast", effort: "low", reason: "ok", fallbackApplied: false, rules: ["pii"] };
export const providers = [
  { name: "local", kind: "systemone", model: "qwen3-8b", onPrem: true, endpoint: "http://127.0.0.1:8080", default: true },
  { name: "cloud", kind: "logits", model: "gpt-4.1-mini-2025-04-14", onPrem: false, endpoint: "https://api.example.com/v1/some/very/long/path/that/needs/shortening/chat/completions", default: false },
];
export const checkedProviders = [
  { ...providers[0]!, check: { ok: true, reason: "ok", latencyMs: 118 } },
  { ...providers[1]!, check: { ok: false, reason: "http", latencyMs: 40, error: "provider cloud: HTTP 401; check the endpoint, model name and key file, then run adec providers --check" } },
];
export const models = [
  { name: "local", kind: "systemone", model: "qwen3-8b", version: "2026-11", sha256: "ab".repeat(32), adapterSha256: "cd".repeat(32), onPrem: true, default: true,
    fits: [{ questionId: "ahub.triage.v1", status: "fitted" as const, fittedAt: "2026-11-25T12:00:00Z", temperature: 1.578, minMargin: 0.485 },
      { questionId: "ahub.review.v1", status: "stale" as const, fittedAt: "2026-10-01T12:00:00Z", temperature: 1.2, minMargin: null }] },
  { name: "cloud", kind: "logits", model: "gpt-4.1-mini-2025-04-14", onPrem: false, default: false, fits: [] },
];
export const shadow = {
  questions: [{ questionId: "ahub.triage.v1", decisions: 120, abstained: { low_margin: 9, http: 1 }, labelled: 80, compared: 60, agreement: 0.85,
    lastAnsweredAt: "2026-11-28T09:00:00.000Z", lastFailure: { at: "2026-11-20T12:00:00.000Z", reason: "http", httpCause: "status_503" as const } }],
  policies: [{ policyId: "chat", routes: 300, byReason: { ok: 280, fallback: 20 }, fallbackApplied: 20, pinned: 140, labelled: 60, outcomes: { completed: 55, failed: 5 },
    lastAnsweredAt: "2026-11-26T12:00:00.000Z", lastFailure: { at: "2026-11-28T10:00:00.000Z", reason: "http", httpCause: "no_response" as const } }],
};
