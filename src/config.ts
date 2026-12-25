import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { unknownFields, UsageError } from "./contract.ts";
import { readJsonBounded, readTextBounded } from "./io.ts";

export type ProviderKind = "systemone" | "logits";
export interface ProviderConfig {
  name: string;
  kind: ProviderKind;
  endpoint: string;
  model: string;
  /** Pinned model version; with model, kind and endpoint it keys a calibration fit. */
  version?: string;
  /** SHA-256 of local weights. */
  sha256?: string;
  /** SHA-256 of the local adapter. */
  adapterSha256?: string;
  /** logits only: start the answer with "Answer:" so a model that reasons first gives the label as its first token. */
  prefill?: boolean;
  keyFile?: string;
  onPrem: boolean;
  timeoutMs: number;
  maxStateChars: number;
}
export interface UpstreamConfig {
  endpoint: string;
  keyFile?: string;
  onPrem: boolean;
  timeoutMs: number;
}
export interface Config {
  upstreams?: Record<string, UpstreamConfig>;
  defaultProxyPolicy?: string;
  providers: Record<string, ProviderConfig>; default?: string;
  /** adec serve checkpoints route pins to ADEC_HOME/runtime/route-pins.json (hashed keys only). Default false. */
  persistRoutePins?: boolean;
}

export const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_STATE_CHARS = 8000;
const CONFIG_BYTES = 64 * 1024, KEY_BYTES = 4096;
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function adecHome(env: Readonly<Record<string, string | undefined>>): string {
  return env.ADEC_HOME || join(env.HOME || homedir(), ".adec");
}

function fail(where: string, fix: string): never {
  throw new UsageError(`configuration ${where}: ${fix}; edit config.json in ADEC_HOME`);
}

function integer(raw: unknown, fallback: number, min: number, max: number, where: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) fail(where, `give an integer from ${min} to ${max}`);
  return raw;
}

export function pinned(v: unknown): v is string {
  return typeof v === "string" && !!v.trim() && v !== "latest" && !v.endsWith("-latest");
}

function parseConnection(p: Record<string, unknown>, where: string): Omit<UpstreamConfig, "timeoutMs"> {
  if (typeof p.onPrem !== "boolean") fail(`${where}.onPrem`, "set true only for a server on your own network, false otherwise");
  if (typeof p.endpoint !== "string") fail(`${where}.endpoint`, "give the server base URL, for example https://decider.example");
  let url: URL;
  try { url = new URL(p.endpoint); } catch { fail(`${where}.endpoint`, "give a valid http(s) base URL"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") fail(`${where}.endpoint`, "use an http or https URL");
  if (url.username || url.password) fail(`${where}.endpoint`, "remove credentials from the URL and use keyFile");
  if (url.search || url.hash) fail(`${where}.endpoint`, "remove the query and fragment from the base URL");
  if (url.protocol === "http:" && !p.onPrem && !LOOPBACK.has(url.hostname))
    fail(`${where}.endpoint`, "plain http is allowed only for loopback or an onPrem server; use https");
  if (p.keyFile !== undefined && (typeof p.keyFile !== "string" || !isAbsolute(p.keyFile))) fail(`${where}.keyFile`, "give an absolute path to a file that holds only the key");
  return {
    endpoint: url.href.replace(/\/+$/, ""),
    ...(p.keyFile === undefined ? {} : { keyFile: p.keyFile as string }),
    onPrem: p.onPrem,
  };
}

function parseUpstreams(raw: unknown): Record<string, UpstreamConfig> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("upstreams", "expected an object of named upstreams");
  return Object.fromEntries(Object.entries(raw).map(([name, value]) => {
    if (!NAME.test(name) || !pinned(name)) fail("upstreams", "use pinned upstream names of 1-32 characters of a-z, 0-9, '_' or '-'");
    const where = `upstreams.${name}`;
    if (typeof value !== "object" || value === null || Array.isArray(value)) fail(where, "expected an object");
    const allowed = ["endpoint", "keyFile", "onPrem", "timeoutMs"];
    const extra = Object.keys(value).filter(key => !allowed.includes(key));
    if (extra.length) fail(where, `remove ${unknownFields(extra, allowed)}`);
    const rawUpstream = value as Record<string, unknown>;
    return [name, {
      ...parseConnection(rawUpstream, where),
      timeoutMs: integer(rawUpstream.timeoutMs, DEFAULT_UPSTREAM_TIMEOUT_MS, 100, 600_000, `${where}.timeoutMs`),
    }];
  }));
}

export function parseProvider(name: string, raw: unknown): ProviderConfig {
  const where = `providers.${name}`;
  if (!NAME.test(name)) fail(where, "use 1-32 characters of a-z, 0-9, '_' or '-' for the provider name");
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(where, "expected an object");
  const allowed = ["kind", "endpoint", "model", "version", "sha256", "adapterSha256", "keyFile", "onPrem", "timeoutMs", "maxStateChars", "prefill"];
  const p = raw as Record<string, unknown>;
  const unknown = Object.keys(p).filter(k => !allowed.includes(k));
  if (unknown.length) fail(where, `remove ${unknownFields(unknown, allowed)}`);
  if (p.kind !== "systemone" && p.kind !== "logits") fail(`${where}.kind`, 'use "systemone" or "logits"');
  if (typeof p.onPrem !== "boolean") fail(`${where}.onPrem`, "set true only for a decider on your own network, false otherwise");
  if (!pinned(p.model)) fail(`${where}.model`, "pin a model name and version; moving aliases such as \"latest\" or \"*-latest\" are not accepted");
  if (p.version !== undefined && (!pinned(p.version) || p.version.length > 64 || /\s/.test(p.version)))
    fail(`${where}.version`, "give a pinned version of at most 64 characters without spaces; \"latest\" is not accepted");
  if (p.sha256 !== undefined && (typeof p.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(p.sha256))) fail(`${where}.sha256`, "give the 64 lowercase hex digits of the weights' sha256");
  if (p.adapterSha256 !== undefined && (typeof p.adapterSha256 !== "string" || !/^[0-9a-f]{64}$/.test(p.adapterSha256))) fail(`${where}.adapterSha256`, "give the 64 lowercase hex digits of the adapter's sha256");
  if (p.prefill !== undefined && typeof p.prefill !== "boolean") fail(`${where}.prefill`, "give true or false");
  if (p.prefill !== undefined && p.kind !== "logits") fail(`${where}.prefill`, 'only a "logits" provider takes it; remove it');
  const connection = parseConnection(p, where);
  return {
    name,
    kind: p.kind,
    ...connection,
    model: p.model as string,
    ...(p.version === undefined ? {} : { version: p.version as string }),
    ...(p.sha256 === undefined ? {} : { sha256: p.sha256 as string }),
    ...(p.adapterSha256 === undefined ? {} : { adapterSha256: p.adapterSha256 as string }),
    ...(p.prefill ? { prefill: true as const } : {}),
    timeoutMs: integer(p.timeoutMs, DEFAULT_TIMEOUT_MS, 100, 120_000, `${where}.timeoutMs`),
    maxStateChars: integer(p.maxStateChars, DEFAULT_MAX_STATE_CHARS, 1, 200_000, `${where}.maxStateChars`),
  };
}

/** Re-validate a provider object handed to a library entry point, with the same rules as config.json. */
export function checkProvider(provider: ProviderConfig): ProviderConfig {
  if (typeof provider !== "object" || provider === null) throw new UsageError("provider: expected a provider object; build it with parseProvider or loadConfig");
  const { name, ...rest } = provider;
  if (typeof name !== "string") throw new UsageError("provider.name: give the provider name as a string");
  return parseProvider(name, rest);
}

export function parseConfig(raw: unknown): Config {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("file", "expected a JSON object with \"providers\"");
  const c = raw as Record<string, unknown>;
  const top = ["providers", "default", "persistRoutePins", "upstreams", "defaultProxyPolicy"];
  const unknown = Object.keys(c).filter(k => !top.includes(k));
  if (unknown.length) fail("file", `remove ${unknownFields(unknown, top)}`);
  if (c.persistRoutePins !== undefined && typeof c.persistRoutePins !== "boolean") fail("persistRoutePins", "give true or false");
  if (typeof c.providers !== "object" || c.providers === null || Array.isArray(c.providers)) fail("providers", "expected an object of named providers");
  const providers: Record<string, ProviderConfig> = {};
  for (const [name, value] of Object.entries(c.providers)) providers[name] = parseProvider(name, value);
  if (c.default !== undefined && (typeof c.default !== "string" || !Object.hasOwn(providers, c.default))) fail("default", "name one of the configured providers");
  if (c.defaultProxyPolicy !== undefined && (typeof c.defaultProxyPolicy !== "string" || !c.defaultProxyPolicy))
    fail("defaultProxyPolicy", "name a configured proxy policy");
  return { providers,
    ...(c.upstreams === undefined ? {} : { upstreams: parseUpstreams(c.upstreams) }),
    ...(c.defaultProxyPolicy === undefined ? {} : { defaultProxyPolicy: c.defaultProxyPolicy as string }),
    ...(c.default === undefined ? {} : { default: c.default as string }), ...(c.persistRoutePins === undefined ? {} : { persistRoutePins: c.persistRoutePins as boolean }) };
}

export async function loadConfig(home: string): Promise<Config> {
  return parseConfig(await readJsonBounded(join(home, "config.json"), CONFIG_BYTES, "configuration"));
}

export function selectProvider(config: Config, name?: string): ProviderConfig {
  const chosen = name ?? config.default ?? (Object.keys(config.providers).length === 1 ? Object.keys(config.providers)[0] : undefined);
  // hasOwn: names such as "constructor" must not resolve to Object.prototype members.
  const provider = chosen !== undefined && Object.hasOwn(config.providers, chosen) ? config.providers[chosen] : undefined;
  if (!provider) throw new UsageError(`provider: ${chosen === undefined ? "none selected" : `unknown provider${NAME.test(chosen) ? ` ${JSON.stringify(chosen)}` : ""}`}; pass --provider NAME or set "default" in config.json (see adec providers)`, { next: "adec providers" });
  return checkProvider(provider);
}

/** The single place a provider key is read. The key is never logged or echoed. */
export async function readKey(provider: ProviderConfig): Promise<string | undefined> {
  return readConnectionKey(provider, `provider ${provider.name}`);
}

export async function readConnectionKey(target: { keyFile?: string }, where: string): Promise<string | undefined> {
  if (!target.keyFile) return undefined;
  const key = (await readTextBounded(target.keyFile, KEY_BYTES, `${where} key file`)).trim();
  if (!key || /\s/.test(key)) throw new UsageError(`${where} key file: it must hold only the key on one line`);
  return key;
}
