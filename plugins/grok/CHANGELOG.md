# Changelog

All notable changes to the Grok Claude Code plugin are recorded here.

## Unreleased → 0.2.0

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
