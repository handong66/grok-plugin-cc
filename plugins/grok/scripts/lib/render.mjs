const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return "-";
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
}

// Coarse on purpose: this only ever answers "how stale is this thread?".
// A 33-day-old resume candidate was once offered as "Recommended" with no hint
// of its age. (SPEC G8)
export function fmtAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return null;
  }
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  }
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

export function firstLine(text, maxLength = 120) {
  const line = String(text ?? "").split(/\r?\n/, 1)[0].trim();
  return truncate(line, maxLength);
}

// Structural lines carry no information about *this* job: the prompting skill
// mandates XML-tagged prompts, so 9 of 41 recorded jobs had the literal preview
// `<task>` and could not be told apart in /grok:status or in the resume prompt.
const STRUCTURAL_LINE = /^(?:<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?\/?>|```.*|~~~.*|[-=*_#]{2,}|#{1,6})$/;

// Never throws: a preview must not be able to fail a run. (SPEC G7)
export function describePrompt(text, maxLength = 120) {
  try {
    const source = typeof text === "string" ? text : String(text ?? "");
    const parts = [];
    for (const rawLine of source.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || STRUCTURAL_LINE.test(line)) {
        continue;
      }
      // Content sharing a line with its tags keeps the content.
      const stripped = line.replace(/<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?\/?>/g, " ").replace(/\s+/g, " ").trim();
      if (!stripped) {
        continue;
      }
      parts.push(stripped);
      if (parts.join(" ").length >= maxLength) {
        break;
      }
    }
    const described = parts.join(" ").trim();
    return described ? truncate(described, maxLength) : firstLine(source, maxLength);
  } catch {
    // Even the fallback must not be able to throw (an exotic object can make
    // String() itself fail), so it degrades to no preview at all.
    try {
      return firstLine(text, maxLength);
    } catch {
      return "";
    }
  }
}

function truncate(text, maxLength) {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function footer(job) {
  const lines = ["", "---", `Job: ${job.id} (${job.kind}, ${job.status}, ${fmtDuration(job.durationMs)})`];
  if (job.grokSessionId) {
    lines.push(`Grok session: ${job.grokSessionId}`);
    lines.push(`Continue in Grok with: grok --resume ${job.grokSessionId}`);
  }
  return lines.join("\n");
}

export function renderTaskOutput(job, payload) {
  const text = String(payload.rawOutput ?? "").trim();
  const body = text || "[Grok returned no final output]";
  return `${body}\n${footer(job)}`;
}

export function renderTaskFailure(job, payload) {
  const lines = [];
  // The code and the next step come first: the rescue subagent forwards this
  // stdout verbatim and is forbidden from adding analysis, so anything below a
  // wall of stderr may never be read. (SPEC G5)
  if (payload.failure?.code) {
    lines.push(`Failure: ${payload.failure.code} (retryable: ${payload.failure.retryable ? "yes" : "no"})`);
    if (payload.failure.guidance) {
      lines.push(`Next: ${payload.failure.guidance}`);
    }
    lines.push("");
  }
  lines.push(`Grok ${job.kind} run failed (exit code ${payload.exitCode ?? "unknown"}).`);
  if (payload.errorMessage) {
    lines.push(`Grok reported: ${payload.errorMessage}`);
  }
  if (payload.spawnError) {
    lines.push(`Spawn error: ${payload.spawnError}`);
  }
  const stderr = String(payload.stderrTail ?? "").trim();
  if (stderr) {
    lines.push("", "Most recent stderr:", "```", stderr.split(/\r?\n/).slice(-15).join("\n"), "```");
  }
  if (String(payload.rawOutput ?? "").trim()) {
    lines.push("", "Partial output:", String(payload.rawOutput).trim());
  }
  lines.push(footer(job));
  return lines.join("\n");
}

export function renderReviewOutput(job, payload) {
  const review = payload.structuredOutput;
  // An object without a `verdict` is not a review, whatever else it contains.
  // Rendering one anyway produced `Verdict: NEEDS ATTENTION` over an empty
  // summary and `No material findings.` — a view indistinguishable from a real
  // clean review. The raw-output fallback is the honest answer instead.
  const hasVerdict =
    review &&
    typeof review === "object" &&
    !Array.isArray(review) &&
    typeof review.verdict === "string" &&
    review.verdict.trim().length > 0;
  if (!hasVerdict) {
    const raw = String(payload.rawOutput ?? "").trim();
    return [
      "Grok returned review output that did not match the expected schema. Raw output below.",
      "",
      raw || "[empty output]",
      footer(job)
    ].join("\n");
  }

  const lines = [];
  const verdict = review.verdict === "approve" ? "APPROVE" : "NEEDS ATTENTION";
  lines.push(`Verdict: ${verdict}`);
  lines.push("");
  lines.push(String(review.summary ?? "").trim());

  const findings = Array.isArray(review.findings) ? [...review.findings] : [];
  findings.sort(
    (left, right) => (SEVERITY_ORDER[left.severity] ?? 9) - (SEVERITY_ORDER[right.severity] ?? 9)
  );

  if (findings.length === 0) {
    lines.push("", "No material findings.");
  } else {
    lines.push("", `Findings (${findings.length}):`);
    findings.forEach((finding, index) => {
      const location = `${finding.file}:${finding.line_start}${
        finding.line_end && finding.line_end !== finding.line_start ? `-${finding.line_end}` : ""
      }`;
      const confidence = Number.isFinite(finding.confidence)
        ? ` (confidence ${Number(finding.confidence).toFixed(2)})`
        : "";
      lines.push("", `${index + 1}. [${finding.severity}] ${finding.title} — ${location}${confidence}`);
      if (finding.body) {
        lines.push(`   ${String(finding.body).trim().replace(/\n/g, "\n   ")}`);
      }
      if (finding.recommendation) {
        lines.push(`   Recommendation: ${String(finding.recommendation).trim().replace(/\n/g, "\n   ")}`);
      }
    });
  }

  // SPEC X2: a verdict is only worth as much as what was actually inspected —
  // 30 of 64 succeeded review-style runs on the sibling runtime opened nothing.
  const evidence = Array.isArray(review.evidence_checked)
    ? review.evidence_checked.filter((entry) => typeof entry === "string" && entry.trim())
    : [];
  if (evidence.length > 0) {
    lines.push("", "Evidence checked:");
    for (const entry of evidence) {
      lines.push(`- ${entry}`);
    }
  } else if (review.verdict === "approve") {
    lines.push("", "Evidence checked: none reported (no evidence list) — treat this approval as an opinion.");
  }

  const nextSteps = Array.isArray(review.next_steps) ? review.next_steps.filter(Boolean) : [];
  if (nextSteps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  lines.push(footer(job));
  return lines.join("\n");
}

export function renderJobList(jobs, { gateEnabled = false } = {}) {
  const lines = [`Review gate: ${gateEnabled ? "enabled" : "disabled"}`];
  if (jobs.length === 0) {
    lines.push("", "No Grok jobs recorded for this repository yet.");
    return lines.join("\n");
  }
  lines.push("", "id | kind | status | elapsed | summary");
  for (const job of jobs) {
    const elapsed =
      job.status === "running" || job.status === "queued"
        ? fmtDuration(Date.now() - Date.parse(job.createdAt ?? "") || 0)
        : fmtDuration(job.durationMs);
    lines.push(
      [job.id, job.kind, job.status, elapsed, firstLine(job.summary ?? job.promptPreview ?? "", 80)].join(" | ")
    );
  }
  lines.push("", "Use /grok:result <id> for finished output, /grok:cancel <id> to stop a running job.");
  return lines.join("\n");
}

export function renderJobDetail(job, payload, logTail) {
  const lines = [
    `Job: ${job.id}`,
    `Kind: ${job.kind}`,
    `Status: ${job.status}`,
    `Created: ${job.createdAt}`,
    `Updated: ${job.updatedAt}`,
    `Duration: ${fmtDuration(job.durationMs)}`
  ];
  if (job.model) {
    lines.push(`Model: ${job.model}`);
  }
  // grok reports these in its headless payload; before SPEC G6 they were parsed
  // and dropped, so all 41 recorded jobs said `model: null` and no run could be
  // attributed to a model or a cost after the fact.
  if (Array.isArray(job.modelsUsed) && job.modelsUsed.length > 0) {
    lines.push(`Model(s) used: ${job.modelsUsed.join(", ")}`);
  }
  if (Number.isFinite(job.numTurns)) {
    lines.push(`Turns: ${job.numTurns}`);
  }
  if (Number.isFinite(job.costUsd)) {
    lines.push(`Cost: $${job.costUsd}`);
  }
  if (job.stopReason) {
    lines.push(`Stop reason: ${job.stopReason}`);
  }
  if (job.failureCode) {
    lines.push(`Failure: ${job.failureCode} (retryable: ${job.retryable ? "yes" : "no"})`);
  }
  if (job.grokSessionId) {
    lines.push(`Grok session: ${job.grokSessionId} (grok --resume ${job.grokSessionId})`);
  }
  if (job.promptPreview) {
    lines.push(`Prompt: ${job.promptPreview}`);
  }
  // Until now these only reached `--json` and stderr, so the plain-text detail
  // view hid a degraded read-only run or an evidence-free verdict (B1 review
  // finding F1, SPEC X2).
  if (Array.isArray(job.warnings) && job.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of job.warnings) {
      lines.push(`- ${warning}`);
    }
  }
  if (Array.isArray(job.omittedFlags) && job.omittedFlags.length > 0) {
    lines.push(`Flags the installed CLI does not declare: ${job.omittedFlags.join(", ")}`);
  }
  if (logTail) {
    lines.push("", "Recent activity:", "```", logTail, "```");
  }
  if (payload && (job.status === "completed" || job.status === "failed")) {
    lines.push("", "Stored output available. Run /grok:result " + job.id + " to see it.");
  }
  return lines.join("\n");
}
