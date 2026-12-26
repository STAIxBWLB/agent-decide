/** The single source of the CLI surface: help text is rendered from it, the parser reads its options and the help lint checks it. */
export type Group = "decide" | "evaluate" | "shadow log" | "registry" | "servers" | "setup";
export const GROUPS: readonly Group[] = ["decide", "evaluate", "shadow log", "registry", "servers", "setup"];

export interface CommandSpec {
  name: string;
  group: Group;
  /** Notation: <required>, [optional], a|b, ... (CLI output standard v1). */
  usage: string;
  /** One imperative verb phrase, ASCII, no trailing period, at most 60 characters. */
  summary: string;
  options: Record<string, "flag" | "value">;
  /** One short line per option (what it is for). */
  flags: Record<string, string>;
  /** One or two complete commands; every command that takes arguments has one. */
  examples: readonly string[];
  /** Long help: exit codes, endpoints and caveats that do not belong in the summary. */
  details?: string;
}

const json = { "--json": "flag" } as const;
const JSON_FLAG = { "--json": "print the result as JSON (never colored)" } as const;

export const COMMANDS: readonly CommandSpec[] = [
  {
    name: "ask", group: "decide",
    usage: "ask --question <file> (--state <text> | --state-file <file> | --state -) [--pii] [--current <id>] [--tags <a,b>] [--min-margin <x>] [--provider <name>] [--json]",
    summary: "ask one choice question",
    options: { "--question": "value", "--state": "value", "--state-file": "value", "--pii": "flag", "--current": "value", "--tags": "value", "--min-margin": "value", "--provider": "value", ...json },
    flags: {
      "--question": "question JSON file",
      "--state": "state text, or - to read it from stdin",
      "--state-file": "read the state from a file",
      "--pii": "state holds PII: ask on-prem providers only",
      "--current": "current option id to record in the shadow log",
      "--tags": "up to 8 unique comma-separated shadow tags",
      "--min-margin": "abstain below this margin, 0 to 1",
      "--provider": "provider name from config.json",
      ...JSON_FLAG,
    },
    examples: ["adec ask --question triage.json --state-file turn.txt", "git diff | adec ask --question review.json --state - --json"],
    details: "Exit 0 with a choice, 3 when abstaining, 2 on a usage or configuration error. A decision is a proposal; adec never applies it.",
  },
  {
    name: "route", group: "decide",
    usage: "route --request <file>|- [--json]",
    summary: "choose a model alias and effort from a policy",
    options: { "--request": "value", ...json },
    flags: { "--request": "route request JSON file, or - for stdin", ...JSON_FLAG },
    examples: ["adec route --request request.json"],
    details: "Exit 0 with a pick (a fallback included), 3 with no candidate. The CLI never pins; pins live in adec serve.",
  },
  {
    name: "route placement", group: "decide",
    usage: "route placement --request <file>|- [--json]",
    summary: "propose an account for the requested tool",
    options: { "--request": "value", ...json },
    flags: { "--request": "placement request JSON file, or - for stdin", ...JSON_FLAG },
    examples: ["adec route placement --request placement.json --json"],
    details: "Records a shadow proposal. Exit 0 with an account or 3 when no candidate is eligible.",
  },
  {
    name: "eval", group: "evaluate",
    usage: "eval (--question <file> | --policy <id>) --set <file> [--provider <name>] [--limit <n>] [--min-margin <x>] [--rows-out <file>] [--flip-question <file>] [--json]",
    summary: "replay a labelled JSONL set and report metrics",
    options: { "--question": "value", "--policy": "value", "--set": "value", "--provider": "value", "--limit": "value", "--min-margin": "value", "--rows-out": "value", "--flip-question": "value", ...json },
    flags: {
      "--question": "question JSON file",
      "--policy": "policy id for offline route-outcome JSONL",
      "--set": "labelled JSONL set (id, state, label, tags)",
      "--provider": "provider name from config.json",
      "--limit": "replay only the first n rows",
      "--min-margin": "abstain below this margin, 0 to 1",
      "--rows-out": "write per-row results to a new file",
      "--flip-question": "reworded question for flip agreement",
      ...JSON_FLAG,
    },
    examples: ["adec eval --question triage.json --set labelled.jsonl", "adec eval --question triage.json --set labelled.jsonl --rows-out a.jsonl"],
    details: "Writes no shadow records. PII rows are skipped for off-prem providers.",
  },
  {
    name: "eval compare", group: "evaluate",
    usage: "eval compare <a> <b> --seed <n> [--resamples <n>] [--fallback-to-a] [--json]",
    summary: "compare two per-row result files with paired tests",
    options: { "--seed": "value", "--resamples": "value", "--fallback-to-a": "flag", ...json },
    flags: { "--seed": "bootstrap seed, 0 to 4294967295 (required)", "--resamples": "bootstrap resamples (default 2000)",
      "--fallback-to-a": "also score B using A when B abstains", ...JSON_FLAG },
    examples: ["adec eval compare a.jsonl b.jsonl --seed 1", "adec eval compare a.jsonl b.jsonl --seed 1 --fallback-to-a"],
    details: "Use --rows-out files from eval or score. McNemar and the paired bootstrap compare A and B alone. The optional fallback summary is descriptive.",
  },
  {
    name: "predict", group: "evaluate",
    usage: "predict --question <file> --set <file> --rows-out <file> [--provider <name>] [--flip-question <file>]",
    summary: "replay an unlabelled set into prediction records",
    options: { "--question": "value", "--set": "value", "--rows-out": "value", "--provider": "value", "--flip-question": "value" },
    flags: {
      "--question": "question JSON file",
      "--set": "unlabelled JSONL set (id, state, tags)",
      "--rows-out": "write the prediction records to a new file",
      "--provider": "provider name from config.json",
      "--flip-question": "reworded question for flip agreement",
    },
    examples: ["adec predict --question triage.json --set unlabelled.jsonl --rows-out preds.jsonl"],
    details: "Label-free: reads no label, writes no shadow record and no metric. Score the records with adec score.",
  },
  {
    name: "score", group: "evaluate",
    usage: "score --rows <file> --labels <file> [--rows-out <file>] [--json]",
    summary: "score prediction records against labels",
    options: { "--rows": "value", "--labels": "value", "--rows-out": "value", ...json },
    flags: { "--rows": "prediction records from adec predict", "--labels": "labels JSONL: { id, label }", "--rows-out": "write per-row results to a new file", ...JSON_FLAG },
    examples: ["adec score --rows preds.jsonl --labels labels.jsonl"],
    details: "Joins by id and reports exactly as eval does.",
  },
  {
    name: "calibrate", group: "evaluate",
    usage: "calibrate (--question <file> | --policy <id>) --set <file> [--provider <name>] [--target-accuracy <x>] [--confirm] [--json]",
    summary: "fit a temperature and margin threshold",
    options: { "--question": "value", "--policy": "value", "--set": "value", "--provider": "value", "--target-accuracy": "value", "--confirm": "flag", ...json },
    flags: {
      "--question": "question JSON file",
      "--policy": "policy id for offline route-outcome JSONL",
      "--set": "labelled JSONL set, as for eval",
      "--provider": "provider name from config.json",
      "--target-accuracy": "accuracy to reach, 0 to 1 (default 0.9)",
      "--confirm": "save the fit (without it, a preview)",
      ...JSON_FLAG,
    },
    examples: ["adec calibrate --question triage.json --set labelled.jsonl", "adec calibrate --question triage.json --set labelled.jsonl --confirm"],
    details: "Saves only with --confirm. ask and mcp apply a saved fit from the next call, a running adec serve after SIGHUP.",
  },
  {
    name: "shadow label", group: "shadow log",
    usage: "shadow label <id> <label> [--json]",
    summary: "record the outcome of a shadow proposal",
    options: json, flags: JSON_FLAG,
    examples: ["adec shadow label 0f3a9c2e5b7d4e1f8a6b2c9d0e1f2a3b accepted"],
    details: "A decision takes one of its option ids or accepted, rejected, unknown; a route takes completed, failed, retried or unknown. A placement takes limit_hit or no_limit_hit.",
  },
  {
    name: "shadow report", group: "shadow log",
    usage: "shadow report [--json]",
    summary: "summarize shadow proposals and outcomes",
    options: json, flags: JSON_FLAG, examples: [],
  },
  {
    name: "shadow gate", group: "shadow log",
    usage: "shadow gate --gate <file> [--since <date>] [--json]",
    summary: "measure shadow evidence against gate thresholds",
    options: { "--gate": "value", "--since": "value", ...json },
    flags: { "--gate": "gate thresholds JSON file", "--since": "include rows from YYYY-MM-DD in UTC", ...JSON_FLAG },
    examples: ["adec shadow gate --gate gate.json --since 2026-12-01"],
    details: "Read-only evidence for a consumer switch. A person decides whether to change the switch.",
  },
  {
    name: "shadow export", group: "shadow log",
    usage: "shadow export --format jsonl [--cursor <token>]",
    summary: "export content-free shadow rows with a cursor",
    options: { "--format": "value", "--cursor": "value" },
    flags: { "--format": "output format (jsonl)", "--cursor": "resume from a previous trailer" },
    examples: ["adec shadow export --format jsonl"],
    details: "Read-only JSONL with an export trailer. Keep nextCursor only after consuming the rows and trailer.",
  },
  {
    name: "providers", group: "registry",
    usage: "providers [--check] [--json]",
    summary: "list configured providers, or test that each one answers",
    options: { "--check": "flag", ...json },
    flags: { "--check": "ask every provider one synthetic question", ...JSON_FLAG },
    examples: ["adec providers --check"],
    details: "Keys are never shown. --check writes no shadow row and exits 1 when a provider fails.",
  },
  {
    name: "models", group: "registry",
    usage: "models [--json]",
    summary: "show pinned model versions and calibration status",
    options: json, flags: JSON_FLAG, examples: [],
  },
  {
    name: "setup", group: "setup",
    usage: "setup claude|codex|kimi|pi|qwen|jcode|opencode|gemini|agy|all|console [--apply|--undo] [--root <dir>] [--json]",
    summary: "register adec mcp with a host or the console",
    options: { "--apply": "flag", "--undo": "flag", "--root": "value", ...json },
    flags: { "--apply": "write the entries and their receipts", "--undo": "restore what the receipts recorded", "--root": "absolute workspace directory (agy)", ...JSON_FLAG },
    examples: ["adec setup claude", "adec setup console --apply"],
    details: "Previews by default and writes nothing. Receipts go to ADEC_HOME/setup. all covers every host; agy needs --root and is skipped without it. console writes AGENTHUB_HOME/console/plugins/adec.json with the plugin's sha256; it needs the npm package, and a compiled adec accepts only --undo for it. Exit 1 when any target is refused.",
  },
  {
    name: "serve", group: "servers",
    usage: "serve [--port <n>] [--host 127.0.0.1|::1] [--persist-pins] [--proxy] [--upstream <name>]",
    summary: "run the loopback HTTP server",
    options: { "--port": "value", "--host": "value", "--persist-pins": "flag", "--proxy": "flag", "--upstream": "value" },
    flags: { "--port": "port to listen on, 0 to 65535", "--host": "loopback address to bind", "--persist-pins": "keep route pins across restarts (hashed keys)", "--proxy": "enable the local chat completions proxy", "--upstream": "limit proxy to this configured upstream" },
    examples: ["adec serve --port 8740", "adec serve --proxy --upstream gateway"],
    details: "Endpoints /v1/systemone, /v1/route, /v1/shadow/label and /v1/health; no authentication, loopback only. --proxy adds /v1/chat/completions. SIGHUP reloads configuration, policies and fits; SIGINT or SIGTERM stops. With --persist-pins, SIGHUP, SIGINT and SIGTERM write ADEC_HOME/runtime/route-pins.json.",
  },
  {
    name: "mcp", group: "servers",
    usage: "mcp [--listen <socket> [--idle-exit-ms <n>]]",
    summary: "run MCP over stdio or a Unix socket",
    options: { "--listen": "value", "--idle-exit-ms": "value" },
    flags: { "--listen": "listen on a Unix socket", "--idle-exit-ms": "stop after n milliseconds without sessions" },
    examples: ["adec mcp", "adec mcp --listen /tmp/adec.sock --idle-exit-ms 30000"],
    details: "Stdio uses the launch environment. Socket sessions use their own ADEC_HOME or HOME. stdout carries the protocol only in stdio mode.",
  },
  {
    name: "manifest", group: "servers",
    usage: "manifest [--json]",
    summary: "describe the package and its MCP tools",
    options: json, flags: JSON_FLAG, examples: ["adec manifest --json"],
    details: "Print the package version, shared MCP server, session environment keys and tool permissions.",
  },
];

/** Options accepted only in place of a command. */
export const TOP_LEVEL_FLAGS: Record<string, string> = { "--version": "print the package version" };

/** Options every command accepts; parsed before the command's own options. */
export const GLOBAL_FLAGS: Record<string, string> = {
  "--color": "color: auto, always or never (default auto)",
  "--help": "show this command's help (also -h)",
};
