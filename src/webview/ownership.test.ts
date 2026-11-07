import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type BoardOwnership, Ownership } from '../shared/protocol.ts';
import { canTakeOver, isBlocked, OWNERSHIP_COPY, TAKE_OVER_TITLE } from './ownership.ts';

/**
 * WHAT A SECOND WINDOW IS TOLD, and which of the four states may press anything.
 *
 * The component is not mounted (this tree has no component renderer under the test runner — see
 * the test config), so what is proven here is the vocabulary the component paints from, plus a
 * source read of the one template, the same division `in-flight.test.ts` and `board-controls.test.ts`
 * use.
 */

const at = (state: Ownership): BoardOwnership => ({ state, detail: 'as the host put it' });

describe('whether the board is blocked at all', () => {
  it('blocks on every state but owner', () => {
    expect(isBlocked(at(Ownership.owner))).toBe(false);
    expect(isBlocked(at(Ownership.blocked))).toBe(true);
    expect(isBlocked(at(Ownership.yielding))).toBe(true);
    expect(isBlocked(at(Ownership.waiting))).toBe(true);
  });

  it('does not block a board that has no ownership rollup at all', () => {
    // A snapshot built before ownership was resolved, or by an older host. Blocking on a missing
    // field would be a window unable to work a folder nobody else has.
    expect(isBlocked(undefined)).toBe(false);
  });
});

describe('the one control a blocked board carries', () => {
  it('is offered only to the window that has not asked yet', () => {
    expect(canTakeOver(at(Ownership.blocked))).toBe(true);
    // Already pressed — pressing it again does nothing, so it is not painted.
    expect(canTakeOver(at(Ownership.waiting))).toBe(false);
    // This is the window being taken FROM: it gets the button back once the hand-off has landed
    // and it is `blocked` itself.
    expect(canTakeOver(at(Ownership.yielding))).toBe(false);
    expect(canTakeOver(at(Ownership.owner))).toBe(false);
    expect(canTakeOver(undefined)).toBe(false);
  });

  it('says what pressing it actually does to the other window', () => {
    expect(TAKE_OVER_TITLE).toMatch(/other window/i);
    // The two halves of the promise: it stops, and a worker mid-run is not cut off.
    expect(TAKE_OVER_TITLE).toMatch(/stops/i);
    expect(TAKE_OVER_TITLE).toMatch(/finish/i);
  });
});

describe('the words each state is explained in', () => {
  // `owner` is never painted — that is the unblocked board — so only the three that are.
  const blocking = [Ownership.blocked, Ownership.yielding, Ownership.waiting] as const;
  for (const state of blocking) {
    it(`${state} has a heading and an explanation written for a person`, () => {
      const copy = OWNERSHIP_COPY[state];
      expect(copy.heading.length).toBeGreaterThan(10);
      // Long enough to be a sentence that explains, not a label that restates the heading.
      expect(copy.hint.split(/\s+/).length).toBeGreaterThan(10);
    });
  }

  it('tells the window being taken FROM what happened and why, since it pressed nothing', () => {
    const copy = OWNERSHIP_COPY[Ownership.yielding];
    expect(copy.heading).toMatch(/another window/i);
    expect(copy.hint).toMatch(/paused/i);
    // The promise pause makes everywhere else in this harness, made here too.
    expect(copy.hint).toMatch(/finishes|finish/i);
  });

  it('tells the window that pressed Take over what it is waiting for', () => {
    expect(OWNERSHIP_COPY[Ownership.waiting].hint).toMatch(/exited|finish/i);
  });
});

describe('the blocked screen itself', () => {
  const src = readFileSync(resolve(import.meta.dirname, 'components', 'WindowBlocked.vue'), 'utf8');
  const template = src.slice(src.indexOf('<template>'));

  it('carries exactly one control — the board it replaces has none of its own', () => {
    expect(template.match(/<button/g) ?? []).toHaveLength(1);
  });

  it('paints the host’s own sentence, not only the fixed copy', () => {
    // The live half — how many workers are still finishing, whether the other window answered —
    // only exists in `BoardOwnership.detail`.
    expect(template).toContain('ownership.detail');
  });
});
