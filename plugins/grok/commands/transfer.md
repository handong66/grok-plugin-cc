---
description: Transfer the current Claude Code session into a resumable Grok session
argument-hint: "[--source <claude-jsonl>]"
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" transfer "$ARGUMENTS"`

Present the command output to the user exactly as returned. Preserve the Grok session ID and the `grok --resume <session-id>` command.

If the output reports `Failure: import_not_yet_readable`, the transcript was imported but Grok has not listed the session yet. Show that line and its next step, and do not re-run `/grok:transfer` — a second run imports the transcript again.
