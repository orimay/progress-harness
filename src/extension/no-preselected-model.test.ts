import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LaneChain, Profile, WorkerRole } from '../shared/protocol.ts';
import { resolveAssignments } from './assignments.ts';
import { readLaneChains } from './lane-chains.ts';

/**
 * NOTHING PICKS A MODEL EXCEPT THE USER.
 *
 * USER RULING, 2026-09-24: _"profile selects some models by default. This made OpenCode select
 * Fable by default which burned my tokens in a moment. Must be no preselected model on account,
 * user must always pick manually, then it is saved."_
 *
 * MEASURED THE SAME DAY (`.guide/harness.log`, 18:12:46): `judge: OC (claude-fable-5) could not be
 * run`. Nobody had ever chosen that pair. It came from two defaults stacked on each other — the
 * settings layer synthesising a binding per lane out of `loadProfiles()[0]` and `DEFAULT_MODELS[0]`
 * when nothing was stored, and `resolveAssignments` filling an absent model from the roster head.
 * The stored profiles happened to begin with an opencode account, so all three lanes ran as
 * opencode on a claude model id: an account the user had not defaulted to, on a model that account
 * cannot even run, while the account the Profiles tab labels "default for unbound roles" sat unused.
 *
 * Every half is pinned here, because any default alone re-creates the whole fault — and a chain
 * makes room for one more: a STEP with no model is not a step, and is dropped as it is read rather
 * than completed from a roster.
 */

const ALL_ROLES: WorkerRole[] = ['triage', 'task', 'validate'];
const OC: Profile = { name: 'OC', backend: 'opencode', models: [] };
const PERSONAL: Profile = { name: 'claude:personal', backend: 'claude', models: [] };

const resolve = (chains: LaneChain[]) =>
  resolveAssignments({
    profiles: [OC, PERSONAL],
    chains,
    allRoles: ALL_ROLES,
    defaultModel: 'claude-fable-5',
  });

describe('a lane with no chain runs nothing at all', () => {
  it('starts no worker when no step was ever stored for the lane', () => {
    expect(resolve([])).toEqual({});
  });

  it('never reads the head of the stored list as the account the user defaulted to', () => {
    // The exact shape of the measured fault: no chains at all, an opencode account stored first.
    // The old code ran every lane as `OC` on `claude-fable-5`.
    expect(resolve([{ role: 'task', steps: [] }])).toEqual({});
  });

  it('runs the lane the user DID fill in, and only that one', () => {
    const got = resolve([
      { role: 'task', steps: [{ profile: 'claude:personal', model: 'claude-opus-5' }] },
    ]);
    expect(got.task).toMatchObject({ profile: PERSONAL, model: 'claude-opus-5' });
    expect(got.triage).toBeUndefined();
    expect(got.validate).toBeUndefined();
  });
});

describe('a step with no model is not a step', () => {
  it('is dropped as the chain is read, rather than completed from a roster', () => {
    const chains = readLaneChains([
      { role: 'task', steps: [{ profile: 'OC' }, { profile: 'claude:personal', model: 'claude-opus-5' }] },
    ]);
    expect(chains).toEqual([
      { role: 'task', steps: [{ profile: 'claude:personal', model: 'claude-opus-5' }] },
    ]);
    // And what survives is what runs: the lane starts on the step the user completed, never on the
    // account whose model they had not picked yet.
    expect(resolve(chains).task?.profile).toEqual(PERSONAL);
  });
});

describe('the settings layer invents no chains either', () => {
  // `loadLaneChains` needs `vscode`, so this is a source walk — the same approach the wiring tests
  // take.
  const src = readFileSync(join(__dirname, 'profiles.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export function loadLaneChains'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));

  it('returns what was stored, and only migrates what the user had before', () => {
    expect(body).not.toContain('ALL_ROLES.map');
    expect(body).not.toContain('DEFAULT_MODELS');
    expect(body).toContain('readLaneChains(stored)');
  });
});
