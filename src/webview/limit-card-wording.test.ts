import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE OUT-OF-BUDGET WARNING IS A LIST, SAID ONCE.
 *
 * USER RULING, 2026-10-01: "Out of budget can be on top, in the warning section. Each model there
 * can just show account, model name, reason (out of budget) and when it comes back." The lanes
 * carry the fallback order; the list carries the clock. Only a lane stopped with nowhere to step
 * to keeps a line here, because no chain says that.
 *
 * MEASURED 2026-09-24, 21:43: reading assignments only, a lane that had already stepped past the
 * cap was announced as waiting. The host half is pinned in `session-limit.test.ts`.
 *
 * A SOURCE WALK, because this tree has no renderer for templates (see `vitest.config.ts`).
 */
const panel = readFileSync(
  resolve(import.meta.dirname, 'components', 'RightNowPanel.vue'),
  'utf8',
);

describe('the out-of-budget warning list', () => {
  it('names only the lanes held up, never the ones that stepped past the cap', () => {
    expect(panel).toContain('const held = limit.stopped ?? [];');
  });

  it('is one list item per capped account and model, or one for a whole account', () => {
    expect(panel).toContain('v-for="item in limit.items"');
    expect(panel).toContain("'every model'");
    // The header says "out of budget" once; the row carries only its return.
    expect(panel).not.toMatch(/out of budget, back/);
    expect(panel).toContain("limitWhen: 'block pl-3'");
    // One clock: the list reads `until`, never the CLI's own reset phrase.
    expect(panel).not.toContain('resetLabel');
  });

  it('drops the stand-in lines the lane chains now say', () => {
    expect(panel).not.toContain('instead, as you configured');
    expect(panel).not.toContain('that cap lifts first');
  });
});
