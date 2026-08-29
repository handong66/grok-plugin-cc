#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { tokenize, parseFlags } from "./lib/args.mjs";
import { classifyFailure, isBadStopReason } from "./lib/classify.mjs";
import { collectReviewInput } from "./lib/git.mjs";
import {
  DEFAULT_RUN_TIMEOUT_MS,
  EXECUTION_CAPABLE_MODES,
  getGrokAvailability,
  runGrok,
  validateModel
} from "./lib/grokcli.mjs";
import { findNewerInstalledVersion, readPluginVersion } from "./lib/plugin-meta.mjs";
import { isProcessAlive, terminateProcessTree } from "./lib/process.mjs";
import { hasReviewVerdict, splitFinalOutput } from "./lib/output.mjs";
import {
  loadHeadlessPreamble,
  loadPromptTemplate,
  loadReadOnlyPreamble,
  interpolateTemplate
} from "./lib/prompts.mjs";
import {
  describePrompt,
  fmtAge,
  fmtDuration,
  firstLine,
  renderJobDetail,
  renderJobList,
  renderReviewOutput,
  renderTaskFailure,
  renderTaskOutput
} from "./lib/render.mjs";
import { RUN_TIMEOUT_ENV, SESSION_ID_ENV, TRANSCRIPT_PATH_ENV } from "./lib/session-env.mjs";
import {
  clearFailureCooldown,
  describeOwnerlessRecovery,
  describeStorePlugin,
  findJob,
  findJobInOtherStores,
  FOREIGN_STORE_CODE,
  generateJobId,
  getConfig,
  isAdoptableStore,
  isForeignJobId,
  listJobs,
  listSkippedResumeCandidates,
  pinStateDir,
  readFailureCooldown,
  readJobFile,
  recordFailureCooldown,
  reconcileOrphanJobs,
  resolveCacheFile,
  resolveResumeCandidate,
  resolveJobLogFile,
  resolveJobInputFile,
  resolveJobPromptFile,
  resolveStateDir,
  setConfig,
  STATE_OWNER,
  UNREADABLE_STORE_CODE,
  upsertJob,
  writeJobInputFile,
  writeJobFile
} from "./lib/state.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
const JOB_WORKER_PATH = path.join(SCRIPT_DIR, "job-worker.mjs");
const PLUGIN_VERSION = readPluginVersion(ROOT_DIR);
const REVIEW_SCHEMA_PATH = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const REVIEW_RULES =
  "You are running a non-interactive code review job. Never modify files and never run commands with side effects.";
const THREAT_MODEL_UNSPECIFIED = "not specified by the caller";
const SETUP_GUIDANCE =
  "Install the Grok CLI so the `grok` binary is on PATH, then sign in with `grok login`. Run /grok:setup to re-check.";
// Every spelling of "this run may act". `--yolo` and `--always-approve` are
// documented as the explicit form of `--write`, so they have to imply it: gating
// them on `!readOnly` made `task --yolo` a read-only run with no approval flag.
// (external review X3)
const WRITE_REQUEST_FLAGS = ["--write", "--yolo", "--always-approve"];
const STATUS_WAIT_POLL_MS = 2000;
const STATUS_WAIT_DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const WORKER_ACK_TIMEOUT_MS = 5_000;
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
let inFlightChildPid = null;
let receivedWorkerSignal = null;
let workerSignalHandlersInstalled = false;

function installWorkerSignalHandlers() {
  if (workerSignalHandlersInstalled) return;
  workerSignalHandlersInstalled = true;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      receivedWorkerSignal = signal;
      if (Number.isInteger(inFlightChildPid) && inFlightChildPid > 1) {
        terminateProcessTree(inFlightChildPid);
      }
    });
  }
}

// Every subcommand answers `--help` itself. Before this, `--help` was not a
// declared flag, so it fell into the free text: `task --help` became the prompt
// and grok died with `a value is required for '--single <PROMPT>'` after
// burning a job record (task-mrqlhmax-dj8vpo). Help never creates a job and
// never contacts Grok. (SPEC G2)
const HELP_FLAGS = ["--help", "-h"];
const SUBCOMMAND_USAGE = {
  setup: [
    "Usage: grok-companion setup [--json] [--enable-review-gate|--disable-review-gate] [--self-test]",
    "",
    "Reports whether the Grok CLI is installed, signed in, and which model it defaults to.",
    "Always re-probes; never reads the cached availability result.",
    "  --self-test  spend two real Grok turns end to end: a bounded read-only probe",
    "               using the exact flag set this runtime sends (reporting which",
    "               argument the CLI rejected if it fails), and one minimal review of",
    "               a synthetic one-line diff through --json-schema and the renderer"
  ],
  task: [
    "Usage: grok-companion task [options] <task text>",
    "",
    "Delegates one headless Grok turn. Read-only unless --write, --yolo or",
    "--always-approve is given.",
    "",
    "Prompt input (pick one; --prompt-file is the supported form for subagents):",
    "  --prompt-file <path>  read the prompt from a file, byte for byte",
    "  --prompt-stdin        read the prompt from stdin, byte for byte",
    "  <task text>           remaining arguments, joined with single spaces",
    "",
    "Options:",
    "  --json                machine-readable envelope on stdout",
    "  --write               allow edits and commands (--always-approve); default is read-only",
    "  --read-only           force the read-only default; wins over --write/--yolo",
    "  --yolo                explicit spelling of what --write already does (implies it)",
    "  --permission-mode <m> pass a grok permission mode through verbatim (default,",
    "                        acceptEdits, auto, dontAsk, bypassPermissions, plan).",
    "                        On grok 1.0.3, acceptEdits and dontAsk cancel a headless",
    "                        run at its first tool call; `auto` executes tools.",
    "                        The modes that execute tools (auto, bypassPermissions,",
    "                        default) are refused on a read-only run, and the",
    "                        `permissionMode` config default applies to write runs only.",
    "  --model <m>           passed through as `grok -m`; `fast`/`composer` map to grok-composer-2.5-fast",
    "  --effort <e>          passed through as `grok --reasoning-effort`",
    "  --max-turns <n>       passed through as `grok --max-turns` (this runtime sets no default)",
    "  --kill-after-ms <ms>  hard provider deadline (default 15m; also GROK_COMPANION_RUN_TIMEOUT_MS)",
    "  --wait-timeout-ms <ms> foreground observation budget; expiry leaves the job running",
    "  --background          submit to a detached worker and return jobId",
    "  --wait                explicitly select foreground observation (the default)",
    "  --timeout-ms <ms>     deprecated alias for --kill-after-ms; removed next minor",
    "  --resume-last         continue the most recent resumable Grok thread for this repository",
    "  --json-schema <s>     ask Grok for JSON matching this schema (file path or inline JSON)",
    "  --expect-json         fail the run when the answer carries no machine-readable object",
    "  --no-preamble         do not send the headless delegation preamble as `grok --rules`",
    "  --ignore-cooldown     run even while a quota/auth hold from the last failure is active"
  ],
  review: [
    "Usage: grok-companion review [--base <ref>] [--scope auto|working-tree|branch] [--threat-model <text>]",
    "                            [--kill-after-ms <ms>] [--wait-timeout-ms <ms>] [--background|--wait] [--json]",
    "",
    "Runs a read-only Grok review of local git changes and renders the structured verdict.",
    "  --threat-model <text>  the operating environment findings are judged against, e.g.",
    "                         'single-user local application; no network exposure'. Findings",
    "                         outside it come back marked advisory and never as blockers."
  ],
  "adversarial-review": [
    "Usage: grok-companion adversarial-review [--base <ref>] [--scope auto|working-tree|branch]",
    "                                         [--threat-model <text>] [--kill-after-ms <ms>] [--background|--wait] [--json] [focus text]",
    "",
    "Runs a read-only adversarial Grok review of local git changes."
  ],
  status: [
    "Usage: grok-companion status [job-id] [--all] [--wait] [--wait-timeout-ms <ms>] [--json]",
    "",
    "Without a job id, lists this session's jobs (--all for every job in this repository).",
    "Legacy --timeout-ms maps to --wait-timeout-ms for this release and is removed next minor."
  ],
  result: [
    "Usage: grok-companion result [job-id] [--wait] [--wait-timeout-ms <ms>] [--json] [--raw]",
    "",
    "Prints the stored output of a finished job; defaults to the most recent finished job.",
    "  --raw   print Grok's own output only, with no rendering and no job footer",
    "Legacy --timeout-ms maps to --wait-timeout-ms for this release and is removed next minor."
  ],
  cancel: ["Usage: grok-companion cancel [job-id] [--json]", "", "Idempotently terminates a running Grok job and its process tree."],
  "task-resume-candidate": [
    "Usage: grok-companion task-resume-candidate [--json]",
    "",
    "Reports the Grok thread that `task --resume-last` would continue, if any:",
    "the newest completed task run with a Grok session id, preferring this",
    "Claude session. Reports its age (`ageMs`/`ageLabel`) and prompt preview so",
    "the caller can say how stale it is; age only disqualifies a candidate when",
    "the `resumeMaxAgeMs` config key is set."
  ],
  transfer: [
    "Usage: grok-companion transfer [--source <claude-jsonl>]",
    "",
    "Imports the current Claude Code transcript into Grok as a resumable session."
  ]
};

const SUBCOMMANDS = Object.keys(SUBCOMMAND_USAGE);

// Every value-taking flag, grouped by the subcommand that declares it. These
// lists are the single source of truth: each `parseFlags` spec below uses its
// own list, and `VALUE_FLAGS_ACROSS_SUBCOMMANDS` is their union, which is what
// `takeStateDir` steps over. Keeping them as one declaration is not tidiness —
// when the two drifted apart (`--threat-model` and `--permission-mode` reached
// their subcommands but not the union), `takeStateDir` advanced a single token
// past them, took their value for the first positional and stopped, so a
// trailing `--state-dir <path>` was dropped in silence and the job went to the
// default store: the G7 dead end the option exists to close. A call site must
// never spell its own array out inline. (SPEC G7, X3, G11)
const TASK_VALUE_FLAGS = [
  "--model",
  "--effort",
  "--prompt-file",
  "--max-turns",
  "--json-schema",
  "--timeout-ms",
  "--kill-after-ms",
  "--wait-timeout-ms",
  "--permission-mode"
];
const REVIEW_VALUE_FLAGS = ["--base", "--scope", "--timeout-ms", "--kill-after-ms", "--wait-timeout-ms", "--threat-model"];
const STATUS_VALUE_FLAGS = ["--timeout-ms", "--wait-timeout-ms"];
const TRANSFER_VALUE_FLAGS = ["--source"];

function print(text) {
  process.stdout.write(`${text}\n`);
}

function wantsHelp(flags) {
  return HELP_FLAGS.some((flag) => flags.has(flag));
}

function printSubcommandHelp(name) {
  print([`grok-companion ${name}`, "", ...SUBCOMMAND_USAGE[name]].join("\n"));
}

function printJson(payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function claudeSessionId() {
  return process.env[SESSION_ID_ENV] || null;
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

// Deadline for one grok run: explicit flag, then env, then the store config,
// then the built-in default. (SPEC G4)
function resolveRunTimeoutMs(cwd, flagValue) {
  for (const candidate of [flagValue, process.env[RUN_TIMEOUT_ENV], getConfig(cwd).runTimeoutMs]) {
    const ms = Number(candidate);
    if (Number.isFinite(ms) && ms > 0) {
      return ms;
    }
  }
  return DEFAULT_RUN_TIMEOUT_MS;
}

function positiveIntegerFlag(flags, name, fallback) {
  const raw = flags.get(name);
  if (raw === undefined) return { value: fallback };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return { error: `${name} must be a positive integer number of milliseconds (got ${raw}).` };
  return { value };
}

function resolvePersistentOptions(cwd, flags) {
  const background = flags.has("--background");
  if (background && flags.has("--wait")) return { error: "Pass either --background or --wait, not both." };
  if (background && flags.has("--wait-timeout-ms")) return { error: "--wait-timeout-ms cannot be used with --background because the submitter does not wait." };
  if (flags.has("--timeout-ms") && flags.has("--kill-after-ms")) return { error: "Pass either deprecated --timeout-ms or --kill-after-ms, not both." };
  const fallback = resolveRunTimeoutMs(cwd, undefined);
  const kill = positiveIntegerFlag(flags, flags.has("--kill-after-ms") ? "--kill-after-ms" : "--timeout-ms", fallback);
  if (kill.error) return kill;
  const wait = positiveIntegerFlag(flags, "--wait-timeout-ms", STATUS_WAIT_DEFAULT_TIMEOUT_MS);
  if (wait.error) return wait;
  const warnings = [];
  if (flags.has("--timeout-ms")) {
    const warning = "--timeout-ms is deprecated for task/review; use --kill-after-ms. It will be removed in the next minor release.";
    warnings.push(warning);
    process.stderr.write(`grok-companion: warning: ${warning}\n`);
  }
  return { background, waitTimeoutMs: wait.value, killAfterMs: kill.value, warnings };
}

function resolveObserverOptions(flags) {
  if (flags.has("--timeout-ms") && flags.has("--wait-timeout-ms")) return { error: "Pass either deprecated --timeout-ms or --wait-timeout-ms, not both." };
  if ((flags.has("--timeout-ms") || flags.has("--wait-timeout-ms")) && !flags.has("--wait")) return { error: "--wait-timeout-ms/--timeout-ms requires --wait." };
  const wait = positiveIntegerFlag(flags, flags.has("--wait-timeout-ms") ? "--wait-timeout-ms" : "--timeout-ms", STATUS_WAIT_DEFAULT_TIMEOUT_MS);
  if (wait.error) return wait;
  const warnings = [];
  if (flags.has("--timeout-ms")) {
    const warning = "--timeout-ms is deprecated for status/result; use --wait-timeout-ms. It will be removed in the next minor release.";
    warnings.push(warning);
    process.stderr.write(`grok-companion: warning: ${warning}\n`);
  }
  return { waitTimeoutMs: wait.value, warnings };
}

function isTerminalJob(job) {
  if (!job || !TERMINAL_STATUSES.has(job.status)) return false;
  if (job.failureCode === "worker_error" && isProcessAlive(Number(job.workerPid))) return false;
  return true;
}

function publicJob(job) {
  if (!job) return null;
  return { ...job, provider: "grok", terminal: isTerminalJob(job), resultComplete: job.resultComplete ?? false, killAfterMs: job.killAfterMs ?? DEFAULT_RUN_TIMEOUT_MS, deadlineAt: job.deadlineAt ?? null };
}

function nextActions(jobId) {
  return { status: `grok-companion.mjs status ${jobId} --json`, result: `grok-companion.mjs result ${jobId} --wait --json`, cancel: `grok-companion.mjs cancel ${jobId} --json` };
}

// A run refused before it starts, because the last one failed for a reason
// that cannot resolve itself inside the hold. Costs nothing and creates no job
// record. (SPEC GC5)
function refusedByCooldown({ flags, asJson }) {
  if (flags.has("--ignore-cooldown")) {
    return false;
  }
  const cooldown = readFailureCooldown();
  if (!cooldown) {
    return false;
  }
  const remaining = fmtDuration(cooldown.expiresAt - Date.now());
  const failure = { code: cooldown.code, retryable: false, guidance: cooldown.guidance ?? null };
  const note =
    `Grok reported ${cooldown.code} at ${cooldown.at}; that will not fix itself within the hold, so this call was refused ` +
    `without contacting Grok (${remaining} left). Run /grok:setup once the account works again, or pass --ignore-cooldown to try anyway.`;
  if (asJson) {
    printJson({ ok: false, jobId: null, failure, cooldown, reason: note });
  } else {
    print(
      [
        `Failure: ${failure.code} (retryable: no)`,
        failure.guidance ? `Next: ${failure.guidance}` : null,
        "",
        note
      ]
        .filter((line) => line !== null)
        .join("\n")
    );
  }
  process.exitCode = 1;
  return true;
}

// The job handle must never land inside a `--json` envelope, so it goes to
// stderr there; Claude Code shows the caller both streams either way.
function makeAnnouncer(asJson) {
  return (line) => {
    if (asJson) {
      process.stderr.write(`${line}\n`);
    } else {
      print(line);
    }
  };
}

// An inconclusive probe is not a refusal: only `available:false` or an
// unambiguous `auth:'no'` may stop a run before the job record exists.
function requireGrokReady({ asJson }) {
  const availability = getGrokAvailability();
  if (availability.available && availability.auth !== "no") {
    return availability;
  }
  const reason = availability.available
    ? "Grok is installed but not signed in. Run `grok login` (or `!grok login` from Claude Code)."
    : `Grok CLI not found. ${SETUP_GUIDANCE}`;
  if (asJson) {
    printJson({ ok: false, reason, setupRequired: true });
  } else {
    print(`${reason}\nThen retry, or run /grok:setup for a full readiness report.`);
  }
  process.exitCode = 1;
  return null;
}

function availabilityWarnings(availability) {
  if (!availability || availability.auth !== "unknown") {
    return [];
  }
  return [`auth probe inconclusive (${availability.detail ?? "no detail"}); ran anyway`];
}

function loadReviewSchema() {
  return JSON.parse(fs.readFileSync(REVIEW_SCHEMA_PATH, "utf8"));
}

// `--json-schema` takes a path or inline JSON, so the review path's schema
// plumbing is reusable from `task`. (SPEC GC1)
function loadJsonSchemaArgument(value) {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return { error: "--json-schema requires a file path or inline JSON." };
  }
  if (!raw.startsWith("{")) {
    try {
      return { schema: JSON.parse(fs.readFileSync(path.resolve(raw), "utf8")) };
    } catch (error) {
      return {
        error: `Could not read --json-schema ${raw}: ${error instanceof Error ? error.message : error}`
      };
    }
  }
  try {
    return { schema: JSON.parse(raw) };
  } catch (error) {
    return {
      error: `--json-schema is neither a readable file nor valid JSON: ${error instanceof Error ? error.message : error}`
    };
  }
}

export async function runPreparedJob({
  kind,
  cwd,
  grokOptions,
  promptPreview,
  model = null,
  effort = null,
  expectJson = false,
  warnings = [],
  timeoutMs = null,
  announce = null,
  jobId = generateJobId(kind === "task" ? "task" : kind === "review" ? "review" : "adv"),
  workerPid = process.pid
}) {
  installWorkerSignalHandlers();
  receivedWorkerSignal = null;
  const logFile = resolveJobLogFile(cwd, jobId);
  // The prompt is handed to grok as a file so no shell, tokenizer or clap
  // parser can rewrite it on the way in (SPEC G2). It is pruned with the job.
  let promptFile = resolveJobPromptFile(cwd, jobId);
  try {
    fs.writeFileSync(promptFile, String(grokOptions.prompt ?? ""), "utf8");
  } catch {
    promptFile = null;
  }

  upsertJob(cwd, {
    id: jobId,
    kind,
    status: "running",
    provider: "grok",
    schemaVersion: 2,
    origin: process.env.GROK_COMPANION_JOB_ORIGIN ?? null,
    diffHash: process.env.GROK_COMPANION_DIFF_HASH ?? null,
    cwd,
    workerPid,
    sessionId: claudeSessionId(),
    model,
    effort,
    promptPreview: describePrompt(promptPreview, 160),
    logFile,
    stateDir: resolveStateDir(cwd),
    runtimeVersion: PLUGIN_VERSION,
    warnings,
    startedAt: new Date().toISOString(),
    killAfterMs: timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
    deadlineAt: new Date(Date.now() + (timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS)).toISOString()
  });

  // The handle goes out before the run starts. Claude Code moves a Bash call to
  // the background after 120s and 17% of recorded jobs ran longer than that; a
  // caller cut off at the wall used to be left with no id to poll at all.
  // (SPEC G4)
  announce?.(`Job: ${jobId} (running)`);

  const outcome = await runGrok(
    { ...grokOptions, promptFile },
    {
      cwd,
      logFile,
      timeoutMs: timeoutMs ?? undefined,
      onSpawn: (child) => {
        inFlightChildPid = child.pid;
        upsertJob(cwd, { id: jobId, childPid: child.pid });
      }
    }
  );
  inFlightChildPid = null;

  // Warnings raised while building the argv (e.g. a CLI that does not declare
  // `--deny`, which degrades the read-only guarantee) are only known once the
  // run has started, so they are merged onto the job record afterwards.
  const allWarnings = [...warnings, ...(outcome.warnings ?? [])];
  const parsed = outcome.parsed ?? {};
  // grok reports usage errors (e.g. an invalid --reasoning-effort) as an
  // {"type":"error"} payload with exit code 0; treat those as failures.
  const grokError = parsed.type === "error" ? (parsed.message ?? "unknown grok error") : null;
  // "Completed" now means Grok actually finished and said something. An empty
  // string used to pass, so empty answers were recorded as completed with exit
  // 0 and every programmatic caller treated them as success. (SPEC G6)
  const emptyOutput = typeof parsed.text === "string" && parsed.text.trim().length === 0;
  const isVerdictKind = kind === "review" || kind === "adversarial-review";
  // The answer and the machine-readable part of it are separated here rather
  // than by the caller: 29 of 89 recorded companion calls ended in a hand-built
  // shell filter, and those filters became their own failure source. (SPEC GC1)
  // GC1 scopes that separation to `task`. A review verdict may only come from
  // grok's `--json-schema` channel: scraping prose for a review would let any
  // unrelated object in the answer render as a verdict object with no findings
  // and an empty summary, which reads exactly like a real "nothing to report".
  const split = splitFinalOutput(parsed.text ?? outcome.stdout ?? "", {
    structuredOutput: parsed.structuredOutput ?? null,
    extractFromText: !isVerdictKind
  });
  const structuredOutputMissing = Boolean(expectJson) && !split.structuredOutput;
  const ok =
    outcome.exitCode === 0 &&
    !outcome.spawnError &&
    !grokError &&
    typeof parsed.text === "string" &&
    !emptyOutput &&
    !structuredOutputMissing &&
    !isBadStopReason(parsed.stopReason);
  // A typed code with a next step, computed from the process-level evidence
  // only (never from Grok's own answer text). (SPEC G5)
  const failure = ok
    ? null
    : receivedWorkerSignal
      ? {
          code: "interrupted",
          retryable: true,
          guidance: `The detached worker received ${receivedWorkerSignal}; partial output and any Grok session id were saved. Resume or submit a new job.`
        }
      : classifyFailure({
        exitCode: outcome.exitCode,
        spawnError: outcome.spawnError,
        stderrTail: outcome.stderrTail,
        parsedError: grokError,
        durationMs: outcome.durationMs,
        stopReason: parsed.stopReason ?? null,
        emptyOutput,
        structuredOutputMissing,
        timedOut: Boolean(outcome.timedOut)
      });
  // A non-retryable account failure holds off the next call for 15 minutes; a
  // run that worked proves the account is fine and lifts any hold. (SPEC GC5)
  if (failure) {
    recordFailureCooldown(failure);
  } else {
    clearFailureCooldown();
  }

  // grok reports turns, cost and per-model usage in its headless payload and
  // this runtime used to throw all three away, which is why all 41 recorded
  // jobs had `model: null`. (SPEC G6)
  const numTurns = finiteOrNull(parsed.num_turns ?? parsed.numTurns);
  const costUsd = finiteOrNull(parsed.total_cost_usd ?? parsed.totalCostUsd);
  const modelUsage =
    parsed.modelUsage && typeof parsed.modelUsage === "object" ? parsed.modelUsage : null;
  const modelsUsed = modelUsage ? Object.keys(modelUsage) : [];

  // SPEC X2 ("zero-evidence GO"): 30 of 64 succeeded review-style runs on the
  // sibling runtime never opened a file, while the orchestrator recorded their
  // verdicts alongside real NO_GOs. `--output-format json` reports no tool-call
  // events, so `num_turns` is the available proxy: a single assistant turn
  // means no tool round trip happened at all. Named as a proxy on purpose —
  // `toolCallCount` stays null until this runtime reads a streaming format.
  const evidenceLevel = numTurns == null ? "unknown" : numTurns <= 1 ? "none" : numTurns <= 2 ? "thin" : "substantive";
  const evidenceFree = ok && isVerdictKind && evidenceLevel === "none";
  if (evidenceFree) {
    allWarnings.push(
      "verdict produced with 0 tool calls (1 turn) — treat as opinion, not review; it inspected nothing beyond the prompt"
    );
  }
  // The same principle one step earlier: a verdict nobody can read is not a
  // completed review either. `expectJson` is only set by `task --expect-json`,
  // so a review whose CLI ignored `--json-schema` (or answered with an object
  // carrying no verdict) used to report `resultComplete: true` with
  // `review: null` — the renderer said "did not match the expected schema"
  // while the envelope said the review was complete. The completion signal and
  // a warning are the whole scope here; turning this into a typed failure with
  // a nonzero exit is the contract change deferred at SPEC §54. (external
  // review X5)
  const verdictMissing = isVerdictKind && !hasReviewVerdict(split.structuredOutput);
  if (ok && verdictMissing) {
    allWarnings.push(
      "no machine-readable verdict in the answer — grok did not return an object matching schemas/review-output.schema.json, so this is prose to read, not a review result to act on"
    );
  }
  const resultComplete = ok && !evidenceFree && !verdictMissing;

  const payload = {
    kind,
    warnings: allWarnings,
    failure,
    numTurns,
    costUsd,
    modelUsage,
    resultComplete,
    evidence: { turnsUsed: numTurns, toolCallCount: null, evidenceLevel },
    errorMessage: grokError,
    // An `{"type":"error"}` payload is not a partial answer: reporting the
    // envelope as `rawOutput` is what printed one 402 message twice more, as
    // "Partial output" and in the stderr block. (SPEC GC5)
    rawOutput: grokError ? (typeof parsed.text === "string" ? parsed.text : "") : (parsed.text ?? outcome.stdout ?? ""),
    finalText: split.finalText,
    narration: split.narration,
    structuredOutput: split.structuredOutput,
    stopReason: parsed.stopReason ?? null,
    grokSessionId: parsed.sessionId ?? null,
    exitCode: outcome.exitCode,
    spawnError: outcome.spawnError,
    stderrTail: outcome.stderrTail,
    grokFlags: outcome.flags ?? [],
    omittedFlags: outcome.omittedFlags ?? [],
    // Which rung of the permission ladder this run used: previously unknowable
    // after the fact, and the most consequential thing about a write run.
    permissionMode: outcome.permissionMode ?? null,
    timedOut: Boolean(outcome.timedOut),
    interruptedSignal: receivedWorkerSignal,
    durationMs: outcome.durationMs
  };

  // `cancel` (or session teardown) may have marked the job while grok was
  // being killed; that terminal state wins over the exit-code verdict.
  const currentJob = findJob(cwd, jobId);
  const wasCancelled = currentJob?.status === "cancelled" || Boolean(currentJob?.cancelRequestedAt);
  const job = {
    id: jobId,
    kind,
    status: wasCancelled ? "cancelled" : ok ? "completed" : "failed",
    grokSessionId: payload.grokSessionId,
    // Which flags this run actually sent, and which the installed CLI does not
    // declare: without them a version mismatch is invisible after the fact.
    grokFlags: outcome.flags ?? [],
    omittedFlags: outcome.omittedFlags ?? [],
    permissionMode: outcome.permissionMode ?? null,
    warnings: allWarnings,
    failureCode: failure?.code ?? null,
    retryable: failure ? failure.retryable : null,
    stopReason: parsed.stopReason ?? null,
    numTurns,
    costUsd,
    modelsUsed,
    resultComplete,
    evidenceLevel,
    durationMs: outcome.durationMs,
    endedAt: new Date().toISOString(),
    summary: wasCancelled
      ? "cancelled by user"
      : ok
        ? payload.structuredOutput?.verdict
          ? firstLine(`${payload.structuredOutput.verdict}: ${payload.structuredOutput.summary ?? ""}`, 120)
          : firstLine(payload.rawOutput, 120)
        : // A bare "failed (exit 1)" is what made an exhausted balance, a wrong
          // flag and a dead worker look identical in /grok:status. (SPEC G5)
          `failed: ${failure?.code ?? "worker_error"} (exit ${outcome.exitCode ?? "?"}${
            failure?.retryable ? ", retryable" : ""
          })`
  };

  const fullJob = { ...findJob(cwd, jobId), ...job };
  payload.rendered = ok
    ? kind === "task"
      ? renderTaskOutput(fullJob, payload)
      : renderReviewOutput(fullJob, payload)
    : renderTaskFailure(fullJob, payload);

  writeJobFile(cwd, jobId, payload);
  upsertJob(cwd, job);

  return { ok, outputState: ok ? "completed" : "failed", jobId, job: fullJob, payload };
}

function pendingPayload(kind, waitExpired = false) {
  return { kind, warnings: [], resultComplete: false, rawOutput: "", finalText: "", structuredOutput: null, outputState: "running", outputStateReason: waitExpired ? "observer-wait-expired" : "background-submitted", timedOut: false };
}

async function waitForJob(cwd, jobId, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let job = findJob(cwd, jobId);
  while (!predicate(job) && Date.now() < deadline) {
    await sleep(100);
    job = findJob(cwd, jobId) ?? job;
  }
  return job;
}

async function executeJob(prepared) {
  const persistence = prepared.persistentOptions;
  if (!persistence) return runPreparedJob(prepared);
  const { kind, cwd, promptPreview, timeoutMs } = prepared;
  const jobId = generateJobId(kind === "task" ? "task" : kind === "review" ? "review" : "adv");
  const logFile = resolveJobLogFile(cwd, jobId);
  upsertJob(cwd, {
    id: jobId, kind, provider: "grok", schemaVersion: 2,
    origin: process.env.GROK_COMPANION_JOB_ORIGIN ?? null,
    diffHash: process.env.GROK_COMPANION_DIFF_HASH ?? null,
    status: "queued", cwd,
    sessionId: claudeSessionId(), promptPreview: describePrompt(promptPreview, 160), logFile,
    stateDir: resolveStateDir(cwd), runtimeVersion: PLUGIN_VERSION, warnings: prepared.warnings ?? [],
    createdAt: new Date().toISOString(), workerPid: null, childPid: null,
    killAfterMs: timeoutMs, deadlineAt: null, resultComplete: false
  });
  writeJobInputFile(cwd, jobId, { prepared: { ...prepared, persistentOptions: undefined, announce: null } });
  let worker;
  try {
    worker = spawn(process.execPath, [JOB_WORKER_PATH, jobId], { cwd, env: process.env, detached: true, stdio: "ignore" });
    worker.unref();
    upsertJob(cwd, { id: jobId, workerPid: worker.pid });
  } catch (error) {
    try { fs.unlinkSync(resolveJobInputFile(cwd, jobId)); } catch {}
    const message = error instanceof Error ? error.message : String(error);
    const payload = { ...pendingPayload(kind), outputState: "failed", outputStateReason: "worker-start-failed", failure: { code: "worker_start_failed", retryable: false }, stderrTail: message, rendered: `Grok ${kind} job failed before the provider started.\n${message}` };
    writeJobFile(cwd, jobId, payload);
    upsertJob(cwd, { id: jobId, status: "failed", failureCode: "worker_start_failed", endedAt: new Date().toISOString(), summary: message });
    return { ok: false, outputState: "failed", jobId, job: findJob(cwd, jobId), payload };
  }
  if (prepared.asJson) process.stderr.write(`Job: ${jobId} (running)\n`);
  else print(`Job: ${jobId} (running)`);

  let job = await waitForJob(cwd, jobId, (candidate) => Boolean(candidate?.workerClaimedAt) || isTerminalJob(candidate), WORKER_ACK_TIMEOUT_MS);
  if (!job?.workerClaimedAt && !isTerminalJob(job)) {
    if (isProcessAlive(worker.pid)) terminateProcessTree(worker.pid);
    const message = `detached worker did not claim job within ${WORKER_ACK_TIMEOUT_MS}ms`;
    const payload = { ...pendingPayload(kind), outputState: "failed", outputStateReason: "worker-start-failed", failure: { code: "worker_start_failed", retryable: false }, stderrTail: message };
    writeJobFile(cwd, jobId, payload);
    upsertJob(cwd, { id: jobId, status: "failed", failureCode: "worker_start_failed", endedAt: new Date().toISOString(), summary: message });
    return { ok: false, outputState: "failed", jobId, job: findJob(cwd, jobId), payload };
  }
  if (persistence.background && !isTerminalJob(job)) {
    return { ok: true, outputState: "running", jobId, job, payload: pendingPayload(kind), dispatched: true, wait: { requested: false, timeoutMs: persistence.waitTimeoutMs, expired: false } };
  }
  if (!isTerminalJob(job)) job = await waitForJob(cwd, jobId, isTerminalJob, persistence.waitTimeoutMs);
  if (!isTerminalJob(job)) return { ok: true, outputState: "running", jobId, job, payload: pendingPayload(kind, true), dispatched: true, wait: { requested: true, timeoutMs: persistence.waitTimeoutMs, expired: true } };
  const payload = readJobFile(cwd, jobId) ?? pendingPayload(kind);
  return { ok: job.status === "completed", outputState: job.status === "completed" ? "completed" : "failed", jobId, job, payload, dispatched: true, wait: { requested: true, timeoutMs: persistence.waitTimeoutMs, expired: false } };
}

// The prompt must reach Grok byte for byte, so the two file-based input modes
// bypass tokenize() entirely; positional text stays supported for slash
// commands, which can only forward one `$ARGUMENTS` string. (SPEC G2/M4)
function readTaskText(flags, rest) {
  if (flags.has("--prompt-file")) {
    const promptPath = path.resolve(flags.get("--prompt-file"));
    try {
      return { text: fs.readFileSync(promptPath, "utf8") };
    } catch (error) {
      return { error: `Could not read --prompt-file ${promptPath}: ${error instanceof Error ? error.message : error}` };
    }
  }
  if (flags.has("--prompt-stdin")) {
    try {
      return { text: fs.readFileSync(0, "utf8") };
    } catch (error) {
      return { error: `Could not read the prompt from stdin: ${error instanceof Error ? error.message : error}` };
    }
  }
  // An undeclared flag falls through to the free text, so `task --frobnicate`
  // used to be sent to Grok as the prompt "--frobnicate". A positional list in
  // which *everything* looks like a flag is a mistyped invocation, not a
  // request. (SPEC GC4)
  if (rest.length > 0 && rest.every((token) => token.startsWith("-"))) {
    return {
      error: `No task text provided — every argument looked like a flag (${rest.join(" ")}). Did you mean 'task --help'?`
    };
  }
  return { text: rest.join(" ") };
}

async function commandTask(tokens) {
  const { flags, rest, errors } = parseFlags(tokens, {
    valueFlags: TASK_VALUE_FLAGS,
    booleanFlags: [
      "--json",
      "--write",
      "--read-only",
      "--yolo",
      "--always-approve",
      "--resume-last",
      "--wait",
      "--background",
      "--prompt-stdin",
      "--expect-json",
      "--no-preamble",
      "--ignore-cooldown",
      ...HELP_FLAGS
    ]
  });
  if (wantsHelp(flags)) {
    printSubcommandHelp("task");
    return;
  }
  const asJson = flags.has("--json");
  if (errors.length > 0) {
    print(`Invalid arguments: ${errors.join("; ")}`);
    process.exitCode = 1;
    return;
  }

  const input = readTaskText(flags, rest);
  if (input.error) {
    print(input.error);
    process.exitCode = 1;
    return;
  }
  // Trimmed only for the emptiness check: the prompt itself is sent verbatim.
  const taskText = input.text.trim() ? input.text : "";
  if (!taskText) {
    print("No task text provided. Tell Grok what to investigate, fix, or continue.");
    process.exitCode = 1;
    return;
  }

  // Argument validation happens before the probe and before any job record, so
  // a malformed call can never burn a job slot. (SPEC G2 / GC4)
  let jsonSchema = null;
  if (flags.has("--json-schema")) {
    const loaded = loadJsonSchemaArgument(flags.get("--json-schema"));
    if (loaded.error) {
      print(loaded.error);
      process.exitCode = 1;
      return;
    }
    jsonSchema = loaded.schema;
  }

  // Read-only unless the caller explicitly requested a write-capable run.
  // `--yolo` and `--always-approve` are such a request: the help text, the
  // CHANGELOG and commands/rescue.md all describe `--yolo` as the explicit
  // spelling of `--write`, but readOnly used to look at `--write` alone, so
  // `task --yolo "fix the thing"` sent the read-only deny set and the read-only
  // preamble, no approval flag, and no warning — a run that could do nothing and
  // came back as `cancelled_output`. (external review X3)
  const askedToWrite = WRITE_REQUEST_FLAGS.some((flag) => flags.has(flag));
  const readOnly = flags.has("--read-only") || !askedToWrite;

  // A read-only run must not carry a mode that lets grok execute tools: the deny
  // set covers Write/Edit/MultiEdit and never Bash, and `--permission-mode auto`
  // was measured running a command and writing a file against grok 1.0.3. The
  // read-only preamble sent with the same run tells Grok that no shell command
  // can be approved, so such a run lies to the model and to its own job record,
  // which reports `read-only (auto)`. (external review X2)
  const namedMode = flags.get("--permission-mode") ?? null;
  if (readOnly && namedMode && EXECUTION_CAPABLE_MODES.has(namedMode)) {
    const message =
      `--permission-mode ${namedMode} lets Grok execute tools, which a read-only run must not do ` +
      "(the deny rules cover Write, Edit and MultiEdit — never Bash). " +
      "Add --write for a run that may act, or drop the mode to keep this one read-only.";
    if (asJson) {
      printJson({
        ok: false,
        jobId: null,
        failure: { code: "invalid_arguments", retryable: false, guidance: message }
      });
    } else {
      print(message);
    }
    process.exitCode = 1;
    return;
  }

  if (refusedByCooldown({ flags, asJson })) {
    return;
  }

  const availability = requireGrokReady({ asJson });
  if (!availability) {
    return;
  }
  const warnings = availabilityWarnings(availability);

  // The model list is already cached by the availability probe, so a typo can
  // be caught here instead of after a round trip. Never blocks on a missing
  // cache: an empty list passes everything through. (SPEC G10)
  const modelCheck = validateModel(flags.get("--model"), availability.models);
  if (!modelCheck.ok) {
    const suggestion = modelCheck.suggestion ? ` Did you mean "${modelCheck.suggestion}"?` : "";
    const message = `Unknown model "${modelCheck.requested}". Available: ${modelCheck.available.join(", ")}.${suggestion}`;
    if (asJson) {
      printJson({ ok: false, jobId: null, failure: { code: "unknown_model", retryable: false, guidance: message } });
    } else {
      print(message);
    }
    process.exitCode = 1;
    return;
  }

  const cwd = process.cwd();
  const persistence = resolvePersistentOptions(cwd, flags);
  if (persistence.error) {
    print(persistence.error);
    process.exitCode = 1;
    return;
  }
  warnings.push(...persistence.warnings);
  if (flags.has("--read-only") && askedToWrite) {
    // Contradictory, and resolving it in silence is how a caller ends up
    // believing it got a write run.
    warnings.push(
      `--read-only was given alongside ${WRITE_REQUEST_FLAGS.filter((flag) => flags.has(flag)).join(" and ")}; --read-only wins, so this run cannot edit anything or run commands.`
    );
  }

  // Same resolver the `task-resume-candidate` helper uses, so the thread the
  // user was asked to approve is the thread that actually gets continued.
  // (SPEC G8)
  let resumeSessionId = null;
  if (flags.has("--resume-last")) {
    // Every line about which thread was chosen goes through the announcer, so
    // it lands on stderr under `--json` and cannot precede the envelope.
    const say = makeAnnouncer(asJson);
    const candidate = resolveResumeCandidate(cwd, { sessionId: claudeSessionId() });
    if (candidate && !candidate.stale) {
      resumeSessionId = candidate.grokSessionId;
    } else if (candidate) {
      say(
        `The most recent resumable Grok thread (job ${candidate.jobId}) last ran ${fmtAge(candidate.ageMs) ?? "at an unknown time"}, past the configured resume age limit; starting a fresh run.`
      );
    } else {
      say("No resumable Grok thread for this repository (a completed task run with a session id); starting a fresh run.");
    }

    // A turn-limited, empty or cancelled run keeps its Grok session id, and
    // under 0.1.1 it was the thread this flag continued. It is skipped now, on
    // purpose — but skipping it in silence changes which conversation the
    // caller is in without telling them, which is how "continue where we left
    // off" quietly became a days-old thread. (external review X9)
    const skipped = listSkippedResumeCandidates(cwd, { beforeJobId: candidate?.jobId ?? null });
    if (skipped.length > 0) {
      const [newest] = skipped;
      const others = skipped.length > 1 ? ` (and ${skipped.length - 1} more)` : "";
      say(
        `Skipped a newer Grok thread that did not complete: job ${newest.jobId}, ${newest.failureCode}, ${fmtAge(newest.ageMs) ?? "at an unknown time"}${others}; ${
          resumeSessionId
            ? `continuing job ${candidate.jobId} instead — /grok:result ${newest.jobId} shows what the skipped one produced.`
            : `starting a fresh run — /grok:result ${newest.jobId} shows what it produced.`
        }`
      );
    }
  }

  const { ok, jobId, payload, job, wait, outputState, dispatched } = await executeJob({
    kind: "task",
    cwd,
    model: flags.get("--model") ?? null,
    effort: flags.get("--effort") ?? null,
    promptPreview: taskText,
    expectJson: flags.has("--expect-json"),
    warnings,
    timeoutMs: persistence.killAfterMs,
    asJson,
    persistentOptions: persistence,
    grokOptions: {
      prompt: taskText,
      model: flags.get("--model") ?? null,
      effort: flags.get("--effort") ?? null,
      maxTurns: flags.get("--max-turns") ?? null,
      jsonSchema,
      // SPEC X1/GC3: sent as `grok --rules` (appended to the system prompt) so
      // the caller's prompt reaches Grok untouched. A read-only run also says
      // that no shell command can be approved, so a missing diff is reported
      // rather than silently replaced by whatever the tree happens to hold.
      rules: flags.has("--no-preamble")
        ? null
        : [loadHeadlessPreamble(ROOT_DIR), readOnly ? loadReadOnlyPreamble(ROOT_DIR) : null]
            .filter(Boolean)
            .join("\n\n") || null,
      resumeSessionId,
      readOnly,
      // SPEC G11: `--always-approve` approves Bash as well, so it is opt-in now
      // rather than the meaning of `--write`.
      alwaysApprove: !readOnly && (flags.has("--yolo") || flags.has("--always-approve")),
      // The configured default is a default for *write* runs. Applying it to a
      // read-only run let a mode a user set for their rescue calls escalate
      // every read-only task in that repository, per run and unprompted.
      // (external review X2)
      permissionMode: namedMode ?? (readOnly ? null : (getConfig(cwd).permissionMode ?? null))
    }
  });

  const emittedWarnings = payload.warnings ?? [];
  if (asJson) {
    printJson({
      schemaVersion: 2,
      ok,
      jobId,
      job: publicJob(job ?? findJob(cwd, jobId)),
      wait: wait ?? { requested: true, timeoutMs: persistence.waitTimeoutMs, expired: false },
      nextAction: nextActions(jobId),
      outputState,
      resultComplete: payload.resultComplete,
      // The answer, the machine-readable part of it, and the prose around that
      // part — the caller no longer has to grep stdout for a JSON object.
      finalText: payload.finalText,
      structuredOutput: payload.structuredOutput,
      narration: payload.narration,
      rawOutput: payload.rawOutput,
      grokSessionId: payload.grokSessionId,
      stopReason: payload.stopReason,
      exitCode: payload.exitCode,
      warnings: emittedWarnings.length > 0 ? emittedWarnings : undefined,
      failure: payload.failure ?? undefined,
      errorMessage: payload.errorMessage ?? undefined,
      stderrTail: ok ? undefined : payload.stderrTail
    });
  } else {
    for (const warning of emittedWarnings) {
      process.stderr.write(`grok-companion: ${warning}\n`);
    }
    print(payload.rendered ?? `Job ${jobId} is still running. Retrieve it with /grok:result ${jobId} --wait --wait-timeout-ms ${persistence.waitTimeoutMs}.`);
  }
  if (!ok && !(dispatched && outputState === "running")) {
    process.exitCode = 1;
  }
}

async function commandReview(tokens, { adversarial }) {
  const { flags, rest, errors } = parseFlags(tokens, {
    valueFlags: REVIEW_VALUE_FLAGS,
    booleanFlags: ["--json", "--wait", "--background", "--ignore-cooldown", ...HELP_FLAGS]
  });
  if (wantsHelp(flags)) {
    printSubcommandHelp(adversarial ? "adversarial-review" : "review");
    return;
  }
  if (errors.length > 0) {
    print(`Invalid arguments: ${errors.join("; ")}`);
    process.exitCode = 1;
    return;
  }
  const asJson = flags.has("--json");
  if (refusedByCooldown({ flags, asJson })) {
    return;
  }
  const availability = requireGrokReady({ asJson });
  if (!availability) {
    return;
  }
  const warnings = availabilityWarnings(availability);

  const cwd = process.cwd();
  const persistence = resolvePersistentOptions(cwd, flags);
  if (persistence.error) {
    print(persistence.error);
    process.exitCode = 1;
    return;
  }
  warnings.push(...persistence.warnings);
  let reviewInput;
  try {
    reviewInput = collectReviewInput(cwd, {
      base: flags.get("--base") ?? null,
      scope: flags.get("--scope") ?? "auto"
    });
  } catch (error) {
    print(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  if (reviewInput.isEmpty) {
    print(`Nothing to review: no changes found for ${reviewInput.label}.`);
    return;
  }

  const focus = adversarial ? rest.join(" ").trim() : "";
  const templateName = adversarial ? "adversarial-review" : "review";
  const template = loadPromptTemplate(ROOT_DIR, templateName);
  const prompt = interpolateTemplate(template, {
    TARGET_LABEL: reviewInput.label,
    REVIEW_INPUT: reviewInput.input,
    USER_FOCUS: focus || "(none provided)",
    // SPEC X3: the caller states the boundary; findings outside it are
    // advisory. Left unspecified the reviewer is told to judge against the
    // deployment the repository describes rather than an invented one.
    THREAT_MODEL: (flags.get("--threat-model") ?? "").trim() || THREAT_MODEL_UNSPECIFIED
  });

  const { ok, jobId, payload, job, wait, outputState, dispatched } = await executeJob({
    kind: adversarial ? "adversarial-review" : "review",
    cwd,
    warnings,
    timeoutMs: persistence.killAfterMs,
    asJson,
    persistentOptions: persistence,
    promptPreview: adversarial
      ? `adversarial review of ${reviewInput.label}${focus ? `: ${focus}` : ""}`
      : `review of ${reviewInput.label}`,
    grokOptions: {
      prompt,
      readOnly: true,
      verbatim: true,
      rules: [loadHeadlessPreamble(ROOT_DIR), loadReadOnlyPreamble(ROOT_DIR), REVIEW_RULES]
        .filter(Boolean)
        .join("\n\n"),
      jsonSchema: loadReviewSchema()
    }
  });

  const emittedWarnings = payload.warnings ?? [];
  if (asJson) {
    printJson({
      schemaVersion: 2,
      ok,
      jobId,
      job: publicJob(job ?? findJob(cwd, jobId)),
      wait: wait ?? { requested: true, timeoutMs: persistence.waitTimeoutMs, expired: false },
      nextAction: nextActions(jobId),
      outputState,
      // SPEC X2: a verdict reached without inspecting anything is not a review.
      resultComplete: payload.resultComplete,
      evidence: payload.evidence,
      review: payload.structuredOutput,
      rawOutput: payload.rawOutput,
      warnings: emittedWarnings,
      failure: payload.failure ?? undefined
    });
  } else {
    for (const warning of emittedWarnings) {
      process.stderr.write(`grok-companion: ${warning}\n`);
    }
    print(payload.rendered ?? `Job ${jobId} is still running. Retrieve it with /grok:result ${jobId} --wait --wait-timeout-ms ${persistence.waitTimeoutMs}.`);
  }
  if (!ok && !(dispatched && outputState === "running")) {
    process.exitCode = 1;
  }
}

// One bounded, live round trip with the exact read-only flag set the runtime
// would send. Run once on 2026-08-15 this would have surfaced the NotebookEdit
// incompatibility that made every read-only path fail for two days, instead of
// the user discovering it, writing a memo and bypassing the plugin. (SPEC 补充 1)
const SELF_TEST_MARKER = "GROK_OK";
const SELF_TEST_PROMPT = `Reply with exactly: ${SELF_TEST_MARKER}`;

async function runSelfTest() {
  const promptFile = resolveCacheFile("self-test-prompt.md");
  fs.writeFileSync(promptFile, `${SELF_TEST_PROMPT}\n`, "utf8");
  const outcome = await runGrok(
    {
      prompt: SELF_TEST_PROMPT,
      promptFile,
      readOnly: true,
      alwaysApprove: false,
      maxTurns: 1,
      rules:
        [loadHeadlessPreamble(ROOT_DIR), loadReadOnlyPreamble(ROOT_DIR)].filter(Boolean).join("\n\n") ||
        null
    },
    { cwd: process.cwd() }
  );
  const parsed = outcome.parsed ?? {};
  const grokError = parsed.type === "error" ? (parsed.message ?? "unknown grok error") : null;
  const text = typeof parsed.text === "string" ? parsed.text : "";
  const ok = outcome.exitCode === 0 && !outcome.spawnError && !grokError && text.trim().length > 0;
  const stderrTail = String(outcome.stderrTail ?? "").trim();
  return {
    ok,
    // The point of the probe is the flag set, not model obedience: a reply that
    // does not contain the marker is reported but does not fail the test.
    markerSeen: text.includes(SELF_TEST_MARKER),
    reply: firstLine(text, 80),
    flagsSent: outcome.flags ?? [],
    omittedFlags: outcome.omittedFlags ?? [],
    warnings: outcome.warnings ?? [],
    durationMs: outcome.durationMs,
    exitCode: outcome.exitCode,
    failure: ok
      ? null
      : classifyFailure({
          exitCode: outcome.exitCode,
          spawnError: outcome.spawnError,
          stderrTail,
          parsedError: grokError,
          durationMs: outcome.durationMs,
          stopReason: parsed.stopReason ?? null,
          emptyOutput: typeof parsed.text === "string" && text.trim().length === 0
        }),
    // Which argument the CLI actually objected to, quoted from its own error.
    offendingArgument: ok ? null : (stderrTail.match(/(--[a-z][\w-]*|"[^"]+")/i)?.[1] ?? null),
    stderrTail: ok ? null : stderrTail.split(/\r?\n/).slice(-5).join("\n") || null
  };
}

// The whole review chain — collectReviewInput, the schema, `--json-schema`,
// renderReviewOutput — has never run against the real CLI: all 41 recorded jobs
// were `kind="task"`, and the tool histogram holds no review at all. One
// synthetic diff exercises it end to end for the price of a single turn.
// (SPEC 补充 2)
const SELF_TEST_DIFF = [
  "diff --git a/self-test.mjs b/self-test.mjs",
  "--- a/self-test.mjs",
  "+++ b/self-test.mjs",
  "@@ -1,3 +1,3 @@",
  " export function readTimeout(config) {",
  "-  return config.timeoutMs ?? 30000;",
  "+  return config.timeoutMs;",
  " }"
].join("\n");

async function runSelfTestReview() {
  const prompt = interpolateTemplate(loadPromptTemplate(ROOT_DIR, "review"), {
    TARGET_LABEL: "grok-companion self-test (synthetic one-line diff)",
    REVIEW_INPUT: SELF_TEST_DIFF,
    THREAT_MODEL: THREAT_MODEL_UNSPECIFIED
  });
  const promptFile = resolveCacheFile("self-test-review-prompt.md");
  fs.writeFileSync(promptFile, prompt, "utf8");
  const outcome = await runGrok(
    {
      prompt,
      promptFile,
      readOnly: true,
      alwaysApprove: false,
      verbatim: true,
      jsonSchema: loadReviewSchema(),
      rules: [loadHeadlessPreamble(ROOT_DIR), loadReadOnlyPreamble(ROOT_DIR), REVIEW_RULES]
        .filter(Boolean)
        .join("\n\n")
    },
    { cwd: process.cwd() }
  );

  const parsed = outcome.parsed ?? {};
  const grokError = parsed.type === "error" ? (parsed.message ?? "unknown grok error") : null;
  const review = parsed.structuredOutput ?? null;
  const schemaMatched =
    Boolean(review) && typeof review === "object" && typeof review.verdict === "string" && review.verdict.trim() !== "";
  const ok = outcome.exitCode === 0 && !outcome.spawnError && !grokError && schemaMatched;
  const stderrTail = String(outcome.stderrTail ?? "").trim();
  return {
    ok,
    // The point is that the chain runs and renders, not which verdict it gave.
    schemaMatched,
    verdict: schemaMatched ? review.verdict : null,
    findings: schemaMatched && Array.isArray(review.findings) ? review.findings.length : null,
    evidenceReported: schemaMatched && Array.isArray(review.evidence_checked) ? review.evidence_checked.length : null,
    renderedFirstLine: firstLine(
      renderReviewOutput(
        { id: "self-test", kind: "review", status: ok ? "completed" : "failed", durationMs: outcome.durationMs },
        { structuredOutput: review, rawOutput: parsed.text ?? "" }
      ),
      100
    ),
    durationMs: outcome.durationMs,
    exitCode: outcome.exitCode,
    flagsSent: outcome.flags ?? [],
    omittedFlags: outcome.omittedFlags ?? [],
    // Reported for the same reason as the task leg's: this leg builds its argv
    // through the same read-only path and can be degraded the same way.
    warnings: outcome.warnings ?? [],
    failure: ok
      ? null
      : classifyFailure({
          exitCode: outcome.exitCode,
          spawnError: outcome.spawnError,
          stderrTail,
          parsedError: grokError,
          durationMs: outcome.durationMs,
          stopReason: parsed.stopReason ?? null,
          timedOut: Boolean(outcome.timedOut)
        }),
    stderrTail: ok ? null : stderrTail.split(/\r?\n/).slice(-5).join("\n") || null
  };
}

// 0.1-era plugins kept job state inside the user's repository. One such
// directory has sat in a checkout since July, and an ESLint run over another
// one broke `npm run check`. The user's own reaction to the first was "should
// this be in .gitignore?" — so report them, never delete them. (SPEC X10)
const LEGACY_JOB_DIRS = [
  ".grok-plugin-cc",
  ".grok-plugin-codex",
  ".opencode-plugin-cc",
  ".opencode-plugin-codex"
];

function findLegacyJobDirs(cwd) {
  const roots = [...new Set([cwd, resolveWorkspaceRoot(cwd)])];
  const found = [];
  for (const root of roots) {
    for (const name of LEGACY_JOB_DIRS) {
      const candidate = path.join(root, name);
      try {
        if (fs.statSync(candidate).isDirectory()) {
          found.push(candidate);
        }
      } catch {
        // Not there; that is the normal case.
      }
    }
  }
  return found;
}

async function commandSetup(tokens) {
  const { flags } = parseFlags(tokens, {
    booleanFlags: [
      "--json",
      "--enable-review-gate",
      "--disable-review-gate",
      "--self-test",
      ...HELP_FLAGS
    ]
  });
  if (wantsHelp(flags)) {
    printSubcommandHelp("setup");
    return;
  }
  const cwd = process.cwd();

  // setup is the diagnostic surface, so a store it may not read has to arrive
  // as a field in the report (including the --json envelope), not as a throw
  // that leaves a machine caller with empty stdout. (SPEC G7)
  let storeConflict = null;
  const guardStore = (read, fallback) => {
    if (storeConflict) {
      return fallback;
    }
    try {
      return read();
    } catch (error) {
      if (!isForeignStoreError(error)) {
        throw error;
      }
      storeConflict = error;
      return fallback;
    }
  };

  if (flags.has("--enable-review-gate")) {
    guardStore(() => setConfig(cwd, "stopReviewGate", true), null);
  }
  if (flags.has("--disable-review-gate")) {
    guardStore(() => setConfig(cwd, "stopReviewGate", false), null);
  }

  // /grok:setup is the explicit re-check surface, so it never reads the cache.
  const availability = getGrokAvailability({ refresh: true });
  // It is also the documented way out of a quota/auth hold: an explicit
  // re-check that finds a usable CLI lifts it. (SPEC GC5)
  const clearedCooldown = readFailureCooldown();
  if (clearedCooldown && availability.available && availability.auth !== "no") {
    clearFailureCooldown();
  }
  const gateEnabled = Boolean(guardStore(() => getConfig(cwd), {}).stopReviewGate);
  const inconclusive = availability.available && availability.auth === "unknown";
  const report = {
    ok: availability.available && availability.auth !== "no",
    grokAvailable: availability.available,
    auth: availability.auth,
    authenticated: availability.auth === "yes",
    version: availability.version ?? null,
    defaultModel: availability.defaultModel ?? null,
    models: availability.models ?? [],
    stopReviewGate: gateEnabled,
    clearedFailureHold: clearedCooldown ? clearedCooldown.code : null,
    nodeVersion: process.version,
    // Which copy of the plugin answered and where its jobs go: the two facts a
    // caller that guessed a versioned path has no other way to check.
    pluginVersion: PLUGIN_VERSION,
    companionPath: path.join(SCRIPT_DIR, "grok-companion.mjs"),
    stateDir: resolveStateDir(cwd),
    legacyJobDirs: findLegacyJobDirs(cwd),
    guidance: !availability.available
      ? SETUP_GUIDANCE
      : availability.auth === "no"
        ? "Run `!grok login` to sign in with your grok.com or xAI account."
        : inconclusive
          ? `Sign-in check was inconclusive (${availability.detail ?? "no detail"}). Runs proceed anyway; if they fail with an auth error, run \`!grok login\`.`
          : null
  };

  if (storeConflict) {
    // The CLI can be perfectly healthy and this setup still be unusable: no
    // command can read or write jobs until the store is sorted out.
    report.ok = false;
    report.stateStoreError = {
      code: storeConflict.code,
      owner: storeConflict.foreignOwner,
      stateFile: storeConflict.stateFile,
      selectedBy: storeConflict.selection?.mechanism ?? null,
      message: describeForeignStore(storeConflict)
    };
    process.exitCode = 1;
  }

  // Opt-in: it is the only path in this runtime that spends real Grok turns —
  // two of them, one per surface (task flags, review chain).
  if (flags.has("--self-test")) {
    const skipped = { ok: false, skipped: "the grok binary was not found on PATH" };
    report.selfTest = availability.available ? await runSelfTest() : skipped;
    report.selfTestReview = availability.available ? await runSelfTestReview() : skipped;
    if (!report.selfTest.ok || !report.selfTestReview.ok) {
      report.ok = false;
      process.exitCode = 1;
    }
  }

  if (flags.has("--json")) {
    printJson(report);
    return;
  }

  const lines = [];
  lines.push(`Plugin: grok-companion ${PLUGIN_VERSION ?? "(unknown version)"} at ${report.companionPath}`);
  lines.push(`Job store: ${report.stateDir}`);
  if (storeConflict) {
    lines.push(`Job store: UNUSABLE. ${describeForeignStore(storeConflict)}`);
  }
  lines.push(
    availability.available
      ? `Grok CLI: ready (${availability.version})`
      : `Grok CLI: NOT FOUND. ${SETUP_GUIDANCE}`
  );
  if (availability.available) {
    lines.push(
      availability.auth === "yes"
        ? `Authentication: signed in${availability.defaultModel ? ` (default model ${availability.defaultModel})` : ""}`
        : availability.auth === "no"
          ? "Authentication: not signed in. Run `!grok login`."
          : `Authentication: could not tell (${availability.detail ?? "no detail"}). Runs proceed anyway.`
    );
  }
  for (const legacy of report.legacyJobDirs) {
    lines.push(
      `Leftover 0.1-era job directory in your repository: ${legacy}. Nothing writes to it any more (job state lives in ${report.stateDir}); it is safe to delete, and worth adding to .gitignore until you do.`
    );
  }
  if (report.clearedFailureHold) {
    lines.push(
      `Cleared the ${report.clearedFailureHold} hold left by the last failed run; the next task will contact Grok again.`
    );
  }
  lines.push(`Node: ${process.version}`);
  lines.push(
    `Stop-time review gate: ${gateEnabled ? "enabled" : "disabled"} (toggle with /grok:setup --enable-review-gate | --disable-review-gate)`
  );
  const selfTest = report.selfTest;
  if (selfTest) {
    if (selfTest.skipped) {
      lines.push(`Self-test: skipped (${selfTest.skipped})`);
    } else if (selfTest.ok) {
      lines.push(
        `Self-test: PASS in ${fmtDuration(selfTest.durationMs)} with ${selfTest.flagsSent.join(" ")}` +
          (selfTest.markerSeen ? "" : ` (replied "${selfTest.reply}" instead of ${SELF_TEST_MARKER})`)
      );
    } else {
      lines.push(
        `Self-test: FAIL (${selfTest.failure?.code ?? "unknown"}) with ${selfTest.flagsSent.join(" ")}`
      );
      if (selfTest.offendingArgument) {
        lines.push(`  The CLI objected to: ${selfTest.offendingArgument}`);
      }
      if (selfTest.failure?.guidance) {
        lines.push(`  Next: ${selfTest.failure.guidance}`);
      }
      if (selfTest.stderrTail) {
        lines.push("  stderr:", selfTest.stderrTail.replace(/^/gm, "  "));
      }
    }
    // A probe can succeed and still not have been the run it stands in for:
    // a build that does not declare `--deny` sends no tool denial at all, and
    // reporting a bare `Self-test: PASS` over that warning is how a degraded
    // read-only guarantee reads as a ready plugin. (external review X10)
    lines.push(...describeSelfTestWarnings(selfTest));
  }
  const reviewTest = report.selfTestReview;
  if (reviewTest) {
    if (reviewTest.skipped) {
      lines.push(`Review self-test: skipped (${reviewTest.skipped})`);
    } else if (reviewTest.ok) {
      lines.push(
        `Review self-test: PASS in ${fmtDuration(reviewTest.durationMs)} — verdict "${reviewTest.verdict}", ` +
          `${reviewTest.findings} finding(s), ${reviewTest.evidenceReported} evidence entr(ies)`
      );
    } else {
      lines.push(
        `Review self-test: FAIL (${reviewTest.failure?.code ?? (reviewTest.schemaMatched ? "unknown" : "schema_mismatch")})`
      );
      if (!reviewTest.schemaMatched) {
        lines.push("  Grok answered, but not with an object matching schemas/review-output.schema.json.");
      }
      if (reviewTest.failure?.guidance) {
        lines.push(`  Next: ${reviewTest.failure.guidance}`);
      }
      if (reviewTest.stderrTail) {
        lines.push("  stderr:", reviewTest.stderrTail.replace(/^/gm, "  "));
      }
    }
    lines.push(...describeSelfTestWarnings(reviewTest));
  }
  print(lines.join("\n"));
}

// Both legs collect the argv builder's warnings; neither used to show them.
function describeSelfTestWarnings(leg) {
  const warnings = Array.isArray(leg?.warnings) ? leg.warnings : [];
  return warnings.map((warning) => `  Warning: ${String(warning).replace(/\n/g, "\n  ")}`);
}

// A bare "No job found" is what turned the 2026-07-21 incident into a dead end:
// the job existed, but in a store the caller could not see and was never told
// about. Always say where we looked and what is actually there.
// Both typed store refusals — "that store is somebody else's" and "that store
// exists but cannot be read" — are expected outcomes with a next step, so they
// are answered rather than thrown at the top-level handler as a stack.
function isForeignStoreError(error) {
  return Boolean(error) && (error.code === FOREIGN_STORE_CODE || error.code === UNREADABLE_STORE_CODE);
}

// One place turns a store refusal into an answer: the summary plus the guidance
// the error built from whichever mechanism selected the store.
function describeForeignStore(error) {
  return [error.message, ...(error.guidance ?? [])].join("\n");
}

// SPEC G7 item 1: a miss also reports where the id actually is. The store the
// caller could not see is the whole reason the 2026-07-21 incident ended in
// silence, so the scan covers the roots this family of companions writes to.
function describeSiblingStores(searchedStore, jobId) {
  const lines = [];
  const scan = findJobInOtherStores(jobId, { exclude: [searchedStore] });
  for (const hit of scan.found.slice(0, 3)) {
    const facts = [
      hit.owner ? (hit.owner === STATE_OWNER ? null : `owner ${hit.owner}`) : "owner unknown",
      hit.status ? `status ${hit.status}` : null,
      hit.updatedAt ? `last touched ${hit.updatedAt}` : null,
      hit.payloadOnly ? "stored output only, no record in state.json" : null
    ].filter(Boolean);
    lines.push(`Found it in another store: ${hit.store}${facts.length > 0 ? ` (${facts.join(", ")})` : ""}.`);
  }
  if (scan.found.length > 0) {
    const first = scan.found[0];
    if (isAdoptableStore(first.store, first.owner)) {
      // Only ever suggested for a store this runtime would actually accept, so
      // following the hint can never be the thing that rebrands somebody else's.
      lines.push(`Re-run with --state-dir ${first.store}.`);
    } else if (first.owner) {
      lines.push(`That store belongs to ${first.owner}; ask that plugin's companion for it.`);
    } else {
      // An ownerless store outside our roots is unclaimed, not ours: 40 of 51
      // real stores on the machine that produced this diagnostic had no owner
      // field, so this is the common case, not the exotic one.
      const plugin = describeStorePlugin(first.store);
      lines.push(
        `That store carries no owner field, so it is unclaimed${plugin ? ` and sits under ${plugin}` : ""}; ask that plugin's companion for the job.`,
        `Pointing --state-dir at it is refused: this runtime would otherwise stamp it as ${STATE_OWNER} and prune its job files.`,
        // Our own 0.1-era stores are ownerless too, and in a shell where the
        // SessionStart hook never exported the data dir they land outside our
        // roots — the same dead end SPEC G7 exists to close. The caller is the
        // only one who can know, so give them the deliberate way to say so.
        describeOwnerlessRecovery(first.store)
      );
    }
  } else if (scan.scanned > 0) {
    lines.push(
      `Also scanned ${scan.scanned} other job store${scan.scanned === 1 ? "" : "s"} under ~/.claude/plugins/data and ~/.local/state${scan.truncated ? " (stopped early)" : ""}: the id is in none of them.`
    );
  }
  return lines;
}

function describeMissingJob(cwd, jobId) {
  const lines = [`No job found with id ${jobId}.`];
  let jobs = [];
  let storeError = null;
  try {
    jobs = listJobs(cwd);
  } catch (error) {
    storeError = isForeignStoreError(error)
      ? describeForeignStore(error)
      : error instanceof Error
        ? error.message
        : String(error);
  }
  const searchedStore = resolveStateDir(cwd);
  lines.push(`Searched: ${searchedStore} (${jobs.length} job${jobs.length === 1 ? "" : "s"}).`);
  if (storeError) {
    lines.push(storeError);
  }
  const recent = jobs.slice(0, 3).map((job) => job.id);
  if (recent.length > 0) {
    lines.push(`Most recent ids: ${recent.join(", ")}.`);
  }
  lines.push(...describeSiblingStores(searchedStore, jobId));
  if (isForeignJobId(jobId)) {
    lines.push(
      "Ids without the `grok-` prefix are either pre-0.2.0 Grok jobs or belong to another plugin (opencode/codex); check that companion instead."
    );
  }
  return lines.join("\n");
}

function pickJob(cwd, jobId, predicate) {
  if (jobId) {
    return findJob(cwd, jobId);
  }
  return listJobs(cwd).find(predicate) ?? null;
}

function readLogTail(logFile, maxLines = 20) {
  if (!logFile || !fs.existsSync(logFile)) {
    return "";
  }
  try {
    const content = fs.readFileSync(logFile, "utf8");
    return content.split(/\r?\n/).filter(Boolean).slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function commandStatus(tokens) {
  const { flags, rest, errors } = parseFlags(tokens, {
    valueFlags: STATUS_VALUE_FLAGS,
    booleanFlags: ["--json", "--all", "--wait", ...HELP_FLAGS]
  });
  if (wantsHelp(flags)) {
    printSubcommandHelp("status");
    return;
  }
  if (errors.length > 0) { print(`Invalid arguments: ${errors.join("; ")}`); process.exitCode = 1; return; }
  const cwd = process.cwd();
  // A `running` record whose worker is gone is closed out before anything is
  // reported, so status never shows a job that nothing will ever finish.
  reconcileOrphanJobs(cwd);
  const jobId = rest[0] ?? null;

  if (jobId) {
    let job = findJob(cwd, jobId);
    if (!job) {
      print(describeMissingJob(cwd, jobId));
      process.exitCode = 1;
      return;
    }
    const observer = resolveObserverOptions(flags);
    if (observer.error) { print(observer.error); process.exitCode = 1; return; }
    let waitExpired = false;
    if (flags.has("--wait")) {
      const deadline = Date.now() + observer.waitTimeoutMs;
      while ((job.status === "running" || job.status === "queued") && Date.now() < deadline) {
        await sleep(STATUS_WAIT_POLL_MS);
        // Reconciled on every poll, not just once before the loop. A worker that
        // was alive at the first check and died a second later used to leave the
        // caller polling for the full 15-minute default and then reporting the
        // job as still running — the "record says running for ever" class SPEC
        // G4 exists to close, in the one command whose whole job is waiting.
        // (external review X6)
        reconcileOrphanJobs(cwd);
        job = findJob(cwd, jobId) ?? job;
      }
      waitExpired = !isTerminalJob(job);
    }
    const payload = readJobFile(cwd, jobId);
    if (flags.has("--json")) {
      printJson({ schemaVersion: 2, jobId: job.id, job: publicJob(job), hasResult: Boolean(payload), resultComplete: payload?.resultComplete ?? job.resultComplete ?? false, wait: { requested: flags.has("--wait"), timeoutMs: observer.waitTimeoutMs, expired: waitExpired }, warnings: observer.warnings, nextAction: nextActions(job.id) });
    } else {
      print(renderJobDetail(job, payload, readLogTail(job.logFile)));
    }
    return;
  }

  const sessionId = claudeSessionId();
  const jobs = listJobs(cwd).filter(
    (job) => flags.has("--all") || !sessionId || !job.sessionId || job.sessionId === sessionId
  );
  if (flags.has("--json")) {
    printJson({ jobs });
  } else {
    print(renderJobList(jobs, { gateEnabled: Boolean(getConfig(cwd).stopReviewGate) }));
  }
}

async function commandResult(tokens) {
  const { flags, rest, errors } = parseFlags(tokens, { valueFlags: STATUS_VALUE_FLAGS, booleanFlags: ["--json", "--raw", "--wait", ...HELP_FLAGS] });
  if (wantsHelp(flags)) {
    printSubcommandHelp("result");
    return;
  }
  if (errors.length > 0) { print(`Invalid arguments: ${errors.join("; ")}`); process.exitCode = 1; return; }
  const cwd = process.cwd();
  reconcileOrphanJobs(cwd);
  const wantsWait = flags.has("--wait");
  const observer = resolveObserverOptions(flags);
  if (observer.error) { print(observer.error); process.exitCode = 1; return; }
  let job = pickJob(cwd, rest[0] ?? null, (candidate) =>
    wantsWait ? ["completed", "failed", "running", "queued"].includes(candidate.status) : ["completed", "failed"].includes(candidate.status)
  );
  if (job && wantsWait && !isTerminalJob(job)) {
    job = await waitForJob(cwd, job.id, isTerminalJob, observer.waitTimeoutMs);
  }

  if (!job) {
    print(
      rest[0]
        ? describeMissingJob(cwd, rest[0])
        : "No finished Grok job found for this repository. Check /grok:status for running jobs."
    );
    process.exitCode = 1;
    return;
  }

  const payload = readJobFile(cwd, job.id);
  if (!payload) {
    const expired = wantsWait && !isTerminalJob(job);
    if (flags.has("--json")) {
      printJson({ schemaVersion: 2, jobId: job.id, job: publicJob(job), payload: null, resultComplete: false, wait: { requested: wantsWait, timeoutMs: observer.waitTimeoutMs, expired }, warnings: observer.warnings, nextAction: nextActions(job.id) });
      process.exitCode = 1;
      return;
    }
    if (job.status === "running" || job.status === "queued") {
      print(`Job ${job.id} is still ${job.status}. Check /grok:status ${job.id} for progress.`);
    } else {
      // A reaped orphan has a record but never got the chance to write a
      // payload; the typed code is the only thing left to explain it.
      print(
        `No stored output for job ${job.id} (status: ${job.status}${
          job.failureCode ? `, ${job.failureCode}` : ""
        }).${job.summary ? `\n${job.summary}` : ""}`
      );
    }
    process.exitCode = 1;
    return;
  }

  if (flags.has("--json")) {
    printJson({ schemaVersion: 2, jobId: job.id, job: publicJob(job), payload: { ...payload, rendered: undefined }, resultComplete: payload.resultComplete ?? job.resultComplete ?? false, wait: { requested: wantsWait, timeoutMs: observer.waitTimeoutMs, expired: false }, warnings: observer.warnings, nextAction: nextActions(job.id) });
  } else if (flags.has("--raw")) {
    // Grok's own output, nothing added: for callers that pipe this into a
    // parser and were otherwise re-deriving it from the rendered view.
    print(String(payload.rawOutput ?? "").trim());
  } else {
    print(payload.rendered ?? String(payload.rawOutput ?? "").trim() ?? "[no output stored]");
  }
}

function commandCancel(tokens) {
  const { flags, rest, errors } = parseFlags(tokens, { booleanFlags: ["--json", ...HELP_FLAGS] });
  if (wantsHelp(flags)) {
    printSubcommandHelp("cancel");
    return;
  }
  if (errors.length > 0) { print(`Invalid arguments: ${errors.join("; ")}`); process.exitCode = 1; return; }
  const cwd = process.cwd();
  reconcileOrphanJobs(cwd);
  const job = pickJob(cwd, rest[0] ?? null, (candidate) =>
    ["running", "queued"].includes(candidate.status)
  );

  if (!job) {
    print(rest[0] ? describeMissingJob(cwd, rest[0]) : "No running Grok job to cancel.");
    process.exitCode = rest[0] ? 1 : 0;
    return;
  }
  if (!["running", "queued"].includes(job.status)) {
    if (flags.has("--json")) printJson({ schemaVersion: 2, jobId: job.id, job: publicJob(job), changed: false, warnings: [], nextAction: nextActions(job.id) });
    else print(`Job ${job.id} is already ${job.status}; nothing to cancel.`);
    return;
  }

  const cancelRequestedAt = new Date().toISOString();
  upsertJob(cwd, { id: job.id, cancelRequestedAt });
  const terminated = terminateProcessTree(job.childPid ?? job.workerPid ?? Number.NaN);
  upsertJob(cwd, {
    id: job.id,
    status: "cancelled",
    resultComplete: false,
    cancelRequestedAt,
    endedAt: cancelRequestedAt,
    summary: "cancelled by user"
  });
  const cancelled = findJob(cwd, job.id);
  if (flags.has("--json")) {
    printJson({ schemaVersion: 2, jobId: job.id, job: publicJob(cancelled), changed: true, signalSent: terminated, warnings: [], nextAction: nextActions(job.id) });
    return;
  }
  print(
    terminated
      ? `Cancelled job ${job.id}.`
      : `Marked job ${job.id} as cancelled (its process had already exited).`
  );
}

function commandTaskResumeCandidate(tokens) {
  const { flags } = parseFlags(tokens, { booleanFlags: ["--json", ...HELP_FLAGS] });
  if (wantsHelp(flags)) {
    printSubcommandHelp("task-resume-candidate");
    return;
  }
  const cwd = process.cwd();
  reconcileOrphanJobs(cwd);
  const candidate = resolveResumeCandidate(cwd, { sessionId: claudeSessionId() });

  // Age travels with the candidate instead of silently disqualifying it: the
  // caller renders "last used 33 days ago" so the user can judge. (SPEC G8)
  const report = candidate
    ? {
        available: true,
        jobId: candidate.jobId,
        grokSessionId: candidate.grokSessionId,
        endedAt: candidate.endedAt,
        ageMs: candidate.ageMs,
        ageLabel: fmtAge(candidate.ageMs),
        stale: candidate.stale,
        fromCurrentSession: candidate.fromCurrentSession,
        promptPreview: candidate.promptPreview
      }
    : { available: false };

  if (flags.has("--json")) {
    printJson(report);
  } else {
    print(
      report.available
        ? `Resumable Grok thread: ${report.grokSessionId} (from job ${report.jobId}, last used ${report.ageLabel ?? "at an unknown time"}: ${report.promptPreview ?? ""})`
        : "No resumable Grok thread for this repository."
    );
  }
}

function extractImportedSessionId(stdout) {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const candidates = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const event = JSON.parse(trimmed);
      for (const key of ["sessionId", "session_id", "importedSessionId", "id"]) {
        const value = event?.[key];
        if (typeof value === "string" && uuidPattern.test(value)) {
          candidates.push(value);
        }
      }
    } catch {
      continue;
    }
  }
  return candidates.at(-1) ?? null;
}

// Bounded, cheap (`grok sessions list` spends no model turn) and short: three
// looks over ~3 seconds. Never fails the import itself — it only reports
// whether the session can be resumed yet. (SPEC GC7)
const READBACK_DELAYS_MS = [0, 750, 2000];

function readbackImportedSession(sessionId, { delays = READBACK_DELAYS_MS } = {}) {
  let waitedMs = 0;
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    if (delays[attempt] > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      waitedMs += delays[attempt];
    }
    const listed = spawnSync("grok", ["sessions", "list", "-n", "50"], {
      encoding: "utf8",
      timeout: 15_000
    });
    if (String(listed.stdout ?? "").includes(sessionId)) {
      return { visible: true, attempts: attempt + 1, waitedMs };
    }
  }
  return { visible: false, attempts: delays.length, waitedMs };
}

function commandTransfer(tokens) {
  const { flags } = parseFlags(tokens, {
    valueFlags: TRANSFER_VALUE_FLAGS,
    booleanFlags: [...HELP_FLAGS]
  });
  if (wantsHelp(flags)) {
    printSubcommandHelp("transfer");
    return;
  }
  if (!requireGrokReady({ asJson: false })) {
    return;
  }

  const source = flags.get("--source") ?? process.env[TRANSCRIPT_PATH_ENV] ?? null;
  if (!source) {
    print(
      "No Claude transcript path available. Pass --source <path-to-claude-session.jsonl> (the SessionStart hook normally supplies this automatically after a plugin reload)."
    );
    process.exitCode = 1;
    return;
  }

  const resolved = path.resolve(source);
  const projectsRoot = path.join(os.homedir(), ".claude", "projects");
  if (!resolved.startsWith(`${projectsRoot}${path.sep}`)) {
    print(`The transfer source must live under ${projectsRoot}. Got: ${resolved}`);
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(resolved) || !resolved.endsWith(".jsonl")) {
    print(`Transfer source not found or not a .jsonl transcript: ${resolved}`);
    process.exitCode = 1;
    return;
  }

  const result = spawnSync("grok", ["import", resolved, "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 120_000
  });

  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || result.stdout || result.error?.message || "").trim();
    print(`grok import failed.${detail ? `\n${detail}` : ""}`);
    process.exitCode = 1;
    return;
  }

  const importedSessionId = extractImportedSessionId(result.stdout);
  const lines = ["Imported this Claude Code session into Grok."];
  if (importedSessionId) {
    lines.push(`Grok session: ${importedSessionId}`);
    // The documented "first resume can come back empty, just retry" was left
    // for the human to handle. Check instead: a bounded readback with a short
    // backoff, and a typed failure when the session is still not listed, so a
    // caller never resumes into an empty answer. (SPEC GC7)
    const readback = readbackImportedSession(importedSessionId);
    if (readback.visible) {
      lines.push(`Continue it in Grok with: grok --resume ${importedSessionId}`);
      lines.push(`Verified readable after ${fmtDuration(readback.waitedMs)} (${readback.attempts} check(s)).`);
    } else {
      lines.push(
        "",
        "Failure: import_not_yet_readable (retryable: yes)",
        `Next: the transcript was imported, but Grok did not list the session within ${fmtDuration(readback.waitedMs)}. Wait a few seconds and continue with \`grok --resume ${importedSessionId}\`. Do not re-run /grok:transfer — that would import the transcript a second time.`
      );
      print(lines.join("\n"));
      process.exitCode = 1;
      return;
    }
  } else {
    lines.push("Import output:", String(result.stdout ?? "").trim());
    lines.push("Pick the imported session from `grok sessions list` and continue with `grok --resume <id>`.");
  }
  print(lines.join("\n"));
}

function commandHelp() {
  print(
    [
      `grok-companion ${PLUGIN_VERSION ?? "(unknown version)"} — helper runtime for the Grok Claude Code plugin`,
      `Running from: ${SCRIPT_DIR}`,
      `Job store:    ${resolveStateDir(process.cwd())}`,
      "",
      "Subcommands:",
      "  setup [--json] [--enable-review-gate|--disable-review-gate]",
      "  task [--json] [--background|--wait] [--kill-after-ms <ms>] [--wait-timeout-ms <ms>] [--model <m>] [--write|--read-only] [--resume-last]",
      "       [--prompt-file <path> | --prompt-stdin | <task text>]",
      "  review [--base <ref>] [--scope auto|working-tree|branch]",
      "  adversarial-review [--base <ref>] [--scope ...] [focus text]",
      "  status [job-id] [--all] [--wait] [--wait-timeout-ms <ms>] [--json]",
      "  result [job-id] [--wait] [--wait-timeout-ms <ms>] [--json]",
      "  cancel [job-id] [--json]",
      "  task-resume-candidate [--json]",
      "  transfer [--source <claude-jsonl>]",
      "",
      "Global:",
      "  --state-dir <path>  read and write this exact job store (also GROK_COMPANION_STATE_DIR).",
      "                      status/result/cancel/setup/task-resume-candidate/transfer accept",
      "                      it in any position, including after the job id. task/review/",
      "                      adversarial-review read it only before the subcommand or among",
      "                      their leading options: past that point everything is prompt text,",
      "                      which is left verbatim.",
      "",
      "--kill-after-ms bounds provider execution; --wait-timeout-ms only bounds observation.",
      "The deprecated --timeout-ms alias maps by context and will be removed next minor.",
      "--background uses a detached worker; SessionEnd and caller timeouts do not cancel it.",
      "",
      "Run `<subcommand> --help` for the full option list of any subcommand."
    ].join("\n")
  );
}

// Every `--flag <value>` pair any subcommand declares, derived from the
// per-subcommand lists so the two cannot drift. `takeStateDir` needs it to step
// over a flag's value while walking the option run; a flag missing here makes
// `--state-dir` written behind it disappear without a word.
const VALUE_FLAGS_ACROSS_SUBCOMMANDS = new Set([
  "--state-dir",
  ...TASK_VALUE_FLAGS,
  ...REVIEW_VALUE_FLAGS,
  ...STATUS_VALUE_FLAGS,
  ...TRANSFER_VALUE_FLAGS
]);

// Subcommands whose positional arguments are job ids and nothing else. None of
// them can ever carry prompt text, so `--state-dir` stays unambiguous wherever
// it sits — including the `result <id> --state-dir <path>` order a caller
// reaches for first when a job is on disk in a store they cannot address.
const PROMPT_FREE_SUBCOMMANDS = new Set([
  "setup",
  "status",
  "result",
  "cancel",
  "task-resume-candidate",
  "transfer"
]);

// Pulls a global `--state-dir <path>` out of the token stream.
//
// `scan: "leading"` (the prompt-bearing subcommands — task, review,
// adversarial-review) stops at the first positional token. Scanning the whole
// stream there (the old indexOf) let any prompt that merely mentioned the flag
// — `task explain the --state-dir flag` — silently lose two words AND write the
// job into a store the caller cannot address: G2/M4's verbatim-prompt guarantee
// and the very G7 incident this option exists to close, at once.
//
// `scan: "anywhere"` (the prompt-free subcommands) keeps walking past
// positionals, because none of their positionals is prompt text — the only
// thing the leading-only rule bought there was dropping the flag without a
// word. Declared `--flag <value>` pairs are still stepped over in both modes so
// a path that happens to be named `--state-dir` is not mistaken for the flag.
// (SPEC G7 item 3, G2/M4)
function takeStateDir(tokens, { scan = "leading" } = {}) {
  for (let index = 0; index < tokens.length; ) {
    const token = tokens[index];
    // `--` ends the option run; anything not starting with `--` is positional.
    if (token === "--" || !token.startsWith("--")) {
      if (scan === "leading") {
        break;
      }
      index += 1;
      continue;
    }
    if (token === "--state-dir") {
      const value = tokens[index + 1];
      if (!value || value.startsWith("--")) {
        return { error: "--state-dir requires a path." };
      }
      const rest = [...tokens];
      rest.splice(index, 2);
      return { value, tokens: rest };
    }
    index += VALUE_FLAGS_ACROSS_SUBCOMMANDS.has(token) ? 2 : 1;
  }
  return { tokens };
}

// A caller that pinned itself to an old cached copy has no way to notice; one
// such call stayed on 0.1.0 for three and a half hours while 0.1.1 was
// installed, writing its jobs into another plugin's store. (SPEC X5)
function warnAboutNewerInstall() {
  const newer = findNewerInstalledVersion(ROOT_DIR);
  if (!newer) {
    return;
  }
  process.stderr.write(
    `grok-companion: running ${newer.current}, but ${newer.newer} is installed. Call it as ` +
      `"\${GROK_COMPANION_BIN:-\${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs}" instead of a versioned path ` +
      `(this one would be ${path.join(newer.path, "scripts", "grok-companion.mjs")}).\n`
  );
}

async function main() {
  warnAboutNewerInstall();
  // `--state-dir` in front of the subcommand is unambiguous by construction:
  // no prompt can ever reach this position.
  const globalPass = takeStateDir(process.argv.slice(2));
  if (globalPass.error) {
    print(globalPass.error);
    process.exitCode = 1;
    return;
  }
  const [subcommand, ...restArgv] = globalPass.tokens;
  const scan = PROMPT_FREE_SUBCOMMANDS.has(subcommand) ? "anywhere" : "leading";
  // Slash commands forward `$ARGUMENTS` as one string that needs tokenizing;
  // programmatic callers (like the stop gate) pass pre-split argv whose
  // elements — especially multi-line prompts — must stay verbatim.
  const subcommandPass = takeStateDir(restArgv.length > 1 ? restArgv : tokenize(restArgv[0] ?? ""), {
    scan
  });
  if (subcommandPass.error) {
    print(subcommandPass.error);
    process.exitCode = 1;
    return;
  }
  const tokens = subcommandPass.tokens;
  const stateDir = subcommandPass.value ?? globalPass.value;
  if (stateDir) {
    // Records that the *flag* pinned the store, so a later diagnostic names
    // `--state-dir` instead of the variable it happens to travel in.
    pinStateDir(stateDir);
  }

  try {
    return await dispatch(subcommand, tokens);
  } catch (error) {
    // Pointing the runtime at another plugin's store is an expected move (the
    // not-found diagnostic invites it), so it gets an answer, not a stack.
    if (isForeignStoreError(error)) {
      print(describeForeignStore(error));
      process.exitCode = 1;
      return undefined;
    }
    throw error;
  }
}

async function dispatch(subcommand, tokens) {
  switch (subcommand) {
    case "setup":
      return commandSetup(tokens);
    case "task":
      return commandTask(tokens);
    case "review":
      return commandReview(tokens, { adversarial: false });
    case "adversarial-review":
      return commandReview(tokens, { adversarial: true });
    case "status":
      return commandStatus(tokens);
    case "result":
      return commandResult(tokens);
    case "cancel":
      return commandCancel(tokens);
    case "task-resume-candidate":
      return commandTaskResumeCandidate(tokens);
    case "transfer":
      return commandTransfer(tokens);
    default:
      if (!subcommand || HELP_FLAGS.includes(subcommand)) {
        return commandHelp();
      }
      // `doctor --json` printed the generic help and exited 0, so the caller
      // had no way to learn that `doctor` does not exist. (SPEC GC4)
      print(
        [
          `Unknown subcommand '${subcommand}'. Available: ${SUBCOMMANDS.join(", ")}.`,
          "Run `grok-companion --help` for the full usage."
        ].join("\n")
      );
      process.exitCode = 2;
      return undefined;
  }
}

if (process.env.GROK_COMPANION_JOB_WORKER !== "1") main().catch((error) => {
  if (isForeignStoreError(error)) {
    print(describeForeignStore(error));
    process.exitCode = 1;
    return;
  }
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
