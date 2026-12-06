import { randomBytes } from "node:crypto";
import { UsageError } from "./contract.ts";
import { proposePlacement, type PlacementProposal } from "./placement.ts";
import { appendPlacement } from "./shadow.ts";

export type PlacementDecision = PlacementProposal & { id: string };

/** Validate and record one proposal without contacting a provider or applying it. */
export async function place(request: unknown, shadowDir: string): Promise<PlacementDecision> {
  if (typeof shadowDir !== "string" || !shadowDir) throw new UsageError("placement: give the shadow directory");
  const proposal = proposePlacement(request);
  const id = randomBytes(16).toString("hex");
  await appendPlacement(shadowDir, {
    v: 1, kind: "placement", id, at: new Date().toISOString(),
    policyId: proposal.policyId, repoId: proposal.repoId, account: proposal.account,
    pace: proposal.pace, pii: proposal.pii, rules: proposal.rules,
  });
  return { id, ...proposal };
}
