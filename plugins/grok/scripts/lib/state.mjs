import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isProcessAlive } from "./process.mjs";
import { DATA_DIR_ENV, STATE_DIR_ENV } from "./session-env.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
// Stable per-user location. Neither CLAUDE_PLUGIN_DATA (which holds whichever
// plugin exported it last in a shared Bash context) nor os.tmpdir() may decide
// where a user's job history lives. Resolved lazily so it tracks HOME.
function fallbackStateRoot() {
  return path.join(os.homedir(), ".local", "state", "grok-plugin-cc", "state");
}
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);
export const STATE_OWNER = "grok-plugin-cc";
export const JOB_ID_NAMESPACE = "grok";

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    owner: STATE_OWNER,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

// Root of every workspace store, plus the machine-wide CLI probe caches. It
// deliberately takes no cwd: probe results are properties of the installed CLI,
// not of the checkout the caller happens to be in.
export function resolveStateRoot() {
  // Only our own namespaced variable (exported by the SessionStart hook) may
  // move the store; everything else falls back to the stable per-user path.
  const pluginDataDir = process.env[DATA_DIR_ENV];
  return pluginDataDir ? path.join(pluginDataDir, "state") : fallbackStateRoot();
}

// Machine-wide scratch/cache files (probe results, the self-test prompt) live
// next to each other at the state root, not inside a workspace store.
export function resolveCacheFile(name) {
  const root = resolveStateRoot();
  fs.mkdirSync(root, { recursive: true });
  return path.join(root, name);
}

export function readCacheFile(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(resolveStateRoot(), name), "utf8"));
  } catch {
    return null;
  }
}

// Best effort by design: a probe cache must never be able to fail a run.
export function writeCacheFile(name, payload) {
  try {
    const root = resolveStateRoot();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, name), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

// A short-lived, machine-wide "do not bother" marker for the two failures that
// are certain to repeat until a human acts: an exhausted balance and refused
// credentials. The recorded 402 was followed by the orchestrator dispatching
// more work to the same dead seat. It lives beside the probe caches because it
// is a property of the account, not of a checkout. (SPEC GC5)
const COOLDOWN_FILE = "failure-cooldown.json";
export const COOLDOWN_TTL_MS = 15 * 60 * 1000;
export const COOLDOWN_CODES = new Set(["quota_exhausted", "auth_required"]);

export function recordFailureCooldown(failure, { now = Date.now(), ttlMs = COOLDOWN_TTL_MS } = {}) {
  if (!failure || failure.retryable || !COOLDOWN_CODES.has(failure.code)) {
    return null;
  }
  const marker = {
    code: failure.code,
    guidance: failure.guidance ?? null,
    at: new Date(now).toISOString(),
    expiresAt: now + ttlMs
  };
  writeCacheFile(COOLDOWN_FILE, marker);
  return marker;
}

export function readFailureCooldown({ now = Date.now() } = {}) {
  const marker = readCacheFile(COOLDOWN_FILE);
  if (!marker || !Number.isFinite(marker.expiresAt) || marker.expiresAt <= now) {
    return null;
  }
  return marker;
}

// Anything that proves the account works again clears it: a successful run and
// an explicit /grok:setup re-check.
export function clearFailureCooldown() {
  try {
    fs.rmSync(path.join(resolveStateRoot(), COOLDOWN_FILE), { force: true });
    return true;
  } catch {
    return false;
  }
}

// `--state-dir` exports STATE_DIR_ENV so child processes inherit the pin, which
// means the environment alone can no longer say which of the two the caller
// actually used. Diagnostics that name the wrong knob send people to fix a
// variable they never set, so the flag records itself here. (SPEC G7)
let pinnedStateDirSource = null;

export function pinStateDir(dir, source = "--state-dir") {
  process.env[STATE_DIR_ENV] = dir;
  pinnedStateDirSource = source;
}

// Which mechanism decided the store in play, in the order resolveStateDir
// consults them, plus how to undo it.
export function describeStateSelection() {
  const pinned = process.env[STATE_DIR_ENV];
  if (pinned) {
    const mechanism = pinnedStateDirSource ?? STATE_DIR_ENV;
    return {
      mechanism,
      isFlag: Boolean(pinnedStateDirSource),
      kind: "store",
      value: path.resolve(pinned),
      undo: pinnedStateDirSource ? `Drop ${mechanism}` : `Unset ${mechanism}`
    };
  }
  const dataDir = process.env[DATA_DIR_ENV];
  if (dataDir) {
    return {
      mechanism: DATA_DIR_ENV,
      isFlag: false,
      kind: "root",
      value: path.join(dataDir, "state"),
      undo: `Unset or fix ${DATA_DIR_ENV}`
    };
  }
  return {
    mechanism: "the default per-user store root",
    isFlag: false,
    kind: "root",
    value: fallbackStateRoot(),
    undo: null
  };
}

export function resolveStateDir(cwd, { ignorePin = false, ignoreDataDir = false } = {}) {
  // An explicit store wins over any derivation: this is the escape hatch for
  // "the job is somewhere else and I know where" (SPEC G7). It names the
  // workspace store itself, not a root, so no slug is appended.
  const pinned = ignorePin ? null : process.env[STATE_DIR_ENV];
  if (pinned) {
    return path.resolve(pinned);
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const root = ignoreDataDir ? fallbackStateRoot() : resolveStateRoot();
  return path.join(root, `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
  try {
    fs.chmodSync(resolveStateDir(cwd), 0o700);
    fs.chmodSync(resolveJobsDir(cwd), 0o700);
  } catch {}
}

// --- Which stores are ours ---------------------------------------------------
// The owner field only arrived in 0.2.0, so most stores on a machine that has
// been running this family of companions do not carry one: 40 of 51 real stores
// here, including every workspace store under codex-inline and opencode-inline.
// "No owner" therefore cannot mean "ours" — adopting one rebrands it, drops the
// top-level keys we do not know, fails its running jobs and, past MAX_JOBS,
// deletes another plugin's payload/prompt/log files. Location is the only
// evidence left: an ownerless store is ours when it sits under a root this
// plugin writes to.
function isPathUnder(child, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function ownedStateRoots() {
  return [...new Set([resolveStateRoot(), fallbackStateRoot()].map((root) => path.resolve(root)))];
}

export function isOwnedStorePath(storeDir) {
  return ownedStateRoots().some((root) => isPathUnder(storeDir, root));
}

// The single definition of "this runtime may read and write that store". Used
// both by loadState and by the not-found hint, so the hint can never send a
// caller at a store the next command would refuse.
export function isAdoptableStore(storeDir, owner) {
  const declared = typeof owner === "string" && owner.trim() ? owner.trim() : null;
  if (declared) {
    return declared === STATE_OWNER;
  }
  return isOwnedStorePath(storeDir);
}

// `<...>/.claude/plugins/data/<plugin>/state/<store>` and
// `<...>/.local/state/<plugin>/state/<store>` both name the plugin one level
// above the `state` directory. Naming it turns "unclaimed store" into "ask the
// opencode companion".
export function describeStorePlugin(storeDir) {
  const parts = path.resolve(storeDir).split(path.sep).filter(Boolean);
  const stateIndex = parts.lastIndexOf("state");
  return stateIndex > 0 ? parts[stateIndex - 1] : null;
}

// The data dir that would make `<...>/state/<store>` one of our own roots, i.e.
// what DATA_DIR_ENV expects (resolveStateRoot appends `state` to it).
function storeDataRoot(storeDir) {
  const resolved = path.resolve(storeDir);
  const parts = resolved.split(path.sep).filter(Boolean);
  const stateIndex = parts.lastIndexOf("state");
  return stateIndex > 0 ? path.sep + parts.slice(0, stateIndex).join(path.sep) : null;
}

// The location rule has one honest casualty: this plugin's own pre-0.2.0 store,
// read from a shell where the SessionStart hook never exported the data dir,
// sits outside our roots and is refused like anybody else's. The rule stays —
// nothing on disk says whose an ownerless store is — but a caller who *does*
// know needs to be told how to claim it, rather than left at "point it at a
// grok-plugin-cc store". Both routes are deliberate acts, which is the point.
export function describeOwnerlessRecovery(storeDir) {
  const dataRoot = storeDataRoot(storeDir);
  return `If you know that store is this plugin's own from before the owner field existed, claim it deliberately: add \`"owner": "${STATE_OWNER}"\` to its state.json${
    dataRoot ? `, or re-run with ${DATA_DIR_ENV}=${dataRoot} so it sits under this runtime's own store root` : ""
  }.`;
}

// Typed so every user-facing command can turn it into a diagnostic instead of
// letting it reach the top-level handler as a Node stack trace: pointing
// `--state-dir` at a sibling plugin's store is the *expected* next move after
// `No job found` says "check that companion instead". (SPEC G7)
export const FOREIGN_STORE_CODE = "foreign_state_store";

export class ForeignStateStoreError extends Error {
  constructor({ stateFile, owner, cwd }) {
    const plugin = describeStorePlugin(path.dirname(stateFile));
    super(
      owner
        ? `Refusing to use ${stateFile}: it belongs to ${owner}, not ${STATE_OWNER}.`
        : `Refusing to use ${stateFile}: it carries no owner field and does not sit under a ${STATE_OWNER} store root, so it is unclaimed${plugin ? ` (it sits under ${plugin})` : ""}.`
    );
    this.name = "ForeignStateStoreError";
    this.code = FOREIGN_STORE_CODE;
    this.stateFile = stateFile;
    this.foreignOwner = owner ?? null;
    this.storePlugin = plugin;
    const selection = describeStateSelection();
    this.selection = selection;
    // Name the mechanism that actually chose this store, and say what the
    // caller gets back by undoing it.
    const chose =
      selection.kind === "store"
        ? `That store was selected by ${selection.mechanism} (${selection.value}).`
        : `That store was derived from ${selection.mechanism} (store root ${selection.value}).`;
    const withoutIt =
      selection.kind === "store"
        ? resolveStateDir(cwd, { ignorePin: true })
        : resolveStateDir(cwd, { ignorePin: true, ignoreDataDir: true });
    const next = selection.undo
      ? `Next: ${selection.undo} to use ${withoutIt} again, or point it at a ${STATE_OWNER} store.`
      : `Next: move ${path.dirname(stateFile)} aside, or pass --state-dir <path> to name a ${STATE_OWNER} store.`;
    this.guidance = [
      chose,
      next,
      owner
        ? `Jobs owned by ${owner} are that plugin's companion to answer.`
        : `An unclaimed store predates the owner field, so it may be any companion's${plugin ? ` — ${plugin} wrote the directory it sits in` : ""}. Writing to it would stamp it as ${STATE_OWNER}, drop the top-level keys this runtime does not know, close out its running jobs and delete job files past the ${MAX_JOBS}-job cap.`,
      ...(owner ? [] : [describeOwnerlessRecovery(path.dirname(stateFile))])
    ];
  }
}

// A store that exists but cannot be parsed is *not* an empty store. Reading one
// as `defaultState()` is what turned a torn write into data loss: saveState then
// believes every job the other process holds was evicted and unlinks its
// payload, prompt and log before writing a one-job document. Background jobs,
// `status --wait`, the Stop and SessionStart hooks and reconcileOrphanJobs all
// write, so two processes in one store is ordinary now. (external review X4)
export const UNREADABLE_STORE_CODE = "unreadable_state_store";
const STATE_READ_ATTEMPTS = 4;
const STATE_READ_RETRY_MS = 30;

export class UnreadableStateStoreError extends Error {
  constructor({ stateFile, cause = null }) {
    super(`Could not read ${stateFile}: it exists but is not valid JSON (${cause?.message ?? "unknown reason"}).`);
    this.name = "UnreadableStateStoreError";
    this.code = UNREADABLE_STORE_CODE;
    this.stateFile = stateFile;
    this.cause = cause;
    this.guidance = [
      "This runtime refuses to treat an unreadable store as an empty one: doing so would delete the job files it cannot see.",
      `Next: if another grok-companion process is writing right now, retry in a moment; otherwise move ${stateFile} aside (the job payloads in ${path.join(path.dirname(stateFile), JOBS_DIR_NAME)} are left untouched) and re-run.`
    ];
  }
}

// Retried rather than failed on sight: the window an unlucky reader lands in is
// milliseconds wide, and a torn read is far more likely than a corrupt file.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  let parsed = null;
  let readError = null;
  for (let attempt = 0; attempt < STATE_READ_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      sleepSync(STATE_READ_RETRY_MS);
    }
    let raw;
    try {
      raw = fs.readFileSync(stateFile, "utf8");
    } catch (error) {
      // Genuinely gone (the store was removed) is an empty store; anything else
      // is a read that failed and gets another attempt.
      if (error?.code === "ENOENT") {
        return defaultState();
      }
      readError = error;
      continue;
    }
    try {
      parsed = JSON.parse(raw);
      break;
    } catch (error) {
      readError = error;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UnreadableStateStoreError({ stateFile, cause: readError });
  }

  // A store written by another plugin must never be read as ours, let alone
  // pruned by our MAX_JOBS rule. A store predating the owner field is only ours
  // when it sits under a root this plugin writes to; anywhere else "no owner"
  // means "owner unknown", and adopting it is what rebrands and prunes a sibling
  // companion's store in silence.
  const declaredOwner = typeof parsed.owner === "string" && parsed.owner.trim() ? parsed.owner.trim() : null;
  if (!isAdoptableStore(path.dirname(stateFile), declaredOwner)) {
    throw new ForeignStateStoreError({ stateFile, owner: declaredOwner, cwd });
  }

  return {
    ...defaultState(),
    ...parsed,
    owner: STATE_OWNER,
    config: {
      ...defaultState().config,
      ...(parsed.config ?? {})
    },
    jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
  };
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);
}

// Every write of a document another process may be reading goes through a temp
// file in the same directory and one rename. `fs.writeFileSync` truncates first,
// so a reader that landed in that window saw an empty or half-written document.
// (external review X4)
function writeFileAtomic(filePath, contents, { mode } = {}) {
  const tmpFile = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpFile, contents, { encoding: "utf8", ...(mode ? { mode } : {}) });
    fs.renameSync(tmpFile, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // Nothing better to do: the original file is still intact either way.
    }
    throw error;
  }
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

// One-byte marker beside the store so the Stop hook can answer "is the gate
// on?" with a single existsSync, instead of parsing the whole store. The gate
// has never been enabled in 25 recorded workspaces, and that path ran 1,041
// times in two months. (SPEC X6)
const GATE_MARKER_NAME = "gate-enabled";

// `true` / `false` when the marker is there, `null` when it is not — a store
// written before the marker existed must fall back to the config rather than
// silently losing an enabled gate.
export function readStopGateMarker(cwd) {
  try {
    return fs.readFileSync(path.join(resolveStateDir(cwd), GATE_MARKER_NAME), "utf8").trim() === "1";
  } catch {
    return null;
  }
}

function syncGateMarker(cwd, enabled) {
  try {
    fs.writeFileSync(path.join(resolveStateDir(cwd), GATE_MARKER_NAME), enabled ? "1" : "0", "utf8");
  } catch {
    // The marker is an optimisation; the config in state.json stays the truth.
  }
}

export function saveState(cwd, state) {
  const previous = loadState(cwd);
  const previousJobs = previous.jobs;
  ensureStateDir(cwd);
  // Merge the document on disk instead of replacing it. Every process does an
  // unlocked load-modify-save, so what this one holds is a snapshot from before
  // another process's write; replacing it dropped that job from the index and
  // then deleted its payload, prompt and log as "evicted" below. Nothing in
  // this runtime removes a job on purpose — the MAX_JOBS prune is the only
  // removal — so an id on disk that is missing here is always somebody else's
  // newer write. (external review X4)
  const mergedJobs = [...(state.jobs ?? [])];
  const known = new Set(mergedJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (!known.has(job.id)) {
      mergedJobs.push(job);
      known.add(job.id);
    }
  }
  const nextJobs = pruneJobs(mergedJobs);
  const nextState = {
    version: STATE_VERSION,
    owner: STATE_OWNER,
    config: {
      ...defaultState().config,
      // Same argument for the config: a concurrently written key (the stop
      // gate's inconclusive streak, say) must not be undone by a stale copy.
      ...(previous.config ?? {}),
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  const evicted = [];
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeFileIfExists(resolveJobFile(cwd, job.id));
    removeFileIfExists(resolveJobPromptFile(cwd, job.id));
    removeFileIfExists(resolveJobInputFile(cwd, job.id));
    removeFileIfExists(job.logFile);
    evicted.push(job.id);
  }
  // Deleting a job's payload, prompt and log in silence is how a job that
  // "existed yesterday" becomes unexplainable. Say it on stderr, which never
  // pollutes a --json envelope. (SPEC G7)
  if (evicted.length > 0) {
    process.stderr.write(
      `grok-companion: pruned ${evicted.length} job${evicted.length === 1 ? "" : "s"} past the ${MAX_JOBS}-job cap: ${evicted.join(", ")}\n`
    );
  }

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  syncGateMarker(cwd, Boolean(nextState.config.stopReviewGate));
  return nextState;
}

export function updateState(cwd, mutate) {
  const state = loadState(cwd);
  mutate(state);
  return saveState(cwd, state);
}

// Ids carry the runtime namespace so a grok id fed to another companion (or the
// reverse) is recognisable instead of just "not found".
export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${JOB_ID_NAMESPACE}-${prefix}-${Date.now().toString(36)}-${random}`;
}

export function isForeignJobId(jobId) {
  return !String(jobId ?? "").startsWith(`${JOB_ID_NAMESPACE}-`);
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    const existing = state.jobs[existingIndex];
    const patch = { ...jobPatch };
    if (TERMINAL_JOB_STATUSES.has(existing.status) && patch.status && patch.status !== existing.status) {
      delete patch.status;
    }
    state.jobs[existingIndex] = {
      ...existing,
      ...patch,
      updatedAt: timestamp
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function findJob(cwd, jobId) {
  return listJobs(cwd).find((job) => job.id === jobId) ?? null;
}

// --- Sibling-store lookup (SPEC G7 item 1) -----------------------------------
// "No job found" is only a dead end when nobody says where the job *is*. The
// 2026-07-21 incident searched an empty store while the job sat on disk in
// another one, so a miss also scans the roots a companion (ours, or a sibling
// plugin's) could have written to and reports the store that has the id.

const MAX_SCANNED_STORES = 200;
// Job ids are generated from [a-z0-9-]; anything else is a caller's typo and
// must never be joined onto a path.
const SAFE_JOB_ID = /^[A-Za-z0-9._-]+$/;

function listDirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function candidateStateRoots() {
  const home = os.homedir();
  const roots = [resolveStateRoot(), fallbackStateRoot()];
  // `<plugin data>/state` for every installed plugin, and `<xdg state>/state`
  // for every plugin using the per-user fallback — the two shapes this family
  // of companions writes.
  for (const parent of [path.join(home, ".claude", "plugins", "data"), path.join(home, ".local", "state")]) {
    for (const entry of listDirSafe(parent)) {
      if (entry.isDirectory()) {
        roots.push(path.join(parent, entry.name, "state"));
      }
    }
  }
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

// Read-only, best effort, and deliberately not owner-checked: the whole point
// is to find a job that lives in somebody else's store. Only ids, status and
// paths are read out — never prompts or answers.
function lookUpJobInStore(storeDir, jobId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(storeDir, STATE_FILE_NAME), "utf8"));
    const job = Array.isArray(parsed.jobs) ? parsed.jobs.find((entry) => entry?.id === jobId) : null;
    if (job) {
      return {
        store: storeDir,
        owner: typeof parsed.owner === "string" ? parsed.owner : null,
        status: job.status ?? null,
        updatedAt: job.endedAt ?? job.updatedAt ?? null,
        payloadOnly: false
      };
    }
  } catch {
    // Not a store, unreadable, or written by something else entirely.
  }
  try {
    if (fs.existsSync(path.join(storeDir, JOBS_DIR_NAME, `${jobId}.json`))) {
      return { store: storeDir, owner: null, status: null, updatedAt: null, payloadOnly: true };
    }
  } catch {
    // Same.
  }
  return null;
}

export function findJobInOtherStores(jobId, { exclude = [], maxStores = MAX_SCANNED_STORES } = {}) {
  const result = { found: [], scanned: 0, truncated: false };
  if (!jobId || !SAFE_JOB_ID.test(jobId)) {
    return result;
  }
  const skip = new Set(exclude.filter(Boolean).map((dir) => path.resolve(dir)));
  for (const root of candidateStateRoots()) {
    for (const entry of listDirSafe(root)) {
      if (!entry.isDirectory()) {
        continue;
      }
      const store = path.join(root, entry.name);
      if (skip.has(store)) {
        continue;
      }
      if (result.scanned >= maxStores) {
        result.truncated = true;
        return result;
      }
      result.scanned += 1;
      skip.add(store);
      const hit = lookUpJobInStore(store, jobId);
      if (hit) {
        result.found.push(hit);
      }
    }
  }
  return result;
}

// A worker that is killed (the 120s Bash wall, a reboot, `kill -9`) leaves its
// job record saying `running` for ever: the child is spawned detached, so
// nothing else ever writes that record. Any reader of the store closes those
// out. Deliberately narrow: only records that reached the point of having a
// pid, whose pid is gone, and which have not been touched for a grace period,
// so a run finishing in another process is never stolen from under it.
// (SPEC G4)
const ORPHAN_GRACE_MS = 15_000;
export const ORPHAN_SUMMARY = "failed: worker_error (worker died, orphaned run)";

export function reconcileOrphanJobs(cwd, { graceMs = ORPHAN_GRACE_MS, now = Date.now() } = {}) {
  let jobs;
  try {
    jobs = listJobs(cwd);
  } catch {
    // A store we may not read (another plugin's) must not break the caller.
    return [];
  }
  const orphans = jobs.filter((job) => {
    if (job.status !== "running" && job.status !== "queued") {
      return false;
    }
    const ownerPid = Number(job.workerPid ?? job.childPid);
    if (!Number.isFinite(ownerPid) || isProcessAlive(ownerPid)) {
      return false;
    }
    const touchedAt = Date.parse(job.updatedAt ?? job.createdAt ?? "");
    return !Number.isFinite(touchedAt) || now - touchedAt > graceMs;
  });
  for (const job of orphans) {
    upsertJob(cwd, {
      id: job.id,
      status: "failed",
      failureCode: "worker_error",
      retryable: false,
      endedAt: new Date(now).toISOString(),
      summary: ORPHAN_SUMMARY
    });
  }
  return orphans.map((job) => job.id);
}

// The one definition of "the thread `--resume-last` would continue".
//
// `task --resume-last` used to take the newest job with any session id at all,
// while the candidate helper the rescue command shows the user required a
// completed task from this session — so the user could approve one thread and
// get another. Age is advisory by default (a 33-day-old thread is still offered,
// with its age and preview, so the caller can say so); it only disqualifies a
// candidate when `resumeMaxAgeMs` is configured. (SPEC G8)
export function resolveResumeCandidate(cwd, { sessionId = null, maxAgeMs, now = Date.now() } = {}) {
  const configured = maxAgeMs === undefined ? getConfig(cwd).resumeMaxAgeMs : maxAgeMs;
  const limit = Number(configured) > 0 ? Number(configured) : null;
  // Status filter is defence in depth: after the completion rules tightened, a
  // turn-limited or empty run can hold a session id and a non-completed status.
  const candidates = listJobs(cwd).filter(
    (job) => job.kind === "task" && job.status === "completed" && job.grokSessionId
  );
  const job =
    (sessionId ? candidates.find((candidate) => candidate.sessionId === sessionId) : null) ??
    candidates[0] ??
    null;
  if (!job) {
    return null;
  }
  const endedAt = job.endedAt ?? job.updatedAt ?? null;
  const endedAtMs = Date.parse(endedAt ?? "");
  const ageMs = Number.isFinite(endedAtMs) ? Math.max(0, now - endedAtMs) : null;
  return {
    job,
    jobId: job.id,
    grokSessionId: job.grokSessionId,
    endedAt,
    ageMs,
    promptPreview: job.promptPreview ?? null,
    fromCurrentSession: Boolean(sessionId) && job.sessionId === sessionId,
    stale: limit != null && ageMs != null && ageMs > limit,
    maxAgeMs: limit
  };
}

// The three ways a run can end with a live Grok thread behind it and still not
// count as completed. Under 0.1.1 all three were recorded as `completed`, so
// they were what `--resume-last` continued; the completion rules that made them
// failures (SPEC G6) also made `--resume-last` walk past the thread the user was
// last working in, in silence, and pick up an older one. Keeping the status
// filter is deliberate (SPEC G8 子项更正) — announcing the skip is not the same
// as resuming it. (external review X9)
const SKIPPED_RESUME_FAILURE_CODES = new Set([
  "max_turns_reached",
  "empty_output",
  "cancelled_output"
]);

// Session-bearing task runs newer than `beforeJobId` (all of them when nothing
// was chosen) that `resolveResumeCandidate` passed over for that reason.
export function listSkippedResumeCandidates(cwd, { beforeJobId = null, now = Date.now() } = {}) {
  const jobs = listJobs(cwd);
  const chosenIndex = beforeJobId ? jobs.findIndex((job) => job.id === beforeJobId) : -1;
  const newer = jobs.slice(0, chosenIndex === -1 ? jobs.length : chosenIndex);
  return newer
    .filter(
      (job) =>
        job.kind === "task" &&
        job.grokSessionId &&
        job.status !== "completed" &&
        SKIPPED_RESUME_FAILURE_CODES.has(job.failureCode)
    )
    .map((job) => {
      const endedAt = job.endedAt ?? job.updatedAt ?? null;
      const endedAtMs = Date.parse(endedAt ?? "");
      return {
        jobId: job.id,
        failureCode: job.failureCode,
        grokSessionId: job.grokSessionId,
        endedAt,
        ageMs: Number.isFinite(endedAtMs) ? Math.max(0, now - endedAtMs) : null
      };
    });
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  // Same reason as the store itself: `status --wait` polls this file while the
  // worker writes it, and a truncated read there reads as "no result yet".
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`);
  return jobFile;
}

export function readJobFile(cwd, jobId) {
  const jobFile = resolveJobFile(cwd, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(jobFile, "utf8"));
  } catch {
    return null;
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}

// The prompt is handed to grok as a file (SPEC G2) rather than as an argv
// element, so it lives next to the payload and is pruned with it.
export function resolveJobPromptFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.prompt.md`);
}

export function resolveJobInputFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.input.json`);
}

export function writeJobInputFile(cwd, jobId, payload) {
  const file = resolveJobInputFile(cwd, jobId);
  writeFileAtomic(file, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return file;
}

export function claimJobInputFile(cwd, jobId) {
  const file = resolveJobInputFile(cwd, jobId);
  const claimed = `${file}.claimed-${process.pid}`;
  fs.renameSync(file, claimed);
  try {
    return JSON.parse(fs.readFileSync(claimed, "utf8"));
  } finally {
    removeFileIfExists(claimed);
  }
}
