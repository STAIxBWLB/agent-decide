import { expect, test } from "bun:test";
import { parsePlacementRequest, proposePlacement } from "../src/placement.ts";

function request(overrides: Record<string, unknown> = {}) {
  return {
    tool: "claude", repoId: "agent-decide", pii: false, private: false,
    policy: { policyId: "work", candidates: [
      { account: "sub-a", tool: "claude", alias: "model-1.2", effort: "medium", contextPolicy: "compact", onPrem: false, allow: ["agent-decide"] },
      { account: "sub-b", tool: "claude", alias: "model-1.2", effort: "high", contextPolicy: "large", onPrem: false, allow: ["agent-decide"] },
    ] },
    ledger: { at: "2026-12-06T00:00:00Z", medianSessionFraction: 0.1, accounts: [
      { label: "sub-a", tool: "claude", usedFraction: 0.7, elapsedFraction: 0.5, resetAt: "2026-12-10T00:00:00Z" },
      { label: "sub-b", tool: "claude", usedFraction: 0.15, elapsedFraction: 0.5, resetAt: "2026-12-10T00:00:00Z" },
    ] },
    ...overrides,
  };
}

test("AC2: selects the allowed account with the lowest pace", () => {
  const result = proposePlacement(request());
  expect(result.account).toBe("sub-b");
  expect(result.pace).toBe(0.3);
  expect(result.abstain).toBe(false);
  expect(result.rules).toContain("pace_lowest");
});

test("AC2: default-deny allow excludes an account and reports the rule", () => {
  const raw = request();
  const p = raw.policy as { candidates: Array<Record<string, unknown>> };
  p.candidates[1] = { ...p.candidates[1], allow: ["some-other-repo"] };
  const result = proposePlacement(raw);
  expect(result.account).toBe("sub-a");
  expect(result.rules).toContain("allow_denied");
  expect(result.reason).toContain("allow rule");
});

test("AC1: PII only proposes an on-prem candidate", () => {
  const raw = request({ pii: true });
  const p = raw.policy as { candidates: Array<Record<string, unknown>> };
  p.candidates[0] = { ...p.candidates[0], onPrem: true };
  const result = proposePlacement(raw);
  expect(result.account).toBe("sub-a");
  expect(result.rules).toContain("pii_on_prem");
});

test("abstains for unknown usage data and expired windows", () => {
  const raw = request();
  const ledger = raw.ledger as { accounts: Array<Record<string, unknown>> };
  ledger.accounts = [
    { ...ledger.accounts[0], usedFraction: null },
    { ...ledger.accounts[1], resetAt: "2026-12-01T00:00:00Z" },
  ];
  const result = proposePlacement(raw);
  expect(result.abstain).toBe(true);
  expect(result.account).toBeNull();
  expect(result.rules).toContain("missing_metric");
  expect(result.rules).toContain("reset_passed");
});

test("excludes exhausted credits and insufficient remaining window", () => {
  const raw = request();
  const ledger = raw.ledger as { accounts: Array<Record<string, unknown>> };
  ledger.accounts[0] = { ...ledger.accounts[0], credits: { remaining: 0, monthlyCap: 10, spentThisMonth: 10 } };
  ledger.accounts[1] = { ...ledger.accounts[1], usedFraction: 0.95, credits: { remaining: 1, monthlyCap: 10, spentThisMonth: 2 } };
  const result = proposePlacement(raw);
  expect(result.abstain).toBe(true);
  expect(result.rules).toContain("credits_exhausted");
  expect(result.rules).toContain("session_headroom");
});

test("excludes a fully used window without requiring a median", () => {
  const raw = request();
  const ledger = raw.ledger as { medianSessionFraction?: number; accounts: Array<Record<string, unknown>> };
  delete ledger.medianSessionFraction;
  ledger.accounts = ledger.accounts.map(a => ({ ...a, usedFraction: 1 }));
  const result = proposePlacement(raw);
  expect(result.abstain).toBe(true);
  expect(result.rules).toContain("window_exhausted");
});

test("parser rejects unsafe identifiers, moving aliases, and revalidates public input", () => {
  expect(() => parsePlacementRequest({ ...request(), repoId: "/tmp/secret" })).toThrow();
  const raw = request();
  const p = raw.policy as { candidates: Array<Record<string, unknown>> };
  p.candidates[0] = { ...p.candidates[0], alias: "model-latest" };
  expect(() => proposePlacement(raw)).toThrow();
});

test("missing median disables only the session headroom rule", () => {
  const raw = request();
  const ledger = raw.ledger as Record<string, unknown>;
  delete ledger.medianSessionFraction;
  const result = proposePlacement(raw);
  expect(result.abstain).toBe(false);
  expect(result.rules).toContain("median_unavailable");
});
