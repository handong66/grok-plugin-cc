import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TESTS_DIR, "..");
export const COMPANION = path.join(REPO_ROOT, "plugins", "grok", "scripts", "grok-companion.mjs");
export const STOP_GATE_HOOK = path.join(
  REPO_ROOT,
  "plugins",
  "grok",
  "scripts",
  "stop-review-gate-hook.mjs"
);
const FIXTURE = path.join(TESTS_DIR, "fake-grok-fixture.mjs");

export function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

// Builds an isolated environment whose PATH resolves `grok` to the fake fixture
// and whose plugin state lands in a throwaway directory. Mirrors a real session
// env where CLAUDE_PLUGIN_DATA was clobbered by another plugin's hook: state
// must land in the namespaced dir, never the decoy. HOME is redirected too so a
// missing data dir can never write into the developer's real state root.
export function makeFakeEnv({ mode = "success", auth = "yes", extra = {} } = {}) {
  const binDir = makeTempDir("grok-fake-bin");
  const stateDir = makeTempDir("grok-fake-state");
  const decoyDir = makeTempDir("grok-foreign-plugin-data");
  const homeDir = makeTempDir("grok-fake-home");
  const shim = path.join(binDir, "grok");
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
  return {
    binDir,
    stateDir,
    decoyDir,
    homeDir,
    argsFile: path.join(binDir, "last-run-args.json"),
    env: {
      ...process.env,
      HOME: homeDir,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      GROK_COMPANION_DATA_DIR: stateDir,
      CLAUDE_PLUGIN_DATA: decoyDir,
      GROK_FAKE_MODE: mode,
      GROK_FAKE_AUTH: auth,
      GROK_FAKE_ARGS_FILE: path.join(binDir, "last-run-args.json"),
      ...extra
    }
  };
}

export function runCompanion(args, { env, cwd, input }) {
  return spawnSync(process.execPath, [COMPANION, ...args], {
    cwd,
    env,
    input,
    encoding: "utf8",
    timeout: 60_000
  });
}

// Drives the Stop hook the way Claude Code does: one JSON object on stdin, and
// at most one JSON decision object on stdout.
export function runStopGateHook(input, { env, cwd }) {
  return spawnSync(process.execPath, [STOP_GATE_HOOK], {
    cwd,
    env,
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: 120_000
  });
}

export function readRunArgs(fake) {
  return JSON.parse(fs.readFileSync(fake.argsFile, "utf8"));
}

export function ranGrok(fake) {
  return fs.existsSync(fake.argsFile);
}

// The prompt reaches grok either as `--prompt-file <path>` (preferred) or, on a
// CLI that does not declare it, inline. Tests care about the text, not the
// transport.
export function sentPrompt(fake) {
  const args = readRunArgs(fake);
  const file = valueAfter(args, "--prompt-file");
  if (file) {
    return fs.readFileSync(file, "utf8");
  }
  const inline = valueAfter(args, "-p");
  if (inline != null) {
    return inline;
  }
  const equalsForm = args.find((arg) => arg.startsWith("--single="));
  return equalsForm ? equalsForm.slice("--single=".length) : null;
}

export function valueAfter(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

// Every value passed with the given flag, e.g. all `--deny` rules.
export function valuesAfter(args, flag) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag) {
      values.push(args[index + 1]);
    }
  }
  return values;
}

// A throwaway git repo with one untracked file, enough for a working-tree review.
export function makeTempGitRepo() {
  const dir = makeTempDir("grok-fake-repo");
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git(["init", "--quiet"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "app.mjs"), "export const value = 42;\n");
  return dir;
}
