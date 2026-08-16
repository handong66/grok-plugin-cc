// SPEC GC7: "the first resume right after an import can occasionally return an
// empty response; just retry" was documented in the README and handled by
// nobody — the plugin neither waited nor checked, so the next caller resumed
// into an empty answer.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { makeFakeEnv, makeTempGitRepo, runCompanion } from "./helpers.mjs";

// The transfer source must live under ~/.claude/projects; makeFakeEnv already
// redirects HOME to a throwaway directory.
function makeTranscript(fake) {
  const dir = path.join(fake.homeDir, ".claude", "projects", "-test-repo");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.jsonl");
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", message: "hello" })}\n`, "utf8");
  return file;
}

test("a readable import reports the session and says it verified it", () => {
  const fake = makeFakeEnv();
  const source = makeTranscript(fake);
  const result = runCompanion(["transfer", "--source", source], {
    env: { ...fake.env, HOME: fake.homeDir },
    cwd: makeTempGitRepo()
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /grok --resume 01a00943-0000-7000-8000-0000deadbeef/);
  assert.match(result.stdout, /Verified readable after/);
});

test("an import that is not readable yet is a typed failure, not an empty answer later", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_IMPORT_VISIBLE: "no" } });
  const source = makeTranscript(fake);
  const result = runCompanion(["transfer", "--source", source], {
    env: { ...fake.env, HOME: fake.homeDir },
    cwd: makeTempGitRepo()
  });

  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /Failure: import_not_yet_readable \(retryable: yes\)/);
  assert.match(result.stdout, /Do not re-run \/grok:transfer/, "re-importing would duplicate the transcript");
  // The session id is still reported: it exists, it is just not listed yet.
  assert.match(result.stdout, /01a00943-0000-7000-8000-0000deadbeef/);
});
