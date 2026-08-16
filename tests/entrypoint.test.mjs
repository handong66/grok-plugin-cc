// SPEC 补充 3 / X5: orchestrators hard-coded `.../grok/0.1.0/scripts/…` while
// 0.1.1 was installed, lost the state directory with it, and produced a
// `No job found` dead end for a job that was on disk the whole time.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { REPO_ROOT, makeFakeEnv, makeTempDir, makeTempGitRepo, runCompanion } from "./helpers.mjs";

const PLUGIN_DIR = path.join(REPO_ROOT, "plugins", "grok");
const OWN_VERSION = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_DIR, ".claude-plugin", "plugin.json"), "utf8")
).version;

// Installs a copy of the plugin at <cache>/grok/<version>, the layout the
// installed plugin actually uses.
function installCopy(versions) {
  const cache = makeTempDir("grok-fake-cache");
  for (const version of versions) {
    const target = path.join(cache, "grok", version);
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(PLUGIN_DIR, target, { recursive: true });
  }
  return cache;
}

test("setup --json says which copy answered and where its jobs go", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const report = JSON.parse(runCompanion(["setup", "--json"], { env: fake.env, cwd }).stdout);

  assert.equal(report.pluginVersion, OWN_VERSION);
  assert.ok(report.companionPath.endsWith(path.join("scripts", "grok-companion.mjs")));
  assert.ok(report.stateDir.startsWith(fake.stateDir), report.stateDir);
});

test("--help states the version, the copy and the store", () => {
  const fake = makeFakeEnv();
  const result = runCompanion(["--help"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.match(result.stdout, new RegExp(`grok-companion ${OWN_VERSION.replace(/\./g, "\\.")}`));
  assert.match(result.stdout, /Running from: /);
  assert.match(result.stdout, /Job store:\s+\//);
});

test("the job footer names the runtime and the store", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "answer" } });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "do", "it"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Runtime: grok-companion ${OWN_VERSION.replace(/\./g, "\\.")} · store `));
});

test("a copy that is not the newest installed one says so, with the right path", () => {
  const cache = installCopy([OWN_VERSION, "9.9.9"]);
  const fake = makeFakeEnv();
  const companion = path.join(cache, "grok", OWN_VERSION, "scripts", "grok-companion.mjs");

  const result = spawnSync(process.execPath, [companion, "status", "--all"], {
    cwd: makeTempGitRepo(),
    env: fake.env,
    encoding: "utf8",
    timeout: 60_000
  });
  assert.match(result.stderr, new RegExp(`running ${OWN_VERSION.replace(/\./g, "\\.")}, but 9\\.9\\.9 is installed`));
  assert.match(result.stderr, /GROK_COMPANION_BIN/);
  assert.ok(
    result.stderr.includes(path.join(cache, "grok", "9.9.9", "scripts", "grok-companion.mjs")),
    result.stderr
  );
});

test("the newest installed copy, and a plain checkout, stay quiet", () => {
  const cache = installCopy(["0.0.9", OWN_VERSION]);
  const fake = makeFakeEnv();
  const newest = spawnSync(
    process.execPath,
    [path.join(cache, "grok", OWN_VERSION, "scripts", "grok-companion.mjs"), "status", "--all"],
    { cwd: makeTempGitRepo(), env: fake.env, encoding: "utf8", timeout: 60_000 }
  );
  assert.doesNotMatch(newest.stderr, /is installed/);

  const checkout = runCompanion(["status", "--all"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.doesNotMatch(checkout.stderr, /is installed/, "a checkout has no sibling versions to compare against");
});

test("the SessionStart hook exports a stable entry point", () => {
  const fake = makeFakeEnv();
  const envFile = path.join(makeTempDir("grok-env-file"), "env.sh");
  fs.writeFileSync(envFile, "", "utf8");
  const hook = path.join(PLUGIN_DIR, "scripts", "session-lifecycle-hook.mjs");

  const result = spawnSync(process.execPath, [hook, "SessionStart"], {
    cwd: makeTempGitRepo(),
    env: { ...fake.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: fake.decoyDir },
    input: JSON.stringify({ session_id: "s1", transcript_path: "/tmp/t.jsonl" }),
    encoding: "utf8",
    timeout: 30_000
  });
  assert.equal(result.status, 0, result.stderr);

  const exported = fs.readFileSync(envFile, "utf8");
  assert.match(exported, /export GROK_COMPANION_BIN='.*scripts\/grok-companion\.mjs'/);
  assert.match(exported, /export GROK_COMPANION_DATA_DIR=/);
});

// SPEC X10: 0.1-era plugins wrote job state into the user's repository. One
// such directory has been sitting in a checkout since July, and an ESLint run
// over another one broke `npm run check`. Report, never delete.
test("setup reports a leftover 0.1-era job directory and does not touch it", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const legacy = path.join(cwd, ".opencode-plugin-codex");
  fs.mkdirSync(path.join(legacy, "jobs"), { recursive: true });

  const report = JSON.parse(runCompanion(["setup", "--json"], { env: fake.env, cwd }).stdout);
  // macOS resolves the temp dir through /private, so compare the tail.
  assert.equal(report.legacyJobDirs.length, 1, JSON.stringify(report.legacyJobDirs));
  assert.ok(report.legacyJobDirs[0].endsWith(path.join(path.basename(cwd), ".opencode-plugin-codex")));

  const rendered = runCompanion(["setup"], { env: fake.env, cwd });
  assert.match(rendered.stdout, /Leftover 0\.1-era job directory/);
  assert.match(rendered.stdout, /safe to delete/);
  assert.equal(fs.existsSync(legacy), true, "the runtime must never delete a directory in the user's repo");
});

test("a clean repository reports no leftovers", () => {
  const fake = makeFakeEnv();
  const report = JSON.parse(
    runCompanion(["setup", "--json"], { env: fake.env, cwd: makeTempGitRepo() }).stdout
  );
  assert.deepEqual(report.legacyJobDirs, []);
});
