import { readConnectionKey, selectProvider, type Config } from "./config.ts";
import { readBodyBounded } from "./io.ts";
import type { Policy } from "./policy.ts";
import { object } from "./providers/http.ts";
import { parseRouteRequest, route, type RouteOptions } from "./route.ts";
import { appendRouteOutcome } from "./shadow.ts";

export const PROXY_PATH = "/v1/chat/completions";
const MAX_BODY_BYTES = 4 * 1024 * 1024;

interface ProxyOptions extends RouteOptions {
  config: Config;
  policies: ReadonlyMap<string, Policy>;
  upstream?: string;
  log(line: string): void;
  useUpstreamTimeout(): void;
}

function refuse(status: number, error: string, headers?: Headers): Response {
  return Response.json({ error }, { status, headers: { ...Object.fromEntries(headers ?? []), "cache-control": "no-store" } });
}

/** Keep only the tail of textual content in the last user message, including multipart text. */
function evidenceTail(messages: unknown[], max: number): string {
  const message = messages.findLast(item => object(item)?.role === "user");
  const content = object(message)?.content;
  if (typeof content === "string") return content.slice(-max);
  if (!Array.isArray(content)) return "";
  let tail = "";
  for (let i = content.length - 1; i >= 0 && tail.length < max; i--) {
    const part = object(content[i]);
    if (part?.type !== "text" || typeof part.text !== "string" || !part.text) continue;
    tail = (part.text.slice(-max) + (tail ? "\n" + tail : "")).slice(-max);
  }
  return tail;
}

function streamResponse(body: ReadableStream<Uint8Array>, finish: (label: "completed" | "failed") => Promise<void>) {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          await finish("completed");
          controller.close();
        } else controller.enqueue(result.value);
      } catch {
        await finish("failed");
        controller.error(new Error("upstream response interrupted"));
      }
    },
    async cancel() {
      try { await reader.cancel(); }
      finally { await finish("failed"); }
    },
  });
}

export async function proxyHandler(req: Request, options: ProxyOptions): Promise<Response> {
  const { config, policies, upstream: restricted, shadowDir, pins, key, log } = options;
  const policyId = req.headers.get("x-adec-policy") ?? config.defaultProxyPolicy;
  const policy = policyId === undefined ? undefined : policies.get(policyId);
  if (!policy) return refuse(400, "select a configured proxy policy with x-adec-policy");

  const pii = req.headers.get("x-adec-pii");
  if (pii !== null && !["1", "true", "0", "false"].includes(pii)) return refuse(400, "x-adec-pii must be 1, true, 0 or false");
  const sensitive = pii === "1" || pii === "true" || policy.pii || policy.private;
  const upstreamName = policy.upstream;
  const upstream = config.upstreams && upstreamName !== undefined && Object.hasOwn(config.upstreams, upstreamName)
    ? config.upstreams[upstreamName] : undefined;

  // Resolve both sides of the fence before reading keys, extracting evidence or making any request.
  if (sensitive && (!upstream?.onPrem || !policy.candidates.some(candidate => candidate.onPrem))) return refuse(403, "off_prem");
  if (!upstream || (restricted !== undefined && restricted !== upstreamName)) return refuse(400, "policy has no permitted proxy upstream");

  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return refuse(413, "request body exceeds 4 MiB");
  const text = await readBodyBounded(req, MAX_BODY_BYTES);
  if (text === undefined) return refuse(413, "request body exceeds 4 MiB");
  let body: Record<string, unknown> | undefined;
  try { body = object(JSON.parse(text)); } catch { return refuse(400, "request body must be a JSON object"); }
  if (!body || !Array.isArray(body.messages)) return refuse(400, "request.messages must be an array");
  if (body.stream !== undefined && typeof body.stream !== "boolean") return refuse(400, "request.stream must be true or false");

  options.useUpstreamTimeout();
  const provider = selectProvider(config, policy.provider);
  const contextTokens = Math.ceil(Buffer.byteLength(JSON.stringify(body.messages), "utf8") / 3);
  const currentCandidate = policy.candidates.find(candidate => candidate.alias === body.model);
  const current = typeof body.reasoning_effort === "string" && currentCandidate?.efforts.includes(body.reasoning_effort)
    ? { alias: currentCandidate.alias, effort: body.reasoning_effort } : undefined;
  const request = parseRouteRequest({
    policyId: policy.policyId,
    turnId: req.headers.get("x-adec-turn-id") ?? undefined,
    evidence: sensitive && !provider.onPrem ? "" : evidenceTail(body.messages, provider.maxStateChars),
    constraints: { contextTokens, pii: sensitive === true, current },
  });
  const pick = await route(request, policy, provider, { shadowDir, pins, key });
  let status: number | undefined, finished = false;
  const finish = async (label: "completed" | "failed") => {
    if (finished || shadowDir === null) return;
    finished = true;
    try { await appendRouteOutcome(shadowDir, pick.id, label, status); }
    catch { log("adec serve: could not record proxy outcome"); }
  };
  if (pick.alias === null || pick.effort === null) {
    await finish("failed");
    return sensitive ? refuse(403, "off_prem") : refuse(422, "no_candidate");
  }

  const headers = new Headers({
    "x-adec-route-id": pick.id, "x-adec-model": pick.alias, "x-adec-effort": pick.effort,
    "x-adec-fallback": String(pick.fallbackApplied), "cache-control": "no-store",
  });
  const stream = body.stream === true;
  const contentType = stream ? "text/event-stream" : "application/json";
  let upstreamKey: string | undefined;
  try {
    upstreamKey = await readConnectionKey(upstream, "proxy upstream");
  } catch {
    const message = `proxy upstream key file unreadable; check upstreams.${upstreamName}.keyFile in config.json`;
    log(`adec serve: ${message}`);
    await finish("failed");
    return refuse(502, message, headers);
  }

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), upstream.timeoutMs);
  let response: Response;
  try {
    response = await fetch(upstream.endpoint + PROXY_PATH, {
      method: "POST", redirect: "error", signal: AbortSignal.any([deadline.signal, req.signal]),
      headers: { "content-type": "application/json", accept: contentType, ...(upstreamKey ? { authorization: `Bearer ${upstreamKey}` } : {}) },
      body: JSON.stringify({ ...body, model: pick.alias, reasoning_effort: pick.effort }),
    });
    status = response.status;
  } catch {
    const timedOut = deadline.signal.aborted;
    await finish("failed");
    return timedOut ? refuse(504, "upstream timeout", headers) : refuse(502, "upstream request failed", headers);
  } finally {
    clearTimeout(timer);
  }
  const receivedType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (!response.ok || receivedType !== contentType || !response.body) {
    await response.body?.cancel().catch(() => {});
    await finish("failed");
    return response.ok ? refuse(502, "unexpected upstream response", headers) : refuse(response.status, "upstream HTTP error", headers);
  }
  headers.set("content-type", contentType);
  return new Response(streamResponse(response.body, finish), { status, headers });
}
