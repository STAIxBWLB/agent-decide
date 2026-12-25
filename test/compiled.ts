import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import { compileArgs } from "../scripts/compile-args.ts";

// #72: the real executable, not a simulation. `bun run test:compiled` runs this file; its name keeps it out of `bun test`, because
// npm publishing waits for `bun run check` and must not wait for a native compile. The full comparison is `scripts/aot-measure.ts --check`.
const REPO = realpathSync(join(import.meta.dir, ".."));
const jit = [process.execPath, join(REPO, "bin", "adec.js")];
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "adec-compiled-")));
const exe = join(ROOT, "adec");
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

beforeAll(() => {
  const made = Bun.spawnSync([process.execPath, ...compileArgs(exe)], { cwd: REPO });
  if (made.exitCode !== 0) throw new Error(`compile failed\n${made.stderr}`);
}, 60_000);

function sandbox() {
  const base = mkdtempSync(join(ROOT, "s-"));
  const env: Record<"HOME" | "AGENTHUB_HOME" | "ADEC_HOME", string> = { HOME: join(base, "home"), AGENTHUB_HOME: join(base, "hub"), ADEC_HOME: join(base, "adec") };
  for (const d of Object.values(env)) mkdirSync(d, { recursive: true });
  const run = (cmd: string[], ...args: string[]) => {
    const p = Bun.spawnSync([...cmd, ...args], { cwd: base, env });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const setup = (cmd: string[], ...args: string[]) => {
    const r = run(cmd, "setup", ...args, "--json");
    return { code: r.code, item: JSON.parse(r.out).items[0] };
  };
  return { base, env, run, setup, claude: join(env.HOME, ".claude.json"), manifest: join(env.AGENTHUB_HOME, "console", "plugins", "adec.json"), receipts: join(env.ADEC_HOME, "setup") };
}
const entry = (file: string) => JSON.parse(readFileSync(file, "utf8")).mcpServers.adec;

test("AC4: the compiled --version is the package version", () => {
  expect(sandbox().run([exe], "--version")).toEqual({ code: 0, out: `${pkg.version}\n`, err: "" });
});

test("AC1: ADEC_HOME from the working directory's .env reaches the executable as it reaches the npm launcher", () => {
  const s = sandbox(), { ADEC_HOME, ...env } = s.env;
  writeFileSync(join(s.base, ".env"), `ADEC_HOME=${ADEC_HOME}\n`);
  const change = (cmd: string[], mode: string) => JSON.parse(Bun.spawnSync([...cmd, "setup", "claude", mode, "--json"], { cwd: s.base, env }).stdout.toString()).items[0].change;
  expect(change(jit, "--apply")).toBe("add");
  expect(existsSync(s.receipts)).toBe(true);
  expect(change([exe], "--undo")).toBe("removed"); // "unchanged" (no receipt) when .env is ignored
});

test("AC2: a compiled apply registers the executable itself, and undo restores the prior bytes", () => {
  const s = sandbox(), prior = JSON.stringify({ mcpServers: { other: { command: "x" } } }) + "\n";
  writeFileSync(s.claude, prior);
  expect(s.setup([exe], "claude", "--apply")).toMatchObject({ code: 0, item: { change: "add" } });
  expect(entry(s.claude)).toMatchObject({ command: exe, args: ["mcp"], env: { ADEC_HOME: s.env.ADEC_HOME } });
  expect(s.setup([exe], "claude", "--apply").item.change).toBe("unchanged");
  expect(s.setup([exe], "claude", "--undo").code).toBe(0);
  expect(readFileSync(s.claude, "utf8")).toBe(prior);
});

test("#77: a compiled apply gives OpenCode one command array", () => {
  const s = sandbox();
  expect(s.setup([exe], "opencode", "--apply")).toMatchObject({ code: 0, item: { change: "add" } });
  expect(JSON.parse(readFileSync(join(s.env.HOME, ".config", "opencode", "opencode.json"), "utf8")).mcp.adec)
    .toEqual({ type: "local", command: [exe, "mcp"], enabled: true, environment: { ADEC_HOME: s.env.ADEC_HOME } });
});

test("AC2: JIT apply, compiled apply, compiled undo returns to the state before adec setup", () => {
  const s = sandbox(), prior = JSON.stringify({ mcpServers: { other: { command: "x" } } }) + "\n";
  writeFileSync(s.claude, prior);
  expect(s.setup(jit, "claude", "--apply").code).toBe(0);
  expect(entry(s.claude)).toMatchObject({ command: process.execPath, args: [join(REPO, "bin", "adec.js"), "mcp"] });
  expect(s.setup([exe], "claude", "--apply")).toMatchObject({ code: 0, item: { change: "replace" } });
  expect(entry(s.claude)).toMatchObject({ command: exe, args: ["mcp"] });
  expect(s.setup([exe], "claude", "--undo").code).toBe(0);
  expect(readFileSync(s.claude, "utf8")).toBe(prior);
});

test("AC3: compiled setup console refuses preview and apply without writing, and undoes a JIT registration", () => {
  const s = sandbox();
  const refuses = () => {
    for (const flags of [[], ["--apply"]]) {
      const r = s.setup([exe], "console", ...flags);
      expect(r).toMatchObject({ code: 1, item: { change: "refused", code: "compiled-build" } });
      expect(r.item.reason).toContain("from disk");
      expect(r.item.reason).toContain("npm package");
    }
  };
  refuses();
  expect([existsSync(s.manifest), existsSync(s.receipts)]).toEqual([false, false]);
  expect(s.setup(jit, "console", "--apply")).toMatchObject({ code: 0, item: { change: "add" } });
  const registered = readFileSync(s.manifest, "utf8");
  refuses();
  expect(s.run([exe], "setup", "console", "--apply").out).not.toContain("--undo"); // it would remove the JIT registration
  expect(readFileSync(s.manifest, "utf8")).toBe(registered);
  expect(s.setup([exe], "console", "--undo")).toMatchObject({ code: 0, item: { change: "removed" } });
  expect(existsSync(s.manifest)).toBe(false);
  // The refusal comes before any look at the manifest, so a linked one gets the same remedy.
  symlinkSync(join(s.env.HOME, "nowhere"), s.manifest);
  refuses();
});
