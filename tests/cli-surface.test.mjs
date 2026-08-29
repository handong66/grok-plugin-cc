// SPEC GC4: an unknown subcommand printed the generic help and exited 0, so a
// caller could not tell `doctor` from `status`; and a mistyped invocation must
// never burn one of the 50 job slots.
import assert from "node:assert/strict";
import { test } from "node:test";

import { makeFakeEnv, makeTempGitRepo, ranGrok, runCompanion, sentPrompt } from "./helpers.mjs";

function jobsIn(fake, cwd) {
  return JSON.parse(runCompanion(["status", "--json", "--all"], { env: fake.env, cwd }).stdout).jobs;
}

test("an unknown subcommand exits 2 and names the real ones", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const result = runCompanion(["doctor", "--json"], { env: fake.env, cwd });

  assert.equal(result.status, 2, `expected a usage error, got ${result.status}: ${result.stdout}`);
  assert.match(result.stdout, /Unknown subcommand 'doctor'/);
  assert.match(result.stdout, /setup, task, review/);
  assert.equal(ranGrok(fake), false, "an unknown subcommand must not contact Grok");
  assert.deepEqual(jobsIn(fake, cwd), []);
});

test("--help and a bare invocation still print usage and exit 0", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();

  for (const args of [["--help"], ["-h"], []]) {
    const result = runCompanion(args, { env: fake.env, cwd });
    assert.equal(result.status, 0, `\`${args.join(" ")}\` should succeed: ${result.stdout}`);
    assert.match(result.stdout, /Subcommands:/);
  }
});

test("a mistyped flag is refused instead of becoming the prompt", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--frobnicate"], { env: fake.env, cwd });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /every argument looked like a flag/);
  assert.match(result.stdout, /task --help/);
  assert.equal(ranGrok(fake), false, "`--frobnicate` must not be sent to Grok as a prompt");
  assert.deepEqual(jobsIn(fake, cwd), [], "a usage error must not burn a job slot");
});

test("a prompt that merely opens with a flag-looking word is still a prompt", () => {
  // The check fires only when *every* positional looks like a flag, so a real
  // request that happens to start with one keeps its words.
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--json", "-42", "degrees", "is", "cold,", "explain"], {
    env: fake.env,
    cwd
  });
  assert.equal(JSON.parse(result.stdout).ok, true, result.stdout);
  assert.equal(sentPrompt(fake), "-42 degrees is cold, explain");
});

test("--help on a subcommand contacts nothing and records nothing", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();

  for (const name of ["task", "review", "status", "result", "cancel", "setup", "transfer"]) {
    const result = runCompanion([name, "--help"], { env: fake.env, cwd });
    assert.equal(result.status, 0, `${name} --help exited ${result.status}`);
    assert.match(result.stdout, /Usage: grok-companion/);
    if (name === "cancel") assert.match(result.stdout, /cancel \[job-id\] \[--json\]/);
  }
  assert.equal(ranGrok(fake), false);
  assert.deepEqual(jobsIn(fake, cwd), []);
});

// SPEC G10: the model list is already cached by the availability probe, so a
// typo can fail in milliseconds. It must never block on a missing cache.
test("an unknown model fails before the run, with the real list and a suggestion", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--model", "fake-model-7", "go"], { env: fake.env, cwd });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /Unknown model "fake-model-7"/);
  assert.match(result.stdout, /Available: fake-model-1, fake-model-2/);
  assert.match(result.stdout, /Did you mean "fake-model-1"\?/);
  assert.equal(ranGrok(fake), false, "a typo must not cost a round trip");
  assert.deepEqual(jobsIn(fake, cwd), [], "and must not burn a job slot");
});

test("a known model, and this plugin's own aliases, still run", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  assert.equal(
    JSON.parse(runCompanion(["task", "--json", "--model", "fake-model-2", "go"], { env: fake.env, cwd }).stdout).ok,
    true
  );
  // `fast` maps to grok-composer-2.5-fast, which the real `grok models` does
  // not list; the plugin's own alias targets are never refused.
  assert.equal(
    JSON.parse(runCompanion(["task", "--json", "--model", "fast", "go"], { env: fake.env, cwd }).stdout).ok,
    true
  );
});
