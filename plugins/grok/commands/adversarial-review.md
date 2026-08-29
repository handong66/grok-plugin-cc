---
description: Run a Grok review that challenges the implementation approach and design choices
argument-hint: '[--wait|--background] [--base <ref>] [--scope ...] [--threat-model <text>] [focus ...]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(node:*), Bash(git:*), AskUserQuestion
---

Run an adversarial Grok review through the shared plugin runtime.
Position it as a challenge review that questions the chosen implementation, design choices, tradeoffs, and assumptions.
It is not just a stricter pass over implementation defects.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Grok's output verbatim to the user.
- Keep the framing focused on whether the current approach is the right one, what assumptions it depends on, and where the design could fail under real-world conditions.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run in the foreground.
- If the raw arguments include `--background`, do not ask. Submit to the companion's detached persistent worker and return its `jobId`.
- Otherwise, estimate the review size before asking:
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review, use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work for auto or working-tree review even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant scope is actually empty.
  - Recommend waiting only when the scoped review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Do not weaken the adversarial framing or rewrite the user's focus text.
- Forward `--wait` or `--background` to the companion. `--background` creates the detached worker; `--kill-after-ms` and `--wait-timeout-ms` are separate budgets.
- `/grok:adversarial-review` uses the same review target selection as `/grok:review`.
- The diff is collected locally and inlined, which is the only way Grok can see it: the review runs read-only, so Grok's own `git` calls are refused in headless mode. A review of anything this command does not collect must have its diff pasted into a `task` prompt instead.
- Target resolution and the prompt/diff snapshot happen before worker submission; later workspace changes do not alter this review.
- It supports working-tree review, branch review, and `--base <ref>`.
- It does not support `--scope staged` or `--scope unstaged`.
- Unlike `/grok:review`, it can still take extra focus text after the flags.
- `--threat-model <text>` states the operating environment the review is judged against, e.g. `--threat-model "single-user local application; no network exposure"`. Findings that depend on conditions the environment rules out come back marked `out-of-model, advisory`: report them, never treat them as blockers, and never interrupt work in progress for one. Pass it through when the user gives a boundary; do not invent one.

Foreground flow:
- Run with a generous timeout (reviews can take several minutes):
```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" adversarial-review "$ARGUMENTS"`,
  description: "Grok adversarial review",
  timeout: 600000
})
```
- If this Bash observer times out or is terminated, the detached worker keeps running. Recover with the `jobId` printed at startup via `status <id> --wait --wait-timeout-ms <ms> --json` or `result <id> --wait --wait-timeout-ms <ms> --json`.
- Return the command stdout verbatim, exactly as-is.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.

Background flow:
- Submit the review to the companion's persistent worker:
```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" adversarial-review --background "$ARGUMENTS"`,
  description: "Grok adversarial review",
  timeout: 10000
})
```
- Capture and relay the returned `jobId`; do not wait for completion in this turn.
- After launching the command, tell the user: "Grok adversarial review started in the background. Check `/grok:status` for progress."
