import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  makeFakeEnv,
  makeTempGitRepo,
  ranGrok,
  readRunArgs,
  runCompanion,
  sentPrompt,
  valueAfter
} from "./helpers.mjs";

// SPEC G2 / M4. `grok-companion.mjs task --help` produced job
// `task-mrqlhmax-dj8vpo`: `--help` was not a declared flag, so it became the
// task text, grok received `-p --help` and died with
// `a value is required for '--single <PROMPT>'` after 49ms — a real job record
// burned on a help request.
test("task --help prints usage without creating a job or touching grok", () => {
  const fake = makeFakeEnv();
  const probeLog = path.join(fake.binDir, "probe.log");
  const env = { ...fake.env, GROK_FAKE_PROBE_LOG: probeLog };
  const cwd = makeTempGitRepo();

  const result = runCompanion(["task", "--help"], { env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /grok-companion task/);
  assert.match(result.stdout, /--prompt-file/);
  assert.equal(ranGrok(fake), false, "help must never invoke grok");
  assert.equal(fs.existsSync(probeLog), false, "help must not even probe availability");

  const status = runCompanion(["status", "--json", "--all"], { env, cwd });
  assert.deepEqual(JSON.parse(status.stdout).jobs, [], "a help request must not create a job record");
});

test("every subcommand answers --help itself instead of guessing", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  for (const subcommand of [
    "setup",
    "task",
    "review",
    "adversarial-review",
    "status",
    "result",
    "cancel",
    "task-resume-candidate",
    "transfer"
  ]) {
    const result = runCompanion([subcommand, "--help"], { env: fake.env, cwd });
    assert.equal(result.status, 0, `${subcommand} --help exited ${result.status}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`grok-companion ${subcommand}`));
  }
  assert.equal(ranGrok(fake), false, "no --help path may reach grok");
});

// SPEC G2 third item plus M4: 20/41 recorded prompts were flattened to a single
// line with every quote character stripped, and one run (2026-07-22T08:33:15)
// was lost entirely when prompt fragments reached the shell. The prompt must
// travel as a file, byte for byte.
test("task --prompt-file keeps a multi-line, quoted prompt verbatim", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "verbatim ok" } });
  const cwd = makeTempGitRepo();
  const promptText = [
    "<task>",
    'Check the "auth" probe and the <structured_output_contract> block.',
    "Keep [brackets], |pipes| and `backticks` intact.",
    "</task>",
    ""
  ].join("\n");
  const promptPath = path.join(cwd, "prompt.md");
  fs.writeFileSync(promptPath, promptText, "utf8");

  const result = runCompanion(["task", "--json", "--prompt-file", promptPath], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, true);

  const runArgs = readRunArgs(fake);
  assert.ok(runArgs.includes("--prompt-file"), `expected --prompt-file transport in ${runArgs}`);
  assert.ok(!runArgs.includes("-p"), "the inline -p form must not be used when --prompt-file is available");
  assert.equal(sentPrompt(fake), promptText);

  // The transported file belongs to the job store, so pruning can reclaim it.
  const transported = valueAfter(runArgs, "--prompt-file");
  assert.ok(transported.startsWith(fake.stateDir), `prompt file should live in the job store: ${transported}`);
  assert.match(transported, /grok-task-.*\.prompt\.md$/);
});

test("task --prompt-stdin reads the prompt from stdin verbatim", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "stdin ok" } });
  const cwd = makeTempGitRepo();
  const promptText = 'line one\n  indented "quoted" line\n\nfinal line\n';

  const result = runCompanion(["task", "--json", "--prompt-stdin"], {
    env: fake.env,
    cwd,
    input: promptText
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, true);
  assert.equal(sentPrompt(fake), promptText);
});

test("an empty --prompt-file is refused before a job exists", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const promptPath = path.join(cwd, "empty.md");
  fs.writeFileSync(promptPath, "   \n", "utf8");

  const result = runCompanion(["task", "--prompt-file", promptPath], { env: fake.env, cwd });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /no task text/i);
  assert.equal(ranGrok(fake), false);
  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.deepEqual(JSON.parse(status.stdout).jobs, []);
});

test("a missing --prompt-file is reported instead of becoming the prompt", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--prompt-file", path.join(cwd, "nope.md")], {
    env: fake.env,
    cwd
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /nope\.md/);
  assert.equal(ranGrok(fake), false);
});

test("a CLI without --prompt-file still sends the prompt inline and records the omission", () => {
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_HELP_HIDE: "--prompt-file", GROK_FAKE_TEXT: "inline fallback" }
  });
  const cwd = makeTempGitRepo();
  const promptText = 'multi\nline "quoted"\n';
  const promptPath = path.join(cwd, "prompt.md");
  fs.writeFileSync(promptPath, promptText, "utf8");

  const result = runCompanion(["task", "--json", "--prompt-file", promptPath], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sentPrompt(fake), promptText, "the inline fallback must not flatten the prompt either");

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const [job] = JSON.parse(status.stdout).jobs;
  assert.ok(job.omittedFlags.includes("--prompt-file"), JSON.stringify(job.omittedFlags));
});

// grok's `-p, --single <PROMPT>` is a clap option, so a value starting with `-`
// is parsed as another flag. On the inline fallback the `--single=<value>` form
// is the only shape clap always accepts as a value.
test("a prompt starting with a dash survives the inline fallback", () => {
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_HELP_HIDE: "--prompt-file", GROK_FAKE_TEXT: "dash ok" }
  });
  const cwd = makeTempGitRepo();
  const promptText = "--help is not a flag here, it is the question";
  const promptPath = path.join(cwd, "prompt.md");
  fs.writeFileSync(promptPath, promptText, "utf8");

  const result = runCompanion(["task", "--json", "--prompt-file", promptPath], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const runArgs = readRunArgs(fake);
  assert.ok(
    runArgs.some((arg) => arg === `--single=${promptText}`),
    `expected the --single= form, got ${JSON.stringify(runArgs)}`
  );
  assert.equal(sentPrompt(fake), promptText);
});

test("positional task text still works and still reaches grok as a file", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "positional ok" } });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--json", "do", "the", "thing"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sentPrompt(fake), "do the thing");
});
