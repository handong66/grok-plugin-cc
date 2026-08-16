// SPEC G4: the caller gets the job handle before the run starts, a run has a
// hard deadline, and a worker that died never leaves its record on `running`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";

import { COMPANION, makeFakeEnv, makeTempDir, makeTempGitRepo, runCompanion } from "./helpers.mjs";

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

// --- X6: --wait must reap a worker that dies mid-wait -------------------------
// reconcileOrphanJobs ran once, before the polling loop, and the loop body only
// slept and re-read the same record. A child that was alive at the first check
// and died a second later left the caller polling for the full 15-minute
// default and then reporting the job as still running — in the one command
// whose entire purpose is waiting for that job to end.
test("status --wait notices a worker that dies during the wait", async () => {
  const fake = makeFakeEnv();
  // Alive at the first check, so the pre-loop reconciliation must leave it be,
  // and last touched long enough ago that the 15s grace period is already past.
  const worker = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
    stdio: "ignore"
  });
  const store = writeStore([
    {
      id: "grok-task-dies-mid-wait",
      kind: "task",
      status: "running",
      childPid: worker.pid,
      createdAt: "2026-07-21T12:00:00.000Z",
      updatedAt: "2026-07-21T12:00:00.000Z"
    }
  ]);

  const startedAt = Date.now();
  const waiting = new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        COMPANION,
        "status",
        "--json",
        "--wait",
        "grok-task-dies-mid-wait",
        "--state-dir",
        store,
        "--timeout-ms",
        "60000"
      ],
      { env: fake.env, cwd: makeTempGitRepo(), stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.on("exit", (code) => resolve({ code, stdout }));
  });

  // Let the wait get going, then kill the worker under it.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  worker.kill("SIGKILL");

  const result = await waiting;
  const elapsed = Date.now() - startedAt;
  assert.equal(result.code, 0, result.stdout);
  const { job } = JSON.parse(result.stdout);
  assert.equal(job.status, "failed", result.stdout);
  assert.equal(job.failureCode, "worker_error");
  assert.ok(elapsed < 30_000, `--wait polled past the death of its worker (${elapsed}ms)`);
});
