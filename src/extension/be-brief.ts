/**
 * THE BE-BRIEF LINE EVERY LANE GETS — task, validate, triage workers and the judge, both runtimes.
 * User, 2026-10-24 (msg wbnquvhzc8pu4msnofhs): "each prompt could benefit from 'be brief'
 * instruction". Model output was 30.1% of harness spend in that day's audit.
 *
 * Wording from research (task zj8vtzi6thxzaz49i2wx):
 * - Anthropic, Prompting Claude Opus 5: effort cuts thinking, not visible length — ask for brevity
 *   explicitly, describe the update cadence wanted, put a short reminder near the prompt's end.
 * - Anthropic, Reduce latency: ask directly for short responses; line/sentence limits work, word
 *   counts do not.
 * - caveman README: answer first, no "let me", no recap, no chatter between tool calls; negations,
 *   numbers, commands, paths and errors kept exact.
 * Brevity is for chat only: tracker prose is what the user and the next worker read.
 */
export const BE_BRIEF_RULE =
  'BE BRIEF — output costs most per token. Chat text: none between tool calls; final reply = outcome first, max 3 lines. ' +
  'No plan, no recap, no "let me", no restating tool output. Think to decide, not to rehearse. ' +
  'Brief = chat only: tracker prose (evidence, acChecks, notes, answers, questions) stays complete, plain sentences — user and next worker read it. ' +
  'Commands, paths, errors, numbers, not/never/only: exact. ' +
  'Read narrow: `grep -n`, `sed -n <from>,<to>p`, `| tail -20` — not whole files, not full logs.';
