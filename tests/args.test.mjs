import assert from "node:assert/strict";
import { test } from "node:test";

import { tokenize, parseFlags } from "../plugins/grok/scripts/lib/args.mjs";

test("tokenize splits on whitespace and honors quotes", () => {
  assert.deepEqual(tokenize('fix the "login page" bug'), ["fix", "the", "login page", "bug"]);
  assert.deepEqual(tokenize(["--model", "grok-4.6"]), ["--model", "grok-4.6"]);
  assert.deepEqual(tokenize(""), []);
});

test("tokenize flattens multi-line prompts and drops quote characters", () => {
  // Documented lossiness (SPEC G2 / M4): the fix is `--prompt-file`, not a
  // tokenizer change, because /grok:review relies on this splitting.
  assert.deepEqual(tokenize('<task>\n  say "hi"\n</task>'), ["<task>", "say", "hi", "</task>"]);
});

test("parseFlags separates known flags from free text", () => {
  const { flags, rest, errors } = parseFlags(
    ["--model", "grok-4.6", "--write", "fix", "the", "--weird", "bug"],
    { valueFlags: ["--model"], booleanFlags: ["--write"] }
  );
  assert.equal(flags.get("--model"), "grok-4.6");
  assert.equal(flags.get("--write"), true);
  assert.deepEqual(rest, ["fix", "the", "--weird", "bug"]);
  assert.deepEqual(errors, []);
});

test("parseFlags reports value flags missing their value", () => {
  const { errors } = parseFlags(["--model"], { valueFlags: ["--model"], booleanFlags: [] });
  assert.equal(errors.length, 1);
});

test("parseFlags pushes unknown flags into the free text", () => {
  // Reproduces the task-mrqlhmax-dj8vpo failure: `task --help` became the
  // prompt text instead of a help request (SPEC G2 / GC4, fixed in a later batch).
  const { rest } = parseFlags(["--help"], { valueFlags: [], booleanFlags: ["--json"] });
  assert.deepEqual(rest, ["--help"]);
});
