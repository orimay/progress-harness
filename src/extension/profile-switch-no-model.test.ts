import { describe, expect, it } from 'vitest';
import type { Profile, RoleBinding, WorkerRole } from '../shared/protocol.ts';
import { isReady, profileIntent } from '../webview/useBoard.ts';
import { resolveAssignments } from './assignments.ts';

/**
 * SWITCHING THE ACCOUNT MUST NOT PICK A MODEL — and must not start a worker on one.
 *
 * Both halves of that promise are here because either one alone is worthless. The Profiles tab used
 * to send the first model of the new backend's roster along with the account (claude-fable-5, at
 * the head of the claude list), so choosing an account re-pointed the lane at a model nobody asked
 * for and the next spawn started spending on it. Sending no model fixes what the picker SHOWS; it
 * is `resolveAssignments` that decides what RUNS, and it used to fill the same gap in from
 * `profile.models[0] ?? defaultModel` — the very same Fable. So the frame carries no model, and a
 * stored binding without one resolves to no assignment at all: the lane stays unrun, exactly as
 * `off` does, until the user picks a model.
 */

const ALL_ROLES: WorkerRole[] = ['triage', 'task', 'validate'];
const PROFILE: Profile = { name: 'work', backend: 'claude', models: [] };

function resolve(roles: RoleBinding[]) {
  return resolveAssignments({
    profiles: [PROFILE],
    roles,
    activeProfile: 'work',
    allRoles: ALL_ROLES,
    defaultModel: 'claude-fable-5',
  });
}

describe('a profile switch leaves the model unset', () => {
  it('sends the account and nothing else — no model rides along', () => {
    const intent = profileIntent('task', 'work');
    expect(intent).toEqual({ type: 'setRoleBinding', role: 'task', profile: 'work' });
    expect('model' in intent).toBe(false);
    expect('effort' in intent).toBe(false);
  });

  it('starts no worker for a binding that names an account but no model', () => {
    // Exactly what the switch above stores: profile set, model absent.
    expect(resolve([{ role: 'task', profile: 'work' }]).task).toBeUndefined();
    // The model the old code would have guessed here is the host's default — pinned so a
    // re-introduced fallback fails rather than silently spending on it.
    expect(resolve([{ role: 'task', profile: 'work' }]).task?.model).not.toBe('claude-fable-5');
  });

  it('runs the lane once a model is picked, and leaves the other lanes where they were', () => {
    const roles: RoleBinding[] = [
      { role: 'task', profile: 'work' },
      { role: 'triage', profile: 'work', model: 'claude-sonnet-4-6' },
    ];
    expect(resolve(roles).task).toBeUndefined();
    expect(resolve(roles).triage?.model).toBe('claude-sonnet-4-6');

    roles[0] = { role: 'task', profile: 'work', model: 'claude-opus-5' };
    expect(resolve(roles).task?.model).toBe('claude-opus-5');
    expect(resolve(roles).task?.profile).toEqual(PROFILE);
  });

  it('does not call the board ready while a needed lane has no model', () => {
    // The board hides its "not ready to run" banner on `isReady`, so a lane the host refuses to
    // spawn must not read as ready — that banner is the only thing on the Board that says why
    // nothing starts.
    const dev = (task: RoleBinding): NonNullable<Parameters<typeof isReady>[0]> => ({
      guideCmd: 'in-process tracker',
      model: 'claude-opus-5',
      profiles: [PROFILE],
      roles: [task, { role: 'triage', profile: 'work', model: 'claude-opus-5' }],
      activeProfile: 'work',
      accounts: [],
      fallbacks: [],
      disabledProfiles: [],
      observedIncapable: [],
      modelChoices: [],
      modelsLoading: false,
      opencodeAvailable: false,
      opencodePath: null,
      validateEnabled: false,
      watchEnabled: true,
    });
    expect(isReady(dev({ role: 'task', profile: 'work' }))).toBe(false);
    expect(isReady(dev({ role: 'task', profile: 'work', model: 'claude-opus-5' }))).toBe(true);
  });

  it('still falls back for a role with NO binding of its own', () => {
    // Untouched path: a role the user never bound runs as the active profile on the default model,
    // which is how a fresh workspace works at all.
    expect(resolve([{ role: 'task', profile: 'work', model: 'claude-opus-5' }]).validate).toEqual({
      role: 'validate',
      profile: PROFILE,
      model: 'claude-fable-5',
      effort: undefined,
    });
  });
});
