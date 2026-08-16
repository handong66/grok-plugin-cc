import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyFailure } from "../plugins/grok/scripts/lib/classify.mjs";

// SPEC G5. All five recorded failures rendered as "failed (exit 1|2)": a 402
// balance exhaustion, a wrong CLI flag and a spawn failure were indistinguish-
// able, and nothing ever said what to do next.
test("a 402 balance exhaustion is a non-retryable quota failure", () => {
  const verdict = classifyFailure({
    exitCode: 1,
    stderrTail:
      'Internal error: {"message": "API error (status 402 Payment Required): Grok Build usage balance exhausted. Please top up.", "http_status": 402}'
  });
  assert.equal(verdict.code, "quota_exhausted");
  assert.equal(verdict.retryable, false);
  assert.match(verdict.guidance, /top up|switch account/i);
});

test("the free-tier usage limit wording is quota, not a generic failure", () => {
  // Observed verbatim on the sibling runtime; the apostrophe in "You've" is a
  // U+2019, so no pattern may depend on it.
  const verdict = classifyFailure({
    exitCode: 1,
    stderrTail: "You’ve reached your free Grok Build usage limit for now."
  });
  assert.equal(verdict.code, "quota_exhausted");
  assert.equal(verdict.retryable, false);
});

test("running out of credits is quota even when the status is 403", () => {
  // The sibling plugin classified this as auth_required because it matched a
  // bare `forbidden`, and told a paying user to log in again.
  const verdict = classifyFailure({
    exitCode: 1,
    stderrTail:
      "403 Forbidden: personal-team-blocked:spending-limit: You have run out of credits"
  });
  assert.equal(verdict.code, "quota_exhausted");
  assert.equal(verdict.retryable, false);
});

test("a genuine credential error asks for grok login and is not retryable", () => {
  const verdict = classifyFailure({ exitCode: 1, stderrTail: "Error: not logged in" });
  assert.equal(verdict.code, "auth_required");
  assert.equal(verdict.retryable, false);
  assert.match(verdict.guidance, /grok login/);
});

test("a rate limit is the one remote failure worth retrying", () => {
  const verdict = classifyFailure({ exitCode: 1, stderrTail: "429 Too Many Requests: rate limit" });
  assert.equal(verdict.code, "rate_limited");
  assert.equal(verdict.retryable, true);
});

test("a CLI contract mismatch points at /grok:setup instead of a retry", () => {
  for (const stderrTail of [
    'Error: --deny "NotebookEdit": unsupported tool prefix: NotebookEdit',
    "error: a value is required for '--single <PROMPT>' but none was supplied",
    "error: unexpected argument '--nope' found"
  ]) {
    const verdict = classifyFailure({ exitCode: 2, stderrTail });
    assert.equal(verdict.code, "unsupported_cli_flag", stderrTail);
    assert.equal(verdict.retryable, false);
    assert.match(verdict.guidance, /grok:setup/);
  }
});

// grok's own usage errors do not all speak clap's dialect. This one arrives as
// an error payload on a *zero* exit, which is why it fell through to
// worker_error ("check the stderr below") instead of the one code that says
// plugin and CLI disagree about the flag set. (external review X7)
test("grok's own flag rejection is a CLI contract mismatch, not an unexplained failure", () => {
  const fromPayload = classifyFailure({
    exitCode: 0,
    parsedError: "invalid --reasoning-effort value"
  });
  assert.equal(fromPayload.code, "unsupported_cli_flag");
  assert.equal(fromPayload.retryable, false);
  assert.match(fromPayload.guidance, /grok:setup/);

  // The same wording reaches the classifier through stderr as the whole
  // envelope grok printed, so the pattern must survive the JSON around it.
  const fromStderr = classifyFailure({
    exitCode: 1,
    stderrTail: '{"type":"error","message":"invalid --reasoning-effort value"}'
  });
  assert.equal(fromStderr.code, "unsupported_cli_flag");
  assert.equal(fromStderr.retryable, false);
});

test("a stop reason of max_turns is its own code", () => {
  const verdict = classifyFailure({ exitCode: 0, stopReason: "max_turns" });
  assert.equal(verdict.code, "max_turns_reached");
  assert.equal(verdict.retryable, false);
});

test("a cancelled run is reported as cancelled, never as success", () => {
  const verdict = classifyFailure({ exitCode: 0, stopReason: "cancelled" });
  assert.equal(verdict.code, "cancelled_output");
  assert.equal(verdict.retryable, true);
});

test("an empty final answer is classified, with the documented retry as guidance", () => {
  const verdict = classifyFailure({ exitCode: 0, stopReason: "end_turn", emptyOutput: true });
  assert.equal(verdict.code, "empty_output");
  assert.match(verdict.guidance, /retry/i);
});

test("a spawn failure is a worker error, not a Grok verdict", () => {
  const verdict = classifyFailure({ exitCode: null, spawnError: "spawn grok ENOENT" });
  assert.equal(verdict.code, "worker_error");
  assert.equal(verdict.retryable, false);
  assert.match(verdict.guidance, /grok:setup/);
});

test("transport failures are network errors and are retryable", () => {
  const verdict = classifyFailure({ exitCode: 1, stderrTail: "error sending request: ECONNRESET" });
  assert.equal(verdict.code, "network_error");
  assert.equal(verdict.retryable, true);
});

test("a killed or timed-out run is a timeout with background guidance", () => {
  const verdict = classifyFailure({ exitCode: null, spawnError: "ETIMEDOUT" });
  assert.equal(verdict.code, "timeout");
  assert.equal(verdict.retryable, true);
  assert.match(verdict.guidance, /background|status/i);
});

test("an unrecognised failure still carries a code and honest guidance", () => {
  const verdict = classifyFailure({ exitCode: 3, stderrTail: "something nobody has seen" });
  assert.equal(verdict.code, "worker_error");
  assert.equal(typeof verdict.guidance, "string");
  assert.ok(verdict.guidance.length > 0);
});

// The 2026-08-14 misclassification on the sibling runtime came from scanning up
// to 1MB of the review body for words like "forbidden" and "unauthorized" —
// which are exactly the words a security review uses.
test("the classifier never reads the model's own answer", () => {
  const verdict = classifyFailure({
    exitCode: 1,
    stderrTail: "worker exited",
    rawOutput:
      "Finding 1: the endpoint returns 401 Unauthorized for valid tokens and 402 Payment Required on retry."
  });
  assert.equal(verdict.code, "worker_error");
});

// End-to-end: the code has to survive all the way to what a caller sees.
test("a 402 run reports its code, its retryability and a next step everywhere", async () => {
  const { makeFakeEnv, makeTempGitRepo, runCompanion } = await import("./helpers.mjs");
  const fake = makeFakeEnv({ mode: "quota" });
  const cwd = makeTempGitRepo();

  const asJson = runCompanion(["task", "--json", "--write", "burn", "credits"], { env: fake.env, cwd });
  assert.equal(asJson.status, 1);
  const payload = JSON.parse(asJson.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.failure.code, "quota_exhausted");
  assert.equal(payload.failure.retryable, false);
  assert.match(payload.failure.guidance, /top up|switch account/i);

  // The first failure now holds off further calls for 15 minutes (GC5), so the
  // rendered view is asked for explicitly rather than by repeating the call.
  const rendered = runCompanion(["task", "--write", "--ignore-cooldown", "burn", "credits"], {
    env: fake.env,
    cwd
  });
  assert.equal(rendered.status, 1);
  assert.match(rendered.stdout, /Failure: quota_exhausted \(retryable: no\)/);
  assert.match(rendered.stdout, /Next: /);
  // The guidance must arrive before the raw stderr block, not after it.
  assert.ok(
    rendered.stdout.indexOf("Next: ") < rendered.stdout.indexOf("Most recent stderr"),
    "guidance must precede the stderr dump"
  );

  const list = runCompanion(["status", "--all"], { env: fake.env, cwd });
  assert.match(list.stdout, /quota_exhausted/);
  assert.ok(!/failed \(exit 1\)/.test(list.stdout), `job list still shows a bare exit code: ${list.stdout}`);

  const stored = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const [job] = JSON.parse(stored.stdout).jobs;
  assert.equal(job.failureCode, "quota_exhausted");
  assert.equal(job.retryable, false);
});

test("a CLI usage error is not reported as a Grok verdict", async () => {
  const { makeFakeEnv, makeTempGitRepo, runCompanion } = await import("./helpers.mjs");
  const fake = makeFakeEnv({ mode: "usage-error" });
  const result = runCompanion(["task", "--json", "--write", "anything"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.failure.code, "unsupported_cli_flag");
  assert.equal(payload.failure.retryable, false);
  assert.match(payload.failure.guidance, /grok:setup/);
});
