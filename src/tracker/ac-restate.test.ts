import { describe, expect, it } from 'vitest';
import { acsRestate, findRestatedAcDeep } from './db/tasks.ts';

/**
 * WHAT `acsRestate` MUST NOT DO: read two different demands as one because they share a sentence
 * template.
 *
 * MEASURED 2026-09-22 (triage pkn8gvhx4rga2kl18q3h) on a live board of six ACs, one per feature,
 * all built from one template. The pass scored every pair at 0.909 and collapsed 15 of 15: the
 * first AC minted a task, and every later one was reported as "already the contract of a live
 * task", so one task swallowed the board. The cause was the metric, not the threshold — a ratio
 * taken at whichever token set is smaller RISES as the shared boilerplate grows, so adding
 * template words made two different demands look MORE identical, and no ratio separates a 5-word
 * pair from a 10-word one.
 *
 * It was wrong in the other direction too, and the code's own comments supplied the counterexample:
 * `retry after 3 failures` / `retry after 5 failures` scored 1.000 because tokens of two
 * characters or fewer were dropped and the digits were the only thing telling them apart.
 *
 * So: containment, and numbers are content words. The half of the contract these cases could
 * quietly break is the last block — a hand-retyped re-ask of ONE demand must still collapse onto
 * the one AC already contracted, which is the whole reason this pass exists (task
 * hjgbyv256knbd2d0l4cg).
 */
const A = String.fromCharCode(39);
const template = (feature: string): string =>
  `${feature}${A}s Plus-gated parts are fully hidden when the flag is in its default (hidden) state`;

const FEATURES = ['Comments', 'Sharing', 'Capture', 'Library', 'Workspaces', 'Task detail'];

describe('acsRestate', () => {
  it('keeps every pair of the six live template ACs apart', () => {
    const collapsed: string[] = [];
    for (let i = 0; i < FEATURES.length; i++) {
      for (let j = i + 1; j < FEATURES.length; j++) {
        if (acsRestate(template(FEATURES[i]), template(FEATURES[j]))) {
          collapsed.push(`${FEATURES[i]} / ${FEATURES[j]}`);
        }
      }
    }
    expect(collapsed).toEqual([]);
  });

  it('keeps two demands apart when a number is all that distinguishes them', () => {
    expect(
      acsRestate(
        'retry the upload after 3 consecutive failures',
        'retry the upload after 5 consecutive failures',
      ),
    ).toBe(false);
    expect(acsRestate('the page shows 1 of 3 resolved', 'the page shows 2 of 3 resolved')).toBe(
      false,
    );
  });

  it('keeps two demands apart when one content word distinguishes them', () => {
    expect(
      acsRestate(
        'the export button is disabled while saving',
        'the import button is disabled while saving',
      ),
    ).toBe(false);
    expect(acsRestate('the flag defaults to hidden', 'the flag defaults to visible')).toBe(false);
  });

  it('still collapses a hand-retyped restatement of one demand', () => {
    expect(acsRestate('the empty state is now handled correctly', 'empty state handled')).toBe(
      true,
    );
    expect(
      acsRestate('the footer renders on every page', 'the footer rendering on every page'),
    ).toBe(true);
    expect(acsRestate('uploads are retried on failure', 'upload retried on failure')).toBe(true);
    expect(
      acsRestate('The Empty State Is Now Handled Correctly', '  the empty state is now  handled '),
    ).toBe(true);
  });
});

/**
 * The embedding pass has the same failure one level down: the live model scores the six template
 * ACs 0.692-0.810 pairwise, above its floor, while genuine restatements score as low as 0.713, so
 * no floor separates them (task ejtcztmpvt7ubqiv2t9t). The embedder here scores EVERY pair 1.0, so
 * what keeps two ACs apart below is the one-slot-swap veto, never a score.
 */
describe('findRestatedAcDeep', () => {
  const embedFn = async (): Promise<number[]> => [1, 0, 0];

  it('keeps an AC apart from one that only swaps its slot', async () => {
    for (let i = 0; i < FEATURES.length; i++) {
      for (let j = i + 1; j < FEATURES.length; j++) {
        await expect(
          findRestatedAcDeep([template(FEATURES[i])], template(FEATURES[j]), { embedFn }),
        ).resolves.toBeUndefined();
      }
    }
    await expect(
      findRestatedAcDeep(['retry after 3 failures'], 'retry after 5 failures', { embedFn }),
    ).resolves.toBeUndefined();
  });

  it('still asks the embedding about a reworded restatement', async () => {
    const restatements = [
      'the embedding model can be chosen',
      'user can choose the embedding model',
      'choosing the embedding model is supported',
    ];
    for (const existing of restatements) {
      for (const ac of restatements) {
        if (ac === existing) continue;
        await expect(findRestatedAcDeep([existing], ac, { embedFn })).resolves.toBe(existing);
      }
    }
  });
});
