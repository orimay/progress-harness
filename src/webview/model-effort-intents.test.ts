import { describe, expect, it } from 'vitest';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { effortIntent, modelIntent } from './useBoard.ts';

/**
 * The frames the Board's next-worker control and the Profiles tab both send. They are the SAME
 * frames on purpose — model and effort are now changeable from the board the panel opens on, and
 * two builders would drift into two meanings of "change the model".
 *
 * What these cases pin is the part that is easy to get wrong when the control moves: effort levels
 * belong to a MODEL (`ModelInfo.effortLevels`), so switching model must not leave a level set that
 * the new model never reported, and the "cli default" choice must send no effort key at all rather
 * than an empty string the host would pass to the CLI.
 *
 * Both write ONE STEP of a lane's chain (`setLaneStep`), addressed by lane and position, which is
 * also how the row being added at the bottom is stored: at `index === steps.length`.
 */

const dev = (): NonNullable<BoardSnapshot['dev']> => ({
  guideCmd: 'in-process tracker',
  model: 'claude-sonnet-4-5',
  profiles: [{ name: 'default', backend: 'claude', models: [] }],
  laneChains: [
    {
      role: 'task',
      steps: [{ profile: 'default', model: 'claude-sonnet-4-5', effort: 'high' }],
    },
  ],
  activeProfile: 'default',
  // Accounts are irrelevant to model/effort frames — those cases live in `account-profiles.test.ts`.
  accounts: [],
  disabledProfiles: [],
  observedIncapable: [],
  modelChoices: [
    {
      backend: 'claude',
      source: 'cli',
      sourceNote: 'read from the installed claude CLI',
      models: [
        { id: 'claude-sonnet-4-5', effortLevels: ['low', 'high', 'max'] },
        { id: 'claude-opus-5', effortLevels: ['low', 'medium'] },
        { id: 'claude-haiku-4-5' },
      ],
    },
  ],
  modelsLoading: false,
  backends: [
    { id: 'claude', label: 'Claude Code', path: '/usr/local/bin/claude', addsAccounts: true },
    { id: 'opencode', label: 'opencode', path: null, addsAccounts: false },
  ],
  validateEnabled: false,
  watchEnabled: true,
  notifications: { allTasksDone: true, responses: true, questions: true },
});

const model = (d: BoardSnapshot['dev'], index: number, id: string) =>
  modelIntent({ dev: d, role: 'task', index, profile: 'default', model: id });

describe('model / effort change frames', () => {
  it('carries the step’s effort over only when the new model reports that level', () => {
    // `high` exists on sonnet but not on opus: it must be dropped, not sent to a model that would
    // reject it.
    expect(model(dev(), 0, 'claude-opus-5')).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 0,
      profile: 'default',
      model: 'claude-opus-5',
    });
    // A model with no effort levels at all: same — no level rides along.
    expect(model(dev(), 0, 'claude-haiku-4-5')).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 0,
      profile: 'default',
      model: 'claude-haiku-4-5',
    });
  });

  it('keeps the level when the new model does report it', () => {
    const d = dev();
    d.laneChains[0].steps[0] = { profile: 'default', model: 'claude-sonnet-4-5', effort: 'low' };
    expect(model(d, 0, 'claude-opus-5')).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 0,
      profile: 'default',
      model: 'claude-opus-5',
      effort: 'low',
    });
  });

  /** A DIFFERENT ACCOUNT KEEPS NOTHING. The two backends share no model ids and an effort level is
   *  the model's, so a row whose account just changed starts from nothing but what was picked. */
  it('carries nothing over when the account on the row changed', () => {
    const d = dev();
    expect(
      modelIntent({ dev: d, role: 'task', index: 0, profile: 'other', model: 'claude-sonnet-4-5' }),
    ).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 0,
      profile: 'other',
      model: 'claude-sonnet-4-5',
    });
  });

  /** The row being added at the bottom: there is no previous step at that index, and the frame is
   *  the same one — the host appends it. */
  it('writes the new row at the end of the chain, with nothing carried into it', () => {
    expect(model(dev(), 1, 'claude-sonnet-4-5')).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 1,
      profile: 'default',
      model: 'claude-sonnet-4-5',
    });
  });

  it('sends the picked level with its model, and no effort key at all for “cli default”', () => {
    expect(
      effortIntent({
        role: 'task',
        index: 0,
        profile: 'default',
        pick: { model: 'claude-sonnet-4-5', effort: 'max' },
      }),
    ).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 0,
      profile: 'default',
      model: 'claude-sonnet-4-5',
      effort: 'max',
    });
    const cliDefault = effortIntent({
      role: 'task',
      index: 0,
      profile: 'default',
      pick: { model: 'claude-sonnet-4-5', effort: '' },
    });
    expect(cliDefault).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 0,
      profile: 'default',
      model: 'claude-sonnet-4-5',
    });
    expect('effort' in cliDefault).toBe(false);
  });

  it('reads the level list from the snapshot it was handed, or none at all', () => {
    // No snapshot: nothing is known about what the model offers, so no level is carried.
    expect(
      modelIntent({ dev: undefined, role: 'task', index: 0, profile: 'default', model: 'claude-opus-5' }),
    ).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 0,
      profile: 'default',
      model: 'claude-opus-5',
    });
  });
});
