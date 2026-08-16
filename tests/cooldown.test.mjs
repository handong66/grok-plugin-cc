// SPEC GC5: one 402 payload was printed three times in a single message, and
// nothing stopped the next call from being dispatched to the same dead seat.
import assert from "node:assert/strict";
import { test } from "node:test";

import { makeFakeEnv, makeTempGitRepo, ranGrok, runCompanion } from "./helpers.mjs";

function occurrences(text, needle) {
  return String(text).split(needle).length - 1;
}

test("the same failure text is printed once, not once per channel", () => {
  const fake = makeFakeEnv({ mode: "quota-payload" });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--write", "burn", "credits"], { env: fake.env, cwd });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /Failure: quota_exhausted \(retryable: no\)/);
  assert.equal(
    occurrences(result.stdout, "Grok Build usage balance exhausted"),
    1,
    `the 402 payload was repeated:\n${result.stdout}`
  );
});

test("stderr that adds real content is still shown", () => {
  const fake = makeFakeEnv({ mode: "fail" });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--write", "explode"], { env: fake.env, cwd });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /fake grok exploded: no such model/, "deduping must not swallow the only evidence");
});

test("a quota failure holds off the next call instead of burning it", () => {
  const fake = makeFakeEnv({ mode: "quota" });
  const cwd = makeTempGitRepo();

  const first = runCompanion(["task", "--json", "--write", "burn", "credits"], { env: fake.env, cwd });
  assert.equal(JSON.parse(first.stdout).failure.code, "quota_exhausted");

  const second = runCompanion(["task", "--json", "--write", "burn", "more"], { env: fake.env, cwd });
  assert.equal(second.status, 1);
  const payload = JSON.parse(second.stdout);
  assert.equal(payload.jobId, null, "a refused call must not create a job record");
  assert.equal(payload.failure.code, "quota_exhausted");
  assert.equal(payload.failure.retryable, false);
  assert.match(payload.reason, /refused/);
  assert.equal(payload.cooldown.code, "quota_exhausted");

  // Exactly one job exists: the run that actually failed.
  const jobs = JSON.parse(runCompanion(["status", "--json", "--all"], { env: fake.env, cwd }).stdout).jobs;
  assert.equal(jobs.length, 1);

  // The hold names the way out, and that way out works.
  const plain = runCompanion(["task", "--write", "burn", "again"], { env: fake.env, cwd });
  assert.match(plain.stdout, /grok:setup/);
  assert.match(plain.stdout, /--ignore-cooldown/);

  const forced = runCompanion(["task", "--json", "--write", "--ignore-cooldown", "burn", "anyway"], {
    env: fake.env,
    cwd
  });
  assert.notEqual(JSON.parse(forced.stdout).jobId, null, "--ignore-cooldown must reach Grok");
});

test("a retryable failure never holds anything off", () => {
  const fake = makeFakeEnv({ mode: "empty" });
  const cwd = makeTempGitRepo();

  const first = runCompanion(["task", "--json", "say", "nothing"], { env: fake.env, cwd });
  assert.equal(JSON.parse(first.stdout).failure.code, "empty_output");

  const second = runCompanion(["task", "--json", "say", "nothing", "again"], { env: fake.env, cwd });
  assert.notEqual(JSON.parse(second.stdout).jobId, null, "a retryable failure must not block the retry");
});

test("/grok:setup lifts the hold, and a working run lifts it too", () => {
  const fake = makeFakeEnv({ mode: "quota" });
  const cwd = makeTempGitRepo();
  runCompanion(["task", "--json", "--write", "burn"], { env: fake.env, cwd });

  const setup = runCompanion(["setup", "--json"], { env: fake.env, cwd });
  assert.equal(JSON.parse(setup.stdout).clearedFailureHold, "quota_exhausted");

  const working = makeFakeEnv({ extra: { GROK_COMPANION_DATA_DIR: fake.stateDir } });
  const env = { ...working.env, GROK_COMPANION_DATA_DIR: fake.stateDir };
  const after = runCompanion(["task", "--json", "try", "again"], { env, cwd });
  assert.equal(JSON.parse(after.stdout).ok, true, after.stdout);
  assert.equal(ranGrok(working), true);

  // A hold from a later failure is cleared by the next successful run.
  const broken = makeFakeEnv({ mode: "quota", extra: { GROK_COMPANION_DATA_DIR: fake.stateDir } });
  runCompanion(["task", "--json", "--write", "burn"], { env: { ...broken.env, GROK_COMPANION_DATA_DIR: fake.stateDir }, cwd });
  const forced = runCompanion(["task", "--json", "--ignore-cooldown", "recover"], { env, cwd });
  assert.equal(JSON.parse(forced.stdout).ok, true);
  const next = runCompanion(["task", "--json", "keep", "going"], { env, cwd });
  assert.equal(JSON.parse(next.stdout).ok, true, "a successful run must lift the hold");
});
