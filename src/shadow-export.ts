import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { OPTION_ID, QUESTION_ID, parseTags, UsageError } from "./contract.ts";
import { POLICY_ID } from "./policy.ts";

export const SHADOW_EXPORT_SCHEMA = "agent-decide.shadow-export/v1";
const MONTH_FILE = /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;
const CHUNK_BYTES = 64 * 1024;
const CURSOR_LIMIT = 1024 * 1024;

export interface ShadowExportTrailer {
  type: "trailer";
  schema: typeof SHADOW_EXPORT_SCHEMA;
  exported: number;
  nextCursor: string;
  incomplete: boolean;
  tornLines: number;
  invalidRows: number;
}

type Check = (value: unknown) => boolean;
const match = (pattern: RegExp): Check => value => typeof value === "string" && pattern.test(value);
const list = (check: Check): Check => value => Array.isArray(value) && value.every(check);
const nullable = (check: Check): Check => value => value === null || check(value);
const word = (words: string[]): Check => value => typeof value === "string" && words.includes(value);
const bool: Check = value => typeof value === "boolean";
const finite: Check = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isoTime = match(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
const id = match(/^[a-f0-9]{32}$/), sha = match(/^[a-f0-9]{64}$/);
const option = match(OPTION_ID), alias = match(/^[a-z0-9][a-z0-9._/:-]{0,63}$/), effort = match(/^[a-z0-9][a-z0-9_-]{0,15}$/);
const model = match(/^[A-Za-z0-9][A-Za-z0-9._/:-]*$/);
const provider = match(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const reasons = ["ok", "low_margin", "off_prem", "timeout", "http", "malformed", "outside_options", "state_too_long"];
const routeWords = ["explicit", "no_candidate", "pinned", "single"];
const tags: Check = value => {
  if (!Array.isArray(value)) return false;
  try { parseTags(value, "shadow export"); return true; } catch { return false; }
};
const schemas = {
  decision: {
    required: { questionId: match(QUESTION_ID), optionCount: finite, options: list(option), choice: nullable(option), margin: finite,
      abstain: bool, reason: word(reasons), provider, model, latencyMs: finite, stateSha256: sha },
    optional: { version: model, labelMass: finite, calibratedAt: isoTime, current: option, tags },
  },
  route: {
    required: { policyId: match(POLICY_ID), alias: nullable(alias), effort: nullable(effort), reason: word([...reasons, ...routeWords]),
      rules: list(word([...routeWords, "onprem_only", "no_downgrade", "ctx_max", "pin_broken"])), fallbackApplied: bool,
      pinned: bool, margin: finite, contextTokens: finite, evidenceSha256: sha },
    optional: { turnIdSha256: sha, provider, model, version: model, latencyMs: finite, currentAlias: alias, currentEffort: effort },
  },
  outcome: {
    required: { label: option },
    optional: { identitySha256: sha, upstreamStatus: finite },
  },
} satisfies Record<string, { required: Record<string, Check>; optional: Record<string, Check> }>;

function projectRow(line: Buffer): Record<string, unknown> | null | undefined {
  const raw = JSON.parse(line.toString("utf8")) as Record<string, unknown> | null;
  if (!raw || raw.v !== 1 || !id(raw.id) || !isoTime(raw.at)) return;
  const kind = raw.kind;
  // Placement uses its own row type, outside the decision/route/outcome v1 export.
  if (kind === "placement") return null;
  if (kind !== "decision" && kind !== "route" && kind !== "outcome") return;
  const { required, optional } = schemas[kind];
  const row: Record<string, unknown> = { v: 1, kind, id: raw.id, at: raw.at, pii: typeof raw.pii === "boolean" ? raw.pii : null };
  for (const [key, check] of Object.entries(required)) {
    if (!check(raw[key])) return;
    row[key] = raw[key];
  }
  for (const [key, check] of Object.entries(optional)) {
    if (raw[key] === undefined) continue;
    if (!check(raw[key])) return;
    row[key] = raw[key];
  }
  return row;
}

function decodeCursor(cursor: unknown): Map<string, number> {
  if (cursor === undefined) return new Map();
  const bad = () => new UsageError("shadow export: use the nextCursor from a previous export");
  if (typeof cursor !== "string" || cursor.length > CURSOR_LIMIT || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw bad();
  try {
    const token = Buffer.from(cursor, "base64url");
    if (token.toString("base64url") !== cursor) throw bad();
    const value = JSON.parse(token.toString("utf8")) as unknown;
    if (!Array.isArray(value) || value[0] !== 1 || value.length !== 2 || !Array.isArray(value[1])) throw bad();
    const offsets = new Map<string, number>();
    for (const entry of value[1]) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !MONTH_FILE.test(entry[0])
        || !Number.isSafeInteger(entry[1]) || entry[1] < 0 || offsets.has(entry[0])) throw bad();
      offsets.set(entry[0], entry[1]);
    }
    return offsets;
  } catch { throw bad(); }
}

interface ExportLine { end: number; line: Buffer | null }

/** Scan the file size observed on open. A trailing unterminated line is never committed to the cursor. */
async function* lines(path: string, start: number): AsyncGenerator<ExportLine> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch { throw new UsageError("shadow export: cannot open a monthly shadow file"); }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new UsageError("shadow export: monthly shadow files must be regular files");
    const buf = Buffer.alloc(CHUNK_BYTES);
    const { size } = stat;
    if (start > size || (start > 0 && ((await handle.read(buf, 0, 1, start - 1)).bytesRead !== 1 || buf[0] !== 10)))
      throw new UsageError("shadow export: cursor no longer matches the shadow log; restart the export");
    let pending = Buffer.alloc(0), oversized = false, committed = start;
    for (let pos = start; pos < size;) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, size - pos), pos);
      if (bytesRead === 0) throw new UsageError("shadow export: shadow file shrank during export; retry from the previous cursor");
      const chunk = buf.subarray(0, bytesRead);
      let from = 0;
      while (from < chunk.length) {
        const lf = chunk.indexOf(10, from);
        const part = chunk.subarray(from, lf === -1 ? chunk.length : lf);
        oversized ||= pending.length + part.length > CHUNK_BYTES;
        if (!oversized) pending = Buffer.concat([pending, part]);
        if (lf === -1) break;
        committed = pos + lf + 1;
        yield { end: committed, line: oversized ? null : pending };
        pending = Buffer.alloc(0);
        oversized = false;
        from = lf + 1;
      }
      pos += bytesRead;
    }
    if (committed < size) yield { end: committed, line: null };
  } finally { await handle.close(); }
}

/** Rows followed by one trailer. All records are projected onto the persisted, content-free schema. */
export async function* exportShadow(dir: string, cursor?: string): AsyncGenerator<Record<string, unknown> | ShadowExportTrailer> {
  if (typeof dir !== "string" || !dir) throw new UsageError("shadow export: give the shadow directory");
  const offsets = decodeCursor(cursor);
  let files: string[];
  try { files = (await readdir(dir)).filter(name => MONTH_FILE.test(name)).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new UsageError("shadow export: cannot read the shadow directory");
    files = [];
  }
  const names = new Set(files);
  if ([...offsets.keys()].some(name => !names.has(name)))
    throw new UsageError("shadow export: a cursor file is missing; restart the export");
  let exported = 0, tornLines = 0, invalidRows = 0;
  for (const name of files) {
    let offset = offsets.get(name) ?? 0;
    for await (const { end, line } of lines(join(dir, name), offset)) {
      if (line === null) tornLines++;
      else if (line.toString("utf8").trim()) {
        let row: Record<string, unknown> | null | undefined;
        try { row = projectRow(line); }
        catch { tornLines++; offset = end; continue; }
        if (row === undefined) invalidRows++;
        else if (row !== null) { exported++; yield row; }
      }
      offset = end;
    }
    offsets.set(name, offset);
  }
  yield {
    type: "trailer", schema: SHADOW_EXPORT_SCHEMA, exported,
    nextCursor: Buffer.from(JSON.stringify([1, [...offsets]])).toString("base64url"),
    incomplete: tornLines > 0 || invalidRows > 0, tornLines, invalidRows,
  };
}
