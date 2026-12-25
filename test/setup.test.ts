import { expect, test } from "bun:test";
import { applyEntry, planEntry, resolveHostPaths } from "@staix/agent-hosts";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const snapshot = (dir: string): Record<string, Buffer> => {
  const out: Record<string, Buffer> = {};
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out[p] = readFileSync(p); } };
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

function writeSuiteReceipt(receiptDir: string, env: Record<string, string>): void {
  mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
  const paths = resolveHostPaths({ home: env.HOME!, env, hosts: ["claude"] });
  const plan = planEntry({ host: "claude", paths, name: "adec", owner: "asuite", entry: { command: "adec", args: ["mcp"] } });
  if (plan.change === "refused") throw new Error(plan.reason);
  applyEntry(plan, { receiptDir, env });
}

test("setup reports suite ownership in preview and apply without changing files", async () => {
  const { base, env } = sandbox();
  const suiteEnv = { ...env, AGENT_SUITE_HOME: join(base, "suite") };
  writeSuiteReceipt(join(suiteEnv.AGENT_SUITE_HOME, "receipts"), suiteEnv);
  const before = snapshot(base);
  for (const flags of [[], ["--apply"]]) {
    const json = await cli(suiteEnv, ["setup", "claude", ...flags, "--json"]);
    expect(json.code).toBe(EXIT.error);
    expect(JSON.parse(json.out).items[0]).toMatchObject({ change: "refused", code: "suite-managed" });
    const human = await cli(suiteEnv, ["setup", "claude", ...flags]);
    expect(human.out).toContain("suite-managed");
    expect(human.out).not.toContain("--undo"); // nothing was written, so there is nothing to undo
  }
  expect(snapshot(base)).toEqual(before);
});

test.each(["suite-managed", "relative-override", "invalid-receipt"])(
  "setup undo preserves the config and receipts for %s",
  async code => {
    const { base, env } = sandbox();
    const suiteEnv = { ...env, AGENT_SUITE_HOME: join(base, "suite") };
    const receiptDir = join(suiteEnv.AGENT_SUITE_HOME, "receipts");
    expect((await cli(suiteEnv, ["setup", "claude", "--apply"])).code).toBe(EXIT.ok);
    writeSuiteReceipt(receiptDir, suiteEnv);

    const [name] = readdirSync(receiptDir).filter(file => file.startsWith("entry-"));
    if (!name) throw new Error("Expected an asuite receipt");
    const receipt = join(receiptDir, name);
    const linkedTarget = join(base, "linked-receipt.json");
    if (code === "invalid-receipt") {
      renameSync(receipt, linkedTarget);
      symlinkSync(linkedTarget, receipt);
    }
    const undoEnv = code === "relative-override" ? { ...suiteEnv, AGENT_SUITE_HOME: "relative-suite-home" } : suiteEnv;
    const before = snapshot(base);
    const refused = await cli(undoEnv, ["setup", "claude", "--undo", "--json"]);
    expect(refused.code).toBe(EXIT.error);
    const item = JSON.parse(refused.out).items[0];
    expect(item).toMatchObject({ change: "refused", code });
    if (code === "suite-managed") expect(item.reason).toContain("run asuite sync");
    expect(snapshot(base)).toEqual(before);

    const noReceiptEnv = { ...undoEnv, ADEC_HOME: join(base, "fresh-adec") };
    const noReceipt = await cli(noReceiptEnv, ["setup", "claude", "--undo", "--json"]);
    expect(noReceipt.code).toBe(EXIT.ok);
    expect(JSON.parse(noReceipt.out).items[0]).toMatchObject({ change: "unchanged", code: "no-receipt" });
    const human = await cli(noReceiptEnv, ["setup", "claude", "--undo"]);
    expect(human.out).toContain("claude: unchanged (no-receipt)");
    expect(snapshot(base)).toEqual(before);
    if (code === "invalid-receipt") expect(readlinkSync(receipt)).toBe(linkedTarget);
  },
);

test("OpenCode gets a local server entry with one command array, also over an entry in the old form", async () => {
  const { env } = sandbox(), { ADEC_HOME, ...bare } = env;
  const file = join(env.HOME, ".config", "opencode", "opencode.json"), bin = realpathSync(join(import.meta.dir, "..", "bin", "adec.js"));
  const prior = JSON.stringify({ username: "fixture", mcp: { other: { type: "local", command: ["x"], enabled: true }, adec: { command: process.execPath, args: [bin, "mcp"] } } });
  mkdirSync(join(file, ".."), { recursive: true });
  const local = { type: "local", command: [process.execPath, bin, "mcp"], enabled: true };
  for (const [e, want] of [[env, { ...local, environment: { ADEC_HOME } }], [bare, local]] as const) {
    writeFileSync(file, prior);
    const setup = async (flag: string) => JSON.parse((await cli(e, ["setup", "opencode", flag, "--json"])).out).items[0].change;
    expect(await setup("--apply")).toBe("replace");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...JSON.parse(prior), mcp: { ...JSON.parse(prior).mcp, adec: want } });
    expect(await setup("--apply")).toBe("unchanged");
    await setup("--undo");
    expect(readFileSync(file, "utf8")).toBe(prior);
  }
});

test("setup registers the real file path from an install directory with a space and Korean characters", () => {
  const { base, env } = sandbox(), repo = join(import.meta.dir, ".."), install = join(base, "설치 폴더"), bin = join(install, "bin", "adec.js");
  for (const part of ["bin", "src", "package.json"]) cpSync(join(repo, part), join(install, part), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(install, "node_modules"));
  for (const target of ["claude", "opencode", "console"]) {
    const r = Bun.spawnSync([process.execPath, bin, "setup", target, "--apply", "--json"], { cwd: base, env });
    expect({ target, code: r.exitCode, err: r.stderr.toString() }).toEqual({ target, code: 0, err: "" });
  }
  const read = (...path: string[]) => JSON.parse(readFileSync(join(...path), "utf8"));
  expect(read(env.HOME, ".claude.json").mcpServers.adec.args).toEqual([bin, "mcp"]);
  expect(read(env.HOME, ".config", "opencode", "opencode.json").mcp.adec.command).toEqual([process.execPath, bin, "mcp"]);
  expect(readFileSync(join(env.AGENTHUB_HOME, "console", "plugins", "adec.json"), "utf8")).toContain(join(install, "src", "ui", "plugin.ts"));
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

test("setup suggests commands with the root they need, and undo only for the targets that apply changed", async () => {
  const { env } = sandbox();
  const root = join(env.HOME, "ws");
  mkdirSync(root);
  const preview = async (...args: string[]) => (await cli(env, ["setup", ...args])).out;
  expect(await preview("claude")).toMatch(/adec setup claude --apply$/m);
  expect(await preview("agy", "--root", root)).toContain("adec setup agy --apply --root <dir>");
  expect(await preview("all", "--root", root)).toContain("adec setup all --apply --root <dir>");
  expect(await preview("all")).toMatch(/adec setup all --apply$/m); // agy is skipped without a root
  const footer = async (...args: string[]) => (await cli(env, ["setup", ...args, "--apply"])).out.replace(/\s+/g, " ");
  expect(await footer("claude")).toContain("undo with adec setup claude --undo.");
  expect(await footer("claude")).not.toContain("--undo"); // unchanged: undo would remove the registration above
  mkdirSync(join(env.HOME, ".jcode"));
  writeFileSync(join(env.HOME, ".jcode", "mcp.json"), "{not json");
  const mixed = await footer("all", "--root", root); // claude unchanged, jcode refused, the rest added
  expect(mixed).toContain("undo with adec setup codex --undo, adec setup kimi --undo");
  expect(mixed).toContain("adec setup agy --undo --root <dir>.");
  for (const target of ["all", "claude", "jcode"]) expect(mixed).not.toContain(`adec setup ${target} --undo`);
  await cli(env, ["setup", "all", "--undo", "--root", root]);
  rmSync(join(env.HOME, ".jcode", "mcp.json"));
  expect(await footer("all", "--root", root)).toContain("undo with adec setup all --undo --root <dir>.");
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
