# Grok plugin for Claude Code

<!-- archived-notice -->
> [!WARNING]
> **Archived on 2026-10-05 and no longer maintained.** The successor is **[Turnweft](https://github.com/handong66/turnweft)**: one runtime that lets Claude Code and Codex hand work to Grok, OpenCode, agy, Droid and Dim in your real project, with sessions you can resume later.
>
> Turnweft is not yet a full replacement. It is an alpha release that runs on macOS only, and it does not include this plugin's `/grok:*` slash commands, the stop-time review gate, or session transfer. If you still need this plugin, the last version here keeps working as it is, but it will get no further fixes.
>
> **已于 2026-10-05 归档，不再维护。** 后继项目是 **[Turnweft](https://github.com/handong66/turnweft)**：用一个运行时让 Claude Code 和 Codex 把任务交给 Grok、OpenCode、agy、Droid 和 Dim，在真实项目里执行，会话以后还能接着用。
>
> Turnweft 目前还不能完全替代本插件：它是 alpha 版本，只支持 macOS，也没有本插件的 `/grok:*` 斜杠命令、回合结束前的审查关卡和会话转交。如果仍需要本插件，可以继续使用这里的最后一个版本，但不会再有修复。

<details>
<summary>Move to Turnweft · 迁移到 Turnweft (Claude Code)</summary>

Remove this plugin · 卸载本插件:

```
/plugin uninstall grok@grok-plugin-cc
/plugin marketplace remove grok-plugin-cc
```

Install Turnweft (Node.js 22.13+) · 安装 Turnweft（需要 Node.js 22.13 或更高版本）:

```bash
npm install -g turnweft
claude plugin marketplace add handong66/turnweft
claude plugin install turnweft@turnweft
```

Then start a new conversation and ask in plain language, for example "Ask Grok to review my last commit. Read only." See the [Turnweft README](https://github.com/handong66/turnweft#readme) for details.

然后新开一个对话，直接用自然语言提出要求，例如"让 Grok 只读审查我最近一次提交"。详见 [Turnweft 中文说明](https://github.com/handong66/turnweft/blob/main/README.zh-CN.md)。

</details>

Use Grok from inside Claude Code for code reviews or to delegate tasks to Grok.

This plugin is for Claude Code users who want an easy way to start using Grok from the workflow
they already have. It mirrors the command surface of OpenAI's
[Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc), rebuilt on top of the
Grok CLI's native headless mode.

Project write-up: [han-dong.link/en/work/grok-plugin-cc](https://han-dong.link/en/work/grok-plugin-cc)

## What You Get

- `/grok:review` for a normal read-only Grok review
- `/grok:adversarial-review` for a steerable challenge review
- `/grok:rescue`, `/grok:transfer`, `/grok:status`, `/grok:result`, and `/grok:cancel` to delegate work, hand off sessions, and manage background jobs
- the `grok:grok-rescue` subagent, used proactively when Claude wants a second pass from Grok
- an optional stop-time review gate that has Grok check Claude's work before a turn ends
- `/grok:setup --self-test`, which proves the whole path end to end before you depend on it

## Requirements

- **Grok CLI** installed (the `grok` binary on PATH) and signed in via `grok login` with your grok.com or xAI account. Usage counts against your Grok limits.
- **Node.js 20 or later** (the runtime and its test suite are checked on Node 20 and 22)

## Install

Add the marketplace in Claude Code:

```bash
/plugin marketplace add handong66/grok-plugin-cc
```

or from a local checkout:

```bash
/plugin marketplace add /path/to/grok-plugin-cc
```

Install the plugin:

```bash
/plugin install grok@grok-plugin-cc
```

Reload plugins:

```bash
/reload-plugins
```

Then run:

```bash
/grok:setup
```

`/grok:setup` tells you whether the Grok CLI is installed and signed in. If Grok is installed but
not logged in yet, run:

```bash
!grok login
```

After install, you should see:

- the slash commands listed below
- the `grok:grok-rescue` subagent in `/agents`

To confirm the whole path works before you rely on it — one bounded read-only turn plus one
minimal review, using the exact flags this plugin sends:

```bash
/grok:setup --self-test
```

Then a first real run:

```bash
/grok:rescue investigate why the tests started failing
/grok:status
/grok:result
```

## Usage

### `/grok:review`

Runs a Grok review of your current work: uncommitted working-tree changes by default, or a branch
diff with `--base <ref>`. The diff is collected locally and sent to Grok with a strict
JSON-schema-constrained review contract; findings come back ordered by severity with file, line
range, confidence, and a concrete recommendation.

```bash
/grok:review
/grok:review --base main
/grok:review --background
```

The review runs Grok read-only (`--deny` rules on all edit tools). It supports `--wait` and
`--background`. It is not steerable; use `/grok:adversarial-review` for focus text.

> [!NOTE]
> `--background` is a companion feature: it submits a detached persistent worker and returns a
> `jobId`. `--kill-after-ms` is the provider hard budget; `--wait-timeout-ms` only bounds the
> caller's observation and never cancels the job. The deprecated `--timeout-ms` alias is removed
> in the next minor release.

> [!NOTE]
> Reviews of multi-file changes can take a while. Running in the background is generally
> recommended; check progress with `/grok:status`.

### `/grok:adversarial-review`

A **steerable** challenge review that questions the chosen implementation and design, not just the
code details. Same target selection as `/grok:review` (including `--base <ref>`), plus free-form
focus text after the flags.

```bash
/grok:adversarial-review
/grok:adversarial-review --base main challenge whether this caching design is right
/grok:adversarial-review --background look for race conditions
```

### `/grok:rescue`

Hands a task to Grok through the `grok:grok-rescue` subagent: investigate a bug, try a fix,
continue a previous Grok thread, or take a faster pass with a smaller model.

```bash
/grok:rescue investigate why the tests started failing
/grok:rescue fix the failing test with the smallest safe patch
/grok:rescue --resume apply the top fix from the last run
/grok:rescue --model fast investigate the flaky integration test
/grok:rescue --background investigate the regression
```

Notes:

- if you do not pass `--model` or `--effort`, Grok uses its own defaults; run `/grok:setup` to see
  the default model and the full list your account can use, as the CLI reports them
- `--model` is checked against that list before a run starts, so a typo fails immediately with the
  available names instead of after a round trip
- `fast` and `composer` map to `grok-composer-2.5-fast`
- `--effort` passes through to `grok --reasoning-effort`
- rescue runs are write-capable by default, at `--always-approve`: Grok may change files and run
  commands. Say "read-only" if you only want diagnosis — that is the default for anything except an
  explicit fix request, and it denies the edit tools outright
- a narrower rung was tried and does not exist headlessly: under
  `--permission-mode acceptEdits` (or `dontAsk`) grok 1.0.3 cancels the run at its first tool call,
  including a plain file write, so nothing gets done and the answer is one sentence of intent. You
  can still name a mode with `--permission-mode <m>` on a write run; `auto` is the one verified to
  execute tools, which is also why `auto`, `bypassPermissions` and `default` are refused on a
  read-only run
- every job records which permission level it ran at; `/grok:status <id>` shows it
- follow-up rescue requests can continue the latest Grok session in the repo (`--resume`),
  because every job records its Grok session ID

You can also just ask for a task to be delegated:

```text
Ask Grok to redesign the database connection to be more resilient.
```

### `/grok:transfer`

Imports the current Claude Code session transcript into Grok via `grok import` and prints a
`grok --resume <session-id>` command so you can continue the conversation inside Grok.

```bash
/grok:transfer
/grok:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
```

The plugin's `SessionStart` hook supplies the current transcript path automatically; `--source` is
a manual override. The source must live under `~/.claude/projects`.

### `/grok:status`, `/grok:result`, `/grok:cancel`

Background job control for this repository:

```bash
/grok:status              # list running and recent jobs
/grok:status grok-task-abc123  # job detail, including recent log activity
/grok:status grok-task-abc123 --wait --wait-timeout-ms 900000 --json
/grok:result              # stored output of the latest finished job
/grok:result grok-task-abc123 --wait --json
/grok:cancel              # cancel the latest running job
/grok:cancel grok-task-abc123 --json
```

`/grok:result` includes the Grok session ID so you can reopen the run directly in Grok with
`grok --resume <session-id>`.

Scripts and agents must use `--json`. A single-job response uses schema v2 and includes top-level
`jobId`, a `job` object with `provider`, `kind`, `status`, `terminal`, `resultComplete`,
worker/provider PIDs and execution deadline, a `wait` object, `warnings[]`, and
`nextAction.status/result/cancel`. `status --wait` observation expiry exits 0; `result --wait`
observation expiry exits 1, and neither cancels the job. Cancellation is idempotent: a repeated
`cancel --json` exits 0 with `changed:false`; an unknown job exits 1.

### When a run fails

Every failure carries a code, whether it can be retried, and a next step, printed above the raw
stderr:

```text
Failure: quota_exhausted (retryable: no)
Next: Grok has no usable balance left. Top up or switch account before retrying …
```

The codes are `quota_exhausted`, `auth_required`, `rate_limited`, `unsupported_cli_flag`,
`unknown_model`, `max_turns_reached`, `cancelled_output`, `empty_output`,
`structured_output_missing`, `import_not_yet_readable`, `timeout`, `network_error` and
`worker_error`. `retryable: no` means the same call will fail the same way — a human action is
needed first. After `quota_exhausted` or `auth_required` the next `task` or `review` is refused for
15 minutes with that same message instead of being spent; `/grok:setup` or `--ignore-cooldown`
lifts the hold.

A job is only `completed` when Grok actually finished and said something: an empty answer or a
turn-limited run is a failure with its own code, not a silent success.

### `/grok:setup`

Checks whether the Grok CLI is installed and authenticated, and manages the optional review gate:

```bash
/grok:setup
/grok:setup --self-test
/grok:setup --enable-review-gate
/grok:setup --disable-review-gate
```

Plain `/grok:setup` spends no Grok turns. `--self-test` spends two: a bounded read-only probe with
the exact flag set the runtime sends, and a minimal end-to-end review of a synthetic one-line diff
through `--json-schema` and the renderer. It reports which argument the CLI objected to when a leg
fails, which is the fastest way to see that the installed Grok CLI and this plugin disagree.

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Grok review of
Claude's previous turn. If that review finds issues, the stop is blocked so Claude can address
them first.

Only a verdict Grok actually reached can block a stop. If the review itself fails — no output, a
non-zero exit, an unparsable answer, a timeout — the gate reports the reason on stderr and lets the
stop through, and after two such runs in a row it disables itself and tells you how to re-enable
it.

The gate snapshots the diff and its SHA-256 hash at submission. A still-running
`origin:"stop-gate"` job for the same hash is reused instead of duplicated, and a result tied to an
older hash is never used to block the current stop. When that same-diff job is still running, the
fail-open detail names its `jobId` and exact `result ... --wait --json` recovery command.

> [!WARNING]
> The review gate can create a long-running Claude/Grok loop and may drain usage limits quickly.
> Only enable it when you plan to actively monitor the session.

## Grok Integration

The plugin wraps your local Grok CLI in headless mode (`grok --prompt-file <file> --output-format
json`, so multi-line and quoted prompts arrive byte for byte), so it uses:

- the same Grok install and login state you use directly
- the same repository checkout and machine-local environment
- your existing Grok configuration (project trust, permission rules, `GROK_SANDBOX`, custom
  instructions)

Delegated tasks and reviews record their Grok session IDs; any run can be reopened inside Grok
with `grok --resume <session-id>`.

Job state is scoped per repository and never lives inside your checkout. Where it lives depends on
who started the runtime: inside a Claude Code session this plugin's `SessionStart` hook exports
`GROK_COMPANION_DATA_DIR`, and the store is `<GROK_COMPANION_DATA_DIR>/state/<repo>-<hash>`;
without that variable — a companion call made outside a session — it falls back to
`~/.local/state/grok-plugin-cc/state`. Never guess between the two: `/grok:setup` prints the
resolved store as `Job store:`, and every job's `Runtime:` footer repeats it.

Task input is written under a private `0700` directory as a `0600` file, claimed by exactly one
detached worker, and deleted after the worker reads it. State updates are atomic. SessionEnd only
performs maintenance and never cancels a confirmed persistent job; orphan reconciliation does not
signal a PID unless its ownership can be verified. Reviews receive the submission-time prompt/diff
snapshot, so later workspace changes cannot alter an already-submitted review.

The store used to be located through `CLAUDE_PLUGIN_DATA`, a name every plugin exports, so a live
job could become invisible when another plugin's hook ran last. Each store now records that it
belongs to this plugin and is refused (with a diagnostic naming whichever variable or flag
selected it) if it does not, every job records the store it was written to, and
`--state-dir <path>` (or `GROK_COMPANION_STATE_DIR`) points the runtime at one exact store when
you need it. An id that is not in the searched store is looked for in the other stores on the
machine, and `/grok:status` names the one that has it.

## Design notes (vs. the Codex plugin)

- The Codex plugin talks to the Codex app server through a broker process. The Grok CLI exposes
  headless single-turn runs with JSON output, session resume, and JSON-schema-constrained
  structured output natively, so this plugin's runtime is a thin `grok-companion.mjs` instead of a
  broker — the command surface and job model stay the same.
- Reviews build the diff context locally (staged, unstaged, untracked, or `--base` branch diff)
  and constrain Grok's answer with `schemas/review-output.schema.json` via `--json-schema`.
- `/grok:transfer` uses `grok import`, which accepts Claude Code `.jsonl` transcripts directly and
  keeps the same session ID.

## Known limitations

- The first `grok --resume` immediately after an import can occasionally return an empty response
  while the session syncs. `/grok:transfer` now checks: after importing it looks for the session in
  `grok sessions list` a few times over about three seconds, and if it is still not listed it says
  so with `Failure: import_not_yet_readable` instead of handing you a session id that answers
  nothing. Wait a moment and resume — do not re-run the transfer, which would import the transcript
  twice.
- `--effort` accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or a model menu
  option id. The Grok CLI validates values locally and instantly; invalid values fail fast and the
  plugin surfaces Grok's own error message without burning quota.

## License

Apache-2.0. Command contracts, prompt structure, and state layout are derived from
[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) (Apache-2.0); see NOTICE.
