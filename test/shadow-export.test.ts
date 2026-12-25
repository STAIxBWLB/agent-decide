import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, EXIT } from "../src/cli.ts";
import { decide, exportShadow, SHADOW_EXPORT_SCHEMA, shadowDir } from "../src/index.ts";
import { labelOutcome } from "../src/shadow.ts";
import { fakeServer, provider, question, systemOneAnswer, tempDir } from "./fakes.ts";

const id = (n: number) => n.toString(16).padStart(32, "0");
const at = "2026-11-30T23:59:59.000Z";
const legacy = {
  v: 1, kind: "decision", id: id(1), at, questionId: "test", optionCount: 2, options: ["a", "b"],
  choice: "a", margin: 0.8, abstain: false, reason: "ok", provider: "fake", model: "fake-1", latencyMs: 2,
  stateSha256: "a".repeat(64),
};
const route = {
  v: 1, kind: "route", id: id(2), at: "2026-12-01T00:00:00.000Z", policyId: "chat", alias: "model-1", effort: "low",
  reason: "single", rules: ["single"], fallbackApplied: false, pinned: false, contextTokens: 4, pii: true,
  margin: 0.8, evidenceSha256: "b".repeat(64),
};
const note = (n: number) => ({ v: 1, kind: "outcome", id: id(n), at: route.at, label: "accepted" });
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row) + "\n").join("");
const cliIo = (home: string, out: string[], errors: string[] = []) => ({ env: { ADEC_HOME: home }, out: (line: string) => out.push(line), err: (line: string) => errors.push(line) });

test("#55: export resumes across months, counts torn tails and strips foreign content", async () => {
  const home = tempDir(), dir = shadowDir(home);
  mkdirSync(dir);
  const november = join(dir, "2026-11.jsonl"), december = join(dir, "2026-12.jsonl");
  const secret = "PRIVATE PROMPT CANARY";
  writeFileSync(november, jsonl({ ...legacy, state: secret, instructions: secret }));
  writeFileSync(december, jsonl(route) + '{"torn":');
  const before = readdirSync(dir).sort();
  const output: string[] = [];
  const run = async (cursor?: string) => {
    output.length = 0;
    expect(await main(["shadow", "export", "--format", "jsonl", ...(cursor === undefined ? [] : ["--cursor", cursor])], cliIo(home, output))).toBe(EXIT.ok);
    expect(output.join("")).not.toContain(secret);
    const records = output.map(line => JSON.parse(line));
    return { rows: records.slice(0, -1), trailer: records.at(-1) };
  };
  const first = await run();
  expect(first.rows).toEqual([{ ...legacy, pii: null }, route]);
  expect(first.trailer).toMatchObject({ type: "trailer", schema: SHADOW_EXPORT_SCHEMA, exported: 2, incomplete: true, tornLines: 1 });
  expect(readdirSync(dir).sort()).toEqual(before);

  // A late append to an older month still arrives, and a torn tail can finish without losing its offset.
  appendFileSync(november, jsonl(note(3)));
  appendFileSync(december, "true}\n" + jsonl({ ...note(2), pii: true }));
  writeFileSync(join(dir, "2027-01.jsonl"), jsonl(note(4)));
  const second = await run(first.trailer.nextCursor);
  expect(second.rows.map(row => [row.id, row.pii])).toEqual([[id(3), null], [id(2), true], [id(4), null]]);
  expect(second.trailer).toMatchObject({ exported: 3, incomplete: true });
  const third = await run(second.trailer.nextCursor);
  expect(third.rows).toEqual([]);
  expect(third.trailer).toMatchObject({ exported: 0, incomplete: false, tornLines: 0 });
  expect(await main(["shadow", "export", "--format", "jsonl", "--cursor", "../bad"], cliIo(home, []))).toBe(EXIT.usage);
});

test("#55: new decision and linked outcome rows carry explicit PII flags", async () => {
  const home = tempDir(), dir = shadowDir(home);
  const fake = fakeServer(() => systemOneAnswer({ implement: 0.9, review: 0.08, plan: 0.02 }));
  try {
    const d = await decide({ question, state: "sensitive canary", pii: true }, provider(fake.url, { onPrem: false }), { shadowDir: dir });
    await labelOutcome(dir, d.id, "implement");
    await decide({ question, state: "ordinary canary" }, provider(fake.url), { shadowDir: dir });
    const records = await Array.fromAsync(exportShadow(dir));
    expect(records.slice(0, -1)).toMatchObject([{ kind: "decision", pii: true }, { kind: "outcome", pii: true }, { kind: "decision", pii: false }]);
    expect(JSON.stringify(records)).not.toContain("canary");
    expect(fake.seen).toHaveLength(1);
  } finally { fake.stop(); }
});

test("#57: complete JSON rejected by the projection counts as invalid, not torn", async () => {
  const dir = shadowDir(tempDir());
  mkdirSync(dir);
  writeFileSync(join(dir, "2026-11.jsonl"), jsonl(legacy, { ...legacy, id: id(2), stateSha256: "secret canary" }));
  const records = await Array.fromAsync(exportShadow(dir));
  expect(records).toHaveLength(2);
  expect(records.at(-1)).toMatchObject({ type: "trailer", schema: SHADOW_EXPORT_SCHEMA, exported: 1, incomplete: true, tornLines: 0, invalidRows: 1 });
  expect(JSON.stringify(records)).not.toContain("secret canary");
});

test("#81: httpCause stays on disk and out of the v1 export", async () => {
  const dir = shadowDir(tempDir());
  mkdirSync(dir);
  writeFileSync(join(dir, "2026-12.jsonl"), jsonl({ ...legacy, choice: null, abstain: true, reason: "http", httpCause: "status_503" }, { ...route, reason: "http", httpCause: "no_response" }));
  const lines: unknown[] = [];
  for await (const line of exportShadow(dir)) lines.push(line);
  expect(lines.length).toBeGreaterThan(2);
  expect(JSON.stringify(lines)).not.toContain("httpCause");
});
