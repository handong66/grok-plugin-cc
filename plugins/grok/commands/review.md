---
description: Run a Grok code review against local git state
argument-hint: '[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--threat-model <text>]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(node:*), Bash(git:*), AskUserQuestion
---

Run a Grok review through the shared plugin runtime.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Grok's output verbatim to the user.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run the review in the foreground.
- If the raw arguments include `--background`, do not ask. Submit the review to the companion's detached persistent worker and return its `jobId`.
- Otherwise, estimate the review size before asking:
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review, use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant working-tree status is empty or the explicit branch diff is empty.
  - Recommend waiting only when the review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Do not add extra review instructions or rewrite the user's intent.
- Forward `--wait` or `--background` to the companion. `--background` creates the detached worker; `--kill-after-ms` and `--wait-timeout-ms` are separate budgets.
- `/grok:review` does not support staged-only review, unstaged-only review, or extra focus text.
- `--threat-model <text>` is accepted here too and states the environment findings are judged against; anything outside it comes back marked `out-of-model, advisory` and must not be treated as a blocker.
- The companion collects the diff locally and inlines it, which is the only way Grok can see it: the review runs read-only, so Grok's own `git` calls are refused in headless mode. If you ever need a review of something this command does not collect — another commit, a stash, a remote branch — put that diff into the prompt yourself via `task`; do not ask Grok to fetch it.
- Target resolution and the prompt/diff snapshot happen before worker submission; later workspace changes do not alter this review.
- If the user needs custom review instructions or more adversarial framing, they should use `/grok:adversarial-review`.

Foreground flow:
- Run with a generous timeout (reviews can take several minutes):
```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" review "$ARGUMENTS"`,
  description: "Grok review",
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
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" review --background "$ARGUMENTS"`,
  description: "Grok review",
  timeout: 10000
})
```
- Capture and relay the returned `jobId`; do not wait for completion in this turn.
- After launching the command, tell the user: "Grok review started in the background. Check `/grok:status` for progress."
