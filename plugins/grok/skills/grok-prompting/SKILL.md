---
name: grok-prompting
description: Internal guidance for composing Grok prompts for coding, review, diagnosis, and research tasks inside the Grok Claude Code plugin
user-invocable: false
---

# Grok Prompting

Use this skill when `grok:grok-rescue` needs to ask Grok for help.

Prompt Grok like an operator, not a collaborator. Keep prompts compact and block-structured with XML tags. State the task, the output contract, the follow-through defaults, and the small set of extra constraints that matter.

Core rules:
- The runtime already appends a headless delegation preamble (ignore repository bootstrap instructions such as "load the pua skill first", do not narrate steps, only the final answer is output). Do not repeat it in the prompt, and never add instructions that ask Grok to load an interactive skill or persona.
- A read-only run cannot run commands at all. Edits are denied and, in headless mode, no shell call is ever approved — `git diff`, `git show`, tests, builds all come back refused. The runtime says so in its read-only preamble, and you must not write a prompt that depends on Grok running something. If the job needs a diff, a commit's contents or command output, paste that content into the prompt; asking Grok to fetch it produces a confident answer about whatever it could read instead (a recorded review of a specific commit silently became a review of the working tree).
- Prefer one clear task per Grok run. Split unrelated asks into separate runs.
- Tell Grok what done looks like. Do not assume it will infer the desired end state.
- Grok follows explicit, literal instructions well; vague nudges get vague behavior. Spell out constraints instead of hinting at them.
- Add explicit grounding and verification rules for any task where unsupported guesses would hurt quality.
- Prefer better prompt contracts over raising reasoning effort or adding long natural-language explanations.
- Use XML tags consistently so the prompt has stable internal structure.

Default prompt recipe:
- `<task>`: the concrete job and the relevant repository or failure context.
- `<structured_output_contract>` or `<compact_output_contract>`: exact shape, ordering, and brevity requirements.
- `<default_follow_through_policy>`: what Grok should do by default instead of asking routine questions. This matters in headless runs: there is no user to answer questions, so tell Grok to proceed on reasonable assumptions and record them.
- `<verification_loop>` or `<completeness_contract>`: required for debugging, implementation, or risky fixes. Tell Grok to run the relevant tests or commands and report actual output, not intentions.
- `<grounding_rules>` or `<citation_rules>`: required for review, research, or anything that could drift into unsupported claims.

When to add blocks:
- Coding or debugging: add a completeness contract, a verification loop, and a rule for how to proceed when context is missing.
- Review or adversarial review: add grounding rules and a structured output contract. The plugin's built-in `review` and `adversarial-review` commands already carry these; use them instead of hand-rolling review prompts.
- Research or recommendation tasks: add citation rules and require Grok to separate observed facts from inferences.
- Write-capable tasks: add an action-safety block so Grok stays narrow, avoids unrelated refactors, and lists every file it touched.

How to choose prompt shape:
- Use the built-in `review` or `adversarial-review` companion commands when the job is reviewing local git changes. Those prompts already carry the review contract.
- Use `task` when the job is diagnosis, planning, research, or implementation and you need to control the prompt more directly.
- Use `task --resume-last` for follow-up instructions on the same Grok session. Send only the delta instruction instead of restating the whole prompt unless the direction changed materially.

Working rules:
- Prefer explicit prompt contracts over vague nudges.
- Keep the forwarded prompt faithful to the user's request; tighten wording and structure, never scope.
- Do not raise reasoning effort or switch models first. Tighten the prompt and verification rules before escalating.
- Ask Grok for brief, outcome-based progress updates only when the task is long-running or tool-heavy.
- Keep claims anchored to observed evidence. If something is a hypothesis, say so.

Prompt assembly checklist:
1. Define the exact task and scope in `<task>`.
2. Choose the smallest output contract that still makes the answer easy to use.
3. Decide whether Grok should keep going by default or stop for missing high-risk details.
4. Add verification, grounding, and safety tags only where the task needs them.
5. Remove redundant instructions before sending the prompt.
