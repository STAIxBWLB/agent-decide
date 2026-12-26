# agent-decide (`adec`)

Decision layer for the agent family (ahub, amem, vmem, acon, ares): typed decisions over System One decision models, with probabilities, margins, calibrated abstention and a content-free shadow log; model routing (alias and reasoning effort) behind policy files; a loopback server and an MCP server over stdio or a Unix socket (issue #1).

A decision is a proposal. adec never executes, applies or enforces it, and it never decides PII screening, task assignment, "whether to" escalate, review feedback or approvals.

## Install

Choose one installation method. The npm package and asuite use [Bun](https://bun.sh) 1.5.0 or later; the [compiled executables](#compiled-executables) need no Bun.

### Standalone install

For a new shell, keep the directory printed by `bun pm bin -g` on `PATH`.

```sh
bun add -g @staix/agent-decide
adec --help
```

### Install with asuite

With [Agent Suite](https://github.com/STAIxBWLB/agent-suite#install) on macOS or Linux, preview the selection, then install and check which executable your shell finds.

```sh
asuite install adec --dry-run
asuite install adec
command -v adec
adec --help
```

Keep `$HOME/.local/bin` on `PATH`. If another copy takes precedence, check its location before updating. Use `asuite update adec` for the Suite-managed copy.

### Compiled executables

[GitHub Releases](https://github.com/STAIxBWLB/agent-decide/releases) after 0.4.0 carry `adec-v<version>-<target>.tar.gz` and its checksum file `adec-v<version>-<target>.sha256` for macOS arm64 (`aarch64-apple-darwin`) and Linux x64 with glibc (`x86_64-unknown-linux-gnu`). Each archive holds one executable named `adec`, which needs no Bun. Like the npm command, it reads `.env` from the working directory. The npm package stays the way to install on every other platform.

asuite installs the npm package until its catalog opts in to these executables. After that, a release without the asset (HTTP 404) or an unsupported platform keeps the npm entry, which runs on Bun, and a checksum mismatch fails the installation.

The compiled executable refuses `adec setup console`, because agent-console imports the plugin from disk. Run it from the npm package, or let asuite register the plugin. `adec setup console --undo` works in both.

For development from a checkout, run `bun install --frozen-lockfile` and then `bun bin/adec.js --help`. Configure a provider separately before requesting decisions.

## Configuration

`$ADEC_HOME/config.json` (default `~/.adec/config.json`):

```json
{
  "providers": {
    "local": { "kind": "logits", "endpoint": "http://127.0.0.1:8000", "model": "qwen3.5-4b-instruct", "onPrem": true },
    "kev": { "kind": "systemone", "endpoint": "https://decider.example", "model": "kev-4b-v2", "keyFile": "/abs/path/key", "onPrem": false }
  },
  "default": "local"
}
```

- `kind`: `systemone` posts to `{endpoint}/v1/systemone` (TypeSafe-compatible servers: hosted Jev, or self-hosted Kev, Decision 3.0, Clef-flash, pplx-decider through vLLM, llama.cpp, Ollama or SGLang). `logits` reads label-token log-probabilities from `{endpoint}/v1/chat/completions` of any OpenAI-compatible server that returns `top_logprobs`, so an open model you already serve becomes a decider without training.
- `model` is a pinned name; `latest` and `*-latest` are refused.
- `onPrem: true` only for a decider on your own network. A request marked `--pii` to a provider that is not on-prem abstains with `off_prem`; nothing is sent and the key is not read.
- `keyFile` holds only the key. It is sent as a bearer token and never printed, logged or written to the shadow log. Redirects are refused.
- Plain `http` endpoints are accepted only for loopback or on-prem providers. Optional `timeoutMs` (default 4000) and `maxStateChars` (default 8000).
- Optional `version` (pinned, no `latest`), `sha256` (local weights), and `adapterSha256` (local adapter). Both hashes use 64 lowercase hex digits. Provider name, kind, model, version, endpoint, both hashes and `prefill` together key a calibration fit.
- Optional `prefill: true`, for `logits` only: the request ends with a started answer (`Answer:`) that the server continues. Set it for a model that reasons before it answers; without it the first token usually holds no option label and the question fails as `malformed`, or it holds one with a `labelMass` near 0. The server must accept `continue_final_message`, as vLLM does. adec 0.5.0 and older refuse a config file with this field, so update every running adec first. Check the connection with `adec providers --check`, and `labelMass` with `adec ask --json` on a synthetic question: near 1 means almost all probability for the first token is on the option labels.

## Questions

```json
{ "questionId": "ahub.triage.v1", "instructions": "Label the software task with one class.",
  "options": [ { "id": "implement", "description": "write or change code" }, { "id": "review" }, { "id": "plan" } ] }
```

2 to 26 options with ids of `a-z 0-9 _ -`. Only `choice` questions exist in this phase. The state is evidence, not instructions; adec says so in every question, but injection resistance is not claimed.

## Commands

Every command takes `--color=auto|always|never` (default `auto`: `NO_COLOR`, `FORCE_COLOR`, `CLICOLOR_FORCE`, `CLICOLOR`, then whether the stream is a terminal; stdout and stderr are decided separately). `--json` is never colored. `adec help` lists the commands by group; `adec help <command>`, `adec <command> --help` and `-h` show its usage, flags, examples and details (exit 0). The list below is checked against `src/commands-table.ts` by the tests.

- `adec ask --question <file> (--state <text> | --state-file <file> | --state -) [--pii] [--current <id>] [--tags <a,b>] [--min-margin <x>] [--provider <name>] [--json]`: ask one question. Exit 0 with a choice, 3 when abstaining, 2 on a usage or configuration error. The decision carries the probabilities over the options, `margin` (top-1 minus top-2, computed by adec; the server's own `confidence` is not used), `abstain` with a closed `reason` (`ok`, `low_margin`, `off_prem`, `timeout`, `http`, `malformed`, `outside_options`, `state_too_long`), `labelMass` for the logits provider, and the decider's provider, model, optional configured version and latency. `choice` is null whenever `abstain` is true; a failure is never turned into a default answer. Use `--current <id>` and `--tags <a,b>` to record the consumer's current option id and up to eight unique closed-word tags in the shadow log.
- `adec route placement --request <file>|- [--json]`: record a placement proposal for an account of the requested tool. Exit 3 when no account is eligible.
- `adec eval (--question <file> | --policy <id>) --set <file> [--provider <name>] [--limit <n>] [--min-margin <x>] [--rows-out <file>] [--flip-question <file>] [--json]`: replay a JSONL set of `{ "id"?, "state", "label", "pii"?, "tags"? }` rows sequentially. Reports accuracy over answered rows, coverage, macro-F1, ECE (10 bins on the top probability), multi-class Brier, p50/p95 latency and abstentions by reason. PII rows are skipped for off-prem providers. Writes no shadow records. Optional configured `version` appears next to `model`.
- `adec predict --question <file> --set <file> --rows-out <file> [--provider <name>] [--flip-question <file>]`: label-free replay for a stage that must not see labels. The set has `{ "id", "state", "pii"?, "tags"? }` rows (no `label`; every row needs a unique `id`). Writes one record per row to a new 0600 file in the `--rows-out` format below without `label` and `rowSha256`, plus `stateSha256` (SHA-256 of the UTF-8 JSON encoding of the state), `rowSha256ByOption` (for each option id, SHA-256 of `[state, optionId]`) and `run` (`questionId`, `provider`, `model`, `version`?, `flip`). No shadow record, no metric.
- `adec score --rows <file> --labels <file> [--rows-out <file>] [--json]`: join `predict` records to a `{ "id", "label" }` JSONL file by `id` (a missing, duplicate or extra id is a usage error) and print the same report as `eval`. `--rows-out` writes the joined records in the eval row format, so `eval compare` works on them unchanged. `predict` then `score` gives the same report and rows as `eval` on the same set.
- `adec eval compare <a> <b> --seed <n> [--resamples <n>] [--fallback-to-a] [--json]`: compare two per-row JSONL files from `--rows-out`. Reports paired counts (`bothCorrect`, `aOnly`, `bOnly`, `bothWrong`), accuracies, `diff` (B minus A), exact two-sided McNemar p, a paired percentile bootstrap 95% interval, answer agreement and per-tag accuracies/differences. It makes no winner recommendation. An abstention counts as wrong here, so comparison accuracy has a different denominator from eval's answered-only accuracy. `--seed` is required (integer 0 to 4294967295). `--resamples` defaults to 2000 (positive safe integer).
- `adec shadow label <id> <label> [--json]`: record what actually happened: for a decision, one of its option ids or `accepted`, `rejected`, `unknown`; for a route, `completed`, `failed`, `retried` or `unknown`.
- `adec shadow report [--json]`: per question, decisions, abstentions by reason, labelled and compared counts, and agreement with option labels; per routing policy, routes by reason, fallbacks, pins and outcome labels. Both say when the provider last answered and last failed (`timeout`, `http`, `malformed` or `outside_options`); an abstention that called no provider counts as neither. Placement totals and limit-hit labels are grouped by placement policy.
- `adec shadow export --format jsonl [--cursor <token>]`: export content-free decision, route and outcome rows, followed by a cursor trailer.
- `adec shadow gate --gate <file> [--since <date>] [--json]`: measure read-only shadow evidence against configured thresholds.
- `adec providers [--check] [--json]`: configured providers (never keys). `--check` sends one fixed synthetic question to every provider through the same path as `ask` and reports the latency or the cause of the failure. It writes no shadow row. Exit 1 when a provider fails.
- `adec models [--json]`: the registry view: providers with version, `sha256` and `adapterSha256`, and per question the newest fit that applies, shown as `fitted`. When none applies, the newest one is shown as `stale`: the provider's model, version, kind, endpoint, `prefill` or either hash differs from it. Adding or removing either hash also makes a fit stale.
- `adec calibrate (--question <file> | --policy <id>) --set <file> [--provider <name>] [--target-accuracy <x>] [--confirm] [--json]`: run the provider over a labelled set (same format as `eval`), fit a temperature and the smallest margin threshold whose answered rows reach the target accuracy (default 0.9). Rows split 70/30 by row hash: fit on 70%, report raw and calibrated accuracy, coverage, selective accuracy, ECE and Brier on 30%. At least 50 rows must get probabilities. Without `--confirm` it is a preview and writes nothing; with it the fit is appended to `$ADEC_HOME/calibration/fits.jsonl`; `ask` and MCP apply it from the next call, a running server after SIGHUP. A matching fit tempers the probabilities and margin, sets the threshold unless `--min-margin` is given (a fit with `minMargin: null` means no margin reached the target, so the question always abstains; a threshold of 1 still answers certain answers), and adds `calibration` to the decision. `eval` keeps reporting raw probabilities.
- `adec route --request <file>|- [--json]`: choose a model alias and effort from a policy (below). Exit 0 with a pick (a fallback included), 3 with `no_candidate`. The CLI never pins.
- `adec serve [--port <n>] [--host 127.0.0.1|::1] [--persist-pins] [--proxy] [--upstream <name>]`: the loopback server (below). SIGHUP reloads configuration, policies and fits; SIGINT or SIGTERM stops. `--persist-pins` keeps route pins across restarts.
- `adec mcp [--listen <socket> [--idle-exit-ms <n>]]`: serve MCP over stdio or a same-user Unix socket with the tools `adec_ask`, `adec_route`, `adec_models`, `adec_shadow_label`, `adec_shadow_report` and `adec_shadow_gate` (read-only). Inputs are checked by the same functions as the CLI, and a usage error returns the CLI's message. For a socket, create its parent directory first. Each socket session uses its own `ADEC_HOME`, then `HOME/.adec`, then the account's default home with `.adec` appended. Relative home paths resolve against the session's working directory. With `--idle-exit-ms`, the listener removes the socket and exits after that many milliseconds without a connection.
- `adec manifest [--json]`: describe the package and its shared MCP server, including the session environment keys and which tools are read-only.
- `adec setup claude|codex|kimi|pi|qwen|jcode|opencode|gemini|agy|all|console [--apply|--undo] [--root <dir>] [--json]`: register `adec mcp` (this Bun and this package's `bin/adec.js`, or the compiled executable itself, with `ADEC_HOME` when set) as the `adec` server in a coding host's MCP file through `@staix/agent-hosts`, or the console plugin with agent-console. It previews and writes nothing by default. `--apply` writes the change and a receipt under `$ADEC_HOME/setup`, and `--undo` restores what the receipt recorded, refusing an entry edited since. For a coding host, undo also refuses an entry that asuite manages and tells you to run `asuite sync`. With no adec receipt, host undo reports `unchanged (no-receipt)` and exits 0. `all` covers every host. `agy` writes the project file under `--root` (an absolute directory) and is skipped by `all` without it. `console` writes `$AGENTHUB_HOME/console/plugins/adec.json` with the sha256 of `src/ui/plugin.ts`, so rerun it after an upgrade. Exit 1 when any target is refused.

## Evaluation records and slices

A row `id` is optional, 1-128 characters from `A-Z a-z 0-9 . _ : -`. Optional `tags` is an array of at most 8 unique words matching `[a-z0-9][a-z0-9._-]{0,31}`, such as `ko` or `project-a`. Unknown row fields are refused. The report's `slices` maps each tag to `{ n, answered, accuracy, coverage, macroF1, ece, brier }`, using the pooled metric definitions: `n` includes privacy skips, coverage excludes them, accuracy and macro-F1 use answered rows, ECE and Brier use rows with probabilities (including low-margin abstentions). Undefined metrics are `null`.

`--rows-out <file>` exclusively creates a new file with mode 0600; an existing path is refused before any provider call. Each line, in input order, contains `{ v: 1, n, id?, rowSha256, label, tags, skipped, choice, abstain, reason, margin, top, probabilities, latencyMs, flipChoice? }`. `n` is a zero-based input index. `rowSha256` is SHA-256 of the UTF-8 JSON encoding of `[state, label]`. `top` is the highest-probability option id (question order breaks ties), or `null` on a provider failure. Skipped rows carry only `v`, `n`, optional `id`, hash, label, tags and `skipped: true`. No state, instructions, descriptions, keys, request bodies or server error text are stored. Treat ids and tags as metadata, not places for private text. The library `evaluate(..., { perRow: true })` returns these records under `rows` and writes no file; the CLI writes them only to the requested file.

`--flip-question <file>` asks each non-skipped row under both questions, doubling eligible calls. The second question needs a different `questionId` and exactly the same option ids (order may differ). The report gains `flip: { n, bothAnswered, agreed, agreement }`; `n` excludes privacy skips, and `agreement = agreed / n`. Only two answered, identical choices agree; abstentions count as disagreement. Each per-row record also carries `flipChoice` (null when the flip abstains). The library takes the parsed question as `flipQuestion`.

Comparison validates both files' full sequences, zero-based indices, hashes, ids, labels and tag sets, refusing any mismatch as a usage error. It excludes a pair if either record was skipped. `agreement` is the fraction of remaining pairs with two answered, identical choices; abstentions do not agree. Slices use that same eligible population. Empty comparison accuracy, difference, agreement and interval endpoints are `null`; McNemar p is 1 when no discordant pairs exist. The library call `await compareRows(a, b, { seed, resamples, fallbackToA })` re-validates both arrays and options. Only `seed` is required. The optional `resamples` defaults to 2000 and `fallbackToA` defaults to false.

The bootstrap draws `n` paired rows with replacement per resample. Its PRNG is Mulberry32: add `0x6d2b79f5` to a 32-bit seed state, apply the `Math.imul`/xor/unsigned-shift mixing, and divide the unsigned result by 2^32. The 2.5% and 97.5% endpoints use nearest-rank percentiles (`ceil(q * resamples) - 1`, zero-based). Fixed seed and inputs give identical intervals across platforms; use the study's reserved seed explicitly.

### How often would falling back help?

Run `adec eval compare current.jsonl candidate.jsonl --seed 1 --fallback-to-a --json` or pass `fallbackToA: true` to `compareRows`. The extra `fallbackToA` summary scores the candidate B's recorded choice, keeping A's choice whenever B abstained. Two abstentions leave the pair unanswered and incorrect. No model runs. The original comparison, McNemar test and bootstrap still describe A versus B alone.

- Each aligned row pair counts once, even when IDs repeat at different indices. A skip on either side excludes the pair once after identity checks. The summary and each tag in `fallbackToA.slices` report `total`, `excluded` and `eligible`. Tags can overlap. Rates are `null` when no pairs are eligible.
- A gain corrects an A error. A loss replaces a correct A choice with an error. With two gains and one loss in five eligible pairs, `netCorrectFraction` is (2 - 1) / 5 = 0.2. Compare `baselineCorrect` and `composedCorrect` alongside `candidateCoverage` and `composedCoverage`. The report counts B answers, B abstentions by reason (including low margin, failures and policy refusals), and pairs where both abstained.
- In this mode two nonempty distributions must contain the same option IDs, in any order. `missingOptionSets` counts eligible pairs where either distribution is empty. Check that both files use the same question and reference labels. Scored rows alone cannot establish that provenance, independent tasks, runtime savings or the outcome of an untried route.

## Routing

Policy file `$ADEC_HOME/policies/<policyId>.json` (policyId of at most 50 characters):

```json
{ "policyId": "ahub.chat", "provider": "local", "instructions": "Pick the cheapest model and effort that can finish this turn well.",
  "candidates": [ { "alias": "fast", "efforts": ["low", "medium"], "onPrem": true, "description": "small local model", "costEstimate": 0 },
                  { "alias": "gpt-5.5", "efforts": ["medium", "high"], "onPrem": false, "ctxMax": 200000, "costEstimate": 1.0 } ],
  "default": { "alias": "fast", "effort": "medium" }, "contextLimit": 20000, "minMargin": 0.2 }
```

Candidates are ordered cheapest first; at most 26 alias x effort pairs. `provider` names the decider in `config.json`. `costEstimate` is reported as `estimatedCost`, an estimate. `minMargin` is the route threshold; route questions are not calibrated, since their outcome labels do not name a correct option.

Request:

```json
{ "policyId": "ahub.chat", "turnId": "t-123", "evidence": "<bounded text>",
  "constraints": { "contextTokens": 12000, "pii": false, "private": false,
                   "explicit": { "alias": "gpt-5.5", "effort": "high" }, "current": { "alias": "fast", "effort": "medium" } },
  "candidates": ["fast", "gpt-5.5"] }
```

Rules, in order, each listed in `rules` when applied:

1. `pii` or `private`: on-prem candidates only (`onprem_only`). An off-prem decider is not asked; the request is not built.
2. `explicit`: answered as is when it survived rule 1 (an explicit pair outside the policy is a usage error; one removed by rule 1 gives `no_candidate`).
3. Above `contextLimit` with a `current` policy alias: nothing ranked below it (`no_downgrade`). Candidates whose `ctxMax` is below `contextTokens` go (`ctx_max`).
4. Nothing left: `alias: null`, reason `no_candidate`; keep your current route.
5. A pin for (policy, turn) that still satisfies the rules is reused (`pinned`); otherwise `pin_broken` and the turn is decided again.
6. One pair left: answered without a question (`single`).
7. The decider chooses among the surviving pairs; any abstention applies the fallback: the policy default if it survived, else the first surviving pair, with `fallbackApplied: true`.

`candidates` in a request only narrows the policy's list; an alias outside it is a usage error. Response: `{ id, policyId, alias, effort, margin, abstain, reason, fallbackApplied, pinned, rules, estimatedCost?, decider }`. Apply `alias` and `effort` yourself; adec never calls the model.

## Server

`adec serve` binds `127.0.0.1` (or `::1`) only and has no authentication. It refuses requests with an `Origin` header, a `Host` other than the loopback address and port, a non-JSON body or a body over 64 KB.

- `POST /v1/systemone`: a System One request plus `adec: { questionId, pii?, minMargin?, current?, tags? }`; `model` names a configured provider (default when omitted). The answer is the System One shape (`answers.decision.confidence` is the adec margin) plus the full decision under `adec`.
- `POST /v1/route`: the routing request above. Pins live in the server's memory for 30 minutes from last use (at most 10,000), keyed by `sha256(policyId + "\0" + turnId)`. They stay off disk unless `--persist-pins` or `persistRoutePins: true` in `config.json` is set: then SIGHUP, SIGINT and SIGTERM write the live pins atomically to `$ADEC_HOME/runtime/route-pins.json` (mode 0600, hashed keys, alias, effort and expiry only, at most 10,000 entries and 1 MiB, oldest dropped first), and the next start reloads the unexpired ones. A restored pin is re-checked against the current policy, so a dropped candidate gives `pin_broken`. A SIGKILL loses pins made since the last checkpoint; those turns get a fresh decision.
- `POST /v1/shadow/label`: `{ id, label }`, checked exactly as `adec shadow label`; answers the outcome record.
- `GET /v1/health`: `{ ok, version }`.

Caller mistakes are 400 with the usage message; decision failures are 200 with `abstain`. Responses never carry keys, state, evidence or instructions.

## Loopback chat proxy

Start `adec serve --proxy` to enable `POST /v1/chat/completions` on the same loopback listener. Without the flag the endpoint returns 404. Add an upstream to `config.json`, for example:

```json
{
  "upstreams": {
    "gateway-1": {
      "endpoint": "http://127.0.0.1:8000",
      "onPrem": true,
      "timeoutMs": 30000
    }
  },
  "defaultProxyPolicy": "chat"
}
```

Merge those fields into the existing configuration with its `providers` map. In the `chat` policy file set `"upstream": "gateway-1"` and list the gateway's pinned model aliases and supported efforts as candidates. The base endpoint is joined with `/v1/chat/completions`. Optional `keyFile` is an absolute path to a single bearer key. The caller's authorization header is ignored. Redirects are refused, and plain HTTP requires loopback or `onPrem: true`. Optionally use `--upstream gateway-1` to restrict the listener to policies bound to that upstream.

- Request headers are `x-adec-policy` (falls back to `defaultProxyPolicy`), `x-adec-turn-id` (pinning), and `x-adec-pii` (`1` or `true` to mark sensitive input). A policy can also mark every request `pii: true` or `private: true`. Sensitive requests require an on-prem upstream and an eligible on-prem candidate. An off-prem decider never receives the evidence.
- Requests are capped at 4 MiB. The routing estimate is the UTF-8 byte length of the encoded `messages` array divided by three, rounded up. Only a bounded text tail of the last user message is considered as routing evidence. The route records a current pair only if the original `model` and `reasoning_effort` identify a policy pair.
- The proxy rewrites `model` and `reasoning_effort` to the chosen pair, then streams the JSON or SSE response. Routing headers are `x-adec-route-id`, `x-adec-model`, `x-adec-effort`, and `x-adec-fallback`. Upstream `timeoutMs` limits the wait for response headers (default 60000 ms, range 100–600000 ms). Once the headers arrive, the body can stream until it completes or the client disconnects. Upstream error responses carry a generic message. A sensitive request gets 403 `off_prem` before any connection when its upstream is not on-prem or the policy has no on-prem candidate; a request with no eligible pair after routing gets 422 `no_candidate`.
- Logs hold the standard content-free route row and a `completed` or `failed` outcome with the upstream HTTP status when available. Message, tool schema, completion, and key text stay out of logs and error bodies.

## Shadow log

`$ADEC_HOME/shadow/YYYY-MM.jsonl`, append-only, mode 0600. Each decision row holds the id, time, questionId, option ids, choice, margin, abstention and reason, provider, model, optional configured version, latency, label mass and the sha256 of the state. A decision or route row with reason `http` also holds `httpCause`: `no_response`, `status_<code>` or `body_failed` (rows written before 0.5.1 have none, and `shadow export` leaves it out). It never holds the state, the instructions or option descriptions. Route rows hold the policy, the pick, the reason and rules, pin and fallback flags, optional configured decider version, the context size and the sha256 of the turn id and the evidence. `adec shadow label` takes a route id with `completed`, `failed`, `retried` or `unknown`; `adec shadow report --json` returns `{ questions, policies, placements }`.

### Which labels count toward agreement?

For each question, `adec shadow report` uses the last outcome per decision in log read order. The CLI, library and MCP report split `labelled` into four counts.

| Outcome | Choice recorded | No choice |
| --- | --- | --- |
| Label is one of this decision's option IDs | `compared` | `optionWithoutChoice` |
| Other outcome | `otherWithChoice` | `otherWithoutChoice` |

`agreement` is `agreed / compared`. With zero comparisons it is `null`, even if every decision has a review outcome. The human report and console show the denominator beside agreement. A dash in the denominator column means an older report omitted the count.

Of the compared decisions, `withCurrent` records how many include the previous choice, and `differentFromCurrent` counts how many of those changed it. `koCompared` counts compared rows tagged `ko` and may overlap either group. Across **all** labelled decisions, `ambiguousLabels` counts labels that are both an option ID and a generic outcome (`accepted`, `rejected`, `unknown`). They still count as option labels. These full-history counts establish neither independent label provenance nor a dated gate result.

### Account placement

`adec route placement --request placement.json --json` (or `--request -` for stdin) accepts one snapshot and policy. Example:

```json
{
  "tool": "claude",
  "repoId": "project-1",
  "policy": {
    "policyId": "subscription-pacing",
    "candidates": [
      {
        "account": "plan-a",
        "tool": "claude",
        "alias": "model-1",
        "effort": "low",
        "contextPolicy": "compact",
        "onPrem": true,
        "allow": ["project-1"]
      }
    ]
  },
  "ledger": {
    "at": "2026-12-06T00:00:00Z",
    "medianSessionFraction": 0.05,
    "accounts": [
      {
        "label": "plan-a",
        "tool": "claude",
        "usedFraction": 0.15,
        "elapsedFraction": 0.5,
        "resetAt": "2026-12-10T00:00:00Z"
      }
    ]
  }
}
```

Use opaque labels for account and repo IDs. The policy's per-candidate `allow` lists exact repo IDs, with missing or empty lists denying all repositories. `onPrem: true` declares that both the account and model stay on-prem. Set `pii: true` or `private: true` for sensitive input. The request may also carry a `taskClass` label and `startedBy: "person"` or `"hub"`. The proposal always keeps the requested tool.

Hard rules exclude disallowed, off-prem, exhausted or unmeasurable accounts before pace scoring. Credit accounts may include `credits: { remaining, monthlyCap, spentThisMonth }` in the ledger. When provided, `medianSessionFraction` sets the minimum remaining fraction for an eligible account. The lowest eligible pace (`usedFraction / elapsedFraction`) wins. The model, effort and context policy come from the candidate. The library entry point `place(request, shadowDir)` returns the same proposal. No provider is contacted and no session is started or changed.

Record whether the account hit its limit using `adec shadow label <id> limit_hit` or `no_limit_hit`. `adec shadow report` shows proposals, abstentions and both outcome counts by policy. Placement rows keep only account and repo labels, pace, rule codes and shadow metadata. The existing v1 export remains scoped to decision, route and outcome rows.

### Incremental shadow export

Each output line is a JSON object. The final line is a trailer with `type: "trailer"`, `schema: "agent-decide.shadow-export/v1"`, `exported`, `nextCursor`, `incomplete`, `tornLines` and `invalidRows`. Pass the opaque `nextCursor` back as `--cursor` for the same shadow directory after consuming all rows. The cursor tracks byte offsets per monthly file so late appends to an older month are included on the next call. Keep the previous cursor if an export exits with an error. If an earlier file was removed or truncated, start a new export.

`pii` is a boolean when known. Older decisions and outcomes without a stored flag export `pii: null` (unknown). New outcomes inherit the linked row's flag when known. A partial final line is retried on the next export. Malformed JSON and oversized lines are counted in `tornLines`. Complete JSON lines rejected by the projection count toward `invalidRows`. Either count makes the trailer incomplete. The export skips fields outside the content-free schema.

### Route-outcome sets

`agent-decide.route-outcome-set/v1` is JSONL with one object per line and no header. A row contains `id`, `policyId`, `alias`, `outcomeLabel`, `pii` (boolean), and optionally `effort`, `margin` (0 to 1), and closed `tags`. IDs are unique. The accepted outcome labels are `completed_first_pass`, `completed_after_rework`, `failed`, and `retried`. An optional `schema` field must equal `agent-decide.route-outcome-set/v1`. Rows without it are accepted as v1. Other fields are refused.

```sh
adec eval --policy chat --set routes.jsonl --json
adec calibrate --policy chat --set routes.jsonl --target-accuracy 0.9 --json
```

These commands run offline. Evaluation measures first-pass completion across the selected policy rows. A positive `--min-margin` excludes rows without a margin. Calibration uses rows with recorded margins to find the lowest observed cutoff that meets the target first-pass rate, keeping tied margins together. The rate is measured on the supplied set. A route calibration is a report for the operator and does not write a fit or change the policy. Decision evaluation and calibration still use the state-text set via `--question`.

### Shadow gates

The gate file is JSON with optional `questions` and `policies` maps. Question entries require `minLabelled`, `maxAbstainRate`, and `maxP95LatencyMs`, with `maxKoDrop` defaulting to 0.05. Policy entries require `minLabelled`, `maxP95LatencyMs`, and a non-empty `betterOutcomes` array. Optional `worseOutcomes` reports separate shares. Outcome lists use the route outcome words and must be disjoint.

- `--since YYYY-MM-DD` filters decisions, routes and outcomes at midnight UTC, inclusively. The newest in-window outcome per record wins. Below the required labelled count, the count criterion fails and the remaining criteria are insufficient. Latency uses the nearest-rank p95 of in-window rows with a measured latency.
- Question abstention uses all in-window decisions, and all outcome labels count toward `minLabelled`. As in `adec shadow report`, choice agreement uses only decisions with a non-null choice and a label that is one of the row's option IDs. Korean drop is agreement across those comparable rows minus agreement on comparable rows tagged `ko`. Among comparable rows where the recorded current option differs from adec's choice, adec must have strictly higher agreement with the same labels.
- Policy comparison uses labelled routes whose current and chosen pairs are known. The better-outcome share of changed routes must be strictly higher than the share of unchanged routes. The two shares describe observed groups, which may differ in case mix. If either group is absent or the labelled count is below the minimum, the comparison is insufficient. Any observed shares are still shown.
- The library exposes `parseGateFile` and `shadowGate`. MCP `adec_shadow_gate` accepts an inline `gate` object and optional `since` date. The console Shadow panel recomputes from the current log and `$ADEC_HOME/gate.json` when that file exists. The gate command only reads files. A person controls the switch in the consumer.

## Console plugin

`@staix/agent-decide/ui-plugin` is an `@staix/agent-console` plugin (Contract API 1, checked by its conformance suite) over `ADEC_HOME`. Panels: Models (providers with version, `fitted`/`stale` fits, held-out ECE, Brier and selective accuracy against the target as bars) and Shadow (decisions per question with abstentions and agreement, routes per policy with fallback and pin rates, a margin spark). The console inbox lists the newest 50 unlabelled decisions and routes with a one-step label form (option ids and outcome words, or route outcome words); the answer goes through the `adec shadow label` checks, and the outcome records the sha256 of the console's verified `meta.identity`, never the identity itself. Labelling needs `action.meta`; a read-only console node refuses it before the plugin is called. The panel uses `host.ui` only, with no inline CSS or scripts, and the plugin reads only content-free files: no state, instructions, option descriptions, endpoints or keys. Register it with `adec setup console --apply`.

## License

MIT, STAIx Inc.
