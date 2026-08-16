import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { splitFinalOutput } from "../plugins/grok/scripts/lib/output.mjs";
import { makeFakeEnv, makeTempGitRepo, readRunArgs, runCompanion, valueAfter } from "./helpers.mjs";

// SPEC GC1: 41/41 recorded jobs had `structuredOutput: null` and 35/41 started
// with prose narration, so callers resorted to shell filters
// (`| grep -oE '\{[^{]*"agent":"grok".*' | tail -1`) which became their own
// failure source — one PARSE FAIL and one `SyntaxError: invalid character '🟠'`
// in the record.
test("splitFinalOutput separates trailing JSON from the narration around it", () => {
  const text = '先读取证据文档 §2.4b 的 24 条知识候选。\n{"agent":"grok","k1b":[1,2]}';
  const split = splitFinalOutput(text);
  assert.deepEqual(split.structuredOutput, { agent: "grok", k1b: [1, 2] });
  assert.match(split.narration, /先读取证据文档/);
  assert.equal(split.finalText, text);
});

test("splitFinalOutput prefers a fenced json block", () => {
  const text = 'Here is my answer.\n\n```json\n{"verdict":"GO","findings":[]}\n```\n';
  const split = splitFinalOutput(text);
  assert.deepEqual(split.structuredOutput, { verdict: "GO", findings: [] });
  assert.equal(split.narration, "Here is my answer.");
});

test("splitFinalOutput ignores braces inside strings", () => {
  const text = 'Note: the pattern "{not json}" appears twice.\n{"real":true}';
  assert.deepEqual(splitFinalOutput(text).structuredOutput, { real: true });
});

test("splitFinalOutput leaves prose alone", () => {
  const split = splitFinalOutput("No JSON here at all, just an answer.");
  assert.equal(split.structuredOutput, null);
  assert.equal(split.narration, "");
  assert.equal(split.finalText, "No JSON here at all, just an answer.");
});

test("splitFinalOutput keeps a schema-provided object and never throws", () => {
  const given = { verdict: "approve" };
  assert.equal(splitFinalOutput("anything", { structuredOutput: given }).structuredOutput, given);
  for (const input of [null, undefined, 7, {}]) {
    assert.doesNotThrow(() => splitFinalOutput(input));
  }
});

test("task --json exposes the answer, the JSON and the narration separately", () => {
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_TEXT: 'Reading the files first.\n{"agent":"grok","verdict":"GO"}' }
  });
  const result = runCompanion(["task", "--json", "--write", "decide"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.structuredOutput, { agent: "grok", verdict: "GO" });
  assert.match(payload.narration, /Reading the files first/);
  assert.match(payload.finalText, /"verdict":"GO"/);
  assert.equal(payload.stopReason, "end_turn");
  assert.equal(payload.exitCode, 0);
  // rawOutput stays for callers that already read it.
  assert.equal(payload.rawOutput, payload.finalText);
});

test("--expect-json fails a run that produced no machine-readable output", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "just some prose, no object" } });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--json", "--write", "--expect-json", "decide"], {
    env: fake.env,
    cwd
  });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.failure.code, "structured_output_missing");
  assert.match(payload.failure.guidance, /--json-schema|schema/i);

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.equal(JSON.parse(status.stdout).jobs[0].status, "failed");
});

test("--expect-json passes when the answer carries JSON", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: 'ok\n{"done":true}' } });
  const result = runCompanion(["task", "--json", "--write", "--expect-json", "decide"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).structuredOutput, { done: true });
});

test("task --json-schema accepts a file path and inline JSON", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: '{"ok":1}' } });
  const cwd = makeTempGitRepo();
  const schema = { type: "object", properties: { ok: { type: "number" } } };
  const schemaPath = path.join(cwd, "schema.json");
  fs.writeFileSync(schemaPath, JSON.stringify(schema), "utf8");

  assert.equal(
    runCompanion(["task", "--json", "--write", "--json-schema", schemaPath, "shape", "it"], {
      env: fake.env,
      cwd
    }).status,
    0
  );
  assert.deepEqual(JSON.parse(valueAfter(readRunArgs(fake), "--json-schema")), schema);

  assert.equal(
    runCompanion(
      ["task", "--json", "--write", "--json-schema", JSON.stringify(schema), "shape", "it"],
      { env: fake.env, cwd }
    ).status,
    0
  );
  assert.deepEqual(JSON.parse(valueAfter(readRunArgs(fake), "--json-schema")), schema);
});

test("an unreadable --json-schema is refused before a job exists", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();
  const result = runCompanion(["task", "--write", "--json-schema", "{not json", "go"], {
    env: fake.env,
    cwd
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /--json-schema/);
  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  assert.deepEqual(JSON.parse(status.stdout).jobs, []);
});

test("result --raw prints Grok's output with no rendering and no footer", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: 'answer body\n{"k":1}' } });
  const cwd = makeTempGitRepo();
  const run = runCompanion(["task", "--json", "--write", "answer"], { env: fake.env, cwd });
  const { jobId } = JSON.parse(run.stdout);

  const raw = runCompanion(["result", jobId, "--raw"], { env: fake.env, cwd });
  assert.equal(raw.status, 0, raw.stderr);
  assert.equal(raw.stdout, 'answer body\n{"k":1}\n');
  assert.ok(!raw.stdout.includes("Job:"), "raw output must carry no footer");
});

// B2 review finding F2: GC1 scopes the answer/JSON separation to `task`. A
// review verdict may only come from grok's `--json-schema` channel — scraping
// the prose let any unrelated object become the verdict object, and
// renderReviewOutput then printed a clean-looking `Verdict: NEEDS ATTENTION /
// No material findings.` instead of admitting the schema was not honoured.
test("splitFinalOutput can be told not to scrape the prose", () => {
  const text = 'I could not review.\n{"note":"unrelated"}';
  const split = splitFinalOutput(text, { extractFromText: false });
  assert.equal(split.structuredOutput, null);
  assert.equal(split.narration, "");
  assert.equal(split.finalText, text);
  // grok's own schema output still wins, because that is the asked-for contract.
  assert.deepEqual(
    splitFinalOutput(text, { extractFromText: false, structuredOutput: { verdict: "approve" } })
      .structuredOutput,
    { verdict: "approve" }
  );
});

test("a review whose prose happens to contain JSON is not turned into a verdict", () => {
  // GROK_FAKE_IGNORE_SCHEMA: this build answers in prose despite the schema —
  // the case that matters, since `structuredOutput` has never been observed
  // from the real CLI.
  const fake = makeFakeEnv({
    extra: {
      GROK_FAKE_TEXT: 'I could not review.\n{"note":"unrelated"}',
      GROK_FAKE_IGNORE_SCHEMA: "1"
    }
  });
  const cwd = makeTempGitRepo();

  const result = runCompanion(["review", "--json"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.review, null, "an unrelated object must not be published as the review");
  assert.match(payload.rawOutput, /I could not review/);

  const plain = runCompanion(["review"], { env: fake.env, cwd });
  assert.match(plain.stdout, /did not match the expected schema/);
  assert.doesNotMatch(plain.stdout, /Verdict:/);
  assert.doesNotMatch(plain.stdout, /No material findings/);
  assert.match(plain.stdout, /I could not review/, "the raw answer is shown, not an invented verdict");
});

test("a task keeps the scraped object — GC1 only ever scoped it there", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: 'Here you go.\n{"note":"structured"}' } });
  const result = runCompanion(["task", "--json", "--write", "go"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).structuredOutput, { note: "structured" });
});
