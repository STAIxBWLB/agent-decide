# Changelog

## [Unreleased]

## [0.5.2] - 2026-12-26

- `adec shadow report` and the console now show how many labelled choices contribute to agreement. The library, JSON and MCP reports also separate option labels from other outcomes and count comparisons with a current choice, Korean tags and ambiguous labels (#88).
- `adec eval compare --fallback-to-a` adds a descriptive summary of gains, losses and coverage when B keeps A's choice on abstention. The library option is `fallbackToA: true`. The original comparison and paired tests are unchanged (#89).

## [0.5.1] - 2026-12-26

- `adec providers --check` sends one fixed synthetic question to every configured provider and reports the latency or the cause of the failure. It writes no shadow row and exits 1 when a provider fails (#81).
- `adec shadow report` says when a provider last answered and last failed, per question and per routing policy, so an old failure no longer looks like a current one. The JSON report, the MCP tool and the console plugin carry `lastAnsweredAt` and `lastFailure` (#81).
- Decision and route rows with reason `http` record `httpCause`: `no_response`, `status_<code>` or `body_failed`. It stays in the local shadow log: the v1 export and the answers of `ask`, `route` and `serve` are unchanged (#81).
- A `logits` provider accepts `prefill: true`, for a model that reasons before it answers. The request then ends with a started answer that the server continues, so the first token is the option label. Without the field the request is unchanged, and the "no option label" error names it. adec 0.5.0 and older refuse a config file with this field, so update every running adec first (#83).
- `adec route` shows the provider's error in its text output, as `adec ask` does. Before, only `--json` carried it (#83).
- The console's metric bars use the calibration fit that the Models rows show. Before, a newer fit that no longer applied could replace it, and fits of removed providers stayed in the bars (#83).

## [0.5.0] - 2026-12-25

- Require Bun 1.5.0 or later. On an older Bun, `adec` prints the requirement and exits 1 (#70).
- GitHub releases carry compiled `adec` executables with SHA-256 checksums for macOS arm64 and Linux x64. They need no Bun, and `adec setup` registers the executable itself. `adec setup console` works only from the npm package; the compiled executable refuses it and still runs `--undo` (#72).
- Add `adec --version` (#72).
- `adec setup --apply` suggests an undo only for the targets it changed. For an unchanged or refused target, the undo would remove an earlier registration. The apply and undo commands that setup suggests include `--root <dir>` when they need it (#72).
- `adec setup opencode` writes a local server entry that OpenCode loads. OpenCode ignored the earlier form; run `adec setup opencode --apply` again to replace it (#77).
- `adec setup` registers the correct path when adec is installed under a directory with a space or non-ASCII characters. Run `--apply` again for the hosts you set up from such a directory (#77).

## [0.4.0] - 2026-12-10

- Report adapter SHA-256 provenance in `adec models`. Calibration fits become stale when the configured weights or adapter hash differs from the recorded value.
  - On upgrade, providers that already set `sha256` lose their existing calibration because earlier fits contain no weights hash. Refit with `adec calibrate --confirm`. Until then, `adec ask`, MCP and `adec serve` run without calibration for those providers, so a question whose fit always abstained (`minMargin: null`) can answer again.
  - On downgrade, an older adec sharing the same `ADEC_HOME` skips fit records with either hash and refuses `adapterSha256` in `config.json`. Remove that field before using the older adec and refit with that version.

## [0.3.1] - 2026-12-06

- Add shadow-only account placement with repository allowlists, on-prem and quota rules, pace scoring, and limit-hit reporting (#60).

## [0.3.0] - 2026-12-06

- Count invalid rows in shadow export trailers, clarify route-outcome field formats in errors, and accept an optional v1 schema marker (#57).

- Add resumable JSONL shadow export with PII flags and offline route-outcome evaluation and calibration (#55).

- Pin `@staix/agent-hosts` to 0.7.0.

- Pin `@staix/cli-output` to 0.1.6 (fixture cases for Indic conjuncts and Lam-Alef width; TypeScript behaviour unchanged).

## [0.2.0] - 2026-12-05

- Show observed route outcome shares even below the gate label minimum, and return 422 when a sensitive proxy request passes the on-prem fence but has no eligible route.

- Add the opt-in loopback chat completions proxy (#20), with policy-bound upstreams, streamed responses, an on-prem fence, and content-free route outcomes.

- Add the read-only shadow gate (#47) for threshold checks and comparisons with consumer behaviour across CLI, library, MCP and console.

- Shadow rows (#47 AC1) can record the consumer's current option and tags for decisions, and current alias and effort for routes.

## [0.1.0] - 2026-12-03

First release.

- MCP (#39): `adec mcp --listen <socket>` supports shared Unix socket sessions with independent homes and optional idle exit. `adec manifest --json` describes the shared server and its tools to agent-suite. Library: `adecHome(env)` and `loadConfig(home)` now require explicit arguments, replacing the implicit `process.env` and default-home arguments. MCP session home resolution falls back to `os.homedir()` only when both `ADEC_HOME` and `HOME` are unset or empty.
- MCP: `@staix/mcp-stdio` 1.2.1 (exact pin, was 0.4.0). An unknown `adec_ask` or `adec_route` argument is still refused with -32602, and the message now also lists the fields accepted at that level (for example `constraints: unknown argument: extra; allowed: contextTokens, pii, private, explicit, current`). Field names only, never values.
- Pin `@staix/cli-output` to 0.1.5. Terminal output strips a stray escape and the full character that follows it, including astral characters. Check the published wrapping, width, text and report fixtures.
- Setup dependency: pin `@staix/agent-hosts` to 0.6.0. Setup preview and apply report `suite-managed` for entries owned by asuite. When an adec receipt exists, undo refuses entries owned by asuite, a relative suite home override, and unreadable suite receipts, including symlinks. Kimi setup reads `KIMI_CODE_HOME` literally, with an empty value falling back to the default directory.
- Setup (#19 T3): `adec setup <host|all|console> [--apply|--undo] [--root <dir>] [--json]` registers `adec mcp` with claude, codex, kimi, pi, qwen, jcode, opencode, gemini and agy through `@staix/agent-hosts` 0.3.0 (exact pin, imported only by `src/setup.ts`), and writes the agent-console manifest `$AGENTHUB_HOME/console/plugins/adec.json` with the plugin's sha256. Preview by default; receipts in `$ADEC_HOME/setup`; undo refuses an entry edited since apply. New `setup` help group and public `setup`. Other commands' output and exit codes are unchanged.
- Console plugin (#19 T2): `@staix/agent-decide/ui-plugin` for `@staix/agent-console` Contract API 1 (conformance from `@staix/agent-console` 0.2.0, an exact-pinned devDependency; no runtime dependency). Models and Shadow panels on `ui.table`, `ui.bars`, `ui.spark`, `ui.row` and `ui.detail`; an inbox of unlabelled records with a label `VerbForm`, written through the `adec shadow label` checks with an optional `identitySha256` on the outcome record. `scripts/check-boundary.ts` refuses imports, style, HTML strings, eval, fetch and URLs in `src/ui/*.js`. CLI output and exit codes are unchanged.
- Route pins and loopback labels (#19 T1): pins are keyed by `sha256(policyId + "\0" + turnId)`, so raw turn ids are no longer held even in memory. Opt-in persistence with `adec serve --persist-pins` or `persistRoutePins: true` in `config.json`: SIGHUP, SIGINT and SIGTERM write `$ADEC_HOME/runtime/route-pins.json` atomically (mode 0600, at most 10,000 entries and 1 MiB) and the next start reloads unexpired pins, re-checked against the current policy (`pin_broken` when the candidate is gone). The 30-minute sliding expiry is unchanged. New `POST /v1/shadow/label` (`{ id, label }`) uses the `adec shadow label` checks and the server's Origin and Host guards. `ServerHandle` gains `checkpoint()`. `--json` output and exit codes are unchanged.
- Errors (#29): a usage error that knows its fix prints it as its own line, `→ adec providers` (`->` under ASCII), instead of `see adec providers` inside the message. This covers no provider selected and a policy naming an unknown provider. `UsageError` gains an optional `next`; the library message text is unchanged. Exit codes are unchanged.
- Human reports (#14 part 2, T3/T4): every command's human output follows the layout grammar through `@staix/cli-output` `Report` (header, `▸` sections, key/value rows, capped tables, markers). `ask` and `route` lead with `✓`/`⚠`, list probabilities by option id and end with a copyable `adec shadow label <id> ...` next step. `eval` and `score` share one report: abstentions as rows, not JSON; slices as a table. `calibrate` shows a held-out METRIC/RAW/CALIBRATED table, a `⚠` when no margin reaches the target and, in preview, the full command plus `--confirm`. `providers` is a table with the `active` marker and middle-shortened endpoints. `models` shows `✓ fitted`/`⚠ stale` with relative times. `shadow label` prints `✓ labelled ...`. `shadow report` uses tables with counts as words and an empty-state hint. The `adec serve` startup line now carries the version and pid, is never wrapped, and a refused reload is logged as `adec: warning: ...`. Goldens for every family (color off at 80 columns), color on per family, `LANG=C` and conformance over every command run in the tests. `--json` bytes and exit codes are unchanged.
- Help and usage errors (#14 part 1, T1/T2/T4 lint): `adec help` groups commands (decide, evaluate, shadow log, registry, servers) as aligned `name  summary` rows within 80 columns; summaries are short imperative phrases and exit codes, endpoints and caveats moved to the long help. `adec help <command>`, `adec <command> --help` and `-h` print usage, description, one line per flag, examples and details. These now exit 0 (`--help`/`-h` after a command used to exit 2). Usage notation is `<required>`, `[optional]`, `a|b`. A usage error prints the message, then `Usage: ...` and `Run 'adec help <command>' for details.` on their own lines; `expected 0 argument(s)` is now `takes no arguments, got N`. `--color` and `--help`/`-h` are global options parsed with the command's options, so an option value such as `--state --color=never` is no longer taken as the flag. A lint over `src/commands-table.ts` and a README drift check run in the tests. `--json` output, other exit codes and report text are unchanged.
- MCP (#13): `adec mcp` runs on `@staix/mcp-stdio` 0.4.0 (exact pin); the local JSON-RPC loop is gone. Limits keep the 1 MiB frame, strings bounded by the frame only and unbounded results. Accepted protocol changes (package `fixtures/v1/DIVERGENCES.md`): `agent-decide-unknown-tool` (unknown tool error is "Invalid tool name or arguments"), `agent-decide-lenient-init` (strict `initialize`, invalid params refused with -32602), `agent-decide-overflow` (frame error says "1024 KiB"), `agent-decide-list-meta` (`tools/list` with unknown `_meta` lists the tools with closed nested schemas), `agent-decide-ask-object` and `agent-decide-route-object` (an unknown nested or top-level argument is refused with -32602 naming the field, before the handler, instead of an isError usage result). The core also accepts the 2025-11-25 and 2026-07-28 protocol versions.
- CLI output (#10): human output follows CLI output standard v1 through `@staix/cli-output` 0.1.3 (exact pin, the first runtime dependency; `src/output.ts` is the only importer). New global `--color=auto|always|never` with `NO_COLOR`, `FORCE_COLOR`, `CLICOLOR_FORCE`, `CLICOLOR` and TTY decided per stream. Errors keep `adec: <message>` on a pipe and gain the `✗` marker (ASCII `x` when the locale is not UTF-8) on a TTY. `adec help` lists commands as two aligned columns within 80 columns; `adec help <command>` shows its usage. Human text is wrapped to the terminal width (pipes only when `COLUMNS` is set). Unchanged: `--json` output (never colored or wrapped), streams and exit codes (0, 1, 2, 3); `adec help <unknown>` is now a usage error (exit 2).
- Predict and score (#9 AC1, AC2): `predict` replays an unlabelled set into label-free per-row records (`stateSha256`, `rowSha256ByOption`, `run`), `score` joins them to `{ id, label }` rows by id and prints the eval report, with `--rows-out` in the eval row format; public `predict` and `score`. `eval` output is unchanged.
- Bun (#11): CI, `engines.bun` and the `bin/adec.js` runtime floor now require Bun 1.4.4 (was 1.4.2), which fixes a PTY spawn hang under concurrent load (oven-sh/bun#45300).
- Eval (#6): exclusive content-free per-row JSONL output, validated row ids and tags with slice metrics, wording-flip agreement, paired comparison with exact McNemar and explicitly seeded deterministic bootstrap, public `compareRows`; configured decider version in decisions, routes, shadow records and eval reports.

- D2 (#4): `serve` (loopback HTTP: `/v1/systemone` with the adec extension, `/v1/route`, `/v1/health`; Origin, Host, type and size guards; SIGHUP reload), model routing with policy files, hard rules, in-memory pins and fallback (`route`), temperature and margin-threshold calibration with preview and `--confirm` (`calibrate`), applied by `ask`, the server and MCP; provider `version` and `sha256` with the `models` registry view; stdio MCP (`mcp`); route records and outcome words in the shadow log. `shadow report --json` now returns `{ questions, policies }`.
- D1 (#2): choice-question contract (2 to 26 options), `systemone` and `logits` providers, client-computed margin and abstention with closed reasons, PII refusal for off-prem providers before any request, content-free shadow log with outcome labels and report, offline `eval` (accuracy, coverage, macro-F1, ECE, Brier, latency), CLI `ask`, `eval`, `shadow label`, `shadow report`, `providers`.
