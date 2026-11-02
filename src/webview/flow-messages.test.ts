import { describe, expect, it } from 'vitest';
import { createActivityFeed } from '../extension/activity.ts';
import { UNREAD_COUNTS } from '../shared/empty-board.ts';
import { flowMessages } from './flow-graph.ts';

describe('the Flow view message line', () => {
  it('says how many messages wait to be fulfilled and how many were fulfilled this session', () => {
    expect(flowMessages({ ...UNREAD_COUNTS, unfulfilled: 3, fulfilledSession: 2 })).toBe(
      '3 messages not yet fulfilled · 2 fulfilled this session',
    );
  });

  it('uses the singular for one, and a dash when the tracker did not answer', () => {
    expect(flowMessages({ ...UNREAD_COUNTS, unfulfilled: 1, fulfilledSession: 1 })).toBe(
      '1 message not yet fulfilled · 1 fulfilled this session',
    );
    expect(flowMessages(UNREAD_COUNTS)).toBe('— messages not yet fulfilled · 0 fulfilled this session');
  });
});

describe('messages fulfilled this session', () => {
  it('counts rises in the all-time total, never the baseline or a drop', () => {
    const a = createActivityFeed();
    a.noteFulfilledTotal(10);
    expect(a.fulfilledThisSession()).toBe(0);
    a.noteFulfilledTotal(12);
    a.noteFulfilledTotal(11);
    a.noteFulfilledTotal(12);
    expect(a.fulfilledThisSession()).toBe(3);
    a.reset();
    a.noteFulfilledTotal(40);
    expect(a.fulfilledThisSession()).toBe(0);
  });
});
