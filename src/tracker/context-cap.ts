import { readFileSync } from 'node:fs';

/**
 * The context cap notice, once a worker's session has grown past the harness's soft cap. The
 * harness measures the session and writes `$GUIDE_CONTEXT_FILE` (`src/extension/context-cap.ts`),
 * and hands the same text to the worker after every tool result through its PostToolUse hook — so
 * a worker never has to judge its own size, the one thing it never did.
 */
export function contextCapBanner(file = process.env.GUIDE_CONTEXT_FILE): string | undefined {
  if (!file) return undefined;
  let reading: { tokens?: number; soft?: number; hard?: number };
  try {
    reading = JSON.parse(readFileSync(file, 'utf8')) as typeof reading;
  } catch {
    return undefined;
  }
  const { tokens, soft, hard } = reading;
  if (tokens === undefined || soft === undefined || hard === undefined) return undefined;
  return capBannerText({ tokens, soft, hard });
}

/** The notice for a session measured at `tokens`; undefined under the soft cap. The harness also
 *  hands it to the worker's PostToolUse hook (`contextHookReply`, `src/extension/context-cap.ts`). */
export function capBannerText(reading: {
  tokens: number;
  soft: number;
  hard: number;
}): string | undefined {
  const { tokens, soft, hard } = reading;
  if (tokens < soft) return undefined;
  const k = (n: number) => `${Math.round(n / 1000)}K`;
  return [
    `⚠ CONTEXT CAP (from the harness that runs you) — this session is at ${k(tokens)} tokens, past its ${k(soft)} cap.`,
    'This is a COST cap, not your context window: every turn re-reads the whole session, and the account pays for all of it.',
    'Finish ONLY the thought you are on — seconds of work, not a new direction. Then:',
    '  1. progress: what you did and found since your last entry, [finding]/[decision] included.',
    '  2. ONE {"page":"handoff","task":"<id>","text":"<the exact next step>"}, and return.',
    `A fresh worker continues from your log. At ${k(hard)} the harness stops this run; anything unlogged is lost.`,
  ].join('\n');
}
