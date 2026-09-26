import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A CAP'S CARD SAYS WHAT IS ACTUALLY HAPPENING TO EACH LANE.
 *
 * MEASURED 2026-09-24, 21:43: the task lane's account was capped, the lane stepped to the row below
 * and ran it, and the card described that as "no lane is bound to it — no fallback configured for
 * it". Both halves came from reading assignments only: the working fallback is exactly what takes
 * the capped account off every assignment. The host half is pinned in `session-limit.test.ts`
 * (`lanes` vs `stopped`); here is the sentence built from them.
 *
 * A SOURCE WALK, because this tree has no renderer for templates (see `vitest.config.ts`).
 */
const panel = readFileSync(
  resolve(import.meta.dirname, 'components', 'RightNowPanel.vue'),
  'utf8',
);

describe('the row for one capped account', () => {
  it('separates the lanes held up from the lanes that only list it', () => {
    expect(panel).toContain('const held = limit.stopped ?? [];');
    expect(panel).toContain('limit.lanes.filter(l => !held.some(h => h === l))');
  });

  it('never calls a lane that stepped past the cap a lane waiting on it', () => {
    expect(panel).toContain('has it further down its chain');
    expect(panel).toContain('is waiting on it');
  });

  /** One account, one row — and the models on it named, so the merge is visible rather than a
   *  detail the reader has to take on trust. */
  it('names each model held with its own reset, or says the whole account is', () => {
    expect(panel).toContain('limit.models.map(m => `${m.model} back ${countdown(m.until)}`)');
    // One clock: the card reads `until`, never the CLI's own reset phrase.
    expect(panel).not.toContain('resetLabel');
    expect(panel).toContain("'every model on it is held'");
    expect(panel).toContain('{{ limit.models }}');
  });

  it('keeps "no lane is bound to it" for the case where that is true', () => {
    expect(panel).toContain("'no lane is bound to it'");
  });
});
