import assert from "node:assert/strict";
import { test } from "node:test";

import { makeTempDir } from "./helpers.mjs";

// The suite must own every env var the resolver reads: on a machine with the
// plugin installed the SessionStart hook exports the namespaced dir into the
// shell, which would otherwise take precedence.
process.env.GROK_COMPANION_DATA_DIR = makeTempDir("grok-state-test");
process.env.CLAUDE_PLUGIN_DATA = makeTempDir("grok-foreign-state-test");
const { upsertJob, findJob, listJobs, setConfig, getConfig, resolveStateDir, generateJobId } =
  await import("../plugins/grok/scripts/lib/state.mjs");

const cwd = makeTempDir("grok-state-workspace");

test("state dir lands under the namespaced data dir", () => {
  assert.ok(resolveStateDir(cwd).startsWith(process.env.GROK_COMPANION_DATA_DIR));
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

test("config round-trips", () => {
  assert.equal(Boolean(getConfig(cwd).stopReviewGate), false);
  setConfig(cwd, "stopReviewGate", true);
  assert.equal(getConfig(cwd).stopReviewGate, true);
  setConfig(cwd, "stopReviewGate", false);
});

test("generateJobId produces unique ids for a prefix", () => {
  const first = generateJobId("task");
  const second = generateJobId("task");
  assert.notEqual(first, second);
  assert.match(first, /-/);
});
