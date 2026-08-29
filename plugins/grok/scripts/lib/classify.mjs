// Typed failure codes for Grok runs (SPEC G5), ported in spirit from the
// grok-plugin-codex 0.2 envelope.
//
// Every recorded failure used to render as `failed (exit 1)` or
// `failed (exit 2)`: an exhausted balance, a flag the installed CLI rejects and
// a spawn failure were indistinguishable, and nothing told the caller what to
// do next. Since `agents/grok-rescue.md` forbids the forwarder from adding
// analysis of its own, a runtime that does not say the next step means nobody
// says it.
//
// Deliberate input surface: only the process-level failure evidence (spawn
// error, stderr tail, grok's own error payload, stop reason) is matched. Grok's
// answer text is never scanned — the sibling runtime fed up to 1MB of review
// prose to the same matchers and classified a security review as
// `auth_required` because the body contained the word "unauthorized".

const PATTERNS = [
  {
    // Checked before rate limiting on purpose: a free-tier exhaustion message
    // may also carry 429, and retrying that only burns wall clock and money.
    code: "quota_exhausted",
    retryable: false,
    test: /\b402\b|payment required|balance exhausted|usage limit|out of credits|insufficient (?:credit|balance|funds)|quota exceeded/i,
    guidance:
      "Grok has no usable balance left. Top up or switch account before retrying — the same request will fail again. If another CLI is available, route this work there instead."
  },
  {
    code: "rate_limited",
    retryable: true,
    test: /\b429\b|rate limit|too many requests/i,
    guidance: "Grok is rate limiting this account. Back off and retry the same request in a minute."
  },
  {
    code: "auth_required",
    retryable: false,
    test: /\b401\b|not logged in|not signed in|unauthenti|please run `?grok login/i,
    guidance: "Grok refused the credentials. Run `!grok login`, then retry. Do not retry before signing in."
  },
  {
    code: "unsupported_cli_flag",
    retryable: false,
    // Two dialects, because grok rejects arguments in two places. clap's own
    // wording ("unexpected argument", "a value is required for") covers the
    // parser; `invalid --<flag> value` is grok's, emitted from its own
    // validation as an error payload on a zero exit — observed as
    // `{"type":"error","message":"invalid --reasoning-effort value"}`, which
    // used to fall through to worker_error and tell the caller to read a
    // stderr block that explains nothing. (external review X7)
    test: /unsupported tool prefix|unexpected argument|a value is required for|unknown (?:flag|option)|invalid (?:value for|--[\w-]+ value)/i,
    guidance:
      "The installed Grok CLI rejected an argument this plugin sent, so plugin and CLI versions disagree. Run /grok:setup to see the installed version; retrying the same call will fail identically."
  },
  {
    code: "network_error",
    retryable: true,
    test: /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|error sending request|socket hang up|tls handshake|certificate|\b5\d\d\b (?:server error|bad gateway|service unavailable)/i,
    guidance:
      "The call did not reach Grok (network or TLS failure). Check connectivity or proxy settings, then retry."
  }
];

const TIMEOUT_PATTERN = /ETIMEDOUT|timed out|timeout|SIGTERM|SIGKILL/i;

const STOP_REASON_CODES = {
  max_turns: {
    code: "max_turns_reached",
    retryable: false,
    guidance:
      "Grok stopped because it hit its turn limit, so the answer is partial. Narrow the request or raise --max-turns; retrying unchanged will stop at the same place."
  },
  max_turns_reached: {
    code: "max_turns_reached",
    retryable: false,
    guidance:
      "Grok stopped because it hit its turn limit, so the answer is partial. Narrow the request or raise --max-turns; retrying unchanged will stop at the same place."
  },
  cancelled: {
    code: "cancelled_output",
    retryable: true,
    guidance: "The Grok run was cancelled before it finished, so this output is incomplete. Re-run it if you still need the answer."
  },
  canceled: {
    code: "cancelled_output",
    retryable: true,
    guidance: "The Grok run was cancelled before it finished, so this output is incomplete. Re-run it if you still need the answer."
  }
};

// `--expect-json` asked for a machine-readable answer and got prose. (SPEC GC1)
const STRUCTURED_OUTPUT_MISSING = {
  code: "structured_output_missing",
  retryable: true,
  guidance:
    "Grok answered, but not with the machine-readable object --expect-json requires. Re-run with --json-schema <file|inline> so the contract is explicit, or read `finalText` instead of `structuredOutput`."
};

const EMPTY_OUTPUT = {
  code: "empty_output",
  retryable: true,
  guidance:
    "Grok exited cleanly but produced no final answer. This is the documented empty-response case (README, Known limitations, most often on the first resume after /grok:transfer): retry once before treating it as a real failure."
};

const WORKER_ERROR_GUIDANCE =
  "The Grok run failed without a recognised cause. Check the stderr below, then /grok:setup if the CLI itself looks wrong.";

const TIMEOUT_RESULT = {
  code: "timeout",
  retryable: true,
  guidance:
    "The Grok provider exceeded its hard budget. Submit with companion `--background` for a persistent job, choose a larger `--kill-after-ms` when justified, and poll /grok:status <id>."
};

export function classifyFailure({
  exitCode = null,
  spawnError = null,
  stderrTail = "",
  parsedError = null,
  durationMs = null,
  stopReason = null,
  emptyOutput = false,
  structuredOutputMissing = false,
  timedOut = false
} = {}) {
  const evidence = [spawnError ?? "", parsedError ?? "", stderrTail ?? ""].join("\n");

  // The runtime's own deadline fired: the process-level evidence is a SIGTERM
  // we sent, so it is known rather than guessed. (SPEC G4)
  if (timedOut) {
    return { ...TIMEOUT_RESULT };
  }

  if (spawnError) {
    if (TIMEOUT_PATTERN.test(spawnError)) {
      return { ...TIMEOUT_RESULT };
    }
    const remote = PATTERNS.find((pattern) => pattern.test.test(evidence));
    if (remote) {
      return { code: remote.code, retryable: remote.retryable, guidance: remote.guidance };
    }
    return {
      code: "worker_error",
      retryable: false,
      guidance:
        "The `grok` process could not be started. Check that the Grok CLI is installed and on PATH, then run /grok:setup."
    };
  }

  const matched = PATTERNS.find((pattern) => pattern.test.test(evidence));
  if (matched) {
    return { code: matched.code, retryable: matched.retryable, guidance: matched.guidance };
  }

  if (TIMEOUT_PATTERN.test(evidence)) {
    return { ...TIMEOUT_RESULT };
  }

  const byStopReason = STOP_REASON_CODES[String(stopReason ?? "").toLowerCase()];
  if (byStopReason) {
    return { ...byStopReason };
  }

  if (emptyOutput) {
    return { ...EMPTY_OUTPUT };
  }

  if (structuredOutputMissing) {
    return { ...STRUCTURED_OUTPUT_MISSING };
  }

  return {
    code: "worker_error",
    retryable: false,
    guidance: `${WORKER_ERROR_GUIDANCE}${
      Number.isFinite(durationMs) && durationMs < 1000 && exitCode !== 0
        ? " It failed in under a second, which usually means the CLI rejected the invocation rather than the request."
        : ""
    }`
  };
}

// Stop reasons that mean the answer is not a finished answer. A blacklist, not
// a whitelist: requiring `end_turn` would turn every stop reason grok adds in
// future into a false failure. (SPEC G6)
export const KNOWN_BAD_STOP_REASONS = new Set(Object.keys(STOP_REASON_CODES));

export function isBadStopReason(stopReason) {
  return KNOWN_BAD_STOP_REASONS.has(String(stopReason ?? "").toLowerCase());
}

// Known failure codes, for callers that want to branch on them.
export const FAILURE_CODES = [
  // Raised before any run: `--model` did not match the cached model list.
  "unknown_model",
  // `transfer` imported the transcript, but Grok does not list the session yet.
  "import_not_yet_readable",
  "quota_exhausted",
  "auth_required",
  "rate_limited",
  "unsupported_cli_flag",
  "max_turns_reached",
  "cancelled_output",
  "empty_output",
  "structured_output_missing",
  "timeout",
  "network_error",
  "worker_error"
];
