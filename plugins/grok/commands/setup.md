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
- `--self-test` spends one real Grok turn on a bounded read-only probe that uses the exact flags this runtime sends. Report its verdict, and when it fails report `offendingArgument`, the failure code and the guidance verbatim — that is the fastest signal that the installed CLI and this plugin disagree.
- When enabling the review gate, warn the user: the gate runs a Grok review on every stop and can create a long-running Claude/Grok loop that drains usage limits quickly. It should only stay enabled while they actively monitor the session.
