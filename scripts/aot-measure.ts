/**
 * Compare a compiled bin/adec.js with the JIT run of the same commit (#71): build outside the package, move the
 * executable away from its (deleted) build tree, then check equivalence and time both.
 * Usage: bun scripts/aot-measure.ts [--runs <n>] [--warmup <n>]   (JSON on stdout, progress on stderr)
 *        bun scripts/aot-measure.ts --check   (#72: equivalence only; exit 1 on any difference but the refused `setup console` calls)
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { cpus, loadavg, release, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json";
import { fakeServer, question, systemOneAnswer } from "../test/fakes.ts";
import { compileArgs } from "./compile-args.ts";

const { values } = parseArgs({ options: { runs: { type: "string" }, warmup: { type: "string" }, check: { type: "boolean", default: false } } });
if (values.check && (values.runs ?? values.warmup) !== undefined) throw new Error("--check runs alone, without --runs or --warmup");
const RUNS = Number(values.runs ?? (values.check ? 1 : 20)), WARMUP = Number(values.warmup ?? (values.check ? 0 : 3));
if (!Number.isInteger(RUNS) || RUNS < 1 || !Number.isInteger(WARMUP) || WARMUP < 0) throw new Error("--runs: at least 1; --warmup: at least 0");

const REPO = realpathSync(join(import.meta.dir, ".."));
const STAGE = realpathSync(mkdtempSync(join(tmpdir(), "adec-aot-")));
const log = (text: string) => console.error(`aot-measure: ${text}`);

type Name = "jit" | "compiled";
interface Variant { name: Name; cmd: string[]; root: string; cwd: string; env: Record<string, string> }
interface Ran { exit: number | null; stdout: string; stderr: string }

function build(): { exe: string; bytes: number; log: string } {
  const tree = join(STAGE, "build");
  mkdirSync(tree);
  for (const part of ["src", "bin", "package.json", "bun.lock", "tsconfig.json"]) cpSync(join(REPO, part), join(tree, part), { recursive: true });
  // A real install, not a link to the checkout's: a link outside the tree changes the module paths in the executable.
  const installed = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile"], { cwd: tree });
  if (installed.exitCode !== 0) throw new Error(`install failed\n${installed.stderr}`);
  const out = join(tree, "adec");
  const made = Bun.spawnSync([process.execPath, ...compileArgs(out)], { cwd: tree });
  const text = `${made.stdout}${made.stderr}`.replaceAll(tree, "<build>").trim();
  if (made.exitCode !== 0) throw new Error(`compile failed (exit ${made.exitCode})\n${text}`);
  mkdirSync(join(STAGE, "moved"));
  const exe = join(STAGE, "moved", "adec");
  renameSync(out, exe);
  rmSync(tree, { recursive: true });
  return { exe, bytes: statSync(exe).size, log: text };
}

/** A sandbox per variant: no path reaches the real home or a host's configuration. */
function variant(name: Name, cmd: string[], endpoint: string): Variant {
  const root = join(STAGE, name), home = join(root, "adec"), cwd = join(root, "cwd");
  for (const dir of [join(root, "home"), join(home, "policies"), cwd]) mkdirSync(dir, { recursive: true });
  const put = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
  put(join(home, "config.json"), { providers: { fake: { kind: "systemone", endpoint, model: "fake-1.0", onPrem: true } } });
  put(join(home, "policies", "p.json"), {
    policyId: "p", provider: "fake", instructions: "Pick.", contextLimit: 20000, minMargin: 0,
    candidates: [{ alias: "fast", efforts: ["low"], onPrem: true }, { alias: "big", efforts: ["high"], onPrem: true }], default: { alias: "fast", effort: "low" },
  });
  put(join(cwd, "question.json"), question);
  put(join(cwd, "request.json"), routeRequest);
  return { name, cmd, root, cwd, env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), ADEC_HOME: home, AGENTHUB_HOME: join(root, "hub"), TMPDIR: STAGE } };
}
const STATE = "fix a bug", EVIDENCE = "small fix";
const routeRequest = { policyId: "p", evidence: EVIDENCE, constraints: { contextTokens: 100 } };
const gate = { questions: { [question.questionId]: { minLabelled: 1, maxAbstainRate: 1, maxP95LatencyMs: 60000 } } };

/** Hide what differs between any two runs (sandbox path, dates, random ids, measured milliseconds) and the state text, which never goes to output. */
function mask(text: string, v: Variant): string {
  return hideState(text).replaceAll(v.root, "<root>").replace(/\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?/g, "<time>").replace(/\b[0-9a-f]{32}\b/g, "<id>")
    .replace(/((?:latency|p50|p95|ms)\w*\\?"?:\s*)[\d.]+/gi, "$1<ms>").replace(/(latency \(ms\)\\*",\\*"value\\*":)[\d.]+/g, "$1<ms>").replace(/\b\d+(\.\d+)? ?ms\b/g, "<ms>");
}

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const hideState = (text: string) => text.replaceAll(STATE, "<state>").replaceAll(EVIDENCE, "<evidence>");

async function run(v: Variant, args: string[]): Promise<Ran> {
  const p = Bun.spawn([...v.cmd, ...args], { cwd: v.cwd, env: v.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { exit, stdout: mask(stdout, v), stderr: mask(stderr, v) };
}

/** A SHA-256 per file under `dir` (contents hold instructions and option descriptions, which never go to output), except Bun's own transpiler cache (`@t@`), which only a JIT run writes and which is not adec output. */
function tree(dir: string, v: Variant): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)).filter(f => !f.includes("/@t@/"));
  return Object.fromEntries(files.map(f => [mask(relative(v.root, f), v), sha256(mask(readFileSync(f, "utf8"), v))] as const).sort(([a], [b]) => a < b ? -1 : 1));
}

/** A provider failure is a normal abstention or fallback, alike in both variants, so `ask` and `route` must return the fake's own pick. */
function decided(call: string, text: string): void {
  const pick = call.includes("ask") ? /"choice":\s*"implement"/ : /"alias":\s*"fast"/; // masked text is not JSON
  if (!/"abstain":\s*false/.test(text) || !pick.test(text)) throw new Error(`${call} did not return the fake provider's pick`);
}

/** Killed with SIGKILL at the deadline: adec exits 0 on SIGTERM, so the default signal would pass a build that never stopped by itself. */
const DEADLINE = { timeout: 30_000, killSignal: "SIGKILL" } as const;

/** A minimal stdio MCP client; `cmd` is the full command so a registered entry can be tried as written. */
class Mcp {
  readonly proc;
  private readonly lines: AsyncIterator<string>;
  private id = 0;
  constructor(cmd: string[], v: Variant) {
    this.proc = Bun.spawn(cmd, { cwd: v.cwd, env: v.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", ...DEADLINE });
    this.lines = lines(this.proc.stdout);
  }
  async call(method: string, params: unknown = {}): Promise<any> {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params })}\n`);
    this.proc.stdin.flush();
    const next = await this.lines.next();
    if (next.done) throw new Error(`the server ended before it answered ${method}`);
    const reply = JSON.parse(next.value);
    if (reply.error) throw new Error(`${method} returned error ${reply.error.code}`);
    return reply;
  }
  /** Two servers that fail alike would compare as equal, so a failed tool stops the run. */
  async tool(name: string, args: unknown) {
    const reply = await this.call("tools/call", { name, arguments: args });
    if (reply.result.isError) throw new Error(`${name} returned a tool error`);
    if (name === "adec_ask" || name === "adec_route") decided(name, reply.result.content[0].text);
    return reply;
  }
  async start(): Promise<any> {
    await this.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aot-measure", version: "0" } });
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return this.call("tools/list");
  }
  /** Two servers that fail alike on shutdown would compare as equal, so a nonzero exit stops the run. */
  async stop(): Promise<void> {
    this.proc.stdin.end();
    const exit = await this.proc.exited;
    if (exit !== 0) throw new Error(`the MCP server exited ${exit} on shutdown`);
  }
}
async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop()!;
    yield* parts.filter(Boolean);
  }
}

const TOOL_CALLS: [string, (id: string) => unknown][] = [
  ["adec_models", () => ({})],
  ["adec_ask", () => ({ question, state: STATE })],
  ["adec_route", () => ({ request: routeRequest })],
  ["adec_shadow_label", id => ({ id, label: "implement" })],
  ["adec_shadow_report", () => ({})],
  ["adec_shadow_gate", () => ({ gate })],
];

/** One MCP session: start, idle RSS, then every tool once. */
async function session(v: Variant) {
  const started = performance.now();
  const mcp = new Mcp([...v.cmd, "mcp"], v);
  const list = await mcp.start();
  const startMs = performance.now() - started;
  if (!values.check) await Bun.sleep(300);
  const idleRssMb = values.check ? 0 : residentMb(mcp.proc.pid); // --check needs neither ps nor /proc
  const calls: Record<string, { ms: number; result: string }> = {};
  let id = "";
  for (const [name, args] of TOOL_CALLS) {
    const from = performance.now();
    const reply = await mcp.tool(name, args(id));
    calls[name] = { ms: performance.now() - from, result: mask(JSON.stringify(reply), v) };
    if (name === "adec_ask") id = /\b[0-9a-f]{32}\b/.exec(JSON.stringify(reply))?.[0] ?? "";
  }
  await mcp.stop();
  return { startMs, idleRssMb, calls, list: mask(JSON.stringify(list), v) };
}

/** Every tool in a home without config.json. The provider tools must report an error; two servers that both decided would compare as equal. */
async function unconfiguredSession(v: Variant): Promise<Record<string, string>> {
  const mcp = new Mcp([...v.cmd, "mcp"], v);
  const results: Record<string, string> = { list: mask(JSON.stringify(await mcp.start()), v) };
  for (const [name, args] of TOOL_CALLS) {
    const reply = await mcp.call("tools/call", { name, arguments: args("0".repeat(32)) });
    if (["adec_models", "adec_ask", "adec_route"].includes(name) && !(reply.result.isError && reply.result.content[0].text.startsWith("configuration:"))) throw new Error(`${name} without a configuration did not return a configuration error`);
    results[name] = mask(JSON.stringify(reply), v);
  }
  await mcp.stop();
  return results;
}

/** `adec serve`: start, health, one decision, one route, SIGHUP reload, SIGINT. */
async function httpSession(v: Variant): Promise<Record<string, unknown>> {
  const p = Bun.spawn([...v.cmd, "serve", "--port", "0"], { cwd: v.cwd, env: v.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", ...DEADLINE });
  try {
    const out = lines(p.stdout), err = lines(p.stderr);
    const listening = String((await out.next()).value), url = /listening on (http:\/\/127\.0\.0\.1:\d+) /.exec(listening)?.[1];
    if (!url) throw new Error(`adec serve did not start: ${listening}`);
    const ask = async (path: string, body?: unknown) => {
      const r = await fetch(url + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const text = mask(await r.text(), v);
      if (r.status !== 200) throw new Error(`adec serve answered ${path} with ${r.status}: ${text}`);
      return text;
    };
    const { questionId, instructions, options } = question;
    const health = await ask("/v1/health");
    const decision = await ask("/v1/systemone", { state: STATE, questions: { decision: { type: "choice", instructions, criteria: Object.fromEntries(options.map(o => [o.id, "description" in o ? o.description : null])) } }, adec: { questionId } });
    decided("ask", decision);
    const routed = await ask("/v1/route", routeRequest);
    decided("route", routed);
    p.kill("SIGHUP");
    const reload = String((await err.next()).value);
    if (!reload.includes("reloaded")) throw new Error(`adec serve did not reload: ${reload}`);
    p.kill("SIGINT");
    const exit = await p.exited;
    if (exit !== 0) throw new Error(`adec serve exited ${exit} on SIGINT`);
    return { listening: listening.replace(url, "<url>").replace(`pid ${p.pid}`, "pid <pid>"), health, decision, routed, reload, exit };
  } finally { if (p.exitCode === null) p.kill(); }
}

/** `adec mcp --listen`: one session over the socket, then the idle exit, which removes the socket. */
async function socketSession(v: Variant): Promise<Record<string, unknown>> {
  const socket = join(v.root, "s");
  const p = Bun.spawn([...v.cmd, "mcp", "--listen", socket, "--idle-exit-ms", "1500"], { cwd: v.cwd, env: v.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", ...DEADLINE });
  try {
    for (let i = 0; i < 200 && !existsSync(socket) && p.exitCode === null; i++) await Bun.sleep(10);
    if (!existsSync(socket)) throw new Error("adec mcp --listen did not create its socket");
    const call = (id: number, name: string, args: unknown) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const client = createConnection(socket);
    client.end([
      { v: 1, tool: "adec", version: pkg.version, cwd: v.cwd, env: { ADEC_HOME: v.env.ADEC_HOME, HOME: v.env.HOME }, pid: process.pid },
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      call(2, "adec_models", {}), call(3, "adec_ask", { question, state: STATE }),
    ].map(m => JSON.stringify(m) + "\n").join(""));
    const chunks: Buffer[] = [];
    for await (const chunk of client) chunks.push(chunk as Buffer);
    const replies = Buffer.concat(chunks).toString().trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
    if (replies.length !== 3) throw new Error(`the socket session returned ${replies.length} replies, not 3`);
    decided("ask", replies[2].result.content[0].text);
    const [exit, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if (exit !== 0 || existsSync(socket)) throw new Error(`adec mcp --listen exited ${exit}; socket left behind: ${existsSync(socket)}`);
    return { replies: mask(JSON.stringify(replies), v), stdout, stderr: mask(stderr, v), exit };
  } finally { if (p.exitCode === null) p.kill(); }
}

function residentMb(pid: number): number {
  const kb = process.platform === "linux" ? /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] : Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]).stdout.toString().trim();
  if (!kb) throw new Error(`no resident size for pid ${pid}`);
  return Number(kb) / 1024;
}

/**
 * Peak RSS through a small fork-and-exec parent: on Linux ru_maxrss survives exec, so a child started by this script
 * would report this script's size. The value for `true` is the floor. ru_maxrss is bytes on macOS and KiB on Linux.
 */
const PEAK = `import os, sys
os.environ.pop("LC_CTYPE", None) # Python sets it under the C locale, and adec would then print Unicode markers
pid = os.fork()
if pid == 0: os.execvp(sys.argv[2], sys.argv[2:])
_, status, usage = os.wait4(pid, 0)
with open(sys.argv[1], "w") as f: f.write(str(usage.ru_maxrss))
sys.exit(os.waitstatus_to_exitcode(status))`;
function peak(v: Variant, cmd: string[]): { mb: number; ran: Ran } {
  const file = join(STAGE, "peak");
  const out = Bun.spawnSync(["python3", "-I", "-c", PEAK, file, ...cmd], { cwd: v.cwd, env: v.env });
  return { mb: Number(readFileSync(file, "utf8")) / (process.platform === "darwin" ? 2 ** 20 : 2 ** 10), ran: ran(out, v) };
}
const ran = (r: { exitCode: number | null; stdout: Buffer; stderr: Buffer }, v: Variant): Ran => ({ exit: r.exitCode, stdout: mask(r.stdout.toString(), v), stderr: mask(r.stderr.toString(), v) });

/** One hash over the measured source, so runs from a checkout and from a mirror without git can be matched. */
function sourceSha256(): string {
  const files = ["src", "bin"].flatMap(d => readdirSync(join(REPO, d), { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => relative(REPO, join(e.parentPath, e.name))));
  const hash = new Bun.CryptoHasher("sha256");
  for (const f of [...files, "package.json", "bun.lock", "tsconfig.json"].sort()) hash.update(`${f}\0`).update(readFileSync(join(REPO, f))).update("\0");
  return hash.digest("hex");
}

const round = (n: number) => Math.round(n * 100) / 100;
function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => round(s[Math.ceil(q * s.length) - 1]!); // nearest rank
  return { n: s.length, p50: at(0.5), p95: at(0.95), min: round(s[0]!), max: round(s.at(-1)!) };
}

const differences: { call: string; field: string; jit: string; compiled: string }[] = [];
function same(call: string, a: object, b: object): void {
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  for (const field of new Set([...Object.keys(x), ...Object.keys(y)]))
    if (JSON.stringify(x[field]) !== JSON.stringify(y[field])) differences.push({ call, field, jit: String(x[field]).slice(0, 400), compiled: String(y[field]).slice(0, 400) });
}

// One fake for both questions: the route question's options are p1 and p2.
const fake = fakeServer(body => systemOneAnswer(JSON.stringify(body).includes('"p1"') ? { p1: 0.7, p2: 0.3 } : { implement: 0.7, review: 0.2, plan: 0.1 }));

try {
  const load = { before: loadavg().map(round) };
  log("compile");
  const built = build();
  const jit = variant("jit", [process.execPath, "--smol", join(REPO, "bin", "adec.js")], fake.url);
  const compiled = variant("compiled", [built.exe], fake.url);
  const both = [jit, compiled] as const;

  log("equivalence");
  const checked: Record<string, number | null> = {};
  // ADEC_HOME only in the working directory's .env: exit 0 means the configuration was found there.
  const dotenv = (v: Variant): Variant => {
    const { ADEC_HOME, ...env } = v.env, cwd = join(v.root, "dotenv");
    mkdirSync(cwd);
    writeFileSync(join(cwd, ".env"), `ADEC_HOME=${ADEC_HOME}\n`);
    return { ...v, cwd, env };
  };
  {
    const [a, b] = [await run(dotenv(jit), ["models", "--json"]), await run(dotenv(compiled), ["models", "--json"])];
    if (a.exit !== 0) throw new Error(`models with ADEC_HOME in .env exited ${a.exit}: ${a.stderr}`);
    checked["ADEC_HOME in .env: models --json"] = a.exit;
    same("ADEC_HOME in .env: models --json", a, b);
  }
  // A receipt is named by the hash of the config path, and each variant has its own root.
  const files = (v: Variant) => Object.keys(tree(v.root, v)).map(f => f.replace(/entry-[0-9a-f]{64}/, "entry-<sha256>"));
  const registered: Record<string, string> = {}, refused: string[] = [];
  const HOST_FILES = { claude: ".claude.json", codex: ".codex/config.toml" }, HOST_NAMES = ["claude", "codex"] as const;
  /** Check the entry `setup <host> --apply` wrote by value and by starting it (it names its own program, so it is not compared), and return the rest of the host file. */
  const registration = async (v: Variant, host: keyof typeof HOST_FILES, label: string): Promise<string> => {
    const text = readFileSync(join(v.env.HOME!, HOST_FILES[host]), "utf8");
    const config = (host === "claude" ? JSON.parse(text) : Bun.TOML.parse(text)) as any;
    const entry = (host === "claude" ? config.mcpServers : config.mcp_servers).adec as { command: string; args: string[]; env: Record<string, string> };
    const want = v.name === "compiled" ? { command: built.exe, args: ["mcp"] } : { command: process.execPath, args: [join(REPO, "bin", "adec.js"), "mcp"] };
    same(`${label} (entry, ${v.name})`, { ...want, env: { ADEC_HOME: v.env.ADEC_HOME } }, { command: entry.command, args: entry.args, env: entry.env });
    const server = new Mcp([entry.command, ...entry.args], v);
    const tools = (await server.start()).result.tools.length;
    await server.stop();
    registered[`${label} (${v.name})`] = `starts, lists ${tools} tools, exits 0`;
    entry.command = "<command>"; entry.args = ["<args>"];
    return mask(JSON.stringify(config), v);
  };
  // Unconfigured first: the same calls with a home that has no config.json, and a user home of its own.
  const bareDir = (v: Variant) => join(v.root, "bare");
  const bare = (v: Variant): Variant => ({ ...v, env: { ...v.env, HOME: join(bareDir(v), "home"), ADEC_HOME: join(bareDir(v), "adec") } });
  for (const v of both) mkdirSync(join(bareDir(v), "home", ".codex"), { recursive: true });
  for (const [args, exit] of [[["--version"], 0], [["--help"], 0], [["models"], 2], [["providers", "--json"], 2], [["manifest", "--json"], 0], [["ask", "--question", "question.json", "--state", STATE], 2], [["route", "--request", "request.json", "--json"], 2]] as const) {
    const [a, b] = [await run(bare(jit), [...args]), await run(bare(compiled), [...args])];
    const call = `unconfigured ${hideState(args.join(" "))}`;
    if (a.exit !== exit) throw new Error(`${call} exited ${a.exit}: ${a.stdout}${a.stderr}`);
    checked[call] = a.exit;
    same(call, a, b);
  }
  // No host file exists here, so --apply creates each one and --undo returns to the state before it.
  for (const host of HOST_NAMES) {
    const before = both.map(v => tree(bareDir(v), v));
    for (const flags of [[], ["--apply"], ["--undo"]]) {
      const args = ["setup", host, ...flags, "--json"], call = `unconfigured ${args.join(" ")}`;
      const [a, b] = [await run(bare(jit), args), await run(bare(compiled), args)];
      if (a.exit !== 0) throw new Error(`${call} exited ${a.exit}: ${a.stdout}${a.stderr}`);
      checked[call] = a.exit;
      same(call, a, b);
      if (flags[0] === "--apply") {
        same(`${call} (files)`, files(jit), files(compiled));
        same(`${call} (apart from the command)`, { file: await registration(bare(jit), host, call) }, { file: await registration(bare(compiled), host, call) });
      } else for (const [i, v] of both.entries()) same(`${call} (files, ${v.name})`, before[i]!, tree(bareDir(v), v));
    }
  }
  same("unconfigured mcp", await unconfiguredSession(bare(jit)), await unconfiguredSession(bare(compiled)));
  same("unconfigured (files left)", files(jit), files(compiled));
  for (const v of both) rmSync(bareDir(v), { recursive: true }); // its receipts name each program, so contents differ by design
  for (const args of [["--version"], ["--help"], ["models"], ["models", "--json"], ["providers", "--json"], ["manifest", "--json"], ["nope"],
    ["ask", "--question", "question.json", "--state", STATE, "--json"], ["route", "--request", "request.json", "--json"], ["shadow", "report", "--json"]]) {
    const [a, b] = [await run(jit, args), await run(compiled, args)];
    const call = hideState(args.join(" "));
    if (a.exit !== (call === "nope" ? 2 : 0)) throw new Error(`${call} exited ${a.exit}`);
    if (args[0] === "ask" || args[0] === "route") decided(args[0], a.stdout);
    checked[call] = a.exit;
    same(call, a, b);
  }

  log(values.check ? "mcp" : `time ${RUNS} runs after ${WARMUP}`);
  type Samples = Record<Name, { wall: number[]; cpu: number[]; peak: number[] }>;
  const cli: Record<string, Samples> = {};
  for (const args of values.check ? [] : [["--help"], ["models"]]) {
    const op = args.join(" "), expected = await run(jit, args);
    const cells: Samples = cli[op] = { jit: { wall: [], cpu: [], peak: [] }, compiled: { wall: [], cpu: [], peak: [] } };
    for (let i = -WARMUP; i < RUNS; i++) for (const v of i % 2 ? both : [compiled, jit]) {
      const from = performance.now();
      const r = Bun.spawnSync([...v.cmd, ...args], { cwd: v.cwd, env: v.env });
      const wall = performance.now() - from, memory = peak(v, [...v.cmd, ...args]);
      same(`${op} (timed, ${v.name})`, expected, ran(r, v));
      same(`${op} (peak RSS, ${v.name})`, expected, memory.ran);
      if (i < 0) continue;
      cells[v.name].wall.push(wall); cells[v.name].cpu.push(Number(r.resourceUsage.cpuTime.total) / 1000); cells[v.name].peak.push(memory.mb);
    }
  }
  const mcp: Record<Name, Awaited<ReturnType<typeof session>>[]> = { jit: [], compiled: [] };
  for (let i = -WARMUP; i < RUNS; i++) {
    const pair = {} as Record<Name, Awaited<ReturnType<typeof session>>>;
    for (const v of i % 2 ? both : [compiled, jit]) pair[v.name] = await session(v);
    same("mcp", { list: pair.jit.list }, { list: pair.compiled.list });
    for (const [name] of TOOL_CALLS) same(`mcp ${name}`, { result: pair.jit.calls[name]!.result }, { result: pair.compiled.calls[name]!.result });
    if (i >= 0) for (const v of both) mcp[v.name].push(pair[v.name]);
  }
  log("listeners");
  for (const [call, session] of [["serve", httpSession], ["mcp --listen", socketSession]] as const) {
    const [a, b] = await Promise.all([session(jit), session(compiled)]);
    checked[call] = a.exit as number;
    same(call, a, b);
  }
  const written = { jit: tree(jit.root, jit), compiled: tree(compiled.root, compiled) };
  same("files written", written.jit, written.compiled);

  log("setup");
  const pairOf = async (args: string[]) => {
    const [a, b] = [await run(jit, args), await run(compiled, args)];
    if (a.exit !== 0) throw new Error(`${args.join(" ")} exited ${a.exit}`);
    return [a, b] as const;
  };
  for (const v of both) {
    mkdirSync(join(v.root, "home", ".codex"));
    writeFileSync(join(v.root, "home", HOST_FILES.claude), JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }));
    writeFileSync(join(v.root, "home", HOST_FILES.codex), 'model = "m"\n\n[mcp_servers.other]\ncommand = "x"\n');
  }
  const beforeHosts = [tree(jit.root, jit), tree(compiled.root, compiled)] as const;
  for (const host of HOST_NAMES) for (const flags of [[], ["--apply"]]) same(["setup", host, ...flags].join(" "), ...await pairOf(["setup", host, ...flags, "--json"]));
  for (const host of HOST_NAMES) {
    const label = `setup ${host} --apply`;
    same(`${label} (apart from the command)`, { file: await registration(jit, host, label) }, { file: await registration(compiled, host, label) });
  }
  same("files written by setup", files(jit), files(compiled));
  // Undo reads the receipts back: every file returns to its bytes from before the registration.
  for (const host of HOST_NAMES) same(`setup ${host} --undo`, ...await pairOf(["setup", host, "--undo", "--json"]));
  for (const [i, v] of both.entries()) same(`files after setup --undo (${v.name})`, beforeHosts[i]!, tree(v.root, v));
  // The compiled build refuses to register the console plugin and writes nothing, but undoes a JIT registration.
  const beforeConsole = tree(compiled.root, compiled);
  for (const flags of [[], ["--apply"]]) {
    const call = ["setup", "console", ...flags].join(" ");
    const [, b] = await pairOf(["setup", "console", ...flags, "--json"]);
    if (b.exit === 1 && /"code":\s*"compiled-build"/.test(b.stdout)) refused.push(call);
    else differences.push({ call, field: "refusal", jit: "exit 1, compiled-build", compiled: `exit ${b.exit}: ${b.stdout.slice(0, 400)}` });
  }
  same("files written by the refused setup console calls", beforeConsole, tree(compiled.root, compiled));
  const byJit = await run({ ...compiled, cmd: jit.cmd }, ["setup", "console", "--apply", "--json"]);
  if (byJit.exit !== 0) throw new Error(`setup console --apply exited ${byJit.exit}`);
  same("setup console --undo", ...await pairOf(["setup", "console", "--undo", "--json"]));
  same("files left by setup console --undo", files(jit), files(compiled));

  const equivalence = { exits: checked, filesWritten: Object.keys(written.compiled), registered, refused, differences };
  const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: REPO }).stdout.toString().trim() || null;
  const source = { platform: `${process.platform} ${process.arch}`, bun: { version: Bun.version, revision: Bun.revision }, commit, sourceSha256: sourceSha256() };
  if (differences.length) process.exitCode = 1;

  if (values.check) console.log(JSON.stringify({ ...source, equivalence }, null, 2));
  else {
    const summary = (name: Name) => ({
      ...Object.fromEntries(Object.entries(cli).map(([op, c]) => [op, { wallMs: stats(c[name].wall), cpuMs: stats(c[name].cpu), peakRssMb: stats(c[name].peak) }])),
      mcp: { startMs: stats(mcp[name].map(s => s.startMs)), idleRssMb: stats(mcp[name].map(s => s.idleRssMb)), calls: Object.fromEntries(TOOL_CALLS.map(([t]) => [t, stats(mcp[name].map(s => s.calls[t]!.ms))])) },
    });
    const timings = { jit: summary("jit"), compiled: summary("compiled") } as Record<Name, any>;
    const lower = (pick: (t: any) => number) => round((1 - pick(timings.compiled) / pick(timings.jit)) * 100);
    console.log(JSON.stringify({
      ...source, kernel: release(), cpus: cpus().length,
      runs: RUNS, warmup: WARMUP, load: { ...load, after: loadavg().map(round) }, peakRssFloorMb: stats(Array.from({ length: 5 }, () => peak(jit, ["true"]).mb)),
      executable: { bytes: built.bytes, log: built.log }, timings,
      p50WallLowerPercent: { help: lower(t => t["--help"].wallMs.p50), models: lower(t => t.models.wallMs.p50), mcpStart: lower(t => t.mcp.startMs.p50) },
      equivalence,
    }, null, 2));
  }
} finally {
  fake.stop();
  rmSync(STAGE, { recursive: true, force: true });
}
