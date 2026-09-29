import { describe, expect, it } from 'vitest';
import { LEGACY_PAUSED_KEY, pausedAtActivation } from './paused-default.ts';

/**
 * What these cases pin is the user's message hpe08doll1rxg8duftau (2026-09-26): a window opens
 * RUNNING — narrowed by message 3gnly2mbiq9wcgcp9mnb (2026-09-28): a folder whose
 * `.guide/stop-requested` sentinel is on disk, because it was paused before the reload, opens
 * PAUSED.
 *
 * These cases cannot prove what ACTIVATION does with them — that takes a probe of the built
 * bundle on a workspace where "Pause" was pressed in a previous run. They only pin the
 * two things `index.ts` reads from here.
 */
describe('the start/pause switch at activation', () => {
  it('is RUNNING when the folder was not paused and no running worker was taken over', () => {
    expect(pausedAtActivation(0, false).paused).toBe(false);
    expect(pausedAtActivation(0, false).reason).toContain('was not paused');
  });

  it('is RUNNING when the window took over running workers, and says how many', () => {
    expect(pausedAtActivation(1, false)).toEqual({
      paused: false,
      reason: expect.stringContaining('took over 1 running worker from'),
    });
    expect(pausedAtActivation(3, false).reason).toContain('took over 3 running workers');
  });

  it('stays PAUSED when the folder was paused before the window opened, taken-over workers or not', () => {
    for (const tookOver of [0, 2]) {
      const opening = pausedAtActivation(tookOver, true);
      expect(opening.paused).toBe(true);
      expect(opening.reason).toContain('stays paused');
      expect(opening.reason).toContain('Continue work');
    }
  });

  it('still names the key an older build persisted, so activation can delete it', () => {
    expect(LEGACY_PAUSED_KEY).toBe('progressHarness.paused');
  });
});
