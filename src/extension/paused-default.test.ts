import { describe, expect, it } from 'vitest';
import { PAUSED_KEY, resolvePaused } from './paused-default.ts';

/**
 * What these cases pin is the user's ask: opening the panel must not autorun workers. The switch
 * that decides that is resolved from `workspaceState`, and the whole difficulty is that
 * `get(KEY, false)` collapses "this workspace has never touched the switch" into "the user
 * resumed here". `resolvePaused` takes the RAW value so the two can be told apart, and these
 * cases assert all three inputs — including that a stored `false` is still honoured, which is the
 * one case flipping the default could silently break.
 */
describe('the start/pause default', () => {
  it('defaults to PAUSED when the workspace has never stored a preference', () => {
    const resolved = resolvePaused(undefined);
    expect(resolved.paused).toBe(true);
    // Not a restore: the board should not claim the user chose this.
    expect(resolved.restored).toBe(false);
    expect(resolved.reason).toContain('no stored preference');
  });

  it('honours a stored FALSE — a workspace the user resumed keeps running', () => {
    const resolved = resolvePaused(false);
    expect(resolved.paused).toBe(false);
    expect(resolved.restored).toBe(true);
  });

  it('honours a stored TRUE — a workspace the user paused stays paused', () => {
    const resolved = resolvePaused(true);
    expect(resolved.paused).toBe(true);
    expect(resolved.restored).toBe(true);
  });

  it('never-set and stored-false disagree, which is the whole point', () => {
    expect(resolvePaused(undefined).paused).not.toBe(resolvePaused(false).paused);
  });

  it('reads the per-workspace key the extension persists', () => {
    expect(PAUSED_KEY).toBe('progressHarness.paused');
  });
});
