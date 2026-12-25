import type { ProviderConfig } from "./config.ts";
import { UsageError, type Question } from "./contract.ts";
import { decide } from "./decide.ts";
import type { ProviderCheck } from "./output.ts";

/** Fixed and synthetic: a check never sends anything of the user's. */
const QUESTION: Question = {
  questionId: "adec.provider-check.v1", instructions: "Pick the option that the state names.",
  options: [{ id: "ready", description: "the state says ready" }, { id: "waiting", description: "the state says waiting" }],
};
const STATE = "The state is: ready.";

/** Ask one provider the fixed question through the same path as `adec ask`, without a shadow row (#81). */
export async function checkConnection(provider: ProviderConfig): Promise<ProviderCheck> {
  try {
    const d = await decide({ question: QUESTION, state: STATE }, provider, { shadowDir: null });
    return { ok: d.choice !== null, reason: d.reason, latencyMs: d.reason === "state_too_long" ? null : d.decider.latencyMs, ...(d.error === undefined ? {} : { error: d.error }) };
  } catch (error) {
    // A bad key file is this provider's failure; it must not hide the others.
    if (!(error instanceof UsageError)) throw error;
    return { ok: false, reason: "key_file", latencyMs: null, error: error.message };
  }
}
