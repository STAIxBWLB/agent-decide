import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cellWidth, errorLine, markerCell, Report, resolveColor, terminalText, wrap, type MarkerName } from "@staix/cli-output";
import { EXIT, main, type Io } from "../src/cli.ts";
import { tempDir } from "./fakes.ts";

const FIXTURES = join(import.meta.dir, "..", "node_modules", "@staix", "cli-output", "fixtures", "v1");
const fixture = <T = any[]>(name: string): T => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const ESC = "\x1b";

/** Run main with captured streams; `terminal` marks which streams are TTYs. */
async function run(argv: string[], env: Record<string, string | undefined> = {}, terminal: Io["terminal"] = { out: false, err: false }) {
  const out: string[] = [], err: string[] = [];
  const code = await main(argv, { out: s => out.push(s), err: s => err.push(s), env: { ADEC_HOME: tempDir(), LANG: "en_US.UTF-8", ...env }, terminal });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("package fixtures v1 (color, markers, wrap, error-line) pass from the installed package", () => {
  for (const c of fixture("color.json")) {
    const got = resolveColor(c.flag, c.env, c.tool ?? "adec");
    if ("expectedError" in c) expect({ id: c.id, got: got instanceof Error ? got.message : got }).toEqual({ id: c.id, got: c.expectedError });
    else expect({ id: c.id, got }).toEqual({ id: c.id, got: c.expected });
  }
  for (const m of fixture("markers.json")) {
    expect(markerCell(m.name as MarkerName, false)).toBe(m.utf8);
    expect(markerCell(m.name as MarkerName, true)).toBe(m.ascii);
  }
  for (const w of fixture("wrap.json")) expect(wrap(w.input, w.columns, w.hang, undefined, undefined, w.split)).toEqual(w.expected);
  for (const e of fixture("error-line.json")) expect(errorLine(e.tool, e.what, e.why, e.options, e.columns)).toEqual(e.expected);
});

test("package width and terminal text fixtures pass from the installed package", () => {
  for (const c of fixture("width.json")) {
    expect({ id: c.id, cells: cellWidth(c.text) }).toEqual({ id: c.id, cells: c.cells });
  }
  for (const c of fixture("text.json")) {
    expect({ id: c.id, text: terminalText(c.input, c.options) }).toEqual({ id: c.id, text: c.expected });
  }
});

type ReportFixture = {
  input: {
    columns?: number;
    ascii: boolean;
    styles?: NonNullable<ConstructorParameters<typeof Report>[2]>["styles"];
    reportOptions?: ConstructorParameters<typeof Report>[2];
    sanitizer?: "quote-headers";
    operations: (
      | { op: "line"; text: string }
      | { op: "append"; lines: Parameters<Report["append"]>[0] }
      | { op: "table"; head: Parameters<Report["table"]>[0]; rows: Parameters<Report["table"]>[1]; flexible?: number; options?: Parameters<Report["table"]>[3] }
    )[];
  };
  plain: string[];
  colored: string[];
};

for (const name of ["legacy-split", "table-compat", "empty-style"]) {
  test(`package report fixture: ${name}`, () => {
    const { input, plain, colored } = fixture<ReportFixture>(`report/${name}.json`);
    const sanitize = input.sanitizer === "quote-headers"
      ? (text: string) => text.replace(/^(?=\s*(\[agent-hub\b|--- from ))/gim, "> ")
      : undefined;
    const report = new Report(input.columns, input.ascii, { sanitize, styles: input.styles, ...input.reportOptions });
    for (const operation of input.operations) {
      switch (operation.op) {
        case "line": report.line(operation.text); break;
        case "append": report.append(operation.lines); break;
        case "table": report.table(operation.head, operation.rows, operation.flexible, operation.options); break;
        default: throw new Error(`Unsupported report operation in ${name}`);
      }
    }
    expect(report.render(false)).toEqual(plain);
    expect(report.render(true)).toEqual(colored);
  });
}

test("conformance 1: golden help with color off and with --color=always", async () => {
  const off = await run(["help"]);
  expect(off.code).toBe(EXIT.ok);
  expect(off.out.split("\n").slice(0, 6)).toEqual([
    "Usage: adec <command> [<args>] [--color=auto|always|never]",
    "",
    "Decide",
    "  ask              ask one choice question",
    "  route            choose a model alias and effort from a policy",
    "  route placement  propose an account for the requested tool",
  ]);
  const on = await run(["help", "--color=always"]);
  expect(on.out.split("\n")[0]).toBe("\x1b[1;34mUsage: adec <command> [<args>] [--color=auto|always|never]\x1b[0m");
  expect(on.out.split("\n")[2]).toBe("\x1b[1;35mDecide\x1b[0m");
  expect(on.out).toContain("  \x1b[34mask            \x1b[0m  ask one");
  expect(on.out.replace(/\x1b\[[0-9;]*m/g, "")).toBe(off.out);
  const one = await run(["help", "ask"]);
  expect(one.out.split("\n")[0]).toBe("Usage");
  expect(one.out).toContain("adec ask --question <file>");
});

test("conformance 2: NO_COLOR with auto and --json emit no ESC; FORCE_COLOR on a pipe emits color", async () => {
  const tty = { out: true, err: true };
  expect((await run(["help", "--color=auto"], { NO_COLOR: "1" }, tty)).out).not.toContain(ESC);
  expect((await run(["providers", "--json"], { FORCE_COLOR: "1" }, tty)).out).not.toContain(ESC);
  expect((await run(["shadow", "report", "--json", "--color", "always"])).out).not.toContain(ESC);
  expect((await run(["help"], { FORCE_COLOR: "1" })).out).toContain(ESC);
  expect((await run(["help"], { TERM: "dumb" }, tty)).out).not.toContain(ESC);
  // Streams are decided separately: a TTY stderr is colored while piped stdout is not.
  const split = await run(["bogus"], {}, { out: false, err: true });
  expect(split.err).toStartWith("\x1b[1;31m✗ \x1b[0madec: unknown command");
});

test("conformance 3: at 80 columns no help line exceeds 80 cells", async () => {
  for (const argv of [["help"], ["help", "eval"], ["help", "calibrate"]]) {
    const r = await run(argv, { COLUMNS: "80" });
    for (const line of r.out.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
  }
  const wide = await run(["help"], {}, { out: true, err: true, columns: 80 });
  for (const line of wide.out.replace(/\x1b\[[0-9;]*m/g, "").split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
});

test("conformance 4: failing and usage exits keep adec: on stderr", async () => {
  const usage = await run(["ask", "--bogus"]);
  expect(usage.code).toBe(EXIT.usage);
  expect(usage.err).toStartWith("adec: ask: unknown option --bogus");
  expect(usage.out).toBe("");
  expect((await run([])).code).toBe(EXIT.usage);
  expect((await run(["help", "nope"])).code).toBe(EXIT.usage);
  const color = await run(["providers", "--color=sometimes"]);
  expect([color.code, color.err.split("\n")[0]]).toEqual([EXIT.usage, "adec: --color: give auto, always or never"]);
  expect((await run(["providers", "--color=never", "--color=always"])).code).toBe(EXIT.usage);
  const home = tempDir();
  const missing = await run(["providers"], { ADEC_HOME: join(home, "nope") });
  expect(missing.code).not.toBe(EXIT.ok);
  expect(missing.err).toStartWith("adec: ");
});

test("conformance 5: LANG=C prints the ASCII markers", async () => {
  const tty = { out: true, err: true };
  expect((await run(["bogus"], { LANG: "C", NO_COLOR: "1" }, tty)).err).toStartWith("x adec: unknown command");
  expect((await run(["bogus"], { NO_COLOR: "1" }, tty)).err).toStartWith("✗ adec: unknown command");
});
