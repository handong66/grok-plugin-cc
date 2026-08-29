import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { makeFakeEnv, makeTempGitRepo, runCompanion, runStopGateHook, sentPrompt } from "./helpers.mjs";
import { collectReviewInput } from "../plugins/grok/scripts/lib/git.mjs";

// The stop gate is the fail-closed surface: it is the only path that can hold a
// session open, it was 100% broken by the NotebookEdit deny rule, and G3 changed
// which availability verdicts let it run. None of that was executed by a test.

function enableGate(env, cwd) {
  const result = runCompanion(["setup", "--json", "--enable-review-gate"], { env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.stopReviewGate, true, "the gate must be on before the hook is exercised");
  return report;
}

function hookInput(cwd, overrides = {}) {
  return {
    cwd,
    session_id: "claude-session-stop-gate",
    last_assistant_message: "I changed grokcli.mjs and did not run the tests.",
    ...overrides
  };
}

function decisionOf(result) {
  const text = String(result.stdout ?? "").trim();
  return text ? JSON.parse(text) : null;
}

test("a running stop-gate job for the same submitted diff is reused", () => {
  const fake = makeFakeEnv({ mode: "hang" });
  const cwd = makeTempGitRepo();
  enableGate(fake.env, cwd);
  const snapshot = collectReviewInput(cwd, { scope: "auto" }).input;
  const diffHash = createHash("sha256").update(`no-head\0${snapshot}`).digest("hex");
  const env = {
    ...fake.env,
    GROK_COMPANION_JOB_ORIGIN: "stop-gate",
    GROK_COMPANION_DIFF_HASH: diffHash
  };
  const submitted = runCompanion(
    ["task", "--background", "--json", "--kill-after-ms", "20000", "--write", "existing gate"],
    { env, cwd }
  );
  assert.equal(submitted.status, 0, submitted.stderr);
  const jobId = JSON.parse(submitted.stdout).jobId;

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(jobId));
  const jobs = JSON.parse(runCompanion(["status", "--all", "--json"], { env: fake.env, cwd }).stdout).jobs;
  assert.equal(jobs.length, 1, "the hook must not submit a duplicate job for the same diff");
  assert.equal(jobs[0].origin, "stop-gate");
  assert.equal(jobs[0].diffHash, diffHash);
  runCompanion(["cancel", jobId], { env: fake.env, cwd });
});

test("an inconclusive auth probe no longer disables the stop gate", () => {
  // Before G3 the hook bailed on anything that was not a confirmed sign-in, so
  // one flaky `grok models` silently turned the gate off for that stop.
  const fake = makeFakeEnv({ auth: "weird", extra: { GROK_FAKE_TEXT: "BLOCK: tests were not run" } });
  const cwd = makeTempGitRepo();
  enableGate(fake.env, cwd);

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(
    result.stderr,
    /not set up for the review gate/,
    "an 'unknown' verdict must not be reported as not-set-up"
  );

  const decision = decisionOf(result);
  assert.equal(decision?.decision, "block", `expected a block decision, got ${result.stdout}`);
  assert.match(decision.reason, /tests were not run/);

  // The review really ran: it left a job record behind.
  const jobs = JSON.parse(runCompanion(["status", "--json", "--all"], { env: fake.env, cwd }).stdout).jobs;
  assert.equal(jobs.length, 1, `the gate should have run one review job: ${JSON.stringify(jobs)}`);
  assert.equal(jobs[0].kind, "task");
});

test("an ALLOW verdict from the gate emits no decision", () => {
  const fake = makeFakeEnv({ auth: "weird", extra: { GROK_FAKE_TEXT: "ALLOW: nothing to fix" } });
  const cwd = makeTempGitRepo();
  enableGate(fake.env, cwd);

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "", "an allowed stop must stay silent on stdout");

  // Silence has two causes — an ALLOW verdict and an early bail — so pin down
  // which one this was.
  const jobs = JSON.parse(runCompanion(["status", "--json", "--all"], { env: fake.env, cwd }).stdout).jobs;
  assert.equal(jobs.length, 1, "the silence must come from a review that ran, not from a skipped gate");
  assert.equal(jobs[0].status, "completed");
  assert.match(sentPrompt(fake), /export const value = 42/, "the gate prompt must carry the submission-time diff snapshot");
});

test("an unambiguous 'not signed in' still disables the gate instead of blocking the stop", () => {
  const fake = makeFakeEnv({ auth: "no" });
  const cwd = makeTempGitRepo();
  enableGate(fake.env, cwd);

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(decisionOf(result), null, "a signed-out CLI must never block the user's stop");
  assert.match(result.stderr, /not set up for the review gate/);
  assert.match(result.stderr, /grok:setup/);

  const jobs = JSON.parse(runCompanion(["status", "--json", "--all"], { env: fake.env, cwd }).stdout).jobs;
  assert.deepEqual(jobs, [], "the gate must not start a review it cannot run");
});

test("a disabled gate never probes and never decides", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const probeLog = path.join(fake.binDir, "probe.log");
  const env = { ...fake.env, GROK_FAKE_PROBE_LOG: probeLog };

  const result = runStopGateHook(hookInput(cwd), { env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(decisionOf(result), null);
  assert.equal(fs.existsSync(probeLog), false, "a disabled gate must not pay for an availability probe");
});

// SPEC G9: four of the five non-ALLOW paths were infrastructure failures, not
// verdicts, and every one of them blocked the user's stop.

test("a failed review run is inconclusive, not a block", () => {
  const fake = makeFakeEnv({ mode: "fail", auth: "yes" });
  const cwd = makeTempGitRepo();
  enableGate(fake.env, cwd);

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(decisionOf(result), null, "a broken review must never hold the session open");
  assert.match(result.stderr, /inconclusive/i);
  assert.match(result.stderr, /grok:setup --disable-review-gate/, "the escape hatch must be one the user can run");
  assert.doesNotMatch(result.stderr, /--wait manually/, "`--wait` is a Claude Code flag, not a companion one");
});

test("an answer that is neither ALLOW nor BLOCK is inconclusive", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "Looks fine to me, I suppose." } });
  const cwd = makeTempGitRepo();
  enableGate(fake.env, cwd);

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(decisionOf(result), null, "an unparsable verdict is not a finding");
  assert.match(result.stderr, /unrecognised_verdict/);
});

test("an empty review answer is inconclusive", () => {
  const fake = makeFakeEnv({ mode: "empty" });
  const cwd = makeTempGitRepo();
  enableGate(fake.env, cwd);

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(decisionOf(result), null);
  assert.match(result.stderr, /inconclusive \(empty_output\)/);
});

test("two inconclusive runs in a row disable the gate and say how to re-enable it", () => {
  const fake = makeFakeEnv({ mode: "fail" });
  const cwd = makeTempGitRepo();
  enableGate(fake.env, cwd);

  const first = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.match(first.stderr, /Inconclusive run 1 of 2/);
  assert.equal(
    JSON.parse(runCompanion(["setup", "--json"], { env: fake.env, cwd }).stdout).stopReviewGate,
    true,
    "one bad run is not enough to turn the gate off"
  );

  const second = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(decisionOf(second), null);
  assert.match(second.stderr, /disabled after 2 consecutive inconclusive runs/);
  assert.match(second.stderr, /grok:setup --enable-review-gate/);
  assert.equal(
    JSON.parse(runCompanion(["setup", "--json"], { env: fake.env, cwd }).stdout).stopReviewGate,
    false,
    "the breaker must actually flip the config"
  );

  // And with the gate off the next stop costs nothing at all.
  const third = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(third.stdout.trim(), "");
  assert.doesNotMatch(third.stderr, /inconclusive/i);
});

test("a run that reaches a verdict resets the breaker", () => {
  const cwd = makeTempGitRepo();
  const broken = makeFakeEnv({ mode: "fail" });
  enableGate(broken.env, cwd);
  runStopGateHook(hookInput(cwd), { env: broken.env, cwd });

  // Same store, a working CLI, one real BLOCK verdict.
  const working = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "BLOCK: tests were not run" } });
  const env = { ...working.env, GROK_COMPANION_DATA_DIR: broken.stateDir };
  assert.equal(decisionOf(runStopGateHook(hookInput(cwd), { env, cwd }))?.decision, "block");

  // The next infrastructure failure is streak 1 again, not 2.
  const again = runStopGateHook(hookInput(cwd), { env: broken.env, cwd });
  assert.match(again.stderr, /Inconclusive run 1 of 2/);
  assert.equal(
    JSON.parse(runCompanion(["setup", "--json"], { env: broken.env, cwd }).stdout).stopReviewGate,
    true
  );
});

// SPEC X6: with the gate off the hook's one useful output — "job <id> is still
// running" — went to stderr, which reaches neither the model nor the
// transcript: 348 recorded Stop records carry an empty hook content field.
test("a still-running job is reported as a non-blocking hook payload", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const store = JSON.parse(runCompanion(["setup", "--json"], { env: fake.env, cwd }).stdout).stateDir;
  fs.mkdirSync(path.join(store, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(store, "state.json"),
    JSON.stringify({
      version: 1,
      owner: "grok-plugin-cc",
      config: { stopReviewGate: false },
      jobs: [
        {
          id: "grok-task-live",
          kind: "task",
          status: "running",
          sessionId: "claude-session-stop-gate",
          childPid: process.pid,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ]
    }),
    "utf8"
  );

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const payload = decisionOf(result);
  assert.ok(payload, "the note must reach the model, not just stderr");
  assert.equal(payload.decision, undefined, "reporting a running job must never block the stop");
  assert.match(payload.systemMessage, /grok-task-live is still running/);
  assert.match(payload.systemMessage, /grok:cancel grok-task-live/);
});

test("a repository that never used the plugin does no work at all", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const probeLog = path.join(fake.binDir, "probe-untouched.log");
  const result = runStopGateHook(hookInput(cwd), {
    env: { ...fake.env, GROK_FAKE_PROBE_LOG: probeLog },
    cwd
  });
  assert.equal(result.stdout.trim(), "");
  assert.equal(result.stderr.trim(), "");
  assert.equal(fs.existsSync(probeLog), false);
});

test("a store from before the gate marker keeps its enabled gate", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "BLOCK: tests were not run" } });
  const cwd = makeTempGitRepo();
  const store = enableGate(fake.env, cwd).stateDir;

  // Exactly the shape a 0.1.1 store has: config says on, no marker file.
  fs.rmSync(path.join(store, "gate-enabled"), { force: true });

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(decisionOf(result)?.decision, "block", "the config must win when no marker exists");
  assert.equal(fs.readFileSync(path.join(store, "gate-enabled"), "utf8").trim(), "1", "and be healed");
});

test("an unreadable job store degrades the gate instead of throwing at the user", () => {
  // getConfig/listJobs now throw when the store belongs to another plugin (M1).
  // The hook reaches both before it ever looks at availability, so that throw
  // must not surface as an unhandled stack, and must never become a block.
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const report = enableGate(fake.env, cwd);

  const stateFile = path.join(report.stateDir, "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, owner: "opencode-plugin-cc" }), "utf8");

  const result = runStopGateHook(hookInput(cwd), { env: fake.env, cwd });
  assert.equal(decisionOf(result), null, "a broken store must not be able to block the stop");
  assert.match(result.stderr, /opencode-plugin-cc/, "the reason must name the conflicting owner");
  assert.doesNotMatch(result.stderr, /\n\s+at /, `the hook must not leak a stack trace: ${result.stderr}`);
});
