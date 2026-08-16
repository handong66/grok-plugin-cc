import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyAuthProbe, parseModelsOutput } from "../plugins/grok/scripts/lib/grokcli.mjs";

// SPEC G3: only a probe that both failed AND said something unambiguous about
// credentials may answer 'no'. Everything else is 'unknown', which runs anyway.
test("an explicit success signal is the only way to reach auth:yes", () => {
  assert.equal(
    classifyAuthProbe({ status: 0, stdout: "You are logged in with grok.com.\n" }).auth,
    "yes"
  );
  assert.equal(classifyAuthProbe({ status: 0, stdout: "Default model: grok-4.6\n" }).auth, "unknown");
});

test("only failed probes with an unambiguous credential marker answer auth:no", () => {
  const cases = [
    "You are not logged in. Run `grok login` to sign in.",
    "please run grok login first",
    "unauthenticated request",
    "API error (status 401 Unauthorized)"
  ];
  for (const stderr of cases) {
    assert.equal(classifyAuthProbe({ status: 1, stderr }).auth, "no", stderr);
  }
});

test("timeouts, spawn errors and unknown wording stay auth:unknown", () => {
  // The 5 false "not signed in" aborts in the record were 30s timeouts and
  // non-zero exits collapsing into authenticated:false.
  assert.equal(classifyAuthProbe({ error: { code: "ETIMEDOUT" } }).auth, "unknown");
  assert.equal(classifyAuthProbe({ error: { code: "ENOENT" } }).auth, "unknown");
  assert.equal(classifyAuthProbe({ status: 7, stderr: "upstream said something new" }).auth, "unknown");
  assert.equal(classifyAuthProbe({ status: 3, stdout: "", stderr: "" }).auth, "unknown");
});

test("a credential marker on a successful probe never means auth:no", () => {
  // Guards against a models listing that merely mentions login instructions.
  assert.equal(
    classifyAuthProbe({ status: 0, stdout: "Run `grok login` to add another account.\n" }).auth,
    "unknown"
  );
});

test("parseModelsOutput reads the default model and the model list", () => {
  const parsed = parseModelsOutput(
    [
      "You are logged in with grok.com.",
      "",
      "Default model: grok-4.6",
      "",
      "Available models:",
      "  * grok-4.6 (default)",
      "  - grok-4.5",
      ""
    ].join("\n")
  );
  assert.equal(parsed.defaultModel, "grok-4.6");
  assert.deepEqual(parsed.models, ["grok-4.6", "grok-4.5"]);
});

test("parseModelsOutput tolerates empty and unexpected output", () => {
  assert.deepEqual(parseModelsOutput(""), { defaultModel: null, models: [] });
  assert.deepEqual(parseModelsOutput("garbage"), { defaultModel: null, models: [] });
});
