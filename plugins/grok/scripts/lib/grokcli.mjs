import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";

export const MODEL_ALIASES = {
  fast: "grok-composer-2.5-fast",
  composer: "grok-composer-2.5-fast"
};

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

export function getGrokAvailability() {
  const version = spawnSync("grok", ["--version"], { encoding: "utf8" });
  if (version.error || version.status !== 0) {
    return {
      available: false,
      authenticated: false,
      detail: "The `grok` binary was not found on PATH"
    };
  }

  const models = spawnSync("grok", ["models"], { encoding: "utf8", timeout: 30_000 });
  const modelsOutput = `${models.stdout ?? ""}${models.stderr ?? ""}`;
  const authenticated = models.status === 0 && /logged in/i.test(modelsOutput);
  const defaultModel = modelsOutput.match(/Default model:\s*(\S+)/)?.[1] ?? null;

  return {
    available: true,
    version: String(version.stdout ?? "").trim(),
    authenticated,
    defaultModel,
    detail: authenticated ? null : "Grok is installed but not signed in"
  };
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
