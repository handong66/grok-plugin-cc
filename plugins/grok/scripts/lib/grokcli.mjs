import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";

import { readCacheFile, writeCacheFile } from "./state.mjs";

export const MODEL_ALIASES = {
  fast: "grok-composer-2.5-fast",
  composer: "grok-composer-2.5-fast"
};

const AVAILABILITY_CACHE_FILE = "cli-availability.json";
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

export function buildGrokArgs({
  prompt,
  model = null,
  effort = null,
  resumeSessionId = null,
  readOnly = false,
  alwaysApprove = false,
  jsonSchema = null,
  verbatim = false,
  rules = null
}) {
  const args = ["-p", prompt, "--output-format", "json", "--no-memory"];
  if (resumeSessionId) {
    args.push("--resume", resumeSessionId);
  }
  if (model) {
    args.push("-m", resolveModelAlias(model));
  }
  if (effort) {
    args.push("--reasoning-effort", effort);
  }
  if (jsonSchema) {
    args.push("--json-schema", JSON.stringify(jsonSchema));
  }
  if (verbatim) {
    args.push("--verbatim");
  }
  if (rules) {
    args.push("--rules", rules);
  }
  if (alwaysApprove && !readOnly) {
    args.push("--always-approve");
  }
  if (readOnly) {
    for (const rule of READ_ONLY_DENY_RULES) {
      args.push("--deny", rule);
    }
  }
  return args;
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
export function runGrok(options, { cwd, logFile = null, onSpawn = null } = {}) {
  const args = buildGrokArgs(options);
  const startedAt = Date.now();
  const logStream = logFile ? fs.createWriteStream(logFile, { flags: "a" }) : null;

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
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      const text = String(chunk);
      stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
      logStream?.write(text);
    });

    child.on("error", (error) => {
      logStream?.end();
      resolve({
        exitCode: null,
        spawnError: error.message,
        parsed: null,
        stdout: "",
        stderrTail,
        durationMs: Date.now() - startedAt
      });
    });

    child.on("close", (code) => {
      logStream?.end();
      resolve({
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
