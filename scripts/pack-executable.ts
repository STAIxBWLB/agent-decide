/**
 * Build the release archive for this machine (#72): `adec-v<version>-<target>.tar.gz` with one `adec` at its root, and
 * `adec-v<version>-<target>.sha256` holding `<64 hex>  <archive name>`. Both are checked by unpacking before it exits 0.
 * Usage: bun scripts/pack-executable.ts <out-dir>
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json";
import { compileArgs } from "./compile-args.ts";

const TARGETS: Record<string, string> = { "darwin arm64": "aarch64-apple-darwin", "linux x64": "x86_64-unknown-linux-gnu" };
const target = TARGETS[`${process.platform} ${process.arch}`];
if (!target) throw new Error(`no release target for ${process.platform} ${process.arch}; releases carry ${Object.values(TARGETS).join(" and ")}`);
if (Bun.argv.length !== 3) throw new Error("give one output directory: bun scripts/pack-executable.ts <out-dir>");

const out = resolve(Bun.argv[2]!), name = `adec-v${pkg.version}-${target}`, archive = join(out, `${name}.tar.gz`);
const work = mkdtempSync(join(tmpdir(), "adec-pack-"));
function sh(cmd: string[], cwd = work): string {
  // Without COPYFILE_DISABLE, macOS tar adds an AppleDouble `._adec` entry for extended attributes.
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  if (r.exitCode !== 0) throw new Error(`${cmd[0]} exited ${r.exitCode}\n${r.stdout}${r.stderr}`);
  return r.stdout.toString();
}
function expectEqual(what: string, got: string, want: string): void {
  if (got !== want) throw new Error(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}

try {
  mkdirSync(out, { recursive: true });
  mkdirSync(join(work, "unpacked"));
  sh([process.execPath, ...compileArgs(join(work, "adec"))], join(import.meta.dir, ".."));
  sh(["tar", "-czf", archive, "adec"]);
  const digest = new Bun.CryptoHasher("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(join(out, `${name}.sha256`), `${digest}  ${name}.tar.gz\n`);

  expectEqual("archive entries", sh(["tar", "-tzf", archive]), "adec\n");
  sh(["tar", "-xzf", archive, "-C", "unpacked"]);
  expectEqual("the unpacked --version", sh([join(work, "unpacked", "adec"), "--version"]), `${pkg.version}\n`);
  console.log(`${digest}  ${name}.tar.gz`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
