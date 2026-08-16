import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  makeFakeEnv,
  makeTempGitRepo,
  readRunArgs,
  runCompanion,
  sentPrompt,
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

test("task --write allows edits and stores a resumable job", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "answer from fake" } });
  const cwd = makeTempGitRepo();

  const result = runCompanion(["task", "--json", "--write", "do", "the", "thing"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.rawOutput, "answer from fake");
  assert.equal(payload.grokSessionId, "01a00943-0000-7000-8000-0000feedface");

  const runArgs = readRunArgs(fake);
  // SPEC G11 asked for `--permission-mode acceptEdits` here, on the condition
  // that one real write run confirmed it. It did not: on grok 1.0.3 that mode
  // cancels a headless run at its first tool call. A write run approves tool
  // execution, and a caller who wants a narrower rung names it. (B3 F2)
  assert.ok(runArgs.includes("--always-approve"), `unexpected argv: ${runArgs}`);
  assert.ok(!runArgs.includes("--permission-mode"), `unexpected argv: ${runArgs}`);
  assert.equal(sentPrompt(fake), "do the thing");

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
  assert.match(sentPrompt(fake), /app\.mjs/, "review prompt should inline the untracked file");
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

test("an unambiguous 'not logged in' still aborts before a job is created", () => {
  const fake = makeFakeEnv({ auth: "no" });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--json", "look", "around"], { env: fake.env, cwd });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.setupRequired, true);
  assert.match(payload.reason, /grok login/);

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.deepEqual(JSON.parse(status.stdout).jobs, [], "a refused run must not leave a job record");
});

test("an inconclusive auth probe runs anyway and warns", () => {
  // The 5 recorded false aborts (~35s of subagent wall clock each) were probe
  // timeouts and unrecognised non-zero exits, not real credential failures.
  const fake = makeFakeEnv({ auth: "weird", extra: { GROK_FAKE_TEXT: "ran anyway" } });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--json", "keep", "going"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.rawOutput, "ran anyway");
  assert.match(payload.warnings.join(" "), /auth probe inconclusive/);

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const [job] = JSON.parse(status.stdout).jobs;
  assert.match(job.warnings.join(" "), /auth probe inconclusive/, "the warning must survive on the job");
});

test("the availability probe is cached out of the hot path and setup refreshes it", () => {
  const fake = makeFakeEnv();
  const probeLog = path.join(fake.binDir, "probe.log");
  const env = { ...fake.env, GROK_FAKE_PROBE_LOG: probeLog };
  const cwd = makeTempGitRepo();
  const probes = () =>
    fs.existsSync(probeLog)
      ? fs.readFileSync(probeLog, "utf8").split("\n").filter((line) => line === "models").length
      : 0;

  assert.equal(runCompanion(["task", "--json", "first"], { env, cwd }).status, 0);
  assert.equal(probes(), 1, "the first run must probe once");
  assert.equal(runCompanion(["task", "--json", "second"], { env, cwd }).status, 0);
  assert.equal(probes(), 1, "a cached probe must keep `grok models` off the hot path");

  // /grok:setup is the explicit re-check surface, so it must bypass the cache.
  const setup = runCompanion(["setup", "--json"], { env, cwd });
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(probes(), 2);
  const report = JSON.parse(setup.stdout);
  assert.equal(report.auth, "yes");
  assert.deepEqual(report.models, ["fake-model-1", "fake-model-2"]);
});

test("setup reports an inconclusive probe as inconclusive, not as signed out", () => {
  const fake = makeFakeEnv({ auth: "weird" });
  const result = runCompanion(["setup", "--json"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.auth, "unknown");
  assert.equal(report.authenticated, false);
  assert.equal(report.ok, true, "an inconclusive probe must not be reported as not-ready");
  assert.match(report.guidance, /inconclusive/i);
});

test("a flag the installed CLI does not declare is dropped and recorded on the job", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_HELP_HIDE: "--verbatim,--no-memory" } });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["review", "--json"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);

  const runArgs = readRunArgs(fake);
  assert.ok(!runArgs.includes("--verbatim"), `--verbatim should have been dropped: ${runArgs}`);
  assert.ok(!runArgs.includes("--no-memory"));
  assert.deepEqual(valuesAfter(runArgs, "--deny"), ["Write", "Edit", "MultiEdit"]);

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const [job] = JSON.parse(status.stdout).jobs;
  assert.deepEqual([...job.omittedFlags].sort(), ["--no-memory", "--verbatim"]);
  assert.ok(job.grokFlags.includes("--deny"), `flag set should be recorded: ${JSON.stringify(job.grokFlags)}`);
});

test("a CLI without --deny still runs read-only but warns that enforcement is degraded", () => {
  // Silent omission is right for every other optional flag (SPEC G1-B); this
  // one carries the read-only guarantee, so the caller has to hear about it.
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_HELP_HIDE: "--deny,--disallowed-tools", GROK_FAKE_TEXT: "degraded but ran" }
  });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--json", "look", "around"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.match(payload.warnings.join(" "), /read-only enforcement degraded/);

  const runArgs = readRunArgs(fake);
  assert.deepEqual(valuesAfter(runArgs, "--deny"), [], "an undeclared flag must not be sent anyway");
  assert.ok(!runArgs.includes("--always-approve"), "a degraded read-only run must still withhold --always-approve");

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const [job] = JSON.parse(status.stdout).jobs;
  assert.match(job.warnings.join(" "), /read-only enforcement degraded/, "the warning must survive on the job");
  assert.ok(job.omittedFlags.includes("--deny"), `job should record the omission: ${JSON.stringify(job)}`);
});

test("a write-mode run on the same CLI is not reported as degraded", () => {
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_HELP_HIDE: "--deny,--disallowed-tools", GROK_FAKE_TEXT: "wrote things" }
  });
  const result = runCompanion(["task", "--json", "--write", "fix", "it"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.warnings, undefined, `write mode never asked for --deny: ${JSON.stringify(payload.warnings)}`);
});

test("the capability probe is cached per CLI version", () => {
  const fake = makeFakeEnv();
  const probeLog = path.join(fake.binDir, "probe.log");
  const env = { ...fake.env, GROK_FAKE_PROBE_LOG: probeLog };
  const cwd = makeTempGitRepo();
  const helpProbes = () =>
    fs.existsSync(probeLog)
      ? fs.readFileSync(probeLog, "utf8").split("\n").filter((line) => line === "help").length
      : 0;

  assert.equal(runCompanion(["task", "--json", "first"], { env, cwd }).status, 0);
  assert.equal(runCompanion(["task", "--json", "second"], { env, cwd }).status, 0);
  assert.equal(helpProbes(), 1, "`grok --help` must be parsed once per CLI version, not per run");
});

test("a job id that cannot be found reports where the runtime actually looked", () => {
  // SPEC M1/G7: `result task-mrun64f7-8a4csf` once answered "No job found" while
  // the job sat on disk in another plugin's data dir, and nothing in the output
  // said which store had been searched.
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  assert.equal(runCompanion(["task", "--json", "leave", "a", "trace"], { env: fake.env, cwd }).status, 0);

  const missing = runCompanion(["status", "task-mrun64f7-8a4csf"], { env: fake.env, cwd });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /No job found with id task-mrun64f7-8a4csf/);
  assert.match(missing.stdout, new RegExp(fake.stateDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(missing.stdout, /1 job/);
  assert.match(missing.stdout, /grok-task-/, "the recent ids must be listed so the caller can retry");
  assert.match(missing.stdout, /another plugin/i, "a foreign-looking id must say so");
});

test("job ids are namespaced to this runtime", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--json", "hello"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).jobId, /^grok-task-/);
});

test("cancel reports when there is nothing to cancel", () => {
  const fake = makeFakeEnv();
  const result = runCompanion(["cancel"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No running Grok job to cancel/);
});
