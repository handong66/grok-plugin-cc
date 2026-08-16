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

test("the runtime skill documents the prompt-file call shape as the supported one", () => {
  const text = read("skills/grok-cli-runtime/SKILL.md");
  assert.match(text, /task --prompt-file/);
  assert.match(text, /Never put the prompt text itself on the command line/);
});
