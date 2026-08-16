// SPEC G8: `--resume-last` and the `task-resume-candidate` helper must name the
// same thread. The user approves what the helper reports; before this the run
// took the newest job carrying any session id at all.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeFakeEnv, makeTempDir, makeTempGitRepo, readRunArgs, runCompanion, valueAfter } from "./helpers.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function writeStore(jobs, config = {}) {
  const store = makeTempDir("grok-resume-store");
  fs.mkdirSync(path.join(store, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(store, "state.json"),
    `${JSON.stringify(
      { version: 1, owner: "grok-plugin-cc", config: { stopReviewGate: false, ...config }, jobs },
      null,
      2
    )}\n`,
    "utf8"
  );
  return store;
}

function job(overrides) {
  const endedAt = overrides.endedAt ?? new Date(Date.now() - DAY_MS).toISOString();
  return {
    id: "grok-task-x",
    kind: "task",
    status: "completed",
    grokSessionId: "session-x",
    promptPreview: "look at the parser",
    createdAt: endedAt,
    updatedAt: endedAt,
    endedAt,
    ...overrides
  };
}

test("only a completed task run with a session id is resumable", () => {
  const fake = makeFakeEnv();
  const store = writeStore([
    job({ id: "grok-review-newest", kind: "review", grokSessionId: "session-review" }),
    job({ id: "grok-task-failed", status: "failed", grokSessionId: "session-failed" }),
    job({ id: "grok-task-good", grokSessionId: "session-good" })
  ]);
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store };
  const cwd = makeTempGitRepo();

  const helper = JSON.parse(
    runCompanion(["task-resume-candidate", "--json"], { env, cwd }).stdout
  );
  assert.equal(helper.available, true);
  assert.equal(helper.jobId, "grok-task-good");

  // ...and the run continues that exact thread, not the newest session id.
  const run = runCompanion(["task", "--json", "--resume-last", "keep going"], { env, cwd });
  assert.equal(JSON.parse(run.stdout).ok, true, run.stderr);
  assert.equal(valueAfter(readRunArgs(fake), "--resume"), "session-good");
});

test("a thread from this Claude session wins over a newer one from another", () => {
  const fake = makeFakeEnv();
  const store = writeStore([
    job({ id: "grok-task-other", grokSessionId: "session-other", sessionId: "claude-other" }),
    job({
      id: "grok-task-mine",
      grokSessionId: "session-mine",
      sessionId: "claude-mine",
      endedAt: new Date(Date.now() - 3 * DAY_MS).toISOString()
    })
  ]);
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store, GROK_COMPANION_SESSION_ID: "claude-mine" };
  const cwd = makeTempGitRepo();

  const helper = JSON.parse(runCompanion(["task-resume-candidate", "--json"], { env, cwd }).stdout);
  assert.equal(helper.jobId, "grok-task-mine");
  assert.equal(helper.fromCurrentSession, true);

  runCompanion(["task", "--json", "--resume-last", "keep going"], { env, cwd });
  assert.equal(valueAfter(readRunArgs(fake), "--resume"), "session-mine");
});

test("the candidate carries its age and preview so a stale thread cannot look fresh", () => {
  const fake = makeFakeEnv();
  const store = writeStore([
    job({
      id: "grok-task-old",
      grokSessionId: "session-old",
      endedAt: new Date(Date.now() - 33 * DAY_MS).toISOString(),
      promptPreview: "review the invoice importer"
    })
  ]);
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store };
  const cwd = makeTempGitRepo();

  const helper = JSON.parse(runCompanion(["task-resume-candidate", "--json"], { env, cwd }).stdout);
  assert.equal(helper.ageLabel, "33 days ago");
  assert.ok(helper.ageMs > 32 * DAY_MS);
  assert.equal(helper.promptPreview, "review the invoice importer");
  assert.equal(helper.stale, false, "age is advisory unless resumeMaxAgeMs is configured");

  const plain = runCompanion(["task-resume-candidate"], { env, cwd });
  assert.match(plain.stdout, /last used 33 days ago: review the invoice importer/);
});

test("resumeMaxAgeMs, when configured, keeps --resume-last from continuing a stale thread", () => {
  const fake = makeFakeEnv();
  const store = writeStore(
    [
      job({
        id: "grok-task-old",
        grokSessionId: "session-old",
        endedAt: new Date(Date.now() - 33 * DAY_MS).toISOString()
      })
    ],
    { resumeMaxAgeMs: DAY_MS }
  );
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store };
  const cwd = makeTempGitRepo();

  assert.equal(
    JSON.parse(runCompanion(["task-resume-candidate", "--json"], { env, cwd }).stdout).stale,
    true
  );

  const run = runCompanion(["task", "--resume-last", "keep going"], { env, cwd });
  assert.match(run.stdout, /past the configured resume age limit; starting a fresh run/);
  assert.equal(readRunArgs(fake).includes("--resume"), false, "a stale thread must not be resumed");
});

// external review X9: under 0.1.1 a turn-limited, empty or cancelled run counted
// as completed and was the thread `--resume-last` continued. G6 made all three
// failures, which is right — but the run then walked silently past the thread
// the user had just been working in and picked up a days-old one instead, with
// nothing in the output to say the thread had changed.
test("skipping a newer thread that did not complete is said out loud", () => {
  const fake = makeFakeEnv();
  const store = writeStore([
    job({
      id: "grok-task-newer",
      status: "failed",
      failureCode: "max_turns_reached",
      grokSessionId: "session-newer",
      endedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
    }),
    job({ id: "grok-task-older", grokSessionId: "session-older" })
  ]);
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store };
  const cwd = makeTempGitRepo();

  const run = runCompanion(["task", "--resume-last", "keep going"], { env, cwd });
  assert.equal(valueAfter(readRunArgs(fake), "--resume"), "session-older");
  assert.match(run.stdout, /grok-task-newer/);
  assert.match(run.stdout, /max_turns_reached/);
  assert.match(run.stdout, /1 hour ago/);
  assert.match(run.stdout, /grok-task-older/, "the thread actually continued must be named too");
});

test("the notice never gets in front of a --json envelope", () => {
  const fake = makeFakeEnv();
  const store = writeStore([
    job({
      id: "grok-task-newer",
      status: "failed",
      failureCode: "empty_output",
      grokSessionId: "session-newer",
      endedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString()
    }),
    job({ id: "grok-task-older", grokSessionId: "session-older" })
  ]);
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store };

  const run = runCompanion(["task", "--json", "--resume-last", "keep going"], {
    env,
    cwd: makeTempGitRepo()
  });
  assert.equal(JSON.parse(run.stdout).ok, true, run.stdout);
  assert.match(run.stderr, /Skipped a newer Grok thread/);
});

test("the notice is printed even when nothing older is resumable", () => {
  const fake = makeFakeEnv();
  const store = writeStore([
    job({
      id: "grok-task-cancelled",
      status: "failed",
      failureCode: "cancelled_output",
      grokSessionId: "session-cancelled"
    })
  ]);
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store };

  const run = runCompanion(["task", "--resume-last", "keep going"], { env, cwd: makeTempGitRepo() });
  assert.equal(readRunArgs(fake).includes("--resume"), false);
  assert.match(run.stdout, /grok-task-cancelled/);
  assert.match(run.stdout, /fresh run/);
});

test("an older failed thread is not announced as skipped", () => {
  // Only threads *newer* than the one being continued changed the caller's
  // answer; announcing every failed job in the store would be noise.
  const fake = makeFakeEnv();
  const store = writeStore([
    job({ id: "grok-task-good", grokSessionId: "session-good" }),
    job({
      id: "grok-task-ancient",
      status: "failed",
      failureCode: "empty_output",
      grokSessionId: "session-ancient",
      endedAt: new Date(Date.now() - 9 * DAY_MS).toISOString()
    })
  ]);
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store };

  const run = runCompanion(["task", "--resume-last", "keep going"], { env, cwd: makeTempGitRepo() });
  assert.equal(valueAfter(readRunArgs(fake), "--resume"), "session-good");
  assert.doesNotMatch(run.stdout, /grok-task-ancient/);
});

test("with nothing resumable the run says so and starts fresh", () => {
  const fake = makeFakeEnv();
  const store = writeStore([job({ id: "grok-task-nosession", grokSessionId: null })]);
  const env = { ...fake.env, GROK_COMPANION_STATE_DIR: store };
  const cwd = makeTempGitRepo();

  const run = runCompanion(["task", "--resume-last", "start"], { env, cwd });
  assert.match(run.stdout, /No resumable Grok thread for this repository/);
  assert.equal(readRunArgs(fake).includes("--resume"), false);
});
