import { expect, spyOn, test } from "bun:test";
import pkg from "../package.json";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fs from "node:fs/promises";
import { EXIT, main } from "../src/cli.ts";
import { readKey } from "../src/config.ts";
import { UsageError } from "../src/contract.ts";
import { checkConnection } from "../src/provider-check.ts";
import { readRecords } from "../src/shadow.ts";
import { COMMANDS } from "../src/commands-table.ts";
import { fakeServer, provider, question, systemOneAnswer, tempDir } from "./fakes.ts";

const KEY = "SENTINEL-KEY-7f3a";

function setup(url: string, onPrem = true) {
  const home = tempDir();
  mkdirSync(home, { recursive: true });
  const keyFile = join(home, "key.txt");
  writeFileSync(keyFile, `${KEY}\n`);
  writeFileSync(join(home, "config.json"), JSON.stringify({ providers: { fake: { kind: "systemone", endpoint: url, model: "fake-1.0", keyFile, onPrem } }, default: "fake" }));
  const q = join(home, "question.json");
  writeFileSync(q, JSON.stringify(question));
  const out: string[] = [], err: string[] = [];
  return { home, q, out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { ADEC_HOME: home } } };
}

test("ask decides (exit 0), abstains (exit 3) and logs to the shadow directory", async () => {
  const fake = fakeServer(() => systemOneAnswer({ implement: 0.7, review: 0.2, plan: 0.1 }));
  try {
    const s = setup(fake.url);
    const args = ["ask", "--question", s.q, "--state", "fix it", "--json"];
    expect(await main([...args, "--current", "review", "--tags", "ko,hard-case"], s.io)).toBe(EXIT.ok);
    expect(await main([...args, "--current", "missing"], s.io)).toBe(EXIT.usage);
    expect(s.err.at(-1)).toContain("--current:");
    expect(await main([...args, "--tags", "ko,ko"], s.io)).toBe(EXIT.usage);
    expect(s.err.at(-1)).toContain("--tags:");
    const rows = await readRecords(join(s.home, "shadow"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ current: "review", tags: ["ko", "hard-case"] });
    const d = JSON.parse(s.out[0]!);
    expect(d.choice).toBe("implement");
    expect(fake.seen[0]!.auth).toBe(`Bearer ${KEY}`);
    expect(await main(["ask", "--question", s.q, "--state", "fix it", "--min-margin", "0.9"], s.io)).toBe(EXIT.abstained);
    expect(await main(["shadow", "label", d.id, "implement"], s.io)).toBe(EXIT.ok);
    expect(await main(["shadow", "report", "--json"], s.io)).toBe(EXIT.ok);
    expect(JSON.parse(s.out.at(-1)!).questions[0]).toMatchObject({ decisions: 2, labelled: 1, agreement: 1 });
  } finally { fake.stop(); }
});

test("AC6: the key never appears in output, errors or shadow records, including on HTTP errors", async () => {
  const fake = fakeServer(() => new Response(`denied for ${KEY}`, { status: 401 }));
  try {
    const s = setup(fake.url);
    expect(await main(["ask", "--question", s.q, "--state", "x", "--json"], s.io)).toBe(EXIT.abstained);
    expect(await main(["ask", "--question", s.q, "--state", "x"], s.io)).toBe(EXIT.abstained);
    expect(await main(["providers", "--json"], s.io)).toBe(EXIT.ok);
    const shadow = join(s.home, "shadow");
    const logged = readdirSync(shadow).map(f => readFileSync(join(shadow, f), "utf8")).join("");
    for (const text of [...s.out, ...s.err, logged]) expect(text).not.toContain(KEY);
    expect(s.out.join("\n")).toContain("HTTP 401");
  } finally { fake.stop(); }
});

test("usage errors exit 2 and name the fix", async () => {
  const s = setup("http://127.0.0.1:9");
  expect(await main(["ask", "--question", s.q], s.io)).toBe(EXIT.usage);
  expect(s.err.at(-1)).toContain("--state");
  expect(await main(["ask", "--bogus"], s.io)).toBe(EXIT.usage);
  expect(await main(["nope"], s.io)).toBe(EXIT.usage);
  expect(await main(["eval", "--question", s.q, "--set", join(s.home, "missing.jsonl")], s.io)).toBe(EXIT.usage);
});

test("every command in the table is reachable", async () => {
  const s = setup("http://127.0.0.1:9");
  for (const c of COMMANDS) {
    const code = await main([...c.name.split(" "), "--json"], s.io);
    expect([EXIT.ok, EXIT.usage]).toContain(code as never);
    expect(s.err.join("\n")).not.toContain("unknown command");
  }
});


test("#6 AC1: rows-out is exclusive, mode 0600, content-free, ordered and includes skipped rows", async () => {
  const sentinel = "STATE-SENTINEL-never-store";
  const fake = fakeServer(() => systemOneAnswer({ implement: 0.7, review: 0.2, plan: 0.1 }));
  try {
    const s = setup(fake.url, false), set = join(s.home, "set.jsonl"), output = join(s.home, "rows.jsonl");
    writeFileSync(set, [
      { id: "r0", state: sentinel, label: "implement", tags: ["ko"] },
      { id: "r1", state: "private", label: "plan", pii: true },
      { id: "r2", state: sentinel, label: "review" },
    ].map(row => JSON.stringify(row)).join("\n"));
    const args = ["eval", "--question", s.q, "--set", set, "--rows-out", output, "--json"];
    expect(await main(args, s.io)).toBe(EXIT.ok);
    const text = readFileSync(output, "utf8"), rows = text.trim().split("\n").map(line => JSON.parse(line));
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(rows.map(r => [r.n, r.id])).toEqual([[0, "r0"], [1, "r1"], [2, "r2"]]);
    expect(rows[1]).toEqual({ v: 1, n: 1, id: "r1", rowSha256: expect.stringMatching(/^[a-f0-9]{64}$/), label: "plan", tags: [], skipped: true });
    for (const content of [text, ...s.out, ...s.err]) for (const secret of [sentinel, KEY, question.instructions, question.options[0]!.description!]) expect(content).not.toContain(secret);
    expect(JSON.parse(s.out[0]!)).not.toHaveProperty("rows");
    expect(fake.seen).toHaveLength(2);
    expect(await main(args, s.io)).toBe(EXIT.usage);
    expect(readFileSync(output, "utf8")).toBe(text);
    expect(fake.seen).toHaveLength(2);
    expect(await main(["eval", "compare", output, output, "--seed", "1", "--json"], s.io)).toBe(EXIT.ok);
    expect(JSON.parse(s.out.at(-1)!)).toMatchObject({ n: 2, accuracyA: 0.5, accuracyB: 0.5, diff: 0, mcnemarP: 1 });
    expect(await main(["eval", "compare", output, output], s.io)).toBe(EXIT.usage);
    expect(s.err.at(-1)).toContain("--seed");
    writeFileSync(join(s.home, "bad.jsonl"), JSON.stringify({ ...rows[0], rowSha256: "f".repeat(64) }) + "\n" + rows.slice(1).map(r => JSON.stringify(r)).join("\n"));
    expect(await main(["eval", "compare", output, join(s.home, "bad.jsonl"), "--seed", "1"], s.io)).toBe(EXIT.usage);
  } finally { fake.stop(); }
});

test("#6 AC3: CLI flip question is wired and validates its option set", async () => {
  const fake = fakeServer(() => systemOneAnswer({ implement: 1, review: 0, plan: 0 }));
  try {
    const s = setup(fake.url), set = join(s.home, "set.jsonl"), flip = join(s.home, "flip.json");
    writeFileSync(set, JSON.stringify({ state: "s", label: "implement" }));
    writeFileSync(flip, JSON.stringify({ ...question, questionId: "flip.v1", instructions: "Other wording.", options: [...question.options].reverse() }));
    const args = ["eval", "--question", s.q, "--set", set, "--flip-question", flip, "--json"];
    expect(await main(args, s.io)).toBe(EXIT.ok);
    expect(JSON.parse(s.out[0]!)).toMatchObject({ flip: { n: 1, bothAnswered: 1, agreed: 1, agreement: 1 } });
    expect(fake.seen).toHaveLength(2);
    writeFileSync(flip, JSON.stringify(question));
    expect(await main(args, s.io)).toBe(EXIT.usage);
    expect(fake.seen).toHaveLength(2);
  } finally { fake.stop(); }
});


test("review P2: invalid eval input leaves no rows-out file and a corrected retry can use the same path", async () => {
  const fake = fakeServer(() => systemOneAnswer({ implement: 1, review: 0, plan: 0 }));
  try {
    for (const invalid of ["margin", "flip-id", "flip-options"]) {
      const s = setup(fake.url), set = join(s.home, "set.jsonl"), output = join(s.home, "rows.jsonl"), flip = join(s.home, "flip.json");
      writeFileSync(set, JSON.stringify({ state: "s", label: "implement" }));
      writeFileSync(flip, JSON.stringify(invalid === "flip-id" ? question : { ...question, questionId: "flip.v1", options: [{ id: "implement" }, { id: "other" }] }));
      const args = ["eval", "--question", s.q, "--set", set, "--rows-out", output, "--json"];
      const calls = fake.seen.length;
      expect(await main([...args, ...(invalid === "margin" ? ["--min-margin", "2"] : ["--flip-question", flip])], s.io)).toBe(EXIT.usage);
      expect(existsSync(output)).toBe(false);
      expect(fake.seen).toHaveLength(calls);
      expect(await main(args, s.io)).toBe(EXIT.ok);
      expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ n: 0, skipped: false, choice: "implement" });
      expect(fake.seen).toHaveLength(calls + 1);
    }
  } finally { fake.stop(); }
});

test("review P2: failed evaluation leaves no rows-out file and the identical command succeeds after key repair", async () => {
  const fake = fakeServer(() => systemOneAnswer({ implement: 1, review: 0, plan: 0 }));
  try {
    const s = setup(fake.url), set = join(s.home, "set.jsonl"), output = join(s.home, "rows.jsonl"), keyFile = join(s.home, "key.txt");
    writeFileSync(set, JSON.stringify({ state: "s", label: "implement" }));
    writeFileSync(keyFile, "invalid key with whitespace");
    const args = ["eval", "--question", s.q, "--set", set, "--rows-out", output, "--json"];
    expect(await main(args, s.io)).toBe(EXIT.usage);
    expect(existsSync(output)).toBe(false);
    expect(fake.seen).toHaveLength(0);
    writeFileSync(keyFile, KEY);
    expect(await main(args, s.io)).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ n: 0, skipped: false, choice: "implement" });
    expect(fake.seen).toHaveLength(1);
  } finally { fake.stop(); }
});


test("rows-out removes its own partial file when writing fails", async () => {
  const fake = fakeServer(() => systemOneAnswer({ implement: 1, review: 0, plan: 0 }));
  const s = setup(fake.url), set = join(s.home, "set.jsonl"), output = join(s.home, "rows.jsonl");
  writeFileSync(set, JSON.stringify({ state: "s", label: "implement" }));
  const originalOpen = fs.open;
  const opened = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const handle = await originalOpen(...args);
    if (args[0] === output && args[1] === "wx") {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async () => { await write("partial"); throw new Error("synthetic disk failure"); };
    }
    return handle;
  });
  try {
    const args = ["eval", "--question", s.q, "--set", set, "--rows-out", output];
    expect(await main(args, s.io)).toBe(EXIT.usage);
    expect(existsSync(output)).toBe(false);
    expect(fake.seen).toHaveLength(1);
    opened.mockRestore();
    expect(await main(args, s.io)).toBe(EXIT.ok);
    expect(JSON.parse(readFileSync(output, "utf8"))).toHaveProperty("choice", "implement");
  } finally { opened.mockRestore(); fake.stop(); }
});

test("rows-out exclusive creation preserves a destination created during evaluation", async () => {
  const s = setup("http://127.0.0.1:9"), set = join(s.home, "set.jsonl"), output = join(s.home, "rows.jsonl");
  const fake = fakeServer(() => {
    writeFileSync(output, "concurrent owner's file");
    return systemOneAnswer({ implement: 1, review: 0, plan: 0 });
  });
  writeFileSync(join(s.home, "config.json"), JSON.stringify({ providers: { fake: { kind: "systemone", endpoint: fake.url, model: "fake-1.0", onPrem: true } } }));
  writeFileSync(set, JSON.stringify({ state: "s", label: "implement" }));
  try {
    expect(await main(["eval", "--question", s.q, "--set", set, "--rows-out", output], s.io)).toBe(EXIT.usage);
    expect(readFileSync(output, "utf8")).toBe("concurrent owner's file");
    expect(fake.seen).toHaveLength(1);
  } finally { fake.stop(); }
});

const commandOf = (example: string) => example.replace(/^.*\| /, "").split(" ").slice(1);

test("#14 T4 help lint: summaries, flag descriptions, examples, width", async () => {
  const { GLOBAL_FLAGS, GROUPS } = await import("../src/commands-table.ts");
  const { parseArgs } = await import("../src/cli.ts");
  for (const c of COMMANDS) {
    const at = c.name;
    expect({ at, ok: /^[a-z][\x20-\x7e]*[^.\s]$/.test(c.summary) && c.summary.length <= 60 }).toEqual({ at, ok: true });
    expect({ at, ok: !/exit \d|\/v1\/|never keys/.test(c.summary) }).toEqual({ at, ok: true });
    expect({ at, group: GROUPS.includes(c.group) }).toEqual({ at, group: true });
    // Every option has a description and every description names an option.
    expect({ at, keys: Object.keys(c.flags).sort() }).toEqual({ at, keys: Object.keys(c.options).sort() });
    for (const [f, d] of Object.entries(c.flags)) expect({ at, f, ok: d.length > 0 && d.length <= 46 }).toEqual({ at, f, ok: true });
    // Every option appears in the usage, and the notation is <required>, [optional], a|b.
    for (const f of Object.keys(c.options)) expect({ at, f, inUsage: c.usage.includes(f) }).toEqual({ at, f, inUsage: true });
    expect({ at, oldNotation: /\b(FILE|TEXT|NAME|N|X|A B)\b/.test(c.usage) }).toEqual({ at, oldNotation: false });
    const takesArgs = Object.values(c.options).includes("value") || /<[a-z]+>/.test(c.usage.replace(/--[a-z-]+ <[^>]+>/g, ""));
    if (takesArgs) expect({ at, examples: c.examples.length >= 1 && c.examples.length <= 2 }).toEqual({ at, examples: true });
    for (const e of c.examples) {
      expect({ at, e, prefix: e.replace(/^.*\| /, "").startsWith(`adec ${c.name}`) }).toEqual({ at, e, prefix: true });
      const call = parseArgs(commandOf(e));
      expect({ at, e, kind: call.kind, name: call.kind === "run" ? call.parsed.spec.name : "" }).toEqual({ at, e, kind: "run", name: c.name });
    }
  }
  for (const d of Object.values(GLOBAL_FLAGS)) expect(d.length).toBeLessThanOrEqual(46);
  // No help line over 80 columns.
  for (const argv of [["help"], ...COMMANDS.map(c => ["help", ...c.name.split(" ")])]) {
    const s = setup("http://127.0.0.1:9");
    expect(await main(argv, s.io)).toBe(EXIT.ok);
    for (const line of s.out.join("\n").split("\n")) expect({ argv: argv.join(" "), width: Bun.stringWidth(line) <= 80 }).toEqual({ argv: argv.join(" "), width: true });
  }
});

test("#14 AC2/AC6: help <command>, <command> --help and -h print the command help and exit 0", async () => {
  for (const c of COMMANDS) {
    const outs: string[] = [];
    for (const argv of [["help", ...c.name.split(" ")], [...c.name.split(" "), "--help"], [...c.name.split(" "), "-h"], ["--color=never", ...c.name.split(" "), "-h"]]) {
      const s = setup("http://127.0.0.1:9");
      expect({ argv: argv.join(" "), code: await main(argv, s.io) }).toEqual({ argv: argv.join(" "), code: EXIT.ok });
      expect(s.err).toEqual([]);
      outs.push(s.out.join("\n"));
    }
    expect(new Set(outs).size).toBe(1);
    expect(outs[0]).toStartWith(`Usage\n  adec ${c.name}`);
    expect(outs[0]).toContain(`Description\n  ${c.summary}`);
  }
  for (const argv of [["help"], ["--help"], ["-h"]]) { const s = setup("http://127.0.0.1:9"); expect(await main(argv, s.io)).toBe(EXIT.ok); }
  const none = setup("http://127.0.0.1:9");
  expect(await main([], none.io)).toBe(EXIT.usage);
  expect(none.out.join("\n")).toContain("Decide\n");
});

test("#72 AC4: --version prints the package version and takes no arguments", async () => {
  for (const argv of [["--version"], ["--color=never", "--version"], ["--version", "--color", "never"]]) {
    const s = setup("http://127.0.0.1:9");
    expect({ argv, code: await main(argv, s.io), out: s.out, err: s.err }).toEqual({ argv, code: EXIT.ok, out: [pkg.version], err: [] });
  }
  for (const argv of [["--version", "ask"], ["ask", "--version"]]) {
    const s = setup("http://127.0.0.1:9");
    expect({ argv, code: await main(argv, s.io), out: s.out }).toEqual({ argv, code: EXIT.usage, out: [] });
  }
});

test("#77: setup help states what a compiled adec accepts for the console", async () => {
  const s = setup("http://127.0.0.1:9");
  await main(["help", "setup"], s.io);
  expect(s.out.join("\n").replace(/\s+/g, " ")).toContain("it needs the npm package, and a compiled adec accepts only --undo for it");
});

test("#14 T2 usage errors: message, then Usage and the help pointer on their own lines", async () => {
  const s = setup("http://127.0.0.1:9");
  expect(await main(["ask", "--question"], s.io)).toBe(EXIT.usage);
  const lines = s.err.at(-1)!.split("\n");
  expect(lines[0]).toBe("adec: ask: --question needs a value");
  expect(lines[1]).toStartWith("Usage: adec ask --question <file>");
  expect(lines.at(-1)).toBe("Run 'adec help ask' for details.");
  for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
  expect(await main(["providers", "x"], s.io)).toBe(EXIT.usage);
  expect(s.err.at(-1)!.split("\n")[0]).toBe("adec: providers: takes no arguments, got 1");
  expect(await main(["nope"], s.io)).toBe(EXIT.usage);
  expect(s.err.at(-1)).toBe("adec: unknown command \"nope\"\nRun 'adec help' for details.");
  // --color is global but never steals another option's value.
  expect(await main(["ask", "--question", s.q, "--state", "--color=never", "--provider", "nope"], s.io)).toBe(EXIT.usage);
  expect(s.err.at(-1)).toStartWith("adec: provider: unknown provider");
});

test("#14 T2 README command list matches COMMANDS", () => {
  const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
  const listed = [...readme.matchAll(/^- `adec ([^`]+)`:/gm)].map(m => m[1]);
  expect(listed.sort()).toEqual(COMMANDS.map(c => c.usage).sort());
});

test("#29: a known next command is its own arrow line; the library message is unchanged", async () => {
  const { selectProvider, parseConfig } = await import("../src/config.ts");
  const { parsePolicy } = await import("../src/policy.ts");
  const { UsageError } = await import("../src/contract.ts");
  const config = parseConfig({ providers: { a: { kind: "systemone", endpoint: "http://127.0.0.1:9", model: "m-1", onPrem: true }, b: { kind: "systemone", endpoint: "http://127.0.0.1:9", model: "m-1", onPrem: true } } });
  const caught = (f: () => unknown) => { try { f(); } catch (e) { return e as InstanceType<typeof UsageError>; } throw new Error("no error"); };
  const provider = caught(() => selectProvider(config));
  expect(provider.message).toBe('provider: none selected; pass --provider NAME or set "default" in config.json (see adec providers)');
  expect(provider.next).toBe("adec providers");
  const policy = caught(() => parsePolicy({ policyId: "p", provider: "zz", instructions: "x", candidates: [{ alias: "a", efforts: ["low"], onPrem: true }], default: { alias: "a", effort: "low" } }, config));
  expect(policy.message).toBe('policy p.provider: "zz" is not in config.json; see adec providers');
  expect(policy.next).toBe("adec providers");
  // An unknown provider name is the same error, with the same next.
  expect(caught(() => selectProvider(config, "nope")).next).toBe("adec providers");

  const run = async (argv: string[], env: Record<string, string>, tty: boolean) => {
    const s = setup("http://127.0.0.1:9");
    writeFileSync(join(s.home, "config.json"), JSON.stringify({ providers: { a: { kind: "systemone", endpoint: "http://127.0.0.1:9", model: "m-1", onPrem: true }, b: { kind: "systemone", endpoint: "http://127.0.0.1:9", model: "m-1", onPrem: true } } }));
    const code = await main(argv.map(a => a.replace("$Q", s.q)), { ...s.io, env: { ...s.io.env, ...env }, terminal: { out: tty, err: tty } });
    return { code, err: s.err.join("\n") };
  };
  const ask = ["ask", "--question", "$Q", "--state", "x", "--color=never"];
  const pipe = await run(ask, { LANG: "en_US.UTF-8" }, false);
  expect(pipe.code).toBe(EXIT.usage);
  expect(pipe.err).toBe('adec: provider: none selected; pass --provider NAME or set "default" in config.json\n  → adec providers');
  const tty = await run(ask, { LANG: "en_US.UTF-8" }, true);
  expect(tty.err).toBe('✗ adec: provider: none selected; pass --provider NAME or set "default" in config.json\n  → adec providers');
  const ascii = await run(ask, { LANG: "C" }, true);
  expect(ascii.err).toBe('x adec: provider: none selected; pass --provider NAME or set "default" in config.json\n  -> adec providers');
  // An error without next keeps its single line, and the eval messages stay prose.
  const plain = await run(["ask", "--question", "$Q", "--state", "x", "--provider", "zz", "--color=never"], { LANG: "C" }, false);
  expect(plain.err.split("\n").filter(l => /->|→/.test(l))).toEqual(["  -> adec providers"]);
  const other = await run(["eval", "--question", "$Q", "--set", "/nonexistent", "--color=never"], { LANG: "C" }, false);
  expect(other.code).toBe(EXIT.usage);
  expect(other.err).not.toMatch(/->|→/);
});

test("#39: idle exit requires a socket and a positive integer within the timer range", async () => {
  const s = setup("http://127.0.0.1:9");
  expect(await main(["mcp", "--idle-exit-ms", "10"], s.io)).toBe(EXIT.usage);
  expect(s.err.at(-1)).toContain("requires --listen");
  for (const value of ["0", "-1", "0.5", "NaN", "2147483648"]) {
    expect(await main(["mcp", "--listen", "/unused.sock", "--idle-exit-ms", value], s.io)).toBe(EXIT.usage);
    expect(s.err.at(-1)).toContain("--idle-exit-ms");
  }
});

test("#81: a key file that fails while reading is one provider's failure", async () => {
  const good = fakeServer(() => systemOneAnswer({ one: 0.9, two: 0.1 }));
  const keyFile = join(tempDir(), "key.txt");
  writeFileSync(keyFile, KEY);
  const handle = await fs.open(keyFile), read = spyOn(Object.getPrototypeOf(handle), "read").mockImplementation(async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); });
  try {
    const [broken, healthy] = await Promise.all([checkConnection(provider(good.url, { keyFile })), checkConnection(provider(good.url))]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(broken).toMatchObject({ ok: false, reason: "key_file", latencyMs: null, error: expect.stringContaining("(EIO); check the disk") });
    expect(healthy).toMatchObject({ ok: true, reason: "ok" });
    // Elsewhere it stays an I/O error: adec serve answers 500 and logs it, not 400.
    const elsewhere = await readKey(provider(good.url, { keyFile })).catch((e: unknown) => e);
    expect(elsewhere).toBeInstanceOf(Error);
    expect(elsewhere).not.toBeInstanceOf(UsageError);
  } finally { read.mockRestore(); await handle.close(); good.stop(); }
});

test("#81: the report follows a question from failure to recovery to the next failure", async () => {
  let up = false;
  const fake = fakeServer(() => (up ? systemOneAnswer({ implement: 0.8, review: 0.1, plan: 0.1 }) : new Response("", { status: 503 })));
  try {
    const s = setup(fake.url);
    const step = async (healthy: boolean) => {
      up = healthy;
      await Bun.sleep(2); // the next row gets a later millisecond
      await main(["ask", "--question", s.q, "--state", "x", "--json"], s.io);
      expect(await main(["shadow", "report"], s.io)).toBe(EXIT.ok);
      const text = s.out.at(-1)!.replace(/\s+/g, " ");
      expect(await main(["shadow", "report", "--json"], s.io)).toBe(EXIT.ok);
      const { lastAnsweredAt, lastFailure } = JSON.parse(s.out.at(-1)!).questions[0] as { lastAnsweredAt: string | null; lastFailure: { at: string; httpCause: string } };
      const rows = await readRecords(join(s.home, "shadow"));
      return { text, lastAnsweredAt, lastFailure, at: rows.at(-1)!.at };
    };
    const first = await step(false);
    expect(first.lastFailure).toEqual({ at: first.at, reason: "http", httpCause: "status_503" } as never);
    expect(first.lastAnsweredAt).toBeNull();
    expect(first.text).toContain("never answered");
    expect(first.text).toContain("adec providers --check");
    const second = await step(true);
    expect(second).toMatchObject({ lastAnsweredAt: second.at, lastFailure: { at: first.at } });
    expect(second.text).toContain("after the last failure");
    expect(second.text).not.toContain("adec providers --check");
    const third = await step(false);
    expect(third).toMatchObject({ lastAnsweredAt: second.at, lastFailure: { at: third.at } });
    expect(third.text).toContain("last call failed");
    expect(third.text).toContain("adec providers --check");
  } finally { fake.stop(); }
});

test("#81: providers --check asks every provider one synthetic question, logs nothing and shows no key", async () => {
  const good = fakeServer(() => systemOneAnswer({ one: 0.9, two: 0.1 })), bad = fakeServer(() => new Response(`denied for ${KEY}`, { status: 401 }));
  try {
    const s = setup(good.url);
    const config = join(s.home, "config.json"), entry = { kind: "systemone", model: "fake-1.0", onPrem: true };
    const write = (providers: Record<string, object>) => writeFileSync(config, JSON.stringify({ providers, default: "good" }));
    const keyFile = join(s.home, "key.txt");
    // The smallest valid state limit must not fail a healthy provider.
    write({ good: { ...entry, endpoint: good.url, keyFile, maxStateChars: 1 } });
    expect(await main(["providers", "--check"], s.io)).toBe(EXIT.ok);
    expect(s.out.at(-1)).toContain("good: answered in ");
    write({ nokey: { ...entry, endpoint: good.url, keyFile: join(s.home, "missing.txt") }, bad: { ...entry, endpoint: bad.url, keyFile }, good: { ...entry, endpoint: good.url, keyFile } });
    expect(await main(["providers", "--check", "--json"], s.io)).toBe(EXIT.error);
    const checks = Object.fromEntries((JSON.parse(s.out.at(-1)!) as { name: string; check: object }[]).map(p => [p.name, p.check]));
    expect(checks.good).toEqual({ ok: true, reason: "ok", latencyMs: expect.any(Number) });
    expect(checks.bad).toMatchObject({ ok: false, reason: "http", error: expect.stringContaining("HTTP 401") });
    expect(checks.nokey).toMatchObject({ ok: false, reason: "key_file", latencyMs: null });
    expect(await main(["providers", "--check"], s.io)).toBe(EXIT.error);
    expect(good.seen).toHaveLength(3);
    const seen = bad.seen.length;
    expect(await main(["providers", "--json"], s.io)).toBe(EXIT.ok);
    expect(JSON.parse(s.out.at(-1)!)[0]).not.toHaveProperty("check");
    expect(bad.seen).toHaveLength(seen);
    expect(existsSync(join(s.home, "shadow"))).toBe(false);
    writeFileSync(config, JSON.stringify({ providers: {} }));
    expect(await main(["providers", "--check"], s.io)).toBe(EXIT.ok);
    for (const text of [...s.out, ...s.err]) expect(text).not.toContain(KEY);
  } finally { good.stop(); bad.stop(); }
});
