import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeTempDir } from "./helpers.mjs";

// The suite must own every env var the resolver reads: on a machine with the
// plugin installed the SessionStart hook exports the namespaced dir into the
// shell, which would otherwise take precedence.
process.env.GROK_COMPANION_DATA_DIR = makeTempDir("grok-state-test");
process.env.CLAUDE_PLUGIN_DATA = makeTempDir("grok-foreign-state-test");
const {
  upsertJob,
  findJob,
  listJobs,
  setConfig,
  getConfig,
  resolveStateDir,
  resolveStateFile,
  resolveStateRoot,
  resolveJobPromptFile,
  resolveJobInputFile,
  writeJobInputFile,
  claimJobInputFile,
  generateJobId,
  updateState,
  STATE_OWNER
} = await import("../plugins/grok/scripts/lib/state.mjs");

const cwd = makeTempDir("grok-state-workspace");

test("state dir lands under the namespaced data dir", () => {
  assert.ok(resolveStateDir(cwd).startsWith(process.env.GROK_COMPANION_DATA_DIR));
});

test("private job input is mode 0600 and can only be claimed once", () => {
  const id = "grok-task-private-input";
  writeJobInputFile(cwd, id, { prepared: { prompt: "secret" } });
  assert.equal(fs.statSync(resolveJobInputFile(cwd, id)).mode & 0o777, 0o600);
  assert.equal(claimJobInputFile(cwd, id).prepared.prompt, "secret");
  assert.equal(fs.existsSync(resolveJobInputFile(cwd, id)), false);
  assert.throws(() => claimJobInputFile(cwd, id), /ENOENT/);
});

test("upsertJob inserts then patches without losing fields", () => {
  upsertJob(cwd, { id: "task-1", kind: "task", status: "running", promptPreview: "hello" });
  upsertJob(cwd, { id: "task-1", status: "completed", grokSessionId: "01a00943-abc" });
  const job = findJob(cwd, "task-1");
  assert.equal(job.status, "completed");
  assert.equal(job.promptPreview, "hello");
  assert.equal(job.grokSessionId, "01a00943-abc");
  assert.ok(job.createdAt);
  assert.ok(job.updatedAt);
});

test("listJobs returns newest-first and prunes past the cap", () => {
  for (let index = 0; index < 60; index += 1) {
    upsertJob(cwd, { id: `bulk-${index}`, kind: "task", status: "completed" });
  }
  const jobs = listJobs(cwd);
  assert.ok(jobs.length <= 50);
  assert.equal(jobs[0].id, "bulk-59");
});

// SPEC G2: the prompt now lives on disk next to the payload and the log, so the
// MAX_JOBS sweep has to reclaim it too instead of leaking one file per run.
test("pruning a job removes its prompt file along with payload and log", () => {
  const pruneCwd = makeTempDir("grok-prune-workspace");
  upsertJob(pruneCwd, { id: "grok-task-oldest", kind: "task", status: "completed" });
  const promptFile = resolveJobPromptFile(pruneCwd, "grok-task-oldest");
  fs.writeFileSync(promptFile, "prompt body", "utf8");
  assert.ok(fs.existsSync(promptFile));

  // SPEC G7 item 5: eviction must not be silent.
  const originalWrite = process.stderr.write.bind(process.stderr);
  let notices = "";
  process.stderr.write = (chunk, ...rest) => {
    notices += String(chunk);
    return originalWrite(chunk, ...rest);
  };
  try {
    updateState(pruneCwd, (state) => {
      for (let index = 0; index < 50; index += 1) {
        state.jobs.unshift({
          id: `grok-task-newer-${index}`,
          kind: "task",
          status: "completed",
          updatedAt: new Date(Date.now() + 1000 + index).toISOString()
        });
      }
    });
  } finally {
    process.stderr.write = originalWrite;
  }

  assert.equal(findJob(pruneCwd, "grok-task-oldest"), null, "the oldest job should have been pruned");
  assert.equal(fs.existsSync(promptFile), false, "its prompt file must be reclaimed with it");
  assert.match(notices, /pruned 1 job/);
  assert.match(notices, /grok-task-oldest/);
});

test("config round-trips", () => {
  assert.equal(Boolean(getConfig(cwd).stopReviewGate), false);
  setConfig(cwd, "stopReviewGate", true);
  assert.equal(getConfig(cwd).stopReviewGate, true);
  setConfig(cwd, "stopReviewGate", false);
});

test("generateJobId produces unique, runtime-namespaced ids", () => {
  const first = generateJobId("task");
  const second = generateJobId("task");
  assert.notEqual(first, second);
  // SPEC M1: a bare `task-…` id cannot be told apart from an opencode/codex one.
  assert.match(first, /^grok-task-/);
});

test("state.json records its owner", () => {
  const owned = JSON.parse(fs.readFileSync(resolveStateFile(cwd), "utf8"));
  assert.equal(owned.owner, STATE_OWNER);
  assert.equal(STATE_OWNER, "grok-plugin-cc");
});

// SPEC M1: the 2026-07-21 "No job found" dead end was CLAUDE_PLUGIN_DATA holding
// the Codex plugin's directory in a Bash context, not the tmpdir fallback.
test("a foreign CLAUDE_PLUGIN_DATA can no longer decide where state lives", () => {
  const home = makeTempDir("grok-home");
  const foreign = makeTempDir("grok-foreign-plugin-data");
  const saved = {
    data: process.env.GROK_COMPANION_DATA_DIR,
    plugin: process.env.CLAUDE_PLUGIN_DATA,
    home: process.env.HOME
  };
  delete process.env.GROK_COMPANION_DATA_DIR;
  process.env.CLAUDE_PLUGIN_DATA = foreign;
  process.env.HOME = home;
  try {
    const root = resolveStateRoot();
    assert.ok(!root.startsWith(foreign), `state root must ignore CLAUDE_PLUGIN_DATA, got ${root}`);
    assert.equal(root, path.join(home, ".local", "state", "grok-plugin-cc", "state"));
    assert.ok(resolveStateDir(cwd).startsWith(root));
  } finally {
    process.env.GROK_COMPANION_DATA_DIR = saved.data;
    process.env.CLAUDE_PLUGIN_DATA = saved.plugin;
    process.env.HOME = saved.home;
  }
});

test("a store owned by another plugin is refused instead of written into", () => {
  const foreignRoot = makeTempDir("grok-foreign-store");
  const saved = process.env.GROK_COMPANION_DATA_DIR;
  process.env.GROK_COMPANION_DATA_DIR = foreignRoot;
  try {
    const stateFile = resolveStateFile(cwd);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ version: 1, owner: "opencode-plugin-cc", jobs: [], config: {} }),
      "utf8"
    );
    assert.throws(() => listJobs(cwd), /opencode-plugin-cc/);
    assert.throws(() => upsertJob(cwd, { id: "grok-task-x" }), /opencode-plugin-cc/);
  } finally {
    process.env.GROK_COMPANION_DATA_DIR = saved;
  }
});
