import assert from "node:assert/strict";
import { test } from "node:test";

import { buildGrokArgs, buildGrokArgsDetailed, parseHelpFlags } from "../plugins/grok/scripts/lib/grokcli.mjs";
import { valueAfter, valuesAfter } from "./helpers.mjs";

// Verbatim excerpt of `grok --help` from grok 1.0.3 (1a29d5bc12d4).
const HELP_1_0_3 = `Grok Build TUI

Usage: grok [OPTIONS] [PROMPT] [COMMAND]

Options:
      --always-approve
          Auto-approve all tool executions

      --deny <RULE>
          Permission deny rule (compat alias: --disallowedTools)

  -m, --model <MODEL>
          Model ID to use

      --no-memory
          Disable cross-session memory for this session

      --output-format <OUTPUT_FORMAT>
          Output format for headless mode

  -p, --single <PROMPT>
          Single-turn prompt. Prints the response to stdout and exits

      --prompt-file <PATH>
          Single-turn prompt from a file

  -r, --resume [<SESSION_ID_OR_TITLE>]
          Resume a session by ID or title

      --reasoning-effort <EFFORT>
          Reasoning effort for reasoning models

          [aliases: --effort]

      --rules <RULES>
          Extra rules to append to the system prompt

      --verbatim
          Send the prompt exactly as given
`;

test("parseHelpFlags reads both long and short forms out of grok --help", () => {
  const flags = parseHelpFlags(HELP_1_0_3);
  for (const flag of ["-p", "--single", "-m", "--model", "--deny", "--no-memory", "--prompt-file", "--verbatim"]) {
    assert.ok(flags.includes(flag), `expected ${flag} in ${JSON.stringify(flags)}`);
  }
  assert.ok(!flags.includes("--permission-mode"), "flags absent from this help must not be invented");
});

test("parseHelpFlags refuses to answer on unparsable help", () => {
  // Too few flags to trust: callers must fall back to sending everything.
  assert.equal(parseHelpFlags("Grok Build TUI\n\nsomething went wrong\n"), null);
  assert.equal(parseHelpFlags(""), null);
});

test("without a capability probe every flag is still sent", () => {
  const args = buildGrokArgs({ prompt: "p", readOnly: true, verbatim: true, capabilities: null });
  assert.ok(args.includes("--no-memory"));
  assert.ok(args.includes("--verbatim"));
});

test("flags the installed CLI does not declare are dropped silently", () => {
  const capabilities = { version: "grok 0.9.0", flags: parseHelpFlags(HELP_1_0_3).filter((flag) => flag !== "--verbatim" && flag !== "--no-memory") };
  const { args, omittedFlags } = buildGrokArgsDetailed({
    prompt: "p",
    readOnly: true,
    verbatim: true,
    rules: "no side effects",
    capabilities
  });
  assert.ok(!args.includes("--verbatim"));
  assert.ok(!args.includes("--no-memory"));
  assert.deepEqual(omittedFlags.sort(), ["--no-memory", "--verbatim"]);
  // Everything the CLI does declare still goes out.
  assert.deepEqual(valuesAfter(args, "--deny"), ["Write", "Edit", "MultiEdit"]);
  assert.equal(valueAfter(args, "--rules"), "no side effects");
});

test("the headless invocation itself is never dropped", () => {
  // Dropping -p or --output-format would launch the interactive TUI instead of
  // failing, so an unrecognisable help text must not be able to cause it.
  const { args, flags } = buildGrokArgsDetailed({
    prompt: "p",
    capabilities: { version: "grok 0.0.1", flags: ["--help"] }
  });
  assert.equal(valueAfter(args, "-p"), "p");
  assert.equal(valueAfter(args, "--output-format"), "json");
  assert.ok(flags.includes("-p"));
});

// Every other optional flag may vanish silently, but this one is the read-only
// guarantee. Dropping it without telling the caller would leave the guarantee
// resting on grok's default approval behaviour, unobservably.
test("a build that declares no --deny degrades read-only loudly, not silently", () => {
  const capabilities = {
    version: "grok 2.0.0-nodeny",
    flags: parseHelpFlags(HELP_1_0_3).filter((flag) => flag !== "--deny" && flag !== "--disallowedTools")
  };
  const { args, omittedFlags, warnings } = buildGrokArgsDetailed({
    prompt: "p",
    readOnly: true,
    capabilities
  });
  assert.deepEqual(valuesAfter(args, "--deny"), [], "an undeclared flag must still not be sent");
  assert.ok(omittedFlags.includes("--deny"), `--deny should be recorded as omitted: ${omittedFlags}`);
  assert.equal(warnings.length, 1, `expected exactly one warning, got ${JSON.stringify(warnings)}`);
  assert.match(warnings[0], /read-only enforcement degraded/);
  assert.ok(!args.includes("--always-approve"), "a degraded read-only run must still withhold --always-approve");
});

test("the degraded-read-only warning fires only when it is true", () => {
  const declared = { version: "grok 1.0.3", flags: parseHelpFlags(HELP_1_0_3) };
  const undeclared = {
    version: "grok 2.0.0-nodeny",
    flags: parseHelpFlags(HELP_1_0_3).filter((flag) => flag !== "--deny" && flag !== "--disallowedTools")
  };
  // read-only on a CLI that does declare --deny
  assert.deepEqual(buildGrokArgsDetailed({ prompt: "p", readOnly: true, capabilities: declared }).warnings, []);
  // write mode never asked for a deny rule in the first place
  const write = buildGrokArgsDetailed({
    prompt: "p",
    readOnly: false,
    alwaysApprove: true,
    capabilities: undeclared
  });
  assert.deepEqual(write.warnings, []);
  assert.ok(!write.omittedFlags.includes("--deny"));
  // no probe at all: we send everything, so nothing is degraded
  assert.deepEqual(buildGrokArgsDetailed({ prompt: "p", readOnly: true, capabilities: null }).warnings, []);
});

test("aliases count as declared", () => {
  const capabilities = { version: "x", flags: ["-p", "--output-format", "--disallowedTools", "--effort", "-r"] };
  const { args } = buildGrokArgsDetailed({
    prompt: "p",
    readOnly: true,
    effort: "high",
    resumeSessionId: "01a00943-abc",
    capabilities
  });
  assert.deepEqual(valuesAfter(args, "--deny"), ["Write", "Edit", "MultiEdit"]);
  assert.equal(valueAfter(args, "--reasoning-effort"), "high");
  assert.equal(valueAfter(args, "--resume"), "01a00943-abc");
});
