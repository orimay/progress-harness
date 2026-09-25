import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  FallbackRule,
  Profile,
  RoleBinding,
  WorkerRole,
} from '../shared/protocol.ts';
import {
  MAX_MIGRATED_STEPS,
  migrateLaneChains,
  moveStep,
  readLaneChains,
  stepsFor,
  withSteps,
} from './lane-chains.ts';
import { resolveAssignments } from './assignments.ts';

/**
 * ONE ORDERED CHAIN PER LANE — user ruling, 2026-09-24: "each lane should have its own set of
 * profile/model fallbacks … Triage lane: work/sonnet-5, personal/sonnet-5, opencode/big-pickle,
 * opencode/muse-spark-1.3."
 *
 * Two promises are pinned here, and they are the two the settings file has to keep:
 *
 *   1. WHAT A STORED CHAIN MEANS — including the rows that are dropped as they are read, because
 *      that is where "no preselected model" is actually enforced against a settings file a person
 *      may have edited by hand.
 *   2. WHAT THE OLD SETTINGS BECOME. A user with `roles` + `fallbacks` configured keeps the chain
 *      they had, and nothing of theirs is destroyed on the way — both old keys stay where they are.
 */

const ALL_ROLES: WorkerRole[] = ['triage', 'task', 'validate'];

const work: Profile = {
  name: 'claude:work',
  backend: 'claude',
  models: ['claude-sonnet-5'],
};
const personal: Profile = {
  name: 'claude:personal',
  backend: 'claude',
  models: ['claude-sonnet-5'],
};
const oc: Profile = {
  name: 'OC',
  backend: 'opencode',
  models: ['opencode/big-pickle', 'opencode/muse-spark-1.3'],
};
const profiles = [work, personal, oc];

const migrate = (roles: RoleBinding[], fallbacks: FallbackRule[] = []) =>
  migrateLaneChains({
    roles,
    fallbacks,
    profiles,
    allRoles: ALL_ROLES,
    defaultModel: 'claude-opus-5',
  });

describe('what a stored chain means', () => {
  it('keeps the steps in the order they were written, per lane', () => {
    const chains = readLaneChains([
      {
        role: 'triage',
        steps: [
          { profile: 'claude:work', model: 'claude-sonnet-5' },
          { profile: 'OC', model: 'opencode/big-pickle' },
        ],
      },
    ]);
    expect(stepsFor(chains, 'triage').map(s => s.profile)).toEqual([
      'claude:work',
      'OC',
    ]);
    expect(stepsFor(chains, 'task')).toEqual([]);
  });

  /** USER RULING, 2026-09-24: "Must be no preselected model on account, user must always pick
   *  manually, then it is saved." A row with an account and no model is not repaired from a roster
   *  — it is dropped, and the rows around it keep their order. */
  it('drops a step with no model rather than completing it', () => {
    const chains = readLaneChains([
      {
        role: 'task',
        steps: [
          { profile: 'claude:work' },
          { profile: 'claude:work', model: '' },
          { profile: '', model: 'claude-sonnet-5' },
          { profile: 'claude:personal', model: 'claude-sonnet-5' },
        ],
      },
    ]);
    expect(stepsFor(chains, 'task')).toEqual([
      { profile: 'claude:personal', model: 'claude-sonnet-5' },
    ]);
  });

  it('keeps the effort and the off switch, and invents neither', () => {
    const [chain] = readLaneChains([
      {
        role: 'task',
        steps: [
          {
            profile: 'claude:work',
            model: 'claude-sonnet-5',
            effort: 'high',
            off: true,
          },
          {
            profile: 'claude:personal',
            model: 'claude-sonnet-5',
            off: false,
            effort: '',
          },
        ],
      },
    ]);
    expect(chain.steps).toEqual([
      {
        profile: 'claude:work',
        model: 'claude-sonnet-5',
        effort: 'high',
        off: true,
      },
      { profile: 'claude:personal', model: 'claude-sonnet-5' },
    ]);
  });

  it('ignores anything that is not a lane, and a second chain for a lane it already read', () => {
    const chains = readLaneChains([
      'nonsense',
      {
        role: 'reviewer',
        steps: [{ profile: 'claude:work', model: 'claude-sonnet-5' }],
      },
      {
        role: 'task',
        steps: [{ profile: 'claude:work', model: 'claude-sonnet-5' }],
      },
      {
        role: 'task',
        steps: [{ profile: 'claude:personal', model: 'claude-sonnet-5' }],
      },
      { role: 'validate' },
    ]);
    expect(chains.map(c => c.role)).toEqual(['task', 'validate']);
    expect(stepsFor(chains, 'task')[0].profile).toBe('claude:work');
    expect(stepsFor(chains, 'validate')).toEqual([]);
  });

  it('reads the judge’s own chain, so it can run a cheaper account than validate', () => {
    // User ask, 2026-09-26: "Judge should have own lane … so that we could assign cheap agent".
    const chains = readLaneChains([
      { role: 'validate', steps: [{ profile: 'claude:work', model: 'claude-opus-5-5' }] },
      { role: 'judge', steps: [{ profile: 'OC', model: 'opencode/big-pickle' }] },
    ]);
    expect(stepsFor(chains, 'judge')).toEqual([{ profile: 'OC', model: 'opencode/big-pickle' }]);
    expect(stepsFor(chains, 'validate')[0].model).toBe('claude-opus-5-5');
    expect(
      resolveAssignments({
        profiles,
        chains,
        allRoles: ['judge'],
        defaultModel: 'claude-sonnet-5',
      }).judge,
    ).toMatchObject({ role: 'judge', model: 'opencode/big-pickle' });
  });

  it('reads a value that is not a list at all as no chains', () => {
    expect(readLaneChains(undefined)).toEqual([]);
    expect(readLaneChains({ role: 'task' })).toEqual([]);
  });
});

describe('editing one lane', () => {
  const base = readLaneChains([
    {
      role: 'task',
      steps: [{ profile: 'claude:work', model: 'claude-sonnet-5' }],
    },
  ]);

  it('replaces one lane’s steps and leaves the others alone', () => {
    const next = withSteps([...base, { role: 'triage', steps: [] }], 'task', [
      { profile: 'OC', model: 'opencode/big-pickle' },
    ]);
    expect(stepsFor(next, 'task')[0].profile).toBe('OC');
    expect(next.map(c => c.role)).toEqual(['task', 'triage']);
  });

  it('gives a lane that had no chain one', () => {
    const next = withSteps(base, 'validate', [
      { profile: 'claude:work', model: 'claude-sonnet-5' },
    ]);
    expect(next.map(c => c.role)).toEqual(['task', 'validate']);
  });

  it('lifts a row and drops it where it was asked to go', () => {
    const steps = [
      { profile: 'a', model: '1' },
      { profile: 'b', model: '2' },
      { profile: 'c', model: '3' },
    ];
    expect(moveStep(steps, 2, 0).map(s => s.profile)).toEqual(['c', 'a', 'b']);
    expect(moveStep(steps, 0, 2).map(s => s.profile)).toEqual(['b', 'c', 'a']);
  });

  /** A stale click must never reorder something else — the row it named is gone, so nothing moves. */
  it('leaves the chain untouched for a position it does not have', () => {
    const steps = [{ profile: 'a', model: '1' }];
    expect(moveStep(steps, 0, 3)).toEqual(steps);
    expect(moveStep(steps, 4, 0)).toEqual(steps);
    expect(moveStep(steps, 0, 0)).toEqual(steps);
  });
});

describe('bringing the old roles and fallback graph forward', () => {
  it('walks the graph from each lane’s binding into one list', () => {
    const chains = migrate(
      [
        { role: 'triage', profile: 'claude:work', model: 'claude-sonnet-5' },
        {
          role: 'task',
          profile: 'OC',
          model: 'opencode/big-pickle',
          effort: 'high',
        },
      ],
      [
        { from: 'claude:work', to: 'claude:personal' },
        { from: 'claude:personal', to: 'OC', toModel: 'opencode/big-pickle' },
        {
          from: 'OC',
          fromModel: 'opencode/big-pickle',
          to: 'OC',
          toModel: 'opencode/muse-spark-1.3',
        },
      ],
    );
    expect(stepsFor(chains, 'triage')).toEqual([
      { profile: 'claude:work', model: 'claude-sonnet-5' },
      { profile: 'claude:personal', model: 'claude-sonnet-5' },
      { profile: 'OC', model: 'opencode/big-pickle' },
      { profile: 'OC', model: 'opencode/muse-spark-1.3' },
    ]);
    // The lane's own effort rides on its first step, and the task lane joins the same graph one
    // pair further along.
    expect(stepsFor(chains, 'task')).toEqual([
      { profile: 'OC', model: 'opencode/big-pickle', effort: 'high' },
      { profile: 'OC', model: 'opencode/muse-spark-1.3' },
    ]);
  });

  /** The order `ruleFor` read them in: a rule naming the model outranks the profile-wide one, so a
   *  user who had both keeps the chain they were actually getting. */
  it('prefers the rule for the exact model over the profile-wide one', () => {
    const chains = migrate(
      [{ role: 'task', profile: 'claude:work', model: 'claude-sonnet-5' }],
      [
        { from: 'claude:work', to: 'claude:personal' },
        {
          from: 'claude:work',
          fromModel: 'claude-sonnet-5',
          to: 'OC',
          toModel: 'opencode/big-pickle',
        },
      ],
    );
    expect(stepsFor(chains, 'task').map(s => s.profile)).toEqual([
      'claude:work',
      'OC',
    ]);
  });

  it('carries a rule’s effort onto the step it produced', () => {
    const chains = migrate(
      [{ role: 'task', profile: 'claude:work', model: 'claude-sonnet-5' }],
      [{ from: 'claude:work', to: 'claude:personal', effort: 'low' }],
    );
    expect(stepsFor(chains, 'task')[1]).toEqual({
      profile: 'claude:personal',
      model: 'claude-sonnet-5',
      effort: 'low',
    });
  });

  /** A graph could loop; a list cannot. The loop ends where the walk used to end — at the pair it
   *  had already visited — so the chain the user gets is the chain the old walk would have run. */
  it('ends a loop at the pair it has already seen', () => {
    const chains = migrate(
      [{ role: 'task', profile: 'claude:work', model: 'claude-sonnet-5' }],
      [
        { from: 'claude:work', to: 'claude:personal' },
        { from: 'claude:personal', to: 'claude:work' },
      ],
    );
    expect(stepsFor(chains, 'task')).toEqual([
      { profile: 'claude:work', model: 'claude-sonnet-5' },
      { profile: 'claude:personal', model: 'claude-sonnet-5' },
    ]);
  });

  it('never writes a chain longer than the old walk would follow', () => {
    const many: Profile[] = Array.from({ length: 20 }, (_, i) => ({
      name: `p${i}`,
      backend: 'claude',
      models: [`m${i}`],
    }));
    const chains = migrateLaneChains({
      roles: [{ role: 'task', profile: 'p0', model: 'm0' }],
      fallbacks: many
        .slice(0, -1)
        .map((p, i) => ({ from: p.name, to: `p${i + 1}` })),
      profiles: many,
      allRoles: ALL_ROLES,
      defaultModel: 'claude-opus-5',
    });
    expect(stepsFor(chains, 'task')).toHaveLength(MAX_MIGRATED_STEPS + 1);
  });

  it('stops at a rule the old walk refused to follow', () => {
    // An account that is gone, and a cross-CLI rule naming no model: neither could ever run.
    expect(
      stepsFor(
        migrate(
          [{ role: 'task', profile: 'claude:work', model: 'claude-sonnet-5' }],
          [{ from: 'claude:work', to: 'deleted-account' }],
        ),
        'task',
      ),
    ).toEqual([{ profile: 'claude:work', model: 'claude-sonnet-5' }]);
    expect(
      stepsFor(
        migrate(
          [{ role: 'task', profile: 'claude:work', model: 'claude-sonnet-5' }],
          [{ from: 'claude:work', to: 'OC' }],
        ),
        'task',
      ),
    ).toEqual([{ profile: 'claude:work', model: 'claude-sonnet-5' }]);
  });

  /**
   * A LANE THAT NEVER RAN STAYS UNRUN. `off` was the old way of saying so, and a binding with no
   * model never started a worker either — inventing a first step for either would re-create the
   * very fault the no-preselect ruling was made about, at migration time where nobody is watching.
   */
  it('leaves a lane empty when it was off, unbound, modelless or on a deleted account', () => {
    const chains = migrate(
      [
        { role: 'triage', profile: 'off' },
        { role: 'task', profile: 'claude:work' },
        {
          role: 'validate',
          profile: 'deleted-account',
          model: 'claude-sonnet-5',
        },
      ],
      [{ from: 'claude:work', to: 'claude:personal' }],
    );
    expect(chains).toEqual([
      { role: 'triage', steps: [] },
      { role: 'task', steps: [] },
      { role: 'validate', steps: [] },
    ]);
  });

  it('gives every lane a chain, so nothing reads as "never migrated"', () => {
    expect(migrate([]).map(c => c.role)).toEqual(ALL_ROLES);
  });
});

describe('the host migrates once and destroys nothing', () => {
  // `loadLaneChains` and its writer need `vscode`, so this is a source walk.
  const src = readFileSync(join(import.meta.dirname, 'profiles.ts'), 'utf8');
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it('writes the migration only when the setting has never been set, in any scope', () => {
    const fn = src.slice(
      src.indexOf('export async function migrateLaneChainsOnce'),
    );
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('workspaceFolderValue !== undefined');
    expect(body).toContain('workspaceValue !== undefined');
    expect(body).toContain('globalValue !== undefined');
    expect(body).toContain('saveLaneChains(migratedChains())');
  });

  /** `laneChains: []` is a user who emptied every lane, and it is NOT the same as never having had
   *  the setting — only the second migrates. */
  it('reads an empty stored value as an answer, not as an absence', () => {
    const fn = src.slice(src.indexOf('export function loadLaneChains'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain(
      'if (stored === undefined) return migratedChains();',
    );
  });

  it('leaves the old keys exactly where they are', () => {
    expect(src).not.toMatch(/update\('roles'/);
    expect(src).not.toMatch(/update\('fallbacks'/);
  });

  it('runs the migration at activation, and carries on when the write fails', () => {
    expect(host).toContain('void migrateLaneChainsOnce()');
    expect(host).toMatch(/migrateLaneChainsOnce\(\)[\s\S]{0,200}catch/);
  });
});
