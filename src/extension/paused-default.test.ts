import { describe, expect, it } from 'vitest';
import { LEGACY_PAUSED_KEY, PAUSED_AT_ACTIVATION } from './paused-default.ts';

/**
 * What these cases pin is the user's answer to question qn5ddje on task 49izvw2ae79j5s64wg6t:
 * every window opens STOPPED and the press is not remembered. An earlier revision of this spec
 * asserted the opposite for one input — that a stored `false` is honoured, so a workspace the
 * user had once resumed kept running on the next open. That was the behaviour the user then
 * rejected, so the case is gone rather than adapted: there is no stored preference any more, and
 * a spec that still described one would be describing a feature that was removed on purpose.
 *
 * These cases cannot prove what ACTIVATION does with them — that takes a probe of the built
 * bundle on a workspace where "Continue work" was pressed in a previous run. They only pin the
 * two things `index.ts` reads from here.
 */
describe('the start/pause switch at activation', () => {
  it('is PAUSED, unconditionally — there is no input that can make a window open running', () => {
    expect(PAUSED_AT_ACTIVATION.paused).toBe(true);
  });

  it('explains itself in the activation log without promising to remember the press', () => {
    expect(PAUSED_AT_ACTIVATION.reason).toContain('every window opens stopped');
    expect(PAUSED_AT_ACTIVATION.reason).toContain('nothing is remembered');
    expect(PAUSED_AT_ACTIVATION.reason).toContain('Continue work');
  });

  it('still names the key an older build persisted, so activation can delete it', () => {
    expect(LEGACY_PAUSED_KEY).toBe('progressHarness.paused');
  });
});
