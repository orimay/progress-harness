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
 * So the harness reads the size itself, from the Claude transcript the CLI writes for the run
 * (each assistant turn carries its `usage`), and acts on two lines:
 *  - SOFT: every tool result starts telling the worker to log what it has and hand off at its
 *    next natural break (`contextHookReply`, printed by the worker's PostToolUse hook).
 *  - HARD: the harness stops the run and marks the session handed off; the next spawn starts
 *    fresh from the task and its work log.
 * USER, 2026-09-26: "We want task context and progress, that's properly recorded to be the full
 * context for takeover."
 */

/** Past this, the tracker tells the worker to log and hand off. Turn-1 median is ~36K (brief +
 *  system prompt), so this leaves ~60K of reading and work before a restart pays for itself. */
export const CONTEXT_SOFT_CAP = 100_000;
/** Past this, the harness stops the run: the worker was told and kept going. */
export const CONTEXT_HARD_CAP = 160_000;

/** The file, in the run dir, the worker's PostToolUse hook prints — `$GUIDE_CONTEXT_HOOK`. */
export const CONTEXT_HOOK_FILE = 'context-hook.json';

/**
 * What the worker's PostToolUse hook prints once the session is past the soft cap: the cap notice
 * as context after EVERY tool result. MEASURED 2026-09-26: of 48 sessions past the soft cap, 8 ever
 * saw the notice while it rode only on `guide step` replies — a worker deep in its task runs Bash,
 * not the tracker. Undefined under the soft cap.
 */
export function contextHookReply(reading: ContextReading): string | undefined {
  const text = capBannerText(reading);
  if (!text) return undefined;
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

/**
 * The context size of the LATEST assistant turn in a chunk of Claude transcript JSONL: everything
 * the model was sent for it — fresh input, cache reads and cache writes. Undefined when the chunk
 * holds no assistant turn with usage. Lines that do not parse (a partial last line) are skipped.
 */
export function contextOfTranscript(jsonl: string): number | undefined {
  let latest: number | undefined;
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"usage"')) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        message?: {
          usage?: {
            input_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        };
      };
      const usage = entry.type === 'assistant' ? entry.message?.usage : undefined;
      if (!usage) continue;
      latest =
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0);
    } catch {
      /* a line still being written */
    }
  }
  return latest;
}
