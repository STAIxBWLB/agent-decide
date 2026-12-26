import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { OPTION_ID, OUTCOME_WORDS, UsageError, type Decision, type Question } from "./contract.ts";
import { appendLine, readTextBounded } from "./io.ts";
import { isHttpCause, type HttpCause } from "./providers/http.ts";

/**
 * Content-free decision log: ids, counts and closed words only. Never state, instructions or option descriptions.
 * httpCause stays local (not in the v1 export); an "http" row without it was written before 0.5.1.
 */
export interface DecisionRecord {
  v: 1; kind: "decision"; id: string; at: string; questionId: string; optionCount: number; options: string[];
  choice: string | null; margin: number; abstain: boolean; reason: string;
  provider: string; model: string; version?: string; latencyMs: number; labelMass?: number; calibratedAt?: string; stateSha256: string;
  current?: string; tags?: string[]; pii?: boolean; httpCause?: HttpCause;
}
/** identitySha256: sha256 of the verified console identity that labelled it (agent-console plugin only). */
export interface OutcomeRecord { v: 1; kind: "outcome"; id: string; at: string; label: string; identitySha256?: string; upstreamStatus?: number; pii?: boolean }
/** Content-free route record: policy, pick, rules and numbers; hashes of the turn id and evidence, never their text. */
export interface RouteRecord {
  v: 1; kind: "route"; id: string; at: string; policyId: string; turnIdSha256?: string; alias: string | null; effort: string | null;
  reason: string; rules: string[]; fallbackApplied: boolean; pinned: boolean; margin: number; contextTokens: number; pii: boolean;
  provider?: string; model?: string; version?: string; latencyMs?: number; evidenceSha256: string;
  currentAlias?: string; currentEffort?: string; httpCause?: HttpCause;
}
/** What happened to a routed turn. */
export const ROUTE_OUTCOME_WORDS = ["completed", "failed", "retried", "unknown"] as const;
export interface PlacementRecord {
  v: 1; kind: "placement"; id: string; at: string; policyId: string; repoId: string;
  account: string | null; pace: number | null; pii: boolean; rules: string[];
}
const PLACEMENT_OUTCOMES = ["limit_hit", "no_limit_hit"] as const;
type ShadowRecord = DecisionRecord | OutcomeRecord | RouteRecord | PlacementRecord;

const FILE_BYTES = 256 * 1024 * 1024;
const ID = /^[0-9a-f]{32}$/;

export function shadowDir(home: string): string { return join(home, "shadow"); }

async function append(dir: string, at: Date, row: object) {
  await appendLine(join(dir, `${at.toISOString().slice(0, 7)}.jsonl`), JSON.stringify(row));
}

export async function appendDecision(dir: string, question: Question, decision: Decision, stateSha256: string, metadata: Pick<DecisionRecord, "current" | "tags" | "pii" | "httpCause"> = {}, at = new Date()) {
  const row: DecisionRecord = {
    v: 1, kind: "decision", id: decision.id, at: at.toISOString(), questionId: decision.questionId, optionCount: question.options.length, options: question.options.map(o => o.id),
    choice: decision.choice, margin: decision.margin, abstain: decision.abstain, reason: decision.reason,
    provider: decision.decider.provider, model: decision.decider.model, latencyMs: decision.decider.latencyMs,
    ...(decision.decider.version === undefined ? {} : { version: decision.decider.version }),
    ...(decision.labelMass === undefined ? {} : { labelMass: decision.labelMass }),
    ...(decision.calibration ? { calibratedAt: decision.calibration.fittedAt } : {}), stateSha256,
    ...(metadata.current === undefined ? {} : { current: metadata.current }),
    ...(metadata.tags === undefined ? {} : { tags: metadata.tags }),
    ...(metadata.pii === undefined ? {} : { pii: metadata.pii }),
    ...(metadata.httpCause === undefined ? {} : { httpCause: metadata.httpCause }),
  };
  await append(dir, at, row);
}

export async function appendRoute(dir: string, row: RouteRecord) { await append(dir, new Date(row.at), row); }

/** Record the observed HTTP result of a route that the proxy already appended. */
export async function appendRouteOutcome(dir: string, id: string, label: "completed" | "failed", pii: boolean, upstreamStatus?: number) {
  const at = new Date();
  const row: OutcomeRecord = { v: 1, kind: "outcome", id, at: at.toISOString(), label, upstreamStatus, pii };
  await append(dir, at, row);
}

export async function appendPlacement(dir: string, row: PlacementRecord): Promise<void> {
  await append(dir, new Date(row.at), row);
}

export async function readRecords(dir: string): Promise<ShadowRecord[]> {
  let files: string[];
  try { files = (await readdir(dir)).filter(f => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort(); }
  catch (e) {
    // Only "no log yet" is an empty history; anything else must not look like "no records".
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new UsageError(`shadow log: cannot read ${dir} (${(e as NodeJS.ErrnoException).code ?? "error"}); check that it is a directory you can read, or set ADEC_HOME`);
  }
  const rows: ShadowRecord[] = [];
  for (const f of files) {
    const text = await readTextBounded(join(dir, f), FILE_BYTES, "shadow log");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row?.v === 1 && (row.kind === "decision" || row.kind === "outcome" || row.kind === "route" || row.kind === "placement")) rows.push(row);
      } catch { /* a torn last line from a crash is skipped, not fatal */ }
    }
  }
  return rows;
}

/**
 * Record the outcome a consumer observed: for a decision, one of its option ids or accepted|rejected|unknown;
 * for a route, completed|failed|retried|unknown.
 */
export async function labelOutcome(dir: string, id: string, label: string, at = new Date()): Promise<OutcomeRecord> {
  return recordOutcome(dir, id, label, at);
}

/**
 * labelOutcome with the sha256 of a verified actor identity (the console plugin passes acon's meta.identity).
 * Internal: not exported from src/index.ts. The identity itself is never stored.
 */
export async function recordOutcome(dir: string, id: string, label: string, at = new Date(), identitySha256?: string): Promise<OutcomeRecord> {
  if (typeof dir !== "string" || !dir) throw new UsageError("shadow label: give the shadow directory");
  if (typeof id !== "string" || !ID.test(id)) throw new UsageError("shadow label: give the 32-hex id printed by adec ask or adec route or adec route placement");
  if (typeof label !== "string") throw new UsageError("shadow label: give the label as a string");
  const record = (await readRecords(dir)).find((r): r is Exclude<ShadowRecord, OutcomeRecord> => r.kind !== "outcome" && r.id === id);
  if (!record) throw new UsageError(`shadow label: no decision, route or placement ${id} in the shadow log; check ADEC_HOME`);
  if (record.kind === "placement" && record.account === null) throw new UsageError("shadow label: a placement without an account has no limit outcome");
  const allowed: readonly string[] = record.kind === "route" ? ROUTE_OUTCOME_WORDS
    : record.kind === "placement" ? PLACEMENT_OUTCOMES : [...record.options, ...OUTCOME_WORDS];
  if (!OPTION_ID.test(label) || !allowed.includes(label)) throw new UsageError(`shadow label: use one of ${allowed.join(", ")}`);
  if (identitySha256 !== undefined && !/^[0-9a-f]{64}$/.test(identitySha256)) throw new UsageError("shadow label: the actor identity hash must be 64 hex characters");
  const row: OutcomeRecord = { v: 1, kind: "outcome", id, at: at.toISOString(), label, ...(record.pii === undefined ? {} : { pii: record.pii }), ...(identitySha256 === undefined ? {} : { identitySha256 }) };
  await append(dir, at, row);
  return row;
}

/** When the provider last answered and last failed. Rows that called no provider count as neither. */
export interface ProviderHealth { lastAnsweredAt: string | null; lastFailure: { at: string; reason: string; httpCause?: HttpCause } | null }
const PROVIDER_FAILURES = ["timeout", "http", "malformed", "outside_options"];
function trackHealth(health: ProviderHealth, row: DecisionRecord | RouteRecord): void {
  // The log is a local file: only a time and a cause that adec writes reach the reports.
  // The round trip also refuses a date that does not exist, such as November 31.
  if (typeof row.at !== "string") return;
  const at = new Date(row.at);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== row.at) return;
  if (PROVIDER_FAILURES.includes(row.reason)) {
    if (health.lastFailure === null || row.at >= health.lastFailure.at)
      health.lastFailure = { at: row.at, reason: row.reason, ...(row.reason === "http" && isHttpCause(row.httpCause) ? { httpCause: row.httpCause } : {}) };
  } else if ((row.reason === "ok" || row.reason === "low_margin") && (health.lastAnsweredAt === null || row.at > health.lastAnsweredAt)) health.lastAnsweredAt = row.at;
}

export interface QuestionReport extends ProviderHealth {
  questionId: string; decisions: number; abstained: Record<string, number>; labelled: number;
  compared: number; optionWithoutChoice: number; otherWithChoice: number; otherWithoutChoice: number;
  withCurrent: number; differentFromCurrent: number; koCompared: number; ambiguousLabels: number;
  agreed: number; agreement: number | null;
}

function checkDir(dir: unknown, what: string): void {
  if (typeof dir !== "string" || !dir) throw new UsageError(`${what}: give the shadow directory (shadowDir of ADEC_HOME)`);
}

/** Last outcome in log order wins. Only a choice paired with an option label contributes to agreement. */
export async function shadowReport(dir: string): Promise<QuestionReport[]> {
  checkDir(dir, "shadowReport");
  const rows = await readRecords(dir);
  const outcomes = new Map<string, string>();
  for (const r of rows) if (r.kind === "outcome") outcomes.set(r.id, r.label);
  const by = new Map<string, QuestionReport>();
  for (const r of rows) {
    if (r.kind !== "decision") continue;
    const q: QuestionReport = by.get(r.questionId) ?? {
      questionId: r.questionId, decisions: 0, abstained: {}, labelled: 0, agreed: 0, agreement: null,
      compared: 0, optionWithoutChoice: 0, otherWithChoice: 0, otherWithoutChoice: 0,
      withCurrent: 0, differentFromCurrent: 0, koCompared: 0, ambiguousLabels: 0,
      lastAnsweredAt: null, lastFailure: null,
    };
    q.decisions++;
    trackHealth(q, r);
    if (r.abstain) q.abstained[r.reason] = (q.abstained[r.reason] ?? 0) + 1;
    const label = outcomes.get(r.id);
    if (label !== undefined) {
      q.labelled++;
      const option = Array.isArray(r.options) && r.options.includes(label);
      if (option && OUTCOME_WORDS.some(word => word === label)) q.ambiguousLabels++;
      if (r.choice === null) {
        if (option) q.optionWithoutChoice++;
        else q.otherWithoutChoice++;
      } else if (!option) q.otherWithChoice++;
      else {
        q.compared++;
        if (label === r.choice) q.agreed++;
        if (r.current !== undefined) {
          q.withCurrent++;
          if (r.current !== r.choice) q.differentFromCurrent++;
        }
        if (Array.isArray(r.tags) && r.tags.includes("ko")) q.koCompared++;
      }
    }
    by.set(r.questionId, q);
  }
  return [...by.values()].sort((a, b) => a.questionId.localeCompare(b.questionId))
    .map(q => ({ ...q, agreement: q.compared ? q.agreed / q.compared : null }));
}

export interface PolicyReport extends ProviderHealth {
  policyId: string; routes: number; byReason: Record<string, number>; fallbackApplied: number; pinned: number;
  labelled: number; outcomes: Record<string, number>;
}

/** Per-policy route counts; the latest outcome for a route wins. */
export async function routeReport(dir: string): Promise<PolicyReport[]> {
  checkDir(dir, "routeReport");
  const rows = await readRecords(dir);
  const outcomes = new Map<string, string>();
  for (const r of rows) if (r.kind === "outcome") outcomes.set(r.id, r.label);
  const by = new Map<string, PolicyReport>();
  for (const r of rows) {
    if (r.kind !== "route") continue;
    const p = by.get(r.policyId) ?? { policyId: r.policyId, routes: 0, byReason: {}, fallbackApplied: 0, pinned: 0, labelled: 0, outcomes: {}, lastAnsweredAt: null, lastFailure: null };
    p.routes++;
    trackHealth(p, r);
    p.byReason[r.reason] = (p.byReason[r.reason] ?? 0) + 1;
    if (r.fallbackApplied) p.fallbackApplied++;
    if (r.pinned) p.pinned++;
    const label = outcomes.get(r.id);
    if (label !== undefined) { p.labelled++; p.outcomes[label] = (p.outcomes[label] ?? 0) + 1; }
    by.set(r.policyId, p);
  }
  return [...by.values()].sort((a, b) => a.policyId.localeCompare(b.policyId));
}

export interface PlacementReport {
  policyId: string;
  placements: number;
  abstentions: number;
  labelled: number;
  limitHits: number;
  noLimitHits: number;
}

export async function placementReport(dir: string): Promise<PlacementReport[]> {
  checkDir(dir, "placementReport");
  const rows = await readRecords(dir);
  const outcomes = new Map(rows.flatMap(row => row.kind === "outcome" ? [[row.id, row.label] as const] : []));
  const byPolicy = new Map<string, PlacementReport>();
  for (const row of rows) {
    if (row.kind !== "placement") continue;
    const result = byPolicy.get(row.policyId) ?? {
      policyId: row.policyId, placements: 0, abstentions: 0, labelled: 0, limitHits: 0, noLimitHits: 0,
    };
    result.placements++;
    if (row.account === null) result.abstentions++;
    const label = outcomes.get(row.id);
    if (label === "limit_hit") { result.labelled++; result.limitHits++; }
    if (label === "no_limit_hit") { result.labelled++; result.noLimitHits++; }
    byPolicy.set(row.policyId, result);
  }
  return [...byPolicy.values()].sort((a, b) => a.policyId.localeCompare(b.policyId));
}
