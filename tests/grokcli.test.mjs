import assert from "node:assert/strict";
import { test } from "node:test";

import { buildGrokArgs, resolveModelAlias } from "../plugins/grok/scripts/lib/grokcli.mjs";
import { valueAfter, valuesAfter } from "./helpers.mjs";

test("buildGrokArgs starts every run in headless JSON mode", () => {
  const args = buildGrokArgs({ prompt: "task text" });
  assert.deepEqual(args.slice(0, 5), ["-p", "task text", "--output-format", "json", "--no-memory"]);
  assert.equal(valueAfter(args, "-p"), "task text");
  assert.equal(valueAfter(args, "--output-format"), "json");
  assert.ok(args.includes("--no-memory"));
});

test("buildGrokArgs passes model, effort, resume, schema, verbatim and rules through", () => {
  const args = buildGrokArgs({
    prompt: "review this",
    model: "fast",
    effort: "high",
    resumeSessionId: "01a00943-abc",
    jsonSchema: { type: "object" },
    verbatim: true,
    rules: "no side effects"
  });
  assert.equal(valueAfter(args, "-m"), "grok-composer-2.5-fast");
  assert.equal(valueAfter(args, "--reasoning-effort"), "high");
  assert.equal(valueAfter(args, "--resume"), "01a00943-abc");
  assert.equal(valueAfter(args, "--json-schema"), JSON.stringify({ type: "object" }));
  assert.ok(args.includes("--verbatim"));
  assert.equal(valueAfter(args, "--rules"), "no side effects");
});

test("read-only runs deny the write tools and never auto-approve", () => {
  const args = buildGrokArgs({ prompt: "p", readOnly: true, alwaysApprove: true });
  const denied = valuesAfter(args, "--deny");
  // grok 1.0.3 rejects NotebookEdit with `unsupported tool prefix`, which made
  // every read-only run (the task default, both review commands and the stop
  // gate) fail in ~170ms. This set is the one smoke-tested against the real CLI.
  assert.deepEqual(denied, ["Write", "Edit", "MultiEdit"]);
  assert.ok(!args.includes("--always-approve"), "read-only must never auto-approve");
});

test("write runs auto-approve and send no deny rules", () => {
  const args = buildGrokArgs({ prompt: "p", readOnly: false, alwaysApprove: true });
  assert.ok(args.includes("--always-approve"));
  assert.deepEqual(valuesAfter(args, "--deny"), []);
});

test("resolveModelAlias maps the documented shorthands only", () => {
  assert.equal(resolveModelAlias("fast"), "grok-composer-2.5-fast");
  assert.equal(resolveModelAlias("COMPOSER"), "grok-composer-2.5-fast");
  assert.equal(resolveModelAlias("grok-4.6"), "grok-4.6");
  assert.equal(resolveModelAlias(null), null);
});
