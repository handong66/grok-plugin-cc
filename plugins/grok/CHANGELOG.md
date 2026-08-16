# Changelog

All notable changes to the Grok Claude Code plugin are recorded here.

## Unreleased → 0.2.0

### Changed
- Grok availability is now a three-state probe (`auth: yes | no | unknown`)
  instead of a boolean. Only a failed probe carrying an unambiguous credential
  marker counts as signed out; timeouts, spawn failures and unrecognised
  wording are `unknown` and the run proceeds with a warning attached to the job
  and to `--json` output. The probe result is cached per CLI version for 10
  minutes, so a 30s blocking network round trip no longer sits in front of every
  task and review; its timeout dropped to 8s. `setup` always re-probes.
  `setup --json` gains `auth` and `models`, keeps `authenticated` as
  `auth === "yes"`, and now reports `ok: true` for an inconclusive probe with
  guidance explaining it. (SPEC G3)

### Fixed
- Read-only runs no longer send `--deny NotebookEdit`. grok 1.0.3 rejects that
  rule with `unsupported tool prefix`, so the `task` default, `/grok:review`,
  `/grok:adversarial-review` and the stop-time review gate failed instantly on
  every invocation. (SPEC G1-A)

### Added
- Test suite ported from the sibling `opencode-plugin-cc` repository: a root
  `package.json` with `npm test`, a fake Grok CLI fixture that reproduces the
  grok 1.0.3 command surface (including its `unsupported tool prefix` rejection),
  and unit/end-to-end coverage for `args`, `state`, `render`, `grokcli` and the
  `grok-companion` runtime. (SPEC 补充 1)
