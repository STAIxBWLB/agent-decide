import { fields, QUESTION_ID, UsageError } from "./contract.ts";
import { readJsonBounded } from "./io.ts";
import { POLICY_ID } from "./policy.ts";
import { readRecords, ROUTE_OUTCOME_WORDS, type DecisionRecord, type OutcomeRecord, type RouteRecord } from "./shadow.ts";

interface QuestionGate {
  minLabelled: number;
  maxAbstainRate: number;
  maxP95LatencyMs: number;
  maxKoDrop?: number;
}

type RouteOutcome = (typeof ROUTE_OUTCOME_WORDS)[number];
interface PolicyGate {
  minLabelled: number;
  maxP95LatencyMs: number;
  betterOutcomes: RouteOutcome[];
  worseOutcomes?: RouteOutcome[];
}

export interface GateFile {
  questions?: Record<string, QuestionGate>;
  policies?: Record<string, PolicyGate>;
}

type Status = "pass" | "fail" | "insufficient";
interface Criterion {
  name: string;
  value: number | null;
  threshold: number;
  comparison: ">=" | "<=" | ">";
  status: Status;
}
interface Comparison extends Criterion {
  changed: number | null;
  baseline: number | null;
  changedCount: number;
  baselineCount: number;
}
interface QuestionResult { questionId: string; criteria: Criterion[]; differsFromCurrent: Comparison }
interface PolicyResult {
  policyId: string;
  criteria: Criterion[];
  differsFromCurrent: Comparison;
  worseOutcomes?: { changed: number | null; baseline: number | null };
}
export interface GateReport { questions: QuestionResult[]; policies: PolicyResult[] }

function numberIn(raw: unknown, where: string, min: number, max: number, integer = false): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max || (integer && !Number.isSafeInteger(raw)))
    throw new UsageError(`${where}: give ${integer ? "an integer" : "a finite number"} from ${min} to ${max}`);
  return raw;
}

function entries(raw: unknown, id: RegExp, where: string): [string, unknown][] {
  if (raw === undefined) return [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new UsageError(`${where}: expected an object keyed by id`);
  const pairs = Object.entries(raw);
  if (pairs.some(([key]) => !id.test(key))) throw new UsageError(`${where}: use valid ids as keys`);
  return pairs;
}

const isRouteOutcome = (raw: unknown): raw is RouteOutcome => ROUTE_OUTCOME_WORDS.some(word => word === raw);
function outcomes(raw: unknown, where: string): RouteOutcome[] {
  if (!Array.isArray(raw) || raw.length === 0 || Array.from(raw).some(word => !isRouteOutcome(word)) || new Set(raw).size !== raw.length)
    throw new UsageError(`${where}: give a non-empty array of unique outcomes: ${ROUTE_OUTCOME_WORDS.join(", ")}`);
  return [...raw];
}

export function parseGateFile(raw: unknown): Required<GateFile> {
  const gate = fields(raw, ["questions", "policies"], "gate");
  const questions = Object.fromEntries(entries(gate.questions, QUESTION_ID, "gate.questions").map(([id, value]) => {
    const where = `gate.questions.${id}`;
    const q = fields(value, ["minLabelled", "maxAbstainRate", "maxP95LatencyMs", "maxKoDrop"], where);
    return [id, {
      minLabelled: numberIn(q.minLabelled, `${where}.minLabelled`, 1, Number.MAX_SAFE_INTEGER, true),
      maxAbstainRate: numberIn(q.maxAbstainRate, `${where}.maxAbstainRate`, 0, 1),
      maxP95LatencyMs: numberIn(q.maxP95LatencyMs, `${where}.maxP95LatencyMs`, 0, Number.MAX_VALUE),
      maxKoDrop: q.maxKoDrop === undefined ? 0.05 : numberIn(q.maxKoDrop, `${where}.maxKoDrop`, 0, 1),
    }];
  }));
  const policies = Object.fromEntries(entries(gate.policies, POLICY_ID, "gate.policies").map(([id, value]) => {
    const where = `gate.policies.${id}`;
    const p = fields(value, ["minLabelled", "maxP95LatencyMs", "betterOutcomes", "worseOutcomes"], where);
    const betterOutcomes = outcomes(p.betterOutcomes, `${where}.betterOutcomes`);
    const worseOutcomes = p.worseOutcomes === undefined ? undefined : outcomes(p.worseOutcomes, `${where}.worseOutcomes`);
    if (worseOutcomes?.some(word => betterOutcomes.includes(word)))
      throw new UsageError(`${where}: betterOutcomes and worseOutcomes must be disjoint`);
    return [id, {
      minLabelled: numberIn(p.minLabelled, `${where}.minLabelled`, 1, Number.MAX_SAFE_INTEGER, true),
      maxP95LatencyMs: numberIn(p.maxP95LatencyMs, `${where}.maxP95LatencyMs`, 0, Number.MAX_VALUE),
      betterOutcomes, worseOutcomes,
    }];
  }));
  return { questions, policies };
}

export function parseGateSince(raw: unknown): Date | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new UsageError("since: give a UTC date as YYYY-MM-DD");
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== raw) throw new UsageError("since: give a valid UTC date");
  return date;
}

export async function loadGateFile(path: string): Promise<GateFile> {
  return parseGateFile(await readJsonBounded(path, 1024 * 1024, "gate file"));
}

function criterion(name: string, value: number | null, comparison: Criterion["comparison"], threshold: number): Criterion {
  const passes = value !== null && (comparison === ">=" ? value >= threshold : comparison === "<=" ? value <= threshold : value > threshold);
  return { name, value, comparison, threshold, status: value === null ? "insufficient" : passes ? "pass" : "fail" };
}

function rate<T>(rows: T[], match: (row: T) => boolean): number | null {
  return rows.length ? rows.filter(match).length / rows.length : null;
}

function delta(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a - b;
}

function p95(rows: (DecisionRecord | RouteRecord)[]): number | null {
  const times = rows.flatMap(({ latencyMs }) => typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0 ? [latencyMs] : []);
  times.sort((a, b) => a - b);
  return times[Math.ceil(times.length * 0.95) - 1] ?? null;
}

function compare(changed: number | null, baseline: number | null, changedCount: number, baselineCount: number): Comparison {
  return { ...criterion("differs from current", delta(changed, baseline), ">", 0), changed, baseline, changedCount, baselineCount };
}

function questionResult(questionId: string, gate: QuestionGate, rows: DecisionRecord[], labels: Map<string, OutcomeRecord>): QuestionResult {
  const labelled = rows.flatMap(row => {
    const outcome = labels.get(row.id);
    return outcome ? [{ row, label: outcome.label }] : [];
  });
  const ready = labelled.length >= gate.minLabelled;
  const comparable = labelled.filter(({ row, label }) => row.choice !== null && row.options.includes(label));
  const ko = comparable.filter(({ row }) => row.tags?.includes("ko"));
  const changed = comparable.filter(({ row }) => row.current !== undefined && row.choice !== row.current);
  const adecAgrees = ({ row, label }: (typeof labelled)[number]) => row.choice === label;
  // Subtract agreement fractions before dividing so an exact threshold is not lost to cancellation.
  const koDrop = ready && ko.length
    ? (comparable.filter(adecAgrees).length * ko.length - ko.filter(adecAgrees).length * comparable.length) / (comparable.length * ko.length)
    : null;
  return {
    questionId,
    criteria: [
      criterion("labelled", labelled.length, ">=", gate.minLabelled),
      criterion("abstain rate", ready ? rate(rows, row => row.abstain) : null, "<=", gate.maxAbstainRate),
      criterion("p95 latency (ms)", ready ? p95(rows) : null, "<=", gate.maxP95LatencyMs),
      criterion("Korean drop", koDrop, "<=", gate.maxKoDrop ?? 0.05),
    ],
    differsFromCurrent: compare(
      ready ? rate(changed, adecAgrees) : null,
      ready ? rate(changed, ({ row, label }) => row.current === label) : null,
      changed.length, changed.length,
    ),
  };
}

function policyResult(policyId: string, gate: PolicyGate, rows: RouteRecord[], labels: Map<string, OutcomeRecord>): PolicyResult {
  const labelled = rows.flatMap(row => {
    const label = labels.get(row.id)?.label;
    return isRouteOutcome(label) ? [{ row, label }] : [];
  });
  const ready = labelled.length >= gate.minLabelled;
  const changed: typeof labelled = [], same: typeof labelled = [];
  for (const item of labelled) {
    const { alias, effort, currentAlias, currentEffort } = item.row;
    if (alias === null || effort === null || currentAlias === undefined || currentEffort === undefined) continue;
    (alias === currentAlias && effort === currentEffort ? same : changed).push(item);
  }
  const share = (items: typeof labelled, words: RouteOutcome[]) => rate(items, ({ label }) => words.includes(label));
  const comparison = compare(share(changed, gate.betterOutcomes), share(same, gate.betterOutcomes), changed.length, same.length);
  return {
    policyId,
    criteria: [
      criterion("labelled", labelled.length, ">=", gate.minLabelled),
      criterion("p95 latency (ms)", ready ? p95(rows) : null, "<=", gate.maxP95LatencyMs),
    ],
    differsFromCurrent: ready ? comparison : { ...comparison, value: null, status: "insufficient" },
    ...(gate.worseOutcomes === undefined ? {} : {
      worseOutcomes: { changed: share(changed, gate.worseOutcomes), baseline: share(same, gate.worseOutcomes) },
    }),
  };
}

export async function shadowGate(dir: string, gate: GateFile, since?: Date): Promise<GateReport> {
  if (typeof dir !== "string" || !dir) throw new UsageError("shadow gate: give the shadow directory");
  if (since !== undefined && (!(since instanceof Date) || !Number.isFinite(since.getTime()))) throw new UsageError("shadow gate: give since as a valid Date");
  const { questions, policies } = parseGateFile(gate);
  const cutoff = since?.getTime() ?? -Infinity;
  const labels = new Map<string, OutcomeRecord>(), decisions = new Map<string, DecisionRecord[]>(), routes = new Map<string, RouteRecord[]>();
  for (const row of await readRecords(dir)) {
    if (!(Date.parse(row.at) >= cutoff)) continue;
    if (row.kind === "outcome") {
      const previous = labels.get(row.id);
      if (!previous || Date.parse(previous.at) <= Date.parse(row.at)) labels.set(row.id, row);
    } else if (row.kind === "decision" && Object.hasOwn(questions, row.questionId)) {
      if (!decisions.has(row.questionId)) decisions.set(row.questionId, []);
      decisions.get(row.questionId)!.push(row);
    } else if (row.kind === "route" && Object.hasOwn(policies, row.policyId)) {
      if (!routes.has(row.policyId)) routes.set(row.policyId, []);
      routes.get(row.policyId)!.push(row);
    }
  }
  return {
    questions: Object.keys(questions).sort().map(id => questionResult(id, questions[id]!, decisions.get(id) ?? [], labels)),
    policies: Object.keys(policies).sort().map(id => policyResult(id, policies[id]!, routes.get(id) ?? [], labels)),
  };
}
