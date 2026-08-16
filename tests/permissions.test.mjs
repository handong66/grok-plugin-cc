// SPEC G11: `--write` meant `--always-approve`, whose own help text is
// "Auto-approve all tool executions" — Bash included — with nothing in between,
// on the most-used path in the plugin. And no run recorded which level it used.
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildGrokArgsDetailed } from "../plugins/grok/scripts/lib/grokcli.mjs";
import { makeFakeEnv, makeTempGitRepo, readRunArgs, runCompanion, valueAfter } from "./helpers.mjs";

// grok 1.0.3: --permission-mode <MODE> [possible values: default, acceptEdits,
// auto, dontAsk, bypassPermissions, plan]
const CAPABLE = { version: "grok 1.0.3", flags: ["--permission-mode", "--always-approve", "--deny", "--rules"] };
const NO_LADDER = { version: "grok 0.9", flags: ["--always-approve", "--deny", "--rules"] };

test("a write run asks for edits, not for blanket approval", () => {
  const built = buildGrokArgsDetailed({ prompt: "fix", readOnly: false, capabilities: CAPABLE });
  assert.deepEqual(
    [built.args[built.args.indexOf("--permission-mode")], built.args[built.args.indexOf("--permission-mode") + 1]],
    ["--permission-mode", "acceptEdits"]
  );
  assert.ok(!built.args.includes("--always-approve"), built.args.join(" "));
  assert.equal(built.permissionMode, "acceptEdits");
});

test("--yolo is the way back to approving everything, and it is recorded", () => {
  const built = buildGrokArgsDetailed({
    prompt: "fix",
    readOnly: false,
    alwaysApprove: true,
    capabilities: CAPABLE
  });
  assert.ok(built.args.includes("--always-approve"));
  assert.ok(!built.args.includes("--permission-mode"));
  assert.match(built.permissionMode, /always-approve/);
});

test("a read-only run is unchanged, and says so", () => {
  const built = buildGrokArgsDetailed({ prompt: "look", readOnly: true, capabilities: CAPABLE });
  assert.ok(!built.args.includes("--permission-mode"));
  assert.ok(!built.args.includes("--always-approve"));
  assert.equal(built.permissionMode, "read-only (deny rules)");
});

test("an explicitly requested mode is passed through, including for read-only", () => {
  const built = buildGrokArgsDetailed({
    prompt: "look",
    readOnly: true,
    permissionMode: "plan",
    capabilities: CAPABLE
  });
  assert.equal(built.args[built.args.indexOf("--permission-mode") + 1], "plan");
  assert.equal(built.permissionMode, "read-only (plan)");
});

test("a CLI without the ladder falls back to the old behaviour and says so", () => {
  const built = buildGrokArgsDetailed({ prompt: "fix", readOnly: false, capabilities: NO_LADDER });
  assert.ok(built.args.includes("--always-approve"), "a write run must still be able to write");
  assert.match(built.permissionMode, /always-approve/);
  assert.ok(
    built.warnings.some((warning) => /does not declare `--permission-mode`/.test(warning)),
    JSON.stringify(built.warnings)
  );
});

test("end to end: --write sends acceptEdits, --yolo sends always-approve, both are on the job", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();

  const run = runCompanion(["task", "--json", "--write", "fix", "it"], { env: fake.env, cwd });
  assert.equal(JSON.parse(run.stdout).ok, true, run.stdout);
  assert.equal(valueAfter(readRunArgs(fake), "--permission-mode"), "acceptEdits");
  assert.equal(readRunArgs(fake).includes("--always-approve"), false);

  const detail = runCompanion(["status", JSON.parse(run.stdout).jobId], { env: fake.env, cwd });
  assert.match(detail.stdout, /Permissions: acceptEdits/);

  const yolo = runCompanion(["task", "--json", "--write", "--yolo", "fix", "it"], { env: fake.env, cwd });
  assert.equal(JSON.parse(yolo.stdout).ok, true, yolo.stdout);
  assert.ok(readRunArgs(fake).includes("--always-approve"));
  assert.match(
    runCompanion(["status", JSON.parse(yolo.stdout).jobId], { env: fake.env, cwd }).stdout,
    /Permissions: always-approve/
  );
});
