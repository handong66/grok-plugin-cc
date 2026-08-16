import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";

import { terminateProcessTree } from "./process.mjs";
import { readCacheFile, writeCacheFile } from "./state.mjs";

// A run had no timeout at all and the child is detached, so a hung grok kept
// its job record on `running` for ever with nothing left to write to it.
// Fifteen minutes is above the slowest recorded completion (173s) by an order
// of magnitude, so it only ever fires on a run that is genuinely stuck.
// (SPEC G4)
export const DEFAULT_RUN_TIMEOUT_MS = 15 * 60 * 1000;

export const MODEL_ALIASES = {
  fast: "grok-composer-2.5-fast",
  composer: "grok-composer-2.5-fast"
};

const AVAILABILITY_CACHE_FILE = "cli-availability.json";
const CAPABILITIES_CACHE_FILE = "cli-capabilities.json";
const HELP_TIMEOUT_MS = 5_000;
// Below this a help text is not a flag listing, and guessing from it would drop
// flags the CLI actually supports.
const MIN_TRUSTED_HELP_FLAGS = 5;
const AVAILABILITY_TTL_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 5_000;
// The probe no longer sits in front of every run, so it can be impatient.
const MODELS_TIMEOUT_MS = 8_000;
// Wording that only a genuinely signed-out CLI produces. Anything outside this
// set means "we could not tell", never "not signed in".
const SIGNED_OUT_MARKERS = /not logged in|not signed in|please (run )?grok login|run `?grok login|unauthenti|\b401\b/i;
const SIGNED_IN_MARKERS = /logged in|signed in/i;

// grok 1.0.3 rejects rules whose tool prefix it does not know (`--deny
// "NotebookEdit": unsupported tool prefix`), which killed every read-only run
// in ~170ms. Keep this set to prefixes smoke-tested against the real CLI.
const READ_ONLY_DENY_RULES = ["Write", "Edit", "MultiEdit"];
export const READ_ONLY_DEGRADED_WARNING =
  "read-only enforcement degraded: this grok build does not declare `--deny`, so the run carries no explicit tool denial (it is still not auto-approved). Run /grok:setup to check the installed CLI.";
// SPEC G11 wanted a middle rung between a read-only run and `--always-approve`
// ("Auto-approve all tool executions", Bash included), and made one real
// write-capable run the precondition for shipping it. That run happened on
// 2026-08-16 against grok 1.0.3, and the middle rung is not there: under
// `--permission-mode acceptEdits` a headless run is cancelled at its first tool
// call — not merely Bash, but a plain file Write, the one thing the mode is
// named for. Same prompt, same throwaway repo, one run each:
//   --write            (acceptEdits) stopReason cancelled, num_turns 1, nothing written
//   --permission-mode dontAsk        stopReason cancelled, num_turns 1, nothing written
//   --write --yolo     (always-approve) end_turn, command ran, file written
//   --permission-mode auto           end_turn, command ran, file written
// So the default for a write run goes back to what 0.1.1 shipped and what all
// 31 recorded rescue runs used. Naming a mode explicitly still works — a later
// grok build may make the rung real, and `auto` already works today. Set this
// constant to a mode string to make that mode the default again; G11's other
// half, recording which rung each run used, is unaffected.
export const WRITE_PERMISSION_MODE = null;
// Modes observed to cancel a headless run at its first tool call on grok 1.0.3.
// Asking for one is allowed, never silent: the run comes back with a stub of an
// answer and `cancelled_output`, which reads like a fluke rather than a setting.
export const HEADLESS_CANCELLING_MODES = new Set(["acceptEdits", "dontAsk"]);
export function headlessCancellingModeWarning(mode) {
  return (
    `\`--permission-mode ${mode}\` cancelled every headless run tested against grok 1.0.3 at the first tool call ` +
    "(including a plain file write), so this run may come back with a stub answer and `cancelled_output`. " +
    "`auto` and `--yolo` both execute tools; a read-only run needs neither."
  );
}
// Modes that let grok run tools with nobody approving them. Kept here beside the
// deny rules because that is what makes them unsafe on a read-only run: the deny
// set is Write/Edit/MultiEdit, so Bash is never covered. (external review X2)
export const EXECUTION_CAPABLE_MODES = new Set(["auto", "bypassPermissions", "default"]);
export function readOnlyExecutionModeWarning(mode) {
  return (
    `\`--permission-mode ${mode}\` was dropped: it lets Grok execute tools, and this run is read-only ` +
    "(its deny rules cover Write, Edit and MultiEdit — never Bash). Use --write for a run that may act."
  );
}
export const PERMISSION_LADDER_DEGRADED_WARNING =
  "this grok build does not declare `--permission-mode`, so the requested mode was dropped and the run used `--always-approve` (which approves Bash too). Run /grok:setup to check the installed CLI.";
export const YOLO_OVERRIDES_MODE_WARNING =
  "`--yolo` and `--permission-mode` were both given; `--yolo` wins, so the named mode was not sent.";
const STDERR_TAIL_CHARS = 4000;

export function resolveModelAlias(model) {
  if (!model) {
    return null;
  }
  return MODEL_ALIASES[model.toLowerCase()] ?? model;
}

// Three-state verdict for one `grok models` probe. A boolean cannot express
// "the probe timed out", which is how five runs were falsely reported as
// "installed but not signed in" (each ~35s of wasted subagent wall clock).
export function classifyAuthProbe({ status = null, error = null, stdout = "", stderr = "" } = {}) {
  const output = `${stdout ?? ""}${stderr ?? ""}`;
  const signedOut = SIGNED_OUT_MARKERS.test(output);

  if (error) {
    const code = error.code ?? error.message ?? "probe failed";
    return { auth: "unknown", detail: `auth probe did not complete (${code})` };
  }
  if (status === 0) {
    if (SIGNED_IN_MARKERS.test(output) && !signedOut) {
      return { auth: "yes", detail: null };
    }
    return { auth: "unknown", detail: "auth probe succeeded but its wording was not recognised" };
  }
  if (signedOut) {
    return { auth: "no", detail: "Grok is installed but not signed in" };
  }
  return {
    auth: "unknown",
    detail: `auth probe exited ${status ?? "?"} without a recognised credential error`
  };
}

function commonPrefixLength(left, right) {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

// Checks `--model` against the model list the availability probe already
// cached, so a typo fails in milliseconds instead of after a round trip. It
// refuses only what it is sure about: an empty list (no cache, or a CLI that
// reports none) passes everything through, this plugin's own alias targets are
// always allowed, and a name that prefixes — or is prefixed by — a listed model
// is accepted, since `grok-4.6` bills as `grok-4.6-build`. (SPEC G10)
export function validateModel(model, models = []) {
  const requested = String(model ?? "").trim();
  if (!requested) {
    return { ok: true };
  }
  const resolved = resolveModelAlias(requested);
  const known = (models ?? []).filter((entry) => typeof entry === "string" && entry.trim());
  if (known.length === 0 || Object.values(MODEL_ALIASES).includes(resolved)) {
    return { ok: true };
  }
  const lower = resolved.toLowerCase();
  const matched = known.some((entry) => {
    const candidate = entry.toLowerCase();
    return candidate === lower || candidate.startsWith(lower) || lower.startsWith(candidate);
  });
  if (matched) {
    return { ok: true };
  }
  const suggestion = [...known]
    .sort(
      (left, right) =>
        commonPrefixLength(right.toLowerCase(), lower) - commonPrefixLength(left.toLowerCase(), lower) ||
        left.length - right.length
    )
    .find((entry) => commonPrefixLength(entry.toLowerCase(), lower) >= 2);
  return { ok: false, requested, resolved, available: known, suggestion: suggestion ?? null };
}

export function parseModelsOutput(text) {
  const output = String(text ?? "");
  const defaultModel = output.match(/Default model:\s*(\S+)/)?.[1] ?? null;
  const models = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*[*-]\s+(\S+)/);
    if (match) {
      models.push(match[1]);
    }
  }
  return { defaultModel, models };
}

function probeGrokAvailability(version) {
  const models = spawnSync("grok", ["models"], { encoding: "utf8", timeout: MODELS_TIMEOUT_MS });
  const output = `${models.stdout ?? ""}${models.stderr ?? ""}`;
  const { auth, detail } = classifyAuthProbe({
    status: models.status,
    error: models.error,
    stdout: models.stdout,
    stderr: models.stderr
  });
  const { defaultModel, models: modelList } = parseModelsOutput(output);
  return {
    available: true,
    version,
    auth,
    authenticated: auth === "yes",
    defaultModel,
    models: modelList,
    detail,
    probedAt: Date.now()
  };
}

// Availability is cached per CLI version so it is no longer a synchronous
// network round trip in front of every task and review. `refresh` is for
// /grok:setup, which is the explicit re-check surface.
export function getGrokAvailability({ refresh = false } = {}) {
  const version = spawnSync("grok", ["--version"], { encoding: "utf8", timeout: VERSION_TIMEOUT_MS });
  if (version.error || version.status !== 0) {
    return {
      available: false,
      auth: "unknown",
      authenticated: false,
      version: null,
      defaultModel: null,
      models: [],
      detail: "The `grok` binary was not found on PATH",
      cached: false
    };
  }

  const versionString = String(version.stdout ?? "").trim();
  if (!refresh) {
    const cached = readCacheFile(AVAILABILITY_CACHE_FILE);
    if (
      cached?.version === versionString &&
      Number.isFinite(cached.probedAt) &&
      Date.now() - cached.probedAt < AVAILABILITY_TTL_MS
    ) {
      return { ...cached, cached: true };
    }
  }

  const probed = probeGrokAvailability(versionString);
  // A stale 'no' would keep locking the user out for up to the whole TTL after
  // they ran `grok login`, so only non-refusals are worth remembering.
  if (probed.auth !== "no") {
    writeCacheFile(AVAILABILITY_CACHE_FILE, probed);
  }
  return { ...probed, cached: false };
}

// Long and short option names declared by `grok --help`. Returns null when the
// text does not look like a flag listing, so callers fall back to sending
// everything rather than silently stripping supported flags.
export function parseHelpFlags(helpText) {
  const found = new Set();
  for (const match of String(helpText ?? "").matchAll(/(?<![\w-])(--?[A-Za-z][\w-]*)/g)) {
    found.add(match[1]);
  }
  const flags = [...found].filter((flag) => flag.startsWith("--") || flag.length === 2);
  return flags.length >= MIN_TRUSTED_HELP_FLAGS ? flags.sort() : null;
}

let capabilitiesMemo;

// Parsed once per process and cached on disk per `grok --version` string.
export function getGrokCapabilities({ refresh = false } = {}) {
  if (!refresh && capabilitiesMemo !== undefined) {
    return capabilitiesMemo;
  }
  const version = spawnSync("grok", ["--version"], { encoding: "utf8", timeout: VERSION_TIMEOUT_MS });
  if (version.error || version.status !== 0) {
    capabilitiesMemo = null;
    return capabilitiesMemo;
  }
  const versionString = String(version.stdout ?? "").trim();

  if (!refresh) {
    const cached = readCacheFile(CAPABILITIES_CACHE_FILE);
    if (cached?.version === versionString && Array.isArray(cached.flags)) {
      capabilitiesMemo = cached;
      return capabilitiesMemo;
    }
  }

  const help = spawnSync("grok", ["--help"], { encoding: "utf8", timeout: HELP_TIMEOUT_MS });
  const flags = help.error || help.status !== 0 ? null : parseHelpFlags(help.stdout);
  capabilitiesMemo = flags ? { version: versionString, flags } : null;
  if (capabilitiesMemo) {
    writeCacheFile(CAPABILITIES_CACHE_FILE, capabilitiesMemo);
  }
  return capabilitiesMemo;
}

// Every optional flag we can emit, with the alias names grok 1.0.3 accepts for
// it. `-p` and `--output-format` are deliberately absent: dropping those would
// start an interactive session instead of failing loudly.
const OPTIONAL_FLAG_ALIASES = {
  "--prompt-file": ["--prompt-file"],
  "--no-memory": ["--no-memory"],
  "--resume": ["--resume", "-r"],
  "-m": ["-m", "--model"],
  "--reasoning-effort": ["--reasoning-effort", "--effort"],
  "--max-turns": ["--max-turns"],
  "--json-schema": ["--json-schema"],
  "--verbatim": ["--verbatim"],
  "--rules": ["--rules"],
  "--always-approve": ["--always-approve"],
  "--permission-mode": ["--permission-mode"],
  "--deny": ["--deny", "--disallowedTools", "--disallowed-tools"]
};

export function buildGrokArgsDetailed({
  prompt,
  promptFile = null,
  model = null,
  effort = null,
  maxTurns = null,
  resumeSessionId = null,
  readOnly = false,
  alwaysApprove = false,
  permissionMode = null,
  jsonSchema = null,
  verbatim = false,
  rules = null,
  capabilities = null
}) {
  const declared = Array.isArray(capabilities?.flags) ? new Set(capabilities.flags) : null;
  const omittedFlags = [];
  const supports = (flag) => {
    if (!declared) {
      return true;
    }
    const supported = (OPTIONAL_FLAG_ALIASES[flag] ?? [flag]).some((alias) => declared.has(alias));
    if (!supported && !omittedFlags.includes(flag)) {
      omittedFlags.push(flag);
    }
    return supported;
  };

  const args = [];
  const flags = [];
  const warnings = [];
  const emit = (flag, ...values) => {
    args.push(flag, ...values);
    if (!flags.includes(flag)) {
      flags.push(flag);
    }
  };

  // SPEC G2/M4: the prompt travels as a file whenever the CLI declares
  // `--prompt-file`. Passing it as an argv element is what let shell and
  // tokenize() rewrite it (49% of recorded prompts arrived flattened, and one
  // 2026-07-22 run was lost when prompt fragments were executed as commands).
  if (promptFile && supports("--prompt-file")) {
    emit("--prompt-file", promptFile);
  } else if (String(prompt ?? "").startsWith("-") && (!declared || declared.has("--single"))) {
    // `-p, --single <PROMPT>` is a clap option, so a value beginning with `-`
    // is read as another flag (`a value is required for '--single <PROMPT>'`,
    // job task-mrqlhmax-dj8vpo). `--long=value` is the one form clap always
    // takes as a value.
    args.push(`--single=${prompt}`);
    if (!flags.includes("--single")) {
      flags.push("--single");
    }
  } else {
    emit("-p", prompt);
  }
  emit("--output-format", "json");
  if (supports("--no-memory")) {
    emit("--no-memory");
  }
  if (resumeSessionId && supports("--resume")) {
    emit("--resume", resumeSessionId);
  }
  if (model && supports("-m")) {
    emit("-m", resolveModelAlias(model));
  }
  if (effort && supports("--reasoning-effort")) {
    emit("--reasoning-effort", effort);
  }
  // Pass-through only: this runtime sets no turn limit of its own. Every
  // recorded `max turns reached` failure came from a caller-supplied limit of
  // 1–4, never from the absence of one. (SPEC G6)
  if (maxTurns != null && maxTurns !== "" && supports("--max-turns")) {
    emit("--max-turns", String(maxTurns));
  }
  if (jsonSchema && supports("--json-schema")) {
    emit("--json-schema", JSON.stringify(jsonSchema));
  }
  if (verbatim && supports("--verbatim")) {
    emit("--verbatim");
  }
  if (rules && supports("--rules")) {
    emit("--rules", rules);
  }
  // The permission ladder (SPEC G11). Every run records which rung it used,
  // which was previously unknowable after the fact:
  //   read-only            deny rules, no approval flag  (unchanged)
  //   read-only + mode     an explicitly requested mode, e.g. `plan`
  //   write                --always-approve (the requested middle rung does not
  //                        execute tools headlessly — see WRITE_PERMISSION_MODE)
  //   write + mode         exactly the mode named, warned about when it is one
  //                        of the modes that cancel headless runs
  let permissionSummary = readOnly ? "read-only (deny rules)" : null;
  const requestedMode = permissionMode || (readOnly ? null : WRITE_PERMISSION_MODE);
  const noteModeRisk = (mode) => {
    if (HEADLESS_CANCELLING_MODES.has(mode)) {
      warnings.push(headlessCancellingModeWarning(mode));
    }
  };
  if (!readOnly && alwaysApprove) {
    if (supports("--always-approve")) {
      emit("--always-approve");
      permissionSummary = "always-approve (approves Bash too)";
      // Both were asked for; saying which one lost beats dropping one of them.
      if (permissionMode) {
        warnings.push(YOLO_OVERRIDES_MODE_WARNING);
      }
    }
  } else if (!readOnly) {
    if (requestedMode && supports("--permission-mode")) {
      emit("--permission-mode", requestedMode);
      permissionSummary = requestedMode;
      noteModeRisk(requestedMode);
    } else if (supports("--always-approve")) {
      // A write run with no approval mechanism at all is cancelled at its first
      // tool call, so this is the rung that works.
      emit("--always-approve");
      permissionSummary = "always-approve (approves Bash too)";
      if (requestedMode) {
        warnings.push(PERMISSION_LADDER_DEGRADED_WARNING);
      }
    }
  } else if (requestedMode && EXECUTION_CAPABLE_MODES.has(requestedMode)) {
    // A read-only run may name a mode (`plan` is the point of the escape hatch),
    // but never one that lets grok execute tools: the deny rules below cover
    // Write, Edit and MultiEdit and never Bash, so `--permission-mode auto` on a
    // read-only run could modify or delete the checkout while the job record
    // said `read-only (auto)` and the read-only preamble told Grok that nothing
    // could be approved. `task` refuses this combination outright; this is the
    // backstop for every other caller. (external review X2)
    warnings.push(readOnlyExecutionModeWarning(requestedMode));
  } else if (requestedMode && supports("--permission-mode")) {
    emit("--permission-mode", requestedMode);
    permissionSummary = `read-only (${requestedMode})`;
    noteModeRisk(requestedMode);
  }

  if (readOnly) {
    if (supports("--deny")) {
      for (const rule of READ_ONLY_DENY_RULES) {
        emit("--deny", rule);
      }
    } else {
      // Every other optional flag may be dropped in silence (SPEC G1-B), but
      // this one carries the read-only guarantee: without it the run's safety
      // rests on grok auto-rejecting unapproved tool calls (we still withhold
      // --always-approve) rather than on a rule we asked for. Say so.
      warnings.push(READ_ONLY_DEGRADED_WARNING);
    }
  }

  return { args, flags, omittedFlags, warnings, permissionMode: permissionSummary };
}

export function buildGrokArgs(options) {
  return buildGrokArgsDetailed(options).args;
}

function parseHeadlessOutput(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    // Fall through to line scanning: informational lines can precede the payload.
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim().startsWith("{"));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      continue;
    }
  }
  return null;
}

// Runs one headless grok turn. The child is detached into its own process
// group so `cancel` and session teardown can terminate the whole tree.
export function runGrok(
  options,
  { cwd, logFile = null, onSpawn = null, timeoutMs = DEFAULT_RUN_TIMEOUT_MS } = {}
) {
  const capabilities = options.capabilities === undefined ? getGrokCapabilities() : options.capabilities;
  const { args, flags, omittedFlags, warnings, permissionMode } = buildGrokArgsDetailed({
    ...options,
    capabilities
  });
  const startedAt = Date.now();
  const logStream = logFile ? fs.createWriteStream(logFile, { flags: "a" }) : null;
  const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : null;

  return new Promise((resolve) => {
    const child = spawn("grok", args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    if (onSpawn) {
      onSpawn(child);
    }

    let stdout = "";
    let stderrTail = "";
    let timedOut = false;
    // SIGTERM to the whole process group, then SIGKILL — the same path `cancel`
    // uses, so a deadline cannot leave the detached child behind as an orphan.
    const deadline = deadlineMs
      ? setTimeout(() => {
          timedOut = true;
          const note = `grok-companion: the run exceeded its ${Math.round(deadlineMs / 1000)}s deadline; terminating (SIGTERM)\n`;
          stderrTail = (stderrTail + note).slice(-STDERR_TAIL_CHARS);
          logStream?.write(note);
          terminateProcessTree(child.pid ?? Number.NaN);
        }, deadlineMs)
      : null;
    const settle = (outcome) => {
      if (deadline) {
        clearTimeout(deadline);
      }
      logStream?.end();
      resolve({ ...outcome, timedOut, deadlineMs, flags, omittedFlags, warnings, permissionMode });
    };

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      const text = String(chunk);
      stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
      logStream?.write(text);
    });

    child.on("error", (error) => {
      settle({
        exitCode: null,
        spawnError: error.message,
        parsed: null,
        stdout: "",
        stderrTail,
        durationMs: Date.now() - startedAt
      });
    });

    child.on("close", (code) => {
      settle({
        exitCode: code,
        spawnError: null,
        parsed: parseHeadlessOutput(stdout),
        stdout,
        stderrTail,
        durationMs: Date.now() - startedAt
      });
    });
  });
}
