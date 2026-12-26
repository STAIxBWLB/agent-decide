import { expect, test } from "bun:test";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../src/contract.ts";
import { decide } from "../src/decide.ts";
import { route } from "../src/route.ts";
import { labelOutcome, readRecords, routeReport, shadowReport } from "../src/shadow.ts";
import { fakeServer, provider, question, systemOneAnswer, tempDir } from "./fakes.ts";

test("AC7: shadow records hold no state, instructions or descriptions, and report agreement from outcomes", async () => {
  const dir = tempDir();
  const fake = fakeServer(() => systemOneAnswer({ implement: 0.8, review: 0.1, plan: 0.1 }));
  try {
    const opts = { shadowDir: dir, key: async () => undefined };
    const secretState = "SECRET-STATE-TEXT student 2026123";
    const a = await decide({ question, state: secretState, current: "review", tags: ["ko", "test.case_1"] }, provider(fake.url), opts);
    const b = await decide({ question, state: secretState }, provider(fake.url), opts);
    await decide({ question, state: secretState, minMargin: 0.9 }, provider(fake.url), opts);
    await labelOutcome(dir, a.id, "implement");
    await labelOutcome(dir, b.id, "review");
    const text = readdirSync(dir).map(f => readFileSync(join(dir, f), "utf8")).join("");
    for (const leak of [secretState, "Pick the task class", "write code", "review a change"]) expect(text).not.toContain(leak);
    expect(text).toContain('"stateSha256"');
    expect(text).toContain('"optionCount":3');
    const rows = await readRecords(dir);
    expect(rows.find(row => row.id === a.id)).toMatchObject({ current: "review", tags: ["ko", "test.case_1"] });
    const oldShape = rows.find(row => row.id === b.id);
    expect(oldShape).not.toHaveProperty("current");
    expect(oldShape).not.toHaveProperty("tags");
    expect(fake.seen[0]!.body).not.toHaveProperty("current");
    expect(fake.seen[0]!.body).not.toHaveProperty("tags");
    const [r] = await shadowReport(dir);
    expect(r).toEqual({ questionId: "test.triage.v1", decisions: 3, abstained: { low_margin: 1 }, labelled: 2, agreed: 1, agreement: 0.5,
      compared: 2, optionWithoutChoice: 0, otherWithChoice: 0, otherWithoutChoice: 0, ambiguousLabels: 0,
      withCurrent: 1, differentFromCurrent: 1, koCompared: 1, lastAnsweredAt: expect.any(String), lastFailure: null });
  } finally { fake.stop(); }
});

test("#88: only labelled choices with an option label contribute to agreement", async () => {
  const dir = tempDir();
  const file = join(dir, "2026-12.jsonl");
  const add = (row: object) => appendFileSync(file, JSON.stringify({ v: 1, ...row }) + "\n");
  const decision = { kind: "decision", questionId: "q", options: ["a", "b"], choice: "a", current: "a", tags: ["ko"] };
  const outcome = (id: number, label: string) => add({ kind: "outcome", id: String(id), label });
  add({ ...decision, id: "1" });
  add({ ...decision, id: "2" });
  add({ ...decision, id: "3", choice: null, abstain: true, reason: "http" });
  add({ ...decision, id: "4", choice: null, abstain: true, reason: "low_margin" });
  add({ ...decision, id: "5" });
  outcome(1, "a"); outcome(2, "accepted"); outcome(3, "rejected"); outcome(4, "a");
  const [q] = await shadowReport(dir);
  expect(q).toMatchObject({ decisions: 5, labelled: 4, compared: 1, optionWithoutChoice: 1, otherWithChoice: 1,
    otherWithoutChoice: 1, withCurrent: 1, differentFromCurrent: 0, koCompared: 1, agreed: 1, agreement: 1, ambiguousLabels: 0 });
  outcome(1, "b");
  expect((await shadowReport(dir))[0]).toMatchObject({ labelled: 4, compared: 1, agreement: 0 });
  outcome(1, "unknown"); outcome(4, "rejected");
  add({ ...decision, id: "6", questionId: "r", options: ["a", "accepted"] });
  add({ ...decision, id: "7", questionId: "r", options: ["a", "unknown"], choice: null, abstain: true, reason: "http" });
  outcome(6, "accepted"); outcome(7, "unknown");
  const [generic, collision] = await shadowReport(dir);
  expect(generic).toMatchObject({ questionId: "q", labelled: 4, compared: 0, otherWithChoice: 2, otherWithoutChoice: 2,
    optionWithoutChoice: 0, withCurrent: 0, koCompared: 0, agreement: null, ambiguousLabels: 0 });
  expect(collision).toMatchObject({ questionId: "r", labelled: 2, compared: 1, optionWithoutChoice: 1, ambiguousLabels: 2, agreement: 0 });
});

test("outcome labels must be an option id or a closed word, for a known decision", async () => {
  const dir = tempDir();
  const fake = fakeServer(() => systemOneAnswer({ implement: 0.8, review: 0.1, plan: 0.1 }));
  try {
    const d = await decide({ question, state: "s" }, provider(fake.url), { shadowDir: dir, key: async () => undefined });
    await expect(labelOutcome(dir, d.id, "nonsense")).rejects.toThrow(UsageError);
    await expect(labelOutcome(dir, "0".repeat(32), "accepted")).rejects.toThrow(UsageError);
    await expect(labelOutcome(dir, "short", "accepted")).rejects.toThrow(UsageError);
    expect((await labelOutcome(dir, d.id, "accepted")).label).toBe("accepted");
  } finally { fake.stop(); }
});

test("review r2: a torn last line does not swallow the next records", async () => {
  const dir = tempDir();
  const fake = fakeServer(() => systemOneAnswer({ implement: 0.8, review: 0.1, plan: 0.1 }));
  try {
    const opts = { shadowDir: dir, key: async () => undefined };
    await decide({ question, state: "s" }, provider(fake.url), opts);
    const file = join(dir, readdirSync(dir)[0]!);
    appendFileSync(file, '{"v":1,"kind":"decision","id":"to'); // crash mid-write
    const d = await decide({ question, state: "s" }, provider(fake.url), opts);
    await labelOutcome(dir, d.id, "implement");
    const [r] = await shadowReport(dir);
    expect(r).toMatchObject({ decisions: 2, labelled: 1, agreement: 1 });
  } finally { fake.stop(); }
});

test("#81: an http row names its cause, and the answer does not", async () => {
  // Promises 100 bytes, sends one and hangs up.
  const broken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket) { socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"); setTimeout(() => socket.end(), 20); } } });
  const refused = fakeServer(() => new Response("SECRET-BODY", { status: 503 }));
  const closed = fakeServer(() => new Response("")); closed.stop();
  const odd = fakeServer(() => new Response("not json"));
  try {
    for (const [url, reason, httpCause] of [[refused.url, "http", "status_503"], [closed.url, "http", "no_response"], [`http://127.0.0.1:${broken.port}`, "http", "body_failed"], [odd.url, "malformed", undefined]] as const) {
      const dir = tempDir();
      const d = await decide({ question, state: "s" }, provider(url), { shadowDir: dir, key: async () => undefined });
      expect(d.reason).toBe(reason);
      expect(d).not.toHaveProperty("httpCause");
      const [row] = await readRecords(dir);
      expect({ url, cause: (row as { httpCause?: string }).httpCause }).toEqual({ url, cause: httpCause });
      expect(JSON.stringify(row)).not.toContain("SECRET-BODY");
    }
  } finally { broken.stop(true); refused.stop(); odd.stop(); }
});

test("#81: a route row names the http cause, and the route answer does not", async () => {
  const dir = tempDir();
  const refused = fakeServer(() => new Response("", { status: 401 }));
  const policy = { policyId: "test.chat", provider: "fake", instructions: "Pick.", contextLimit: 1000, minMargin: 0, default: { alias: "a", effort: "low" },
    candidates: [{ alias: "a", efforts: ["low"], onPrem: true }, { alias: "b", efforts: ["low"], onPrem: true }] };
  try {
    const r = await route({ policyId: "test.chat", evidence: "e", constraints: { contextTokens: 10, pii: false } }, policy, provider(refused.url), { shadowDir: dir, key: async () => undefined });
    expect(r).toMatchObject({ reason: "http", fallbackApplied: true });
    expect(r).not.toHaveProperty("httpCause");
    const [row] = await readRecords(dir);
    expect(row).toMatchObject({ kind: "route", httpCause: "status_401" });
    const [p] = await routeReport(dir);
    expect(p).toMatchObject({ lastAnsweredAt: null, lastFailure: { reason: "http", httpCause: "status_401" } });
  } finally { refused.stop(); }
});

test("#81: the report keeps the newest answer and failure, and ignores rows that called no provider", async () => {
  const dir = tempDir();
  const row = (n: number, at: string, reason: string, extra = {}) => JSON.stringify({ v: 1, kind: "decision", id: String(n).padStart(32, "0"), at, questionId: "q", optionCount: 2, options: ["a", "b"],
    choice: null, margin: 0, abstain: true, reason, provider: "p", model: "m", latencyMs: 1, stateSha256: "a".repeat(64), ...extra }) + "\n";
  appendFileSync(join(dir, "2026-12.jsonl"),
    row(1, "2026-12-03T00:00:00.000Z", "http", { httpCause: "status_500" }) + row(2, "2026-12-01T00:00:00.000Z", "timeout")
    + row(3, "2026-12-05T00:00:00.000Z", "low_margin") + row(4, "2026-12-04T00:00:00.000Z", "ok")
    + row(5, "2026-12-09T00:00:00.000Z", "off_prem") + row(6, "2026-12-09T00:00:00.000Z", "state_too_long"));
  const [r] = await shadowReport(dir);
  expect(r).toMatchObject({ lastAnsweredAt: "2026-12-05T00:00:00.000Z", lastFailure: { at: "2026-12-03T00:00:00.000Z", reason: "http", httpCause: "status_500" } });
  // A failure row from before 0.5.1 has no cause: the report leaves it out instead of guessing.
  appendFileSync(join(dir, "2026-12.jsonl"), row(7, "2026-12-10T00:00:00.000Z", "http"));
  expect((await shadowReport(dir))[0]!.lastFailure).toEqual({ at: "2026-12-10T00:00:00.000Z", reason: "http" });
  // Only what adec writes reaches the reports: a foreign cause, a cause on another reason and a foreign time are dropped.
  appendFileSync(join(dir, "2026-12.jsonl"), row(8, "2026-12-11T00:00:00.000Z", "http", { httpCause: { text: "x" } }));
  expect((await shadowReport(dir))[0]!.lastFailure).toEqual({ at: "2026-12-11T00:00:00.000Z", reason: "http" });
  appendFileSync(join(dir, "2026-12.jsonl"), row(9, "2026-12-12T00:00:00.000Z", "timeout", { httpCause: "status_500" }) + row(10, "zzz", "http")
    + row(11, "2026-12-32T00:00:00.000Z", "http") + row(12, "2027-02-30T00:00:00.000Z", "http"));
  expect((await shadowReport(dir))[0]!.lastFailure).toEqual({ at: "2026-12-12T00:00:00.000Z", reason: "timeout" });
  // A time that is no string must not abort the report.
  appendFileSync(join(dir, "2026-12.jsonl"), row(14, { toString: null } as never, "http"));
  expect((await shadowReport(dir))[0]!.lastFailure).toEqual({ at: "2026-12-12T00:00:00.000Z", reason: "timeout" });
  // A 2xx status is never the cause of a failure.
  appendFileSync(join(dir, "2026-12.jsonl"), row(13, "2026-12-13T00:00:00.000Z", "http", { httpCause: "status_200" }));
  expect((await shadowReport(dir))[0]!.lastFailure).toEqual({ at: "2026-12-13T00:00:00.000Z", reason: "http" });
});
