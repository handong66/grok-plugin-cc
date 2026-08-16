import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeFakeEnv, makeTempGitRepo, runCompanion, runStopGateHook } from "./helpers.mjs";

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
