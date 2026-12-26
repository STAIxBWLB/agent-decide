import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { ResultTooLarge, runTranscripts, type Tool, type TranscriptCase, type TranscriptResult } from "@staix/mcp-stdio";
import pkg from "../package.json" with { type: "json" };
import { main } from "../src/cli.ts";
import { readRecords, shadowReport } from "../src/shadow.ts";
import { FRAME_BYTES, serveOptions } from "../src/mcp.ts";
import { fakeServer, question, systemOneAnswer, tempDir } from "./fakes.ts";

const KEY = "SENTINEL-KEY-5d0b";

/** Spawn `adec mcp`, send the lines, close stdin and return the parsed responses. */
async function session(home: string, lines: unknown[]): Promise<any[]> {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "bin", "adec.js"), "mcp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ADEC_HOME: home } });
  proc.stdin.write(lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  await proc.stdin.end();
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.split("\n").filter(Boolean).map(l => JSON.parse(l));
}

test("AC9: initialize, tools/list and each tool over a spawned adec mcp; invalid input gives the CLI's usage message", async () => {
  const ok = fakeServer(body => "p1" in body.questions.decision.criteria ? systemOneAnswer({ p1: 0.9, p2: 0.1 }) : systemOneAnswer({ implement: 0.7, review: 0.2, plan: 0.1 }));
  const home = tempDir();
  const keyFile = join(home, "key.txt");
  writeFileSync(keyFile, KEY);
  writeFileSync(join(home, "config.json"), JSON.stringify({ providers: { fake: { kind: "systemone", endpoint: ok.url, model: "fake-1.0", keyFile, onPrem: true } } }));
  const bad = { ...question, options: [{ id: "only" }] };
  writeFileSync(join(home, "bad.json"), JSON.stringify(bad));
  mkdirSync(join(home, "policies"));
  writeFileSync(join(home, "policies", "chat.json"), JSON.stringify({ policyId: "chat", provider: "fake", instructions: "INSTRUCTIONS-SENTINEL pick.",
    candidates: [{ alias: "fast", efforts: ["low"], onPrem: true, description: "DESCRIPTION-SENTINEL" }, { alias: "big", efforts: ["high"], onPrem: true }], default: { alias: "big", effort: "high" } }));
  try {
    const call = (id: number, name: string, args: unknown) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const r = await session(home, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      call(3, "adec_ask", { question, state: "STATE-SENTINEL", current: "review", tags: ["ko"] }),
      call(10, "adec_ask", { question, state: "s", current: "missing" }),
      call(11, "adec_ask", { question, state: "s", tags: ["ko", "ko"] }),
      call(4, "adec_ask", { question: bad, state: "s" }),
      call(5, "adec_models", {}),
      call(6, "adec_shadow_report", {}),
      call(7, "adec_route", { request: { policyId: "missing", evidence: "", constraints: { contextTokens: 0 } } }),
      call(8, "adec_shadow_label", { id: "x", label: "y" }),
      call(9, "adec_route", { request: { policyId: "chat", turnId: "TURN-SENTINEL", evidence: "EVIDENCE-SENTINEL", constraints: { contextTokens: 1 } } }),
    ]);
    const by = new Map(r.map(m => [m.id, m]));
    expect(by.get(1).result.serverInfo.name).toBe("adec");
    expect(by.get(2).result.tools.map((t: any) => t.name)).toEqual(["adec_ask", "adec_route", "adec_models", "adec_shadow_label", "adec_shadow_report", "adec_shadow_gate"]);
    expect(by.get(2).result.tools.find((t: any) => t.name === "adec_shadow_gate").annotations).toMatchObject({ readOnlyHint: true });
    const decision = JSON.parse(by.get(3).result.content[0].text);
    expect(decision).toMatchObject({ choice: "implement", abstain: false });
    const rows = await readRecords(join(home, "shadow"));
    expect(rows.find(row => row.id === decision.id)).toMatchObject({ current: "review", tags: ["ko"] });
    expect(by.get(10).result.isError).toBe(true);
    expect(by.get(11).result.isError).toBe(true);
    expect(by.get(4).result.isError).toBe(true);
    const err: string[] = [];
    await main(["ask", "--question", join(home, "bad.json"), "--state", "s"], { out: () => {}, err: s => err.push(s), env: { ADEC_HOME: home } });
    expect(`adec: ${by.get(4).result.content[0].text}`).toBe(err[0]!);
    expect(JSON.parse(by.get(5).result.content[0].text)[0]).toMatchObject({ name: "fake", model: "fake-1.0" });
    expect(JSON.parse(by.get(6).result.content[0].text).questions[0]).toMatchObject({ decisions: 1 });
    expect(by.get(7).result.isError).toBe(true);
    expect(by.get(8).result.isError).toBe(true);
    const routed = JSON.parse(by.get(9).result.content[0].text);
    expect(routed).toMatchObject({ alias: "fast", effort: "low", reason: "ok" });
    const labelled = await session(home, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      call(2, "adec_shadow_label", { id: routed.id, label: "completed" }),
      call(4, "adec_shadow_label", { id: decision.id, label: "implement" }),
      call(3, "adec_shadow_report", {}),
    ]);
    expect(JSON.parse(labelled.find(m => m.id === 2).result.content[0].text)).toMatchObject({ kind: "outcome", label: "completed" });
    const report = JSON.parse(labelled.find(m => m.id === 3).result.content[0].text);
    expect(report.policies[0]).toMatchObject({ policyId: "chat", outcomes: { completed: 1 } });
    expect(report.questions[0]).toMatchObject({ compared: 1, withCurrent: 1, differentFromCurrent: 1, koCompared: 1, agreement: 1 });
    expect(report.questions).toEqual(await shadowReport(join(home, "shadow")));
    const cli: string[] = [];
    expect(await main(["shadow", "report", "--json"], { env: { ADEC_HOME: home }, out: s => cli.push(s), err: s => err.push(s) })).toBe(0);
    expect(JSON.parse(cli[0]!).questions).toEqual(report.questions);
    expect(cli[0]).not.toContain(decision.id);
    for (const m of r) expect(JSON.stringify(m)).not.toContain(KEY);
    for (const secret of ["STATE-SENTINEL", "EVIDENCE-SENTINEL", "TURN-SENTINEL", "INSTRUCTIONS-SENTINEL", "DESCRIPTION-SENTINEL"]) {
      expect(JSON.stringify(r)).not.toContain(secret);
      expect(JSON.stringify(labelled)).not.toContain(secret);
    }
  } finally { ok.stop(); }
});

test("AC8: an HTTP error echoing the key never reaches MCP output", async () => {
  const echo = fakeServer(() => new Response(`denied ${KEY}`, { status: 401 }));
  const home = tempDir();
  const keyFile = join(home, "key.txt");
  writeFileSync(keyFile, KEY);
  writeFileSync(join(home, "config.json"), JSON.stringify({ providers: { fake: { kind: "systemone", endpoint: echo.url, model: "fake-1.0", keyFile, onPrem: true } } }));
  try {
    const r = await session(home, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "adec_ask", arguments: { question, state: "s" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "TOOL_SENTINEL", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "adec_models", arguments: { ARG_SENTINEL: 1 } } },
    ]);
    expect(echo.seen).toHaveLength(1);
    expect(JSON.parse(r.find(m => m.id === 2).result.content[0].text)).toMatchObject({ abstain: true, reason: "http" });
    expect(r.find(m => m.id === 3).error.code).toBe(-32602);
    // Unknown arguments are refused by the core's schema check before the handler (#13), without echoing the name.
    expect(r.find(m => m.id === 4).error.code).toBe(-32602);
    // Since #13 the core names an unknown argument (a field name, never a value; accepted with ask-object/route-object).
    for (const secret of [KEY, "TOOL_SENTINEL"]) expect(JSON.stringify(r)).not.toContain(secret);
  } finally { echo.stop(); }
});

test("a truncated UTF-8 sequence at EOF is a JSON-RPC parse error, not a crash", async () => {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "bin", "adec.js"), "mcp"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ADEC_HOME: tempDir() } });
  proc.stdin.write(new Uint8Array([0x7b, 0xea, 0xb0]));
  await proc.stdin.end();
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(out.trim()).error.code).toBe(-32700);
});

/** Minimal JSON Schema check for the forms TOOLS uses: closed objects, arrays, scalars. Returns the first refusal path. */
function refusal(schema: any, value: unknown, path = "$"): string | null {
  const t = schema.type;
  if (t === "string" || t === "boolean" || t === "number") return typeof value === t ? null : path;
  if (t === "integer") return Number.isInteger(value) ? null : path;
  if (t === "array") {
    if (!Array.isArray(value)) return path;
    for (const [i, v] of value.entries()) { const r = refusal(schema.items, v, `${path}[${i}]`); if (r) return r; }
    return null;
  }
  if (t !== "object" || !value || typeof value !== "object" || Array.isArray(value)) return path;
  expect(schema.additionalProperties).toBe(false);
  for (const k of schema.required ?? []) if (!(k in value)) return `${path}.${k}`;
  for (const [k, v] of Object.entries(value)) {
    if (!(k in schema.properties)) return `${path}.${k}`;
    const r = refusal(schema.properties[k], v, `${path}.${k}`); if (r) return r;
  }
  return null;
}

test("#18: advertised schemas name every nested field; valid calls pass them and reach the handler; unknown nested fields are refused", async () => {
  const ok = fakeServer(body => "p1" in body.questions.decision.criteria ? systemOneAnswer({ p1: 0.9, p2: 0.1 }) : systemOneAnswer({ implement: 0.7, review: 0.2, plan: 0.1 }));
  const home = tempDir();
  const keyFile = join(home, "key.txt");
  writeFileSync(keyFile, KEY);
  writeFileSync(join(home, "config.json"), JSON.stringify({ providers: { fake: { kind: "systemone", endpoint: ok.url, model: "fake-1.0", keyFile, onPrem: true } } }));
  mkdirSync(join(home, "policies"));
  writeFileSync(join(home, "policies", "chat.json"), JSON.stringify({ policyId: "chat", provider: "fake", instructions: "pick.",
    candidates: [{ alias: "fast", efforts: ["low"], onPrem: true }, { alias: "big", efforts: ["high"], onPrem: true }], default: { alias: "big", effort: "high" } }));
  const ask = { question: { ...question, options: question.options.map((o: any, i: number) => i ? o : { ...o, description: "first" }) }, state: "s", pii: false, minMargin: 0.1, provider: "fake" };
  const request = { policyId: "chat", turnId: "t-1", evidence: "e", candidates: ["fast", "big"],
    constraints: { contextTokens: 1, pii: false, private: false, current: { alias: "big", effort: "high" } } };
  const bad = [
    ["adec_ask", { ...ask, question: { ...ask.question, extra: 1 } }],
    ["adec_ask", { ...ask, question: { ...ask.question, options: [...ask.question.options.slice(1), { id: "zz", extra: 1 }] } }],
    ["adec_route", { request: { ...request, extra: 1 } }],
    ["adec_route", { request: { ...request, constraints: { ...request.constraints, extra: 1 } } }],
    ["adec_route", { request: { ...request, constraints: { ...request.constraints, current: { alias: "big", effort: "high", extra: 1 } } } }],
  ] as const;
  try {
    const call = (id: number, name: string, args: unknown) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const r = await session(home, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      call(3, "adec_ask", ask),
      call(4, "adec_route", { request }),
      ...bad.map(([name, a], i) => call(10 + i, name, a)),
    ]);
    const by = new Map(r.map(m => [m.id, m]));
    const schema = (name: string) => by.get(2).result.tools.find((t: any) => t.name === name).inputSchema;
    expect(refusal(schema("adec_ask"), ask)).toBeNull();
    expect(refusal(schema("adec_route"), { request })).toBeNull();
    expect(by.get(3).result.isError).toBeUndefined();
    expect(JSON.parse(by.get(3).result.content[0].text)).toMatchObject({ choice: "implement" });
    expect(by.get(4).result.isError).toBeUndefined();
    expect(JSON.parse(by.get(4).result.content[0].text)).toHaveProperty("alias");
    // mcp-stdio 0.5.0: the refusal names the unknown field and lists the fields accepted at that level.
    const allowed = [
      "question: unknown argument: extra; allowed: questionId, instructions, options",
      "unknown argument: extra; allowed: id, description",
      "request: unknown argument: extra; allowed: policyId, turnId, evidence, constraints, candidates",
      "constraints: unknown argument: extra; allowed: contextTokens, pii, private, explicit, current",
      "current: unknown argument: extra; allowed: alias, effort",
    ];
    for (const [i, [name, a]] of bad.entries()) {
      expect(refusal(schema(name), a)).toEndWith("extra");
      // #13 agent-decide-ask-object / -route-object: the core refuses the unknown nested field with -32602.
      const error = by.get(10 + i).error;
      expect(error.code).toBe(-32602);
      expect(JSON.stringify(error)).toContain(allowed[i]!);
    }
  } finally { ok.stop(); }
});

const FIXTURES = join(import.meta.dir, "..", "node_modules", "@staix", "mcp-stdio", "fixtures", "v1");
const cases = (file: string): (TranscriptCase & { tools?: Tool[]; frameBytes?: number; handlerNames?: string[] })[] =>
  readFileSync(join(FIXTURES, file), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));

test.each(["stdio", "socket"] as const)("#13: package transcripts match over %s", async transport => {
  const home = join(tempDir(), "nonexistent");
  const base = { ...serveOptions(home), version: "0.0.0" };
  // core.jsonl exercises the core itself with its recorded fixture server (echo/fail/named/large, 512-byte frame, 180-byte
  // echo bound); adec's own table and options go through runConformance and the agent-decide recordings.
  const schema = { type: "object", properties: { text: { type: "string" } }, additionalProperties: false } as const;
  class Named extends Error {}
  const core = await runTranscripts(cases("core.jsonl"), {
    name: "fixture", version: "1", tools: ["echo", "fail", "named", "large"].map(name => ({ name, description: name, inputSchema: schema })),
    handlers: { echo: a => a, fail: () => { throw new Error("fixture failure"); }, named: () => { throw new Named(); }, large: () => "x".repeat(1024) },
    limits: { frameBytes: 512, resultBytes: 256, toolFrameBytes: name => (name === "echo" ? 180 : undefined) },
    failureText: e => (e instanceof Named ? "named failure" : e instanceof ResultTooLarge ? "too large" : undefined),
  }, transport);
  const conformance = await runTranscripts(base, transport);
  const own: TranscriptResult[] = [];
  for (const file of ["agent-decide.jsonl", "agent-decide-protocol.jsonl"]) for (const c of cases(file)) {
    // The recordings predate closed nested schemas; 0.4.0 refuses a bare nested object at start, and its expected output
    // (agent-decide-list-meta packageOutput) lists them closed, so close them as the package does.
    const close = (t: Tool): Tool => ({ ...t, inputSchema: { ...t.inputSchema, properties: Object.fromEntries(Object.entries((t.inputSchema.properties ?? {}) as Record<string, any>)
      .map(([k, v]) => [k, v.type === "object" && !("properties" in v) && !("additionalProperties" in v) ? { ...v, additionalProperties: false } : v])) } });
    const recorded = c.tools ? c.tools.map(close) : base.tools;
    const handlers = c.handlerNames ? Object.fromEntries(c.handlerNames.map(n => [n, base.handlers[n]!])) : base.handlers;
    own.push(...await runTranscripts([c], { ...base, tools: recorded, handlers, limits: { ...base.limits, frameBytes: c.frameBytes ?? FRAME_BYTES } }, transport));
  }
  expect(own).toHaveLength(12);
  expect(core).toHaveLength(11);
  for (const r of [...core, ...conformance, ...own]) expect({ id: r.id, actual: r.actual }).toEqual({ id: r.id, actual: r.expected });
});

test("#13: adec keeps its own limits on the core: 1 MiB frame, a 200000-char state and unbounded results", async () => {
  expect(serveOptions(tempDir()).limits).toEqual({ frameBytes: 1024 * 1024, defaultStringLength: 1024 * 1024, resultBytes: Infinity });
  const home = tempDir();
  const r = await session(home, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    // Passes the schema (the core's 65536 default would refuse it with -32602) and reaches the handler: no config yet.
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "adec_ask", arguments: { question, state: "s".repeat(200_000) } } },
  ]);
  const answer = r.find(m => m.id === 2);
  expect(answer.error).toBeUndefined();
  expect(answer.result.isError).toBe(true);
  expect(answer.result.content[0].text).toStartWith("configuration:");
});

test("#39 AC2: one CLI socket listener keeps homes and shadow records session-local", async () => {
  const fake = fakeServer(() => systemOneAnswer({ implement: 0.8, review: 0.1, plan: 0.1 }));
  const dir = tempDir();
  const socket = join(dir, "s");
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "bin", "adec.js"), "mcp", "--listen", socket, "--idle-exit-ms", "1500"], {
    env: { ...process.env, ADEC_HOME: join(dir, "backend") }, stdout: "pipe", stderr: "pipe",
  });
  try {
    for (let i = 0; i < 200 && !existsSync(socket) && proc.exitCode === null; i++) await Bun.sleep(10);
    if (!existsSync(socket)) {
      proc.kill();
      throw new Error(`MCP socket did not start: ${await new Response(proc.stderr).text()}`);
    }
    const call = (id: number, name: string, args: unknown = {}) =>
      ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const exchange = async (name: string, relativeHome: string, useHome = false) => {
      const cwd = join(dir, name), home = join(cwd, relativeHome);
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "config.json"), JSON.stringify({
        providers: { [name]: { kind: "systemone", endpoint: fake.url, model: "fake-1.0", onPrem: true } },
      }));
      const env = useHome ? { HOME: cwd } : { ADEC_HOME: relativeHome, HOME: join(dir, "unused") };
      const requests = [
        { v: 1, tool: "adec", version: pkg.version, cwd, env, pid: process.pid },
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        call(2, "adec_models"),
        call(3, "adec_ask", { question: { ...question, questionId: name }, state: "s" }),
        call(4, "adec_shadow_report"),
      ];
      const client = createConnection(socket);
      client.end(requests.map(value => JSON.stringify(value) + "\n").join(""));
      const chunks: Buffer[] = [];
      for await (const chunk of client) chunks.push(chunk);
      const results = Buffer.concat(chunks).toString().trim().split("\n").map(line => JSON.parse(line));
      const result = (id: number) => JSON.parse(results.find(m => m.id === id).result.content[0].text);
      expect(result(2).map((provider: { name: string }) => provider.name)).toEqual([name]);
      expect(result(3)).toMatchObject({ choice: "implement" });
      expect(result(4)).toMatchObject({ questions: [{ questionId: name, decisions: 1 }], policies: [] });
    };
    await Promise.all([exchange("alpha", "first"), exchange("beta", "second")]);
    await exchange("gamma", ".adec", true);
    expect(await proc.exited).toBe(0);
    expect(existsSync(socket)).toBe(false);
    expect(await new Response(proc.stdout).text()).toBe("");
  } finally {
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
    fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);
