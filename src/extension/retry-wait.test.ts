import { describe, expect, it } from 'vitest';
import { NO_RULING_WAIT_MS, UNATTENDED_HOLD_MS, waitInWords } from './retry-wait.ts';

describe('the only wait left in the lanes', () => {
  it('is flat, not a growing punishment — the judge decides, the wait only re-asks', () => {
    // Deliberately asserted as a CONSTANT rather than as a function of a streak: the growing
    // backoff this replaced escalated a delay, which is the thing the user threw out (2026-09-21,
    // "what is the backoff for? What does it decide at all?"). A lane that could not get a ruling
    // asks again at a steady interval; nothing about the task gets worse because it asked twice.
    expect(NO_RULING_WAIT_MS).toBe(60_000);
    expect(UNATTENDED_HOLD_MS).toBeGreaterThan(NO_RULING_WAIT_MS);
  });

  it('says the wait the way the board paints it', () => {
    expect(waitInWords(5_000)).toBe('5s');
    expect(waitInWords(59_000)).toBe('59s');
    expect(waitInWords(120_000)).toBe('2m');
  });
});
