import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import {
  makeFakeEnv,
  makeTempGitRepo,
  readRunArgs,
  runCompanion,
  valueAfter,
  valuesAfter
} from "./helpers.mjs";

test("setup --json reports a ready fake grok", () => {
  const fake = makeFakeEnv();
  const result = runCompanion(["setup", "--json"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.grokAvailable, true);
  assert.equal(report.authenticated, true);
  assert.equal(report.version, "grok 9.9.9-fake (deadbeefcafe)");
  assert.equal(report.defaultModel, "fake-model-1");
  assert.ok(report.stateDir.startsWith(fake.stateDir), `state dir was ${report.stateDir}`);
});

test("task --write auto-approves and stores a resumable job", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "answer from fake" } });
  const cwd = makeTempGitRepo();

  const result = runCompanion(["task", "--json", "--write", "do", "the", "thing"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.rawOutput, "answer from fake");
  assert.equal(payload.grokSessionId, "01a00943-0000-7000-8000-0000feedface");

  const runArgs = readRunArgs(fake);
  assert.ok(runArgs.includes("--always-approve"), `expected --always-approve in ${runArgs}`);
  assert.equal(valueAfter(runArgs, "-p"), "do the thing");

  // status/result read the stored job back
  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const { jobs } = JSON.parse(status.stdout);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "completed");

  const stored = runCompanion(["result", jobs[0].id, "--json"], { env: fake.env, cwd });
  assert.equal(JSON.parse(stored.stdout).payload.rawOutput, "answer from fake");

  // State must land in the namespaced data dir, never in the decoy that
  // simulates another plugin having clobbered CLAUDE_PLUGIN_DATA.
  assert.ok(fs.readdirSync(fake.stateDir).length > 0, "namespaced data dir must hold state");
  assert.equal(fs.readdirSync(fake.decoyDir).length, 0, "clobbered CLAUDE_PLUGIN_DATA must stay untouched");

  // resume-last reuses the recorded session id
  const resumed = runCompanion(["task", "--json", "--write", "--resume-last", "continue"], { env: fake.env, cwd });
  assert.equal(JSON.parse(resumed.stdout).ok, true);
  assert.equal(valueAfter(readRunArgs(fake), "--resume"), "01a00943-0000-7000-8000-0000feedface");
});

test("task defaults to read-only and every deny rule is one grok accepts", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "read-only answer" } });
  const result = runCompanion(["task", "--json", "diagnose", "only"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true, `read-only task failed: ${payload.stderrTail ?? ""}`);
  assert.equal(payload.rawOutput, "read-only answer");

  const runArgs = readRunArgs(fake);
  assert.deepEqual(valuesAfter(runArgs, "--deny"), ["Write", "Edit", "MultiEdit"]);
  assert.ok(!runArgs.includes("--always-approve"), "read-only must never auto-approve");
});

test("review runs read-only and parses structured findings", () => {
  const fake = makeFakeEnv({ mode: "review-json" });
  const result = runCompanion(["review", "--json"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true, `review failed: ${result.stdout}`);
  assert.equal(payload.review.verdict, "needs-attention");
  assert.equal(payload.review.findings.length, 1);

  const runArgs = readRunArgs(fake);
  assert.deepEqual(valuesAfter(runArgs, "--deny"), ["Write", "Edit", "MultiEdit"]);
  assert.ok(runArgs.includes("--verbatim"));
  assert.match(valueAfter(runArgs, "-p"), /app\.mjs/, "review prompt should inline the untracked file");
});

test("failed runs surface stderr and a non-zero exit", () => {
  const fake = makeFakeEnv({ mode: "fail" });
  const result = runCompanion(["task", "--json", "--write", "explode"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.match(payload.stderrTail, /fake grok exploded/);
});

test("an error payload with exit code 0 is still a failure", () => {
  const fake = makeFakeEnv({ mode: "error-payload" });
  const result = runCompanion(["task", "--json", "--write", "bad", "effort"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.match(payload.errorMessage, /invalid --reasoning-effort/);
});

test("silent runs (no parsable output) are treated as failures", () => {
  const fake = makeFakeEnv({ mode: "silent" });
  const result = runCompanion(["task", "--json", "--write", "quiet"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).ok, false);
});

test("cancel reports when there is nothing to cancel", () => {
  const fake = makeFakeEnv();
  const result = runCompanion(["cancel"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No running Grok job to cancel/);
});
