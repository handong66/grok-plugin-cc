---
description: Show the stored final output for a finished Grok job in this repository
argument-hint: '[job-id] [--wait] [--wait-timeout-ms <ms>] [--json|--raw]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" result "$ARGUMENTS"`

Present the full command output to the user. Do not summarize or condense it. Preserve all details including:
- Job ID and status
- The complete result payload, including verdict, summary, findings, details, and next steps
- File paths and line numbers exactly as reported
- Any error messages or parse errors
- The Grok session ID and the `grok --resume <session-id>` command when present
- Follow-up commands such as `/grok:status <id>` and `/grok:review`
- The `Failure: <code> (retryable: …)` and `Next: <guidance>` lines of a failed run, verbatim and in that order — they are the only next-step advice the user gets, and a `retryable: no` code (`quota_exhausted`, `auth_required`, `unsupported_cli_flag`) must not be retried
- `--raw` prints Grok's own output with no rendering and no footer, for piping into a parser
- `--wait --wait-timeout-ms <ms>` observes without cancelling; JSON reports `wait.expired:true` and exits 1 when no result is available yet
- Scripts and agents must pass `--json`. The schema-v2 document carries `jobId`, `job.terminal`, `job.resultComplete`, `wait`, `warnings[]`, and `nextAction`; stdout remains one JSON document.
- `--timeout-ms` is a deprecated alias for `--wait-timeout-ms` here and cannot be combined with it.
