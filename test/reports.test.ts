import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT, main, type Io } from "../src/cli.ts";
import { COMMANDS } from "../src/commands-table.ts";
import { manifest } from "../src/mcp.ts";
import * as o from "../src/output.ts";
import { fakeServer, question, systemOneAnswer, tempDir } from "./fakes.ts";
import * as s from "./report-samples.ts";

// #14 T4: goldens of every human report family (color off at 80 columns), color on per family, ASCII under LANG=C.
const GOLDEN = join(import.meta.dir, "golden", "reports");
const labels = [...question.options.map(x => x.id), "accepted", "rejected", "unknown"];
const families = (policy: o.OutputPolicy): [string, string][] => [
  ["ask", o.askReport(s.ask, { labels }, policy, s.NOW)],
  ["ask-abstained", o.askReport(s.abstained as never, { labels }, policy, s.NOW)],
  ["eval", o.evalReport(s.evaluation, policy)],
  ["eval-compare", o.compareReport(s.compare, policy)],
  ["eval-compare-fallback", o.compareReport(s.compareFallback, policy)],
  ["calibrate-preview", o.calibrateReport({ fit: s.fit, saved: false }, "adec calibrate --question triage.json --set labelled.jsonl", policy)],
  ["calibrate-saved-no-margin", o.calibrateReport({ fit: { ...s.fit, minMargin: null }, saved: true }, "unused", policy)],
  ["route", o.routeReportText(s.route, policy)],
  ["route-fallback", o.routeReportText({ ...s.route, reason: "http", fallbackApplied: true, error: "provider local: HTTP 503; check the endpoint, model name and key file, then run adec providers --check" }, policy)],
  ["route-no-candidate", o.routeReportText({ ...s.route, alias: null, effort: null, reason: "no_candidate" }, policy)],
  ["providers", o.providersReport(s.providers, policy)],
  ["providers-check", o.providersReport(s.checkedProviders, policy)],
  ["models", o.modelsReportText(s.models, policy, s.NOW)],
  ["manifest", o.manifestReportText({ ...manifest(), version: "0.0.0" }, policy)],
  ["shadow-label", o.labelledText({ id: s.ask.id, label: "accepted" }, policy)],
  ["predict", o.predictText(40, "preds.jsonl", policy)],
  ["shadow-report", o.shadowReportText(s.shadow, "/home/u/.adec/shadow", policy, s.NOW)],
  ["shadow-report-empty", o.shadowReportText({ questions: [], policies: [] }, "/home/u/.adec/shadow", policy)],
];
const policyFor = (color: string, env: Record<string, string>) => o.outputPolicy(color, env, { out: true, err: true, columns: 80 }) as o.OutputPolicy;
const ESC = /\x1b\[[0-9;]*m/g;

/** UPDATE_GOLDEN=1 bun test test/reports.test.ts rewrites the files; otherwise they must match. */
function golden(name: string, actual: string) {
  const file = join(GOLDEN, `${name}.txt`);
  if (process.env.UPDATE_GOLDEN === "1") { mkdirSync(GOLDEN, { recursive: true }); writeFileSync(file, actual + "\n"); }
  expect({ name, golden: existsSync(file) }).toEqual({ name, golden: true });
  expect({ name, text: actual }).toEqual({ name, text: readFileSync(file, "utf8").replace(/\n$/, "") });
}

test("goldens: every report family, color off, 80 columns, no line over 80", () => {
  for (const [name, text] of families(policyFor("never", { LANG: "en_US.UTF-8" }))) {
    golden(name, text);
    for (const line of text.split("\n")) expect({ name, line, fits: Bun.stringWidth(line) <= 80 }).toEqual({ name, line, fits: true });
    // AC3: no raw JSON, no ISO timestamp, no placeholder in a next-step line.
    expect({ name, json: /[{[]"/.test(text), iso: /\d{4}-\d\d-\d\dT\d\d:/.test(text) }).toEqual({ name, json: false, iso: false });
    for (const line of text.split("\n").filter(l => /^\s+→ /.test(l))) expect({ name, line, placeholder: /<[a-z]+>/.test(line) }).toEqual({ name, line, placeholder: false });
  }
});

test("color on: each family maps roles to the standard's ANSI codes and strips to the color-off text", () => {
  const off = new Map(families(policyFor("never", { LANG: "en_US.UTF-8" }))), on = families(policyFor("always", { LANG: "en_US.UTF-8" }));
  for (const [name, text] of on) {
    expect(text.replace(ESC, "")).toBe(off.get(name)!);
    expect(text).toContain("\x1b[");
  }
  const byName = new Map(on);
  expect(byName.get("ask")).toContain("\x1b[1;32m✓ \x1b[0m");
  expect(byName.get("ask")).toContain("\x1b[1;35m▸ Decision\x1b[0m");
  expect(byName.get("ask")).toContain("\x1b[36m→  adec shadow label");
  expect(byName.get("ask-abstained")).toContain("\x1b[1;33m⚠ \x1b[0m");
  expect(byName.get("eval")).toContain("\x1b[1;34m adec evaluation\x1b[0m");
  expect(byName.get("providers")).toContain("\x1b[1;32m*");
});

test("LANG=C: ASCII markers and section marker", () => {
  const ascii = new Map(families(policyFor("never", { LANG: "C" })));
  expect(ascii.get("ask")).toStartWith("  ok implement");
  expect(ascii.get("ask")).toContain("> Decision");
  expect(ascii.get("ask")).toContain("    -> adec shadow label");
  expect(ascii.get("ask-abstained")).toStartWith("  !  abstained: low_margin");
  for (const [, text] of ascii) expect(text).not.toMatch(/[✓✗⚠→▸]/);
});

test("relative times and middle shortening", () => {
  expect(o.relativeTime("2026-11-28T11:59:13Z", s.NOW)).toBe("47s ago");
  expect(o.relativeTime("2026-11-25T12:00:00Z", s.NOW)).toBe("3d ago");
  expect(o.relativeTime("2026-11-28T17:00:00Z", s.NOW)).toBe("in 5h");
  expect(o.middle("https://api.example.com/v1/chat/completions", 20)).toBe("https://a...pletions");
  expect(Bun.stringWidth(o.middle("x".repeat(100), 20))).toBe(20);
});

// Conformance over the whole table through main(): every command, color off and on, LANG=C, 80 columns, --json without ESC.
async function setupHome() {
  const fake = fakeServer(body => systemOneAnswer(body.state === "low" ? { implement: 0.4, review: 0.4, plan: 0.2 } : { implement: 0.7, review: 0.2, plan: 0.1 }));
  const home = tempDir();
  const keyFile = join(home, "key.txt");
  writeFileSync(keyFile, "KEY-SENTINEL\n");
  writeFileSync(join(home, "config.json"), JSON.stringify({ providers: { fake: { kind: "systemone", endpoint: fake.url, model: "fake-1.0", keyFile, onPrem: true } } }));
  writeFileSync(join(home, "q.json"), JSON.stringify(question));
  const rows = Array.from({ length: 4 }, (_, i) => ({ id: `r${i}`, state: `STATE-SENTINEL-${i}`, label: i % 2 ? "review" : "implement", tags: ["t"] }));
  writeFileSync(join(home, "set.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  // calibrate needs at least 50 answered rows.
  writeFileSync(join(home, "cal.jsonl"), Array.from({ length: 60 }, (_, i) => JSON.stringify({ id: `c${i}`, state: `STATE-SENTINEL-c${i}`, label: i % 3 ? "implement" : "review" })).join("\n") + "\n");
  writeFileSync(join(home, "unl.jsonl"), rows.map(({ label: _l, ...r }) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(home, "labels.jsonl"), rows.map(r => JSON.stringify({ id: r.id, label: r.label })).join("\n") + "\n");
  mkdirSync(join(home, "policies"));
  writeFileSync(join(home, "policies", "chat.json"), JSON.stringify({ policyId: "chat", provider: "fake", instructions: "INSTRUCTIONS-SENTINEL pick.",
    candidates: [{ alias: "fast", efforts: ["low"], onPrem: true, description: "DESCRIPTION-SENTINEL" }, { alias: "big", efforts: ["high"], onPrem: true }], default: { alias: "big", effort: "high" } }));
  writeFileSync(join(home, "req.json"), JSON.stringify({ policyId: "chat", evidence: "EVIDENCE-SENTINEL", constraints: { contextTokens: 1 } }));
  writeFileSync(join(home, "gate.json"), JSON.stringify({ questions: { [question.questionId]: { minLabelled: 1, maxAbstainRate: 0.2, maxP95LatencyMs: 50 } } }));
  writeFileSync(join(home, "placement.json"), JSON.stringify({
    tool: "claude", repoId: "repo-1", pii: true,
    policy: { policyId: "quota", candidates: [{ account: "plan-1", tool: "claude", alias: "model-1", effort: "low", contextPolicy: "compact", onPrem: true, allow: ["repo-1"] }] },
    ledger: { at: "2026-12-06T00:00:00Z", accounts: [{ label: "plan-1", tool: "claude", usedFraction: 0.2, elapsedFraction: 0.4, resetAt: "2026-12-09T00:00:00Z" }] },
  }));
  return { fake, home };
}

test("conformance over every command: human output fits 80 columns, color on/off, LANG=C, no content, --json without ESC", async () => {
  const { fake, home } = await setupHome();
  try {
    const at = (f: string) => join(home, f);
    const askRun = async (env: Record<string, string>, color: string, extra: string[] = []) => {
      const out: string[] = [], err: string[] = [];
      const io: Io = { out: x => out.push(x), err: x => err.push(x), env: { ADEC_HOME: home, ...env }, terminal: { out: true, err: true, columns: 80 } };
      return { code: await main([...extra, `--color=${color}`], io), out: out.join("\n"), err: err.join("\n") };
    };
    let n = 0;
    // Inputs for compare and score, made once.
    expect(await askRun({ LANG: "en_US.UTF-8" }, "never", ["eval", "--question", at("q.json"), "--set", at("set.jsonl"), "--rows-out", at("rows.jsonl"), "--json"]).then(x => x.code)).toBe(EXIT.ok);
    expect(await askRun({ LANG: "en_US.UTF-8" }, "never", ["predict", "--question", at("q.json"), "--set", at("unl.jsonl"), "--rows-out", at("preds.jsonl")]).then(x => x.code)).toBe(EXIT.ok);
    const argvs: Record<string, () => string[]> = {
      ask: () => ["ask", "--question", at("q.json"), "--state", "STATE-SENTINEL"],
      route: () => ["route", "--request", at("req.json")],
      "route placement": () => ["route", "placement", "--request", at("placement.json")],
      eval: () => ["eval", "--question", at("q.json"), "--set", at("set.jsonl"), "--rows-out", at(`rows-${++n}.jsonl`)],
      "eval compare": () => ["eval", "compare", at("rows.jsonl"), at("rows.jsonl"), "--seed", "1"],
      predict: () => ["predict", "--question", at("q.json"), "--set", at("unl.jsonl"), "--rows-out", at(`preds-${++n}.jsonl`)],
      score: () => ["score", "--rows", at("preds.jsonl"), "--labels", at("labels.jsonl")],
      calibrate: () => ["calibrate", "--question", at("q.json"), "--set", at("cal.jsonl")],
      "shadow label": () => ["shadow", "label", "0".repeat(32), "accepted"],
      "shadow report": () => ["shadow", "report"],
      "shadow export": () => ["shadow", "export", "--format", "jsonl"],
      "shadow gate": () => ["shadow", "gate", "--gate", at("gate.json")],
      providers: () => ["providers"],
      models: () => ["models"],
      manifest: () => ["manifest"],
    };
    // setup writes host files; its human report is covered in test/setup.test.ts with a sandboxed HOME.
    const exempt = new Set(["serve", "mcp", "setup"]); // long-running servers; serve's lines are tested in serve.test.ts, mcp stdout is the protocol
    for (const c of COMMANDS) expect({ c: c.name, covered: exempt.has(c.name) || c.name in argvs }).toEqual({ c: c.name, covered: true });
    for (const [name, argv] of Object.entries(argvs)) for (const [env, color] of [[{ LANG: "en_US.UTF-8" }, "never"], [{ LANG: "en_US.UTF-8" }, "always"], [{ LANG: "C" }, "never"]] as const) {
      const r = await askRun(env, color, argv());
      // Each command really ran: exit 0 (shadow label of an unknown id is a usage error, exit 2, still a human error line).
      expect({ name, code: r.code }).toEqual({ name, code: name === "shadow label" ? EXIT.usage : EXIT.ok });
      const text = r.out + "\n" + r.err;
      // AC3 exception: a next-step continuation line that is one unbreakable token (a long path) may exceed the width; it is never split.
      const wide = (line: string) => name !== "shadow export" && Bun.stringWidth(line) > 80 && !/^\s+\S+( \\)?$/.test(line);
      for (const line of text.replace(ESC, "").split("\n")) expect({ name, color, line, fits: !wide(line) }).toEqual({ name, color, line, fits: true });
      if (color === "never") expect({ name, esc: text.includes("\x1b") }).toEqual({ name, esc: false });
      if (env.LANG === "C") expect({ name, glyph: /[✓✗⚠→▸]/.test(text) }).toEqual({ name, glyph: false });
      for (const secret of ["STATE-SENTINEL", "EVIDENCE-SENTINEL", "INSTRUCTIONS-SENTINEL", "DESCRIPTION-SENTINEL", "KEY-SENTINEL", question.instructions, question.options[0]!.description!])
        expect({ name, secret, shown: text.includes(secret) }).toEqual({ name, secret, shown: false });
    }
    // --json never contains ESC, even with --color=always.
    const json = await askRun({ LANG: "en_US.UTF-8" }, "always", [...argvs["shadow report"]!(), "--json"]);
    expect(json.out).not.toContain("\x1b");
    expect(JSON.parse(json.out)).toHaveProperty("questions");
  } finally { fake.stop(); }
});

test("#88: human reports distinguish older counts, no comparable labels and no matches", () => {
  const q = { decisions: 1, abstained: {}, labelled: 1, agreement: null, lastAnsweredAt: null, lastFailure: null };
  const text = o.shadowReportText({ policies: [], questions: [
    { ...q, questionId: "old" }, { ...q, questionId: "none", compared: 0 }, { ...q, questionId: "miss", compared: 1, agreement: 0 },
  ] }, "/d", policyFor("never", { LANG: "en_US.UTF-8" }));
  expect(text).toMatch(/old\s+1\s+1\s+-\s+-/);
  expect(text).toMatch(/none\s+1\s+1\s+0\s+-/);
  expect(text).toMatch(/miss\s+1\s+1\s+1\s+0\.000/);
});

test("#81: an answer and a failure in the same millisecond keep the warning", () => {
  const at = "2026-11-28T10:00:00.000Z", health = { lastAnsweredAt: at, lastFailure: { at, reason: "http", httpCause: "status_503" as const } };
  const text = o.shadowReportText({ questions: [{ questionId: "q", decisions: 2, abstained: { http: 1 }, labelled: 0, agreement: null, ...health }],
    policies: [{ policyId: "p", routes: 2, byReason: { ok: 1, http: 1 }, fallbackApplied: 1, pinned: 0, labelled: 0, outcomes: {}, ...health }] }, "/d", { color: false, width: 100 } as never, s.NOW);
  for (const name of ["question q", "policy p"]) expect(text).toContain(`${name}: answered and failed at the same time, http (status_503) 2h ago`);
  expect(text).toContain("adec providers --check");
  expect(text).not.toContain("after the last failure");
});
