import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOVER_CLOSE_MS, HOVER_GAP, hoverIntent, hoverPlacement } from './flow-hover.ts';

/**
 * THE FLOW TAB'S HOVER CARD: it lands beside the stop it describes, never on it, and it survives
 * the pointer's trip from the stop to itself — the two things that make a hover surface usable.
 */
const CARD = { width: 288, maxHeight: 420 };
const box = (left: number, top: number, w = 200, h = 90) => ({
  left,
  top,
  right: left + w,
  bottom: top + h,
});

describe('where the hover card goes', () => {
  it('sits to the right of the stop when the window has room', () => {
    const at = hoverPlacement(box(100, 200), { width: 1200, height: 800 }, CARD);
    expect(at).toEqual({ left: 300 + HOVER_GAP, top: 200, maxHeight: CARD.maxHeight });
  });

  it('flips to the left of a stop near the right edge', () => {
    const at = hoverPlacement(box(900, 200), { width: 1200, height: 800 }, CARD);
    expect(at.left).toBe(900 - HOVER_GAP - CARD.width);
  });

  it('is pushed up, not off the bottom, beside a stop low in the window', () => {
    const at = hoverPlacement(box(100, 700), { width: 1200, height: 800 }, CARD);
    expect(at.top).toBe(800 - HOVER_GAP - CARD.maxHeight);
  });

  it('hangs below the stop in a panel too narrow for either side', () => {
    const at = hoverPlacement(box(40, 100), { width: 360, height: 900 }, CARD);
    expect(at.top).toBe(190 + HOVER_GAP);
    expect(at.left + CARD.width).toBeLessThanOrEqual(360 - HOVER_GAP);
  });

  it('sits above a stop at the foot of a narrow panel, growing upward', () => {
    const at = hoverPlacement(box(40, 780), { width: 360, height: 900 }, CARD);
    expect(at.top).toBeUndefined();
    expect(at.bottom).toBe(900 - 780 + HOVER_GAP);
    expect(at.maxHeight).toBeLessThanOrEqual(780 - 2 * HOVER_GAP);
  });
});

describe('when the hover card goes away', () => {
  afterEach(() => vi.useRealTimers());

  it('opens at once and waits out the trip from the stop to the card', () => {
    vi.useFakeTimers();
    const seen: (null | string)[] = [];
    const intent = hoverIntent<string>(v => seen.push(v));
    intent.enter('open');
    intent.leave(); // pointer leaves the stop...
    vi.advanceTimersByTime(HOVER_CLOSE_MS - 1);
    intent.keep(); // ...and reaches the card in time
    vi.advanceTimersByTime(HOVER_CLOSE_MS * 2);
    expect(seen).toEqual(['open']);
  });

  it('closes once the pointer has left both the stop and the card', () => {
    vi.useFakeTimers();
    const seen: (null | string)[] = [];
    const intent = hoverIntent<string>(v => seen.push(v));
    intent.enter('open');
    intent.leave();
    vi.advanceTimersByTime(HOVER_CLOSE_MS);
    expect(seen).toEqual(['open', null]);
  });

  it('switches straight to the next stop without closing in between', () => {
    vi.useFakeTimers();
    const seen: (null | string)[] = [];
    const intent = hoverIntent<string>(v => seen.push(v));
    intent.enter('open');
    intent.leave();
    intent.enter('blocked');
    vi.advanceTimersByTime(HOVER_CLOSE_MS * 2);
    expect(seen).toEqual(['open', 'blocked']);
  });
});
