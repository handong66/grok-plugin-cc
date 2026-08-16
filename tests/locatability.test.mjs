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

// --- A store this plugin may not read (SPEC G7 item 3) -----------------------
// `--state-dir` exists so a caller hunting a lost job can point the runtime at
// another store; the not-found diagnostic actively suggests sibling plugins. So
// landing on a store owned by one of them is an expected move, and it has to
// come back as an answer — not as the Node stack the stop gate was already
// hardened against.
function makeForeignStore(owner, jobs = []) {
  const dir = makeTempDir(`grok-store-${owner}`);
  fs.mkdirSync(path.join(dir, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "state.json"),
    `${JSON.stringify({ version: 1, owner, config: {}, jobs }, null, 2)}\n`,
    "utf8"
  );
  return dir;
}

const STACK_LINE = /\n\s+at .+:\d+:\d+/;

test("a store owned by another plugin is refused with a diagnostic, not a stack", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const foreign = makeForeignStore("opencode-plugin-cc");

  for (const args of [
    ["status", "--all", "--state-dir", foreign],
    ["status", "grok-task-whatever", "--state-dir", foreign],
    ["result", "--state-dir", foreign],
    ["cancel", "--state-dir", foreign],
    // task keeps its prompt verbatim, so the pin has to lead (B2 fix round 2).
    ["task", "--state-dir", foreign, "hello"]
  ]) {
    const run = runCompanion(args, { env: fake.env, cwd });
    const output = `${run.stdout}\n${run.stderr}`;
    assert.equal(run.status, 1, `${args.join(" ")}: ${output}`);
    assert.doesNotMatch(output, STACK_LINE, `${args.join(" ")} printed a stack trace`);
    assert.match(run.stdout, /belongs to opencode-plugin-cc/, args.join(" "));
    // The message must name the mechanism that actually chose the store.
    assert.match(run.stdout, /selected by --state-dir/, args.join(" "));
    assert.doesNotMatch(
      run.stdout,
      /GROK_COMPANION_DATA_DIR/,
      `${args.join(" ")} blamed a variable that had nothing to do with it`
    );
  }

  // A refused store is left exactly as it was found.
  assert.deepEqual(fs.readdirSync(path.join(foreign, "jobs")), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(foreign, "state.json"), "utf8")).owner, "opencode-plugin-cc");
});

test("the refusal names GROK_COMPANION_STATE_DIR when the variable pinned the store", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const foreign = makeForeignStore("codex-plugin-cc");
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: foreign };

  const run = runCompanion(["status", "--all"], { env, cwd });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /selected by GROK_COMPANION_STATE_DIR/);
  assert.match(run.stdout, /Unset GROK_COMPANION_STATE_DIR/);
  assert.doesNotMatch(run.stdout, /--state-dir \(/);
});

test("the refusal names GROK_COMPANION_DATA_DIR when that root derived the store", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  // Seed the store this repository resolves to inside the plugin data root,
  // then stamp it with somebody else's owner.
  assert.equal(runCompanion(["task", "--json", "seed"], { env: fake.env, cwd }).status, 0);
  const report = JSON.parse(runCompanion(["setup", "--json"], { env: fake.env, cwd }).stdout);
  const stateFile = path.join(report.stateDir, "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, owner: "opencode-plugin-cc" }), "utf8");

  const run = runCompanion(["status", "--all"], { env: fake.env, cwd });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /derived from GROK_COMPANION_DATA_DIR/);
  assert.doesNotMatch(run.stdout, /selected by --state-dir/);
});

test("setup --json still prints an envelope when the store belongs to another plugin", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const foreign = makeForeignStore("opencode-plugin-cc");

  const run = runCompanion(["setup", "--json", "--state-dir", foreign], { env: fake.env, cwd });
  assert.equal(run.status, 1, run.stderr);
  assert.doesNotMatch(`${run.stdout}\n${run.stderr}`, STACK_LINE);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, false, "a store nothing can read is not a working setup");
  assert.equal(report.stateStoreError.code, "foreign_state_store");
  assert.equal(report.stateStoreError.owner, "opencode-plugin-cc");
  assert.equal(report.stateStoreError.selectedBy, "--state-dir");
  // The CLI half of the report survives: setup is the diagnostic surface.
  assert.equal(report.grokAvailable, true);

  const text = runCompanion(["setup", "--state-dir", foreign], { env: fake.env, cwd });
  assert.match(text.stdout, /Job store: UNUSABLE/);
});

// --- SPEC G7 item 1: say where the job actually is ---------------------------
// 2026-07-21 searched an empty store while the job sat on disk in another one.
// Reporting the store that holds the id is what turns "No job found" from a
// dead end into a next step.
function seedSiblingStore(homeDir, pluginDir, storeName, state) {
  const store = path.join(homeDir, ".claude", "plugins", "data", pluginDir, "state", storeName);
  fs.mkdirSync(path.join(store, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(store, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return store;
}

test("a missing id is looked for in sibling state roots and reported where it is", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const jobId = "grok-task-elsewhere-1";
  const elsewhere = seedSiblingStore(fake.homeDir, "grok-inline", "other-repo-deadbeef", {
    version: 1,
    owner: "grok-plugin-cc",
    config: {},
    jobs: [{ id: jobId, status: "completed", endedAt: "2026-07-21T12:43:07.000Z" }]
  });

  const run = runCompanion(["status", jobId], { env: fake.env, cwd });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /No job found/);
  assert.match(run.stdout, new RegExp(`Found it in another store: ${elsewhere}`));
  assert.match(run.stdout, /status completed/);
  assert.match(run.stdout, new RegExp(`Re-run with --state-dir ${elsewhere}`));

  // And the pointer it gives actually works.
  const pinned = runCompanion(["status", "--json", jobId, "--state-dir", elsewhere], {
    env: fake.env,
    cwd
  });
  assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
  assert.equal(JSON.parse(pinned.stdout).job.id, jobId);
});

test("a job in another plugin's store is named as that plugin's to answer", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const jobId = "task-mrun64f7-8a4csf";
  const store = seedSiblingStore(fake.homeDir, "opencode-inline", "director-intent-68138aa3", {
    version: 1,
    owner: "opencode-plugin-cc",
    config: {},
    jobs: [{ id: jobId, status: "completed", endedAt: "2026-07-21T12:43:07.000Z" }]
  });

  const run = runCompanion(["result", jobId], { env: fake.env, cwd });
  assert.equal(run.status, 1);
  assert.match(run.stdout, new RegExp(`Found it in another store: ${store}`));
  assert.match(run.stdout, /owner opencode-plugin-cc/);
  assert.match(run.stdout, /ask that plugin's companion/);
  assert.doesNotMatch(run.stdout, new RegExp(`Re-run with --state-dir ${store}`));
});

test("when the id is in no store the scan says so instead of staying silent", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  seedSiblingStore(fake.homeDir, "grok-inline", "other-repo-cafebabe", {
    version: 1,
    owner: "grok-plugin-cc",
    config: {},
    jobs: [{ id: "grok-task-something-else", status: "completed" }]
  });

  const run = runCompanion(["status", "grok-task-nowhere"], { env: fake.env, cwd });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /Also scanned 1 other job store/);
  assert.doesNotMatch(run.stdout, /Found it in another store/);
});

// --- X1: an ownerless store belongs to nobody until we can prove otherwise ---
// The owner field arrived in 0.2.0, so most stores on a machine that has run
// this family of companions carry none (40 of 51 here). Adopting one because it
// happens to be silent is how another plugin's store gets rebranded, its running
// jobs failed and — past the 50-job cap — its payload/prompt/log files deleted,
// all at exit 0.
test("an ownerless store outside our roots is refused, and never offered as a pin", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const jobId = "task-mrun64f7-8a4csf";
  // A store shaped exactly like a 0.1-era sibling: no owner, a top-level key
  // this runtime knows nothing about, and a running job whose worker is gone.
  const store = seedSiblingStore(fake.homeDir, "opencode-inline", "director-intent-68138aa3", {
    version: 1,
    config: { stopReviewGate: false },
    cursor: { lastSession: "keep-me" },
    jobs: [
      { id: jobId, status: "completed", endedAt: "2026-07-21T12:43:07.000Z" },
      {
        id: "task-mrun64f7-running",
        status: "running",
        childPid: 999_999,
        updatedAt: "2026-07-21T12:00:00.000Z"
      }
    ]
  });
  const stateFile = path.join(store, "state.json");
  const before = fs.readFileSync(stateFile);

  const miss = runCompanion(["result", jobId], { env: fake.env, cwd });
  assert.equal(miss.status, 1);
  assert.match(miss.stdout, new RegExp(`Found it in another store: ${store}`));
  assert.match(miss.stdout, /owner unknown/);
  assert.match(miss.stdout, /unclaimed/);
  assert.match(miss.stdout, /opencode-inline/);
  assert.doesNotMatch(
    miss.stdout,
    new RegExp(`Re-run with --state-dir ${store}`),
    "an unclaimed store must never be advertised as a pin target"
  );

  // And if a caller points at it anyway, the store is read-only to us.
  for (const args of [
    ["status", "--all", "--state-dir", store],
    ["result", jobId, "--state-dir", store],
    ["cancel", "task-mrun64f7-running", "--state-dir", store],
    ["task", "--state-dir", store, "hello"]
  ]) {
    const run = runCompanion(args, { env: fake.env, cwd });
    const output = `${run.stdout}\n${run.stderr}`;
    assert.equal(run.status, 1, `${args.join(" ")}: ${output}`);
    assert.doesNotMatch(output, STACK_LINE, `${args.join(" ")} printed a stack trace`);
    assert.match(run.stdout, /carries no owner field/, args.join(" "));
    assert.match(run.stdout, /selected by --state-dir/, args.join(" "));
  }

  assert.deepEqual(
    fs.readFileSync(stateFile),
    before,
    "a store we do not own must be byte-identical after we touch it"
  );
  assert.deepEqual(fs.readdirSync(path.join(store, "jobs")), []);
  assert.ok(!fs.existsSync(path.join(store, "gate-enabled")), "no marker may appear in a foreign store");
});

// The location rule has one honest casualty: our own pre-0.2.0 store, read from
// a shell where the SessionStart hook never exported the data dir, is outside
// our roots and gets refused like anybody else's. The rule stays — the runtime
// cannot tell whose an ownerless store is — but the refusal has to say how a
// caller who *does* know can claim it, instead of ending at "point it at a
// grok-plugin-cc store". (external review re-review regression 1)
test("the refusal says how to claim an ownerless store you know is yours", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const jobId = "grok-task-legacy-elsewhere";
  const store = seedSiblingStore(fake.homeDir, "grok-inline", "some-repo-abc12345", {
    version: 1,
    config: {},
    jobs: [{ id: jobId, status: "completed" }]
  });
  const dataRoot = path.dirname(path.dirname(store));

  const pinned = runCompanion(["result", jobId, "--state-dir", store], { env: fake.env, cwd });
  assert.equal(pinned.status, 1);
  assert.match(pinned.stdout, /carries no owner field/);
  assert.match(pinned.stdout, new RegExp(`GROK_COMPANION_DATA_DIR=${dataRoot}`));
  assert.match(pinned.stdout, /"owner": "grok-plugin-cc"/);

  // The same recovery route is offered where the dead end actually starts.
  const miss = runCompanion(["result", jobId], { env: fake.env, cwd });
  assert.equal(miss.status, 1);
  assert.match(miss.stdout, /unclaimed/);
  assert.match(miss.stdout, new RegExp(`GROK_COMPANION_DATA_DIR=${dataRoot}`));
  assert.doesNotMatch(
    miss.stdout,
    new RegExp(`Re-run with --state-dir ${store}`),
    "naming the recovery route is not the same as advertising the store as a pin target"
  );
});

// The mirror case: our own pre-0.2.0 stores have no owner field either, and they
// do sit under a root this plugin writes to. Those stay readable — otherwise the
// fix above would strand every job recorded before this release.
test("an ownerless store under our own root is still ours", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const jobId = "grok-task-legacy-1";
  const store = path.join(fake.stateDir, "state", "legacy-repo-deadbeef");
  fs.mkdirSync(path.join(store, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(store, "state.json"),
    `${JSON.stringify({ version: 1, config: {}, jobs: [{ id: jobId, status: "completed" }] }, null, 2)}\n`,
    "utf8"
  );

  const miss = runCompanion(["status", jobId], { env: fake.env, cwd });
  assert.match(miss.stdout, new RegExp(`Re-run with --state-dir ${store}`));

  const pinned = runCompanion(["status", "--json", jobId, "--state-dir", store], {
    env: fake.env,
    cwd
  });
  assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
  assert.equal(JSON.parse(pinned.stdout).job.id, jobId);
});
