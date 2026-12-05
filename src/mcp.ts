import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { listen, serve, type Handler, type ServeOptions, type SessionContext } from "@staix/mcp-stdio";
import { loadFits, modelsReport } from "./calibrate.ts";
import { adecHome, loadConfig, selectProvider } from "./config.ts";
import { parseMinMargin, parseQuestion, UsageError } from "./contract.ts";
import { decide } from "./decide.ts";
import { loadPolicy } from "./policy.ts";
import { parseRouteRequest, route } from "./route.ts";
import pkg from "../package.json" with { type: "json" };
import { parseGateFile, parseGateSince, shadowGate } from "./gate.ts";
import { labelOutcome, routeReport, shadowDir, shadowReport } from "./shadow.ts";

/** MCP through @staix/mcp-stdio (#13): this file holds only the tool table, the handlers and the options. */
export const FRAME_BYTES = 1024 * 1024;
const str = { type: "string" } as const;
const bool = { type: "boolean" } as const;
/** Closed object schema; the handler's parse function still checks values (patterns, bounds, uniqueness). */
const obj = <P extends Record<string, unknown>, R extends readonly (keyof P & string)[]>(properties: P, required: R) =>
  ({ type: "object", additionalProperties: false, required, properties }) as const;
const pair = obj({ alias: str, effort: str }, ["alias", "effort"]);
/** Fields of parseQuestion (contract.ts). */
const QUESTION_SCHEMA = obj({
  questionId: str, instructions: str,
  options: { type: "array", items: obj({ id: str, description: str }, ["id"]) },
}, ["questionId", "instructions", "options"]);
/** Fields of parseRouteRequest (route.ts). */
const ROUTE_REQUEST_SCHEMA = obj({
  policyId: str, turnId: str, evidence: str,
  constraints: obj({ contextTokens: { type: "integer" }, pii: bool, private: bool, explicit: pair, current: pair }, ["contextTokens"]),
  candidates: { type: "array", items: str },
}, ["policyId", "evidence", "constraints"]);

export const TOOLS = [
  { name: "adec_ask", description: "Ask one choice question; returns the decision with probabilities, margin and abstention. A proposal, never an action.",
    inputSchema: { type: "object", additionalProperties: false, required: ["question", "state"],
      properties: { question: QUESTION_SCHEMA, state: str, pii: bool, minMargin: { type: "number" }, provider: str, current: str, tags: { type: "array", items: str } } } },
  { name: "adec_route", description: "Choose a model alias and effort from a routing policy (no pins: pins live in adec serve).",
    inputSchema: { type: "object", additionalProperties: false, required: ["request"], properties: { request: ROUTE_REQUEST_SCHEMA } } },
  { name: "adec_models", description: "Configured providers with pinned versions and calibration status (never keys).",
    inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "adec_shadow_label", description: "Record the observed outcome of a decision or route by its id.",
    inputSchema: { type: "object", additionalProperties: false, required: ["id", "label"], properties: { id: str, label: str } } },
  { name: "adec_shadow_report", description: "Per-question decisions and per-policy routes with their outcome labels.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "adec_shadow_gate", description: "Measure logged shadow evidence against gate thresholds without changing settings.",
    annotations: { readOnlyHint: true },
    inputSchema: obj({ gate: { type: "object", additionalProperties: true }, since: str }, ["gate"]) },
] as const;

/** Tool handlers. The core checks arguments against TOOLS first; values still go through the CLI's parse/check functions. */
export function handlers(stdioHome?: string): Record<string, Handler> {
  const sessionHome = (ctx: SessionContext) => stdioHome ?? resolve(ctx.cwd, adecHome(ctx.env));
  return {
    async adec_ask(raw, ctx) {
      const home = sessionHome(ctx);
      const a = raw;
      if (a.provider !== undefined && typeof a.provider !== "string") throw new UsageError("adec_ask: provider must be a provider name");
      const config = await loadConfig(home);
      const provider = selectProvider(config, a.provider as string | undefined);
      return decide({ question: parseQuestion(a.question), state: a.state as string, ...(a.pii === undefined ? {} : { pii: a.pii as boolean }),
        ...(a.minMargin === undefined ? {} : { minMargin: parseMinMargin(a.minMargin) }), current: a.current as string | undefined, tags: a.tags as string[] | undefined }, provider, { shadowDir: shadowDir(home), fits: await loadFits(home) });
    },
    async adec_route(raw, ctx) {
      const home = sessionHome(ctx);
      const request = parseRouteRequest(raw.request);
      const config = await loadConfig(home);
      const policy = await loadPolicy(home, request.policyId, config);
      return route(request, policy, selectProvider(config, policy.provider), { shadowDir: shadowDir(home) });
    },
    async adec_models(_raw, ctx) {
      const home = sessionHome(ctx);
      return modelsReport(await loadConfig(home), await loadFits(home));
    },
    async adec_shadow_label(raw, ctx) {
      return labelOutcome(shadowDir(sessionHome(ctx)), raw.id as string, raw.label as string);
    },
    async adec_shadow_gate(raw, ctx) {
      return shadowGate(shadowDir(sessionHome(ctx)), parseGateFile(raw.gate), parseGateSince(raw.since));
    },
    async adec_shadow_report(_raw, ctx) {
      const home = sessionHome(ctx);
      return { questions: await shadowReport(shadowDir(home)), policies: await routeReport(shadowDir(home)) };
    },
  };
}

/** Options for the shared core: adec's 1 MiB frame, its state bound, unbounded results and the CLI's usage messages. */
export function serveOptions(home?: string): Omit<ServeOptions, "input" | "output" | "close"> {
  return {
    name: "adec", version: pkg.version, tools: TOOLS, handlers: handlers(home),
    // As before the migration, only the 1 MiB frame bounds strings (a state may be up to maxStateChars 200000) and results
    // are not capped (a large shadow report). The core's defaults (64 KiB frame, 65536-unit strings, 256 KiB result) are smaller.
    limits: { frameBytes: FRAME_BYTES, defaultStringLength: FRAME_BYTES, resultBytes: Infinity },
    // Usage errors carry the CLI's message (field and fix, never content); anything else is named by class only.
    failureText: failure => failure instanceof UsageError ? failure.message : `unexpected error (${failure instanceof Error ? failure.name : "unknown"})`,
  };
}

/** Serve until input ends. stdout carries protocol messages only. */
export async function serveMcp(home: string, input?: Readable, output?: Writable): Promise<void> {
  await serve({ ...serveOptions(home), ...(input ? { input } : {}), ...(output ? { output } : {}) });
}

export function listenMcp(socket: string, idleExitMs?: number): Promise<void> {
  return listen({ ...serveOptions(), socket, ...(idleExitMs === undefined ? {} : { idleExitMs }) });
}

export function manifest() {
  return {
    name: pkg.name,
    version: pkg.version,
    mcp: {
      server: "adec",
      shared: true,
      env: ["ADEC_HOME", "HOME"],
      tools: TOOLS.map(({ name }) => ({
        name,
        ...(name === "adec_models" || name === "adec_shadow_report" || name === "adec_shadow_gate" ? { readOnly: true } : {}),
      })),
    },
  };
}
