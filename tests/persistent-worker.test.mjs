import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { REPO_ROOT, makeFakeEnv, makeTempGitRepo, runCompanion } from "./helpers.mjs";

const SESSION_HOOK = path.join(REPO_ROOT, "plugins", "grok", "scripts", "session-lifecycle-hook.mjs");

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

test("task --background returns a v2 handle and the detached Grok worker completes later", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_DELAY_MS: "1200", GROK_FAKE_TEXT: "persistent grok answer" } });
  const cwd = makeTempGitRepo();
  const submitted = runCompanion(["task", "--background", "--json", "--write", "persistent task"], { env: fake.env, cwd });
  assert.equal(submitted.status, 0, submitted.stderr);
  const handle = JSON.parse(submitted.stdout);
  assert.equal(handle.schemaVersion, 2);
  assert.match(handle.jobId, /^grok-task-/);
  assert.equal(handle.wait.requested, false);

  sleep(1800);
  const result = runCompanion(["result", handle.jobId, "--wait", "--wait-timeout-ms", "5000", "--json"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).payload.rawOutput, /persistent grok answer/);
});

test("Grok observer wait expiry and SessionEnd leave the job running", () => {
  const fake = makeFakeEnv({ mode: "hang" });
  const cwd = makeTempGitRepo();
  const submitted = runCompanion(["task", "--background", "--json", "--write", "keep running"], { env: { ...fake.env, GROK_COMPANION_SESSION_ID: "session-persist" }, cwd });
  assert.equal(submitted.status, 0, submitted.stderr);
  const jobId = JSON.parse(submitted.stdout).jobId;

  const observed = runCompanion(["status", jobId, "--wait", "--wait-timeout-ms", "100", "--json"], { env: fake.env, cwd });
  assert.equal(observed.status, 0, observed.stderr);
  assert.equal(JSON.parse(observed.stdout).wait.expired, true);

  const hook = spawnSync(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd, env: fake.env, encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "session-persist", cwd })
  });
  assert.equal(hook.status, 0, hook.stderr);
  const status = JSON.parse(runCompanion(["status", jobId, "--json"], { env: fake.env, cwd }).stdout);
  assert.equal(status.job.status, "running");
  runCompanion(["cancel", jobId, "--json"], { env: fake.env, cwd });
});

test("Grok timeout compatibility warns and invalid budget combinations fail before submission", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const legacy = runCompanion(["task", "--json", "--write", "--timeout-ms", "5000", "answer"], { env: fake.env, cwd });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stderr, /deprecated/);
  assert.ok(JSON.parse(legacy.stdout).warnings.some((warning) => String(warning).includes("deprecated")));
  for (const args of [
    ["task", "--write", "--kill-after-ms", "0", "answer"],
    ["task", "--write", "--timeout-ms", "10", "--kill-after-ms", "10", "answer"],
    ["task", "--write", "--background", "--wait-timeout-ms", "10", "answer"]
  ]) {
    const result = runCompanion(args, { env: fake.env, cwd });
    assert.equal(result.status, 1, result.stdout + result.stderr);
  }
});

test("cancel is idempotent and preserves the cancelled terminal state", () => {
  const fake = makeFakeEnv({ mode: "hang" });
  const cwd = makeTempGitRepo();
  const submitted = runCompanion(
    ["task", "--background", "--json", "--kill-after-ms", "20000", "--write", "cancel twice"],
    { env: fake.env, cwd }
  );
  assert.equal(submitted.status, 0, submitted.stderr);
  const jobId = JSON.parse(submitted.stdout).jobId;
  const first = runCompanion(["cancel", jobId, "--json"], { env: fake.env, cwd });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).changed, true);
  const second = runCompanion(["cancel", jobId, "--json"], { env: fake.env, cwd });
  assert.equal(second.status, 0, second.stderr);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(secondPayload.changed, false);
  assert.equal(secondPayload.job.status, "cancelled");
});

test("a normal worker signal terminates Grok and persists an interrupted result", () => {
  const fake = makeFakeEnv({ mode: "hang" });
  const cwd = makeTempGitRepo();
  const submitted = runCompanion(
    ["task", "--background", "--json", "--kill-after-ms", "20000", "--write", "interrupt worker"],
    { env: fake.env, cwd }
  );
  assert.equal(submitted.status, 0, submitted.stderr);
  const jobId = JSON.parse(submitted.stdout).jobId;
  let status;
  const spawnDeadline = Date.now() + 5000;
  do {
    status = JSON.parse(runCompanion(["status", jobId, "--json"], { env: fake.env, cwd }).stdout);
    if (status.job.childPid) break;
    sleep(50);
  } while (Date.now() < spawnDeadline);
  assert.ok(status.job.workerPid);
  assert.ok(status.job.childPid);
  process.kill(status.job.workerPid, "SIGTERM");

  const terminalDeadline = Date.now() + 5000;
  do {
    sleep(100);
    status = JSON.parse(runCompanion(["status", jobId, "--json"], { env: fake.env, cwd }).stdout);
  } while (!status.job.terminal && Date.now() < terminalDeadline);
  assert.equal(status.job.status, "failed");
  const result = JSON.parse(runCompanion(["result", jobId, "--json"], { env: fake.env, cwd }).stdout);
  assert.equal(result.payload.failure.code, "interrupted");
  assert.equal(result.payload.interruptedSignal, "SIGTERM");
});
