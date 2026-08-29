# Changelog

All notable changes to the Grok Claude Code plugin are recorded here.

Versions are plain semver and identical in `package.json`,
`plugins/grok/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`;
a test enforces that, and that this file names the version being shipped.

## 0.3.0 — 2026-08-29

- Grok execution now belongs to a detached persistent worker, so Claude/Bash/companion exit and SessionEnd do not end a confirmed job. Status, result and idempotent cancel operate only through durable `jobId` state.
- `--kill-after-ms` owns the existing hard deadline while `--wait-timeout-ms` bounds observation only. `result --wait` now matches the other CC plugins. `--timeout-ms` remains a warning-emitting compatibility alias until the next minor.
- README, command, setup and result-handling documentation now state the same schema-v2 lifecycle, snapshot and stop-gate contract; documentation tests reject Claude-Bash backgrounding and SessionEnd-cancellation drift.
- Schema-v2 JSON adds consistent lifecycle, worker/child ownership, wait-expiry and recovery fields without removing provider-specific failure, session, evidence or cost fields.

## 0.2.0 — 2026-08-16

This release is the result of an audit of two months of recorded usage: 41
surviving job records, 125 tool events and 40 session transcripts. Every entry
below names the SPEC item it comes from, and the evidence behind it is a thing
that actually happened rather than a hypothetical.

Read first if you are upgrading from 0.1.1:

- `--write` still means `--always-approve`. A narrower default was planned for
  this release and withdrawn after testing it (see "Permissions" under Changed).
- Failures now carry typed codes, and `quota_exhausted` / `auth_required` hold
  off further calls for 15 minutes.
- The stop-time review gate no longer blocks a stop when the review itself
  fails, and disables itself after two such runs.

### Added
- A run announces its job id before it starts: `Job: <id> (running)` on stdout,
  or on stderr when `--json` is in play so the envelope stays parseable. Claude
  Code moves a Bash call to the background after 120s and 17% of recorded jobs
  ran longer than that; the caller used to be left with no handle to poll.
  (SPEC G4)
- Every run now has a hard deadline (15 minutes by default; `--timeout-ms <ms>`
  on `task` / `review` / `adversarial-review`, `GROK_COMPANION_RUN_TIMEOUT_MS`,
  or the `runTimeoutMs` store config key). Expiry terminates the whole detached
  process group (SIGTERM, then SIGKILL) and classifies the run as `timeout`.
  Before this a wedged grok had no timeout at all. (SPEC G4)
- Orphan recovery: `status`, `result`, `cancel` and `task-resume-candidate`
  close out any `running` record whose worker pid is gone as
  `failed / worker_error (worker died, orphaned run)`. Records with no pid yet,
  a live pid, or an update in the last 15 seconds are left alone, so a run
  finishing in another process is never stolen from under it. (SPEC G4)
- `transfer` verifies its own import. After `grok import` it looks for the new
  session in `grok sessions list` up to three times over about three seconds
  (no model turn is spent) and reports `Failure: import_not_yet_readable
  (retryable: yes)` with exit 1 when it is still not listed, instead of handing
  back a session id that answers nothing — the README documented the empty
  first resume and left the retry to the human. The guidance says explicitly
  not to re-run the transfer, which would import the transcript twice.
  (SPEC GC7)
- `/grok:rescue` invoked with no arguments now forwards the most recent user
  message verbatim, and only asks (once, via `AskUserQuestion`) when there is
  none. Two recorded invocations rendered an empty "Raw user request:", after
  which Claude rebuilt the request itself and eventually bypassed the plugin —
  "work on this together with Grok" is an intent, not an argument list.
  (SPEC GC6)
- `setup` reports leftover 0.1-era job directories in the repository
  (`.grok-plugin-cc`, `.grok-plugin-codex`, `.opencode-plugin-cc`,
  `.opencode-plugin-codex`) as `legacyJobDirs`, says where job state actually
  lives now, and never deletes them. One such directory has been sitting in a
  checkout since July, and an ESLint run over another one broke a project's
  `npm run check`. (SPEC X10)
- The Stop hook now reports a still-running Grok job as a non-blocking hook
  payload (`systemMessage`) instead of a stderr line the model and the
  transcript never see — 348 recorded Stop records carry an empty hook content
  field, so the one signal that could have caught orphaned jobs was thrown into
  a channel nobody reads. It also stops early: a repository with no job store
  does nothing at all, and the gate state is answered from a one-byte
  `gate-enabled` marker beside the store rather than by parsing it (a store
  written before the marker existed falls back to its config and heals the
  marker, so an enabled gate cannot be lost). (SPEC X6)
- A stable entry point. The `SessionStart` hook exports `GROK_COMPANION_BIN`
  (absolute path to this session's `grok-companion.mjs`), and the rescue agent
  and runtime skill now require
  `${GROK_COMPANION_BIN:-${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs}`,
  forbidding version-numbered cache paths and `find | head -1` guessing —
  recorded calls hard-coded `.../grok/0.1.0/...` while 0.1.1 was installed,
  lost `GROK_COMPANION_DATA_DIR` with it, and produced a `No job found` dead
  end for a job that was on disk the whole time. Every surface now states which
  copy answered and where its jobs went: `--help` (version, directory, store),
  the job footer (`Runtime: grok-companion <version> · store <dir>`), and
  `setup --json` (`pluginVersion`, `companionPath`, `stateDir`). An installed
  copy that is not the newest one on disk warns on stderr and prints the path
  of the newer one. (SPEC 补充 3 / X5)
- `setup --self-test` now also drives one minimal review end to end: a
  synthetic one-line diff through the review prompt, `--json-schema`, the
  schema and `renderReviewOutput`, reporting the verdict, the finding count and
  whether the answer matched the schema at all. That chain had never run
  against the real CLI — all 41 recorded jobs were tasks and the tool histogram
  holds no review — while the README's first example was `/grok:review
  --background`. `--self-test` now costs two Grok turns, and the README's first
  example is the self-test followed by a `/grok:rescue` task. (SPEC 补充 2)
- `setup --self-test` spends a real Grok turn on a bounded read-only probe
  built from the exact flag set this runtime sends (`--prompt-file`,
  `--output-format json`, `--no-memory`, `--max-turns 1`, the read-only deny
  rules) and reports pass/fail, the flags sent, the argument the CLI objected
  to, the typed failure code and the stderr tail; a failing self-test makes
  `setup` exit non-zero. Run once on 2026-08-15 it would have surfaced the
  NotebookEdit incompatibility immediately instead of the user finding it,
  writing a memo and bypassing the plugin. Plain `setup` still spends no Grok
  turn. (SPEC 补充 1)
- `review` and `adversarial-review` accept `--threat-model <text>`: the
  operating environment findings are judged against, e.g. "single-user local
  application; no network exposure". Findings that depend on conditions the
  environment rules out come back with `in_model: false` (new optional schema
  key), render as `out-of-model, advisory`, and are documented as never being
  blockers — the result-handling skill forbids interrupting work in progress
  for one, which is the exact complaint the user made after a security finding
  stopped a passing test run. Unset, the reviewer is told the environment is
  unspecified rather than left to invent one. The adversarial prompt also drops
  attacker vocabulary for failure-mode wording, and no longer caps its findings
  list. (SPEC X3, X2 item 3)
- Read-only runs now say so in their rules: edits are denied and, in headless
  mode, no shell command is ever approved — `git diff`, `git show`, tests and
  builds all come back refused. Asked to re-check a specific commit, Grok noted
  that git was refused, reviewed the working tree instead, and gave a verdict
  anyway. The preamble tells it to name what is missing and stop instead. The
  review commands and the prompting skill say the matching thing: a review of
  anything the runtime does not collect must have its diff pasted into the
  prompt. (SPEC GC3)
- Review verdicts now carry evidence. `review` / `adversarial-review` report
  `resultComplete` and an `evidence` object (`turnsUsed`, `evidenceLevel`,
  `toolCallCount`), and a verdict produced in a single turn — no tool round
  trip, nothing inspected beyond the prompt — is marked `resultComplete: false`
  with the warning `verdict produced with 0 tool calls … treat as opinion, not
  review`. The review schema requires `evidence_checked`, both review prompts
  demand it, and the renderer prints it (or says an approval came with no
  evidence list). `toolCallCount` stays null until this runtime reads a
  streaming output format; `turnsUsed` is the proxy `--output-format json`
  offers. (SPEC X2)
- Every run this plugin starts now carries a headless delegation preamble,
  sent as `grok --rules` so the caller's prompt is not modified: ignore
  repository bootstrap instructions that load interactive skills or personas,
  do not narrate steps, only the final answer is output. Repository
  `AGENTS.md`/`CLAUDE.md` files tell every agent to load a persona skill first
  and headless Grok obeys — 57 of 128 recorded runs on the sibling runtime
  opened by reading one, which feeds both of the largest failure classes.
  `task --no-preamble` opts out. (SPEC X1)
- `task` now has a machine-readable output channel. `task --json` emits
  `finalText`, `structuredOutput` and `narration` alongside the existing
  `rawOutput`, splitting Grok's prose from the JSON object inside it (fenced
  block first, otherwise the last balanced top-level object, with string-aware
  scanning). All 41 recorded jobs stored `structuredOutput: null`, which is why
  29 of 89 companion calls ended in hand-built shell filters that became their
  own failure source. `task --json-schema <file|inline>` reuses the review
  path's schema plumbing, `task --expect-json` fails a run whose answer carries
  no object (new code `structured_output_missing`), and `result <id> --raw`
  prints Grok's output with no rendering and no footer. The split applies to
  `task` only: a review verdict may come from `--json-schema` alone, and an
  object with no `verdict` key is reported as "did not match the expected
  schema" rather than rendered as an empty verdict. (SPEC GC1)
- `--state-dir <path>` (and `GROK_COMPANION_STATE_DIR`) pin the runtime to one
  exact job store. This is the escape hatch the 2026-07-21 `No job found` dead
  end needed: the job was on disk, in a store the caller could not address. The
  subcommands that carry no prompt (`status`, `result`, `cancel`, `setup`,
  `task-resume-candidate`, `transfer`) accept it in any position, so
  `result <id> --state-dir <path>` works as written. `task`, `review` and
  `adversarial-review` read it in front of the subcommand or among their leading
  options only, and never look for it inside prompt text, so a prompt that
  merely mentions `--state-dir` keeps its words and its store. (SPEC G7)
- Job records carry the `stateDir` they were written to, so the store is
  recoverable from the record itself. (SPEC G7)
- `num_turns`, `total_cost_usd` and the `modelUsage` keys reported by grok are
  persisted on the job (`numTurns`, `costUsd`, `modelsUsed`) and shown by
  `/grok:status <id>` together with the stop reason and any failure code. All
  41 recorded jobs had `model: null`; this is the only way to know which model
  answered and what it cost. (SPEC G6)
- `task --max-turns <n>` is passed through to `grok --max-turns`. This runtime
  sets no default: every recorded turn-limit failure came from a caller-supplied
  limit of 1–4, never from the absence of one. (SPEC G6)
- Failures are classified into typed codes with a retryability flag and a next
  step (`scripts/lib/classify.mjs`): `quota_exhausted`, `auth_required`,
  `rate_limited`, `unsupported_cli_flag`, `max_turns_reached`,
  `cancelled_output`, `empty_output`, `timeout`, `network_error`,
  `worker_error`. The code, `retryable` and the guidance are stored on the job
  and on the payload, printed above the stderr block by `renderTaskFailure`,
  used instead of `failed (exit N)` in the job list, and emitted as `failure`
  in `task --json` / `review --json`. A 402 balance exhaustion is never
  retryable, and running out of credits is quota rather than an auth problem.
  Classification reads only process-level evidence (spawn error, stderr tail,
  grok's error payload, stop reason) — never Grok's own answer text. (SPEC G5)
- `task` accepts two verbatim prompt input modes, `--prompt-file <path>` and
  `--prompt-stdin`, neither of which passes through the argument tokenizer. The
  `grok-cli-runtime` skill and the rescue subagent now document the
  `--prompt-file` form as the only supported call shape. (SPEC G2 / M4)
- Every subcommand handles `--help` itself: it prints that subcommand's usage,
  exits 0, and neither creates a job record nor contacts Grok. Previously
  `--help` was undeclared, so `task --help` became the prompt text and grok
  answered `a value is required for '--single <PROMPT>'` after burning a job
  slot. (SPEC G2)
- CLI capability probe: `grok --help` is parsed once per process and cached per
  `grok --version` string in `<stateRoot>/cli-capabilities.json`. Optional flags
  the installed CLI does not declare are omitted silently instead of failing the
  run, and both the flag set actually sent (`grokFlags`) and anything dropped
  (`omittedFlags`) are recorded on the job. The headless invocation itself
  (`-p`, `--output-format`) is never dropped, and an unparsable help text
  disables filtering entirely. (SPEC G1-B)
- One exception to that silent omission: if the installed CLI declares no
  `--deny` (or alias), a read-only run now also raises the warning
  `read-only enforcement degraded: …` on the job record, on `--json` output and
  on stderr, instead of only recording `--deny` in `omittedFlags`. Such a run
  still withholds `--always-approve`, but its read-only guarantee would rest on
  grok's default approval behaviour rather than on a rule we asked for, so the
  caller is told. `/grok:status <id>` shows a job's warnings and the flags the
  installed CLI did not declare, so neither is visible only in `--json`.
  (SPEC G1-B, review finding F1)
- Test suite ported from the sibling `opencode-plugin-cc` repository: a root
  `package.json` with `npm test`, a fake Grok CLI fixture that reproduces the
  grok 1.0.3 command surface (including its `unsupported tool prefix` rejection),
  and unit/end-to-end coverage for `args`, `state`, `render`, `grokcli` and the
  `grok-companion` runtime. (SPEC 补充 1)
- Continuous integration: `.github/workflows/pull-request-ci.yml` runs
  `npm test`, `node --check` over every runtime script, and a `setup --json` on a
  machine with no Grok CLI (so the missing-CLI diagnostic is exercised too),
  across Ubuntu and macOS on Node 20 and 22. The release gate is no longer one
  developer's laptop. (SPEC X8)
- End-to-end coverage for the stop-time review gate hook itself, driven over
  stdin the way Claude Code drives it: an inconclusive auth probe runs the
  review instead of skipping it, a confirmed sign-out disables the gate without
  blocking the stop, a disabled gate costs no probe, and an unreadable job store
  degrades instead of surfacing a stack trace or a block. (SPEC 补充 1 / G3,
  review finding F2)

### Changed
- **Permissions: `--write` still means `--always-approve`, and now says so.**
  This release was going to narrow the write default to
  `--permission-mode acceptEdits` — edits, but no blanket approval of arbitrary
  Bash — on the plugin's most-used path. Testing it against grok 1.0.3 before
  shipping showed the rung does not exist headlessly: under `acceptEdits` (and
  under `dontAsk`) the run is cancelled at its first tool call, including a
  plain file write, so the repository is untouched and the answer is one
  sentence of intent classified as `cancelled_output`. Four runs, same prompt
  and same throwaway repository: `acceptEdits` cancelled at turn 1, `dontAsk`
  cancelled at turn 1, `--always-approve` ran the command and wrote the file,
  `auto` ran the command and wrote the file. So a write run approves tool
  execution, as in 0.1.1, and `--yolo` is the explicit spelling of that rather
  than an escalation. What is new: `--permission-mode <mode>` passes a grok mode
  through verbatim on a **write** run (`default`, `acceptEdits`, `auto`,
  `dontAsk`, `bypassPermissions`, `plan`), with a warning when it is one of the
  two modes measured to cancel headless runs; a `permissionMode` config key sets
  a default for write runs; a CLI that does not declare `--permission-mode`
  drops the requested mode with a warning rather than running with no approval
  mechanism; and every job records the rung it used, shown by
  `/grok:status <id>` as `Permissions:` — previously unknowable after the fact.
  A read-only run takes neither the flag nor the config default when the mode
  can execute tools — see "A read-only run can no longer carry a permission mode
  that lets Grok execute tools" under Fixed. (SPEC G11, B3 review finding F2,
  external review X2)
- `task --model` is validated against the model list the availability probe
  already cached: an unknown name fails in milliseconds with
  `Unknown model "X". Available: … Did you mean "Y"?`, before any job record or
  round trip. It never blocks on a missing cache — an empty list passes
  everything through — and never refuses this plugin's own alias targets or a
  name that prefixes a listed model (`grok-4.6` bills as `grok-4.6-build`). The
  README no longer hard-codes a default model (it said `grok-4.5`; the CLI
  reports `grok-4.6`) and points at `/grok:setup` for the live list, and it now
  states in one line that `--wait`/`--background` are Claude Code side
  execution controls. (SPEC G10)
- A failed run prints each piece of evidence once. The same 402 payload used to
  appear three times in one message — as `errorMessage`, as the fenced stderr
  tail and as "Partial output" — so a later block is now dropped when an
  earlier one already covers it (comparison ignores whitespace and JSON
  escaping), and an `{"type":"error"}` envelope is no longer reported as
  partial output, because it is not an answer. Stderr that adds real content is
  still shown. (SPEC GC5)
- Non-retryable account failures now hold off the next call. After
  `quota_exhausted` or `auth_required`, `task` / `review` refuse to run for 15
  minutes: they print the typed code, the guidance and when the failure
  happened in well under a second, without contacting Grok and without creating
  a job record — the recorded 402 was followed by the orchestrator dispatching
  more work to the same exhausted account. The hold is machine-wide (it is a
  property of the account, not of a checkout), and it is lifted by any
  successful run, by `/grok:setup`, or bypassed for one call with
  `--ignore-cooldown`. (SPEC GC5)
- An unknown subcommand now prints `Unknown subcommand '<x>'. Available: …` and
  exits 2 instead of printing the generic help and exiting 0, which is how a
  recorded `grok-companion doctor --json` call looked exactly like success. A
  bare invocation and `--help` still print usage and exit 0. And `task` refuses
  a positional list in which every argument looks like a flag
  (`task --frobnicate`) with `Did you mean 'task --help'?` rather than sending
  it to Grok as the prompt — no job record, no Grok turn. (SPEC GC4)
- The stop-time review gate is fail-open on infrastructure failure. Only an
  explicit `BLOCK:` verdict produces `decision: "block"`; no output, a non-zero
  exit, unparsable JSON, an unrecognised first line and a timeout are all
  `inconclusive`, reported on stderr with the typed failure code from G5, and
  let the stop through. Four of those five paths used to block the user's turn,
  and the gate runs the same read-only `task` path that was 100% broken for two
  days. Two consecutive inconclusive runs disable the gate (`stopReviewGate`
  set to false) with a note explaining how to re-enable it; any run that
  reaches a verdict resets that counter, and every config write is isolated so
  the hook can never throw. The gate's own timeout dropped from 15 minutes —
  exactly the hook budget in `hooks.json`, so its timeout message could never
  be delivered — to 5 minutes, with the run given a slightly shorter deadline
  so it answers with a typed failure instead. The escape-hatch text no longer
  tells the user to run `/grok:review --wait`, which is a Claude Code side
  flag. (SPEC G9)
- `task --resume-last` and the `task-resume-candidate` helper now share one
  resolver (`resolveResumeCandidate`), so the thread the user approved in the
  rescue prompt is the thread that gets continued. The run used to take the
  newest job carrying any session id — any kind, any status, any age — while
  the helper required a completed task from this Claude session. The helper now
  also reports `ageMs`, `ageLabel`, `stale` and `fromCurrentSession`, and the
  rescue command shows the age and preview in its "Continue current Grok
  thread" option (a 33-day-old thread was once offered as "Recommended" with
  nothing but the preview `<task>`). Age stays advisory unless the
  `resumeMaxAgeMs` config key is set; there is no default limit. (SPEC G8)
- The rescue forwarder is no longer told to return nothing when the call fails.
  That rule cost 9 of 28 rescue handoffs their answer — several while the job
  had already completed — and subagents violated it anyway to stay useful. The
  agent and runtime skill now split the rule along "no independent analysis"
  (still forbidden: repo inspection, retries, self-authored answers) versus
  "retrieval of your own job" (allowed and required): return the companion's
  stdout verbatim, or, when there is none, one
  `GROK_RESCUE_FAILED: <reason> | job=<id> | log=<path>` line, backed by at most
  three `status` calls and one `result` call. (SPEC X4)
- Job previews are built by `describePrompt()`, which skips tag, fence and rule
  lines and returns real content (the prompting skill mandates XML-tagged
  prompts, so 9 of 41 recorded jobs previewed as the literal `<task>`). It
  falls back to the old first-line behaviour and can never throw. (SPEC G7)
- Pruning past the 50-job cap now reports the evicted ids on stderr instead of
  deleting payload, prompt and log in silence. (SPEC G7)
- A job is `completed` only when Grok actually finished and said something:
  exit 0, no spawn error, no error payload, a non-empty final answer, and a
  stop reason outside the known-bad set (`max_turns`, `cancelled`). Empty
  answers and turn-limited runs used to be stored as `completed` with exit 0,
  so the stop gate, the rescue subagent and `/grok:result` all treated "no
  answer" as success. The check is a blacklist on purpose — requiring
  `end_turn` would turn any future stop reason into a false failure. The two
  new negatives classify as `empty_output` and `max_turns_reached`. (SPEC G6,
  X2)
- The prompt now reaches grok as `--prompt-file <jobsDir>/<jobId>.prompt.md`
  instead of as an argv element, so multi-line, quoted and XML-tagged prompts
  arrive byte for byte. On a CLI that does not declare `--prompt-file` the
  inline form is still used (and the omission is recorded on the job); in that
  fallback a prompt starting with `-` is passed as `--single=<prompt>` so clap
  cannot mistake it for a flag. Prompt files are pruned with their job. (SPEC
  G2 / M4)
- The job store is no longer located via `CLAUDE_PLUGIN_DATA`. That name holds
  whichever plugin exported it last in a shared Bash context, which is how a
  live Grok job once answered `No job found`. The runtime now uses only its own
  `GROK_COMPANION_DATA_DIR` (exported by this plugin's SessionStart hook) and
  otherwise a stable `~/.local/state/grok-plugin-cc/state`; the
  `os.tmpdir()` fallback is gone. `state.json` records `owner`, and a store
  belonging to another plugin is refused instead of written into. (SPEC M1)
- Job ids are namespaced (`grok-task-…`, `grok-review-…`, `grok-adv-…`), and
  `status` / `result` / `cancel` now answer a missing id with the store they
  searched, its job count, the most recent ids, and a note when the id lacks the
  `grok-` prefix. (SPEC M1 / GC2)
- A missing id is also looked for in the other job stores on the machine —
  `~/.claude/plugins/data/*/state/*` and `~/.local/state/*/state/*` — and the
  store that actually holds it is named, with `Re-run with --state-dir <store>`
  when it is one of ours and "ask that plugin's companion" when it is not. The
  2026-07-21 dead end searched an empty store while the job sat on disk in
  another one. When the id is in none of them, the number of stores scanned is
  reported rather than left silent. (SPEC G7)
- A job store owned by another plugin is refused with a diagnostic instead of a
  Node stack trace, and the guidance names the mechanism that actually selected
  that store — `--state-dir`, `GROK_COMPANION_STATE_DIR` or
  `GROK_COMPANION_DATA_DIR` — together with the store the caller gets back by
  undoing it. Pointing `--state-dir` at a sibling plugin's store is the expected
  next move after a not-found diagnostic suggests one, and it used to exit 1
  with empty stdout, a stack trace, and advice about a variable the caller had
  never set. `setup --json` keeps its envelope in that case and reports
  `stateStoreError` with `ok: false`. (SPEC G7)
- Grok availability is now a three-state probe (`auth: yes | no | unknown`)
  instead of a boolean. Only a failed probe carrying an unambiguous credential
  marker counts as signed out; timeouts, spawn failures and unrecognised
  wording are `unknown` and the run proceeds with a warning attached to the job
  and to `--json` output. The probe result is cached per CLI version for 10
  minutes, so a 30s blocking network round trip no longer sits in front of every
  task and review; its timeout dropped to 8s. `setup` always re-probes.
  `setup --json` gains `auth` and `models`, keeps `authenticated` as
  `auth === "yes"`, and now reports `ok: true` for an inconclusive probe with
  guidance explaining it. (SPEC G3)

### Fixed
- Read-only runs no longer send `--deny NotebookEdit`. grok 1.0.3 rejects that
  rule with `unsupported tool prefix`, so the `task` default, `/grok:review`,
  `/grok:adversarial-review` and the stop-time review gate failed instantly on
  every invocation. (SPEC G1-A)
- A job store with **no** `owner` field is no longer adopted just because it is
  silent. The field only arrived in this release, so most stores on a machine
  that has been running this family of companions carry none (40 of 51 on the
  machine this was found on, including every store under `codex-inline` and
  `opencode-inline`). An ownerless store is treated as ours only when it sits
  under a root this plugin writes to; anywhere else it is refused with the same
  diagnostic a foreign store gets, and `No job found` no longer prints
  `Re-run with --state-dir <store>` for it — it says the store is unclaimed and
  names the plugin directory it sits under. Following the old hint restamped the
  store as `grok-plugin-cc`, dropped top-level keys this runtime does not know,
  failed the other plugin's `running` jobs as `worker_error`, and past the
  50-job cap deleted its payload, prompt and log files, all at exit 0.
  (external review X1)
- The job store survives two companions writing it at once. `state.json` and
  each job payload are now written to a temp file and renamed into place instead
  of being truncated and rewritten, a `state.json` that exists but does not parse
  is retried and then refused (`unreadable_state_store`) instead of being read as
  an empty store, and a save merges the document on disk rather than replacing
  it. Before this, a reader landing between another process's truncate and write
  saw zero jobs, and the next save deleted the payload, prompt and log of every
  job it believed had been evicted. Background jobs, `status --wait`, the Stop
  and SessionStart hooks and orphan reconciliation all write, so more than one
  writer per store is ordinary. (external review X4)
- `task --yolo` and `task --always-approve` now mean what every document says
  they mean: a write run. A run was read-only unless `--write` appeared, and the
  approval flag was gated on the run not being read-only, so `--yolo` on its own
  produced a run that carried the read-only deny set and the read-only preamble
  ("no shell command can be approved"), no approval flag and no warning — it
  could do nothing and came back as `cancelled_output`. `--read-only` still wins
  when both are given, and now says so in the run's warnings instead of
  resolving the contradiction silently. (external review X3)
- A read-only run can no longer carry a permission mode that lets Grok execute
  tools. `--permission-mode auto` (measured running commands and writing files
  on grok 1.0.3), `bypassPermissions` and `default` are refused on a read-only
  `task` before any job record or round trip, and dropped with a warning by the
  argv builder for any other caller; `plan` and the modes that merely cancel are
  unaffected. The `permissionMode` config default now applies to write runs
  only — it used to escalate every read-only task in a repository where someone
  had set a default for their write runs. The deny rules cover Write, Edit and
  MultiEdit and have never covered Bash, so a run labelled `read-only (auto)`
  could modify or delete the checkout through the shell while the read-only
  preamble told Grok the opposite. (external review X2)
- A review that comes back without a machine-readable verdict no longer reports
  `resultComplete: true`. `--expect-json` was the only thing that set the
  structured-output requirement, and `review` / `adversarial-review` never set
  it, so a CLI that ignored `--json-schema` produced exit 0, `ok: true`,
  `resultComplete: true` and `review: null` — the rendered view said the answer
  did not match the schema while the envelope a programmatic caller reads said
  the review was complete. Both sides now use one predicate ("an object with a
  non-empty verdict"), and the run carries a warning saying the answer is prose
  to read rather than a result to act on. The exit code and `ok` are unchanged:
  making this a typed failure is a separate contract decision. (external review
  X5)
- `status --wait` now reaps a worker that dies during the wait. Orphan
  reconciliation ran once, before the polling loop, and the loop only re-read the
  same record — so a child that was alive at the first check and died a second
  later kept the caller polling for the full 15-minute default and then reported
  the job as still running, in the one command whose whole purpose is waiting for
  it to end. (external review X6)

- Refusing an unclaimed job store now says how to claim one you know is yours.
  This plugin's own pre-0.2.0 stores carry no owner field either, and read from
  a shell where the SessionStart hook never exported the data dir they sit
  outside this runtime's roots — so the fix above refuses them too, and the
  diagnostic stopped at "point it at a grok-plugin-cc store". It now names both
  deliberate routes: add `"owner": "grok-plugin-cc"` to the store's state.json,
  or re-run with `GROK_COMPANION_DATA_DIR=<the directory above its state/>`.
  Nothing is adopted automatically; the caller is the only one who can know
  whose an ownerless store is.
- A flag grok itself rejects is classified as `unsupported_cli_flag` even when
  grok phrases it in its own words. The classifier knew clap's wording
  (`unexpected argument`, `a value is required for`) but not grok's own
  validation errors, which arrive as an error payload on a zero exit —
  `{"type":"error","message":"invalid --reasoning-effort value"}` came back as
  `worker_error` with "check the stderr below" instead of "plugin and CLI
  versions disagree, run /grok:setup". (external review X7)

- A review whose findings are *all* out of the operating model you described
  says so on the verdict line — `Verdict: NEEDS ATTENTION (advisory: every
  finding is out of the operating model you described)` — instead of printing a
  bare blocking verdict and explaining four lines later that nothing in it is a
  reason to stop. The verdict itself is untouched: the renderer reports what
  Grok said and qualifies it, and never invents a verdict Grok did not give.
  (external review X8)

- `task --resume-last` says when it skips a newer Grok thread. A run that ended
  in `max_turns_reached`, `empty_output` or `cancelled_output` keeps its session
  id and counted as completed in 0.1.1, so it was the thread this flag
  continued; it is correctly skipped now, but the run then picked up an older
  thread without a word, and "continue where we left off" silently became a
  different conversation. The notice names the skipped job, why it was skipped,
  how old it is, and which thread was continued instead. Which thread is
  resumable has not changed. Under `--json` this line and the two existing
  resume notices now go to stderr, so the envelope stays parseable.
  (external review X9)

- `setup --self-test` prints the warnings its probes raised instead of dropping
  them under a `PASS` line. On a grok build that does not declare `--deny` the
  probe runs with no explicit tool denial at all, records
  `read-only enforcement degraded` in `selfTest.warnings`, and used to report a
  bare `Self-test: PASS` — the one line a human reads to decide the plugin is
  ready. The review leg now reports its warnings too; it builds its argv through
  the same read-only path. Whether the probe passes is unchanged.
  (external review X10)

## 0.1.1 — 2026-07-11

Initial public release (the plugin has never shipped a 0.1.0; `0.1.1` is the
first and only pre-0.2.0 version, though a 0.1.0 cache directory appears in some
orchestration transcripts). Reconstructed here from the repository history,
which had no CHANGELOG at the time.

- `/grok:review` and `/grok:adversarial-review`: read-only Grok reviews of local
  git changes (working tree, or a branch diff with `--base <ref>`), with the
  diff collected locally and the answer constrained by
  `schemas/review-output.schema.json`.
- `/grok:rescue` and the `grok:grok-rescue` subagent: delegate a task to Grok
  through one `grok-companion.mjs task` call.
- `/grok:status`, `/grok:result`, `/grok:cancel`: per-repository job control,
  including the Grok session id so any run can be reopened with
  `grok --resume <session-id>`.
- `/grok:transfer`: import the current Claude Code transcript into Grok via
  `grok import`.
- `/grok:setup`: readiness check and the toggle for the optional stop-time
  review gate.
- `scripts/grok-companion.mjs` on top of the Grok CLI's headless mode
  (`grok -p … --output-format json`), with a `SessionStart`/`SessionEnd`
  lifecycle hook and an opt-in `Stop` review gate.
