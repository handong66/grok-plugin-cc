#!/usr/bin/env node
// Emulates the slice of the Grok CLI surface the companion runtime touches, so
// the suite runs without a real grok install, credentials, or model calls.
// Shapes are copied from grok 1.0.3 on 2026-08-16:
//   `grok --version`      -> "grok 1.0.3 (1a29d5bc12d4)"
//   `grok models`         -> "You are logged in with grok.com.\n\nDefault model: grok-4.6\n..."
//   `grok -p ... --output-format json`
//                         -> {"text":"OK","stopReason":"end_turn","sessionId":"01a00943-…",
//                             "num_turns":1,"total_cost_usd":0.0082,"modelUsage":{…}}
// The `structuredOutput` key used by the review path has never been observed
// against the real CLI (the review surface has 0 production runs); it mirrors
// what grok-companion.mjs reads today and is marked as such.
//
// Behaviour is steered by env vars:
//   GROK_FAKE_MODE        success (default) | review-json | fail | silent | empty
//                         | error-payload | max-turns | hang
//   GROK_FAKE_AUTH        yes (default) | no | timeout | weird | crash
//   GROK_FAKE_TEXT        final answer text for success mode
//   GROK_FAKE_STOP_REASON  stopReason reported by the headless payload
//   GROK_FAKE_NUM_TURNS   num_turns reported by the headless payload (default 1)
//   GROK_FAKE_ARGS_FILE   when set, argv of the headless run is dumped there as JSON
//   GROK_FAKE_VERSION     version string reported by `grok --version`
//   GROK_FAKE_HELP_HIDE   comma-separated flags to omit from `grok --help`
//   GROK_FAKE_DENY_UNSUPPORTED  comma-separated tool prefixes this build rejects
//                         in --deny/--allow, the way grok 1.0.3 rejects
//                         NotebookEdit
//   GROK_FAKE_PROBE_LOG   when set, one line per `models` / `--help` probe is
//                         appended there so tests can prove probes are cached
//   GROK_FAKE_IGNORE_SCHEMA  answer in prose even when --json-schema asks for a
//                         verdict object (the real CLI has never been observed
//                         returning `structuredOutput`)
//   GROK_FAKE_REVIEW_VERDICT  verdict string in that object (default
//                         "needs-attention"; "" models a verdict-less object)

import fs from "node:fs";
import process from "node:process";

const args = process.argv.slice(2);
const mode = process.env.GROK_FAKE_MODE ?? "success";
const authMode = process.env.GROK_FAKE_AUTH ?? "yes";
const version = process.env.GROK_FAKE_VERSION ?? "grok 9.9.9-fake (deadbeefcafe)";

// grok 1.0.3 only accepts these prefixes in --allow/--deny rules. Anything else
// dies instantly with `unsupported tool prefix`, which is the production failure
// this fixture exists to reproduce.
const SUPPORTED_TOOL_PREFIXES = new Set([
  "Bash",
  "Edit",
  "Fetch",
  "Glob",
  "Grep",
  "MultiEdit",
  "Read",
  "Search",
  "Task",
  "Todo",
  "WebFetch",
  "WebSearch",
  "Write"
]);

const HELP_FLAGS = [
  "--agent",
  "--agents",
  "--allow",
  "--always-approve",
  "-c, --continue",
  "--cwd",
  "--debug",
  "--deny",
  "--disallowed-tools",
  "--fork-session",
  "-h, --help",
  "--json-schema",
  "-m, --model",
  "--max-turns",
  "--no-memory",
  "--output-format",
  "-p, --single",
  "--permission-mode",
  "--prompt-file",
  "-r, --resume",
  "--reasoning-effort",
  "--rules",
  "-s, --session-id",
  "--tools",
  "-v, --version",
  "--verbatim"
];

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function logProbe(name) {
  if (process.env.GROK_FAKE_PROBE_LOG) {
    fs.appendFileSync(process.env.GROK_FAKE_PROBE_LOG, `${name}\n`);
  }
}

if (args[0] === "--version" || args[0] === "-v") {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

if (args[0] === "--help" || args[0] === "-h") {
  logProbe("help");
  const hidden = new Set(
    String(process.env.GROK_FAKE_HELP_HIDE ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
  const lines = ["Grok Build TUI", "", "Usage: grok [OPTIONS] [PROMPT] [COMMAND]", "", "Options:"];
  for (const entry of HELP_FLAGS) {
    if (entry.split(/,\s*/).some((flag) => hidden.has(flag))) {
      continue;
    }
    lines.push(`      ${entry} <VALUE>`);
    lines.push("          Fake flag description");
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  process.exit(0);
}

// `grok import <transcript> --json` and `grok sessions list` back the transfer
// path. GROK_FAKE_IMPORT_VISIBLE=no models the import that has not propagated
// yet — the "first resume comes back empty" case the README documented and
// nothing checked.
const IMPORTED_SESSION_ID = "01a00943-0000-7000-8000-0000deadbeef";
if (args[0] === "import") {
  process.stdout.write(`${JSON.stringify({ sessionId: IMPORTED_SESSION_ID })}\n`);
  process.exit(0);
}

if (args[0] === "sessions") {
  logProbe("sessions");
  const visible = process.env.GROK_FAKE_IMPORT_VISIBLE !== "no";
  process.stdout.write(
    ["Recent sessions:", visible ? `  ${IMPORTED_SESSION_ID}  imported transcript` : "  (none)", ""].join("\n")
  );
  process.exit(0);
}

if (args[0] === "models") {
  logProbe("models");
  if (authMode === "timeout") {
    // Outlive the availability probe's timeout without ever answering.
    setTimeout(() => process.exit(0), 60_000);
  } else if (authMode === "no") {
    fail("You are not logged in. Run `grok login` to sign in.", 1);
  } else if (authMode === "weird") {
    fail("upstream said something nobody has seen before", 7);
  } else if (authMode === "crash") {
    process.stdout.write("");
    process.exit(3);
  } else {
    process.stdout.write(
      [
        "You are logged in with grok.com.",
        "",
        "Default model: fake-model-1",
        "",
        "Available models:",
        "  * fake-model-1 (default)",
        "  - fake-model-2",
        ""
      ].join("\n")
    );
    process.exit(0);
  }
} else if (
  args.includes("-p") ||
  args.includes("--single") ||
  args.includes("--prompt-file") ||
  // clap accepts `--long=value` for any option, which is how a prompt starting
  // with `-` is passed without being mistaken for a flag.
  args.some((arg) => arg.startsWith("--single="))
) {
  if (process.env.GROK_FAKE_ARGS_FILE) {
    fs.writeFileSync(process.env.GROK_FAKE_ARGS_FILE, JSON.stringify(args, null, 2));
  }

  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--deny" && args[index] !== "--allow") {
      continue;
    }
    const rule = String(args[index + 1] ?? "");
    const prefix = rule.split(/[(:]/, 1)[0];
    const forcedUnsupported = new Set(
      String(process.env.GROK_FAKE_DENY_UNSUPPORTED ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
    );
    if (!SUPPORTED_TOOL_PREFIXES.has(prefix) || forcedUnsupported.has(prefix)) {
      fail(`Error: ${args[index]} "${rule}": unsupported tool prefix: ${prefix}`, 1);
    }
  }

  if (mode === "fail") {
    fail("fake grok exploded: no such model", 1);
  }
  if (mode === "quota") {
    // Verbatim shape of task-mrp8rqpe-qfco5a (2026-07-17T17:58:44).
    fail(
      'Internal error: {"message": "API error (status 402 Payment Required): Grok Build usage balance exhausted. Please add credits.", "http_status": 402}',
      1
    );
  }
  if (mode === "quota-payload") {
    // The same 402 text arriving on both channels at once: as grok's error
    // payload on stdout and as the stderr tail, which is how one message ended
    // up printing it three times.
    const message =
      'Internal error: {"message": "API error (status 402 Payment Required): Grok Build usage balance exhausted. Please add credits.", "http_status": 402}';
    process.stdout.write(`${JSON.stringify({ type: "error", message })}\n`);
    fail(message, 1);
  }
  if (mode === "usage-error") {
    fail("error: a value is required for '--single <PROMPT>' but none was supplied", 2);
  }
  if (mode === "silent") {
    process.exit(0);
  }
  if (mode === "hang") {
    // Never answers: stands in for a wedged run so the deadline has something
    // real to kill. Blocks here (top-level await) until long after any test
    // deadline, so nothing below ever runs.
    await new Promise((resolve) => setTimeout(resolve, 120_000));
    process.exit(0);
  }
  if (mode === "error-payload") {
    // grok reports usage errors as an error payload with exit code 0.
    process.stdout.write(
      `${JSON.stringify({ type: "error", message: "invalid --reasoning-effort value" })}\n`
    );
    process.exit(0);
  }

  const sessionId = "01a00943-0000-7000-8000-0000feedface";
  const payload = {
    text: mode === "empty" ? "" : (process.env.GROK_FAKE_TEXT ?? "fake final answer"),
    stopReason:
      process.env.GROK_FAKE_STOP_REASON ?? (mode === "max-turns" ? "max_turns" : "end_turn"),
    sessionId,
    num_turns: Number(process.env.GROK_FAKE_NUM_TURNS ?? 1),
    total_cost_usd: 0.0082,
    modelUsage: { "fake-model-1": { input_tokens: 8, output_tokens: 2 } }
  };
  // A schema that asks for a verdict gets a verdict object back, whatever the
  // mode: that is what `--json-schema` means, and it is how the review leg of
  // `setup --self-test` exercises the chain end to end.
  // GROK_FAKE_IGNORE_SCHEMA models the build that answers in prose anyway —
  // `structuredOutput` has never been observed from the real CLI.
  const schemaIndex = args.indexOf("--json-schema");
  const reviewSchemaRequested =
    !process.env.GROK_FAKE_IGNORE_SCHEMA &&
    schemaIndex !== -1 &&
    String(args[schemaIndex + 1] ?? "").includes('"verdict"');
  if (mode === "review-json" || reviewSchemaRequested) {
    if (mode === "review-json") {
      payload.text = "Reviewed the diff.";
    }
    payload.structuredOutput = {
      // GROK_FAKE_REVIEW_VERDICT="" models the object that comes back shaped
      // like a review but with nothing to read as a verdict.
      verdict: process.env.GROK_FAKE_REVIEW_VERDICT ?? "needs-attention",
      summary: "Fake review summary.",
      findings: [
        {
          severity: "high",
          title: "Fake finding",
          body: "Something looks wrong.",
          file: "app.mjs",
          line_start: 1,
          line_end: 1,
          confidence: 0.9,
          recommendation: "Fix it."
        }
      ],
      next_steps: ["Fix the fake finding."]
    };
  }
  // Informational chatter before the payload: parseHeadlessOutput must skip it.
  process.stdout.write("Using fake-model-1\n");
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
} else {
  fail(`fake grok: unhandled args ${JSON.stringify(args)}`, 2);
}
