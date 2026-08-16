// SPEC X3: the user's own instruction, after a security review stopped a
// passing test run, was "don't interrupt my task again". A review must be able
// to take the operating boundary from the caller, and a finding outside it is
// advisory — never a blocker.
import assert from "node:assert/strict";
import { test } from "node:test";

import { renderReviewOutput } from "../plugins/grok/scripts/lib/render.mjs";
import { makeFakeEnv, makeTempGitRepo, runCompanion, sentPrompt } from "./helpers.mjs";

const JOB = { id: "grok-review-1", kind: "review", status: "completed", durationMs: 1000 };

function finding(overrides = {}) {
  return {
    severity: "high",
    title: "Unvalidated path",
    body: "The path is used as given.",
    file: "app.mjs",
    line_start: 3,
    line_end: 3,
    confidence: 0.7,
    recommendation: "Validate it.",
    ...overrides
  };
}

test("the caller's threat model reaches the reviewer verbatim", () => {
  const fake = makeFakeEnv({ mode: "review-json" });
  const cwd = makeTempGitRepo();
  runCompanion(
    ["review", "--json", "--threat-model", "single-user local application; no network exposure"],
    { env: fake.env, cwd }
  );

  const prompt = sentPrompt(fake);
  assert.match(prompt, /single-user local application; no network exposure/);
  assert.match(prompt, /advisory/);
});

test("without one, the reviewer is told it is unspecified rather than left to invent it", () => {
  const fake = makeFakeEnv({ mode: "review-json" });
  runCompanion(["adversarial-review", "--json"], { env: fake.env, cwd: makeTempGitRepo() });
  const prompt = sentPrompt(fake);
  assert.match(prompt, /not specified by the caller/);
  assert.doesNotMatch(prompt, /\{\{THREAT_MODEL\}\}/, "the placeholder must always be filled");
});

test("the adversarial prompt uses failure-mode wording, not attack wording", () => {
  const fake = makeFakeEnv({ mode: "review-json" });
  runCompanion(["adversarial-review", "--json"], { env: fake.env, cwd: makeTempGitRepo() });
  const prompt = sentPrompt(fake);
  assert.doesNotMatch(prompt, /attack_surface|attack chains/);
  assert.match(prompt, /failure_surface/);
});

test("an out-of-model finding is rendered as advisory", () => {
  const rendered = renderReviewOutput(JOB, {
    rawOutput: "",
    structuredOutput: {
      verdict: "needs-attention",
      summary: "One issue.",
      findings: [finding({ in_model: false })],
      next_steps: [],
      evidence_checked: ["read app.mjs:1-40"]
    }
  });
  assert.match(rendered, /out-of-model, advisory/);
  assert.match(rendered, /not a reason to stop what you are doing/);
});

// external review X8: the annotation arrived four lines below the verdict, and
// the verdict line is the one a reader (or a skim of the first line) acts on.
// The renderer must not rewrite `review.verdict` — inventing a verdict Grok did
// not give is worse — so the line says both things at once.
test("an all-advisory verdict says so on the verdict line itself", () => {
  const rendered = renderReviewOutput(JOB, {
    rawOutput: "",
    structuredOutput: {
      verdict: "needs-attention",
      summary: "One issue.",
      findings: [finding({ in_model: false }), finding({ in_model: false, title: "Also outside" })],
      next_steps: [],
      evidence_checked: ["read app.mjs:1-40"]
    }
  });
  const verdictLine = rendered.split("\n")[0];
  assert.match(verdictLine, /^Verdict: NEEDS ATTENTION/);
  assert.match(verdictLine, /advisory/i);
  assert.match(verdictLine, /out of the operating model|out-of-model/i);
});

test("a verdict with something in model is not annotated as advisory", () => {
  const rendered = renderReviewOutput(JOB, {
    rawOutput: "",
    structuredOutput: {
      verdict: "needs-attention",
      summary: "One issue.",
      findings: [finding({ in_model: true }), finding({ in_model: false })],
      next_steps: [],
      evidence_checked: ["read app.mjs:1-40"]
    }
  });
  assert.equal(rendered.split("\n")[0], "Verdict: NEEDS ATTENTION");
});

test("an approving verdict is never annotated, whatever the findings say", () => {
  const rendered = renderReviewOutput(JOB, {
    rawOutput: "",
    structuredOutput: {
      verdict: "approve",
      summary: "Fine.",
      findings: [finding({ in_model: false, severity: "low" })],
      next_steps: [],
      evidence_checked: ["read app.mjs:1-40"]
    }
  });
  assert.equal(rendered.split("\n")[0], "Verdict: APPROVE");
});

test("an in-model finding keeps its normal weight", () => {
  const rendered = renderReviewOutput(JOB, {
    rawOutput: "",
    structuredOutput: {
      verdict: "needs-attention",
      summary: "One issue.",
      findings: [finding({ in_model: true }), finding({ in_model: false, title: "Theoretical" })],
      next_steps: [],
      evidence_checked: ["read app.mjs:1-40"]
    }
  });
  assert.doesNotMatch(
    rendered,
    /Every finding below is out of the operating model/,
    "a mixed list still contains something blocking"
  );
  assert.match(rendered, /1\. \[high\] Unvalidated path/);
  assert.match(rendered, /out-of-model, advisory: Theoretical/);
});

test("findings with no in_model key behave exactly as before", () => {
  const rendered = renderReviewOutput(JOB, {
    rawOutput: "",
    structuredOutput: {
      verdict: "needs-attention",
      summary: "One issue.",
      findings: [finding()],
      next_steps: [],
      evidence_checked: ["read app.mjs:1-40"]
    }
  });
  assert.doesNotMatch(rendered, /out-of-model/);
});
