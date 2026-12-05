import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import pkg from "../package.json" with { type: "json" };
import { main } from "../src/cli.ts";
import { TOOLS } from "../src/mcp.ts";
// STAIxBWLB/agent-suite commit 0f43f23c915e138f3a812d32431a62c0ad4306b2,
// contracts/tool-manifest-v1.schema.json, copied byte-for-byte for offline checks.
import schema from "./fixtures/tool-manifest-v1.schema.json" with { type: "json" };

type Schema = {
  type?: string | string[];
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
  $ref?: string;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  minLength?: number;
};

function matches(value: unknown, rule: Schema): boolean {
  if (rule.$ref) {
    const key = rule.$ref.replace(/^#\/\$defs\//, "");
    const target = (schema.$defs as Record<string, Schema>)[key];
    if (!target) throw new Error(`Unknown schema reference ${rule.$ref}`);
    return matches(value, target);
  }
  if (rule.anyOf) return rule.anyOf.some(branch => matches(value, branch));
  if (rule.oneOf) return rule.oneOf.filter(branch => matches(value, branch)).length === 1;
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (rule.type && ![rule.type].flat().some(t => t === type || (t === "integer" && Number.isInteger(value)))) return false;
  if (typeof value === "number") return value >= (rule.minimum ?? -Infinity) && value <= (rule.maximum ?? Infinity);
  if (typeof value === "string") return value.length >= (rule.minLength ?? 0) && (!rule.pattern || new RegExp(rule.pattern).test(value));
  if (Array.isArray(value)) return !rule.items || value.every(item => matches(item, rule.items!));
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return (rule.required ?? []).every(key => Object.hasOwn(object, key)) &&
      Object.entries(rule.properties ?? {}).every(([key, field]) => !Object.hasOwn(object, key) || matches(object[key], field));
  }
  return true;
}

test("#39 AC4: manifest JSON follows the agent-suite schema and MCP tool table", async () => {
  const out: string[] = [];
  const code = await main(["manifest", "--json", "--color=always"], { out: s => out.push(s), err: s => { throw new Error(s); }, env: {} });
  expect(code).toBe(0);
  const actual = JSON.parse(out.join("\n"));
  expect(matches(actual, schema)).toBe(true);
  expect(actual).toEqual({
    name: "@staix/agent-decide", version: pkg.version,
    mcp: {
      server: "adec", shared: true, env: ["ADEC_HOME", "HOME"],
      tools: TOOLS.map(({ name }) => name === "adec_models" || name === "adec_shadow_report" || name === "adec_shadow_gate" ? { name, readOnly: true } : { name }),
    },
  });
});

test("#39 AC3: local MCP runtime modules use the session instead of process env and cwd", () => {
  const pending = [resolve(import.meta.dir, "../src/mcp.ts")];
  const visited = new Set<string>();
  const violations: string[] = [];
  for (const file of pending) {
    if (visited.has(file)) continue;
    visited.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && node.text === "process") violations.push(`${file}: ${node.getText(source)}`);
      if (ts.isPropertyAccessExpression(node) && node.expression.getText(source) === "Bun" && node.name.text === "env") {
        violations.push(`${file}: Bun.env`);
      }
      const specifier = ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly || ts.isExportDeclaration(node) && !node.isTypeOnly
        ? node.moduleSpecifier : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "require")
          ? node.arguments[0] : undefined;
      if (specifier && ts.isStringLiteral(specifier)) {
        if (specifier.text === "node:process" || specifier.text === "process") violations.push(`${file}: ${specifier.text}`);
        if (specifier.text.startsWith(".") && specifier.text.endsWith(".ts")) pending.push(resolve(dirname(file), specifier.text));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(violations).toEqual([]);
});
