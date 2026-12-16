import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// #67: the root AGENTS.md, ahub-managed blocks included, stays small enough for clients
// that cap personal plus project instructions. Synthetic inputs only; no real home files.
const ROOT_BUDGET = 12_000;
const CLIENT_LIMIT = 32 * 1024;
const PERSONAL = "x".repeat(12 * 1024);

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const header = (path: string): string => `Contents of ${path} (instructions):\n\n`;
// Personal file and root, each under a client path header (long paths, to stay conservative).
const clientInput = (personal: string, root: string): number =>
  bytes(header(`/synthetic/home/${"h".repeat(200)}/AGENTS.md`) + personal + "\n\n" + header(`/synthetic/project/${"p".repeat(200)}/AGENTS.md`) + root);

const root = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");

test("root AGENTS.md stays within its byte budget", () => {
  expect(bytes(root)).toBeLessThanOrEqual(ROOT_BUDGET);
});

test("a 12 KiB personal file plus the root fits the client limit, and an oversized case does not", () => {
  expect(clientInput(PERSONAL, root)).toBeLessThanOrEqual(CLIENT_LIMIT);
  expect(clientInput(PERSONAL, root + "x".repeat(CLIENT_LIMIT - bytes(PERSONAL) - bytes(root) + 1))).toBeGreaterThan(CLIENT_LIMIT);
});
