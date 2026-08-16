import assert from "node:assert/strict";
import { test } from "node:test";

import { makeFakeEnv, makeTempGitRepo, runCompanion } from "./helpers.mjs";
import { renderReviewOutput } from "../plugins/grok/scripts/lib/render.mjs";

// SPEC X2: 30 of 64 succeeded review-style runs on the sibling runtime opened
// no file at all, and the orchestrator recorded "grok GO zero findings" next to
// "codex NO_GO two majors" that were confirmed real. A verdict reached without
// evidence is the one failure mode that makes a user proceed on a wrong
// conclusion; every other failure at least looks like a missing answer.
test("a review that never left the prompt is flagged as evidence-free", () => {
  // The fake CLI reports num_turns: 1 — a single assistant turn, so no tool
  // round trip happened.
  const fake = makeFakeEnv({ mode: "review-json" });
  const cwd = makeTempGitRepo();
  const result = runCompanion(["review", "--json"], { env: fake.env, cwd });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true, "an evidence-free review is still a completed run");
  assert.equal(payload.resultComplete, false);
  assert.match(payload.warnings.join(" "), /0 tool calls|no tool calls/i);
  assert.match(payload.warnings.join(" "), /opinion, not/i);

  const status = runCompanion(["status", "--json", "--all"], { env: fake.env, cwd });
  const [job] = JSON.parse(status.stdout).jobs;
  assert.equal(job.resultComplete, false);
  assert.equal(job.evidenceLevel, "none");
});

test("a review with tool round trips is not flagged", () => {
  const fake = makeFakeEnv({ mode: "review-json", extra: { GROK_FAKE_NUM_TURNS: "6" } });
  const result = runCompanion(["review", "--json"], { env: fake.env, cwd: makeTempGitRepo() });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.resultComplete, true);
  assert.deepEqual(payload.warnings, []);
});

// A task is a delegation, not a verdict: it is not held to the review bar.
test("a one-turn task is not flagged as evidence-free", () => {
  const fake = makeFakeEnv({ extra: { GROK_FAKE_TEXT: "the answer is 42" } });
  const result = runCompanion(["task", "--json", "--write", "answer"], {
    env: fake.env,
    cwd: makeTempGitRepo()
  });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.resultComplete, true);
  assert.equal(payload.warnings, undefined);
});

test("renderReviewOutput shows what the reviewer says it inspected", () => {
  const rendered = renderReviewOutput(
    { id: "grok-review-1", kind: "review", status: "completed", durationMs: 1000 },
    {
      structuredOutput: {
        verdict: "approve",
        summary: "Looks fine.",
        findings: [],
        next_steps: [],
        evidence_checked: ["read src/app.mjs:1-80", "ran npm test"]
      }
    }
  );
  assert.match(rendered, /Evidence checked:/);
  assert.match(rendered, /ran npm test/);
});

test("an approve verdict with no evidence list says so", () => {
  const rendered = renderReviewOutput(
    { id: "grok-review-2", kind: "review", status: "completed", durationMs: 1000 },
    { structuredOutput: { verdict: "approve", summary: "Fine.", findings: [], next_steps: [] } }
  );
  assert.match(rendered, /no evidence list/i);
});

// B1 review finding F1 + SPEC X2: these signals used to reach only --json and
// stderr, so the plain-text detail view showed a degraded or evidence-free run
// as an ordinary one.
test("status <id> shows warnings and undeclared flags in plain text", () => {
  const fake = makeFakeEnv({
    extra: { GROK_FAKE_HELP_HIDE: "--deny,--disallowed-tools", GROK_FAKE_TEXT: "degraded" }
  });
  const cwd = makeTempGitRepo();
  const run = runCompanion(["task", "--json", "look"], { env: fake.env, cwd });
  const { jobId } = JSON.parse(run.stdout);

  const detail = runCompanion(["status", jobId], { env: fake.env, cwd });
  assert.match(detail.stdout, /Warnings:/);
  assert.match(detail.stdout, /read-only enforcement degraded/);
  assert.match(detail.stdout, /Flags the installed CLI does not declare: .*--deny/);
});
