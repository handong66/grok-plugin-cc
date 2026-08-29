import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "./helpers.mjs";

const PLUGIN_ROOT = path.join(REPO_ROOT, "plugins", "grok");
const read = (relative) => fs.readFileSync(path.join(PLUGIN_ROOT, relative), "utf8");

const FORWARDER_DOCS = [
  "agents/grok-rescue.md",
  "skills/grok-cli-runtime/SKILL.md"
];

// SPEC X4. The rule "If the Bash call fails or Grok cannot be invoked, return
// nothing" was measurably harmful (9 of 28 rescue handoffs returned no Grok
// answer, some while the job had already completed) and was violated in
// practice by subagents trying to be useful. Now that the runtime prints a
// typed failure with a next step, discarding its stdout is strictly worse.
test("the rescue forwarder is never told to return nothing", () => {
  for (const doc of FORWARDER_DOCS) {
    const text = read(doc);
    // The old rule read "If the Bash call fails or Grok cannot be invoked,
    // return nothing." Only the negated form ("Never return nothing") is allowed.
    assert.ok(
      !/(?<!never )return nothing/i.test(text),
      `${doc} still tells the forwarder to return nothing`
    );
    assert.match(text, /GROK_RESCUE_FAILED/, `${doc} must define the structured failure line`);
    assert.match(text, /Never return nothing/i, doc);
  }
});

test("retrieval of its own job is allowed but bounded, and analysis stays forbidden", () => {
  for (const doc of FORWARDER_DOCS) {
    const text = read(doc);
    assert.match(text, /at most three `status <id>` calls/, doc);
    assert.match(text, /at most one `result <id>` call/, doc);
    assert.match(text, /independent analysis|no independent analysis/i, doc);
  }
});

// SPEC 补充 3 / X5: the two documents a subagent actually reads must give it a
// stable entry point, because the recorded failure was a prompt that carried a
// versioned cache path for a version that was not installed.
test("the forwarder docs point at the stable entry point and ban versioned paths", () => {
  for (const doc of FORWARDER_DOCS) {
    const text = read(doc);
    assert.match(text, /GROK_COMPANION_BIN/, `${doc} must name the exported entry point`);
    assert.match(text, /version-numbered cache path/i, `${doc} must forbid versioned cache paths`);
    assert.ok(
      !/plugins\/cache\/[^\s`]*\/scripts\/grok-companion\.mjs/.test(text.replace(/^.*Never write.*$/gm, "")),
      `${doc} still contains a usable versioned cache path outside the prohibition`
    );
  }
});

test("the runtime skill documents the prompt-file call shape as the supported one", () => {
  const text = read("skills/grok-cli-runtime/SKILL.md");
  assert.match(text, /task --prompt-file/);
  assert.match(text, /Never put the prompt text itself on the command line/);
});

// SPEC M1 / G7 (§C6, doc-vs-runtime): in a normal session the SessionStart hook
// exports GROK_COMPANION_DATA_DIR, so the per-user path is the *fallback*. A
// README that names only the fallback sends a user hunting a lost job to the
// one place their jobs are not.
test("the README describes the job store the way the runtime resolves it", () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const paragraph = readme
    .split(/\n\s*\n/)
    .find((block) => /Job state is scoped per repository/.test(block));
  assert.ok(paragraph, "the README must still describe where job state lives");
  assert.match(paragraph, /GROK_COMPANION_DATA_DIR/, "the hook-set root has to be named first");
  assert.match(paragraph, /~\/\.local\/state\/grok-plugin-cc\/state/, "the fallback has to be named");
  assert.match(paragraph, /falls back/, "the per-user path must be presented as the fallback");
  assert.match(paragraph, /\/grok:setup/, "the README must point at the command that prints the resolved store");
});

test("persistent lifecycle documentation matches the schema-v2 runtime", () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const resultSkill = read("skills/grok-result-handling/SKILL.md");
  const cancel = read("commands/cancel.md");

  assert.match(readme, /SessionEnd only\s+performs maintenance and never cancels/);
  assert.match(readme, /private `0700` directory as a `0600` file/);
  assert.match(readme, /submission-time prompt\/diff/);
  assert.match(readme, /same hash is reused instead of duplicated/);
  assert.match(readme, /older hash is never used to block/);

  for (const name of ["commands/review.md", "commands/adversarial-review.md"]) {
    const command = read(name);
    assert.match(command, /detached persistent worker/);
    assert.doesNotMatch(command, /Claude background task/);
    assert.match(command, /later workspace changes do not alter this review/);
    assert.match(command, /Bash observer times out[^\n]*detached worker keeps running/);
    assert.match(command, /result <id> --wait --wait-timeout-ms <ms> --json/);
  }

  for (const field of ["schemaVersion: 2", "jobId", "terminal", "resultComplete", "wait", "warnings[]", "nextAction"]) {
    assert.ok(resultSkill.includes(field), `result-handling skill must document ${field}`);
  }
  assert.match(resultSkill, /status <id> --wait[^\n]*exits 0/);
  assert.match(resultSkill, /result <id> --wait[^\n]*exits 1/);
  assert.match(resultSkill, /repeats report `changed:false`/);
  assert.match(cancel, /argument-hint: '\[job-id\] \[--json\]'/);
  assert.match(cancel, /unknown job id exits 1/i);
});
