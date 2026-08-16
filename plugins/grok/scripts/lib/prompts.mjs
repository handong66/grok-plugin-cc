import fs from "node:fs";
import path from "node:path";

export function loadPromptTemplate(rootDir, name) {
  const file = path.join(rootDir, "prompts", `${name}.md`);
  return fs.readFileSync(file, "utf8");
}

// SPEC X1: repository bootstrap files tell every agent to load an interactive
// persona skill first, and headless Grok obeys — 57 of 128 recorded runs on the
// sibling runtime opened by reading a PUA/Superpowers SKILL.md, which feeds the
// two largest failure classes (turn-limit exhaustion and timeouts). The
// preamble travels as `grok --rules` so the caller's prompt stays byte for
// byte identical.
export function loadHeadlessPreamble(rootDir) {
  try {
    return loadPromptTemplate(rootDir, "headless-preamble").trim();
  } catch {
    return "";
  }
}

// SPEC GC3: read-only means `--deny` on the edit tools and no `--always-approve`,
// so headless Grok has every shell call auto-rejected — including read-only
// `git`. Recorded consequence: asked to re-check a specific commit, Grok noted
// that git was refused and reviewed the working tree instead, then gave a
// verdict anyway. Saying so up front is what turns that into a stated gap.
export function loadReadOnlyPreamble(rootDir) {
  try {
    return loadPromptTemplate(rootDir, "readonly-preamble").trim();
  } catch {
    return "";
  }
}

export function interpolateTemplate(template, values) {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key] ?? "") : match
  );
}
