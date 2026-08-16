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

// SPEC 补充 2: the review chain — collectReviewInput, the schema,
// --json-schema, renderReviewOutput — has never run against the real CLI. All
// 41 recorded jobs were tasks, and the tool histogram holds no review at all,
// while the README's first example was `/grok:review --background`.
test("setup --self-test also drives one review end to end", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "GROK_OK" } });
  const result = runCompanion(["setup", "--self-test", "--json"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);

  assert.equal(report.selfTestReview.ok, true, JSON.stringify(report.selfTestReview));
  assert.equal(report.selfTestReview.schemaMatched, true, "the verdict must come back through --json-schema");
  assert.equal(report.selfTestReview.verdict, "needs-attention");
  assert.ok(report.selfTestReview.flagsSent.includes("--json-schema"));
  assert.ok(report.selfTestReview.flagsSent.includes("--deny"), "the review leg is read-only like the real one");
  assert.ok(
    !report.selfTestReview.flagsSent.includes("--always-approve"),
    JSON.stringify(report.selfTestReview.flagsSent)
  );
  // It went all the way through the renderer, not just the parser.
  assert.match(report.selfTestReview.renderedFirstLine, /Verdict: NEEDS ATTENTION/);
});

test("a review that comes back without a verdict fails the self-test", () => {
  // The fake CLI answers a verdict schema with a verdict object; hiding
  // --json-schema from its help makes the runtime omit the flag, so the answer
  // arrives as prose — exactly the shape that would render as "did not match
  // the expected schema" in production.
  const fake = makeFakeEnv({ extra: { GROK_FAKE_HELP_HIDE: "--json-schema" } });
  const result = runCompanion(["setup", "--self-test", "--json"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 1, "a broken review chain must not report a ready plugin");
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.selfTest.ok, true, "the task probe itself still works");
  assert.equal(report.selfTestReview.ok, false);
  assert.equal(report.selfTestReview.schemaMatched, false);
  assert.match(result.stdout, /json-schema/);
});

test("the rendered report shows both legs", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "GROK_OK" } });
  const result = runCompanion(["setup", "--self-test"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Self-test: PASS/);
  assert.match(result.stdout, /Review self-test: PASS .* verdict "needs-attention"/);
});

// external review X10: the probe raised READ_ONLY_DEGRADED_WARNING, recorded it
// in `selfTest.warnings`, and reported `Self-test: PASS` — the one line a human
// reads to decide the plugin is ready. A run that carried no explicit tool
// denial is not the run the self-test is standing in for.
test("a degraded read-only probe reports its warning next to the PASS line", () => {
  // Both spellings must be hidden: `--disallowed-tools` is an accepted alias
  // for `--deny`, so hiding one still leaves the runtime able to deny tools.
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_TEXT: "GROK_OK", GROK_FAKE_HELP_HIDE: "--deny,--disallowed-tools" }
  });
  const cwd = makeTempGitRepo();

  const report = JSON.parse(
    runCompanion(["setup", "--self-test", "--json"], { env: fake.env, cwd }).stdout
  );
  assert.equal(report.selfTest.ok, true, "the probe itself still ran");
  assert.match(report.selfTest.warnings.join("\n"), /read-only enforcement degraded/);
  assert.ok(Array.isArray(report.selfTestReview.warnings), "both legs report warnings");

  const rendered = runCompanion(["setup", "--self-test"], { env: fake.env, cwd });
  assert.match(rendered.stdout, /Self-test: PASS/);
  assert.match(rendered.stdout, /read-only enforcement degraded/);
  assert.ok(
    rendered.stdout.indexOf("Self-test: PASS") < rendered.stdout.indexOf("read-only enforcement degraded"),
    "the warning belongs under the line it qualifies"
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
