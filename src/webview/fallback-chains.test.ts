import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, FallbackRule, Profile } from '../shared/protocol.ts';
import { anyLaneCanSee, canSeeImages, fallbackChain, MAX_CHAIN_HOPS } from './useBoard.ts';

/**
 * The Profiles tab draws the chain the HOST will walk, not the one the user meant — so the walk
 * itself is asserted here, including each refusal, because a rule that will be refused at 2am must
 * say so while the user is still looking at the picker.
 */
const claude = (name: string, models = ['claude-opus-5']): Profile => ({
  name,
  backend: 'claude',
  models,
});
const opencode = (name: string, models = ['gpt-5-codex']): Profile => ({
  name,
  backend: 'opencode',
  models,
});

const work = claude('claude:work');
const personal = claude('claude:personal', ['claude-sonnet-5']);
const oc = opencode('opencode', ['big-pickle', 'kimi-k2.6']);

const chain = (fallbacks: FallbackRule[], disabledProfiles: string[] = [], fromModel?: string) =>
  fallbackChain({
    profiles: [work, personal, oc],
    fallbacks,
    disabledProfiles,
    from: 'claude:work',
    fromModel,
  });

describe('fallbackChain', () => {
  it('is empty when nothing is configured — a cap then just means waiting', () => {
    expect(chain([], [])).toEqual([]);
  });

  it('draws every hop, with the model each one runs', () => {
    const hops = chain(
      [
        { from: 'claude:work', to: 'claude:personal' },
        { from: 'claude:personal', to: 'opencode', toModel: 'gpt-5-codex' },
      ],
    );
    expect(hops).toEqual([
      { profile: 'claude:personal', model: 'claude-sonnet-5' },
      { profile: 'opencode', model: 'gpt-5-codex' },
    ]);
  });

  it('prefers the rule for the exact model, as the host does', () => {
    const hops = chain(
      [
        { from: 'claude:work', fromModel: 'claude-opus-5', to: 'opencode', toModel: 'gpt-5-codex' },
        { from: 'claude:work', to: 'claude:personal' },
      ],
      [],
      'claude-opus-5',
    );
    expect(hops.map(h => h.profile)).toEqual(['opencode']);
  });

  // USER RULING, 2026-09-22: "then it is just skipped to a further fallback". A switched-off
  // account is still DRAWN — the user needs to see where the work would have gone — but the walk
  // carries on past it rather than dying there.
  it('draws a switched-off account as skipped and keeps walking', () => {
    const hops = chain(
      [
        { from: 'claude:work', to: 'claude:personal' },
        { from: 'claude:personal', to: 'opencode', toModel: 'gpt-5-codex' },
      ],
      ['claude:personal'],
    );
    expect(hops).toEqual([
      { profile: 'claude:personal', model: 'claude-sonnet-5', skipped: true },
      { profile: 'opencode', model: 'gpt-5-codex' },
    ]);
  });

  // The same account twice is a legal chain now: one model runs out of tokens, the next on the
  // SAME login does not. Only the same profile AND model repeating is a loop.
  it('allows a second hop on the same account with a different model', () => {
    const two = claude('claude:work', ['claude-opus-5', 'claude-sonnet-5']);
    const hops = fallbackChain({
      profiles: [two],
      fallbacks: [
        { from: 'claude:work', fromModel: 'claude-opus-5', to: 'claude:work', toModel: 'claude-sonnet-5' },
      ],
      from: 'claude:work',
      fromModel: 'claude-opus-5',
    });
    expect(hops).toEqual([{ profile: 'claude:work', model: 'claude-sonnet-5' }]);
  });

  it('marks each hop with whether it can read images, when asked', () => {
    const hops = fallbackChain({
      profiles: [work, personal],
      fallbacks: [{ from: 'claude:work', to: 'claude:personal' }],
      from: 'claude:work',
      canSee: (_p, model) => model === 'claude-sonnet-5',
    });
    expect(hops).toEqual([{ profile: 'claude:personal', model: 'claude-sonnet-5', sees: true }]);
  });

  it('marks a rule pointing at an account that is gone', () => {
    const [hop] = chain([{ from: 'claude:work', to: 'gone' }]);
    expect(hop.blocked).toContain('no such account');
  });

  it('marks a cross-CLI rule with no model named', () => {
    const [hop] = chain([{ from: 'claude:work', to: 'opencode' }]);
    expect(hop.blocked).toContain('share no model ids');
  });

  it('stops where a chain loops back', () => {
    const hops = chain(
      [
        { from: 'claude:work', to: 'claude:personal' },
        { from: 'claude:personal', to: 'claude:work' },
      ],
    );
    expect(hops.at(-1)?.blocked).toContain('loops back');
  });

  it('stops a chain longer than the host will follow', () => {
    const many = Array.from({ length: MAX_CHAIN_HOPS + 3 }, (_, i) => claude(`p${i}`));
    const hops = fallbackChain({
      profiles: many,
      fallbacks: many.slice(0, -1).map((p, i) => ({ from: p.name, to: many[i + 1].name })),
      from: 'p0',
    });
    // The hops it will follow, plus the ellipsis row that says the chain goes on past them.
    expect(hops).toHaveLength(MAX_CHAIN_HOPS + 1);
    expect(hops.at(-1)?.blocked).toContain(`${MAX_CHAIN_HOPS} accounts long`);
  });
});

/**
 * SIGHT, as the editor can tell it — the mirror of the host's `modelCan`. Asserted because the
 * paste box refuses files on this answer, and a wrong `false` is a wall in front of a person
 * holding a screenshot.
 */
describe('canSeeImages', () => {
  const dev = (over: Partial<NonNullable<BoardSnapshot['dev']>> = {}) =>
    ({
      profiles: [work, oc],
      roles: [],
      fallbacks: [],
      disabledProfiles: [],
      observedIncapable: [],
      modelChoices: [
        {
          backend: 'opencode',
          models: [
            { id: 'big-pickle', capabilities: ['tool use'] },
            { id: 'kimi-k2.6', capabilities: ['tool use', 'vision'] },
          ],
        },
      ],
      ...over,
    }) as unknown as BoardSnapshot['dev'];

  it('reads the roster the CLI reported', () => {
    expect(canSeeImages(dev(), oc, 'big-pickle')).toBe(false);
    expect(canSeeImages(dev(), oc, 'kimi-k2.6')).toBe(true);
  });

  it('treats a model nobody has described as capable', () => {
    expect(canSeeImages(dev(), oc, 'never-heard-of-it')).toBe(true);
  });

  // USER RULING, 2026-09-22: "if model says its incapable, remember." What was watched outranks
  // what a roster claims.
  it('believes what the model said about itself over the roster', () => {
    const seen = dev({
      observedIncapable: [
        { profile: 'opencode', model: 'kimi-k2.6', capability: 'vision', at: '2026-09-22' },
      ],
    });
    expect(canSeeImages(seen, oc, 'kimi-k2.6')).toBe(false);
  });
});

describe('anyLaneCanSee', () => {
  const base = {
    profiles: [work, oc],
    fallbacks: [],
    disabledProfiles: [],
    observedIncapable: [],
    modelChoices: [
      {
        backend: 'opencode',
        models: [
          { id: 'big-pickle', capabilities: ['tool use'] },
          { id: 'kimi-k2.6', capabilities: ['tool use', 'vision'] },
        ],
      },
      { backend: 'claude', models: [{ id: 'claude-opus-5', capabilities: ['tool use', 'vision'] }] },
    ],
  };
  const dev = (over: Record<string, unknown>) =>
    ({ ...base, ...over }) as unknown as BoardSnapshot['dev'];

  it('is true before anything is bound — there is nothing to judge yet', () => {
    expect(anyLaneCanSee(dev({ roles: [] }))).toBe(true);
  });

  it('is true when a bound model reads images itself', () => {
    expect(anyLaneCanSee(dev({ roles: [{ role: 'work', profile: 'claude:work', model: 'claude-opus-5' }] }))).toBe(true);
  });

  it('is false when every bound model is blind and no chain reaches sight', () => {
    expect(anyLaneCanSee(dev({ roles: [{ role: 'work', profile: 'opencode', model: 'big-pickle' }] }))).toBe(false);
  });

  it('is true when the chain reaches a sighted model on the same account', () => {
    expect(
      anyLaneCanSee(
        dev({
          roles: [{ role: 'work', profile: 'opencode', model: 'big-pickle' }],
          fallbacks: [
            { from: 'opencode', fromModel: 'big-pickle', to: 'opencode', toModel: 'kimi-k2.6' },
          ],
        }),
      ),
    ).toBe(true);
  });

  it('is false when the only sighted hop is on an account that is switched off', () => {
    expect(
      anyLaneCanSee(
        dev({
          roles: [{ role: 'work', profile: 'opencode', model: 'big-pickle' }],
          fallbacks: [
            { from: 'opencode', fromModel: 'big-pickle', to: 'opencode', toModel: 'kimi-k2.6' },
          ],
          disabledProfiles: ['opencode'],
        }),
      ),
    ).toBe(false);
  });
});
