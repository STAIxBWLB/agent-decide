import { describe, expect, test } from "bun:test";
import {
  ROUTE_OUTCOME_SET_SCHEMA, calibrateRouteOutcomes, evaluateRouteOutcomes, parseRouteOutcomeSet,
  type RouteOutcomeRow,
} from "../src/route-outcome.ts";

const row = (id: string, margin: number | undefined, outcomeLabel: RouteOutcomeRow["outcomeLabel"], policyId = "route.main"): RouteOutcomeRow => ({
  id, policyId, alias: "model/large", ...(margin === undefined ? {} : { margin }),
  outcomeLabel, pii: false, tags: ["batch-1"],
});

describe("route outcome set", () => {
  test("parses bare JSONL rows with the published schema constant", () => {
    const rows = parseRouteOutcomeSet([
      JSON.stringify({ id: "a1", policyId: "route.main", alias: "model/large", effort: "high", margin: 0.8, outcomeLabel: "completed_first_pass", pii: false, tags: ["batch-1"] }),
      JSON.stringify({ id: "b2", policyId: "route.main", alias: "model/small", outcomeLabel: "failed", pii: true }),
      "",
    ].join("\n"));
    expect(ROUTE_OUTCOME_SET_SCHEMA).toBe("agent-decide.route-outcome-set/v1");
    expect(rows).toEqual([
      { id: "a1", policyId: "route.main", alias: "model/large", effort: "high", margin: 0.8, outcomeLabel: "completed_first_pass", pii: false, tags: ["batch-1"] },
      { id: "b2", policyId: "route.main", alias: "model/small", outcomeLabel: "failed", pii: true },
    ]);
  });

  test("rejects unknown fields, duplicate IDs, invalid labels and unsafe row data in errors", () => {
    const valid = { id: "secret-row", policyId: "route.main", alias: "model/large", outcomeLabel: "completed_first_pass", pii: false };
    expect(() => parseRouteOutcomeSet(JSON.stringify({ ...valid, prompt: "private prompt" }))).toThrow(/unknown field/);
    expect(() => parseRouteOutcomeSet(`${JSON.stringify(valid)}\n${JSON.stringify(valid)}`)).toThrow(/duplicate id/);
    expect(() => parseRouteOutcomeSet(JSON.stringify({ ...valid, outcomeLabel: "completed" }))).toThrow(/outcomeLabel/);
    try { parseRouteOutcomeSet(JSON.stringify({ ...valid, outcomeLabel: "secret prompt" })); } catch (error) {
      expect(String(error)).not.toContain("secret prompt");
      expect(String(error)).not.toContain("private prompt");
    }
  });

  test("validates margins, pii, and shared closed tags", () => {
    const base = { id: "a1", policyId: "route.main", alias: "model/large", outcomeLabel: "completed_first_pass", pii: false };
    for (const patch of [{ margin: -0.1 }, { margin: 1.1 }, { margin: Number.NaN }, { pii: "false" }, { tags: ["UPPER"] }]) {
      expect(() => parseRouteOutcomeSet(JSON.stringify({ ...base, ...patch }))).toThrow();
    }
  });
});

test("evaluation reports empirical first-pass accuracy and coverage for the selected policy", () => {
  const rows = [row("a", 0.2, "completed_first_pass"), row("b", 0.5, "completed_after_rework"), row("c", 0.9, "completed_first_pass", "route.other"), row("d", undefined, "failed")];
  expect(evaluateRouteOutcomes("route.main", rows)).toEqual({
    policyId: "route.main", n: 3, eligible: 3, completedFirstPass: 1, accuracy: 1 / 3, coverage: 1, minMargin: 0, status: "evaluated",
  });
  expect(evaluateRouteOutcomes("route.main", rows, { minMargin: 0.4, limit: 1 })).toMatchObject({ n: 1, eligible: 0, accuracy: null, coverage: 0, status: "insufficient" });
});

test("calibration uses only empirical margin cutoffs, keeps ties together, and marks unreachable targets", () => {
  const rows = [
    row("a", 0.1, "failed"), row("b", 0.5, "completed_first_pass"),
    row("c", 0.5, "failed"), row("d", 0.9, "completed_first_pass"), row("e", undefined, "completed_first_pass"),
  ];
  expect(calibrateRouteOutcomes("route.main", rows, 0.75)).toEqual({
    policyId: "route.main", n: 5, eligible: 1, targetAccuracy: 0.75, minMargin: 0.9,
    completedFirstPass: 1, accuracy: 1, coverage: 0.2, status: "calibrated",
  });
  expect(calibrateRouteOutcomes("route.main", rows, 1)).toMatchObject({ minMargin: 0.9, status: "calibrated" });
  expect(calibrateRouteOutcomes("route.main", [row("a", undefined, "failed")])).toMatchObject({ eligible: 0, minMargin: null, status: "insufficient" });
  expect(calibrateRouteOutcomes("route.main", [row("a", 0.2, "failed")], 0.9)).toMatchObject({ minMargin: null, status: "unreachable" });
});

test("eval and calibrate accept the content-free policy set without provider configuration", async () => {
  const { join } = await import("node:path");
  const { main, EXIT } = await import("../src/cli.ts");
  const { tempDir } = await import("./fakes.ts");
  const home = tempDir(), set = join(home, "routes.jsonl");
  const rows = [row("a", 0.2, "failed"), row("b", 0.7, "completed_first_pass")];
  await Bun.write(set, rows.map(item => JSON.stringify(item)).join("\n"));
  const output: string[] = [], errors: string[] = [];
  const io = { env: { ADEC_HOME: home }, out: (line: string) => output.push(line), err: (line: string) => errors.push(line) };
  const args = ["--policy", "route.main", "--set", set, "--json"];
  expect(await main(["eval", ...args], io)).toBe(EXIT.ok);
  expect(JSON.parse(output[0]!)).toMatchObject({ accuracy: 0.5, n: 2, eligible: 2 });
  expect(await main(["calibrate", ...args, "--target-accuracy", "1"], io)).toBe(EXIT.ok);
  expect(JSON.parse(output[1]!)).toMatchObject({ minMargin: 0.7, accuracy: 1, status: "calibrated" });
  expect(await main(["calibrate", ...args, "--confirm"], io)).toBe(EXIT.usage);
  expect(errors.at(-1)).toContain("--confirm");
});

test("#57: optional schema marker validates and stays present only if supplied", () => {
  const legacy = row("a", 0.5, "completed_first_pass");
  const marked = { ...legacy, schema: ROUTE_OUTCOME_SET_SCHEMA };
  expect(parseRouteOutcomeSet(JSON.stringify(legacy))).toEqual([legacy]);
  expect(parseRouteOutcomeSet(JSON.stringify(marked))).toEqual([marked]);
  for (const schema of ["unknown-schema-canary", null, 1, { value: ROUTE_OUTCOME_SET_SCHEMA }]) {
    expect(() => parseRouteOutcomeSet(JSON.stringify({ ...legacy, schema })))
      .toThrow(/^route outcome set line 1\.schema: use agent-decide\.route-outcome-set\/v1$/);
  }
});

test("#57: route-outcome field errors describe accepted formats without input values", () => {
  const valid = row("a", 0.5, "completed_first_pass");
  const refused = "REFUSED VALUE CANARY";
  const formats = {
    policyId: "1-50 characters of a-z, 0-9, '.', '_' or '-'",
    alias: "1-64 characters of a-z, 0-9, '.', '_', '/', ':' or '-'",
    effort: "1-16 characters of a-z, 0-9, '_' or '-'",
  };
  for (const [field, format] of Object.entries(formats)) {
    expect(() => parseRouteOutcomeSet(JSON.stringify({ ...valid, [field]: refused }))).toThrow(
      new Error(`route outcome set line 1.${field}: use ${format}, starting with a letter or digit`),
    );
  }
});
