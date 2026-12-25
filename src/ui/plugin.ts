/**
 * agent-console plugin (Contract API 1) for adec: Models and Shadow panels plus an inbox of unlabelled shadow records
 * with a one-step label form (#19 T2). Content-free by construction: it reads only the registry view, fits metrics and
 * the shadow log, which hold ids, counts, closed words and numbers, never state, instructions, option descriptions or
 * provider keys. Types are structural copies of `@staix/agent-console/contract`, so there is no runtime dependency.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { findFit, loadFits, modelsReport, type Fit } from "../calibrate.ts";
import { adecHome, loadConfig, type Config } from "../config.ts";
import { OUTCOME_WORDS, UsageError } from "../contract.ts";
import { loadGateFile, shadowGate } from "../gate.ts";
import { readRecords, recordOutcome, ROUTE_OUTCOME_WORDS, routeReport, shadowDir, shadowReport } from "../shadow.ts";
import pkg from "../../package.json" with { type: "json" };

type Tone = "ok" | "warn" | "err" | "neutral";
interface ActionMeta { identity: string; node: string; via: "console"; actor?: { kind: "person" | "principal"; id: string } }
type ActionResult = ({ ok: true; message?: string } & Record<string, unknown>) | { ok: false; error: string };
interface Provider {
  assets: { js: string; css?: string };
  snapshot(input: { after: number; panel: string } & Record<string, unknown>): Promise<Record<string, unknown>>;
  action(input: { action: string } & Record<string, unknown>, meta?: ActionMeta): Promise<ActionResult>;
  close?(): Promise<void>;
}
interface Context { home: string; log(line: string): void; features?: readonly string[] }
export interface AdecConsolePlugin {
  manifest: {
    api: 1; tool: string; version: string; title: string; icon?: string; pollMs?: number;
    panels: { id: string; title: string; order?: number }[];
    capabilities: { actions: string[]; inbox: boolean };
  };
  open(ctx: Context): Promise<Provider>;
}

/** At most this many unlabelled records in the inbox, newest first. A form holds at most 8 options. */
const INBOX_MAX = 50, FORM_OPTIONS = 8, SPARK_MAX = 365;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const message = (e: unknown) => (e instanceof UsageError ? e.message : "adec: unexpected error reading ADEC_HOME");

/** Choices for a record's label form: decision option ids and outcome words, or route outcome words. */
function labelChoices(r: { kind: string; options?: string[]; choice?: string | null }): string[] {
  if (r.kind === "route") return [...ROUTE_OUTCOME_WORDS];
  const all = [...(r.options ?? []), ...OUTCOME_WORDS];
  if (all.length <= FORM_OPTIONS) return all;
  // Too many options for one form: the chosen option plus the outcome words; any option stays labellable by CLI.
  return [...(r.choice ? [r.choice] : []), ...OUTCOME_WORDS];
}

/** Per configured provider and question, the fit the Models rows show: the newest that applies, or else the newest (#83). */
function shownFits(config: Config, fits: readonly Fit[]): Fit[] {
  const by = new Map<string, Fit>();
  for (const f of fits) by.set(`${f.provider}\0${f.questionId}`, f);
  const providers = Object.values(config.providers);
  return [...by.values()].flatMap(f => {
    const provider = providers.find(p => p.name === f.provider);
    return provider ? [findFit(fits, f.questionId, provider) ?? f] : [];
  });
}

/** Build the plugin over an ADEC_HOME (default: ADEC_HOME or ~/.adec, never the console's family home). */
export function createConsolePlugin(home?: string): AdecConsolePlugin {
  if (home !== undefined && (typeof home !== "string" || !home)) throw new UsageError("createConsolePlugin: give the ADEC_HOME directory, or leave it out");
  return {
    manifest: {
      api: 1, tool: "adec", version: pkg.version, title: "Decisions", icon: "decisions", pollMs: 15_000,
      panels: [{ id: "models", title: "Models", order: 1 }, { id: "shadow", title: "Shadow", order: 2 }],
      capabilities: { actions: ["label"], inbox: true },
    },
    async open(ctx) {
      const dir = home ?? adecHome(process.env);
      const forms = !!ctx.features?.includes("inbox.form");
      const js = await Bun.file(new URL("./panel.js", import.meta.url)).text();
      const shadow = shadowDir(dir);

      async function models() {
        try {
          const [config, fits] = await Promise.all([loadConfig(dir), loadFits(dir)]);
          const metrics = shownFits(config, fits).map(f => ({
            provider: f.provider, questionId: f.questionId, fittedAt: f.fittedAt, n: f.n, minMargin: f.minMargin,
            ece: f.metrics.calibrated.ece, brier: f.metrics.calibrated.brier, selectiveAccuracy: f.metrics.calibrated.selectiveAccuracy,
            coverage: f.metrics.calibrated.coverage, targetAccuracy: f.targetAccuracy,
          }));
          // The panel does not use model provenance hashes.
          return { ok: true, models: modelsReport(config, fits).map(({ sha256: _, adapterSha256: _adapter, ...m }) => m), metrics };
        } catch (e) { return { ok: false, error: message(e), models: [], metrics: [] }; }
      }

      async function gateView() {
        const path = join(dir, "gate.json");
        try {
          if (!(await Bun.file(path).exists())) return {};
          return { gate: await shadowGate(shadow, await loadGateFile(path)) };
        } catch (e) {
          return { gateError: message(e) };
        }
      }

      async function shadowView() {
        try {
          const [questions, policies, rows, gate] = await Promise.all([shadowReport(shadow), routeReport(shadow), readRecords(shadow), gateView()]);
          const margins = rows.flatMap(r => (r.kind === "decision" ? [r.margin] : [])).slice(-SPARK_MAX);
          return { ok: true, questions, policies, margins, ...gate };
        } catch (e) { return { ok: false, error: message(e), questions: [], policies: [], margins: [] }; }
      }

      async function inbox() {
        // Without verb forms a label needs a choice the shell cannot ask for, so an older console gets no items.
        if (!forms) return { items: [] };
        let rows;
        try { rows = await readRecords(shadow); } catch { return { items: [] }; }
        const labelled = new Set(rows.flatMap(r => (r.kind === "outcome" ? [r.id] : [])));
        const open = rows.filter((r): r is Extract<typeof r, { kind: "decision" | "route" }> => (r.kind === "decision" || r.kind === "route") && !labelled.has(r.id)).slice(-INBOX_MAX).reverse();
        return {
          items: open.map(r => {
            const isRoute = r.kind === "route";
            const title = isRoute ? `Route ${r.policyId}: ${r.alias ?? "no candidate"}` : `Decision ${r.questionId}: ${r.choice ?? "abstained"}`;
            const chip: { text: string; tone: Tone } = isRoute ? { text: r.reason, tone: r.fallbackApplied ? "warn" : "neutral" } : { text: r.abstain ? r.reason : "answered", tone: r.abstain ? "warn" : "ok" };
            return {
              id: r.id, group: "decision", kind: isRoute ? "route" : "decision", title, detail: `margin ${r.margin.toFixed(2)}`, at: r.at, chip,
              verbs: [{ id: "label", label: "Label outcome", primary: true, form: { questions: [{ id: "outcome", header: "Outcome", prompt: "What happened with this pick?", options: labelChoices(r).map(c => ({ id: c, label: c })) }] } }],
              link: { panel: "shadow", params: { id: r.id } },
            };
          }),
        };
      }

      return {
        assets: { js },
        async snapshot(input) {
          if (input.panel === "models") return models();
          if (input.panel === "shadow") return shadowView();
          if (input.panel === "inbox") return inbox();
          return { ok: false, error: `unknown panel ${String(input.panel).slice(0, 32)}` };
        },
        async action(input, meta) {
          if (input.action !== "label") return { ok: false, error: "unknown action; adec offers label only" };
          // The console builds meta from its verified session; without it there is no actor to record.
          if (!meta || typeof meta.identity !== "string" || !meta.identity) return { ok: false, error: "label needs a verified console identity (action.meta)" };
          const answers = input.answers as Record<string, { selected?: unknown }> | undefined;
          const picked = answers?.outcome?.selected;
          const label = Array.isArray(picked) ? (picked.length === 1 ? picked[0] : undefined) : input.label;
          try {
            const row = await recordOutcome(shadow, input.id as string, label as string, new Date(), sha(meta.identity));
            return { ok: true, message: `labelled ${row.id} ${row.label}`, id: row.id, label: row.label };
          } catch (e) { return { ok: false, error: message(e) }; }
        },
      };
    },
  };
}

/** The module acon loads: $AGENTHUB_HOME/console/plugins/adec.json points here. */
const plugin: AdecConsolePlugin = createConsolePlugin();
export default plugin;
