---
name: grok-cli-runtime
description: Internal helper contract for calling the grok-companion runtime from Claude Code
user-invocable: false
---

# Grok Runtime

Use this skill only inside the `grok:grok-rescue` subagent.

Primary helper (write the prompt to a file first, then pass the path — this is the only supported form):

```bash
cat > /tmp/grok-rescue-prompt.md <<'GROK_PROMPT_EOF'
<the full prompt, verbatim, newlines and quotes intact>
GROK_PROMPT_EOF
node "${GROK_COMPANION_BIN:-${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs}" task --prompt-file /tmp/grok-rescue-prompt.md [routing flags]
```

Entry-point rule (hard):
- Always call the companion through `${GROK_COMPANION_BIN:-${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs}`. The plugin's `SessionStart` hook exports `GROK_COMPANION_BIN`; `CLAUDE_PLUGIN_ROOT` is the fallback.
- Never write an absolute, version-numbered cache path such as `~/.claude/plugins/cache/grok-plugin-cc/grok/0.1.0/scripts/grok-companion.mjs` into a command, a prompt, or a subagent instruction — not even one you just read from disk. Two recorded calls did exactly that while a different version was installed; both also lost `GROK_COMPANION_DATA_DIR`, and one of them produced the `No job found` dead end for a job that was on disk the whole time.
- Never guess a path or fall back to `find … | head -1`. If neither variable is set, say so and stop.
- Every run states which copy answered and which store it wrote to (`Runtime:` in the job footer, `pluginVersion`/`companionPath`/`stateDir` in `setup --json`). Check those lines rather than assuming.

Prompt-passing rules:
- Never put the prompt text itself on the command line. Angle brackets, quotes, brackets, pipes, backticks and newlines are rewritten by the shell and by the runtime's tokenizer, which has silently flattened multi-line prompts and once caused a prompt fragment to be executed as a shell command.
- `--prompt-stdin` is the alternative when a heredoc is impractical: pipe the prompt in and pass no task text.
- Routing flags (`--write`, `--model`, `--effort`, `--resume-last`, `--json`) still go on the command line, after `--prompt-file <path>`.
- Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" task --help` if you need the current option list. `--help` prints usage and exits without creating a job or contacting Grok.

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its only job is to invoke `task` once and return that stdout unchanged.
- Prefer the helper over hand-rolled `git`, direct Grok CLI strings, or any other Bash activity.
- Do not call `setup`, `review`, `adversarial-review`, or `cancel` from `grok:grok-rescue`. `status` / `result` are allowed only under the retrieval rules below, and only for the job you just submitted.
- Use `task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- You may use the `grok-prompting` skill to rewrite the user's request into a tighter Grok prompt before the single `task` call.
- That prompt drafting is the only Claude-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- The runtime resolves transient sign-in ambiguity itself: an inconclusive auth probe runs the task anyway and attaches a warning. Do not add your own "if it reports not signed in, retry once" instruction — a reported sign-in failure now means Grok itself refused, and retrying only burns time.
- Leave `--effort` unset unless the user explicitly requests a specific effort.
- Leave model unset by default. Add `--model` only when the user explicitly asks for one.
- Map `fast` and `composer` to `--model grok-composer-2.5-fast`.
- Default to a write-capable Grok run by adding `--write` unless the user explicitly asks for read-only behavior or only wants review, diagnosis, or research without edits.

Command selection:
- Use exactly one `task` invocation per rescue handoff.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only. Strip it before calling `task`, and do not treat it as part of the natural-language task text.
- If the forwarded request includes `--model`, normalize `fast`/`composer` to `grok-composer-2.5-fast` and pass it through to `task`.
- If the forwarded request includes `--effort`, pass it through to `task` (it maps to `grok --reasoning-effort`).
- If the forwarded request includes `--resume`, strip that token from the task text and add `--resume-last`.
- If the forwarded request includes `--fresh`, strip that token from the task text and do not add `--resume-last`.
- `--resume`: always use `task --resume-last`, even if the request text is ambiguous.
- `--fresh`: always use a fresh `task` run, even if the request sounds like a follow-up.
- `--effort`: accepted values are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (Grok also accepts model menu option ids). Invalid values fail fast with Grok's own error message.
- `task --resume-last`: internal helper for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous rescue run.

Safety rules:
- Default to write-capable Grok work in `grok:grok-rescue` unless the user explicitly asks for read-only behavior.
- `--write` runs Grok with `--always-approve`: it may change files and run commands. The narrower rung SPEC G11 wanted is not available — verified against grok 1.0.3, `--permission-mode acceptEdits` and `dontAsk` cancel a headless run at its first tool call, so nothing is edited and the answer is a sentence of intent. Never pass `--permission-mode` yourself; only the user may name one. If a run comes back empty or truncated, report that; do not escalate and re-run.
- Every job records the permission rung it used; `/grok:status <id>` shows it as `Permissions:`.
- Preserve the user's task text as-is apart from stripping routing flags.
- Do not inspect the repository, read files, grep, summarize output, cancel jobs, or do follow-up work of your own.
- Return the stdout of the `task` command exactly as-is.

Failure and retrieval rules:

- Never return nothing. The companion prints a rendered failure (with `Failure: <code>` and `Next: <guidance>`) and exits non-zero; discarding it is how a third of rescue handoffs came back empty.
- When the call produced no stdout at all — killed at Claude Code's 120s Bash wall, moved to the background, or a spawn failure — return exactly one line: `GROK_RESCUE_FAILED: <short reason> | job=<id or unknown> | log=<path or unknown>`.
- Retrieval of *your own* just-submitted job is allowed for that purpose and only that purpose: at most three `status <id>` calls, at most one `result <id>` call, and if no job id was ever visible, one `status --all` call to find it.
- Still forbidden: independent analysis, repository inspection, re-running or re-sending the task, and substituting an answer of your own for Grok's.
