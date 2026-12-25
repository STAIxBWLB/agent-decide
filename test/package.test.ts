import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE } from "../src/index.ts";
import pkg from "../package.json";
import { tempDir } from "./fakes.ts";

test("package name matches the export", () => {
  expect(PACKAGE).toBe(pkg.name);
  // Runtime dependencies: exact-pinned first-party @staix/* packages only (AGENTS.md, scripts/check-boundary.ts).
  expect((pkg as { dependencies?: Record<string, string> }).dependencies ?? {}).toEqual({ "@staix/agent-hosts": "0.7.0", "@staix/cli-output": "0.1.6", "@staix/mcp-stdio": "1.2.1" });
});

test("#70: engines, README and the bin guard name the same Bun floor", () => {
  const floor = pkg.engines.bun.replace(">=", "");
  expect(readFileSync(join(import.meta.dir, "../README.md"), "utf8")).toContain(`[Bun](https://bun.sh) ${floor} or later`);
  const run = (version: string) => {
    const preload = join(tempDir(), "version.ts");
    writeFileSync(preload, `Object.defineProperty(process.versions, "bun", { value: ${JSON.stringify(version)} });`);
    const p = Bun.spawnSync([process.execPath, "--preload", preload, join(import.meta.dir, "../bin/adec.js"), "help"]);
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  for (const old of ["0.9.9", "1.4.4", "1.4.99"]) {
    expect({ old, ...run(old) }).toEqual({ old, code: 1, out: "", err: `adec: Bun >=${floor} is required. Install Bun: https://bun.sh\n` });
  }
  for (const ok of [floor, "1.10.0", "2.0.0"]) expect({ ok, code: run(ok).code }).toEqual({ ok, code: 0 });
});
