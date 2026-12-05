import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { builtinModules } from "node:module";
// Usage: bun scripts/check-boundary.ts [project-root]; defaults to the current directory.
// Runtime code may import only relative files, Node builtins, bun: modules and exact-pinned first-party @staix/* packages
// listed in package.json dependencies. @staix/cli-output (the CLI output standard) is imported by src/output.ts only,
// @staix/mcp-stdio by src/mcp.ts only and @staix/agent-hosts by src/setup.ts only.
const root = process.argv[2] ?? ".";
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const deps: Record<string, string> = pkg.dependencies ?? {};
const EXACT = /^\d+\.\d+\.\d+$/;
const allowed = new Set(Object.keys(deps).filter(name => name.startsWith("@staix/") && EXACT.test(deps[name]!)));
const ONLY_IN: Record<string, string> = { "@staix/cli-output": join(root, "src", "output.ts"), "@staix/mcp-stdio": join(root, "src", "mcp.ts"), "@staix/agent-hosts": join(root, "src", "setup.ts") };
const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
const errors: string[] = [];
const gate = resolve(root, "src", "gate.ts");
const gateConsumers = new Set(["cli.ts", "mcp.ts", "index.ts", "ui/plugin.ts"].map(name => resolve(root, "src", name)));
const gateImports = new Map<string, Set<string>>([
  ["./contract.ts", new Set(["fields", "QUESTION_ID", "UsageError"])],
  ["./io.ts", new Set(["readJsonBounded"])],
  ["./policy.ts", new Set(["POLICY_ID"])],
  ["./shadow.ts", new Set(["readRecords", "ROUTE_OUTCOME_WORDS", "DecisionRecord", "OutcomeRecord", "RouteRecord"])],
]);
function inspect(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) { inspect(file); continue; }
    if (!file.endsWith(".ts")) continue;
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      let spec: ts.Expression | undefined;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) spec = node.arguments[0];
      if (spec) {
        if (!ts.isStringLiteral(spec)) errors.push(`${file}: nonliteral import`);
        else if (allowed.has(spec.text)) { const only = ONLY_IN[spec.text]; if (only && file !== only) errors.push(`${file}: import ${spec.text} only from ${only}`); }
        else if (!(spec.text.startsWith(".") || builtins.has(spec.text) || spec.text.startsWith("bun:"))) errors.push(`${file}: forbidden dependency ${spec.text}`);
      }
      if (spec && ts.isStringLiteral(spec) && spec.text.startsWith(".")
        && resolve(dirname(file), spec.text) === gate && !gateConsumers.has(resolve(file)))
        errors.push(`${file}: only CLI, MCP, public API and console can import gate.ts`);
      if (spec && resolve(file) === gate) {
        const permitted = ts.isStringLiteral(spec) ? gateImports.get(spec.text) : undefined;
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : undefined;
        if (!permitted || !ts.isImportDeclaration(node) || node.importClause?.name
          || !bindings || !ts.isNamedImports(bindings) || bindings.elements.some(e => !permitted.has((e.propertyName ?? e.name).text)))
          errors.push(`${file}: gate imports must use the read-only allowlist`);
      }
      if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && /\x1b|\\x1b|\\u001b|\\u\{1b\}|\\033/i.test(node.getText(source)))
        errors.push(`${file}: raw terminal escape; color goes through src/output.ts`);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
inspect(join(root, "src"));
// Console panel modules run in the agent-console shell under strict CSP: no imports, no inline style, no HTML strings,
// no eval, no URLs. They build everything through host.ui.
const PANEL_FORBIDDEN: [RegExp, string][] = [
  [/^\s*import\b|\bimport\s*\(/m, "an import"], [/\bstyle\b/, "a style"], [/innerHTML|outerHTML|insertAdjacentHTML/, "an HTML string"],
  [/\beval\s*\(|new\s+Function\b/, "eval"], [/https?:\/\//, "a URL"], [/\bfetch\s*\(/, "a fetch"],
];
for (const name of readdirSync(join(root, "src", "ui")).filter(f => f.endsWith(".js"))) {
  const text = readFileSync(join(root, "src", "ui", name), "utf8");
  for (const [re, what] of PANEL_FORBIDDEN) if (re.test(text)) errors.push(`src/ui/${name}: ${what}; console panels use host.ui only`);
}
for (const [name, version] of Object.entries(deps)) if (!allowed.has(name)) errors.push(`runtime dependency ${name}@${version}: only exact-pinned @staix/* packages are allowed`);
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
console.log("boundary: ok");
