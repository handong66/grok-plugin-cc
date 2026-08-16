// SPEC G4: the caller gets the job handle before the run starts, a run has a
// hard deadline, and a worker that died never leaves its record on `running`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { makeFakeEnv, makeTempDir, makeTempGitRepo, runCompanion } from "./helpers.mjs";

// A pid that has certainly exited: we ran it and waited for it.
function deadPid() {
  const finished = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  return finished.pid;
}

function writeStore(jobs) {
  const store = makeTempDir("grok-orphan-store");
  fs.mkdirSync(path.join(store, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(store, "state.json"),
    `${JSON.stringify({ version: 1, owner: "grok-plugin-cc", config: { stopReviewGate: false }, jobs }, null, 2)}\n`,
    "utf8"
  );
  return store;
}

test("a task prints its job id before the run, so a call cut off at the Bash wall still has a handle", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "the answer" } });
  const result = runCompanion(["task", "say", "hi"], { env: fake.env, cwd: makeTempGitRepo() });

  assert.equal(result.status, 0, result.stderr);
  const firstLine = result.stdout.split(/\r?\n/, 1)[0];
  assert.match(firstLine, /^Job: grok-task-[\w-]+ \(running\)$/, `stdout started with: ${firstLine}`);
  // And it is still the answer that follows, not just the handle.
  assert.ok(result.stdout.includes("the answer"), result.stdout);
});

test("--json keeps a parseable envelope on stdout and announces the job on stderr", () => {
  const fake = makeFakeEnv();
  const result = runCompanion(["task", "--json", "say", "hi"], { env: fake.env, cwd: makeTempGitRepo() });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.match(result.stderr, new RegExp(`Job: ${payload.jobId} \\(running\\)`));
});

test("a wedged run is killed at its deadline and classified as timeout", () => {
  const fake = makeFakeEnv({ mode: "hang" });
  const cwd = makeTempGitRepo();
  const startedAt = Date.now();
  const result = runCompanion(["task", "--json", "--timeout-ms", "2000", "hang", "please"], {
    env: fake.env,
    cwd
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.status, 1, result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.failure.code, "timeout");
  assert.equal(payload.failure.retryable, true);
  assert.ok(elapsed < 30_000, `the deadline did not fire (took ${elapsed}ms)`);

  // The job is closed out, not left running for a worker that is already dead.
  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const { jobs } = JSON.parse(status.stdout);
  assert.equal(jobs[0].status, "failed");
  assert.equal(jobs[0].failureCode, "timeout");
});

test("a job whose worker died is reported as failed instead of running for ever", () => {
  const fake = makeFakeEnv();
  const store = writeStore([
    {
      id: "grok-task-orphan",
      kind: "task",
      status: "running",
      childPid: deadPid(),
      createdAt: "2026-07-21T12:00:00.000Z",
      updatedAt: "2026-07-21T12:00:00.000Z"
    }
  ]);

  const status = runCompanion(["status", "--json", "--all", "--state-dir", store], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(status.status, 0, status.stderr);
  const { jobs } = JSON.parse(status.stdout);
  assert.equal(jobs[0].status, "failed");
  assert.equal(jobs[0].failureCode, "worker_error");
  assert.match(jobs[0].summary, /worker died/);
});

test("a live job, and one whose worker only just started, are left alone", () => {
  const fake = makeFakeEnv();
  const store = writeStore([
    {
      id: "grok-task-alive",
      kind: "task",
      status: "running",
      childPid: process.pid,
      createdAt: "2026-07-21T12:00:00.000Z",
      updatedAt: "2026-07-21T12:00:00.000Z"
    },
    {
      id: "grok-task-just-spawned",
      kind: "task",
      status: "running",
      childPid: deadPid(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    {
      id: "grok-task-no-pid-yet",
      kind: "task",
      status: "running",
      createdAt: "2026-07-21T12:00:00.000Z",
      updatedAt: "2026-07-21T12:00:00.000Z"
    }
  ]);

  const status = runCompanion(["status", "--json", "--all", "--state-dir", store], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  const byId = Object.fromEntries(JSON.parse(status.stdout).jobs.map((job) => [job.id, job]));
  assert.equal(byId["grok-task-alive"].status, "running");
  assert.equal(byId["grok-task-just-spawned"].status, "running", "the grace period must cover a fresh spawn");
  assert.equal(byId["grok-task-no-pid-yet"].status, "running", "a record with no pid is not evidence of death");
});
