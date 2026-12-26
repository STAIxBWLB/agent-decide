// The one human-output module (#10, CLI output standard v1 via @staix/cli-output). Color, markers, wrapping and
// error lines come from the package; no other file in src/ imports it or writes terminal codes (scripts/check-boundary.ts).
import { asciiMarkers, cellWidth, errorSpans, markerCell, paint, Report, resolveColor, streamEnv, streamWidth, wrap, type Span } from "@staix/cli-output";
import type { RouteOutcomeCalibration, RouteOutcomeEvaluation } from "./route-outcome.ts";
import type { PlacementDecision } from "./place.ts";
import type { PlacementReport, ProviderHealth } from "./shadow.ts";
import type { CompareReport } from "./eval.ts";
import type { manifest } from "./mcp.ts";

export const TOOL = "adec";

/** Decided once per run and per stream: stdout and stderr each get their own color decision. */
export interface OutputPolicy { color: { out: boolean; err: boolean }; ascii: boolean; width: number | undefined; tty: { out: boolean; err: boolean } }

export interface Terminal { out: boolean; err: boolean; columns?: number }

/** Resolve `--color` (undefined = auto) against the environment; an invalid value is returned as an Error. */
export function outputPolicy(flag: string | undefined, env: Record<string, string | undefined>, tty: Terminal): OutputPolicy | Error {
  const out = resolveColor(flag, streamEnv(tty.out, env), TOOL), err = resolveColor(flag, streamEnv(tty.err, env), TOOL);
  if (out instanceof Error) return out;
  if (err instanceof Error) return err;
  return { color: { out, err }, ascii: asciiMarkers(env), width: streamWidth(tty.out, tty.columns, env), tty: { out: tty.out, err: tty.err } };
}

/** Human text for stdout: terminal sequences removed, wrapped to the stream width when one is known. */
export function text(value: string, policy: OutputPolicy): string {
  return wrap(value, policy.width).join("\n");
}

/** `adec: <message>` on stderr, with the fail marker when stderr is a TTY (piped stderr keeps the plain form). */
export function errorText(message: string, policy: OutputPolicy, next?: string): string {
  // The next command moves out of the prose onto its own `→` line (`->` under ASCII); the library message keeps it inline.
  const why = next === undefined ? message : withoutNext(message, next);
  return errorSpans(TOOL, why, "", { tty: policy.tty.err, ascii: policy.ascii, ...(next === undefined ? {} : { next }) }, policy.tty.err ? policy.width : undefined)
    .map(line => paint(line, policy.color.err)).join("\n");
}

/** Drop a trailing `; see <next>` or ` (see <next>)` clause; any other message is returned unchanged. */
export function withoutNext(message: string, next: string): string {
  for (const tail of [`; see ${next}`, ` (see ${next})`]) if (message.endsWith(tail)) return message.slice(0, -tail.length);
  return message;
}

const HELP_WIDTH = 80;
const lineWidth = (policy: OutputPolicy) => Math.min(policy.width ?? HELP_WIDTH, HELP_WIDTH);
const section = (title: string): Span[] => [{ text: title, role: "section" }];
/** Two aligned columns `  <key>  <text>`, the text wrapped under its own column. */
function columns(rows: readonly [string, string][], width: number, keyRole: "key" | "accent" = "key"): Span[][] {
  const keyWidth = Math.max(0, ...rows.map(([k]) => cellWidth(k))), lead = 2 + keyWidth + 2, out: Span[][] = [];
  for (const [key, value] of rows) {
    const wrapped = wrap(value, Math.max(20, width - lead), 0);
    wrapped.forEach((line, i) => out.push(i
      ? [{ text: " ".repeat(lead) + line }]
      : [{ text: "  " }, { text: key + " ".repeat(keyWidth - cellWidth(key)), role: keyRole }, { text: `  ${line}` }]));
  }
  return out;
}
const indented = (value: string, width: number, hang = 4): Span[][] => wrap(`  ${value}`, width, hang).map(line => [{ text: line }]);
const render = (lines: Span[][], policy: OutputPolicy) => lines.map(line => paint(line, policy.color.out)).join("\n");

export interface HelpCommandSpec { name: string; group: string; usage: string; summary: string; flags: Record<string, string>; examples: readonly string[]; details?: string; options: Record<string, "flag" | "value"> }

/** `adec help`: command groups, each command as `  <name>  <summary>`, the flags used without a command, then the configuration line and a getting-started pointer. */
export function helpOverview(commands: readonly HelpCommandSpec[], groups: readonly string[], topLevelFlags: Record<string, string>, policy: OutputPolicy): string {
  const width = lineWidth(policy), lines: Span[][] = [[{ text: `Usage: ${TOOL} <command> [<args>] [--color=auto|always|never]`, role: "header" }]];
  for (const group of groups) {
    const rows = commands.filter(c => c.group === group).map(c => [c.name, c.summary] as [string, string]);
    if (rows.length) lines.push([], section(group[0]!.toUpperCase() + group.slice(1)), ...columns(rows, width));
  }
  lines.push([], section("Flags"), ...columns(Object.entries(topLevelFlags), width));
  lines.push([], ...wrap("Configuration: $ADEC_HOME/config.json (default ~/.adec).", width, 0).map(t => [{ text: t, role: "hint" as const }]),
    ...wrap(`Run '${TOOL} help <command>' for flags and examples. Start with '${TOOL} help ask'.`, width, 0).map(t => [{ text: t, role: "hint" as const }]));
  return render(lines, policy);
}

/** `adec help <command>`, `adec <command> --help` and `-h`: usage, description, flags, examples, details. */
export function helpCommand(command: HelpCommandSpec, globalFlags: Record<string, string>, policy: OutputPolicy): string {
  const width = lineWidth(policy);
  const flagLabel = (flag: string) => command.options[flag] === "value" ? `${flag} ${valueShape(command.usage, flag)}` : flag;
  const flagRows = Object.keys(command.options).map(f => [flagLabel(f), command.flags[f] ?? ""] as [string, string]);
  const globals = Object.entries(globalFlags).map(([f, d]) => [f === "--color" ? "--color <when>" : f, d] as [string, string]);
  const lines: Span[][] = [section("Usage"), ...indented(`${TOOL} ${command.usage}`, width), [], section("Description"), ...indented(command.summary, width, 0)];
  lines.push([], section(`Flags (${flagRows.length + globals.length})`), ...columns([...flagRows, ...globals], width));
  if (command.examples.length) lines.push([], section("Examples"), ...command.examples.flatMap(e => indented(e, width)));
  if (command.details) lines.push([], section("Details"), ...indented(command.details, width, 0));
  return render(lines, policy);
}

/** The value shape a usage writes after a flag, for example `<file>` for `--question <file>`. */
export function valueShape(usage: string, flag: string): string {
  const m = new RegExp(`${flag.replace(/[-]/g, "\\-")} (<[^>]+>(?:\\|-)?|[^\\s\\]\\)|]+)`).exec(usage);
  return m?.[1] ?? "<value>";
}

/** A usage error: the message line, then `Usage: ...` and `Run 'adec help <command>' for details.` on their own lines. */
export function usageErrorText(message: string, context: { usage?: string; help?: string } | undefined, policy: OutputPolicy, next?: string): string {
  const lines = [errorText(message, policy, next)];
  if (context) {
    const width = policy.tty.err ? lineWidth(policy) : HELP_WIDTH;
    if (context.usage) lines.push(...wrap(`Usage: ${TOOL} ${context.usage}`, width, 4));
    lines.push(`Run '${TOOL} help${context.help ? ` ${context.help}` : ""}' for details.`);
  }
  return lines.join("\n");
}

// ---- Human reports (#14 T3). Ids, counts and metrics only: never state, instructions, option descriptions or keys. ----

const fmt = (n: number | null | undefined, digits = 3) => (n === null || n === undefined ? "-" : n.toFixed(digits));
const report = (policy: OutputPolicy) => new Report(lineWidth(policy), policy.ascii);
const done = (r: Report, policy: OutputPolicy) => r.render(policy.color.out).join("\n");

/** `47s ago`, `5m ago`, `3h ago`, `12d ago`; `in ...` for a future time. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "-";
  const s = Math.round((now - t) / 1000), a = Math.abs(s);
  const v = a < 60 ? `${a}s` : a < 3600 ? `${Math.floor(a / 60)}m` : a < 86_400 ? `${Math.floor(a / 3600)}h` : `${Math.floor(a / 86_400)}d`;
  return s >= 0 ? `${v} ago` : `in ${v}`;
}
/** Shorten a long token in the middle with `...`, keeping both ends (paths and URLs). */
export function middle(value: string, width: number): string {
  if (cellWidth(value) <= width || width < 5) return value;
  const chars = [...value], keep = width - 3, left = Math.ceil(keep / 2);
  return chars.slice(0, left).join("") + "..." + chars.slice(chars.length - (keep - left)).join("");
}
const counts = (o: Record<string, number>): [string, string][] => Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => [k, String(n)]);
const decider = (d: { provider: string; model: string; version?: string }) => `${d.provider}/${d.model}${d.version ? ` ${d.version}` : ""}`;

export interface AskView {
  id: string; questionId: string; choice: string | null; probabilities: Record<string, number>; margin: number; abstain: boolean; reason: string;
  calibration?: { fittedAt: string }; decider: { provider: string; model: string; version?: string; latencyMs: number }; error?: string;
}
export function askReport(d: AskView, options: { labels: readonly string[] }, policy: OutputPolicy, now?: number): string {
  const r = report(policy);
  if (d.abstain) r.bullet("warn", `abstained: ${d.reason}`); else r.bullet("ok", d.choice!);
  if (d.error) r.note(d.error);
  r.section("Decision").kv([
    ["margin", fmt(d.margin)], ["decider", decider(d.decider)], ["latency", `${d.decider.latencyMs} ms`],
    ...(d.calibration ? [["calibrated", relativeTime(d.calibration.fittedAt, now)] as [string, string]] : []), ["id", d.id],
  ]);
  const probs = Object.entries(d.probabilities).sort((a, b) => b[1] - a[1]);
  if (probs.length) r.section("Probabilities").kv(probs.map(([id, p]) => [id, fmt(p)]));
  r.section("Next").note("Record the outcome when it is known:").next(`adec shadow label ${d.id} ${d.abstain || d.choice === null ? "unknown" : d.choice}`)
    .note(`Labels: ${options.labels.join(", ")}`);
  return done(r, policy);
}

export interface EvalView {
  questionId: string; provider: string; model: string; version?: string; n: number; answered: number; skipped: number;
  accuracy: number | null; coverage: number | null; macroF1: number | null; ece: number | null; brier: number | null;
  abstained: Record<string, number>; latencyMs: { p50: number | null; p95: number | null };
  slices: Record<string, { n: number; answered: number; accuracy: number | null; coverage: number | null; macroF1: number | null; ece: number | null; brier: number | null }>;
  flip?: { n: number; bothAnswered: number; agreed: number; agreement: number | null };
}
/** Shared by eval and score, so predict + score prints exactly what eval prints. */
export function evalReport(e: EvalView, policy: OutputPolicy): string {
  const r = report(policy).header("adec", "evaluation", `${e.questionId}  ${decider(e)}`);
  r.section("Rows").kv([["rows", String(e.n)], ["answered", String(e.answered)], ["skipped", String(e.skipped)]]);
  r.section("Metrics").kv([["accuracy", fmt(e.accuracy)], ["coverage", fmt(e.coverage)], ["macro-F1", fmt(e.macroF1)], ["ECE", fmt(e.ece)], ["Brier", fmt(e.brier)]]);
  r.section("Latency").kv([["p50", e.latencyMs.p50 === null ? "-" : `${e.latencyMs.p50} ms`], ["p95", e.latencyMs.p95 === null ? "-" : `${e.latencyMs.p95} ms`]]);
  const ab = counts(e.abstained);
  r.section("Abstained", String(ab.reduce((s, [, n]) => s + Number(n), 0)));
  if (ab.length) r.kv(ab); else r.bullet("absent", "none");
  if (e.flip) r.section("Flip").kv([["rows", String(e.flip.n)], ["both answered", String(e.flip.bothAnswered)], ["agreed", String(e.flip.agreed)], ["agreement", fmt(e.flip.agreement)]]);
  const tags = Object.entries(e.slices);
  if (tags.length) r.section("Slices", String(tags.length)).table(["tag", "n", "answered", "accuracy", "coverage", "macro-F1", "ECE", "Brier"],
    tags.map(([t, s]) => [t, String(s.n), String(s.answered), fmt(s.accuracy), fmt(s.coverage), fmt(s.macroF1), fmt(s.ece), fmt(s.brier)]), 7, { columnCaps: [20, null, null, null, null, null, null, null], clip: true });
  return done(r, policy);
}

export function compareReport(c: CompareReport, policy: OutputPolicy): string {
  const r = report(policy).header("adec", "eval compare", `${c.n} paired rows`);
  r.section("Paired counts").kv([["both correct", String(c.bothCorrect)], ["A only", String(c.aOnly)], ["B only", String(c.bOnly)], ["both wrong", String(c.bothWrong)]]);
  r.section("Accuracy").kv([["A", fmt(c.accuracyA)], ["B", fmt(c.accuracyB)], ["diff (B - A)", fmt(c.diff)], ["McNemar p", fmt(c.mcnemarP, 6)], ["agreement", fmt(c.agreement)]]);
  r.section("Bootstrap").kv([["seed", String(c.bootstrap.seed)], ["resamples", String(c.bootstrap.resamples)], ["95% interval", `[${fmt(c.bootstrap.lo)}, ${fmt(c.bootstrap.hi)}]`]]);
  const tags = Object.entries(c.slices);
  if (tags.length) r.section("Slices", String(tags.length)).table(["tag", "n", "accuracy A", "accuracy B", "diff"],
    tags.map(([t, s]) => [t, String(s.n), fmt(s.accuracyA), fmt(s.accuracyB), fmt(s.diff)]), 4, { columnCaps: [24, null, null, null, null], clip: true });
  const f = c.fallbackToA;
  if (f) {
    r.section("Fallback to A", "descriptive")
      .note("Keep A when B abstains. The paired tests above compare A and B alone.")
      .kv([["eligible", `${f.eligible} of ${f.total} (${f.excluded} excluded)`],
        ["B answers", String(f.candidateAnswered)], ["B abstentions", words(f.candidateAbstained)],
        ["both abstained", String(f.bothAbstained)], ["missing option sets", String(f.missingOptionSets)],
        ["B coverage", fmt(f.candidateCoverage)], ["final coverage", fmt(f.composedCoverage)],
        ["A correct", String(f.baselineCorrect)], ["final correct", String(f.composedCorrect)],
        ["gains", String(f.gains)], ["losses", String(f.losses)], ["net (final - A)", fmt(f.netCorrectFraction)]]);
    const groups = Object.entries(f.slices);
    if (groups.length) r.section("Fallback by tag", String(groups.length))
      .table(["tag", "eligible", "B cov.", "final cov.", "gains", "losses", "net"],
        groups.map(([tag, s]) => [tag, String(s.eligible), fmt(s.candidateCoverage), fmt(s.composedCoverage),
          String(s.gains), String(s.losses), fmt(s.netCorrectFraction)]), 0, { clip: true });
  }
  return done(r, policy);
}

type Split = { n: number; accuracy: number; coverage: number; selectiveAccuracy: number | null; ece: number; brier: number };
export interface CalibrateView {
  fit: { questionId: string; provider: string; model: string; n: number; temperature: number; minMargin: number | null; targetAccuracy: number; metrics: { raw: Split; calibrated: Split } };
  saved: boolean;
}
export function calibrateReport(c: CalibrateView, rerun: string, policy: OutputPolicy): string {
  const f = c.fit, r = report(policy);
  if (c.saved) r.bullet("ok", `saved the fit for ${f.questionId}`); else r.header("adec", "calibrate", `${f.questionId}  ${f.provider}/${f.model}  preview`);
  r.section("Fit").kv([["rows", String(f.n)], ["temperature", fmt(f.temperature)], ["min margin", f.minMargin === null ? "none" : fmt(f.minMargin)], ["target accuracy", fmt(f.targetAccuracy, 2)]]);
  if (f.minMargin === null) r.bullet("warn", "no margin reaches the target accuracy: the question always abstains");
  const m = f.metrics, row = (k: string, a: number | null, b: number | null) => [k, fmt(a), fmt(b)];
  r.section("Held-out", `${m.raw.n} rows`).table(["metric", "raw", "calibrated"], [
    row("accuracy", m.raw.accuracy, m.calibrated.accuracy), row("coverage", m.raw.coverage, m.calibrated.coverage),
    row("selective", m.raw.selectiveAccuracy, m.calibrated.selectiveAccuracy), row("ECE", m.raw.ece, m.calibrated.ece), row("Brier", m.raw.brier, m.calibrated.brier),
  ], 2);
  if (c.saved) r.section("Next").note("adec ask and adec mcp apply it from the next call; a running adec serve reloads it on SIGHUP.");
  else r.section("Next").note("Preview only; nothing was written. Save the fit with:").next(`${rerun} --confirm`);
  return done(r, policy);
}

export interface RouteView { id: string; policyId: string; alias: string | null; effort: string | null; reason: string; fallbackApplied: boolean; rules: readonly string[]; error?: string }
function routeOutcomeRows(value: RouteOutcomeEvaluation | RouteOutcomeCalibration): [string, string][] {
  return [
    ["status", value.status], ["rows", String(value.n)], ["eligible", String(value.eligible)],
    ["first-pass completions", String(value.completedFirstPass)], ["first-pass rate", fmt(value.accuracy)],
    ["coverage", fmt(value.coverage)], ["minimum margin", fmt(value.minMargin)],
  ];
}

export function routeOutcomeEvalText(value: RouteOutcomeEvaluation, policy: OutputPolicy): string {
  return done(report(policy).header("adec", "eval", "route outcomes")
    .section(value.policyId).kv(routeOutcomeRows(value)), policy);
}

export function routeOutcomeCalibrationText(value: RouteOutcomeCalibration, policy: OutputPolicy): string {
  return done(report(policy).header("adec", "calibrate", "route outcomes").section(value.policyId)
    .kv([...routeOutcomeRows(value), ["target first-pass rate", fmt(value.targetAccuracy)]])
    .note("Empirical preview only. The policy is unchanged."), policy);
}

export function routeReportText(d: RouteView, policy: OutputPolicy): string {
  const r = report(policy);
  if (d.alias === null) r.bullet("warn", "no candidate: keep the current route"); else r.bullet("ok", `${d.alias} ${d.effort}`);
  if (d.error) r.bullet("warn", d.error);
  r.section("Route").kv([["policy", d.policyId], ["reason", d.reason], ["fallback", d.fallbackApplied ? "yes" : "no"], ["rules", d.rules.join(", ") || "none"], ["id", d.id]]);
  r.section("Next").note("Record the outcome when the turn ends:").next(`adec shadow label ${d.id} completed`);
  return done(r, policy);
}

export interface ProviderView { name: string; kind: string; model: string; onPrem: boolean; endpoint: string; default: boolean; check?: ProviderCheck }
/** One synthetic question's result; latencyMs is null when no request was sent. */
export interface ProviderCheck { ok: boolean; reason: string; latencyMs: number | null; error?: string }
export function providersReport(list: readonly ProviderView[], policy: OutputPolicy): string {
  const r = report(policy).header("adec", "providers", `${list.length} configured`);
  if (!list.length) return done(r.bullet("absent", "no providers in config.json"), policy);
  // Endpoints (the flexible column) shorten in the middle rather than wrap; the full value is in --json.
  const head = ["", "name", "kind", "model", "place"], fixed = list.map(p => [p.default ? markerCell("active", policy.ascii) : "", p.name, p.kind, p.model, p.onPrem ? "on-prem" : "off-prem"]);
  const used = head.map((h, i) => Math.max(cellWidth(h), ...fixed.map(row => cellWidth(row[i]!)))).reduce((s, w) => s + w + 2, 2);
  const room = Math.max(12, lineWidth(policy) - used);
  r.section("Providers", String(list.length)).table([...head, "endpoint"], list.map((p, i) => [
    p.default ? { text: fixed[i]![0]!, role: "success" as const } : "", ...fixed[i]!.slice(1), middle(p.endpoint, room),
  ]), 5, { emptyCell: "blank" });
  if (list.some(p => p.default)) r.note(`${markerCell("active", policy.ascii).trim()} default provider`);
  const checked = list.flatMap(p => p.check ? [{ name: p.name, ...p.check }] : []);
  if (checked.length) r.section("Check", `${checked.filter(c => c.ok).length}/${checked.length} ok`);
  for (const c of checked) r.bullet(c.ok ? "ok" : "fail", c.ok ? `${c.name}: answered in ${c.latencyMs} ms` : c.error ?? `${c.name}: ${c.reason}`);
  return done(r, policy);
}

export interface ModelView {
  name: string; kind: string; model: string; version?: string; sha256?: string; adapterSha256?: string; onPrem: boolean; default: boolean;
  fits: readonly { questionId: string; status: "fitted" | "stale"; fittedAt: string; temperature: number; minMargin: number | null }[];
}
export function modelsReportText(list: readonly ModelView[], policy: OutputPolicy, now?: number): string {
  const r = report(policy).header("adec", "models", `${list.length} provider${list.length === 1 ? "" : "s"}`);
  for (const m of list) {
    r.section(`${m.name}${m.default ? " (default)" : ""}`).kv([
      ["model", `${m.kind} ${m.model}`], ["version", m.version ?? ""], ["sha256", m.sha256 ? m.sha256.slice(0, 12) : ""], ["adapterSha256", m.adapterSha256?.slice(0, 12) ?? ""], ["place", m.onPrem ? "on-prem" : "off-prem"],
    ]);
    if (!m.fits.length) r.bullet("absent", "no calibration fit");
    for (const f of m.fits) {
      const detail = `temperature ${fmt(f.temperature)}, min margin ${fmt(f.minMargin)}, ${relativeTime(f.fittedAt, now)}`;
      r.bullet(f.status === "fitted" ? "ok" : "warn", `${f.questionId}: ${f.status} (${detail})`);
    }
    if (m.fits.some(f => f.status === "stale")) r.note(`A stale fit is not applied; refit it with adec calibrate --provider ${m.name} --confirm.`);
  }
  return done(r, policy);
}

export function labelledText(row: { id: string; label: string }, policy: OutputPolicy): string {
  return done(report(policy).bullet("ok", `labelled ${row.id} ${row.label}`), policy);
}
export function predictText(count: number, path: string, policy: OutputPolicy): string {
  const r = report(policy).bullet("ok", `wrote ${count} prediction record${count === 1 ? "" : "s"}`);
  return done(r.note(`Score them with adec score --rows ${path} and a labels file.`), policy);
}

export interface SetupView {
  target: string; mode: "preview" | "apply" | "undo"; receiptDir: string;
  items: readonly { target: string; change: string; file?: string; code?: string; reason?: string }[];
}
const SETUP_MARK: Record<string, "ok" | "warn" | "absent" | "fail" | "pending"> = {
  add: "pending", replace: "pending", remove: "pending", unchanged: "absent", restored: "ok", removed: "ok", refused: "fail", skipped: "warn",
};
export function setupReportText(s: SetupView, policy: OutputPolicy): string {
  const r = report(policy).header("adec", "setup", `${s.target} (${s.mode})`);
  for (const i of s.items) {
    const mark = s.mode === "apply" && (i.change === "add" || i.change === "replace" || i.change === "remove") ? "ok" : SETUP_MARK[i.change] ?? "unknown";
    r.bullet(mark, `${i.target}: ${i.change}${i.code ? ` (${i.code})` : ""}`);
    if (i.file) r.kv([["file", i.file]], 4);
    if (i.reason) r.kv([["why", i.reason]], 4);
  }
  const changed = s.items.filter(i => ["add", "replace", "remove"].includes(i.change)).map(i => i.target);
  const command = (target: string, flag: string) => `adec setup ${target} ${flag}${target === "agy" || (target === "all" && changed.includes("agy")) ? " --root <dir>" : ""}`;
  if (s.mode === "preview" && changed.length) {
    r.section("Next").note("Nothing was written. Apply it with:").next(command(s.target, "--apply"));
  }
  // Undo is offered only for what this apply changed: for any other target it would remove an earlier registration.
  if (s.mode === "apply" && changed.length) {
    r.note(`Receipts in ${s.receiptDir}; undo with ${(changed.length === s.items.length ? [s.target] : changed).map(t => command(t, "--undo")).join(", ")}.`);
  }
  return done(r, policy);
}

export function placementText(value: PlacementDecision, policy: OutputPolicy): string {
  const r = report(policy).header("adec", "route placement", value.policyId);
  r.bullet(value.abstain ? "warn" : "ok", value.reason);
  r.kv([
    ["tool", value.tool], ["account", value.account ?? "-"], ["model", value.alias ?? "-"],
    ["effort", value.effort ?? "-"], ["context policy", value.contextPolicy ?? "-"], ["pace", fmt(value.pace)],
  ]);
  if (!value.abstain) r.section("Outcome").note("Use limit_hit if the account reached its limit.").next(`adec shadow label ${value.id} no_limit_hit`);
  return done(r, policy);
}

export interface ShadowView {
  placements?: readonly PlacementReport[];
  questions: readonly { questionId: string; decisions: number; abstained: Record<string, number>; labelled: number; compared?: number; agreement: number | null; lastAnsweredAt: string | null; lastFailure: ProviderHealth["lastFailure"] }[];
  policies: readonly { policyId: string; routes: number; byReason: Record<string, number>; fallbackApplied: number; pinned: number; labelled: number; outcomes: Record<string, number>; lastAnsweredAt: string | null; lastFailure: ProviderHealth["lastFailure"] }[];
}
const words = (o: Record<string, number>) => counts(o).map(([k, n]) => `${n} ${k}`).join(", ") || "none";
export function shadowReportText(s: ShadowView, dir: string, policy: OutputPolicy, now?: number): string {
  // The directory is a path: shortened in the middle to fit the header line (the full path is in the error messages and README).
  const r = report(policy).header("adec", "shadow report", middle(dir, lineWidth(policy) - " adec shadow report  ".length));
  if (!s.questions.length && !s.policies.length && !s.placements?.length) {
    return done(r.bullet("absent", "no decisions or routes yet").note("adec ask and adec route record here; see adec help ask."), policy);
  }
  r.section("Questions", String(s.questions.length));
  if (s.questions.length) r.table(["question", "decisions", "labelled", "compared", "agreement", "abstained"],
    s.questions.map(q => [q.questionId, String(q.decisions), String(q.labelled), String(q.compared ?? "-"), fmt(q.agreement), words(q.abstained)]), 5, { columnCaps: [24, null, null, null, null, null], clip: true });
  else r.bullet("absent", "none");
  r.section("Policies", String(s.policies.length));
  if (s.policies.length) r.table(["policy", "routes", "fallback", "pinned", "labelled", "by reason", "outcomes"],
    s.policies.map(p => [p.policyId, String(p.routes), String(p.fallbackApplied), String(p.pinned), String(p.labelled), words(p.byReason), words(p.outcomes)]), 6, { columnCaps: [20, null, null, null, null, 20, null], clip: true });
  else r.bullet("absent", "none");
  if (s.placements?.length) r.section("Placements", String(s.placements.length))
    .table(["policy", "proposals", "abstentions", "labelled", "limit hits", "no hit"],
      s.placements.map(p => [p.policyId, String(p.placements), String(p.abstentions), String(p.labelled), String(p.limitHits), String(p.noLimitHits)]),
      4, { columnCaps: [20, null, null, null, null, null], clip: true });
  const failures = [...s.questions.map(q => ({ name: `question ${q.questionId}`, ...q })), ...s.policies.map(p => ({ name: `policy ${p.policyId}`, ...p }))].filter(x => x.lastFailure !== null);
  if (failures.length) {
    r.section("Provider failures", String(failures.length));
    let failing = false;
    for (const { name, lastAnsweredAt, lastFailure } of failures) {
      const what = `${lastFailure!.reason}${lastFailure!.httpCause ? ` (${lastFailure!.httpCause})` : ""} ${relativeTime(lastFailure!.at, now)}`;
      if (lastAnsweredAt !== null && lastAnsweredAt > lastFailure!.at) r.bullet("ok", `${name}: answered ${relativeTime(lastAnsweredAt, now)}, after the last failure, ${what}`);
      // Calls that end in the same millisecond have no known order, so the failure keeps its warning.
      else if (lastAnsweredAt === lastFailure!.at) { failing = true; r.bullet("warn", `${name}: answered and failed at the same time, ${what}`); }
      else { failing = true; r.bullet("warn", `${name}: last call failed, ${what}; ${lastAnsweredAt === null ? "never answered" : `last answered ${relativeTime(lastAnsweredAt, now)}`}`); }
    }
    if (failing) r.next("adec providers --check");
  }
  return done(r, policy);
}

interface GateCell { name: string; value: number | null; threshold: number; comparison: string; status: string }
interface GateSection {
  criteria: readonly GateCell[];
  differsFromCurrent: GateCell & { changed: number | null; baseline: number | null; changedCount: number; baselineCount: number };
  worseOutcomes?: { changed: number | null; baseline: number | null };
}
export function shadowGateText(view: { questions: readonly (GateSection & { questionId: string })[]; policies: readonly (GateSection & { policyId: string })[] }, policy: OutputPolicy): string {
  const r = report(policy).header("adec", "shadow gate");
  const groups = [...view.questions.map(q => [`Question ${q.questionId}`, q] as const),
    ...view.policies.map(p => [`Policy ${p.policyId}`, p] as const)];
  if (!groups.length) r.bullet("absent", "no gate criteria configured");
  for (const [title, group] of groups) {
    const change = group.differsFromCurrent;
    r.section(title).table(["criterion", "value", "threshold", "status"],
      [...group.criteria, change].map(c => [c.name, String(c.value ?? "-"), `${c.comparison} ${c.threshold}`, c.status]), 0);
    r.kv([["changed", `${fmt(change.changed)} (n=${change.changedCount})`], ["baseline", `${fmt(change.baseline)} (n=${change.baselineCount})`]]);
    if ("worseOutcomes" in group && group.worseOutcomes)
      r.kv([["worse outcomes", `changed ${fmt(group.worseOutcomes.changed)}, baseline ${fmt(group.worseOutcomes.baseline)}`]]);
  }
  return done(r, policy);
}

/** Startup and supervisor lines of adec serve, printed whole (never wrapped) so a supervisor can read them. */
export function serveListening(url: string, version: string, pid: number): string {
  return `adec serve ${version}: listening on ${url} (pid ${pid}; SIGHUP reloads, SIGINT stops)`;
}
/** A refused reload in the warning format: `adec: warning: <what>: <why>`, the warn marker on a TTY. */
export function warningText(what: string, why: string, policy: OutputPolicy): string {
  const marker = policy.tty.err ? `${markerCell("warn", policy.ascii)} ` : "";
  return paint([{ text: marker, role: "warning" }, { text: `${TOOL}: warning: ${what}: ${why}` }], policy.color.err);
}

export function manifestReportText(value: ReturnType<typeof manifest>, policy: OutputPolicy): string {
  const { mcp } = value;
  return done(report(policy)
    .header("adec", "manifest", value.version)
    .kv([["name", value.name]])
    .section("MCP")
    .kv([["server", mcp.server], ["shared", String(mcp.shared)], ["env", mcp.env.join(", ")]])
    .section("Tools")
    .table(["name", "read only"], mcp.tools.map(tool => [tool.name, tool.readOnly ? "yes" : "no"]), 0), policy);
}
