export const SESSION_ID_ENV = "GROK_COMPANION_SESSION_ID";
export const TRANSCRIPT_PATH_ENV = "GROK_COMPANION_TRANSCRIPT_PATH";
// Namespaced snapshot of this plugin's data dir. CLAUDE_PLUGIN_DATA is only
// reliable inside our own hook processes; in the shared session env file any
// plugin that exports it last wins (the Codex plugin does exactly that), so
// commands must read the namespaced variable instead.
export const DATA_DIR_ENV = "GROK_COMPANION_DATA_DIR";
export const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
// Absolute path to this session's grok-companion.mjs, exported by the
// SessionStart hook so no prompt has to guess (or hard-code) a versioned cache
// path. (SPEC X5 / 补充 3)
export const COMPANION_BIN_ENV = "GROK_COMPANION_BIN";
// Escape hatch for the diagnosis case the 2026-07-21 dead end needed: point the
// runtime at one exact job store (also settable with `--state-dir <path>`).
// Unlike DATA_DIR_ENV this is not a root — it *is* the workspace store.
export const STATE_DIR_ENV = "GROK_COMPANION_STATE_DIR";
// Hard provider deadline for one Grok run, in milliseconds (the
// `--kill-after-ms` budget; legacy `--timeout-ms` maps here for one release).
export const RUN_TIMEOUT_ENV = "GROK_COMPANION_RUN_TIMEOUT_MS";
