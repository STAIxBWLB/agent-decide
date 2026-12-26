import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { registerConsoleConformance, inboxItemProblems, tableColumnProblems, verbFormProblems } from "@staix/agent-console/conformance";
import type { ConsolePlugin } from "@staix/agent-console/contract";
import { shadowGate } from "../src/index.ts";
import { createConsolePlugin } from "../src/ui/plugin.ts";
import { readRecords, shadowDir } from "../src/shadow.ts";
import { UsageError } from "../src/contract.ts";
import { tempDir } from "./fakes.ts";

const KEY = "SENTINEL-KEY-ui", STATE = "STATE-SENTINEL", INSTR = "INSTRUCTIONS-SENTINEL", DESC = "DESCRIPTION-SENTINEL";
const ID_D = "a".repeat(32), ID_R = "b".repeat(32), ID_DONE = "c".repeat(32);
const META = { identity: "access:person@example", node: "local", via: "console" as const };

/** A synthetic ADEC_HOME: one provider, one fit, a decision, a route and an already labelled decision. */
function home() {
  const dir = tempDir();
  const provenance = { sha256: "ab".repeat(32), adapterSha256: "cd".repeat(32) };
  writeFileSync(join(dir, "key.txt"), KEY);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ providers: { fake: { kind: "systemone", endpoint: "http://127.0.0.1:9", model: "fake-1.0", version: "2026-11", ...provenance, keyFile: join(dir, "key.txt"), onPrem: true } }, default: "fake" }));
  mkdirSync(join(dir, "calibration"));
  const m = { n: 30, accuracy: 0.8, coverage: 0.7, selectiveAccuracy: 0.92, ece: 0.04, brier: 0.12 };
  writeFileSync(join(dir, "calibration", "fits.jsonl"), JSON.stringify({ v: 1, questionId: "q.next", provider: "fake", kind: "systemone", model: "fake-1.0", version: "2026-11", ...provenance, endpointSha256: createHash("sha256").update("http://127.0.0.1:9").digest("hex"), method: "temperature", temperature: 1.2, minMargin: 0.3, targetAccuracy: 0.9, fittedAt: "2026-11-20T00:00:00.000Z", n: 100, setSha256: "1".repeat(64), metrics: { raw: m, calibrated: m } }) + "\n");
  mkdirSync(shadowDir(dir));
  const d = (id: string, at: string) => ({ v: 1, kind: "decision", id, at, questionId: "q.next", optionCount: 3, options: ["implement", "review", "plan"], choice: "implement", margin: 0.6, abstain: false, reason: "ok", provider: "fake", model: "fake-1.0", latencyMs: 5, stateSha256: "2".repeat(64) });
  const lines = [
    d(ID_DONE, "2026-11-28T00:00:00.000Z"),
    { v: 1, kind: "outcome", id: ID_DONE, at: "2026-11-28T00:01:00.000Z", label: "accepted" },
    d(ID_D, "2026-11-28T01:00:00.000Z"),
    { v: 1, kind: "route", id: ID_R, at: "2026-11-28T02:00:00.000Z", policyId: "test.chat", alias: "fast", effort: "low", reason: "ok", rules: [], fallbackApplied: false, pinned: false, margin: 0.4, contextTokens: 10, pii: false, evidenceSha256: "3".repeat(64) },
  ];
  writeFileSync(join(shadowDir(dir), "2026-11.jsonl"), lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  return dir;
}

const HOME = home();
const plugin = createConsolePlugin(HOME);
registerConsoleConformance(plugin as unknown as ConsolePlugin, { home: tempDir() });

const FEATURES = ["inbox.form", "inbox.result", "action.meta", "principal"];
const open = (dir = HOME, features: string[] | undefined = FEATURES) => createConsolePlugin(dir).open({ home: tempDir(), log: () => {}, ...(features ? { features } : {}) });

test("#83: the metric bars use the fit that the Models rows show, not a newer one that does not apply or a removed provider's", async () => {
  const dir = home(), file = join(dir, "calibration", "fits.jsonl"), fit = JSON.parse(readFileSync(file, "utf8"));
  const newer = { ...fit, model: "fake-2.0", fittedAt: "2026-11-21T00:00:00.000Z" }, orphan = { ...fit, provider: "gone" };
  writeFileSync(file, [fit, newer, orphan].map(f => JSON.stringify(f)).join("\n") + "\n");
  const models: any = await (await open(dir)).snapshot({ after: 0, panel: "models" });
  expect(models.models[0].fits[0]).toMatchObject({ status: "fitted", fittedAt: fit.fittedAt });
  expect(models.metrics.map((m: any) => [m.provider, m.fittedAt])).toEqual([["fake", fit.fittedAt]]);
});

test("AC1: Models and Shadow snapshots are content-free and fit the table bounds", async () => {
  const p = await open();
  const models: any = await p.snapshot({ after: 0, panel: "models" });
  expect(models.ok).toBe(true);
  expect(models.models[0]).toMatchObject({ name: "fake", model: "fake-1.0", version: "2026-11", default: true, fits: [{ questionId: "q.next", status: "fitted" }] });
  expect(models.models[0]).not.toHaveProperty("sha256");
  expect(models.models[0]).not.toHaveProperty("adapterSha256");
  expect(models.metrics[0]).toMatchObject({ ece: 0.04, brier: 0.12, selectiveAccuracy: 0.92, targetAccuracy: 0.9 });
  const shadow: any = await p.snapshot({ after: 0, panel: "shadow" });
  expect(shadow.questions[0]).toMatchObject({ questionId: "q.next", decisions: 2, labelled: 1, compared: 0, otherWithChoice: 1, agreement: null });
  expect(shadow.policies[0]).toMatchObject({ policyId: "test.chat", routes: 1 });
  expect(shadow.margins).toEqual([0.6, 0.6]);
  const all = JSON.stringify([models, shadow, await p.snapshot({ after: 0, panel: "inbox" })]);
  for (const s of [KEY, STATE, INSTR, DESC, "keyFile", "endpoint", "127.0.0.1"]) expect(all).not.toContain(s);
});

test("AC1: the panel module uses host.ui only: no inline style, script, HTML string or URL", () => {
  const js = readFileSync(join(import.meta.dir, "..", "src", "ui", "panel.js"), "utf8");
  for (const re of [/style/, /innerHTML|outerHTML|insertAdjacentHTML/, /https?:\/\//, /\beval\b|new Function/, /^\s*import\b/m, /document\./, /<[a-z]+[\s>]/i]) expect(re.test(js)).toBe(false);
  // The columns the panel declares pass the console's table check.
  const cols = [...js.matchAll(/columns: \[([\s\S]*?)\],\n/g)].map(m => Function(`return [${m[1]}]`)());
  expect(cols.length).toBe(4);
  for (const c of cols) expect(tableColumnProblems(c)).toEqual([]);
});

test("AC1: the panel renders through a fake host.ui for each panel", async () => {
  const calls: string[] = [];
  const node = (kind: string) => ({ nodeType: 1, kind });
  const ui = new Proxy({}, { get: (_, name: string) => (o: any) => { calls.push(name); if (name === "table") expect(tableColumnProblems(o.columns)).toEqual([]); return node(name); } });
  const dir = home();
  const gate = { questions: { "q.next": { minLabelled: 1, maxAbstainRate: 0, maxP95LatencyMs: 10 } } };
  writeFileSync(join(dir, "gate.json"), JSON.stringify(gate));
  const p = await open(dir);
  const mod: { default: (host: unknown) => { show(id: string, p: object): void } } = await import(join(import.meta.dir, "..", "src", "ui", "panel.js"));
  for (const panel of ["models", "shadow"]) {
    let mounted: unknown[] = [];
    const snap = await p.snapshot({ after: 0, panel });
    if (panel === "shadow") expect(snap.gate).toEqual(await shadowGate(shadowDir(dir), gate));
    const host = { tool: "adec", ui, mount: { replaceChildren: (...k: unknown[]) => { mounted = k; } }, onSnapshot() {}, snapshot: async () => snap, navigate() {} };
    const view = mod.default(host);
    view.show(panel, panel === "shadow" ? { id: ID_D } : {});
    await Bun.sleep(5);
    expect(mounted.length).toBeGreaterThan(0);
  }
  for (const name of ["table", "bars", "spark", "detail", "row"]) expect(calls).toContain(name);
});

test("#88: Shadow distinguishes unknown support, zero support and zero agreement", async () => {
  const panel = await import(join(import.meta.dir, "..", "src", "ui", "panel.js"));
  const q = { questionId: "q", decisions: 1, labelled: 1, agreement: null };
  const questions = [q, { ...q, compared: 0 }, { ...q, compared: 1, agreement: 0 }];
  const tables: any[] = [];
  const view = panel.default({ ui: { table: (t: unknown) => tables.push(t) }, mount: { replaceChildren() {} },
    onSnapshot() {}, snapshot: async () => ({ questions }) });
  view.show("shadow");
  await Promise.resolve();
  expect(tables[0].columns.map((c: { key: string }) => c.key)).toContain("compared");
  expect(tables[0].rows).toMatchObject([{ compared: "-", agreement: "" }, { compared: 0, agreement: "" }, { compared: 1, agreement: 0 }]);
});

test("AC1: inbox lists unlabelled records with a valid label form; labelling records the identity hash", async () => {
  const p = await open();
  const items = (await p.snapshot({ after: 0, panel: "inbox" })).items as any[];
  expect(items.map(i => i.id)).toEqual([ID_R, ID_D]);
  for (const i of items) { expect(inboxItemProblems(i)).toEqual([]); expect(verbFormProblems(i.verbs[0].form)).toEqual([]); }
  expect(items[0].verbs[0].form.questions[0].options.map((o: any) => o.id)).toEqual(["completed", "failed", "retried", "unknown"]);
  expect(items[1].verbs[0].form.questions[0].options.map((o: any) => o.id)).toEqual(["implement", "review", "plan", "accepted", "rejected", "unknown"]);
  // An older console without verb forms gets no items.
  expect((await (await open(HOME, [])).snapshot({ after: 0, panel: "inbox" })).items).toEqual([]);

  const dir = home(), q = await open(dir);
  expect(await q.action({ action: "label", id: ID_R, answers: { outcome: { selected: ["completed"] } } })).toMatchObject({ ok: false });
  expect(await q.action({ action: "label", id: ID_R, answers: { outcome: { selected: ["nope"] } } }, META)).toMatchObject({ ok: false });
  expect(await q.action({ action: "label", id: ID_R, answers: { outcome: { selected: ["completed", "failed"] } } }, META)).toMatchObject({ ok: false });
  expect(await q.action({ action: "label", id: "zz", answers: { outcome: { selected: ["completed"] } } }, META)).toMatchObject({ ok: false });
  expect(await q.action({ action: "label", id: ID_R, answers: { outcome: { selected: ["completed"] } } }, META)).toMatchObject({ ok: true, id: ID_R, label: "completed" });
  const out = (await readRecords(shadowDir(dir))).filter(r => r.kind === "outcome" && r.id === ID_R) as any[];
  expect(out).toHaveLength(1);
  expect(out[0].identitySha256).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(out)).not.toContain("person@example");
  expect(((await q.snapshot({ after: 0, panel: "inbox" })).items as any[]).map(i => i.id)).toEqual([ID_D]);
});

test("a missing or broken ADEC_HOME answers ok: false snapshots, never a throw; bad input is a usage error", async () => {
  const p = await open(join(tempDir(), "none"));
  expect(await p.snapshot({ after: 0, panel: "models" })).toMatchObject({ ok: false, models: [] });
  expect(await p.snapshot({ after: 0, panel: "shadow" })).toMatchObject({ ok: true, questions: [], policies: [] });
  expect(() => createConsolePlugin("")).toThrow(UsageError);
});
