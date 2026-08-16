import fs from "node:fs";
import path from "node:path";

// Orchestrators hard-coded `.../grok/0.1.0/scripts/grok-companion.mjs` while
// 0.1.1 was installed, then fell back to `find | head -1`; one such call pinned
// itself to an old copy for three and a half hours. The runtime cannot stop a
// caller from writing a versioned path, but it can always say which copy
// answered, where its state went, and whether a newer one is installed.
// (SPEC 补充 3 / X5)

export function readPluginVersion(rootDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, ".claude-plugin", "plugin.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

// Numeric-segment comparison, prerelease suffixes ignored: enough to answer
// "is one of my siblings newer than me?" for `<name>/<version>` cache layouts.
export function compareVersions(left, right) {
  const parse = (value) =>
    String(value ?? "")
      .split(/[.+-]/)
      .map((part) => Number(part))
      .map((part) => (Number.isFinite(part) ? part : 0));
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) {
      return diff > 0 ? 1 : -1;
    }
  }
  return 0;
}

// Only fires for an installed copy, i.e. one whose own directory name is a
// version among sibling version directories. A checkout never warns.
export function findNewerInstalledVersion(rootDir) {
  const own = path.basename(rootDir);
  if (!/^\d+\.\d+/.test(own)) {
    return null;
  }
  let siblings;
  try {
    siblings = fs.readdirSync(path.dirname(rootDir), { withFileTypes: true });
  } catch {
    return null;
  }
  let newest = null;
  for (const entry of siblings) {
    if (!entry.isDirectory() || !/^\d+\.\d+/.test(entry.name) || entry.name === own) {
      continue;
    }
    if (compareVersions(entry.name, own) > 0 && (!newest || compareVersions(entry.name, newest) > 0)) {
      newest = entry.name;
    }
  }
  if (!newest) {
    return null;
  }
  return { current: own, newer: newest, path: path.join(path.dirname(rootDir), newest) };
}
