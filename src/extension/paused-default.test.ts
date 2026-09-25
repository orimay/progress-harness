import { describe, expect, it } from 'vitest';
import { LEGACY_PAUSED_KEY, pausedAtActivation } from './paused-default.ts';

/**
 * What these cases pin is the user's message hpe08doll1rxg8duftau (2026-09-26): every window
 * opens RUNNING, and — per the still-standing answer to question qn5ddje on task
 * 49izvw2ae79j5s64wg6t — a press of Pause is not remembered. An earlier revision asserted that a
 * window with nothing taken over opens stopped; that ruling is retired.
 *
 * These cases cannot prove what ACTIVATION does with them — that takes a probe of the built
 * bundle on a workspace where "Pause" was pressed in a previous run. They only pin the
 * two things `index.ts` reads from here.
 */
describe('the start/pause switch at activation', () => {
  it('is RUNNING when no running worker was taken over', () => {
    expect(pausedAtActivation(0).paused).toBe(false);
  });

  it('explains itself in the activation log without promising to remember the press', () => {
    const { reason } = pausedAtActivation(0);
    expect(reason).toContain('every window opens running');
    expect(reason).toContain('nothing is remembered');
    expect(reason).toContain('Pause');
  });

  it('is RUNNING when the window took over running workers, and says how many', () => {
    expect(pausedAtActivation(1)).toEqual({
      paused: false,
      reason: expect.stringContaining('took over 1 running worker from'),
    });
    expect(pausedAtActivation(3).reason).toContain('took over 3 running workers');
  });

  it('still names the key an older build persisted, so activation can delete it', () => {
    expect(LEGACY_PAUSED_KEY).toBe('progressHarness.paused');
  });
});
