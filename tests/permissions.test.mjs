// SPEC G11: `--write` meant `--always-approve`, whose own help text is
// "Auto-approve all tool executions" — Bash included — with nothing in between,
// on the most-used path in the plugin. And no run recorded which level it used.
//
// The ladder's middle rung was `--permission-mode acceptEdits`, to be shipped
// only after one real write-capable run confirmed it. That run (2026-08-16,
// grok 1.0.3, throwaway repo, same prompt each time) disproved it:
//   --write            (acceptEdits) cancelled at turn 1, nothing written
//   --permission-mode dontAsk        cancelled at turn 1, nothing written
//   --write --yolo     (always-approve) end_turn, command ran, file written
//   --permission-mode auto           end_turn, command ran, file written
// acceptEdits does not even perform the file write it is named for when the run
// is headless. So the default is the rung that works, a named mode is still
// sent verbatim, and the two modes known to cancel are never sent in silence.
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildGrokArgsDetailed } from "../plugins/grok/scripts/lib/grokcli.mjs";
import { makeFakeEnv, makeTempGitRepo, readRunArgs, runCompanion, valueAfter } from "./helpers.mjs";

// grok 1.0.3: --permission-mode <MODE> [possible values: default, acceptEdits,
// auto, dontAsk, bypassPermissions, plan]
const CAPABLE = { version: "grok 1.0.3", flags: ["--permission-mode", "--always-approve", "--deny", "--rules"] };
const NO_LADDER = { version: "grok 0.9", flags: ["--always-approve", "--deny", "--rules"] };

test("a write run uses the rung that actually executes tools", () => {
  const built = buildGrokArgsDetailed({ prompt: "fix", readOnly: false, capabilities: CAPABLE });
  assert.ok(built.args.includes("--always-approve"), built.args.join(" "));
  assert.ok(!built.args.includes("--permission-mode"), built.args.join(" "));
  assert.match(built.permissionMode, /always-approve/);
  assert.deepEqual(built.warnings, [], "the default rung is not a degraded one");
});

test("--yolo is still accepted, and is recorded", () => {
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
  assert.deepEqual(built.warnings, []);
});

test("a write run may still name a mode, and gets exactly that mode", () => {
  const built = buildGrokArgsDetailed({
    prompt: "fix",
    readOnly: false,
    permissionMode: "auto",
    capabilities: CAPABLE
  });
  assert.equal(built.args[built.args.indexOf("--permission-mode") + 1], "auto");
  assert.ok(!built.args.includes("--always-approve"));
  assert.equal(built.permissionMode, "auto");
  assert.deepEqual(built.warnings, [], "auto executes tools; nothing to warn about");
});

// The failure this warning describes is unreadable from the outside: the run
// exits 0, Grok's answer is one sentence of intent ("I'll write the file…"),
// and the classification is `cancelled_output`, which reads like a fluke.
test("the modes that cancel a headless run are never sent in silence", () => {
  for (const mode of ["acceptEdits", "dontAsk"]) {
    const built = buildGrokArgsDetailed({
      prompt: "fix",
      readOnly: false,
      permissionMode: mode,
      capabilities: CAPABLE
    });
    assert.equal(built.args[built.args.indexOf("--permission-mode") + 1], mode, "the mode is still sent");
    assert.ok(
      built.warnings.some((warning) => warning.includes(mode) && /cancelled/.test(warning)),
      `${mode}: ${JSON.stringify(built.warnings)}`
    );
  }
});

test("--yolo beside a named mode says which one won", () => {
  const built = buildGrokArgsDetailed({
    prompt: "fix",
    readOnly: false,
    alwaysApprove: true,
    permissionMode: "auto",
    capabilities: CAPABLE
  });
  assert.ok(built.args.includes("--always-approve"));
  assert.ok(!built.args.includes("--permission-mode"));
  assert.ok(
    built.warnings.some((warning) => /--yolo` wins/.test(warning)),
    JSON.stringify(built.warnings)
  );
});

test("a CLI without the ladder drops a named mode and says so", () => {
  const built = buildGrokArgsDetailed({
    prompt: "fix",
    readOnly: false,
    permissionMode: "auto",
    capabilities: NO_LADDER
  });
  assert.ok(built.args.includes("--always-approve"), "a write run must still be able to write");
  assert.match(built.permissionMode, /always-approve/);
  assert.ok(
    built.warnings.some((warning) => /does not declare `--permission-mode`/.test(warning)),
    JSON.stringify(built.warnings)
  );
});

test("a plain write run on that CLI is not reported as degraded", () => {
  const built = buildGrokArgsDetailed({ prompt: "fix", readOnly: false, capabilities: NO_LADDER });
  assert.ok(built.args.includes("--always-approve"));
  assert.deepEqual(built.warnings, [], "nothing was requested, so nothing was dropped");
});

test("end to end: --write approves tool execution, a named mode reaches grok, both are on the job", () => {
  const fake = makeFakeEnv();
  const cwd = makeTempGitRepo();

  const run = runCompanion(["task", "--json", "--write", "fix", "it"], { env: fake.env, cwd });
  assert.equal(JSON.parse(run.stdout).ok, true, run.stdout);
  assert.ok(readRunArgs(fake).includes("--always-approve"));
  assert.equal(readRunArgs(fake).includes("--permission-mode"), false);

  const detail = runCompanion(["status", JSON.parse(run.stdout).jobId], { env: fake.env, cwd });
  assert.match(detail.stdout, /Permissions: always-approve/);

  const named = runCompanion(["task", "--json", "--write", "--permission-mode", "auto", "fix", "it"], {
    env: fake.env,
    cwd
  });
  assert.equal(JSON.parse(named.stdout).ok, true, named.stdout);
  assert.equal(valueAfter(readRunArgs(fake), "--permission-mode"), "auto");
  assert.ok(!readRunArgs(fake).includes("--always-approve"));
  assert.match(
    runCompanion(["status", JSON.parse(named.stdout).jobId], { env: fake.env, cwd }).stdout,
    /Permissions: auto/
  );

  // A caller who asks for the mode SPEC G11 wanted gets it, plus the warning,
  // on the job record and in the `--json` envelope.
  const risky = runCompanion(
    ["task", "--json", "--write", "--permission-mode", "acceptEdits", "fix", "it"],
    { env: fake.env, cwd }
  );
  const riskyPayload = JSON.parse(risky.stdout);
  assert.equal(valueAfter(readRunArgs(fake), "--permission-mode"), "acceptEdits");
  assert.ok(
    (riskyPayload.warnings ?? []).some((warning) => /acceptEdits/.test(warning)),
    risky.stdout
  );
  assert.match(
    runCompanion(["status", riskyPayload.jobId], { env: fake.env, cwd }).stdout,
    /Permissions: acceptEdits/
  );
});
