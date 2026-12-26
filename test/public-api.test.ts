import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as api from "../src/index.ts";
import { fakeServer, provider, question, systemOneAnswer, tempDir } from "./fakes.ts";

const policy: api.Policy = {
  policyId: "p", provider: "fake", instructions: "Pick.", contextLimit: 20_000, minMargin: 0,
  candidates: [{ alias: "fast", efforts: ["low"], onPrem: true }, { alias: "big", efforts: ["high"], onPrem: true }], default: { alias: "fast", effort: "low" },
};
const routeRequest: api.RouteRequest = { policyId: "p", evidence: "e", constraints: { contextTokens: 1 } };

// Every exported entry point must refuse invalid input with UsageError before any network call (AGENTS.md).
test("public entry points validate their inputs like the CLI, before any request", async () => {
  const fake = fakeServer(() => systemOneAnswer({ implement: 1, review: 0, plan: 0 }));
  const key = { key: async () => undefined };
  const good = provider(fake.url);
  const badProviders = [
    { ...good, model: "latest" },
    { ...good, model: "jev-latest" },
    { ...good, onPrem: false, endpoint: "http://203.0.113.5:8000" },
    { ...good, kind: "other" as never },
    { ...good, apiKey: "x" } as never,
  ];
  const cases: [string, () => Promise<unknown>][] = [
    ...badProviders.map((p, i) => [`decide provider ${i}`, () => api.decide({ question, state: "s" }, p, { shadowDir: null, ...key })] as [string, () => Promise<unknown>]),
    ...badProviders.map((p, i) => [`evaluate provider ${i}`, () => api.evaluate(question, [{ state: "s", label: "plan" }], p, key)] as [string, () => Promise<unknown>]),
    ["decide question", () => api.decide({ question: { ...question, options: [] }, state: "s" }, good, { shadowDir: null, ...key })],
    ["decide request", () => api.decide({ question, state: "s", minMargin: -1 }, good, { shadowDir: null, ...key })],
    ["decide current", () => api.decide({ question, state: "s", current: "missing" }, good, { shadowDir: null, ...key })],
    ["decide tags", () => api.decide({ question, state: "s", tags: ["ko", "ko"] }, good, { shadowDir: null, ...key })],
    ["evaluate perRow", () => api.evaluate(question, [], good, { ...key, perRow: "yes" } as never)],
    ["evaluate flipQuestion", () => api.evaluate(question, [], good, { ...key, flipQuestion: question })],
    ["evaluate tags", () => api.evaluate(question, [{ state: "s", label: "plan", tags: ["ko", "ko"] }], good, key)],
    ["evaluate null options", () => api.evaluate(question, [], good, null as never)],
    ["compareRows seed", () => api.compareRows([], [], {} as never)],
    ["compareRows rows", () => api.compareRows([{ v: 1 }] as never, [], { seed: 1 })],
    ["compareRows resamples", () => api.compareRows([], [], { seed: 1, resamples: -1 })],
    ["compareRows fallbackToA", () => api.compareRows([], [], { seed: 1, fallbackToA: "false" as never })],
    ["compareRows null fallback", () => api.compareRows([], [], { seed: 1, fallbackToA: null as never })],
    ["compareRows options", () => api.compareRows([], [], { seed: 1, extra: true } as never)],
    ["evaluate row", () => api.evaluate(question, [{ state: "s", label: "nope" }], good, key)],
    ["predict row id", () => api.predict(question, [{ state: "s" } as never], good, key)],
    ["predict row label", () => api.predict(question, [{ id: "a", state: "s", label: "plan" } as never], good, key)],
    ["predict duplicate id", () => api.predict(question, [{ id: "a", state: "s" }, { id: "a", state: "t" }], good, key)],
    ["predict provider", () => api.predict(question, [{ id: "a", state: "s" }], badProviders[0]!, key)],
    ["predict question", () => api.predict({ ...question, options: [] }, [{ id: "a", state: "s" }], good, key)],
    ["predict options", () => api.predict(question, [{ id: "a", state: "s" }], good, { ...key, minMargin: 1 } as never)],
    ["predict flipQuestion", () => api.predict(question, [{ id: "a", state: "s" }], good, { ...key, flipQuestion: question })],
    ["score empty", () => api.score([], [])],
    ["score record", () => api.score([{ v: 1 }] as never, [{ id: "a", label: "plan" }])],
    ["score labels", () => api.score([], [{ id: "a" }] as never)],
    ["labelOutcome id", () => api.labelOutcome(tempDir(), "x", "accepted")],
    ["selectProvider name", async () => api.selectProvider({ providers: {} }, "constructor")],
    ["parseProvider", async () => api.parseProvider("p", { kind: "logits" })],
    ["parseQuestion", async () => api.parseQuestion({})],
    ["decide options missing shadowDir", () => api.decide({ question, state: "s" }, good, {} as never)],
    ["decide options unknown", () => api.decide({ question, state: "s" }, good, { shadowDir: null, extra: 1 } as never)],
    ["evaluate options unknown", () => api.evaluate(question, [{ state: "s", label: "plan" }], good, { shadowDir: "/tmp" } as never)],
    ["parseGateFile", async () => api.parseGateFile({ questions: { q: { minLabelled: 1, maxAbstainRate: 2, maxP95LatencyMs: 1 } } })],
    ["shadowGate dir", () => api.shadowGate("", {})],
    ["shadowGate since", () => api.shadowGate(tempDir(), {}, new Date("invalid"))],
    ["shadowGate config", () => api.shadowGate(tempDir(), { policies: { p: { minLabelled: 1, maxP95LatencyMs: 1, betterOutcomes: ["other"] } } } as never)],
    ["exportShadow cursor", () => api.exportShadow(tempDir(), "invalid!").next()],
    ["parseRouteOutcomeSet input", async () => api.parseRouteOutcomeSet(null as never)],
    ["evaluateRouteOutcomes policy", async () => api.evaluateRouteOutcomes("invalid policy", [])],
    ["evaluateRouteOutcomes rows", async () => api.evaluateRouteOutcomes("policy", [{}] as never)],
    ["calibrateRouteOutcomes target", async () => api.calibrateRouteOutcomes("policy", [], 2)],
    ["parsePlacementRequest", async () => api.parsePlacementRequest({ tool: "claude", repoId: "/private/path" })],
    ["place request", () => api.place({ ledger: {} }, tempDir())],
    ["place shadow directory", () => api.place({}, "")],
    ["placementReport directory", () => api.placementReport("")],
    ["shadowReport unreadable", async () => { const f = join(tempDir(), "file"); writeFileSync(f, "x"); return api.shadowReport(f); }],
    ["parseRows question", async () => api.parseRows("", { ...question, options: [] })],
    ["selectProvider config", async () => api.selectProvider({ providers: { p: { ...good, model: "latest" } } }, "p")],
    ["selectProvider http", async () => api.selectProvider({ providers: { p: { ...good, onPrem: false, endpoint: "http://203.0.113.5" } } }, "p")],
    ["decide options fits", () => api.decide({ question, state: "s" }, good, { shadowDir: null, fits: [{ v: 1 }] as never, ...key })],
    ["calibrate row", () => api.calibrate(question, [{ state: "s", label: "nope" }], good, key)],
    ["calibrate target", () => api.calibrate(question, [{ state: "s", label: "plan" }], good, { ...key, targetAccuracy: 2 })],
    ["calibrate options", () => api.calibrate(question, [{ state: "s", label: "plan" }], good, { ...key, extra: 1 } as never)],
    ["calibrate provider adapterSha256", () => api.calibrate(question, [{ state: "s", label: "plan" }], { ...good, adapterSha256: "invalid" }, key)],
    ["calibrate provider prefill", () => api.calibrate(question, [{ state: "s", label: "plan" }], { ...good, kind: "logits", prefill: "yes" as never }, key)],
    ["calibrate provider", () => api.calibrate(question, [{ state: "s", label: "plan" }], badProviders[0]!, key)],
    ["loadFits home", () => api.loadFits("")],
    ["parsePolicy", async () => api.parsePolicy({ ...policy, default: { alias: "fast", effort: "max" } })],
    ["parseRouteRequest", async () => api.parseRouteRequest({ ...routeRequest, turnId: "has space" })],
    ["route request", () => api.route({ ...routeRequest, constraints: { contextTokens: -1 } }, policy, good, { shadowDir: null, ...key })],
    ["route policy", () => api.route(routeRequest, { ...policy, candidates: [] }, good, { shadowDir: null, ...key })],
    ["route provider", () => api.route(routeRequest, policy, badProviders[0]!, { shadowDir: null, ...key })],
    ["route provider name", () => api.route(routeRequest, policy, { ...good, name: "other" }, { shadowDir: null, ...key })],
    ["route options pins", () => api.route(routeRequest, policy, good, { shadowDir: null, pins: {} } as never)],
    ["route widen", () => api.route({ ...routeRequest, candidates: ["other"] }, policy, good, { shadowDir: null, ...key })],
    ["parseConfig upstream", async () => api.parseConfig({ providers: {}, upstreams: { gateway: { endpoint: "http://remote.example", onPrem: false } } })],
    ["parseConfig defaultProxyPolicy", async () => api.parseConfig({ providers: {}, defaultProxyPolicy: false })],
    ["parsePolicy upstream", async () => api.parsePolicy({ ...policy, upstream: "latest" })],
    ["parsePolicy private", async () => api.parsePolicy({ ...policy, private: "yes" })],
    ["serve proxy", () => api.serve({ home: tempDir(), proxy: "yes" as never })],
    ["serve upstream without proxy", () => api.serve({ home: tempDir(), upstream: "gateway" })],
    ["serve host", () => api.serve({ home: tempDir(), host: "0.0.0.0", port: 0 })],
    ["serve options", () => api.serve({ home: tempDir(), port: 0, extra: 1 } as never)],
    ["serve persistPins", () => api.serve({ home: tempDir(), port: 0, persistPins: "yes" } as never)],
    ["labelOutcome label", () => api.labelOutcome(tempDir(), "a".repeat(32), 5 as never)],
    ["parsePolicy config", async () => api.parsePolicy(policy, { providers: { fake: { ...good, name: "fake", model: "latest" } } })],
    ["parsePolicy config shape", async () => api.parsePolicy(policy, {} as never)],
    ["routeReport dir", () => api.routeReport("")],
    ["shadowReport dir", () => api.shadowReport("")],
    ["setup target", () => api.setup({ target: "vim" as never, adecHome: tempDir() })],
    ["setup adecHome", () => api.setup({ target: "claude", adecHome: "rel" })],
    ["setup mode", () => api.setup({ target: "claude", adecHome: tempDir(), mode: "force" as never })],
    ["setup options", () => api.setup({ target: "claude", adecHome: tempDir(), extra: 1 } as never)],
    ["setup root", () => api.setup({ target: "agy", adecHome: tempDir(), root: "rel" })],
  ];
  try {
    for (const [name, run] of cases) {
      const outcome = await run().then(() => "resolved", e => (e instanceof api.UsageError ? "usage" : `other: ${e}`));
      expect(`${name}: ${outcome}`).toBe(`${name}: usage`);
    }
    expect(fake.seen).toHaveLength(0);
  } finally { fake.stop(); }
});

test("only entry points are public; internal helpers are not exported", () => {
  for (const internal of ["topTwo", "ece", "macroF1", "readKey", "appendDecision", "readRecords", "askSystemOne", "askLogits", "temper", "fitTemperature", "fitThreshold", "appendFit", "PinStore", "appendRoute", "serveMcp"]) expect(internal in api).toBe(false);
});
