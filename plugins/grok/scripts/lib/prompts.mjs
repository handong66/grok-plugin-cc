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

export function interpolateTemplate(template, values) {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key] ?? "") : match
  );
}
