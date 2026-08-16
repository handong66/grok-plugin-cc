import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  COMPANION,
  makeFakeEnv,
  makeTempDir,
  makeTempGitRepo,
  runCompanion,
  sentPrompt
} from "./helpers.mjs";

// SPEC G7: the job store location has to be visible and overridable, and a job
// has to be identifiable from its preview. The 2026-07-21 dead end was a caller
// searching the wrong store for a job that was on disk the whole time.
test("an XML-tagged prompt is identifiable in the job list", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "done" } });
  const cwd = makeTempGitRepo();
  const promptPath = path.join(cwd, "prompt.md");
  fs.writeFileSync(
    promptPath,
    "<task>\nInvestigate the false negative in the auth probe.\n</task>\n",
    "utf8"
  );

  const run = runCompanion(["task", "--json", "--prompt-file", promptPath], { env: fake.env, cwd });
  assert.equal(run.status, 0, run.stderr);
  const { jobId } = JSON.parse(run.stdout);

  const status = runCompanion(["status", "--json", jobId], { env: fake.env, cwd });
  const { job } = JSON.parse(status.stdout);
  assert.match(job.promptPreview, /false negative in the auth probe/);
  assert.notEqual(job.promptPreview, "<task>", "the preview must not be the bare opening tag");

  const detail = runCompanion(["status", jobId], { env: fake.env, cwd });
  assert.match(detail.stdout, /Prompt: Investigate the false negative/);

  // The same preview is what the resume prompt offers the user.
  const candidate = runCompanion(["task-resume-candidate"], { env: fake.env, cwd });
  assert.match(candidate.stdout, /false negative in the auth probe/);
});

test("each job records the store it was written to", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const run = runCompanion(["task", "--json", "where", "am", "i"], { env: fake.env, cwd });
  const { jobId } = JSON.parse(run.stdout);
  const status = runCompanion(["status", "--json", jobId], { env: fake.env, cwd });
  const { job } = JSON.parse(status.stdout);
  assert.ok(job.stateDir.startsWith(fake.stateDir), `job should record its store, got ${job.stateDir}`);
  assert.ok(fs.existsSync(path.join(job.stateDir, "state.json")));
});

test("--state-dir pins the store and status finds the job there", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "pinned" } });
  const cwd = makeTempGitRepo();
  const pinned = makeTempDir("grok-pinned-store");

  const run = runCompanion(["task", "--json", "--state-dir", pinned, "pin", "me"], {
    env: fake.env,
    cwd
  });
  assert.equal(run.status, 0, run.stderr);
  const { jobId } = JSON.parse(run.stdout);
  assert.ok(fs.existsSync(path.join(pinned, "state.json")), "the pinned store must hold the state file");

  // Without the override the same repository has no such job…
  const unpinned = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.deepEqual(JSON.parse(unpinned.stdout).jobs, []);

  // …and with it, the job is found again.
  const pinnedStatus = runCompanion(["status", "--json", "--all", "--state-dir", pinned], {
    env: fake.env,
    cwd
  });
  assert.equal(JSON.parse(pinnedStatus.stdout).jobs[0].id, jobId);
});

// B2 review finding F1: `--state-dir` used to be matched anywhere in the token
// stream, so a prompt that merely named the flag lost two words and wrote its
// job into `<cwd>/<next word>` — the caller then searched the normal store and
// found nothing, which is the 2026-07-21 dead end G7 exists to close.
test("a prompt that mentions --state-dir keeps its words and its store", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "explained" } });
  const cwd = makeTempGitRepo();

  const run = runCompanion(["task", "--json", "explain", "the", "--state-dir", "flag"], {
    env: fake.env,
    cwd
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(sentPrompt(fake), "explain the --state-dir flag");

  // The job is in the store the caller would look in, not in `<cwd>/flag`.
  const { jobId } = JSON.parse(run.stdout);
  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.deepEqual(
    JSON.parse(status.stdout).jobs.map((job) => job.id),
    [jobId]
  );
  assert.equal(fs.existsSync(path.join(cwd, "flag")), false, "no store may be created from prompt text");
});

test("--state-dir still works among the leading options, even behind a value flag", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const pinned = makeTempDir("grok-pinned-after-value-flag");

  const run = runCompanion(
    ["task", "--json", "--model", "fake-model-1", "--state-dir", pinned, "pin", "me"],
    { env: fake.env, cwd }
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(sentPrompt(fake), "pin me");
  assert.ok(fs.existsSync(path.join(pinned, "state.json")));
});

// B3 review finding F1: the value flags added in B3 (`--threat-model` on the
// two review commands, `--permission-mode` on task) were declared to
// `parseFlags` but not to the set `takeStateDir` steps over, so the scan
// advanced one token past them, took their value for the first positional and
// stopped — a trailing `--state-dir <path>` was then dropped in silence and the
// job went to the default store. Same class as NB1-1: the caller's own pin,
// discarded without a word.
test("--state-dir survives behind --threat-model on a review", () => {
  const fake = makeFakeEnv({ mode: "review-json" });
  const cwd = makeTempGitRepo();
  const pinned = makeTempDir("grok-pinned-after-threat-model");

  const run = runCompanion(
    ["review", "--json", "--threat-model", "local only, no network", "--state-dir", pinned],
    { env: fake.env, cwd }
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(
    fs.existsSync(path.join(pinned, "state.json")),
    "the pinned store must hold the review job"
  );

  // `review --json` carries no job id, so the stores answer instead: the job is
  // in the one the caller pinned and nowhere else.
  const unpinned = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.deepEqual(JSON.parse(unpinned.stdout).jobs, [], "nothing may leak into the default store");
  const pinnedStatus = runCompanion(["status", "--json", "--all", "--state-dir", pinned], {
    env: fake.env,
    cwd
  });
  const pinnedJobs = JSON.parse(pinnedStatus.stdout).jobs;
  assert.equal(pinnedJobs.length, 1);
  assert.equal(pinnedJobs[0].kind, "review");
  // And the threat model still reached the reviewer: the flag is consumed by
  // review, not eaten by the state-dir scan.
  assert.match(sentPrompt(fake), /local only, no network/);
});

test("--state-dir survives behind --permission-mode on a write task", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "wrote it" } });
  const cwd = makeTempGitRepo();
  const pinned = makeTempDir("grok-pinned-after-permission-mode");

  const run = runCompanion(
    ["task", "--json", "--write", "--permission-mode", "acceptEdits", "--state-dir", pinned, "do", "it"],
    { env: fake.env, cwd }
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(sentPrompt(fake), "do it");
  assert.ok(fs.existsSync(path.join(pinned, "state.json")), "the pinned store must hold the job");

  const { jobId } = JSON.parse(run.stdout);
  const unpinned = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.deepEqual(JSON.parse(unpinned.stdout).jobs, [], "nothing may leak into the default store");
  const pinnedStatus = runCompanion(["status", "--json", jobId, "--state-dir", pinned], {
    env: fake.env,
    cwd
  });
  assert.equal(JSON.parse(pinnedStatus.stdout).job.permissionMode, "acceptEdits");
});

// The two flags above went missing because the value-flag list was written
// twice: once per subcommand for `parseFlags`, once as the union
// `takeStateDir` walks. The union is now derived from the per-subcommand
// lists, and this keeps it that way — an inline `valueFlags: [...]` at a call
// site is exactly how the two drift apart again.
test("no subcommand declares its value flags inline", () => {
  const source = fs.readFileSync(COMPANION, "utf8");
  const declarations = [...source.matchAll(/valueFlags:\s*(.)/g)].map((match) => match[1]);
  assert.ok(declarations.length > 0, "the scan must actually find the parseFlags specs");
  for (const next of declarations) {
    assert.notEqual(
      next,
      "[",
      "value flags must come from a shared *_VALUE_FLAGS constant that feeds VALUE_FLAGS_ACROSS_SUBCOMMANDS"
    );
  }
});

// B2 fix-round-1 regression NB1-1: restricting the flag to the leading option
// run dropped `result <id> --state-dir <path>` without a word — the exact order
// a caller writes when a job is on disk in a store they cannot address, i.e.
// the G7 escape hatch failing in the one situation it exists for. Subcommands
// that carry no prompt take the flag in any position.
test("status/result/cancel take --state-dir after the job id", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "trailing pin" } });
  const cwd = makeTempGitRepo();
  const pinned = makeTempDir("grok-trailing-store");

  const run = runCompanion(["task", "--json", "--state-dir", pinned, "hi"], { env: fake.env, cwd });
  assert.equal(run.status, 0, run.stderr);
  const { jobId } = JSON.parse(run.stdout);

  const status = runCompanion(["status", "--json", jobId, "--state-dir", pinned], {
    env: fake.env,
    cwd
  });
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.equal(JSON.parse(status.stdout).job.id, jobId);

  const result = runCompanion(["result", jobId, "--state-dir", pinned], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /trailing pin/);

  // cancel finds the job too (it is finished, so it declines rather than 404s).
  const cancel = runCompanion(["cancel", jobId, "--state-dir", pinned], { env: fake.env, cwd });
  assert.match(cancel.stdout, new RegExp(`${jobId} is already completed`));
  assert.doesNotMatch(cancel.stdout, /No job found/);
});

test("a trailing --state-dir without a path is refused, not dropped", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const pinned = makeTempDir("grok-trailing-typo");

  const run = runCompanion(["task", "--json", "--state-dir", pinned, "hi"], { env: fake.env, cwd });
  const { jobId } = JSON.parse(run.stdout);

  // The misuse the caller must never have to guess at: the store is named
  // nowhere, so answering "No job found (searched the default store)" would
  // send them round the same loop again.
  const typo = runCompanion(["result", jobId, "--state-dir"], { env: fake.env, cwd });
  assert.equal(typo.status, 1);
  assert.match(typo.stdout, /--state-dir requires a path/);
  assert.doesNotMatch(typo.stdout, /No job found/);
});

test("--state-dir in front of the subcommand pins the store", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const pinned = makeTempDir("grok-global-store");

  const run = runCompanion(["--state-dir", pinned, "task", "--json", "ahead", "of", "task"], {
    env: fake.env,
    cwd
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(sentPrompt(fake), "ahead of task");
  const { jobId } = JSON.parse(run.stdout);
  const pinnedStatus = runCompanion(["--state-dir", pinned, "status", "--json", "--all"], {
    env: fake.env,
    cwd
  });
  assert.equal(JSON.parse(pinnedStatus.stdout).jobs[0].id, jobId);
});

test("GROK_COMPANION_STATE_DIR does the same without a flag", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const pinned = makeTempDir("grok-env-store");
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: pinned };

  assert.equal(runCompanion(["task", "--json", "env", "pin"], { env, cwd }).status, 0);
  assert.ok(fs.existsSync(path.join(pinned, "state.json")));
  const report = JSON.parse(runCompanion(["setup", "--json"], { env, cwd }).stdout);
  assert.equal(report.stateDir, pinned, "setup must report the store actually in use");
});
