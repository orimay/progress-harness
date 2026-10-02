import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOVER_CLOSE_MS, HOVER_OPEN_MS, hoverIntent } from './flow-hover.ts';

/**
 * THE FLOW TAB'S HOVER CARD: it opens only for a pointer that pauses on a stop, and it survives
 * the pointer's trip from the stop to itself — the two things that make a hover surface usable.
 */
const watch = () => {
  const seen: (null | string)[] = [];
  return { seen, intent: hoverIntent<string>(v => seen.push(v)) };
};

describe('when the hover card opens', () => {
  afterEach(() => vi.useRealTimers());

  it('opens only once the pointer has rested on the stop', () => {
    vi.useFakeTimers();
    const { seen, intent } = watch();
    intent.enter('open');
    vi.advanceTimersByTime(HOVER_OPEN_MS - 1);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(['open']);
  });

  it('opens nothing for a pointer passing across the stops', () => {
    vi.useFakeTimers();
    const { seen, intent } = watch();
    for (const stop of ['open', 'active', 'blocked']) {
      intent.enter(stop);
      vi.advanceTimersByTime(HOVER_OPEN_MS / 2);
      intent.leave();
    }
    vi.advanceTimersByTime(HOVER_OPEN_MS * 4);
    expect(seen).toEqual([]);
  });
});

describe('when the hover card goes away', () => {
  afterEach(() => vi.useRealTimers());

  it('waits out the trip from the stop to the card', () => {
    vi.useFakeTimers();
    const { seen, intent } = watch();
    intent.enter('open');
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    intent.leave(); // pointer leaves the stop...
    vi.advanceTimersByTime(HOVER_CLOSE_MS - 1);
    intent.keep(); // ...and reaches the card in time
    vi.advanceTimersByTime(HOVER_CLOSE_MS * 2);
    expect(seen).toEqual(['open']);
  });

  it('closes once the pointer has left both the stop and the card', () => {
    vi.useFakeTimers();
    const { seen, intent } = watch();
    intent.enter('open');
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    intent.leave();
    vi.advanceTimersByTime(HOVER_CLOSE_MS);
    expect(seen).toEqual(['open', null]);
  });

  it('switches straight to the next stop without closing in between', () => {
    vi.useFakeTimers();
    const { seen, intent } = watch();
    intent.enter('open');
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    intent.leave();
    intent.enter('blocked');
    vi.advanceTimersByTime(HOVER_CLOSE_MS * 2);
    expect(seen).toEqual(['open', 'blocked']);
  });
});
