---
description: Delegate investigation, an explicit fix request, or follow-up rescue work to the Grok rescue subagent
argument-hint: "[--background|--wait] [--resume|--fresh] [--model <model|fast>] [--effort <none|minimal|low|medium|high|xhigh|max>] [--yolo] [what Grok should investigate, solve, or continue]"
allowed-tools: Bash(node:*), AskUserQuestion, Agent
---

Invoke the `grok:grok-rescue` subagent via the `Agent` tool (`subagent_type: "grok:grok-rescue"`), forwarding the raw user request as the prompt.
`grok:grok-rescue` is a subagent, not a skill — do not call `Skill(grok:grok-rescue)` (no such skill) or `Skill(grok:rescue)` (that re-enters this command and hangs the session). The command runs inline so the `Agent` tool stays in scope; forked general-purpose subagents do not expose it.
The final user-visible response must be Grok's output verbatim.

Raw user request:
$ARGUMENTS

If that raw request is empty, do not invent one and do not answer the request yourself:

- Use the most recent user message in this conversation, verbatim, as the request to forward. `/grok:rescue` is regularly invoked with no arguments — the user said something like "work on this together with Grok", which is an intent, not an argument list.
- If there is no usable previous user message, ask with `AskUserQuestion` exactly once what Grok should investigate or fix, then forward that answer verbatim.

Execution mode:

- If the request includes `--background`, have the subagent forward companion `task --background` and relay its `jobId`.
- If the request includes `--wait`, run the `grok:grok-rescue` subagent in the foreground.
- If neither flag is present, default to foreground.
- `--background` and `--wait` are companion execution controls and must be forwarded to `task`; they are mutually exclusive and never part of task text.
- `--model` and `--effort` are runtime-selection flags. Preserve them for the forwarded `task` call, but do not treat them as part of the natural-language task text.
- `--yolo` is a permission flag: preserve it for the forwarded `task` call, never add it yourself. It is the explicit spelling of what `--write` already does (`--always-approve`) and implies it, so `task --yolo` on its own is a write run; grok 1.0.3 has no working narrower rung for headless runs.
- If the request includes `--resume`, do not ask whether to continue. The user already chose.
- If the request includes `--fresh`, do not ask whether to continue. The user already chose.
- Otherwise, before starting Grok, check for a resumable rescue thread from this Claude session by running:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" task-resume-candidate --json
```

- If that helper reports `available: true`, use `AskUserQuestion` exactly once to ask whether to continue the current Grok thread or start a new one.
- The two choices must be:
  - `Continue current Grok thread` — put the helper's `ageLabel` and `promptPreview` in the option description, e.g. `last used 33 days ago: <preview>`. The candidate is the exact thread `--resume-last` will continue, and a month-old thread must not look like this morning's.
  - `Start a new Grok thread`
- If the user is clearly giving a follow-up instruction such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper", put `Continue current Grok thread (Recommended)` first.
- Otherwise put `Start a new Grok thread (Recommended)` first.
- If the user chooses continue, add `--resume` before routing to the subagent.
- If the user chooses a new thread, add `--fresh` before routing to the subagent.
- If the helper reports `available: false`, do not ask. Route normally.

Operating rules:

- The subagent is a thin forwarder only. It should use one `Bash` call to invoke `node "${GROK_COMPANION_BIN:-${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs}" task ...` and return that command's stdout as-is. Never hand it a version-numbered cache path.
- Return the Grok companion stdout verbatim to the user.
- Do not paraphrase, summarize, rewrite, or add commentary before or after it.
- Do not ask the subagent to inspect files, orchestrate, call `/grok:cancel`, summarize output, or do follow-up work of its own.
- The subagent may retrieve the job it just submitted (a few `status` calls and one `result`) when its Bash call came back with no stdout — that is retrieval, not orchestration. If it returns a `GROK_RESCUE_FAILED: … | job=<id> | …` line, show that line to the user and offer `/grok:status <id>`; do not answer the request yourself.
- Leave `--effort` unset unless the user explicitly asks for a specific reasoning effort.
- Leave the model unset unless the user explicitly asks for one. If they ask for `fast` or `composer`, map it to `grok-composer-2.5-fast`.
- Leave `--resume` and `--fresh` in the forwarded request. The subagent handles that routing when it builds the `task` command.
- If the helper reports that Grok is missing or unauthenticated, stop and tell the user to run `/grok:setup`.
- If the user did not supply a request, follow the empty-request rule above: forward the last user message verbatim, and only ask when there is none.
