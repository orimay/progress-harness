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
 */

const dev = (): NonNullable<BoardSnapshot['dev']> => ({
  guideCmd: 'in-process tracker',
  model: 'claude-sonnet-4-5',
  profiles: [{ name: 'default', backend: 'claude', models: [] }],
  roles: [
    { role: 'task', profile: 'default', model: 'claude-sonnet-4-5', effort: 'high' },
    { role: 'triage', profile: 'off' },
  ],
  activeProfile: 'default',
  // Accounts are irrelevant to model/effort frames — those cases live in `account-profiles.test.ts`.
  accounts: [],
  fallbacks: [],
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
  opencodeAvailable: false,
  opencodePath: null,
  validateEnabled: false,
  watchEnabled: true,
});

describe('model / effort change frames', () => {
  it('carries the bound effort over only when the new model reports that level', () => {
    // `high` exists on sonnet but not on opus: it must be dropped, not sent to a model that would
    // reject it.
    expect(modelIntent(dev(), 'task', 'claude-opus-5')).toEqual({
      type: 'setRoleBinding',
      role: 'task',
      profile: 'default',
      model: 'claude-opus-5',
    });
    // A model with no effort levels at all: same — no level rides along.
    expect(modelIntent(dev(), 'task', 'claude-haiku-4-5')).toEqual({
      type: 'setRoleBinding',
      role: 'task',
      profile: 'default',
      model: 'claude-haiku-4-5',
    });
  });

  it('keeps the level when the new model does report it', () => {
    const d = dev();
    d.roles[0] = { role: 'task', profile: 'default', model: 'claude-sonnet-4-5', effort: 'low' };
    expect(modelIntent(d, 'task', 'claude-opus-5')).toEqual({
      type: 'setRoleBinding',
      role: 'task',
      profile: 'default',
      model: 'claude-opus-5',
      effort: 'low',
    });
  });

  it('sends the picked level with its model, and no effort key at all for “cli default”', () => {
    expect(effortIntent(dev(), 'task', { model: 'claude-sonnet-4-5', effort: 'max' })).toEqual({
      type: 'setRoleBinding',
      role: 'task',
      profile: 'default',
      model: 'claude-sonnet-4-5',
      effort: 'max',
    });
    const cliDefault = effortIntent(dev(), 'task', { model: 'claude-sonnet-4-5', effort: '' });
    expect(cliDefault).toEqual({
      type: 'setRoleBinding',
      role: 'task',
      profile: 'default',
      model: 'claude-sonnet-4-5',
    });
    expect(cliDefault && 'effort' in cliDefault).toBe(false);
  });

  it('changes nothing for a lane with no profile bound', () => {
    expect(modelIntent(dev(), 'triage', 'claude-opus-5')).toBeNull();
    expect(effortIntent(dev(), 'triage', { model: 'claude-opus-5', effort: 'low' })).toBeNull();
    expect(modelIntent(undefined, 'task', 'claude-opus-5')).toBeNull();
  });
});
