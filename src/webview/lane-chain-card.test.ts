import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, LaneStep } from '../shared/protocol.ts';
import { laneSteps, runningStep, stepStanding } from './useBoard';

/**
 * THE CARD IS THE CHAIN — user ruling, 2026-09-24: "each lane should have its own set of
 * profile/model fallbacks … Of course, via a nice UI. Then we don't need complex fallback editor.
 * And we can disable profiles or these rows individually, just causing them to fallback rather
 * than disappear."
 *
 * The list on screen IS the order the lane tries, so the card owes the user two things a separate
 * fallback editor never gave them:
 *
 *   1. WHICH ROW RUNS, said on the row itself rather than discovered from a log afterwards.
 *   2. A HALF-FILLED ROW THAT IS NOT A STEP. An account is picked before a model is, and a step
 *      with no model is not a step — so it lives in the card until the model is chosen, and
 *      settings never sees it.
 */

const dev = (
  steps: LaneStep[],
  disabledProfiles: string[] = [],
): BoardSnapshot['dev'] =>
  ({
    profiles: [],
    disabledProfiles,
    laneChains: [{ role: 'task', steps }],
  }) as unknown as BoardSnapshot['dev'];

const work: LaneStep = { profile: 'claude:work', model: 'claude-opus-5' };
const personal: LaneStep = {
  profile: 'claude:personal',
  model: 'claude-sonnet-5',
};

describe('which row the card says runs', () => {
  it('is the first one, when nothing is switched off', () => {
    expect(runningStep(dev([work, personal]), 'task')).toBe(0);
  });

  /** Both off switches step over a row and neither removes it — the row keeps its place in the
   *  order, which is the whole difference between switching a row off and deleting it. */
  it('steps over a row switched off, and over a row on a switched-off account', () => {
    expect(runningStep(dev([{ ...work, off: true }, personal]), 'task')).toBe(
      1,
    );
    expect(runningStep(dev([work, personal], ['claude:work']), 'task')).toBe(1);
  });

  it('is nobody when every row is off, rather than falling back to the first', () => {
    expect(
      runningStep(dev([{ ...work, off: true }], ['claude:work']), 'task'),
    ).toBeUndefined();
    expect(runningStep(dev([]), 'task')).toBeUndefined();
    expect(laneSteps(dev([]), 'triage')).toEqual([]);
  });
});

describe('what a row says about itself', () => {
  const standing = (over: Partial<Parameters<typeof stepStanding>[0]>) =>
    stepStanding({
      index: 0,
      running: 0,
      off: false,
      accountOff: false,
      ...over,
    });

  /** `next run`, never `runs now`: the walk is of the switches, so a worker spawned before an
   *  account was switched off is still running it while this row already names the next start. */
  it('names the row the next worker starts from', () => {
    expect(standing({}).label).toBe('next run');
    expect(standing({}).title).toContain('starts its next worker from');
    expect(standing({}).tone).toBe('runs');
  });

  /** USER RULING, 2026-09-21: no silent fallback. A row that is not the one running says so, and
   *  says which row it is standing in for. */
  it('tells a stand-in which row it is standing in for', () => {
    const s = standing({ index: 2, running: 0 });
    expect(s.label).toBe('stands in');
    expect(s.title).toContain('row #1');
  });

  it('distinguishes the row’s own off switch from the account-wide one', () => {
    expect(standing({ off: true, running: 1 }).label).toBe('switched off');
    expect(standing({ accountOff: true, running: 1 }).label).toBe(
      'account switched off',
    );
    expect(standing({ accountOff: true, running: 1 }).title).toContain(
      'Profiles tab',
    );
  });

  /**
   * A CAP IS NOT KNOWN HERE. Only the host knows, at the moment of the spawn, that an account is
   * capped or signed out — so no row may read as "will not run" on the strength of what the board
   * can see, or the card would state as settled something that changes between two frames.
   */
  it('never claims a row will not run', () => {
    for (const over of [
      {},
      { index: 1, running: 0 },
      { off: true },
      { accountOff: true },
    ])
      expect(standing(over).label).not.toContain('will not');
  });
});

describe('the card itself', () => {
  const at = (name: string) =>
    readFileSync(join(import.meta.dirname, 'components', name), 'utf8');
  const card = at('LaneChainCard.vue');
  const row = at('LaneStepRow.vue');
  const bindings = at('RoleBindings.vue');

  it('gives every lane its own chain, and passes the accounts switched off account-wide', () => {
    expect(bindings).toContain('<LaneChainCard');
    expect(bindings).toContain('v-for="m in ROLE_META"');
    expect(card).toContain(':switched-off="dev?.disabledProfiles ?? []"');
  });

  /** A half-filled row is not sent: the draft lives in the card, and only `onModel` writes. */
  it('holds a row with no model in the card instead of storing it', () => {
    const onProfile = card.slice(card.indexOf('const onProfile'));
    expect(onProfile.slice(0, onProfile.indexOf('};'))).toContain(
      'drafts.value',
    );
    expect(onProfile.slice(0, onProfile.indexOf('};'))).not.toContain(
      'props.send',
    );
    const onModel = card.slice(card.indexOf('const onModel'));
    expect(onModel.slice(0, onModel.indexOf('\n  };'))).toContain(
      'props.send(modelIntent(',
    );
    expect(row).toContain('pick a model — this row is not saved');
  });

  /** The row being added is one past the last stored one, so the host appends it rather than
   *  overwriting the row at the bottom of the chain. */
  it('opens the new row at the end of the chain and closes it once it is stored', () => {
    expect(card).toContain('{ index: steps.value.length, step: null }');
    expect(card).toContain(
      'if (index === steps.value.length) adding.value = false;',
    );
    expect(card).toContain(':disabled="adding || !profiles.length"');
  });

  it('offers reorder and removal against the stored rows only', () => {
    expect(card).toContain("type: 'moveLaneStep'");
    expect(card).toContain("type: 'removeLaneStep'");
    expect(row).toContain('v-if="step"');
    // ↑ on the first row and ↓ on the last have nowhere to go.
    expect(row).toContain('index === 0');
    expect(row).toContain('index >= count - 1');
  });

  /** Removing is the destructive one, so the row says what to do instead of it. */
  it('points at the off switch as the way to keep a row and stop it running', () => {
    expect(row).toContain('switch it off instead');
  });

  it('says what an empty lane means rather than showing an empty box', () => {
    expect(card).toContain('This lane runs nothing');
  });
});
