---
description: Check whether the local Grok CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate] [--self-test]'
allowed-tools: Bash(node:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" setup --json $ARGUMENTS
```

Output rules:
- Present the final setup output to the user.
- If the result says the Grok CLI is unavailable, tell the user to install the Grok CLI so the `grok` binary is on PATH (see xAI's Grok CLI documentation for the installer for their platform), then rerun `/grok:setup`. Do not attempt to install it yourself.
- If Grok is installed but not authenticated, preserve the guidance to run `!grok login`.
- If the user toggled the review gate, confirm its new state explicitly.
- `--self-test` spends two real Grok turns. The first is a bounded read-only probe using the exact flags this runtime sends; the second is a minimal end-to-end review of a synthetic one-line diff through `--json-schema` and the renderer. Report both verdicts. When the probe fails, report `offendingArgument`, the failure code and the guidance verbatim — that is the fastest signal that the installed CLI and this plugin disagree. When the review leg fails, say whether Grok answered at all and whether its answer matched the review schema.
- When enabling the review gate, warn the user: the gate runs a Grok review on every stop and can create a long-running Claude/Grok loop that drains usage limits quickly. It should only stay enabled while they actively monitor the session.
- Explain that the gate snapshots and hashes the submission diff, reuses a running gate job for the same hash, and refuses to consume an older diff's result. The same-diff fail-open detail names that job id and its result recovery command.
