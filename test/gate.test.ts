import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT, main } from "../src/cli.ts";
import { parseGateFile, shadowGate, UsageError } from "../src/index.ts";
import { tempDir } from "./fakes.ts";

const fixture = join(import.meta.dir, "fixtures", "gate");
const raw = JSON.parse(readFileSync(join(fixture, "gate.json"), "utf8"));
const since = new Date("2026-12-05");

function home() {
  const dir = tempDir(), shadow = join(dir, "shadow"), config = join(dir, "gate.json"), log = join(shadow, "2026-12.jsonl");
  mkdirSync(shadow);
  copyFileSync(join(fixture, "gate.json"), config);
  copyFileSync(join(fixture, "2026-12.jsonl"), log);
  return { dir, shadow, config, log };
}

test("#47 AC2: gate measures passes, failures, missing evidence and the UTC cutoff", async () => {
  const { shadow } = home();
  const gate = parseGateFile(raw);
  const result = await shadowGate(shadow, gate, since);
  const q = Object.fromEntries(result.questions.map(row => [row.questionId, row]));
  const p = Object.fromEntries(result.policies.map(row => [row.policyId, row]));
  expect(q.pass!.criteria).toMatchObject([
    { value: 4, threshold: 2, status: "pass" },
    { value: 0.25, threshold: 0.25, status: "pass" },
    { value: 12, threshold: 20, status: "pass" },
    { value: 0, threshold: 0.05, status: "pass" },
  ]);
  expect(q.pass!.differsFromCurrent).toMatchObject({ changed: 1, baseline: 0, changedCount: 2, baselineCount: 2, value: 1, comparison: ">", status: "pass" });
  expect(q.fail!.criteria).toMatchObject([
    { status: "pass" }, { value: 1 / 3, status: "fail" }, { value: 40, status: "fail" }, { value: 0.5, status: "fail" },
  ]);
  expect(q.fail!.differsFromCurrent).toMatchObject({ changed: 0, baseline: 1, value: -1, status: "fail" });
  expect(q.empty!.criteria).toMatchObject([{ value: 0, status: "fail" },
    ...Array.from({ length: 3 }, () => ({ value: null, status: "insufficient" }))]);
  expect(q.empty!.differsFromCurrent.status).toBe("insufficient");
  expect(q.partial!.criteria[3]).toMatchObject({ value: null, status: "insufficient" });
  expect(q.partial!.differsFromCurrent.status).toBe("insufficient");

  expect(p.pass!.criteria).toMatchObject([{ value: 2, status: "pass" }, { value: 10, status: "pass" }]);
  expect(p.pass!.differsFromCurrent).toMatchObject({ changed: 1, baseline: 0, value: 1, comparison: ">", status: "pass" });
  expect(p.tie!.differsFromCurrent).toMatchObject({ changed: 1, baseline: 1, value: 0, comparison: ">", status: "fail" });
  expect(p.fail!.criteria[1]).toMatchObject({ value: 40, status: "fail" });
  expect(p.fail!.differsFromCurrent).toMatchObject({ changed: 0, baseline: 1, value: -1, status: "fail" });
  expect(p.fail!.worseOutcomes).toEqual({ changed: 1, baseline: 0 });
  expect(p.empty!.criteria).toMatchObject([{ value: 0, status: "fail" }, { value: null, status: "insufficient" }]);
  expect(p.empty!.differsFromCurrent.status).toBe("insufficient");
  expect(p.partial!.criteria[1]).toMatchObject({ value: null, status: "insufficient" });
  expect(p.partial!.differsFromCurrent).toMatchObject({ changed: 1, baseline: null, value: null, status: "insufficient" });

  expect(p.sparse!.criteria[0]).toMatchObject({ value: 1, threshold: 2, status: "fail" });
  expect(p.sparse!.differsFromCurrent).toMatchObject({ changed: 0, baseline: null, value: null, status: "insufficient" });
  expect(p.sparse!.worseOutcomes).toEqual({ changed: 1, baseline: null });
  const underMinimum = await shadowGate(shadow, { policies: { pass: { ...gate.policies.pass!, minLabelled: 3 } } }, since);
  expect(underMinimum.policies[0]?.differsFromCurrent).toMatchObject({ changed: 1, baseline: 0, value: null, status: "insufficient" });

  const all = await shadowGate(shadow, gate);
  const oldRows = all.questions.find(row => row.questionId === "pass")!;
  expect(oldRows.criteria.slice(0, 3)).toMatchObject([{ value: 5 }, { status: "fail" }, { value: 99, status: "fail" }]);
});

test("gate validation names allowed fields and checks thresholds and outcome words", () => {
  expect(() => parseGateFile({ extra: 1 })).toThrow(/allowed fields are questions, policies/);
  expect(() => parseGateFile({ questions: { q: { ...raw.questions.pass, extra: 1 } } })).toThrow(/allowed fields are minLabelled/);
  expect(() => parseGateFile({ questions: { q: { ...raw.questions.pass, minLabelled: 2.5 } } })).toThrow(UsageError);
  expect(() => parseGateFile({ policies: { p: { ...raw.policies.pass, betterOutcomes: ["bad"] } } })).toThrow(UsageError);
  expect(() => parseGateFile({ policies: { p: { ...raw.policies.pass, worseOutcomes: ["completed"] } } })).toThrow(UsageError);
});

test("#47 AC3: CLI, library and MCP return identical gate results and leave the home untouched", async () => {
  const fixture = home();
  const before = readdirSync(fixture.dir, { recursive: true }).sort();
  const log = readFileSync(fixture.log, "utf8");
  const expected = await shadowGate(fixture.shadow, raw, since);
  const out: string[] = [], err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { ADEC_HOME: fixture.dir } };
  const args = ["shadow", "gate", "--gate", fixture.config];
  expect(await main([...args, "--since", "2026-12-05", "--json"], io)).toBe(EXIT.ok);
  expect(JSON.parse(out[0]!)).toEqual(expected);
  expect(await main([...args, "--since", "2026-02-30"], io)).toBe(EXIT.usage);
  expect(err.at(-1)).toContain("valid UTC date");

  const calls = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "gate-test", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "adec_shadow_gate", arguments: { gate: raw, since: "2026-12-05" } } },
  ];
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "bin", "adec.js"), "mcp"], {
    env: io.env, stdin: new Blob([calls.map(call => JSON.stringify(call)).join("\n") + "\n"]), stdout: "pipe", stderr: "pipe",
  });
  const response = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const reply = response.trim().split("\n").map(line => JSON.parse(line)).find(message => message.id === 2);
  expect(JSON.parse(reply.result.content[0].text)).toEqual(expected);
  expect(readdirSync(fixture.dir, { recursive: true }).sort()).toEqual(before);
  expect(readFileSync(fixture.log, "utf8")).toBe(log);
});
