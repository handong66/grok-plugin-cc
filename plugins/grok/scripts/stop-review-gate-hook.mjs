#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { classifyFailure } from "./lib/classify.mjs";
import { collectReviewInput } from "./lib/git.mjs";
import { getGrokAvailability } from "./lib/grokcli.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { SESSION_ID_ENV } from "./lib/session-env.mjs";
import {
  getConfig,
  listJobs,
  readStopGateMarker,
  reconcileOrphanJobs,
  resolveStateFile,
  setConfig
} from "./lib/state.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

// Five minutes, not the fifteen that exactly matched the hook budget in
// hooks.json — a timeout message the host kills at the same instant is a
// message nobody receives. The run itself gets a slightly shorter deadline
// (SPEC G4) so the companion answers with a typed failure instead of dying
// here. (SPEC G9)
const STOP_REVIEW_TIMEOUT_MS = 5 * 60 * 1000;
const STOP_REVIEW_RUN_TIMEOUT_MS = STOP_REVIEW_TIMEOUT_MS - 30_000;
// Two consecutive infrastructure failures mean the gate is broken, not that the
// work is. Blocking on a broken gate is the failure mode this whole item is
// about, so it turns itself off instead. (SPEC G9)
const MAX_INCONCLUSIVE_RUNS = 2;
const INCONCLUSIVE_STREAK_KEY = "stopReviewGateInconclusiveRuns";
// `--wait` is a Claude Code side execution flag, not a companion one, so the
// old "Run /grok:review --wait manually" was advice that cannot be followed.
const ESCAPE_HATCH =
  "Run /grok:review yourself if you still want the check, or turn the gate off with /grok:setup --disable-review-gate.";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function emitDecision(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

// The one useful thing this hook did while the gate was off — "job <id> is
// still running" — went to stderr, which reaches neither the model nor the
// transcript: 348 recorded Stop records carry an empty hook content field. It
// is a non-blocking hook payload now, so an unreaped job is visible before the
// session ends. (SPEC X6)
function reportRunningJob(message) {
  if (!message) {
    return;
  }
  emitDecision({ systemMessage: message });
}

function buildStopReviewPrompt(input = {}, snapshot = null) {
  const lastAssistantMessage = String(input.last_assistant_message ?? "").trim();
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const claudeResponseBlock = lastAssistantMessage
    ? ["Previous Claude response:", lastAssistantMessage].join("\n")
    : "";
  const base = interpolateTemplate(template, {
    CLAUDE_RESPONSE_BLOCK: claudeResponseBlock
  });
  return snapshot?.input
    ? `${base}\n\nReview only this submission-time snapshot (diff hash ${snapshot.diffHash}); later workspace changes are out of scope:\n\n${snapshot.input}`
    : base;
}

// Three outcomes, not two. Only a verdict Grok actually reached may hold the
// session open; every infrastructure failure — no output, non-zero exit,
// unparsable JSON, an unrecognised first line, a timeout — is `inconclusive`
// and lets the stop through. Four of the five non-ALLOW paths used to block.
// (SPEC G9)
function allow() {
  return { verdict: "allow" };
}

function block(reason) {
  return { verdict: "block", reason };
}

function inconclusive(code, detail) {
  return { verdict: "inconclusive", code, detail };
}

function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return inconclusive("empty_output", "the review task returned no final output");
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return allow();
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return block(`Grok stop-time review found issues that still need fixes before ending the session: ${reason}`);
  }

  return inconclusive(
    "unrecognised_verdict",
    `the review task answered with neither ALLOW: nor BLOCK: (first line: ${firstLine.slice(0, 120)})`
  );
}

// The companion's own typed failure code, when it produced one, beats anything
// this hook could infer from a stderr blob. (SPEC G5/G9)
function failureFromEnvelope(stdout) {
  try {
    const payload = JSON.parse(stdout);
    return payload?.failure ?? null;
  } catch {
    return null;
  }
}

function runStopReview(cwd, input = {}, snapshot = null) {
  const scriptPath = path.join(SCRIPT_DIR, "grok-companion.mjs");
  const prompt = buildStopReviewPrompt(input, snapshot);
  const childEnv = {
    ...process.env,
    ...(input.session_id ? { [SESSION_ID_ENV]: input.session_id } : {}),
    GROK_COMPANION_JOB_ORIGIN: "stop-gate",
    GROK_COMPANION_DIFF_HASH: snapshot?.diffHash ?? ""
  };
  const result = spawnSync(
    process.execPath,
    [scriptPath, "task", "--json", "--kill-after-ms", String(STOP_REVIEW_RUN_TIMEOUT_MS), prompt],
    {
      cwd,
      env: childEnv,
      encoding: "utf8",
      timeout: STOP_REVIEW_TIMEOUT_MS
    }
  );

  if (result.error?.code === "ETIMEDOUT") {
    return inconclusive(
      "timeout",
      `the review task did not finish within ${Math.round(STOP_REVIEW_TIMEOUT_MS / 60000)} minutes`
    );
  }

  if (result.status !== 0) {
    const failure = failureFromEnvelope(result.stdout);
    const detail = String(result.stderr || result.stdout || "").trim();
    const classified =
      failure ??
      classifyFailure({
        exitCode: result.status,
        spawnError: result.error ? String(result.error.message ?? result.error) : null,
        stderrTail: detail
      });
    return inconclusive(
      classified.code,
      classified.guidance ? `${classified.code} — ${classified.guidance}` : detail || classified.code
    );
  }

  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return inconclusive("worker_error", "the review task returned output this hook could not parse");
  }
}

// Config writes live in their own try/catch: a hook must not throw, and a
// store this process cannot write is not a reason to hold the session open.
function recordInconclusiveRun(cwd) {
  try {
    const streak = Number(getConfig(cwd)[INCONCLUSIVE_STREAK_KEY] ?? 0) + 1;
    setConfig(cwd, INCONCLUSIVE_STREAK_KEY, streak);
    if (streak >= MAX_INCONCLUSIVE_RUNS) {
      setConfig(cwd, "stopReviewGate", false);
      setConfig(cwd, INCONCLUSIVE_STREAK_KEY, 0);
      return { streak, disabled: true };
    }
    return { streak, disabled: false };
  } catch {
    return { streak: null, disabled: false };
  }
}

function clearInconclusiveRuns(cwd) {
  try {
    if (Number(getConfig(cwd)[INCONCLUSIVE_STREAK_KEY] ?? 0) !== 0) {
      setConfig(cwd, INCONCLUSIVE_STREAK_KEY, 0);
    }
  } catch {
    // A gate that reached a verdict is working; bookkeeping may fail quietly.
  }
}

function filterJobsForCurrentSession(jobs, input = {}) {
  const sessionId = input.session_id || process.env[SESSION_ID_ENV] || null;
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function currentHead(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return null;
  }
}

function collectStopSnapshot(cwd) {
  try {
    const review = collectReviewInput(cwd, { scope: "auto" });
    const head = currentHead(cwd) ?? "no-head";
    const input = String(review.input ?? "");
    return { input, diffHash: createHash("sha256").update(`${head}\0${input}`).digest("hex") };
  } catch {
    return { input: "", diffHash: createHash("sha256").update(`unavailable\0${cwd}`).digest("hex") };
  }
}

// The marker answers in one read what 1,041 recorded invocations answered by
// parsing the whole store — the gate was never enabled once in 25 workspaces.
// A store written before the marker existed has none, so the config decides and
// the marker is healed for next time. (SPEC X6)
function gateEnabled(cwd) {
  const marked = readStopGateMarker(cwd);
  if (marked !== null) {
    return marked;
  }
  const enabled = Boolean(getConfig(cwd).stopReviewGate);
  setConfig(cwd, "stopReviewGate", enabled);
  return enabled;
}

function main() {
  const input = readHookInput();
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  // A repository that has never used this plugin has nothing to check and
  // nothing to report: that is the whole hook, for the price of node starting.
  if (!fs.existsSync(resolveStateFile(workspaceRoot))) {
    return;
  }

  reconcileOrphanJobs(workspaceRoot);
  const allJobs = listJobs(workspaceRoot);
  const jobs = filterJobsForCurrentSession(allJobs, input);
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? `Grok job ${runningJob.id} is still running. Check /grok:status and use /grok:cancel ${runningJob.id} if you want to stop it before ending the session.`
    : null;

  if (!gateEnabled(workspaceRoot)) {
    reportRunningJob(runningTaskNote);
    return;
  }

  const snapshot = collectStopSnapshot(cwd);
  const reusable = allJobs.find(
    (job) => job.origin === "stop-gate" && job.diffHash === snapshot.diffHash && (job.status === "queued" || job.status === "running")
  );
  let review;
  if (reusable) {
    review = inconclusive(
      "gate_job_running",
      `same-diff gate job ${reusable.id} is still running; resume with grok-companion.mjs result ${reusable.id} --wait --json`
    );
  } else {
    const availability = getGrokAvailability();
    // An inconclusive probe must not silently disable the gate either.
    if (!availability.available || availability.auth === "no") {
      logNote(`Grok is not set up for the review gate. ${availability.detail ?? ""} Run /grok:setup.`);
      logNote(runningTaskNote);
      return;
    }
    review = runStopReview(cwd, input, snapshot);
  }

  if (review.verdict === "block") {
    clearInconclusiveRuns(workspaceRoot);
    emitDecision({
      decision: "block",
      reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
    });
    return;
  }

  if (review.verdict === "allow") {
    clearInconclusiveRuns(workspaceRoot);
    reportRunningJob(runningTaskNote);
    return;
  }

  // Inconclusive: the gate could not reach a verdict, so it has nothing to say
  // about the work and must not hold the session open.
  const { streak, disabled } = recordInconclusiveRun(workspaceRoot);
  logNote(
    `Grok stop-time review was inconclusive (${review.code}): ${review.detail}. Ending the turn anyway. ${ESCAPE_HATCH}`
  );
  if (disabled) {
    logNote(
      `The stop-time review gate has been disabled after ${MAX_INCONCLUSIVE_RUNS} consecutive inconclusive runs. Fix the cause, then re-enable it with /grok:setup --enable-review-gate.`
    );
  } else if (streak != null) {
    logNote(
      `Inconclusive run ${streak} of ${MAX_INCONCLUSIVE_RUNS}; the gate disables itself after ${MAX_INCONCLUSIVE_RUNS}.`
    );
  }
  reportRunningJob(runningTaskNote);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
