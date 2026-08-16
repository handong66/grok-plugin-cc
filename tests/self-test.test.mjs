import assert from "node:assert/strict";
import { test } from "node:test";

import { makeFakeEnv, makeTempGitRepo, ranGrok, runCompanion } from "./helpers.mjs";

// SPEC 补充 1: run once on 2026-08-15 this would have surfaced the NotebookEdit
// incompatibility that made every read-only path fail for two days. Instead the
// user discovered it, wrote a memo, and bypassed the plugin for the rest of the
// audit. The probe must use the flag set the runtime actually sends.
test("setup --self-test runs a bounded read-only probe with the real flag set", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "GROK_OK" } });
  const result = runCompanion(["setup", "--self-test", "--json"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.selfTest.ok, true);
  assert.equal(report.selfTest.markerSeen, true);
  assert.ok(report.selfTest.flagsSent.includes("--deny"), JSON.stringify(report.selfTest.flagsSent));
  assert.ok(report.selfTest.flagsSent.includes("--max-turns"));
  assert.ok(
    !report.selfTest.flagsSent.includes("--always-approve"),
    "the probe must be read-only, like the paths it is standing in for"
  );
});

test("setup without --self-test never spends a Grok turn", () => {
  const fake = makeFakeEnv();
  assert.equal(runCompanion(["setup", "--json"], { env: fake.env, cwd: makeTempGitRepo() }).status, 0);
  assert.equal(ranGrok(fake), false, "a plain setup must stay a probe-only surface");
});

test("a self-test failure names the argument the CLI rejected and exits non-zero", () => {
  const fake = makeFakeEnv({ mode: "usage-error" });
  const result = runCompanion(["setup", "--self-test", "--json"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 1, "a failing self-test must not report a ready plugin");
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.selfTest.ok, false);
  assert.equal(report.selfTest.failure.code, "unsupported_cli_flag");
  assert.match(report.selfTest.failure.guidance, /grok:setup/);
  assert.match(report.selfTest.offendingArgument, /^--/);
  assert.match(report.selfTest.stderrTail, /a value is required/);
});

test("the rendered self-test report is readable without --json", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "GROK_OK" } });
  const result = runCompanion(["setup", "--self-test"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Self-test: PASS/);
  assert.match(result.stdout, /--deny/);
});

test("a self-test on a CLI that rejects a deny rule reports that rule", () => {
  // The fake CLI reproduces grok 1.0.3's `unsupported tool prefix` rejection,
  // so a deny set containing an unknown prefix fails exactly as it did in
  // production. GROK_FAKE_DENY_UNSUPPORTED makes one of our own rules unknown.
  const fake = makeFakeEnv({ extra: { GROK_FAKE_DENY_UNSUPPORTED: "MultiEdit" } });
  const result = runCompanion(["setup", "--self-test", "--json"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.selfTest.ok, false);
  assert.equal(report.selfTest.failure.code, "unsupported_cli_flag");
  assert.match(report.selfTest.stderrTail, /unsupported tool prefix: MultiEdit/);
});
