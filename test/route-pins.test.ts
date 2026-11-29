import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../src/contract.ts";
import { parseConfig } from "../src/config.ts";
import { pinKey, PinStore } from "../src/route.ts";
import { loadRoutePins, pinFile, saveRoutePins } from "../src/route-pins.ts";
import { serve } from "../src/serve.ts";
import { fakeServer, systemOneAnswer, tempDir } from "./fakes.ts";

const POLICY = {
  policyId: "test.chat", provider: "fake", instructions: "pick a model.",
  candidates: [{ alias: "fast", efforts: ["low"], onPrem: true }, { alias: "big", efforts: ["high"], onPrem: true }],
  default: { alias: "fast", effort: "low" },
};
const TURN = "TURN-SENTINEL-77";

function home(url: string, extra: Record<string, unknown> = {}) {
  const dir = tempDir();
  writeFileSync(join(dir, "key.txt"), "k");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ providers: { fake: { kind: "systemone", endpoint: url, model: "fake-1.0", keyFile: join(dir, "key.txt"), onPrem: true } }, default: "fake", ...extra }));
  mkdirSync(join(dir, "policies"));
  writeFileSync(join(dir, "policies", "test.chat.json"), JSON.stringify(POLICY));
  return dir;
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const routeReq = { policyId: "test.chat", turnId: TURN, evidence: "x", constraints: { contextTokens: 1 } };
// The decider picks p2 (big/high) once; afterwards a pin answers without asking.
const decider = () => fakeServer(() => systemOneAnswer({ p1: 0.1, p2: 0.9 }));

test("pinKey hashes policy and turn; the checkpoint holds no raw turn id and is mode 0600", async () => {
  expect(pinKey("a", "b")).toMatch(/^[a-f0-9]{64}$/);
  expect(pinKey("a", "b")).not.toBe(pinKey("a\0b", ""));
  const dir = tempDir(), pins = new PinStore();
  pins.set(pinKey("test.chat", TURN), { alias: "big", effort: "high" });
  expect(await saveRoutePins(dir, pins)).toBe(1);
  const text = readFileSync(pinFile(dir), "utf8");
  expect(text).not.toContain(TURN);
  expect(text).toContain(pinKey("test.chat", TURN));
  expect(statSync(pinFile(dir)).mode & 0o777).toBe(0o600);
  const back = new PinStore();
  expect(await loadRoutePins(dir, back)).toEqual({ restored: 1, skipped: 0 });
  expect(back.get(pinKey("test.chat", TURN))).toEqual({ alias: "big", effort: "high" });
});

test("expired and malformed entries are dropped on load; the entry bound holds; a missing file loads nothing", async () => {
  let t = 1_000_000;
  const dir = tempDir(), pins = new PinStore(30 * 60_000, 10_000, () => t);
  expect(await loadRoutePins(dir, pins)).toEqual({ restored: 0, skipped: 0 });
  const now = Date.now(), k = (n: number) => pinKey("p", `t${n}`);
  mkdirSync(join(dir, "runtime"));
  writeFileSync(pinFile(dir), JSON.stringify({ v: 1, pins: [
    { key: k(1), alias: "big", effort: "high", expiresAt: now - 1 },
    { key: "raw-turn", alias: "big", effort: "high", expiresAt: now + 60_000 },
    { key: k(2), alias: "BAD ALIAS", effort: "high", expiresAt: now + 60_000 },
    { key: k(3), alias: "big", effort: "high", expiresAt: now + 60_000, turnId: "x" },
    { key: k(4), alias: "big", effort: "high", expiresAt: now + 60_000 },
  ] }));
  const live = new PinStore();
  expect(await loadRoutePins(dir, live)).toEqual({ restored: 1, skipped: 3 });
  expect(live.get(k(4))).toBeDefined();
  writeFileSync(pinFile(dir), "{broken");
  expect(await loadRoutePins(dir, new PinStore())).toEqual({ restored: 0, skipped: 1 });
  // The store's own bound keeps the newest 10000; the file never exceeds it.
  const many = new PinStore();
  for (let i = 0; i < 10_050; i++) many.set(k(i), { alias: "big", effort: "high" });
  // 10000 entries are about 1.4 MB, so the 1 MiB bound drops the oldest; the newest pin is always kept.
  const written = await saveRoutePins(dir, many);
  expect(written).toBeLessThanOrEqual(10_000);
  expect(written).toBeGreaterThan(5_000);
  expect(readFileSync(pinFile(dir)).length).toBeLessThanOrEqual(1024 * 1024);
  expect(readFileSync(pinFile(dir), "utf8")).toContain(k(10_049));
  // An entry past its TTL is not written.
  pins.set(k(9), { alias: "big", effort: "high" });
  t += 31 * 60_000;
  expect(pins.entries()).toHaveLength(0);
});

test("config persistRoutePins is a boolean", () => {
  const p = { kind: "systemone", endpoint: "http://127.0.0.1:1", model: "m", keyFile: "/k", onPrem: false };
  expect(parseConfig({ providers: { a: p }, persistRoutePins: true }).persistRoutePins).toBe(true);
  expect(() => parseConfig({ providers: { a: p }, persistRoutePins: "yes" })).toThrow(UsageError);
  expect(parseConfig({ providers: { a: p } })).not.toHaveProperty("persistRoutePins");
});

test("AC3: a pin survives a restart through the checkpoint; a dropped candidate gives pin_broken", async () => {
  const fake = decider(), dir = home(fake.url, { persistRoutePins: true });
  const a = await serve({ home: dir, port: 0 });
  try {
    expect(await (await post(`${a.url}/v1/route`, routeReq)).json()).toMatchObject({ alias: "big", pinned: false });
    expect(await a.checkpoint()).toBe(true);
  } finally { a.stop(); }
  const b = await serve({ home: dir, port: 0 });
  try {
    expect(await (await post(`${b.url}/v1/route`, routeReq)).json()).toMatchObject({ alias: "big", pinned: true, reason: "pinned" });
    expect(fake.seen).toHaveLength(1);
    await b.checkpoint();
  } finally { b.stop(); }
  // The policy drops big: the restored pin is re-checked and broken.
  writeFileSync(join(dir, "policies", "test.chat.json"), JSON.stringify({ ...POLICY, candidates: [POLICY.candidates[0]] }));
  const c = await serve({ home: dir, port: 0 });
  try {
    const r: any = await (await post(`${c.url}/v1/route`, routeReq)).json();
    expect(r).toMatchObject({ alias: "fast", pinned: false });
    expect(r.rules).toContain("pin_broken");
  } finally { c.stop(); fake.stop(); }
});

test("without persistence nothing is written or read", async () => {
  const fake = decider(), dir = home(fake.url);
  const s = await serve({ home: dir, port: 0 });
  try {
    await post(`${s.url}/v1/route`, routeReq);
    expect(await s.checkpoint()).toBe(false);
    expect(() => statSync(pinFile(dir))).toThrow();
  } finally { s.stop(); fake.stop(); }
  await expect(serve({ home: dir, port: 0, persistPins: "yes" as never })).rejects.toThrow(UsageError);
});

async function spawnServe(dir: string) {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "bin", "adec.js"), "serve", "--port", "0", "--persist-pins"], { env: { ...process.env, ADEC_HOME: dir }, stdout: "pipe", stderr: "pipe" });
  const line = new TextDecoder().decode((await proc.stdout.getReader().read()).value);
  return { proc, url: /listening on (http:\/\/\S+)/.exec(line)![1]! };
}
const exited = (proc: ReturnType<typeof Bun.spawn>) => Promise.race([proc.exited, Bun.sleep(5000).then(() => { proc.kill("SIGKILL"); return "hung"; })]);
const waitFor = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(30); return check(); };

test("AC3: adec serve --persist-pins checkpoints on SIGHUP and SIGTERM; the next process answers from the pin", async () => {
  const fake = decider(), dir = home(fake.url);
  try {
    const first = await spawnServe(dir);
    expect(await (await post(`${first.url}/v1/route`, routeReq)).json()).toMatchObject({ alias: "big", pinned: false });
    first.proc.kill("SIGHUP");
    expect(await waitFor(() => { try { return readFileSync(pinFile(dir), "utf8").includes(pinKey("test.chat", TURN)); } catch { return false; } })).toBe(true);
    first.proc.kill("SIGTERM");
    expect(await exited(first.proc)).toBe(0);
    const second = await spawnServe(dir);
    try { expect(await (await post(`${second.url}/v1/route`, routeReq)).json()).toMatchObject({ alias: "big", pinned: true }); }
    finally { second.proc.kill("SIGINT"); expect(await exited(second.proc)).toBe(0); }
    expect(fake.seen).toHaveLength(1);
    expect(readFileSync(pinFile(dir), "utf8")).not.toContain(TURN);
  } finally { fake.stop(); }
});

test("AC4: POST /v1/shadow/label uses the adec shadow label parser and the loopback guards", async () => {
  const fake = decider(), dir = home(fake.url);
  const s = await serve({ home: dir, port: 0 });
  try {
    const d: any = await (await post(`${s.url}/v1/route`, routeReq)).json();
    const url = `${s.url}/v1/shadow/label`;
    const ok = await post(url, { id: d.id, label: "completed" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ kind: "outcome", id: d.id, label: "completed" });
    expect((await post(url, { id: d.id, label: "not-a-word" })).status).toBe(400);
    expect((await post(url, { id: "nothex", label: "completed" })).status).toBe(400);
    expect((await post(url, { id: d.id, label: "completed", extra: 1 })).status).toBe(400);
    expect((await post(url, { id: "0".repeat(32), label: "completed" })).status).toBe(400);
    expect((await post(url, { id: d.id, label: "completed" }, { origin: "http://localhost" })).status).toBe(403);
    expect((await post(url, { id: d.id, label: "completed" }, { host: "evil.example" })).status).toBe(403);
    expect((await fetch(url)).status).toBe(405);
  } finally { s.stop(); fake.stop(); }
});
