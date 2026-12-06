import { expect, test } from "bun:test";
import { join } from "node:path";
import { EXIT, main } from "../src/cli.ts";
import { exportShadow, labelOutcome, place, placementReport, shadowDir, UsageError } from "../src/index.ts";
import { readRecords } from "../src/shadow.ts";
import { tempDir } from "./fakes.ts";

const ledger = {
  at: "2026-12-06T00:00:00Z",
  accounts: [{ label: "local-1", tool: "claude", usedFraction: 0.15, elapsedFraction: 0.5, resetAt: "2026-12-12T00:00:00Z" }],
};
const candidate = { account: "local-1", tool: "claude", alias: "model-1", effort: "medium", contextPolicy: "compact", onPrem: true, allow: ["repo-1"] };
const request = { tool: "claude", repoId: "repo-1", pii: true, taskClass: "implementation", startedBy: "hub",
  policy: { policyId: "placement", candidates: [candidate] }, ledger };

test("#60: CLI placement records closed metadata and reports later limit-hit labels by policy", async () => {
  const home = tempDir(), dir = shadowDir(home), file = join(home, "placement.json");
  const out: string[] = [], err: string[] = [];
  const io = { env: { ADEC_HOME: home }, out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  await Bun.write(file, JSON.stringify(request));
  expect(await main(["route", "placement", "--request", file, "--json"], io)).toBe(EXIT.ok);
  const first = JSON.parse(out.at(-1)!);
  expect(first).toMatchObject({ account: "local-1", tool: "claude", alias: "model-1", effort: "medium", contextPolicy: "compact", pace: 0.3, abstain: false });
  expect(await main(["shadow", "label", first.id, "no_limit_hit"], io)).toBe(EXIT.ok);
  expect(await main(["shadow", "label", first.id, "limit_hit"], io)).toBe(EXIT.ok);
  expect(await main(["shadow", "label", first.id, "failed"], io)).toBe(EXIT.usage);

  const second = await place(request, dir);
  await labelOutcome(dir, second.id, "no_limit_hit");
  await Bun.write(file, JSON.stringify({ ...request, policy: { ...request.policy, candidates: [{ ...candidate, onPrem: false }] } }));
  expect(await main(["route", "placement", "--request", file, "--json"], io)).toBe(EXIT.abstained);
  const abstained = JSON.parse(out.at(-1)!);
  expect(abstained).toMatchObject({ account: null, alias: null, effort: null, contextPolicy: null, pace: null, abstain: true });
  await expect(labelOutcome(dir, abstained.id, "no_limit_hit")).rejects.toThrow("without an account");
  const rejectedInput = { ...request, repoId: "/private/canary", email: "address-canary@example.invalid" };
  await expect(place(rejectedInput, dir)).rejects.toBeInstanceOf(UsageError);
  const rows = (await readRecords(dir)).filter(r => r.kind === "placement");
  expect(rows).toHaveLength(3);
  expect(rows[0]).toEqual({
    v: 1, kind: "placement", id: first.id, at: expect.any(String), policyId: "placement", repoId: "repo-1", account: "local-1", pii: true,
    pace: 0.3, rules: first.rules,
  });
  expect(JSON.stringify(rows)).not.toMatch(/canary|implementation|resetAt|contextPolicy|model-1/);
  expect(await main(["shadow", "report", "--json"], io)).toBe(EXIT.ok);
  const placements = [{ policyId: "placement", placements: 3, abstentions: 1, labelled: 2, limitHits: 1, noLimitHits: 1 }];
  expect(JSON.parse(out.at(-1)!).placements).toEqual(placements);
  expect(await placementReport(dir)).toEqual(placements);
  expect(await main(["shadow", "report"], io)).toBe(EXIT.ok);
  expect(out.at(-1)).toContain("Placements");
  expect((await Array.fromAsync(exportShadow(dir))).at(-1)).toMatchObject({ incomplete: false, invalidRows: 0 });
});
