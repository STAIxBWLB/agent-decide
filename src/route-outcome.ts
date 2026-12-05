import { parseMinMargin, parseTags, fields, UsageError } from "./contract.ts";
import { POLICY_ID } from "./policy.ts";

export const ROUTE_OUTCOME_SET_SCHEMA = "agent-decide.route-outcome-set/v1" as const;
export const ROUTE_OUTCOME_LABELS = ["completed_first_pass", "completed_after_rework", "failed", "retried"] as const;
export type RouteOutcomeLabel = (typeof ROUTE_OUTCOME_LABELS)[number];

/** Content-free, labelled observations for one route policy. */
export interface RouteOutcomeRow {
  schema?: typeof ROUTE_OUTCOME_SET_SCHEMA;
  id: string;
  policyId: string;
  alias: string;
  effort?: string;
  margin?: number;
  outcomeLabel: RouteOutcomeLabel;
  pii: boolean;
  tags?: string[];
}

export interface RouteOutcomeEvaluation {
  policyId: string;
  n: number;
  eligible: number;
  completedFirstPass: number;
  accuracy: number | null;
  coverage: number | null;
  minMargin: number;
  status: "evaluated" | "insufficient";
}

export interface RouteOutcomeCalibration {
  policyId: string;
  n: number;
  eligible: number;
  targetAccuracy: number;
  minMargin: number | null;
  completedFirstPass: number;
  accuracy: number | null;
  coverage: number | null;
  status: "calibrated" | "insufficient" | "unreachable";
}

const ROW_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ALIAS = /^[a-z0-9][a-z0-9._/:-]{0,63}$/;
const EFFORT = /^[a-z0-9][a-z0-9_-]{0,15}$/;
const POLICY_ID_FORMAT = "use 1-50 characters of a-z, 0-9, '.', '_' or '-', starting with a letter or digit";
const isLabel = (value: unknown): value is RouteOutcomeLabel => ROUTE_OUTCOME_LABELS.some(label => label === value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function parseRouteOutcomeRow(raw: unknown, ids: Set<string>, where: string): RouteOutcomeRow {
  const r = fields(raw, ["id", "policyId", "alias", "effort", "margin", "outcomeLabel", "pii", "tags", "schema"], where);
  if (Object.hasOwn(r, "schema") && r.schema !== ROUTE_OUTCOME_SET_SCHEMA)
    throw new UsageError(`${where}.schema: use ${ROUTE_OUTCOME_SET_SCHEMA}`);
  if (typeof r.id !== "string" || !ROW_ID.test(r.id)) throw new UsageError(`${where}: id must be 1-128 ASCII letters, digits, '.', '_', ':' or '-'`);
  if (ids.has(r.id)) throw new UsageError(`${where}: duplicate id`);
  ids.add(r.id);
  if (typeof r.policyId !== "string" || !POLICY_ID.test(r.policyId)) throw new UsageError(`${where}.policyId: ${POLICY_ID_FORMAT}`);
  if (typeof r.alias !== "string" || !ALIAS.test(r.alias)) throw new UsageError(`${where}.alias: use 1-64 characters of a-z, 0-9, '.', '_', '/', ':' or '-', starting with a letter or digit`);
  if (r.effort !== undefined && (typeof r.effort !== "string" || !EFFORT.test(r.effort))) throw new UsageError(`${where}.effort: use 1-16 characters of a-z, 0-9, '_' or '-', starting with a letter or digit`);
  if (r.margin !== undefined && (!finite(r.margin) || r.margin < 0 || r.margin > 1)) throw new UsageError(`${where}: margin must be a finite number from 0 to 1`);
  if (!isLabel(r.outcomeLabel)) throw new UsageError(`${where}: outcomeLabel must be one of ${ROUTE_OUTCOME_LABELS.join(", ")}`);
  if (typeof r.pii !== "boolean") throw new UsageError(`${where}: pii must be true or false`);
  const tags = parseTags(r.tags, where);
  return {
    id: r.id, policyId: r.policyId, alias: r.alias,
    ...(r.schema === ROUTE_OUTCOME_SET_SCHEMA ? { schema: ROUTE_OUTCOME_SET_SCHEMA } : {}),
    ...(r.effort === undefined ? {} : { effort: r.effort as string }),
    ...(r.margin === undefined ? {} : { margin: r.margin as number }),
    outcomeLabel: r.outcomeLabel, pii: r.pii,
    ...(r.tags === undefined ? {} : { tags }),
  };
}

function validateRows(rows: RouteOutcomeRow[]): RouteOutcomeRow[] {
  if (!Array.isArray(rows)) throw new UsageError("route outcomes: expected an array of rows");
  const ids = new Set<string>();
  return rows.map((row, index) => parseRouteOutcomeRow(row, ids, `route outcomes[${index}]`));
}

function checkedPolicyId(policyId: string): string {
  if (typeof policyId !== "string" || !POLICY_ID.test(policyId)) throw new UsageError(`policyId: ${POLICY_ID_FORMAT}`);
  return policyId;
}

/** Parse bare JSONL row objects; blank lines are ignored and IDs must be unique across the set. */
export function parseRouteOutcomeSet(text: string): RouteOutcomeRow[] {
  if (typeof text !== "string") throw new UsageError("route outcome set: expected JSONL text");
  const ids = new Set<string>();
  const rows: RouteOutcomeRow[] = [];
  text.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { throw new UsageError(`route outcome set line ${index + 1}: not valid JSON`); }
    rows.push(parseRouteOutcomeRow(raw, ids, `route outcome set line ${index + 1}`));
  });
  return rows;
}

function validateOptions(options: { minMargin?: number; limit?: number } = {}): { minMargin: number; limit?: number } {
  const opts = fields(options, ["minMargin", "limit"], "route outcome options");
  const minMargin = parseMinMargin(opts.minMargin);
  if (opts.limit !== undefined && (typeof opts.limit !== "number" || !Number.isSafeInteger(opts.limit) || opts.limit < 1))
    throw new UsageError("limit: give a positive safe integer");
  return { minMargin, ...(opts.limit === undefined ? {} : { limit: opts.limit as number }) };
}

/** Measure first-pass completion, using a margin only when a positive threshold is requested. */
export function evaluateRouteOutcomes(
  policyId: string,
  rows: RouteOutcomeRow[],
  options: { minMargin?: number; limit?: number } = {},
): RouteOutcomeEvaluation {
  policyId = checkedPolicyId(policyId);
  const checked = validateRows(rows);
  const opts = validateOptions(options);
  const policyRows = checked.filter(row => row.policyId === policyId);
  const used = opts.limit === undefined ? policyRows : policyRows.slice(0, opts.limit);
  const eligible = used.filter(row => (row.margin ?? 0) >= opts.minMargin);
  const completedFirstPass = eligible.filter(row => row.outcomeLabel === "completed_first_pass").length;
  return {
    policyId, n: used.length, eligible: eligible.length, completedFirstPass,
    accuracy: eligible.length ? completedFirstPass / eligible.length : null,
    coverage: used.length ? eligible.length / used.length : null,
    minMargin: opts.minMargin,
    status: eligible.length ? "evaluated" : "insufficient",
  };
}

/** Choose the smallest observed margin cutoff whose selected rows meet the target first-pass rate. */
export function calibrateRouteOutcomes(
  policyId: string,
  rows: RouteOutcomeRow[],
  targetAccuracy = 0.9,
): RouteOutcomeCalibration {
  policyId = checkedPolicyId(policyId);
  const checked = validateRows(rows);
  if (!finite(targetAccuracy) || targetAccuracy <= 0 || targetAccuracy > 1)
    throw new UsageError("target accuracy: give a finite number above 0 and at most 1");
  const policyRows = checked.filter(row => row.policyId === policyId);
  const scored = policyRows.filter((row): row is RouteOutcomeRow & { margin: number } => row.margin !== undefined)
    .sort((a, b) => a.margin - b.margin || a.id.localeCompare(b.id));
  if (!scored.length) return {
    policyId, n: policyRows.length, eligible: 0, targetAccuracy, minMargin: null,
    completedFirstPass: 0, accuracy: null, coverage: policyRows.length ? 0 : null, status: "insufficient",
  };

  let successes = scored.filter(row => row.outcomeLabel === "completed_first_pass").length;
  for (let i = 0; i < scored.length;) {
    const margin = scored[i]!.margin, eligible = scored.length - i;
    if (successes / eligible >= targetAccuracy) return {
      policyId, n: policyRows.length, eligible, targetAccuracy, minMargin: margin,
      completedFirstPass: successes, accuracy: successes / eligible, coverage: eligible / policyRows.length, status: "calibrated",
    };
    do {
      if (scored[i]!.outcomeLabel === "completed_first_pass") successes--;
      i++;
    } while (i < scored.length && scored[i]!.margin === margin);
  }
  return {
    policyId, n: policyRows.length, eligible: 0, targetAccuracy, minMargin: null,
    completedFirstPass: 0, accuracy: null, coverage: 0, status: "unreachable",
  };
}
