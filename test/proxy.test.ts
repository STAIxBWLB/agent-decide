import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "../src/serve.ts";
import { readRecords, shadowDir } from "../src/shadow.ts";
import { fakeServer, systemOneAnswer, tempDir } from "./fakes.ts";

const PROMPT = "PROXY-PROMPT-한글-SENTINEL";
const COMPLETION = "PROXY-COMPLETION-SENTINEL";
const KEY = "PROXY-KEY-SENTINEL";
const TOOL = "PROXY-TOOL-SCHEMA-SENTINEL";
const PATH = "/v1/chat/completions";
const payload = {
  model: "model-a-1", reasoning_effort: "low",
  messages: [
    { role: "system", content: "PROXY-SYSTEM-SENTINEL" },
    { role: "user", content: PROMPT },
  ],
  tools: [{ type: "function", function: { name: "test", description: TOOL } }],
};
const upstreamName = "gateway-1";
const candidates = [
  { alias: "model-a-1", efforts: ["low"], onPrem: true },
  { alias: "model-b-1", efforts: ["high"], onPrem: true },
];

function makeHome(decider: string, gateway: string, settings: {
  providerOnPrem?: boolean; upstreamOnPrem?: boolean; allOffPrem?: boolean; providerTimeout?: number; upstreamTimeout?: number; ctxMax?: number;
} = {}) {
  const home = tempDir();
  const keyFile = join(home, "key.txt");
  writeFileSync(keyFile, KEY);
  writeFileSync(join(home, "config.json"), JSON.stringify({
    providers: { fake: { kind: "systemone", endpoint: decider, model: "decider-1", onPrem: settings.providerOnPrem ?? true, maxStateChars: 12, timeoutMs: settings.providerTimeout ?? 1000 } },
    upstreams: { [upstreamName]: { endpoint: gateway, keyFile, onPrem: settings.upstreamOnPrem ?? true, timeoutMs: settings.upstreamTimeout ?? 3000 } },
    defaultProxyPolicy: "chat",
  }));
  mkdirSync(join(home, "policies"));
  const policy = { instructions: "PROXY-INSTRUCTIONS-SENTINEL", provider: "fake", upstream: upstreamName,
    candidates: candidates.map(candidate => ({ ...candidate, onPrem: !settings.allOffPrem, ctxMax: settings.ctxMax })),
    default: { alias: "model-a-1", effort: "low" },
  };
  for (const [policyId, flags] of Object.entries({ chat: {}, "chat-pii": { pii: true }, "chat-private": { private: true } }))
    writeFileSync(join(home, "policies", `${policyId}.json`), JSON.stringify({ ...policy, policyId, ...flags }));
  return home;
}

const post = (url: string, body: unknown = payload, headers: Record<string, string> = {}) => fetch(url + PATH, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});

function socketCounter() {
  let count = 0;
  const server = Bun.listen({
    hostname: "127.0.0.1", port: 0,
    socket: { open(socket) { count++; socket.end(); }, data() {}, error() {} },
  });
  return { url: `http://127.0.0.1:${server.port}`, connections: () => count, stop: () => server.stop(true) };
}

test("#20: proxy stays off by default and the opt-in route streams before the SSE source closes", async () => {
  const decider = fakeServer(() => systemOneAnswer({ p1: 0.1, p2: 0.9 }));
  const ending = Promise.withResolvers<void>();
  const upstream = fakeServer(body => {
    if (!body.stream) return Response.json({ choices: [{ message: { content: COMPLETION } }] });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: "${COMPLETION}"\n\n`));
        void ending.promise.then(() => {
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const headerTimeoutMs = 400;
  const home = makeHome(decider.url, upstream.url, { upstreamTimeout: headerTimeoutMs });
  const disabled = await serve({ home, port: 0 });
  try {
    expect((await post(disabled.url)).status).toBe(404);
    expect(decider.seen).toHaveLength(0);
    expect(upstream.seen).toHaveLength(0);
  } finally { disabled.stop(); }

  const proxy = await serve({ home, port: 0, proxy: true, upstream: upstreamName });
  try {
    const headers = { "x-adec-turn-id": "client-turn-1", authorization: "Bearer client-secret" };
    const response = await post(proxy.url, payload, headers);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(COMPLETION);
    expect(response.headers.get("x-adec-model")).toBe("model-b-1");
    expect(response.headers.get("x-adec-effort")).toBe("high");
    expect(response.headers.get("x-adec-fallback")).toBe("false");
    expect(response.headers.get("x-adec-route-id")).toMatch(/^[a-f0-9]{32}$/);
    expect(upstream.seen[0]).toMatchObject({
      path: PATH, auth: `Bearer ${KEY}`,
      body: { messages: payload.messages, tools: payload.tools, model: "model-b-1", reasoning_effort: "high" },
    });
    expect(decider.seen[0]!.body.state).toBe(PROMPT.slice(-12));

    const { reasoning_effort: _effort, ...withoutCurrent } = payload;
    const sse = await post(proxy.url, { ...withoutCurrent, stream: true }, headers);
    expect(sse.headers.get("content-type")).toBe("text/event-stream");
    expect(sse.headers.get("x-adec-model")).toBe("model-b-1");
    const reader = sse.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(COMPLETION);
    await Bun.sleep(headerTimeoutMs + 100);
    ending.resolve();
    const rest = [];
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      rest.push(item.value);
    }
    expect(Buffer.concat(rest).toString()).toBe("data: [DONE]\n\n");
    expect(decider.seen).toHaveLength(1); // Same turn pin; also works when the client omits its current effort.
    const rows = await readRecords(shadowDir(home));
    expect(rows.filter(r => r.kind === "route")).toMatchObject([
      { id: response.headers.get("x-adec-route-id"), currentAlias: "model-a-1", currentEffort: "low",
        contextTokens: Math.ceil(Buffer.byteLength(JSON.stringify(payload.messages)) / 3) },
      { id: sse.headers.get("x-adec-route-id"), reason: "pinned" },
    ]);
    expect(rows.find(r => r.id === sse.headers.get("x-adec-route-id") && r.kind === "route")).not.toHaveProperty("currentAlias");
    expect(rows.filter(r => r.kind === "outcome").map(r => [r.label, r.upstreamStatus])).toEqual([["completed", 200], ["completed", 200]]);
  } finally { ending.resolve(); proxy.stop(); decider.stop(); upstream.stop(); }
});

test("#20: sensitive requests are refused before any off-prem TCP connection", async () => {
  const decider = socketCounter(), upstream = socketCounter();
  const home = makeHome(decider.url, upstream.url, { providerOnPrem: false, upstreamOnPrem: false });
  const proxy = await serve({ home, port: 0, proxy: true });
  try {
    for (const headers of [{ "x-adec-pii": "1" }, { "x-adec-policy": "chat-pii" }, { "x-adec-policy": "chat-private", "x-adec-pii": "false" }]) {
      const reply = await post(proxy.url, payload, headers as Record<string, string>);
      expect(reply.status).toBe(403);
      expect(await reply.json()).toEqual({ error: "off_prem" });
    }
    expect(upstream.connections()).toBe(0);
    expect(decider.connections()).toBe(0);
    expect(await readRecords(shadowDir(home))).toEqual([]);
  } finally { proxy.stop(); upstream.stop(); decider.stop(); }
});

test("#20: the on-prem candidate fence works independently of the upstream and decider fences", async () => {
  const decider = socketCounter(), unused = socketCounter();
  const upstream = fakeServer(() => Response.json({ ok: true }));
  const refusedHome = makeHome(decider.url, unused.url, { providerOnPrem: false, allOffPrem: true });
  const okHome = makeHome(decider.url, upstream.url, { providerOnPrem: false });
  const refused = await serve({ home: refusedHome, port: 0, proxy: true });
  const allowed = await serve({ home: okHome, port: 0, proxy: true });
  try {
    expect((await post(refused.url, payload, { "x-adec-pii": "true" })).status).toBe(403);
    expect(unused.connections()).toBe(0);
    const routed = await post(allowed.url, payload, { "x-adec-pii": "1" });
    expect(routed.status).toBe(200);
    await routed.text();
    expect(routed.headers.get("x-adec-model")).toBe("model-a-1");
    expect(routed.headers.get("x-adec-fallback")).toBe("true");
    expect(decider.connections()).toBe(0);
    expect(upstream.seen).toHaveLength(1);
    expect((await readRecords(shadowDir(okHome)))[0]).toMatchObject({ kind: "route", reason: "off_prem", pii: true });
  } finally { refused.stop(); allowed.stop(); upstream.stop(); unused.stop(); decider.stop(); }
});

test("sensitive proxy requests with no context-eligible pair return no_candidate", async () => {
  const decider = socketCounter(), upstream = socketCounter();
  const home = makeHome(decider.url, upstream.url, { ctxMax: 1 });
  const proxy = await serve({ home, port: 0, proxy: true });
  try {
    const response = await post(proxy.url, payload, { "x-adec-pii": "true" });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "no_candidate" });
    expect(decider.connections()).toBe(0);
    expect(upstream.connections()).toBe(0);
    expect(await readRecords(shadowDir(home))).toMatchObject([
      { kind: "route", reason: "no_candidate", pii: true, rules: ["onprem_only", "ctx_max", "no_candidate"] },
      { kind: "outcome", label: "failed" },
    ]);
  } finally { proxy.stop(); upstream.stop(); decider.stop(); }
});

test("#20: forwarded errors hide all bodies and keys, redirects are refused, and timeout falls back", async () => {
  const decider = fakeServer(async () => {
    await Bun.sleep(450);
    return systemOneAnswer({ p1: 0.1, p2: 0.9 });
  });
  const redirectTarget = socketCounter();
  const upstream = fakeServer(async body => {
    if (body.test_case === 504) await Bun.sleep(800);
    if (body.test_case === 302) return new Response(COMPLETION, { status: 302, headers: { location: redirectTarget.url } });
    if ([418, 502].includes(body.test_case)) return new Response([PROMPT, COMPLETION, KEY, TOOL].join(" "), { status: body.test_case });
    return Response.json({ choices: [{ message: { content: COMPLETION } }] });
  });
  const home = makeHome(decider.url, upstream.url, { providerTimeout: 100, upstreamTimeout: 350 });
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "..", "bin", "adec.js"), "serve", "--proxy", "--port", "0"], {
    env: { ...process.env, ADEC_HOME: home }, stdout: "pipe", stderr: "pipe",
  });
  const output = child.stdout.getReader();
  const errors = new Response(child.stderr).text();
  const bodies: string[] = [];
  let stdout = "";
  try {
    const decoder = new TextDecoder();
    while (!stdout.includes("\n")) {
      const chunk = await output.read();
      if (chunk.done) throw Error("proxy exited before startup");
      stdout += decoder.decode(chunk.value, { stream: true });
    }
    const url = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    expect(url).toBeDefined();
    const headers = { "x-adec-turn-id": "fallback-turn" };
    const success = await post(url!, payload, headers);
    expect(success.status).toBe(200);
    expect(await success.text()).toContain(COMPLETION);
    expect(success.headers.get("x-adec-model")).toBe("model-a-1");
    expect(success.headers.get("x-adec-fallback")).toBe("true");
    for (const [input, status] of [[418, 418], [502, 502], [504, 504], [302, 502]] as const) {
      const response = await post(url!, { ...payload, test_case: input }, headers);
      expect(response.status).toBe(status);
      bodies.push(await response.text());
    }
    expect((await post(url!, { ...payload, messages: [{ role: "user", content: "x".repeat(4 * 1024 * 1024) }] })).status).toBe(413);
    expect(redirectTarget.connections()).toBe(0);
    expect(upstream.seen).toHaveLength(5);
    const outcomes = (await readRecords(shadowDir(home))).filter(r => r.kind === "outcome");
    expect(outcomes.map(row => [row.label, row.upstreamStatus])).toEqual([
      ["completed", 200], ["failed", 418], ["failed", 502], ["failed", undefined], ["failed", undefined],
    ]);
  } finally {
    child.kill("SIGTERM");
    await child.exited;
    const decoder = new TextDecoder();
    for (;;) {
      const chunk = await output.read();
      if (chunk.done) break;
      stdout += decoder.decode(chunk.value, { stream: true });
    }
    decider.stop(); upstream.stop(); redirectTarget.stop();
  }
  const log = readdirSync(shadowDir(home)).map(file => readFileSync(join(shadowDir(home), file), "utf8")).join("");
  const retained = [log, stdout, await errors, ...bodies].join("\n");
  for (const secret of [PROMPT, COMPLETION, KEY, TOOL, "PROXY-SYSTEM-SENTINEL", "PROXY-INSTRUCTIONS-SENTINEL", "fallback-turn"])
    expect(retained).not.toContain(secret);
});


test("#20: an unreadable upstream key file gives a safe error and never connects", async () => {
  const decider = fakeServer(() => systemOneAnswer({ p1: 0.1, p2: 0.9 }));
  const upstream = socketCounter();
  const home = makeHome(decider.url, upstream.url);
  const keyFile = join(home, "key.txt");
  rmSync(keyFile);
  const log: string[] = [];
  const proxy = await serve({ home, port: 0, proxy: true, log: entry => log.push(entry) });
  try {
    const response = await post(proxy.url);
    const error = `proxy upstream key file unreadable; check upstreams.${upstreamName}.keyFile in config.json`;
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error });
    expect(log).toEqual([`adec serve: ${error}`]);
    expect(log.join("")).not.toContain(keyFile);
    expect(upstream.connections()).toBe(0);
    expect((await readRecords(shadowDir(home))).at(-1)).toMatchObject({ kind: "outcome", label: "failed" });
  } finally { proxy.stop(); upstream.stop(); decider.stop(); }
});
