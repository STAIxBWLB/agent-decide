// adec console panel (agent-console Contract API 1). Built only from host.ui primitives: no inline
// CSS, no scripts, no remote addresses. Every string shown comes from the content-free snapshot (ids, counts, closed words, numbers).
const pct = (v) => (typeof v === "number" ? Math.round(v * 1000) / 10 : "");
const num = (v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : "");
const words = (o) => Object.entries(o ?? {}).map(([k, v]) => `${k} ${v}`).join(", ") || "none";

function models(ui, s) {
  if (s.ok === false) return [ui.notice(s.error, "err")];
  const list = s.models ?? [];
  if (!list.length) return [ui.empty("No providers", "Add a provider to config.json in ADEC_HOME.")];
  const out = [ui.table({
    caption: "Providers",
    columns: [
      { key: "name", label: "Name" }, { key: "model", label: "Model" }, { key: "version", label: "Version" },
      { key: "kind", label: "Kind" }, { key: "where", label: "Where" }, { key: "fits", label: "Fits", align: "end", format: "number" },
    ],
    rows: list.map((m) => ({ name: m.default ? `${m.name} (default)` : m.name, model: m.model, version: m.version ?? "", kind: m.kind, where: m.onPrem ? "on-prem" : "hosted", fits: m.fits.length })),
  })];
  for (const m of list) for (const f of m.fits) {
    out.push(ui.row({ title: `${m.name} · ${f.questionId}`, sub: `fitted ${f.fittedAt}, T ${num(f.temperature)}, min margin ${f.minMargin === null ? "none" : num(f.minMargin)}`, chip: { text: f.status, tone: f.status === "fitted" ? "ok" : "warn" } }));
  }
  const metrics = s.metrics ?? [];
  if (metrics.length) {
    out.push(ui.bars({ caption: "Calibrated ECE (held out)", items: metrics.map((x) => ({ label: `${x.provider} · ${x.questionId}`, value: x.ece })) }));
    out.push(ui.bars({ caption: "Brier score (held out)", items: metrics.map((x) => ({ label: `${x.provider} · ${x.questionId}`, value: x.brier })) }));
    out.push(ui.bars({ caption: "Selective accuracy against target", max: 1, items: metrics.map((x) => ({ label: `${x.provider} · ${x.questionId}`, value: x.selectiveAccuracy ?? 0, target: x.targetAccuracy })) }));
  }
  return out;
}

function shadow(ui, s, id) {
  if (s.ok === false) return [ui.notice(s.error, "err")];
  const questions = s.questions ?? [], policies = s.policies ?? [];
  const out = [];
  if (!questions.length && !policies.length) out.push(ui.empty("No shadow records yet", "adec ask and adec route write them to ADEC_HOME/shadow."));
  if (s.gateError) out.push(ui.notice(s.gateError, "err"));
  const gates = [
    ...(s.gate?.questions ?? []).map(q => [`Question ${q.questionId}`, q]),
    ...(s.gate?.policies ?? []).map(p => [`Policy ${p.policyId}`, p]),
  ];
  for (const [title, gate] of gates) {
    out.push(ui.table({
      caption: `Shadow gate · ${title}`,
      columns: [{ key: "name", label: "Criterion" }, { key: "value", label: "Value" },
        { key: "threshold", label: "Threshold" }, { key: "status", label: "Status" }],
      rows: [...gate.criteria, gate.differsFromCurrent].map(c => ({
        name: c.name, value: c.value ?? "", threshold: `${c.comparison} ${c.threshold}`, status: c.status,
      })),
    }));
    const comparison = gate.differsFromCurrent;
    out.push(ui.row({ title: "Differs from current", sub: `Changed ${comparison.changed ?? "unavailable"} (n=${comparison.changedCount}), baseline ${comparison.baseline ?? "unavailable"} (n=${comparison.baselineCount})` }));
    if (gate.worseOutcomes) out.push(ui.row({ title: "Worse outcomes", sub: `Changed ${gate.worseOutcomes.changed ?? "unavailable"}, baseline ${gate.worseOutcomes.baseline ?? "unavailable"}` }));
  }
  if (id) out.push(ui.detail({
    kind: "shadow record", title: id, whoseMove: "you",
    summary: "Label this record from the console inbox, or run adec shadow label with its id.",
  }));
  if (questions.length) out.push(ui.table({
    caption: "Decisions by question",
    columns: [
      { key: "questionId", label: "Question" }, { key: "decisions", label: "Decisions", align: "end", format: "number" },
      { key: "abstained", label: "Abstained" }, { key: "labelled", label: "Labelled", align: "end", format: "number" },
      { key: "compared", label: "Compared", align: "end", format: "number" },
      { key: "agreement", label: "Agreement", align: "end", format: "percent" },
    ],
    rows: questions.map((q) => ({ questionId: q.questionId, decisions: q.decisions, abstained: words(q.abstained),
      labelled: q.labelled, compared: q.compared ?? "-", agreement: pct(q.agreement) })),
  }));
  if (policies.length) out.push(ui.table({
    caption: "Routes by policy",
    columns: [
      { key: "policyId", label: "Policy" }, { key: "routes", label: "Routes", align: "end", format: "number" },
      { key: "byReason", label: "Reasons" }, { key: "fallback", label: "Fallback", align: "end", format: "percent" },
      { key: "pinned", label: "Pinned", align: "end", format: "percent" }, { key: "outcomes", label: "Outcomes" },
    ],
    rows: policies.map((p) => ({ policyId: p.policyId, routes: p.routes, byReason: words(p.byReason), fallback: pct(p.fallbackApplied / p.routes), pinned: pct(p.pinned / p.routes), outcomes: words(p.outcomes) })),
  }));
  if ((s.margins ?? []).length > 1) out.push(ui.spark({ caption: "Decision margins, oldest to newest", values: s.margins }));
  return out;
}

export default (host) => {
  const { ui } = host;
  let panel = "models", params = {};
  const render = (s) => {
    const kids = panel === "shadow" ? shadow(ui, s, params.id) : models(ui, s);
    host.mount.replaceChildren(...kids);
  };
  host.onSnapshot(render);
  return {
    show(id, p) { panel = id; params = p ?? {}; host.snapshot().then(render, () => host.mount.replaceChildren(ui.notice("adec: snapshot failed", "err"))); },
    hide() {},
    destroy() { host.mount.replaceChildren(); },
  };
};
