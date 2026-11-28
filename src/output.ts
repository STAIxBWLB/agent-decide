// The one human-output module (#10, CLI output standard v1 via @staix/cli-output). Color, markers, wrapping and
// error lines come from the package; no other file in src/ imports it or writes terminal codes (scripts/check-boundary.ts).
import { asciiMarkers, cellWidth, errorSpans, paint, resolveColor, streamEnv, streamWidth, wrap, type Span } from "@staix/cli-output";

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
export function errorText(message: string, policy: OutputPolicy): string {
  return errorSpans(TOOL, message, "", { tty: policy.tty.err, ascii: policy.ascii }, policy.tty.err ? policy.width : undefined)
    .map(line => paint(line, policy.color.err)).join("\n");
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

/** `adec help`: command groups, each command as `  <name>  <summary>`, then the configuration line and a getting-started pointer. */
export function helpOverview(commands: readonly HelpCommandSpec[], groups: readonly string[], policy: OutputPolicy): string {
  const width = lineWidth(policy), lines: Span[][] = [[{ text: `Usage: ${TOOL} <command> [<args>] [--color=auto|always|never]`, role: "header" }]];
  for (const group of groups) {
    const rows = commands.filter(c => c.group === group).map(c => [c.name, c.summary] as [string, string]);
    if (rows.length) lines.push([], section(group[0]!.toUpperCase() + group.slice(1)), ...columns(rows, width));
  }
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
export function usageErrorText(message: string, context: { usage?: string; help?: string } | undefined, policy: OutputPolicy): string {
  const lines = [errorText(message, policy)];
  if (context) {
    const width = policy.tty.err ? lineWidth(policy) : HELP_WIDTH;
    if (context.usage) lines.push(...wrap(`Usage: ${TOOL} ${context.usage}`, width, 4));
    lines.push(`Run '${TOOL} help${context.help ? ` ${context.help}` : ""}' for details.`);
  }
  return lines.join("\n");
}
