# Grok plugin for Claude Code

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

## Requirements

- **Grok CLI** installed (the `grok` binary on PATH) and signed in via `grok login` with your grok.com or xAI account. Usage counts against your Grok limits.
- **Node.js 18.18 or later**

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
> `--wait` and `--background` are execution controls for Claude Code, not features of the helper
> runtime: what actually detaches a run is Claude Code's `Bash(..., run_in_background: true)`. The
> companion accepts and ignores both flags so they never end up inside a prompt.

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
- rescue runs are write-capable by default, at `--permission-mode acceptEdits`: Grok may change
  files, but arbitrary shell commands are not approved in advance. Say "read-only" if you only want
  diagnosis. Add `--yolo` when the run genuinely needs to run commands (tests, builds) — that is
  `--always-approve`, which approves every tool execution including Bash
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
/grok:status task-abc123  # job detail, including recent log activity
/grok:result              # stored output of the latest finished job
/grok:result task-abc123
/grok:cancel              # cancel the latest running job
/grok:cancel task-abc123
```

`/grok:result` includes the Grok session ID so you can reopen the run directly in Grok with
`grok --resume <session-id>`.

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

> [!WARNING]
> The review gate can create a long-running Claude/Grok loop and may drain usage limits quickly.
> Only enable it when you plan to actively monitor the session.

## Grok Integration

The plugin wraps your local Grok CLI in headless mode (`grok -p ... --output-format json`), so it
uses:

- the same Grok install and login state you use directly
- the same repository checkout and machine-local environment
- your existing Grok configuration (project trust, permission rules, `GROK_SANDBOX`, custom
  instructions)

Delegated tasks and reviews record their Grok session IDs; any run can be reopened inside Grok
with `grok --resume <session-id>`. Job state lives in Claude Code's per-plugin data directory and
is scoped per repository.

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
