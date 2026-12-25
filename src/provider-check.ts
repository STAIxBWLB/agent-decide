import { readKey, type ProviderConfig } from "./config.ts";
import { UsageError, type Question } from "./contract.ts";
import { decide } from "./decide.ts";
import type { ProviderCheck } from "./output.ts";

/** Fixed and synthetic: a check never sends anything of the user's. One character fits every valid maxStateChars. */
const QUESTION: Question = {
  questionId: "adec.provider-check.v1", instructions: "Pick the option that the state names.",
  options: [{ id: "one", description: "the state is 1" }, { id: "two", description: "the state is 2" }],
};
const STATE = "1";

/** Ask one provider the fixed question through the same path as `adec ask`, without a shadow row (#81). */
export async function checkConnection(provider: ProviderConfig): Promise<ProviderCheck> {
  let key: string | undefined;
  try { key = await readKey(provider); } catch (error) {
    // Any key file problem, a read error included, is this provider's failure; it must not hide the others.
    const detail = error instanceof UsageError ? error.message : `provider ${provider.name} key file: reading it failed (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); check the disk or mount that holds it, then try again`;
    return { ok: false, reason: "key_file", latencyMs: null, error: detail };
  }
  const d = await decide({ question: QUESTION, state: STATE }, provider, { shadowDir: null, key: async () => key });
  return { ok: d.choice !== null, reason: d.reason, latencyMs: d.decider.latencyMs, ...(d.error === undefined ? {} : { error: d.error }) };
}
