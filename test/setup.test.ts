import { expect, test } from "bun:test";
import { applyEntry, planEntry, resolveHostPaths } from "@staix/agent-hosts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, EXIT, type Io } from "../src/cli.ts";
import { UsageError } from "../src/contract.ts";
import { PLUGIN_MODULE, setup } from "../src/setup.ts";
import { tempDir } from "./fakes.ts";

/** A sandbox: HOME, AGENTHUB_HOME and ADEC_HOME are temp directories; no real host file is ever touched. */
function sandbox() {
  const base = realpathSync(tempDir());
  const env = { HOME: join(base, "home"), AGENTHUB_HOME: join(base, "hub"), ADEC_HOME: join(base, "adec") };
  for (const d of Object.values(env)) mkdirSync(d, { recursive: true });
  return { base, env };
}
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out[p] = readFileSync(p, "utf8"); } };
  walk(dir);
  return out;
};
async function cli(env: Record<string, string>, argv: string[]) {
  const out: string[] = [], err: string[] = [];
  const io: Io = { out: x => out.push(x), err: x => err.push(x), env: { ...env, LANG: "en_US.UTF-8" } };
  return { code: await main(argv, io), out: out.join("\n"), err: err.join("\n") };
}

test("AC2: a preview writes nothing, for every host and the console", async () => {
  const { base, env } = sandbox();
  for (const t of ["all", "console", "claude"]) {
    const r = await cli(env, ["setup", t, "--json"]);
    expect(r.code).toBe(EXIT.ok);
    const report = JSON.parse(r.out);
    expect(report.mode).toBe("preview");
    for (const i of report.items) expect(["add", "skipped"]).toContain(i.change);
  }
  expect(Object.keys(snapshot(base))).toEqual([]);
  const human = await cli(env, ["setup", "claude"]);
  expect(human.out).toContain("Nothing was written");
  expect(human.out).toContain("adec setup claude --apply");
});

test("setup reports suite ownership in preview and apply without changing files", async () => {
  const { base, env } = sandbox();
  const suiteEnv = { ...env, AGENT_SUITE_HOME: join(base, "suite") };
  const receiptDir = join(suiteEnv.AGENT_SUITE_HOME, "receipts");
  mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
  const paths = resolveHostPaths({ home: env.HOME, env: suiteEnv, hosts: ["claude"] });
  const plan = planEntry({ host: "claude", paths, name: "adec", owner: "asuite", entry: { command: "adec", args: ["mcp"] } });
  if (plan.change === "refused") throw new Error(plan.reason);
  applyEntry(plan, { receiptDir, env: suiteEnv });
  const before = snapshot(base);
  for (const flags of [[], ["--apply"]]) {
    const json = await cli(suiteEnv, ["setup", "claude", ...flags, "--json"]);
    expect(json.code).toBe(EXIT.error);
    expect(JSON.parse(json.out).items[0]).toMatchObject({ change: "refused", code: "suite-managed" });
    const human = await cli(suiteEnv, ["setup", "claude", ...flags]);
    expect(human.out).toContain("suite-managed");
  }
  expect(snapshot(base)).toEqual(before);
});

test("Kimi setup reads KIMI_CODE_HOME literally", async () => {
  const { base, env } = sandbox();
  const custom = join(base, "custom-kimi");
  for (const override of [` ${custom}`, " "]) {
    const refused = await cli({ ...env, KIMI_CODE_HOME: override }, ["setup", "kimi", "--json"]);
    expect(refused.code).toBe(EXIT.error);
    expect(JSON.parse(refused.out).items[0]).toMatchObject({ change: "refused", code: "relative-override" });
  }
  for (const [override, directory] of [["", join(env.HOME, ".kimi-code")], [custom, custom]] as const) {
    const preview = await cli({ ...env, KIMI_CODE_HOME: override }, ["setup", "kimi", "--json"]);
    expect(preview.code).toBe(EXIT.ok);
    expect(JSON.parse(preview.out).items[0]).toMatchObject({ change: "add", file: join(directory, "mcp.json") });
  }
  expect(snapshot(base)).toEqual({});
});

test("AC2: --apply writes receipted entries for each host; --undo restores the prior file bytes", async () => {
  const { env } = sandbox();
  // A pre-existing claude file with another server must come back byte for byte.
  const claude = join(env.HOME, ".claude.json");
  const prior = JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }, null, 2) + "\n";
  writeFileSync(claude, prior);
  const root = join(env.HOME, "ws");
  mkdirSync(root);
  const applied = await cli(env, ["setup", "all", "--apply", "--root", root, "--json"]);
  expect(applied.code).toBe(EXIT.ok);
  const items = JSON.parse(applied.out).items as { target: string; change: string; file: string }[];
  expect(items.map(i => i.target)).toEqual(["claude", "codex", "kimi", "pi", "qwen", "jcode", "opencode", "gemini", "agy"]);
  for (const i of items) { expect(["add", "replace"]).toContain(i.change); expect(i.file.startsWith(env.HOME)).toBe(true); }
  const entry = JSON.parse(readFileSync(claude, "utf8")).mcpServers.adec;
  expect(entry.command).toBe(process.execPath);
  expect(entry.args.at(-1)).toBe("mcp");
  expect(entry.env).toEqual({ ADEC_HOME: env.ADEC_HOME });
  expect(JSON.parse(readFileSync(claude, "utf8")).mcpServers.other).toEqual({ command: "x" });
  expect((Bun.TOML.parse(readFileSync(join(env.HOME, ".codex", "config.toml"), "utf8")) as any).mcp_servers.adec.args.at(-1)).toBe("mcp");
  expect(readdirSync(join(env.ADEC_HOME, "setup")).filter(f => f.startsWith("entry-")).length).toBe(9);
  // A second apply is unchanged.
  expect(JSON.parse((await cli(env, ["setup", "claude", "--apply", "--json"])).out).items[0].change).toBe("unchanged");

  const undone = await cli(env, ["setup", "all", "--undo", "--root", root, "--json"]);
  expect(undone.code).toBe(EXIT.ok);
  expect(readFileSync(claude, "utf8")).toBe(prior);
  for (const i of JSON.parse(undone.out).items) expect(["restored", "removed"]).toContain(i.change);
  // Undo without receipts is a no-op.
  expect(JSON.parse((await cli(env, ["setup", "claude", "--undo", "--json"])).out).items[0]).toMatchObject({ change: "unchanged", code: "no-receipt" });
});

test("AC2: console writes the plugin manifest with the module sha256; undo removes it or restores the prior one", async () => {
  const { env } = sandbox();
  const file = join(env.AGENTHUB_HOME, "console", "plugins", "adec.json");
  expect((await cli(env, ["setup", "console", "--apply"])).code).toBe(EXIT.ok);
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  expect(manifest).toEqual({ api: 1, tool: "adec", module: PLUGIN_MODULE, sha256: createHash("sha256").update(readFileSync(PLUGIN_MODULE)).digest("hex") });
  expect((await cli(env, ["setup", "console", "--undo"])).code).toBe(EXIT.ok);
  expect(existsSync(file)).toBe(false);

  writeFileSync(file, "{\"api\":1,\"tool\":\"adec\",\"module\":\"/old\",\"sha256\":\"x\"}\n");
  expect(JSON.parse((await cli(env, ["setup", "console", "--apply", "--json"])).out).items[0].change).toBe("replace");
  expect((await cli(env, ["setup", "console", "--undo"])).code).toBe(EXIT.ok);
  expect(readFileSync(file, "utf8")).toContain("/old");

  // An edit after apply is not overwritten by undo.
  await cli(env, ["setup", "console", "--apply"]);
  writeFileSync(file, "{}\n");
  const r = await cli(env, ["setup", "console", "--undo", "--json"]);
  expect(r.code).toBe(EXIT.error);
  expect(JSON.parse(r.out).items[0]).toMatchObject({ change: "refused", code: "managed-entry-changed" });
  expect(readFileSync(file, "utf8")).toBe("{}\n");
});

test("a changed host entry is refused on undo; a malformed host file is refused, exit 1, never overwritten", async () => {
  const { env } = sandbox();
  await cli(env, ["setup", "jcode", "--apply"]);
  const f = join(env.HOME, ".jcode", "mcp.json");
  const edited = JSON.parse(readFileSync(f, "utf8"));
  edited.servers.adec.args = ["changed"];
  writeFileSync(f, JSON.stringify(edited));
  const u = await cli(env, ["setup", "jcode", "--undo", "--json"]);
  expect(u.code).toBe(EXIT.error);
  expect(JSON.parse(u.out).items[0].change).toBe("refused");
  writeFileSync(join(env.HOME, ".claude.json"), "{not json");
  const a = await cli(env, ["setup", "claude", "--apply"]);
  expect(a.code).toBe(EXIT.error);
  expect(readFileSync(join(env.HOME, ".claude.json"), "utf8")).toBe("{not json");
});

test("usage: unknown target, --apply with --undo, relative --root, agy without --root", async () => {
  const { env } = sandbox();
  expect((await cli(env, ["setup", "vim"])).code).toBe(EXIT.usage);
  expect((await cli(env, ["setup"])).code).toBe(EXIT.usage);
  expect((await cli(env, ["setup", "claude", "--apply", "--undo"])).code).toBe(EXIT.usage);
  expect((await cli(env, ["setup", "claude", "--root", "rel"])).code).toBe(EXIT.usage);
  expect((await cli(env, ["setup", "agy"])).code).toBe(EXIT.usage);
  await expect(setup({ target: "claude", adecHome: "rel" })).rejects.toThrow(UsageError);
});
