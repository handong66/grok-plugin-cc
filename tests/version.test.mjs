// SPEC X8 / 补充 5: the sibling Codex plugins ship manifests like
// `0.2.1+codex.20260711160539`, a local cachebuster that never equals their
// package.json, and their release evidence lives only in one transcript. This
// repository keeps its three version declarations equal, plain, and matched by
// a CHANGELOG entry.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "./helpers.mjs";

const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relative), "utf8"));

const packageJson = readJson("package.json");
const pluginJson = readJson("plugins/grok/.claude-plugin/plugin.json");
const marketplaceJson = readJson(".claude-plugin/marketplace.json");

test("every manifest declares the same version", () => {
  assert.equal(pluginJson.version, packageJson.version, "plugin.json vs package.json");
  assert.equal(marketplaceJson.metadata.version, packageJson.version, "marketplace metadata");
  for (const entry of marketplaceJson.plugins) {
    assert.equal(entry.version, packageJson.version, `marketplace entry ${entry.name}`);
  }
});

test("the version is plain semver, with no local cachebuster", () => {
  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/, packageJson.version);
});

test("the CHANGELOG documents the version being shipped", () => {
  const changelog = fs.readFileSync(path.join(REPO_ROOT, "plugins", "grok", "CHANGELOG.md"), "utf8");
  const heading = changelog.split(/\r?\n/).find((line) => line.startsWith("## "));
  assert.ok(heading?.includes(packageJson.version), `first CHANGELOG heading was: ${heading}`);
});
