import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describePrompt,
  fmtDuration,
  firstLine,
  renderJobList,
  renderReviewOutput,
  renderTaskFailure,
  renderTaskOutput
} from "../plugins/grok/scripts/lib/render.mjs";

const job = {
  id: "review-x",
  kind: "review",
  status: "completed",
  durationMs: 65_000,
  grokSessionId: "01a00943-render"
};

test("renderReviewOutput orders findings by severity and keeps the session hint", () => {
  const rendered = renderReviewOutput(job, {
    structuredOutput: {
      verdict: "needs-attention",
      summary: "Two problems.",
      findings: [
        { severity: "low", title: "Nit", body: "b", file: "a.js", line_start: 1, line_end: 1, confidence: 0.5, recommendation: "r" },
        { severity: "critical", title: "Boom", body: "b", file: "b.js", line_start: 2, line_end: 3, confidence: 0.9, recommendation: "r" }
      ],
      next_steps: ["fix Boom"]
    }
  });
  assert.match(rendered, /Verdict: NEEDS ATTENTION/);
  assert.ok(rendered.indexOf("Boom") < rendered.indexOf("Nit"), "critical must render before low");
  assert.match(rendered, /b\.js:2-3/);
  assert.match(rendered, /grok --resume 01a00943-render/);
});

test("renderReviewOutput falls back to raw output when schema parsing failed", () => {
  const rendered = renderReviewOutput(job, { structuredOutput: null, rawOutput: "free-form review text" });
  assert.match(rendered, /did not match the expected schema/);
  assert.match(rendered, /free-form review text/);
});

// B2 review finding F2: the old guard only checked `typeof === "object"`, so an
// object with no `verdict` rendered as `Verdict: NEEDS ATTENTION` over an empty
// summary and `No material findings.` — visually a real, clean review.
test("renderReviewOutput refuses an object that carries no verdict", () => {
  const rendered = renderReviewOutput(job, {
    structuredOutput: { note: "unrelated" },
    rawOutput: 'I could not review.\n{"note":"unrelated"}'
  });
  assert.match(rendered, /did not match the expected schema/);
  assert.match(rendered, /I could not review/);
  assert.doesNotMatch(rendered, /Verdict:/);
  assert.doesNotMatch(rendered, /No material findings/);
});

test("renderTaskOutput appends the job footer", () => {
  const rendered = renderTaskOutput(job, { rawOutput: "did the thing" });
  assert.match(rendered, /did the thing/);
  assert.match(rendered, /Job: review-x \(review, completed, 1m05s\)/);
});

test("renderTaskFailure surfaces the stderr tail", () => {
  const rendered = renderTaskFailure(
    { ...job, status: "failed" },
    { exitCode: 1, stderrTail: 'Error: --deny "NotebookEdit": unsupported tool prefix: NotebookEdit' }
  );
  assert.match(rendered, /failed \(exit code 1\)/);
  assert.match(rendered, /unsupported tool prefix/);
});

test("renderJobList lists one row per job", () => {
  const rendered = renderJobList(
    [{ id: "task-1", kind: "task", status: "completed", durationMs: 2000, summary: "done" }],
    { gateEnabled: false }
  );
  assert.match(rendered, /Review gate: disabled/);
  assert.match(rendered, /task-1 \| task \| completed \| 2s \| done/);
});

test("format helpers behave", () => {
  assert.equal(fmtDuration(2_000), "2s");
  assert.equal(fmtDuration(Number.NaN), "-");
  assert.equal(firstLine("one\ntwo"), "one");
});

// SPEC G7: 9 of 41 recorded jobs had the literal preview `<task>`, because the
// preview was the first line and the prompting skill mandates XML-tagged
// prompts. Those 9 were unidentifiable in /grok:status and in the resume
// prompt.
test("describePrompt skips tag and fence lines and shows real content", () => {
  const xmlPrompt = [
    "<task>",
    "",
    "```",
    "Find why the availability probe reports a false negative after login.",
    "```",
    "</task>"
  ].join("\n");
  const described = describePrompt(xmlPrompt);
  assert.match(described, /availability probe/);
  assert.ok(!described.startsWith("<task>"), `preview must not be the tag: ${described}`);
});

test("describePrompt keeps content that shares a line with its tag", () => {
  assert.match(describePrompt("<task>Fix the flaky test</task>"), /Fix the flaky test/);
});

test("describePrompt falls back to the first line when there is no prose", () => {
  assert.equal(describePrompt("<task>\n</task>"), "<task>");
  assert.equal(describePrompt(""), "");
});

test("describePrompt never throws, whatever it is handed", () => {
  for (const input of [null, undefined, 42, { toString: null }, ["a", "b"]]) {
    assert.doesNotThrow(() => describePrompt(input));
  }
});

test("describePrompt caps the preview and marks the truncation", () => {
  const long = `<task>\n${"word ".repeat(200)}\n</task>`;
  const described = describePrompt(long);
  assert.ok(described.length <= 121, `preview was ${described.length} chars`);
  assert.match(described, /…$/);
});
