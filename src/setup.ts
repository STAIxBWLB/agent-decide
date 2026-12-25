/**
 * adec setup (#19 T3): register `adec mcp` with coding hosts through @staix/agent-hosts (the only importer, see
 * scripts/check-boundary.ts), and register the console plugin with agent-console. Preview by default; --apply writes
 * with a receipt under ADEC_HOME/setup; --undo restores what the receipt recorded. Nothing is written in a preview.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { applyEntry, EntryRefusal, HOSTS, planEntry, realPath, resolveHostPaths, undoEntry, type HostId } from "@staix/agent-hosts";
import { UsageError } from "./contract.ts";

export const SETUP_HOSTS = ["claude", "codex", "kimi", "pi", "qwen", "jcode", "opencode", "gemini", "agy"] as const satisfies readonly HostId[];
export const SETUP_TARGETS = [...SETUP_HOSTS, "all", "console"] as const;
export type SetupTarget = (typeof SETUP_TARGETS)[number];
export type SetupMode = "preview" | "apply" | "undo";
/** The MCP server name in every host file. */
export const ENTRY_NAME = "adec";

export interface SetupOptions {
  target: SetupTarget;
  mode?: SetupMode;
  /** ADEC_HOME: receipts go to ADEC_HOME/setup. */
  adecHome: string;
  /** Environment for host path overrides (HOME, CLAUDE_CONFIG_DIR, ...) and AGENTHUB_HOME. Default process.env. */
  env?: Record<string, string | undefined>;
  /** Absolute workspace root for project-scoped files (agy); agy is skipped without it. */
  root?: string;
}
export interface SetupItem {
  target: HostId | "console";
  change: "add" | "replace" | "remove" | "unchanged" | "restored" | "removed" | "refused" | "skipped";
  file?: string;
  /** A refusal or no-op code (agent-hosts REFUSAL_CODES, UNDO_NOOP_CODES, or adec's own). */
  code?: string;
  reason?: string;
}
export interface SetupReport { target: SetupTarget; mode: SetupMode; receiptDir: string; items: SetupItem[] }

/** Validate setup options the same way for the CLI and the library. */
export function parseSetupOptions(raw: unknown): Required<Pick<SetupOptions, "target" | "mode" | "adecHome">> & Pick<SetupOptions, "env" | "root"> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new UsageError("setup options: give an object");
  const o = raw as Record<string, unknown>;
  const allowed = ["target", "mode", "adecHome", "env", "root"];
  const unknown = Object.keys(o).filter(k => !allowed.includes(k));
  if (unknown.length) throw new UsageError(`setup options: remove ${unknown.join(", ")}`);
  if (typeof o.target !== "string" || !(SETUP_TARGETS as readonly string[]).includes(o.target)) throw new UsageError(`setup: name a target: ${SETUP_TARGETS.join(", ")}`);
  if (o.mode !== undefined && o.mode !== "preview" && o.mode !== "apply" && o.mode !== "undo") throw new UsageError("setup options.mode: use preview, apply or undo");
  if (typeof o.adecHome !== "string" || !isAbsolute(o.adecHome)) throw new UsageError("setup options.adecHome: give the absolute ADEC_HOME directory");
  if (o.env !== undefined && (typeof o.env !== "object" || o.env === null || Array.isArray(o.env))) throw new UsageError("setup options.env: give an environment object, or leave it out");
  if (o.root !== undefined && (typeof o.root !== "string" || !isAbsolute(o.root))) throw new UsageError("setup: --root must be an absolute directory");
  if (o.target === "agy" && o.root === undefined) throw new UsageError("setup agy: Antigravity reads a project file; pass --root with the absolute workspace directory");
  return {
    target: o.target as SetupTarget, mode: (o.mode as SetupMode | undefined) ?? "preview", adecHome: o.adecHome,
    ...(o.env === undefined ? {} : { env: o.env as Record<string, string | undefined> }), ...(o.root === undefined ? {} : { root: o.root as string }),
  };
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const SRC = import.meta.dir; // a file path; URL.pathname would keep escapes such as %20
/** The plugin module the console loads, and the bootstrap a host runs. */
export const PLUGIN_MODULE = join(SRC, "ui", "plugin.ts");
const BIN = join(SRC, "..", "bin", "adec.js");

/** True inside a `bun build --compile` executable, whose modules live under Bun's virtual root (#72). */
const compiledBuild = () => import.meta.dir.startsWith("/$bunfs/");

/** The host entry: this executable, or this Bun with this package's bootstrap, runs `mcp`; ADEC_HOME is passed when it is set. */
function mcpEntry(host: HostId, env: Record<string, string | undefined>): Record<string, unknown> {
  const command = process.execPath, args = compiledBuild() ? ["mcp"] : [BIN, "mcp"], vars = env.ADEC_HOME ? { ADEC_HOME: env.ADEC_HOME } : undefined;
  // OpenCode ignores an entry in the form the other hosts read (#77).
  if (host === "opencode") return { type: "local", command: [command, ...args], enabled: true, ...(vars ? { environment: vars } : {}) };
  return { command, args, ...(vars ? { env: vars } : {}) };
}

function hostItem(host: HostId, mode: SetupMode, home: string, env: Record<string, string | undefined>, receiptDir: string, root: string | undefined): SetupItem {
  if (host === "agy" && root === undefined) return { target: host, change: "skipped", code: "no-root", reason: "Antigravity reads a project file; pass --root" };
  let paths;
  try {
    paths = resolveHostPaths({ home, env, hosts: [host], ...(host === "agy" ? { workspaceRoot: realPath(root!), scopes: ["project"] as const } : {}) });
  } catch (e) { return { target: host, change: "refused", code: "path", reason: e instanceof Error ? e.message : "cannot resolve the host file" }; }
  try {
    if (mode === "undo") {
      const r = undoEntry({ host, paths, name: ENTRY_NAME, receiptDir });
      return { target: host, change: r.change, file: r.file, ...(r.code ? { code: r.code } : {}) };
    }
    const plan = planEntry({ host, paths, name: ENTRY_NAME, entry: mcpEntry(host, env) });
    if (plan.change === "refused") return { target: host, change: "refused", code: plan.code, reason: plan.reason, ...(plan.file ? { file: plan.file } : {}) };
    if (mode === "preview") return { target: host, change: plan.change, file: plan.file };
    mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
    const r = applyEntry(plan, { receiptDir, env });
    return { target: host, change: r.change, file: r.file };
  } catch (e) {
    if (e instanceof EntryRefusal) return { target: host, change: "refused", code: e.code, reason: e.reason, ...(e.file ? { file: e.file } : {}) };
    return { target: host, change: "refused", code: "error", reason: e instanceof Error ? e.message : "unexpected error" };
  }
}

interface ConsoleReceipt { v: 1; file: string; before: string | null; after: string }

/** The console manifest: $AGENTHUB_HOME/console/plugins/adec.json with the sha256 of the plugin module. */
function consoleItem(mode: SetupMode, home: string, env: Record<string, string | undefined>, receiptDir: string): SetupItem {
  const file = join(env.AGENTHUB_HOME || join(home, ".agenthub"), "console", "plugins", `${ENTRY_NAME}.json`);
  // Before any look at the manifest, and decided by the build rather than by a failed read: with `--asset=src/ui` the read succeeds, but the path exists only inside the executable.
  if (mode !== "undo" && compiledBuild()) return { target: "console", change: "refused", file, code: "compiled-build", reason: "agent-console imports the plugin from disk and the compiled executable has no plugin file; run adec setup console from the npm package, or let asuite register it" };
  const receiptFile = join(receiptDir, "console.json");
  const read = () => (existsSync(file) ? readFileSync(file, "utf8") : null);
  const linked = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
  if (linked(file)) return { target: "console", change: "refused", file, code: "linked-path", reason: "the manifest path is a symbolic link" };
  const publish = (text: string | null) => {
    if (text === null) { rmSync(file, { force: true }); return; }
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o644 });
    renameSync(tmp, file);
  };
  const current = read();
  if (mode === "undo") {
    if (!existsSync(receiptFile)) return { target: "console", change: "unchanged", file, code: "no-receipt" };
    const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as ConsoleReceipt;
    if (current !== receipt.after) return { target: "console", change: "refused", file, code: "managed-entry-changed", reason: "the manifest changed since adec setup wrote it; resolve it by hand" };
    publish(receipt.before);
    rmSync(receiptFile);
    return { target: "console", change: receipt.before === null ? "removed" : "restored", file };
  }
  let moduleSha: string;
  try { moduleSha = sha(readFileSync(PLUGIN_MODULE)); } catch { return { target: "console", change: "refused", file, code: "no-plugin", reason: "the plugin module is missing from this install" }; }
  const after = JSON.stringify({ api: 1, tool: ENTRY_NAME, module: PLUGIN_MODULE, sha256: moduleSha }, null, 2) + "\n";
  const change = current === after ? "unchanged" : current === null ? "add" : "replace";
  if (mode === "preview" || change === "unchanged") return { target: "console", change, file };
  mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
  // A second apply keeps the first receipt's baseline, so undo returns to the state before adec setup.
  const before = existsSync(receiptFile) ? (JSON.parse(readFileSync(receiptFile, "utf8")) as ConsoleReceipt).before : current;
  writeFileSync(receiptFile, JSON.stringify({ v: 1, file, before, after } satisfies ConsoleReceipt) + "\n", { mode: 0o600 });
  publish(after);
  return { target: "console", change, file };
}

/** Preview, apply or undo adec's host entries and console manifest. Each target reports on its own; one refusal does not stop the rest. */
export async function setup(options: SetupOptions): Promise<SetupReport> {
  const o = parseSetupOptions(options);
  const env = o.env ?? process.env;
  const homeRaw = env.HOME || homedir();
  let home: string;
  try { home = realPath(homeRaw); } catch { throw new UsageError("setup: the home directory does not exist; set HOME"); }
  const receiptDir = join(o.adecHome, "setup");
  const hosts: readonly HostId[] = o.target === "all" ? SETUP_HOSTS : o.target === "console" ? [] : [o.target];
  const items = hosts.filter(h => h in HOSTS).map(h => hostItem(h, o.mode, home, env, receiptDir, o.root));
  if (o.target === "console") items.push(consoleItem(o.mode, home, env, receiptDir));
  return { target: o.target, mode: o.mode, receiptDir, items };
}
