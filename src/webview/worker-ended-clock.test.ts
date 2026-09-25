/**
 * A FINISHED RUN'S ROW KEEPS A CLOCK.
 *
 * USER REPORT, 2026-09-22: "worker validate done (261s) / is not ticking the time". The `(261s)` is
 * the host's one-shot outcome line and is correct forever — a finished run's duration cannot move.
 * What was missing is the number that CAN: how long ago it finished. Every live counter on the row
 * was gated on `alive` (the elapsed span) or returned empty for a dead worker (`quietFor`), so the
 * instant a worker returned the whole row went static.
 *
 * The formatting half is asserted on `endedFor`; the wiring half is asserted on the panel source,
 * because what makes the counter tick is that it reads the shared reactive `now` (`clock.ts`) and
 * is NOT behind `a.alive` — the two things a later edit drops.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { endedFor, endedTitle, runningFor } from './useBoard.ts';

const panel = readFileSync(join(__dirname, 'components/RightNowPanel.vue'), 'utf8');

const ENDED = '2026-09-22T13:34:28.165Z';
const at = (secs: number): number => Date.parse(ENDED) + secs * 1000;
const dead = { alive: false, endedAt: ENDED };

describe('time since a worker finished', () => {
  it('counts up from the instant the run ended, seconds always shown', () => {
    expect(endedFor(dead, at(0))).toBe('0s');
    expect(endedFor(dead, at(7))).toBe('7s');
    expect(endedFor(dead, at(4 * 60 + 9))).toBe('4m 09s');
    expect(endedFor(dead, at(3600))).toBe('1h 00m 00s');
  });

  it('moves every second, in the same format as the running counter', () => {
    expect(endedFor(dead, at(41))).not.toBe(endedFor(dead, at(42)));
    expect(endedFor(dead, at(129))).toBe(runningFor(ENDED, at(129)));
  });

  it('says nothing for a worker that is still running, or one with no end stamp', () => {
    expect(endedFor({ alive: true, endedAt: ENDED }, at(30))).toBe('');
    expect(endedFor({ alive: false }, at(30))).toBe('');
  });

  it('explains which of the row’s two durations it is', () => {
    const title = endedTitle(dead);
    expect(title).toContain(ENDED);
    expect(title).toMatch(/not how long it ran/);
  });
});

describe('the panel paints it', () => {
  // Where it sits (the lane head, since 2026-09-25) is `lane-clock-placement.test.ts`.
  it('renders the counter, reading the ticking clock', () => {
    expect(panel).toContain('done {{ l.done.text }} ago');
    expect(panel).toContain('endedFor(last, now.value)');
    expect(panel).toContain("import { now } from '../clock'");
  });

  it('does NOT gate it on `alive` — that gate is the whole bug', () => {
    expect(panel).toContain('.filter(a => !a.alive && a.endedAt)');
    expect(panel).toContain('endedTitle(last)');
  });
});
