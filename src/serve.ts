import pkg from "../package.json" with { type: "json" };
import { loadFits, type Fit } from "./calibrate.ts";
import { loadConfig, selectProvider, type Config, type ProviderConfig } from "./config.ts";
import { fields, parseQuestion, UsageError } from "./contract.ts";
import { decide } from "./decide.ts";
import { readBodyBounded } from "./io.ts";
import { loadPolicies, type Policy } from "./policy.ts";
import { PROXY_PATH, proxyHandler } from "./proxy.ts";
import { parseRouteRequest, PinStore, route } from "./route.ts";
import { loadRoutePins, saveRoutePins } from "./route-pins.ts";
import { labelOutcome, shadowDir } from "./shadow.ts";

export const VERSION: string = pkg.version;
const BODY_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = ["127.0.0.1", "::1"];

export interface ServeOptions {
  home: string;
  port?: number;
  host?: string;
  /** Operator log (stderr in the CLI): field names and causes only, never bodies. */
  log?: (line: string) => void;
  /** Injected for tests; defaults to reading each provider's key file. */
  key?: (provider: ProviderConfig) => Promise<string | undefined>;
  /** Checkpoint route pins to ADEC_HOME/runtime/route-pins.json (also on with config persistRoutePins). */
  persistPins?: boolean;
  proxy?: boolean;
  upstream?: string;
}
export interface ServerHandle {
  url: string; port: number; reload(): Promise<boolean>; stop(): void;
  /** Write the pin checkpoint when persistence is on; resolves false when it is off or the write failed. */
  checkpoint(): Promise<boolean>;
}

/** POST /v1/shadow/label body: the arguments of adec shadow label. */
function parseLabelBody(raw: unknown): { id: string; label: string } {
  const b = fields(raw, ["id", "label"], "label request");
  return { id: b.id as string, label: b.label as string };
}

interface Loaded { config: Config; policies: Map<string, Policy>; fits: Fit[] }
async function load(home: string): Promise<Loaded> {
  const config = await loadConfig(home);
  return { config, policies: await loadPolicies(home, config), fits: await loadFits(home) };
}

const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refuse = (status: number, error: string) => reply(status, { error });

/** A System One request with the adec extension, as a D1 ask request. */
function parseSystemOne(raw: unknown) {
  const b = fields(raw, ["model", "state", "questions", "adec"], "request");
  if (b.model !== undefined && typeof b.model !== "string") throw new UsageError("request.model: name a provider from config.json, or leave it out for the default");
  if (typeof b.state !== "string") throw new UsageError("request.state: give the state as a string");
  const qs = fields(b.questions, ["decision"], "request.questions");
  const q = fields(qs.decision, ["type", "instructions", "criteria"], "request.questions.decision");
  if (q.type !== "choice") throw new UsageError("request.questions.decision.type: only \"choice\" questions are accepted in this phase");
  const criteria = fields(q.criteria, Object.keys(q.criteria ?? {}), "request.questions.decision.criteria");
  const a = fields(b.adec, ["questionId", "pii", "minMargin", "current", "tags"], "request.adec");
  const question = parseQuestion({
    questionId: a.questionId, instructions: q.instructions,
    options: Object.entries(criteria).map(([id, d]) => (d === null ? { id } : { id, description: d })),
  });
  return {
    model: b.model as string | undefined,
    ask: {
      question, state: b.state, pii: a.pii as boolean | undefined, minMargin: a.minMargin as number | undefined,
      current: a.current as string | undefined, tags: a.tags as string[] | undefined,
    },
  };
}

/**
 * Loopback HTTP server: POST /v1/systemone, POST /v1/route, POST /v1/shadow/label, GET /v1/health. No authentication, so it binds loopback only
 * and refuses browser-shaped requests (an Origin header, a foreign Host) to block DNS rebinding and cross-site posts.
 */
export async function serve(options: ServeOptions): Promise<ServerHandle> {
  const o = fields(options, ["home", "port", "host", "log", "key", "persistPins", "proxy", "upstream"], "serve options");
  if (typeof o.home !== "string" || !o.home) throw new UsageError("serve options.home: give the ADEC_HOME directory");
  const host = options.host ?? "127.0.0.1";
  if (!LOOPBACK_HOSTS.includes(host)) throw new UsageError(`serve: --host must be 127.0.0.1 or ::1; the server has no authentication, so it never binds ${host}`);
  const port = options.port ?? 8740;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("serve: --port must be an integer from 0 to 65535");
  if (o.log !== undefined && typeof o.log !== "function") throw new UsageError("serve options.log: give a function or leave it out");
  if (o.key !== undefined && typeof o.key !== "function") throw new UsageError("serve options.key: give a function or leave it out");
  if (o.persistPins !== undefined && typeof o.persistPins !== "boolean") throw new UsageError("serve options.persistPins: give true or false");
  if (o.proxy !== undefined && typeof o.proxy !== "boolean") throw new UsageError("serve options.proxy: give true or false");
  if (o.upstream !== undefined && (typeof o.upstream !== "string" || !o.upstream || !options.proxy))
    throw new UsageError("serve: --upstream requires --proxy and a configured upstream name");
  const { home, proxy, upstream } = options;
  const log = options.log ?? (() => {});
  async function loadState() {
    const next = await load(home);
    if (upstream !== undefined && (!next.config.upstreams || !Object.hasOwn(next.config.upstreams, upstream)))
      throw new UsageError("serve: --upstream must name an upstream from config.json");
    if (proxy && next.config.defaultProxyPolicy !== undefined) {
      const target = next.policies.get(next.config.defaultProxyPolicy)?.upstream;
      if (!target || (upstream !== undefined && target !== upstream))
        throw new UsageError("serve: defaultProxyPolicy must select a policy bound to a permitted upstream");
    }
    return next;
  }
  let state = await loadState();
  const pins = new PinStore();
  const persist = options.persistPins === true || state.config.persistRoutePins === true;
  if (persist) {
    // Restored pins are re-checked against the current policy on use: a dropped candidate gives pin_broken.
    const r = await loadRoutePins(options.home, pins);
    log(`adec serve: restored ${r.restored} route pins${r.skipped ? `, skipped ${r.skipped} unreadable` : ""}`);
  }
  const shadow = shadowDir(options.home), key = options.key ? { key: options.key } : {};

  async function handle(req: Request, hosts: Set<string>): Promise<Response> {
    if (req.headers.has("origin")) return refuse(403, "requests with an Origin header are refused; call the server from a local program, not a browser");
    if (!hosts.has(req.headers.get("host") ?? "")) return refuse(403, "the Host header must be the loopback address and port the server listens on");
    const path = new URL(req.url).pathname;
    if (path === "/v1/health") return req.method === "GET" ? reply(200, { ok: true, version: VERSION }) : refuse(405, "use GET");
    const chat = proxy === true && path === PROXY_PATH;
    if (!chat && path !== "/v1/systemone" && path !== "/v1/route" && path !== "/v1/shadow/label") return refuse(404, "unknown path; use /v1/systemone, /v1/route, /v1/shadow/label or /v1/health");
    if (req.method !== "POST") return refuse(405, "use POST");
    if ((req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return refuse(415, "send the body as application/json");
    if (chat) {
      return proxyHandler(req, {
        ...state, upstream, shadowDir: shadow, pins, ...key, log,
        // Keep the server idle timeout for the incoming request, then use the configured response-headers deadline.
        useUpstreamTimeout: () => server.timeout(req, 0),
      });
    }
    if (Number(req.headers.get("content-length") ?? 0) > BODY_BYTES) return refuse(413, `the body is larger than ${BODY_BYTES} bytes`);
    const text = await readBodyBounded(req, BODY_BYTES);
    if (text === undefined) return refuse(413, `the body is larger than ${BODY_BYTES} bytes`);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return refuse(400, "the body is not valid JSON"); }
    if (path === "/v1/shadow/label") {
      const { id, label } = parseLabelBody(body);
      // labelOutcome is the parser and writer behind adec shadow label.
      return reply(200, await labelOutcome(shadow, id, label));
    }
    const { config, policies, fits } = state;
    if (path === "/v1/systemone") {
      const { model, ask } = parseSystemOne(body);
      const provider = selectProvider(config, model);
      const d = await decide(ask, provider, { shadowDir: shadow, fits, ...key });
      return reply(200, { model: provider.model, answers: { decision: { type: "choice", choice: d.choice, probabilities: d.probabilities, confidence: d.margin } }, adec: d });
    }
    const request = parseRouteRequest(body);
    const policy = policies.get(request.policyId);
    if (!policy) return refuse(404, `no policy ${request.policyId} in ADEC_HOME/policies; add the file and reload (SIGHUP)`);
    return reply(200, await route(request, policy, selectProvider(config, policy.provider), { shadowDir: shadow, pins, ...key }));
  }

  let hosts = new Set<string>();
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: host, port,
      async fetch(req) {
        try { return await handle(req, hosts); }
        catch (e) {
          if (e instanceof UsageError) return refuse(400, e.message);
          log(`adec serve: unexpected ${e instanceof Error ? e.name : "error"} on ${new URL(req.url).pathname}`);
          return refuse(500, "unexpected server error; the operator log names the class");
        }
      },
    });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new UsageError(`serve: cannot listen on ${host}:${port}${code ? ` (${code})` : ""}; the port may be in use: pass another --port or stop the other server`);
  }
  const bound = server.port!;
  hosts = new Set([`127.0.0.1:${bound}`, `localhost:${bound}`, `[::1]:${bound}`]);
  return {
    url: `http://${host === "::1" ? "[::1]" : host}:${bound}`, port: bound,
    /** Re-read configuration, policies and fits; a bad file keeps the previous set. */
    async reload() {
      try { state = await loadState(); log("adec serve: reloaded configuration, policies and fits"); return true; }
      catch (e) { log(`adec serve: reload refused, keeping the previous set: ${e instanceof UsageError ? e.message : "unreadable files"}`); return false; }
    },
    stop() { server.stop(true); },
    async checkpoint() {
      if (!persist) return false;
      try { const n = await saveRoutePins(options.home, pins); log(`adec serve: checkpointed ${n} route pins`); return true; }
      catch (e) { log(`adec serve: pin checkpoint failed: ${e instanceof UsageError ? e.message : "unwritable file"}`); return false; }
    },
  };
}
