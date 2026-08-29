---
name: grok-result-handling
description: Internal guidance for presenting Grok helper output back to the user
user-invocable: false
---

# Grok Result Handling

When the helper returns Grok output:
- Preserve the helper's verdict, summary, findings, and next steps structure.
- For review output, present findings first and keep them ordered by severity.
- Use the file paths and line numbers exactly as the helper reports them.
- Preserve evidence boundaries. If Grok marked something as an inference, uncertainty, or follow-up question, keep that distinction.
- Preserve output sections when the prompt asked for them, such as observed facts, inferences, open questions, touched files, or next steps.
- If there are no findings, say that explicitly and keep the residual-risk note brief.
- Report the reviewer's `Evidence checked` list whenever it is present. When the helper says `resultComplete: false` or warns that a verdict was produced with 0 tool calls, present that verdict as an opinion with no signal value: it must not be counted as a vote, as an approval, or as evidence that a concern was checked and dismissed.
- A finding the helper marks `out-of-model, advisory` (schema `in_model: false`) is outside the operating environment the caller stated. Report it as advisory, never as a blocker, and never let it stop work that is already in progress — do not pause a test run, a build, or a verification pass for one. If every finding is out-of-model, say the review found nothing blocking.
- If Grok made edits, say so explicitly and list the touched files when the helper provides them.
- Preserve the Grok session ID and the `grok --resume <session-id>` command so the user can continue the thread inside Grok.
- For `grok:grok-rescue`, do not turn a failed or incomplete Grok run into a Claude-side implementation attempt. Report the failure and stop.
- For `grok:grok-rescue`, if Grok was never successfully invoked, do not generate a substitute answer at all.
- CRITICAL: After presenting review findings, STOP. Do not make any code changes. Do not fix any issues. You MUST explicitly ask the user which issues, if any, they want fixed before touching a single file. Auto-applying fixes from a review is strictly forbidden, even if the fix is obvious.
- If the helper reports malformed output or a failed Grok run, include the most actionable stderr lines and stop there instead of guessing.
- A failed run carries a typed failure code. Always surface the helper's `Failure: <code> (retryable: …)` and `Next: <guidance>` lines; they are the only next-step advice the user will get.
- When `retryable` is `no`, do not re-issue the same run, and do not ask another tool to re-issue it. `quota_exhausted` and `auth_required` in particular need a human action (top up / switch account / `!grok login`) before any retry can succeed.
- When `retryable` is `yes`, at most one retry, and only if the user has not already been told the answer is late.
- If the helper reports that setup or authentication is required, direct the user to `/grok:setup` and do not improvise alternate auth flows.

Schema-v2 persistent-job contract:
- Scripts, agents and stop gates use `--json`; human-readable output is not an automation interface. Stdout is one JSON document and deprecation notices also appear in `warnings[]` while stderr carries the notice.
- A single-job document carries top-level `schemaVersion: 2`, `jobId`, `job`, `wait`, `warnings[]`, and `nextAction`. `job` includes `provider`, `kind`, `status`, `terminal`, `resultComplete`, `workerPid`, `childPid`, `killAfterMs`, and `deadlineAt` when known.
- `status <id> --wait --wait-timeout-ms <ms>` exits 0 on observation expiry with `wait.expired:true`. `result <id> --wait --wait-timeout-ms <ms>` exits 1 until a result is available. Neither cancels the detached job; `--kill-after-ms` is the separate provider hard budget.
- `cancel <id> --json` is idempotent: the first cancellation and repeats exit 0, repeats report `changed:false`, and an existing terminal result is never rewritten. Unknown ids exit 1.
- Legacy `--timeout-ms` maps to `--kill-after-ms` for task/review submission and `--wait-timeout-ms` for waiting status/result calls. It is rejected alongside its replacement and will be removed in the next minor release.
- `worker_start_failed` means the detached worker failed to start or claim its private job input; it is terminal and not retryable without addressing the local worker failure.
