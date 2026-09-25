import { readFileSync } from 'node:fs';

/**
 * The context cap, as the worker reads it: under every tracker reply once its session has grown
 * past the harness's soft cap. The harness measures the session and writes `$GUIDE_CONTEXT_FILE`
 * (`src/extension/context-cap.ts`); the CLI only reads it, so a worker never has to judge its own
 * size — the one thing it never did.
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
  if (tokens === undefined || soft === undefined || hard === undefined || tokens < soft)
    return undefined;
  const k = (n: number) => `${Math.round(n / 1000)}K`;
  return [
    `⚠ CONTEXT CAP — this session is at ${k(tokens)} tokens, cap ${k(soft)}. Every turn re-reads all of it.`,
    'Finish ONLY the thought you are on — seconds of work, not a new direction. Then:',
    '  1. progress: what you did and found since your last entry, [finding]/[decision] included.',
    '  2. ONE {"page":"handoff","task":"<id>","text":"<the exact next step>"}, and return.',
    `A fresh worker continues from your log. At ${k(hard)} the harness stops this run; anything unlogged is lost.`,
  ].join('\n');
}
