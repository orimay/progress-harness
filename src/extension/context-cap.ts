import { capBannerText } from '../tracker/context-cap.ts';

/**
 * A WORKER'S CONTEXT IS CAPPED, BECAUSE NOTHING ELSE CAPS IT.
 *
 * MEASURED 2026-09-26 on the work account's transcripts (Sep 20–26): 2.78B context tokens for 17.5M
 * output, and 79% of it (2.20B) was the same history read again on every turn. Zero compaction
 * events in 665 productive sessions: on a 1M-token window the CLI's auto-compaction never fires,
 * while the account is metered on tokens PROCESSED, so a 66-turn session at 98K per turn costs
 * what its window never shows. The `handoff` page already ends a session into a fresh one briefed
 * from the work log — but only when the model decides to, and it never did.
 *
 * So the harness reads the size itself, from the transcript the CLI writes for the run (the
 * backend's `contextOf` reads it), and acts on two lines:
 *  - SOFT: every tool result starts telling the worker to log what it has and hand off at its
 *    next natural break (`contextHookReply`, printed by the worker's PostToolUse hook).
 *  - HARD: the harness stops the run; the next spawn starts fresh from the task and its work log.
 * USER, 2026-09-26: "We want task context and progress, that's properly recorded to be the full
 * context for takeover."
 */

/** Past this, the tracker tells the worker to log and hand off. Turn-1 median is ~36K (brief +
 *  system prompt), so this leaves ~60K of reading and work before a restart pays for itself.
 *  A day at 70K (task `0ol71ekahx37ekem82ku`, `scripts/cap-experiment.py`) cost 8% more tokens per
 *  finished task and 6x the handoffs; the user chose 100K, 2026-10-06. */
export const CONTEXT_SOFT_CAP = 100_000;
/** Past this, the harness stops the run: the worker was told and kept going. */
export const CONTEXT_HARD_CAP = 160_000;

/** The file, in the run dir, the worker's PostToolUse hook prints — `$GUIDE_CONTEXT_HOOK`. */
export const CONTEXT_HOOK_FILE = 'context-hook.json';

/**
 * What the worker's PostToolUse hook prints once the session is past the soft cap: the cap notice
 * as context after EVERY tool result. MEASURED 2026-09-26: of 48 sessions past the soft cap, 8 ever
 * saw the notice while it rode only on `guide step` replies — a worker deep in its task runs Bash,
 * not the tracker. `extra` (the machine-busy note, `load-gate.ts`) rides the same reply, since the
 * hook prints one file. Undefined when neither has anything to say.
 */
export function contextHookReply(
  reading: ContextReading | undefined,
  extra?: string,
): string | undefined {
  const parts = [reading && capBannerText(reading), extra].filter(Boolean);
  if (parts.length === 0) return undefined;
  const text = parts.join('\n\n');
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text },
  });
}

/** What the harness writes for the tracker CLI — `$GUIDE_CONTEXT_FILE`. */
export interface ContextReading {
  tokens: number;
  soft: number;
  hard: number;
}
