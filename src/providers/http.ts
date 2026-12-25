import type { ProviderConfig } from "../config.ts";
import type { Reason } from "../contract.ts";
import { readBodyBounded } from "../io.ts";

export const RESPONSE_BYTES = 1024 * 1024;

/** Where an "http" failure happened: no response at all, a non-2xx status, or a body that broke while reading. */
export type HttpCause = "no_response" | "body_failed" | `status_${number}`;
export function isHttpCause(raw: unknown): raw is HttpCause {
  return typeof raw === "string" && /^(no_response|body_failed|status_[13-5]\d\d)$/.test(raw);
}

/** A provider failure; the message names the provider, the cause class and the HTTP status only (never the key or bodies). */
export class ProviderError extends Error {
  constructor(public reason: Exclude<Reason, "ok" | "low_margin" | "off_prem" | "state_too_long">, provider: string, detail: string, public httpCause?: HttpCause) {
    super(`provider ${provider}: ${detail}`);
  }
}

export async function postJson(provider: ProviderConfig, path: string, body: unknown, key: string | undefined): Promise<unknown> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  let res: Response;
  try {
    // redirect "manual": a redirect must never carry the key to another origin; it fails below with its own status.
    res = await fetch(`${provider.endpoint}${path}`, { method: "POST", headers, body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(provider.timeoutMs) });
  } catch (error) {
    if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError"))
      throw new ProviderError("timeout", provider.name, `no answer within ${provider.timeoutMs} ms; raise timeoutMs or check the server with adec providers --check`);
    throw new ProviderError("http", provider.name, "request failed before a response (unreachable or TLS); check it with adec providers --check", "no_response");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderError("http", provider.name, `HTTP ${res.status}; check the endpoint, model name and key file, then run adec providers --check`, `status_${res.status}`);
  }
  let text: string | undefined;
  try { text = await readBodyBounded(res, RESPONSE_BYTES); }
  catch (error) {
    // The same signal also bounds the body: a stalled body after the headers is a timeout, not a malformed answer.
    if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError"))
      throw new ProviderError("timeout", provider.name, `no complete answer within ${provider.timeoutMs} ms; raise timeoutMs or check the server with adec providers --check`);
    throw new ProviderError("http", provider.name, "the response body failed while reading; check it with adec providers --check", "body_failed");
  }
  if (text === undefined) throw new ProviderError("malformed", provider.name, `response body larger than ${RESPONSE_BYTES} bytes`);
  try { return JSON.parse(text); } catch { throw new ProviderError("malformed", provider.name, "response is not JSON"); }
}

export function object(raw: unknown): Record<string, unknown> | undefined {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}
