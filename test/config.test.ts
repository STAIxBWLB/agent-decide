import { expect, test } from "bun:test";
import { checkProvider, parseConfig, parseProvider, selectProvider, type ProviderConfig } from "../src/config.ts";
import { UsageError } from "../src/contract.ts";

const ok = { kind: "systemone", endpoint: "https://decider.example/", model: "kev-4b-2026-10", onPrem: false };

test("AC9: a pinned https provider parses with defaults and a trimmed endpoint", () => {
  expect(parseProvider("kev", ok)).toEqual({ name: "kev", kind: "systemone", endpoint: "https://decider.example", model: "kev-4b-2026-10", onPrem: false, timeoutMs: 4000, maxStateChars: 8000 });
});

test("adapterSha256 accepts only 64 lowercase hex digits", () => {
  const adapterSha256 = "a1".repeat(32);
  expect(parseProvider("p", { ...ok, adapterSha256 }).adapterSha256).toBe(adapterSha256);
  for (const invalid of ["A".repeat(64), "g".repeat(64), "a".repeat(63), 123, null]) {
    expect(() => parseProvider("p", { ...ok, adapterSha256: invalid })).toThrow(/adapterSha256.*64 lowercase hex/);
  }
});

test("#83: prefill is a boolean for a logits provider only", () => {
  const logits = { ...ok, kind: "logits" };
  expect(parseProvider("p", { ...logits, prefill: true }).prefill).toBe(true);
  expect(parseProvider("p", { ...logits, prefill: false })).toEqual(parseProvider("p", logits));
  const typed: ProviderConfig = { ...parseProvider("p", logits), prefill: false };
  expect(checkProvider(typed)).toEqual(parseProvider("p", logits));
  for (const invalid of ["true", 1, null]) expect(() => parseProvider("p", { ...logits, prefill: invalid })).toThrow(/prefill.*true or false/);
  for (const prefill of [true, false]) expect(() => parseProvider("p", { ...ok, prefill })).toThrow(/prefill.*logits/);
});

test("AC9: moving aliases are refused", () => {
  for (const model of ["latest", "jev-latest", "", " "]) expect(() => parseProvider("p", { ...ok, model })).toThrow(UsageError);
});

test("AC9: plain http only for loopback or on-prem providers", () => {
  expect(() => parseProvider("p", { ...ok, endpoint: "http://decider.example" })).toThrow(UsageError);
  expect(parseProvider("p", { ...ok, endpoint: "http://127.0.0.1:8000" }).endpoint).toBe("http://127.0.0.1:8000");
  expect(parseProvider("p", { ...ok, endpoint: "http://10.0.0.5:8000", onPrem: true }).onPrem).toBe(true);
});

test("credentials in URLs, relative key files, unknown fields and bad defaults are refused", () => {
  expect(() => parseProvider("p", { ...ok, endpoint: "https://u:p@decider.example" })).toThrow(UsageError);
  expect(() => parseProvider("p", { ...ok, keyFile: "key.txt" })).toThrow(UsageError);
  expect(() => parseProvider("p", { ...ok, apiKey: "x" })).toThrow(UsageError);
  expect(() => parseProvider("p", { ...ok, onPrem: "yes" })).toThrow(UsageError);
  expect(() => parseConfig({ providers: { a: ok }, default: "b" })).toThrow(UsageError);
  expect(parseConfig({ providers: { a: ok }, default: "a" }).default).toBe("a");
});

test("review F6: prototype names never resolve to a provider", () => {
  const c = parseConfig({ providers: { a: ok } });
  for (const name of ["constructor", "toString", "hasOwnProperty"]) expect(() => selectProvider(c, name)).toThrow(UsageError);
  expect(() => parseConfig({ providers: { a: ok }, default: "constructor" })).toThrow(UsageError);
});

test("#20: proxy upstream configuration uses the provider connection rules", () => {
  const upstream = { endpoint: "https://gateway.example/", onPrem: false };
  const parse = (value: unknown, name = "gateway-1") => parseConfig({ providers: {}, upstreams: { [name]: value } });
  expect(parse(upstream).upstreams?.["gateway-1"]).toEqual({ endpoint: "https://gateway.example", onPrem: false, timeoutMs: 60_000 });
  expect(parse({ ...upstream, endpoint: "http://127.0.0.1:9000" }).upstreams?.["gateway-1"]?.endpoint).toBe("http://127.0.0.1:9000");
  expect(parse({ endpoint: "http://gateway.example", onPrem: true }).upstreams?.["gateway-1"]?.onPrem).toBe(true);
  expect(parse({ ...upstream, timeoutMs: 600_000 }).upstreams?.["gateway-1"]?.timeoutMs).toBe(600_000);
  for (const bad of [
    { ...upstream, endpoint: "http://gateway.example" }, { ...upstream, endpoint: "https://key:secret@gateway.example" },
    { ...upstream, endpoint: "https://gateway.example?secret=hush" }, { ...upstream, keyFile: "relative" },
    { ...upstream, onPrem: "yes" }, { ...upstream, timeoutMs: 2 }, { ...upstream, timeoutMs: 600_001 }, { ...upstream, redirect: "follow" },
  ]) expect(() => parse(bad)).toThrow(UsageError);
  for (const alias of ["latest", "gateway-latest"]) expect(() => parse(upstream, alias)).toThrow(UsageError);
});
