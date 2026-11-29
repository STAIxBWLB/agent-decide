import { mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { UsageError } from "./contract.ts";
import { readTextBounded } from "./io.ts";
import { parsePair } from "./policy.ts";
import type { PinStore } from "./route.ts";

/**
 * Opt-in route-pin checkpoint for adec serve (#19 T1). The file holds only pinKey hashes (sha256 of policyId, NUL, turnId),
 * the picked alias and effort and the expiry time: never a raw turn id, evidence or request content. Written atomically
 * (temporary file, then rename), mode 0600, at most 10000 entries and 1 MiB.
 */
export const PIN_FILE_BYTES = 1024 * 1024;
export const PIN_FILE_ENTRIES = 10_000;
const KEY = /^[a-f0-9]{64}$/;

export const pinFile = (home: string) => join(home, "runtime", "route-pins.json");

interface Entry { key: string; alias: string; effort: string; expiresAt: number }

/** Write the live pins (newest kept when over the bounds). Returns how many were written. */
export async function saveRoutePins(home: string, pins: PinStore): Promise<number> {
  let entries: Entry[] = pins.entries().map(e => ({ key: e.key, alias: e.pair.alias, effort: e.pair.effort, expiresAt: e.expiresAt }));
  entries = entries.slice(-PIN_FILE_ENTRIES);
  let text = JSON.stringify({ v: 1, pins: entries });
  // Drop the oldest until the file fits its byte bound.
  while (Buffer.byteLength(text) > PIN_FILE_BYTES && entries.length) { entries = entries.slice(Math.ceil(entries.length / 10)); text = JSON.stringify({ v: 1, pins: entries }); }
  const file = pinFile(home), tmp = `${file}.${process.pid}.tmp`;
  try { await mkdir(join(home, "runtime"), { recursive: true, mode: 0o700 }); }
  catch { throw new UsageError("route pins: cannot create ADEC_HOME/runtime; check its permissions"); }
  let handle;
  try { handle = await open(tmp, "w", 0o600); }
  catch { throw new UsageError("route pins: cannot write ADEC_HOME/runtime/route-pins.json; check its permissions"); }
  try {
    await handle.chmod(0o600);
    await handle.writeFile(text);
    await handle.sync();
    await handle.close();
    await rename(tmp, file);
  } catch {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw new UsageError("route pins: cannot write ADEC_HOME/runtime/route-pins.json; check free space and permissions");
  }
  return entries.length;
}

/**
 * Load unexpired pins into the store. A missing file loads nothing; a malformed file or entry is skipped, never fatal,
 * so a bad checkpoint only costs fresh route decisions. Returns how many were restored.
 */
export async function loadRoutePins(home: string, pins: PinStore): Promise<{ restored: number; skipped: number }> {
  let text: string;
  try { text = await readTextBounded(pinFile(home), PIN_FILE_BYTES, "route pins"); }
  catch { return { restored: 0, skipped: 0 }; }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { restored: 0, skipped: 1 }; }
  const list = raw && typeof raw === "object" && (raw as { v?: unknown }).v === 1 ? (raw as { pins?: unknown }).pins : undefined;
  if (!Array.isArray(list)) return { restored: 0, skipped: 1 };
  let restored = 0, skipped = 0;
  for (const e of list.slice(-PIN_FILE_ENTRIES)) {
    const ok = e && typeof e === "object" && Object.keys(e).sort().join() === "alias,effort,expiresAt,key"
      && typeof e.key === "string" && KEY.test(e.key) && Number.isSafeInteger(e.expiresAt);
    let pair;
    try { pair = ok ? parsePair({ alias: e.alias, effort: e.effort }, "route pin") : undefined; } catch { pair = undefined; }
    if (!pair) { skipped++; continue; }
    // A pin may not outlive its TTL, whatever the file says.
    if (pins.restore(e.key, pair, Math.min(e.expiresAt, Date.now() + pins.ttlMs))) restored++;
  }
  return { restored, skipped };
}
