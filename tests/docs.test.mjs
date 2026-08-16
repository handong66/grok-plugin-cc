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
