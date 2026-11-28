import { lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { appendFit, calibrate, loadFits, modelsReport, parseTargetAccuracy } from "./calibrate.ts";
import { COMMANDS, GLOBAL_FLAGS, GROUPS, type CommandSpec } from "./commands-table.ts";
import { adecHome, loadConfig, selectProvider } from "./config.ts";
import { parseMinMargin, parseQuestion, UsageError } from "./contract.ts";
import { decide } from "./decide.ts";
import { compareRows, evaluate, parseCompareOptions, parseEvalOptions, parseLabelRows, parsePredictionRecords, parsePredictRows, parseResultRows, parseRows, predict, score, type EvalReport, type PredictionRecord } from "./eval.ts";
import { readJsonBounded, readStdinBounded, readTextBounded } from "./io.ts";
import { serveMcp } from "./mcp.ts";
import { loadPolicy } from "./policy.ts";
import { parseRouteRequest, route } from "./route.ts";
import { errorText, helpCommand, helpOverview, outputPolicy, text, usageErrorText, type OutputPolicy, type Terminal } from "./output.ts";
import { serve } from "./serve.ts";
import { labelOutcome, routeReport, shadowDir, shadowReport } from "./shadow.ts";

const QUESTION_BYTES = 64 * 1024, REQUEST_BYTES = 1024 * 1024, STATE_BYTES = 1024 * 1024, SET_BYTES = 64 * 1024 * 1024;
export const EXIT = { ok: 0, error: 1, usage: 2, abstained: 3 } as const;

/** `terminal` says which streams are TTYs (default: neither, as for pipes); color, markers and width are resolved from it and env. */
export interface Io { out: (s: string) => void; err: (s: string) => void; env: Record<string, string | undefined>; terminal?: Terminal }
const defaultIo: Io = { out: s => console.log(s), err: s => console.error(s), env: process.env,
  terminal: { out: !!process.stdout.isTTY, err: !!process.stderr.isTTY, ...(process.stdout.columns ? { columns: process.stdout.columns } : {}) } };

/** A usage error about one command: printed with that command's usage and a pointer to its help. */
export class CommandUsageError extends UsageError {
  constructor(message: string, readonly spec: CommandSpec | undefined) { super(message); }
}

const COLOR_VALUES = ["auto", "always", "never"];

interface Parsed { spec: CommandSpec; positional: string[]; values: Record<string, string>; flags: Set<string> }
export type Invocation = { color: string | undefined } & ({ kind: "run"; parsed: Parsed } | { kind: "help"; spec: CommandSpec | undefined; exit: 0 | 2 });

/** `--color` and `--help`/`-h` are global options: accepted before the command or in any option position, never as another option's value. */
export function parseArgs(argv: string[]): Invocation {
  let color: string | undefined, i = 0;
  const takeColor = (a: string, next: () => string | undefined, spec?: CommandSpec): boolean => {
    let v: string | undefined;
    if (a.startsWith("--color=")) v = a.slice("--color=".length);
    else if (a === "--color") { v = next(); if (v === undefined) throw new CommandUsageError("--color needs a value: auto, always or never", spec); }
    else return false;
    if (color !== undefined) throw new CommandUsageError("--color given twice", spec);
    if (!COLOR_VALUES.includes(v)) throw new CommandUsageError("--color: give auto, always or never", spec);
    color = v;
    return true;
  };
  while (i < argv.length && takeColor(argv[i]!, () => argv[++i])) i++;
  const words = argv.slice(i);
  if (!words.length) return { color, kind: "help", spec: undefined, exit: 2 };
  if (words[0] === "help" || words[0] === "--help" || words[0] === "-h") {
    const rest: string[] = [];
    for (let j = 1; j < words.length; j++) if (!takeColor(words[j]!, () => words[++j])) rest.push(words[j]!);
    const topic = rest.join(" "), spec = COMMANDS.find(c => c.name === topic);
    if (topic && !spec) throw new CommandUsageError(`help: unknown command ${JSON.stringify(topic)}`, undefined);
    return { color, kind: "help", spec, exit: 0 };
  }
  const spec = [...COMMANDS].sort((a, b) => b.name.split(" ").length - a.name.split(" ").length)
    .find(c => c.name.split(" ").every((w, k) => words[k] === w));
  if (!spec) throw new CommandUsageError(`unknown command ${JSON.stringify(words.slice(0, 2).join(" "))}`, undefined);
  const rest = words.slice(spec.name.split(" ").length);
  const positional: string[] = [], values: Record<string, string> = {}, flags = new Set<string>();
  let help = false;
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k]!;
    if (a === "--help" || a === "-h") { help = true; continue; }
    if (takeColor(a, () => rest[++k], spec)) continue;
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const kind = spec.options[a];
    if (!kind) throw new CommandUsageError(`${spec.name}: unknown option ${a}`, spec);
    if (kind === "flag") { flags.add(a); continue; }
    const v = rest[++k];
    if (v === undefined) throw new CommandUsageError(`${spec.name}: ${a} needs a value`, spec);
    if (a in values) throw new CommandUsageError(`${spec.name}: ${a} given twice`, spec);
    values[a] = v;
  }
  if (help) return { color, kind: "help", spec, exit: 0 };
  return { color, kind: "run", parsed: { spec, positional, values, flags } };
}

function need(p: Parsed, option: string): string {
  const v = p.values[option];
  if (v === undefined) throw new CommandUsageError(`${p.spec.name}: ${option} is required`, p.spec);
  return v;
}

function noPositional(p: Parsed, count = 0) {
  if (p.positional.length === count) return;
  const want = count === 0 ? "takes no arguments" : `takes ${count} arguments`;
  throw new CommandUsageError(`${p.spec.name}: ${want}, got ${p.positional.length}`, p.spec);
}

async function state(p: Parsed): Promise<string> {
  const inline = p.values["--state"], file = p.values["--state-file"];
  if ((inline === undefined) === (file === undefined)) throw new CommandUsageError("ask: give exactly one of --state <text>, --state-file <file> or --state -", COMMANDS.find(c => c.name === "ask"));
  if (file !== undefined) return readTextBounded(file, STATE_BYTES, "state file");
  return inline === "-" ? readStdinBounded(STATE_BYTES, "state") : inline!;
}

function parseJson(text: string, what: string): unknown {
  try { return JSON.parse(text); } catch { throw new UsageError(`${what}: not valid JSON`); }
}

const fmt = (n: number | null, digits = 3) => (n === null ? "-" : n.toFixed(digits));

async function refuseExisting(path: string, cmd: string): Promise<void> {
  let exists = false;
  try { await lstat(path); exists = true; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new UsageError(`${cmd}: cannot inspect rows-out path; check directory permissions and retry`);
  }
  if (exists) throw new UsageError(`${cmd}: rows-out path already exists; give a new file path`);
}

async function writeRows(path: string, rows: unknown[], cmd: string): Promise<void> {
  let handle;
  try { handle = await open(path, "wx", 0o600); }
  catch { throw new UsageError(`${cmd}: cannot create rows-out file; give a new writable file path (existing files are refused)`); }
  try {
    await handle.writeFile(rows.map(row => JSON.stringify(row) + "\n").join(""));
    await handle.close();
  } catch {
    await handle.close().catch(() => {});
    try { await unlink(path); }
    catch { throw new UsageError(`${cmd}: cannot remove incomplete rows-out file; remove the incomplete destination before retrying`); }
    throw new UsageError(`${cmd}: cannot write rows-out file; check free space and permissions, then retry`);
  }
}

function evalText(r: EvalReport): string {
  return [
    `${r.questionId} on ${r.provider}/${r.model}${r.version === undefined ? "" : ` ${r.version}`}: n ${r.n}, skipped ${r.skipped}, answered ${r.answered}`,
    `accuracy ${fmt(r.accuracy)}  coverage ${fmt(r.coverage)}  macro-F1 ${fmt(r.macroF1)}  ECE ${fmt(r.ece)}  Brier ${fmt(r.brier)}`,
    ...(r.flip ? [`flip n ${r.flip.n}, both answered ${r.flip.bothAnswered}, agreed ${r.flip.agreed}, agreement ${fmt(r.flip.agreement)}`] : []),
    ...Object.entries(r.slices).map(([tag, s]) => `slice ${tag}: n ${s.n}, answered ${s.answered}, accuracy ${fmt(s.accuracy)}, coverage ${fmt(s.coverage)}, macro-F1 ${fmt(s.macroF1)}, ECE ${fmt(s.ece)}, Brier ${fmt(s.brier)}`),
    `latency p50 ${r.latencyMs.p50 ?? "-"} ms, p95 ${r.latencyMs.p95 ?? "-"} ms; abstained ${JSON.stringify(r.abstained)}`,
  ].join("\n");
}

async function run(p: Parsed, io: Io, policy: OutputPolicy): Promise<number> {
  const home = adecHome(io.env), asJson = p.flags.has("--json");
  // --json is never colored or wrapped; human text goes through the output module.
  const print = (value: unknown, human: string) => io.out(asJson ? JSON.stringify(value, null, 2) : text(human, policy));
  switch (p.spec.name) {
    case "ask": {
      noPositional(p);
      const question = parseQuestion(await readJsonBounded(need(p, "--question"), QUESTION_BYTES, "question file"));
      const minMargin = parseMinMargin(p.values["--min-margin"]);
      const provider = selectProvider(await loadConfig(home), p.values["--provider"]);
      const asked = p.values["--min-margin"] === undefined ? {} : { minMargin };
      const d = await decide({ question, state: await state(p), pii: p.flags.has("--pii"), ...asked }, provider, { shadowDir: shadowDir(home), fits: await loadFits(home) });
      print(d, d.abstain
        ? `abstain (${d.reason})${d.error ? `: ${d.error}` : ""}\nid ${d.id}`
        : `${d.choice} (margin ${fmt(d.margin)}${d.calibration ? `, calibrated ${d.calibration.fittedAt}` : ""}, ${d.decider.provider}/${d.decider.model}, ${d.decider.latencyMs} ms)\nid ${d.id}`);
      return d.abstain ? EXIT.abstained : EXIT.ok;
    }
    case "eval": {
      noPositional(p);
      const question = parseQuestion(await readJsonBounded(need(p, "--question"), QUESTION_BYTES, "question file"));
      const rows = parseRows(await readTextBounded(need(p, "--set"), SET_BYTES, "set file"), question);
      const limitRaw = p.values["--limit"];
      const limit = limitRaw === undefined ? undefined : Number(limitRaw);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new UsageError("eval: --limit must be a positive integer");
      const provider = selectProvider(await loadConfig(home), p.values["--provider"]);
      const flipFile = p.values["--flip-question"], rowsOut = p.values["--rows-out"];
      const flipQuestion = flipFile === undefined ? undefined : parseQuestion(await readJsonBounded(flipFile, QUESTION_BYTES, "flip question file"));
      const options = parseEvalOptions({ minMargin: parseMinMargin(p.values["--min-margin"]), ...(limit === undefined ? {} : { limit }), perRow: rowsOut !== undefined, ...(flipQuestion ? { flipQuestion } : {}) }, question);
      if (rowsOut !== undefined) await refuseExisting(rowsOut, "eval");
      // Evaluation can fail after input validation (for example, while reading a key).
      // Do not create any output until it returns; wx still protects against a concurrent creator.
      const r = await evaluate(question, rows, provider, options);
      if (rowsOut !== undefined) await writeRows(rowsOut, r.rows!, "eval");
      // Per-row results belong to the requested file, not pooled command output.
      delete r.rows;
      print(r, evalText(r));
      return EXIT.ok;
    }
    case "eval compare": {
      noPositional(p, 2);
      const opts = parseCompareOptions({ seed: Number(need(p, "--seed")), ...(p.values["--resamples"] === undefined ? {} : { resamples: Number(p.values["--resamples"]) }) });
      const a = parseResultRows(await readTextBounded(p.positional[0]!, SET_BYTES, "eval results A"));
      const b = parseResultRows(await readTextBounded(p.positional[1]!, SET_BYTES, "eval results B"));
      const r = await compareRows(a, b, opts);
      print(r, [
        `n ${r.n}, both correct ${r.bothCorrect}, A only ${r.aOnly}, B only ${r.bOnly}, both wrong ${r.bothWrong}`,
        `accuracy A ${fmt(r.accuracyA)}, B ${fmt(r.accuracyB)}, diff (B - A) ${fmt(r.diff)}, McNemar p ${fmt(r.mcnemarP, 6)}, agreement ${fmt(r.agreement)}`,
        `bootstrap seed ${r.bootstrap.seed}, resamples ${r.bootstrap.resamples}, 95% interval [${fmt(r.bootstrap.lo)}, ${fmt(r.bootstrap.hi)}]`,
        ...Object.entries(r.slices).map(([tag, s]) => `slice ${tag}: n ${s.n}, accuracy A ${fmt(s.accuracyA)}, B ${fmt(s.accuracyB)}, diff ${fmt(s.diff)}`),
      ].join("\n"));
      return EXIT.ok;
    }
    case "predict": {
      noPositional(p);
      const question = parseQuestion(await readJsonBounded(need(p, "--question"), QUESTION_BYTES, "question file"));
      const rows = parsePredictRows(await readTextBounded(need(p, "--set"), SET_BYTES, "set file"));
      const rowsOut = need(p, "--rows-out");
      const provider = selectProvider(await loadConfig(home), p.values["--provider"]);
      const flipFile = p.values["--flip-question"];
      const flipQuestion = flipFile === undefined ? undefined : parseQuestion(await readJsonBounded(flipFile, QUESTION_BYTES, "flip question file"));
      parseEvalOptions(flipQuestion ? { flipQuestion } : {}, question);
      await refuseExisting(rowsOut, "predict");
      const records = await predict(question, rows, provider, flipQuestion ? { flipQuestion } : {});
      await writeRows(rowsOut, records, "predict");
      io.out(text(`predict: wrote ${records.length} record(s)`, policy));
      return EXIT.ok;
    }
    case "score": {
      noPositional(p);
      const predictions = parsePredictionRecords(await readTextBounded(need(p, "--rows"), SET_BYTES, "prediction records"));
      const labels = parseLabelRows(await readTextBounded(need(p, "--labels"), SET_BYTES, "labels file"));
      const rowsOut = p.values["--rows-out"];
      if (rowsOut !== undefined) await refuseExisting(rowsOut, "score");
      const r = await score(predictions as PredictionRecord[], labels);
      if (rowsOut !== undefined) await writeRows(rowsOut, r.rows!, "score");
      delete r.rows;
      print(r, evalText(r));
      return EXIT.ok;
    }
    case "calibrate": {
      noPositional(p);
      const question = parseQuestion(await readJsonBounded(need(p, "--question"), QUESTION_BYTES, "question file"));
      const rows = parseRows(await readTextBounded(need(p, "--set"), SET_BYTES, "set file"), question);
      const targetAccuracy = parseTargetAccuracy(p.values["--target-accuracy"]);
      const provider = selectProvider(await loadConfig(home), p.values["--provider"]);
      const fit = await calibrate(question, rows, provider, { targetAccuracy });
      const saved = p.flags.has("--confirm");
      if (saved) await appendFit(home, fit);
      const m = (x: typeof fit.metrics.raw) => `accuracy ${fmt(x.accuracy)}  coverage ${fmt(x.coverage)}  selective ${fmt(x.selectiveAccuracy)}  ECE ${fmt(x.ece)}  Brier ${fmt(x.brier)}`;
      print({ fit, saved }, [
        `${fit.questionId} on ${fit.provider}/${fit.model}: n ${fit.n}, temperature ${fmt(fit.temperature)}, min margin ${fit.minMargin === null ? "none (no margin reaches the target: always abstain)" : fmt(fit.minMargin)} (target accuracy ${fmt(fit.targetAccuracy, 2)})`,
        `held-out ${fit.metrics.raw.n} raw:        ${m(fit.metrics.raw)}`,
        `held-out ${fit.metrics.raw.n} calibrated: ${m(fit.metrics.calibrated)}`,
        saved ? "saved; adec ask and adec mcp apply it from the next call, a running adec serve after SIGHUP (kill -HUP <pid>)" : "preview only; rerun with --confirm to save the fit",
      ].join("\n"));
      return EXIT.ok;
    }
    case "route": {
      noPositional(p);
      const file = need(p, "--request");
      const request = parseRouteRequest(file === "-" ? parseJson(await readStdinBounded(REQUEST_BYTES, "route request"), "route request") : await readJsonBounded(file, REQUEST_BYTES, "route request file"));
      const config = await loadConfig(home);
      const policy = await loadPolicy(home, request.policyId, config);
      const r = await route(request, policy, selectProvider(config, policy.provider), { shadowDir: shadowDir(home) });
      print(r, r.alias === null
        ? `no candidate (rules ${r.rules.join(", ") || "none"}); keep the current route\nid ${r.id}`
        : `${r.alias} ${r.effort} (${r.reason}${r.fallbackApplied ? ", fallback" : ""}${r.rules.length ? `, rules ${r.rules.join(", ")}` : ""})\nid ${r.id}`);
      return r.alias === null ? EXIT.abstained : EXIT.ok;
    }
    case "serve": {
      noPositional(p);
      const portRaw = p.values["--port"];
      const port = portRaw === undefined ? undefined : Number(portRaw);
      if (port !== undefined && !Number.isInteger(port)) throw new UsageError("serve: --port must be an integer from 0 to 65535");
      const s = await serve({ home, ...(port === undefined ? {} : { port }), ...(p.values["--host"] === undefined ? {} : { host: p.values["--host"] }), log: io.err });
      const reload = () => { void s.reload(); };
      // Handlers go in before the listening line: a supervisor may signal as soon as it reads it.
      const stopped = new Promise<void>(resolve => { const stop = () => { process.off("SIGHUP", reload); s.stop(); resolve(); }; process.once("SIGINT", stop); process.once("SIGTERM", stop); });
      process.on("SIGHUP", reload);
      io.out(text(`adec serve: listening on ${s.url} (SIGHUP reloads, SIGINT stops)`, policy));
      await stopped;
      return EXIT.ok;
    }
    case "mcp": {
      noPositional(p);
      await serveMcp(home);
      return EXIT.ok;
    }
    case "models": {
      noPositional(p);
      const list = modelsReport(await loadConfig(home), await loadFits(home));
      print(list, list.map(x => [`${x.name}${x.default ? " (default)" : ""}: ${x.kind} ${x.model}${x.version ? ` ${x.version}` : ""} ${x.onPrem ? "on-prem" : "off-prem"}${x.sha256 ? ` sha256 ${x.sha256.slice(0, 12)}` : ""}`,
        ...x.fits.map(f => `  ${f.questionId}: ${f.status} ${f.fittedAt} (temperature ${fmt(f.temperature)}, min margin ${fmt(f.minMargin)})`)].join("\n")).join("\n"));
      return EXIT.ok;
    }
    case "shadow label": {
      noPositional(p, 2);
      const row = await labelOutcome(shadowDir(home), p.positional[0]!, p.positional[1]!);
      print(row, `labelled ${row.id} ${row.label}`);
      return EXIT.ok;
    }
    case "shadow report": {
      noPositional(p);
      const questions = await shadowReport(shadowDir(home)), policies = await routeReport(shadowDir(home));
      const lines = [
        ...questions.map(q => `${q.questionId}: ${q.decisions} decisions, abstained ${JSON.stringify(q.abstained)}, labelled ${q.labelled}, agreement ${fmt(q.agreement)}`),
        ...policies.map(r => `policy ${r.policyId}: ${r.routes} routes, by reason ${JSON.stringify(r.byReason)}, fallback ${r.fallbackApplied}, pinned ${r.pinned}, labelled ${r.labelled} ${JSON.stringify(r.outcomes)}`),
      ];
      print({ questions, policies }, lines.length ? lines.join("\n") : `no decisions or routes in ${join(home, "shadow")}`);
      return EXIT.ok;
    }
    case "providers": {
      noPositional(p);
      const config = await loadConfig(home);
      const list = Object.values(config.providers).map(({ name, kind, model, onPrem, endpoint }) => ({ name, kind, model, onPrem, endpoint, default: name === config.default }));
      print(list, list.map(x => `${x.name}${x.default ? " (default)" : ""}: ${x.kind} ${x.model} ${x.onPrem ? "on-prem" : "off-prem"} ${x.endpoint}`).join("\n"));
      return EXIT.ok;
    }
  }
  throw new UsageError(`unhandled command ${p.spec.name}`);
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  const terminal = io.terminal ?? { out: false, err: false };
  // Until --color is parsed, output uses the environment's decision (auto).
  let policy = outputPolicy(undefined, io.env, terminal) as OutputPolicy;
  try {
    const call = parseArgs(argv);
    policy = outputPolicy(call.color, io.env, terminal) as OutputPolicy;
    if (call.kind === "help") {
      io.out(call.spec ? helpCommand(call.spec, GLOBAL_FLAGS, policy) : helpOverview(COMMANDS, GROUPS, policy));
      return call.exit;
    }
    return await run(call.parsed, io, policy);
  } catch (e) {
    if (e instanceof UsageError) {
      const spec = e instanceof CommandUsageError ? e.spec : undefined;
      io.err(usageErrorText(e.message, e instanceof CommandUsageError ? (spec ? { usage: spec.usage, help: spec.name } : {}) : undefined, policy));
      return EXIT.usage;
    }
    io.err(errorText(`unexpected error (${e instanceof Error ? e.name : "unknown"}); rerun with the same arguments and report the command if it repeats`, policy));
    return EXIT.error;
  }
}
