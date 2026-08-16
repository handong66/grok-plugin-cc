# Changelog

All notable changes to the Grok Claude Code plugin are recorded here.

## Unreleased → 0.2.0

### Added
- Test suite ported from the sibling `opencode-plugin-cc` repository: a root
  `package.json` with `npm test`, a fake Grok CLI fixture that reproduces the
  grok 1.0.3 command surface (including its `unsupported tool prefix` rejection),
  and unit/end-to-end coverage for `args`, `state`, `render`, `grokcli` and the
  `grok-companion` runtime. (SPEC 补充 1)
