import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LaneChain, Profile, WorkerRole } from '../shared/protocol.ts';
import { isReady, modelIntent } from '../webview/useBoard.ts';
import { resolveAssignments } from './assignments.ts';
import { readLaneChains } from './lane-chains.ts';

/**
 * SWITCHING THE ACCOUNT MUST NOT PICK A MODEL — and must not start a worker on one.
 *
 * Both halves of that promise are here because either one alone is worthless. The Profiles tab used
 * to send the first model of the new backend's roster along with the account (claude-fable-5, at
 * the head of the claude list), so choosing an account re-pointed the lane at a model nobody asked
 * for and the next spawn started spending on it. Sending no model fixes what the picker SHOWS; it
 * is `resolveAssignments` that decides what RUNS, and it used to fill the same gap in from
 * `profile.models[0] ?? defaultModel` — the very same Fable.
 *
 * With a chain there is nothing left to send: an account picked with no model yet is a DRAFT in the
 * card, it reaches settings only once it names both, and a stored step missing one is dropped as
 * the chain is read. The lane stays unrun until the user picks a model.
 */

const ALL_ROLES: WorkerRole[] = ['triage', 'task', 'validate'];
const PROFILE: Profile = { name: 'work', backend: 'claude', models: [] };

function resolve(chains: LaneChain[]) {
  return resolveAssignments({
    profiles: [PROFILE],
    chains,
    allRoles: ALL_ROLES,
    defaultModel: 'claude-fable-5',
  });
}

describe('a profile switch leaves the model unset', () => {
  // The card holds the draft, so this is a source walk — the webview has no renderer under vitest.
  const card = readFileSync(
    join(__dirname, '..', 'webview', 'components', 'LaneChainCard.vue'),
    'utf8',
  );
  const onProfile = card.slice(card.indexOf('const onProfile'), card.indexOf('const onModel'));

  it('sends nothing at all when an account is picked — the row waits for its model', () => {
    expect(onProfile).toContain('drafts.value');
    expect(onProfile).not.toContain('props.send');
  });

  it('sends the step only once both halves are named', () => {
    expect(modelIntent({ dev: undefined, role: 'task', index: 0, profile: 'work', model: 'claude-opus-5' })).toEqual({
      type: 'setLaneStep',
      role: 'task',
      index: 0,
      profile: 'work',
      model: 'claude-opus-5',
    });
  });

  it('starts no worker for a stored step that names an account but no model', () => {
    const chains = readLaneChains([{ role: 'task', steps: [{ profile: 'work' }] }]);
    expect(resolve(chains).task).toBeUndefined();
    // The model the old code would have guessed here is the host's default — pinned so a
    // re-introduced fallback fails rather than silently spending on it.
    expect(resolve(chains).task?.model).not.toBe('claude-fable-5');
  });

  it('runs the lane once a model is picked, and leaves the other lanes where they were', () => {
    const chains = readLaneChains([
      { role: 'task', steps: [{ profile: 'work' }] },
      { role: 'triage', steps: [{ profile: 'work', model: 'claude-sonnet-4-6' }] },
    ]);
    expect(resolve(chains).task).toBeUndefined();
    expect(resolve(chains).triage?.model).toBe('claude-sonnet-4-6');

    const filled = readLaneChains([
      { role: 'task', steps: [{ profile: 'work', model: 'claude-opus-5' }] },
    ]);
    expect(resolve(filled).task?.model).toBe('claude-opus-5');
    expect(resolve(filled).task?.profile).toEqual(PROFILE);
  });

  it('does not call the board ready while a needed lane has no model', () => {
    // The board hides its "not ready to run" banner on `isReady`, so a lane the host refuses to
    // spawn must not read as ready — that banner is the only thing on the Board that says why
    // nothing starts.
    const dev = (steps: unknown[]): NonNullable<Parameters<typeof isReady>[0]> => ({
      guideCmd: 'in-process tracker',
      model: 'claude-opus-5',
      profiles: [PROFILE],
      laneChains: readLaneChains([
        { role: 'task', steps },
        { role: 'triage', steps: [{ profile: 'work', model: 'claude-opus-5' }] },
      ]),
      activeProfile: 'work',
      accounts: [],
      disabledProfiles: [],
      observedIncapable: [],
      modelChoices: [],
      modelsLoading: false,
      backends: [
        { id: 'claude', label: 'Claude Code', path: '/usr/local/bin/claude', addsAccounts: true },
        { id: 'opencode', label: 'opencode', path: null, addsAccounts: false },
      ],
      validateEnabled: false,
      watchEnabled: true,
      notifications: { allTasksDone: true, responses: true, questions: true },
    });
    expect(isReady(dev([{ profile: 'work' }]))).toBe(false);
    expect(isReady(dev([{ profile: 'work', model: 'claude-opus-5' }]))).toBe(true);
  });

  it('runs nothing for a lane with NO chain of its own', () => {
    // USER RULING, 2026-09-24: "Must be no preselected model on account, user must always pick
    // manually." This path used to run an unbound lane on the active profile at the DEFAULT model —
    // the same claude-fable-5 the rest of this file exists to keep out of a spawn, arriving one
    // layer further in. A lane with no chain is unrun, like a step with no model.
    const chains = readLaneChains([
      { role: 'task', steps: [{ profile: 'work', model: 'claude-opus-5' }] },
    ]);
    expect(resolve(chains).validate).toBeUndefined();
  });
});
