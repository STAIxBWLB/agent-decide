import { expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT, main } from "../src/cli.ts";
import { compareRows, parseResultRows, type EvalRowResult } from "../src/eval.ts";
import { UsageError } from "../src/contract.ts";
import { tempDir } from "./fakes.ts";

function row(n: number, correct: boolean, tags = ["ko"]): Extract<EvalRowResult, { skipped: false }> {
  const choice = correct ? "yes" : "no";
  return { v: 1, n, id: `row-${n}`, rowSha256: n.toString(16).padStart(64, "0"), label: "yes", tags,
    skipped: false, choice, abstain: false, reason: "ok", margin: 1, top: choice,
    probabilities: { yes: Number(correct), no: Number(!correct) }, latencyMs: 1 };
}
const a = Array.from({ length: 8 }, (_, n) => row(n, n < 2));
const b = Array.from({ length: 8 }, (_, n) => row(n, n === 0 || (n >= 2 && n <= 5)));

const fallback = { seed: 123, resamples: 17, fallbackToA: true };
function abstain(n: number, reason: "low_margin" | "timeout" | "off_prem"): EvalRowResult {
  const result = { ...row(n, false), choice: null, abstain: true, reason };
  if (reason === "low_margin") return { ...result, probabilities: { yes: 0.49, no: 0.51 }, margin: 0.02 };
  return { ...result, probabilities: {}, margin: 0, top: null };
}
function skip(n: number): EvalRowResult {
  const { v, id, rowSha256, label } = row(n, true);
  return { v, n, id, rowSha256, label, tags: ["omitted"], skipped: true };
}

test("#89: the fallback summary measures B decisions with A retained on abstention, apart from A vs B", async () => {
  const x = [row(0, false, ["ko", "rare"]), row(1, true), row(2, true), abstain(3, "timeout"), abstain(4, "off_prem"), row(5, false, ["omitted"])];
  const y = [row(0, true, ["rare", "ko"]), row(1, false), abstain(2, "low_margin"), abstain(3, "timeout"), row(4, true), skip(5)];
  const { fallbackToA: summary, ...standalone } = await compareRows(x, y, fallback);
  expect(standalone).toEqual(await compareRows(x, y, { seed: 123, resamples: 17 }));
  expect(standalone.diff).toBe(0);
  const metrics = { eligible: 5, missingOptionSets: 2, candidateAnswered: 3, candidateAbstained: { low_margin: 1, timeout: 1 },
    bothAbstained: 1, baselineCorrect: 2, composedCorrect: 3, gains: 2, losses: 1,
    candidateCoverage: 3 / 5, composedCoverage: 4 / 5, netCorrectFraction: 1 / 5 };
  expect(summary).toMatchObject({ total: 6, excluded: 1, ...metrics });
  expect(summary!.slices.ko).toEqual({ total: 5, excluded: 0, ...metrics });
  expect(summary!.slices.rare).toMatchObject({ eligible: 1, gains: 1, losses: 0, netCorrectFraction: 1 });
  expect(summary!.slices.omitted).toMatchObject({ total: 1, excluded: 1, eligible: 0, netCorrectFraction: null });
  for (const s of [summary!, ...Object.values(summary!.slices)]) {
    expect(s.gains - s.losses).toBe(s.composedCorrect - s.baselineCorrect);
  }
});

test("#89: distinguish no eligible rows, no B answers, and covered errors", async () => {
  const skipped = await compareRows([skip(0), skip(1)], [skip(0), row(1, false, ["omitted"])], fallback);
  expect(skipped.fallbackToA).toMatchObject({ total: 2, excluded: 2, eligible: 0, missingOptionSets: 0,
    candidateCoverage: null, composedCoverage: null, netCorrectFraction: null });
  const deferred = await compareRows([row(0, true), row(1, false)], [abstain(0, "low_margin"), abstain(1, "off_prem")], fallback);
  expect(deferred.fallbackToA).toMatchObject({ candidateAnswered: 0, candidateAbstained: { low_margin: 1, off_prem: 1 },
    candidateCoverage: 0, composedCoverage: 1, composedCorrect: 1, gains: 0, losses: 0, netCorrectFraction: 0 });
  const repeated = [row(0, false), { ...row(0, false), n: 1 }];
  expect((await compareRows(repeated, repeated, fallback)).fallbackToA).toMatchObject({
    eligible: 2, candidateCoverage: 1, composedCoverage: 1, composedCorrect: 0, netCorrectFraction: 0 });
});

test("#89: validate identities before exclusions and compare available options only on request", async () => {
  const x = row(0, true), y = { ...x, probabilities: { yes: 1, other: 0 } };
  const original = await compareRows([x], [y], { seed: 123, resamples: 17 });
  expect(original).not.toHaveProperty("fallbackToA");
  expect(await compareRows([x], [y], { ...fallback, fallbackToA: false })).toEqual(original);
  await expect(compareRows([x], [y], fallback)).rejects.toThrow(UsageError);
  const reversed = { ...x, probabilities: { no: 0, yes: 1 } };
  expect((await compareRows([x], [reversed], fallback)).fallbackToA!.missingOptionSets).toBe(0);
  for (const patch of [{ id: "shifted" }, { rowSha256: "f".repeat(64) }, { tags: [] }, { tags: ["omitted", "omitted"] }]) {
    await expect(compareRows([skip(0)], [{ ...skip(0), ...patch }], fallback)).rejects.toThrow(UsageError);
  }
});

test("#89: eval compare --fallback-to-a matches the library offline and rejects incompatible rows", async () => {
  const home = tempDir(), left = join(home, "a"), right = join(home, "b");
  const x = row(0, true), y = abstain(0, "timeout");
  writeFileSync(left, JSON.stringify(x));
  writeFileSync(right, JSON.stringify(y));
  const out: string[] = [], err: string[] = [];
  const io = { env: { ADEC_HOME: home }, out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
  const args = ["eval", "compare", left, right, "--seed", "123", "--resamples", "17", "--json"];
  expect(await main(args, io)).toBe(EXIT.ok);
  expect(JSON.parse(out[0]!)).not.toHaveProperty("fallbackToA");
  args.push("--fallback-to-a");
  expect(await main(args, io)).toBe(EXIT.ok);
  expect(JSON.parse(out[1]!)).toEqual(await compareRows([x], [y], fallback));
  expect(out[1]!).not.toContain(x.rowSha256);
  writeFileSync(right, JSON.stringify({ ...x, probabilities: { yes: 1, other: 0 } }));
  expect(await main(args, io)).toBe(EXIT.usage);
  expect(out).toHaveLength(2);
  expect(readdirSync(home).sort()).toEqual(["a", "b"]);
});

test("AC4: paired counts, abstentions-as-wrong, accuracies, exact McNemar and slices", async () => {
  const r = await compareRows(a, b, { seed: 123 });
  expect(r).toMatchObject({ n: 8, bothCorrect: 1, aOnly: 1, bOnly: 4, bothWrong: 2,
    accuracyA: 2 / 8, accuracyB: 5 / 8, diff: 3 / 8, mcnemarP: 0.375, agreement: 3 / 8 });
  expect(r.slices.ko).toEqual({ n: 8, accuracyA: 2 / 8, accuracyB: 5 / 8, diff: 3 / 8 });
  expect(r.bootstrap.resamples).toBe(2000);
  const abstention: EvalRowResult = { ...row(0, true), skipped: false, choice: null, abstain: true, reason: "low_margin" };
  expect(await compareRows([abstention], [row(0, true)], { seed: 1 })).toMatchObject({ aOnly: 0, bOnly: 1, accuracyA: 0, agreement: 0, mcnemarP: 1 });
  expect(await compareRows([row(0, true)], [row(0, true)], { seed: 1 })).toMatchObject({ mcnemarP: 1, diff: 0 });
});

test("AC4: seeded paired bootstrap is repeatable and another seed changes the interval", async () => {
  const first = await compareRows(a, b, { seed: 123, resamples: 17 });
  expect((await compareRows(a, b, { seed: 123, resamples: 17 })).bootstrap).toEqual(first.bootstrap);
  const second = await compareRows(a, b, { seed: 99, resamples: 17 });
  expect([first.bootstrap.lo, first.bootstrap.hi]).not.toEqual([second.bootstrap.lo, second.bootstrap.hi]);
  // Golden interval binds the documented PRNG, paired sampling and nearest-rank percentile convention.
  expect(first.bootstrap).toEqual({ seed: 123, resamples: 17, lo: 0, hi: 0.625 });
});

test("AC4: reject identity mismatches and malformed or content-bearing row results", async () => {
  for (const patch of [{ n: 2 }, { rowSha256: "f".repeat(64) }, { id: "different" }, { label: "no" }, { tags: [] }]) {
    await expect(compareRows(a, [{ ...b[0]!, ...patch }, ...b.slice(1)], { seed: 1 })).rejects.toThrow(UsageError);
  }
  await expect(compareRows(a, b.slice(1), { seed: 1 })).rejects.toThrow(UsageError);
  for (const patch of [{ state: "SENTINEL" }, { probabilities: { yes: 2, no: -1 } }, { reason: "SENTINEL" }, { top: "other" }, { margin: 0.1 }, { latencyMs: -1 }, { skipped: true }]) {
    const raw = { ...a[0]!, ...patch };
    expect(() => parseResultRows(JSON.stringify(raw))).toThrow(UsageError);
    await expect(compareRows([raw as EvalRowResult], [b[0]!], { seed: 1 })).rejects.toThrow(UsageError);
  }
});

test("compare excludes pairs skipped on either side, preserves empty/null metrics and validates options", async () => {
  const skipped: EvalRowResult = { v: 1, n: 0, id: "row-0", rowSha256: "0".repeat(64), label: "yes", tags: ["ko"], skipped: true };
  const r = await compareRows([skipped], [row(0, true)], { seed: 0 });
  expect(r).toMatchObject({ n: 0, accuracyA: null, accuracyB: null, diff: null, agreement: null, mcnemarP: 1, bootstrap: { lo: null, hi: null }, slices: {} });
  for (const options of [{}, { seed: -1 }, { seed: 0.1 }, { seed: 4294967296 }, { seed: NaN }, { seed: 1, resamples: 0 }, { seed: 1, resamples: null }, { seed: 1, extra: true }, null]) {
    await expect(compareRows(a, b, options as never)).rejects.toThrow(UsageError);
  }
});

// #73 T1: the behaviour before the paired comparison outcome exists. The comments mark what #73 AC1 has to change.
test("#73 control: today's comparison counts a repeated case twice and refuses, without an abstention, what it cannot pair", async () => {
  const of = (x: EvalRowResult[], y: EvalRowResult[]) => compareRows(x, y, { seed: 1, resamples: 10 });
  expect((await of([row(0, true), row(1, true)], [row(0, true), row(1, true)])).n).toBe(2);
  // One case (same id and input hash) under two row numbers is counted twice; AC1 wants it once.
  const repeated = { ...row(0, true), n: 1 };
  expect(await of([row(0, true), repeated], [row(0, true), repeated])).toMatchObject({ n: 2, bothCorrect: 2 });
  // A lost attempt ends the whole comparison as an error, not as an outcome with a reason.
  await expect(of([row(0, true), row(1, true)], [row(0, true)])).rejects.toThrow("row count mismatch");
  // A skipped attempt leaves the denominator, and the result does not say how many did.
  const lost: EvalRowResult = { v: 1, n: 1, id: "row-1", rowSha256: row(1, true).rowSha256, label: "yes", tags: ["ko"], skipped: true };
  const partial = await of([row(0, true), row(1, true)], [row(0, true), lost]);
  expect(partial.n).toBe(1);
  expect(Object.keys(partial)).not.toContain("skipped");
  // Row results have no place for tokens or a budget, so neither can be missing yet.
  for (const extra of [{ tokens: 10 }, { budget: 10 }]) await expect(of([{ ...row(0, true), ...extra } as EvalRowResult], [row(0, true)])).rejects.toThrow("1 unknown field");
  // Latency is in the rows but not in the comparison.
  expect(await of([{ ...row(0, true), latencyMs: 100 }], [row(0, true)])).toEqual(await of([row(0, true)], [row(0, true)]));
});
