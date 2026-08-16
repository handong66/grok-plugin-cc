// Separates Grok's final answer from the machine-readable part of it (SPEC
// GC1). All 41 recorded jobs stored `structuredOutput: null` while 35 of them
// began with prose narration, so 29 of 89 companion calls ended in a shell
// filter like `| grep -oE '\{[^{]*"agent":"grok".*' | tail -1`. Those filters
// then became their own failure source (one PARSE FAIL, one
// `SyntaxError: invalid character '🟠'`).
//
// Nothing here may throw: this runs on the success path of every task.

const FENCED_JSON = /```(?:json|jsonc)?\s*\n([\s\S]*?)\n?```/gi;

// Scans for balanced top-level objects, honouring string literals and escapes
// so a brace inside prose or inside a quoted example cannot start a candidate.
function findObjectSpans(text) {
  const spans = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
      continue;
    }
    if (char === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          spans.push([start, index + 1]);
          start = -1;
        }
      }
    }
  }
  return spans;
}

function parseObject(candidate) {
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// `extractFromText` gates the prose-scraping half of this function. SPEC GC1
// scopes the answer/JSON separation to `task`; the review path's verdict may
// only come from grok's `--json-schema` channel, because an unrelated object
// scraped out of review prose would be rendered as a real (but empty) verdict.
export function splitFinalOutput(text, { structuredOutput = null, extractFromText = true } = {}) {
  let finalText = "";
  try {
    finalText = typeof text === "string" ? text : String(text ?? "");
  } catch {
    finalText = "";
  }

  // grok's own schema output wins: it is the contract the caller asked for.
  if (structuredOutput && typeof structuredOutput === "object") {
    return { finalText, structuredOutput, narration: "" };
  }

  if (!extractFromText) {
    return { finalText, structuredOutput: null, narration: "" };
  }

  try {
    // A fenced block is an explicit "this part is the payload" marker.
    const fences = [...finalText.matchAll(FENCED_JSON)];
    for (let index = fences.length - 1; index >= 0; index -= 1) {
      const parsed = parseObject(fences[index][1].trim());
      if (parsed) {
        const narration = `${finalText.slice(0, fences[index].index)}${finalText.slice(
          fences[index].index + fences[index][0].length
        )}`;
        return { finalText, structuredOutput: parsed, narration: narration.trim() };
      }
    }

    const spans = findObjectSpans(finalText);
    for (let index = spans.length - 1; index >= 0; index -= 1) {
      const [from, to] = spans[index];
      const parsed = parseObject(finalText.slice(from, to));
      if (parsed) {
        const narration = `${finalText.slice(0, from)}${finalText.slice(to)}`;
        return { finalText, structuredOutput: parsed, narration: narration.trim() };
      }
    }
  } catch {
    // Fall through: an un-split answer is still a usable answer.
  }

  return { finalText, structuredOutput: null, narration: "" };
}

// The one definition of "this object is a review verdict". The renderer already
// refused to draw an object without a non-empty `verdict` (it produced
// `Verdict: NEEDS ATTENTION` over an empty summary and `No material findings.`,
// indistinguishable from a real clean review); the completion signal in the
// `--json` envelope has to answer the same way, or a programmatic caller counts
// an unusable answer as a completed review. (external review X5)
export function hasReviewVerdict(structuredOutput) {
  return Boolean(
    structuredOutput &&
      typeof structuredOutput === "object" &&
      !Array.isArray(structuredOutput) &&
      typeof structuredOutput.verdict === "string" &&
      structuredOutput.verdict.trim().length > 0
  );
}
