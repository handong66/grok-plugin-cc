import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";

import { makeFakeEnv, makeTempDir, makeTempGitRepo, runCompanion } from "./helpers.mjs";

// The suite owns the resolver's environment before the module is imported, the
// same way tests/state.test.mjs does.
process.env.GROK_COMPANION_DATA_DIR = makeTempDir("grok-integrity-data");
process.env.CLAUDE_PLUGIN_DATA = makeTempDir("grok-integrity-decoy");
delete process.env.GROK_COMPANION_STATE_DIR;
const { loadState, saveState, upsertJob, resolveJobFile, resolveJobPromptFile, resolveStateFile } =
  await import("../plugins/grok/scripts/lib/state.mjs");

// --- X4: an unreadable store is not an empty store ---------------------------
// loadState used to turn any parse failure of an existing state.json into
// `defaultState()`. Every process does an unlocked load-modify-save, so a reader
// that lands mid-write saw 0 jobs; saveState then believed every job on disk was
// evicted and unlinked its payload, prompt and log before writing a one-job
// document. The failure mode is deletion, not just a lost update.
test("a state.json that exists but cannot be parsed is refused, not read as empty", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "done" } });
  const cwd = makeTempGitRepo();

  const seed = runCompanion(["task", "--json", "remember", "me"], { env: fake.env, cwd });
  assert.equal(seed.status, 0, seed.stderr);
  const { jobId } = JSON.parse(seed.stdout);
  const store = JSON.parse(runCompanion(["setup", "--json"], { env: fake.env, cwd }).stdout).stateDir;
  const stateFile = path.join(store, "state.json");
  const payloadFile = path.join(store, "jobs", `${jobId}.json`);
  const promptFile = path.join(store, "jobs", `${jobId}.prompt.md`);
  assert.ok(fs.existsSync(payloadFile) && fs.existsSync(promptFile));

  // Exactly what a reader sees between another process's truncate and write.
  fs.writeFileSync(stateFile, '{"version": 1, "jobs": [', "utf8");
  const torn = fs.readFileSync(stateFile);

  for (const args of [["status", "--all"], ["result", jobId], ["task", "--json", "hello"]]) {
    const run = runCompanion(args, { env: fake.env, cwd });
    const output = `${run.stdout}\n${run.stderr}`;
    assert.equal(run.status, 1, `${args.join(" ")}: ${output}`);
    assert.doesNotMatch(output, /\n\s+at .+:\d+:\d+/, `${args.join(" ")} printed a stack trace`);
    assert.match(run.stdout, /exists but is not valid JSON/, args.join(" "));
    assert.match(run.stdout, /move .* aside/, args.join(" "));
  }

  assert.ok(fs.existsSync(payloadFile), "the payload of a job we could not see must survive");
  assert.ok(fs.existsSync(promptFile), "so must its prompt");
  assert.deepEqual(fs.readFileSync(stateFile), torn, "an unreadable store must not be overwritten");
});

// --- X4: a stale writer must not delete a newer job's files ------------------
// Two companions in one store each load, modify and save the whole document.
// The second write used to drop every id the first process learned about after
// the snapshot — and saveState then deleted those jobs' files as evicted.
test("a stale load-modify-save keeps a job another process added meanwhile", () => {
  const cwd = makeTempDir("grok-concurrent-workspace");
  upsertJob(cwd, { id: "grok-task-first", kind: "task", status: "running" });

  // Process A reads the store, then stalls.
  const staleSnapshot = loadState(cwd);

  // Process B records a whole job while A is stalled: index entry plus the three
  // files the eviction sweep deletes.
  const logFile = path.join(path.dirname(resolveJobFile(cwd, "grok-task-second")), "grok-task-second.log");
  upsertJob(cwd, { id: "grok-task-second", kind: "task", status: "running", logFile });
  fs.writeFileSync(resolveJobFile(cwd, "grok-task-second"), '{"kind":"task"}\n', "utf8");
  fs.writeFileSync(resolveJobPromptFile(cwd, "grok-task-second"), "the prompt\n", "utf8");
  fs.writeFileSync(logFile, "log line\n", "utf8");

  // A finishes its own job and writes back the document it read at the start.
  staleSnapshot.jobs[0].status = "completed";
  saveState(cwd, staleSnapshot);

  const ids = loadState(cwd).jobs.map((job) => job.id);
  assert.deepEqual(new Set(ids), new Set(["grok-task-first", "grok-task-second"]));
  assert.equal(loadState(cwd).jobs.find((job) => job.id === "grok-task-first").status, "completed");
  assert.ok(fs.existsSync(resolveJobFile(cwd, "grok-task-second")), "payload deleted by a stale writer");
  assert.ok(fs.existsSync(resolveJobPromptFile(cwd, "grok-task-second")), "prompt deleted by a stale writer");
  assert.ok(fs.existsSync(logFile), "log deleted by a stale writer");
});

// --- X4: the write itself is atomic ------------------------------------------
// `fs.writeFileSync` truncates first, so the empty document above was reachable
// by anyone reading at the wrong moment. The temp-file-plus-rename write has no
// such window; this reads the store flat out while another process writes it.
test("a store being written is never observed half-written", async () => {
  const cwd = makeTempDir("grok-atomic-workspace");
  upsertJob(cwd, { id: "grok-task-atomic", kind: "task", status: "running" });
  const stateFile = resolveStateFile(cwd);
  const stateModule = new URL("../plugins/grok/scripts/lib/state.mjs", import.meta.url).href;

  const writer = spawn(
    process.execPath,
    [
      "-e",
      `(async () => {
         const { upsertJob } = await import(${JSON.stringify(stateModule)});
         for (let i = 0; i < 80; i += 1) {
           upsertJob(${JSON.stringify(cwd)}, { id: "grok-task-atomic", status: "running", tick: i });
         }
       })()`
    ],
    { env: process.env, stdio: ["ignore", "ignore", "pipe"] }
  );
  let writerStderr = "";
  writer.stderr.on("data", (chunk) => {
    writerStderr += String(chunk);
  });
  const exited = new Promise((resolve) => writer.on("exit", (code) => resolve(code)));

  // The reads race the writer: every observation of the file has to be a
  // complete document, which a truncating write cannot promise.
  let observed = 0;
  let running = true;
  exited.then(() => {
    running = false;
  });
  const deadline = Date.now() + 10_000;
  while (running && Date.now() < deadline) {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")); // throws on a torn read
    assert.equal(parsed.jobs.length, 1);
    observed += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(await exited, 0, writerStderr);
  assert.ok(observed > 0, "the reader never got to look at the store");
  assert.deepEqual(
    fs.readdirSync(path.dirname(stateFile)).filter((name) => name.includes(".tmp-")),
    [],
    "no temp file may be left behind"
  );
});
