import assert from "node:assert/strict";
import { test } from "node:test";

import { makeFakeEnv, makeTempGitRepo, readRunArgs, runCompanion, valueAfter } from "./helpers.mjs";

// SPEC G6. `ok` used to be `typeof parsed.text === "string"`, so an empty
// answer was stored as `completed` with exit 0 and every programmatic caller
// (stop gate, rescue subagent, /grok:result) treated it as a success. The
// render layer already knew better — it printed "[Grok returned no final
// output]" — but the job record did not.
test("an empty final answer is a failure, not a completed job", () => {
  const fake = makeFakeEnv({ mode: "empty" });
  const cwd = makeTempGitRepo();

  const result = runCompanion(["task", "--json", "--write", "say", "nothing"], { env: fake.env, cwd });
  assert.equal(result.status, 1, "an empty answer must not exit 0");
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.failure.code, "empty_output");
  assert.match(payload.failure.guidance, /retry/i);

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const [job] = JSON.parse(status.stdout).jobs;
  assert.equal(job.status, "failed");
  assert.equal(job.failureCode, "empty_output");
});

// SPEC G6 uses a blacklist on purpose: requiring stopReason === "end_turn"
// would turn every future stop reason into a false failure.
test("a max_turns stop reason fails the job even though grok exited 0", () => {
  const fake = makeFakeEnv({ mode: "max-turns", extra: { GROK_FAKE_TEXT: "partial answer" } });
  const cwd = makeTempGitRepo();

  const result = runCompanion(["task", "--json", "--write", "keep", "going"], { env: fake.env, cwd });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.failure.code, "max_turns_reached");
  assert.equal(payload.failure.retryable, false);
  assert.equal(payload.stopReason, "max_turns");
  // The partial answer must still be reachable, just not as a success.
  assert.match(payload.rawOutput, /partial answer/);
});

// SPEC X2: 24 runs with stopReason=cancelled were stored as succeeded on the
// sibling runtime.
test("a cancelled stop reason is never stored as completed", () => {
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_STOP_REASON: "cancelled", GROK_FAKE_TEXT: "half an answer" }
  });
  const cwd = makeTempGitRepo();

  const result = runCompanion(["task", "--json", "--write", "stop", "midway"], { env: fake.env, cwd });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.failure.code, "cancelled_output");

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.equal(JSON.parse(status.stdout).jobs[0].status, "failed");
});

test("an unknown but healthy stop reason is still a success", () => {
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_STOP_REASON: "some_future_reason", GROK_FAKE_TEXT: "a real answer" }
  });
  const result = runCompanion(["task", "--json", "--write", "answer"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, true);
});

// SPEC G6 third item: 41 recorded jobs had `model: null`, so which model
// answered was unknowable after the fact even though grok reports it.
test("turns, cost and the models grok actually used are persisted and shown", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "answered" } });
  const cwd = makeTempGitRepo();
  const run = runCompanion(["task", "--json", "--write", "measure", "me"], { env: fake.env, cwd });
  assert.equal(run.status, 0, run.stderr);
  const { jobId } = JSON.parse(run.stdout);

  const status = runCompanion(["status", "--json", jobId], { env: fake.env, cwd });
  const { job } = JSON.parse(status.stdout);
  assert.equal(job.numTurns, 1);
  assert.equal(job.costUsd, 0.0082);
  assert.deepEqual(job.modelsUsed, ["fake-model-1"]);

  const detail = runCompanion(["status", jobId], { env: fake.env, cwd });
  assert.match(detail.stdout, /Turns: 1/);
  assert.match(detail.stdout, /Cost: \$0\.0082/);
  assert.match(detail.stdout, /Model\(s\) used: fake-model-1/);
});

// SPEC G6 fourth item: a pass-through flag, with no plugin-side default. The
// 36 completed jobs all ran without a turn limit; imposing one would create the
// very max_turns failures the sibling runtime suffers from.
test("--max-turns is passed through and never defaulted", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "bounded" } });
  const cwd = makeTempGitRepo();

  assert.equal(runCompanion(["task", "--json", "--write", "plain"], { env: fake.env, cwd }).status, 0);
  assert.ok(
    !readRunArgs(fake).includes("--max-turns"),
    `no plugin default may be sent: ${JSON.stringify(readRunArgs(fake))}`
  );

  const bounded = runCompanion(["task", "--json", "--write", "--max-turns", "3", "bounded"], {
    env: fake.env,
    cwd
  });
  assert.equal(bounded.status, 0, bounded.stderr);
  assert.equal(valueAfter(readRunArgs(fake), "--max-turns"), "3");
});
