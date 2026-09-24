import { describe, expect, it } from 'vitest';
import { ruleTargetNotIn, rulesSourcedFrom, rulesTargeting } from './fallback-rules.ts';
import type { FallbackRule } from '../shared/protocol.ts';

/**
 * The write side of a fallback rule, pure so it is assertable without the `vscode` import the
 * writers in `profiles.ts` carry (the same split `accounts.ts` makes). WHAT it guards:
 *
 * a rule whose `to` names no stored profile freezes the first time it is walked — the lane refuses
 * with "names a profile that does not exist" and every fellow lane on that account stops with it
 * (measured 2026-09-24: a week of a healthy personal account spending nothing while a stale rule
 * sat beside a `profiles` list that no longer had its target). The write never creates it and the
 * delete never leaves it behind: both are one check, and both are here.
 */

const rule = (from: string, to: string): FallbackRule => ({ from, to });

const chain: FallbackRule[] = [
  rule('claude:work', 'claude:personal'),
  rule('claude:personal', 'opencode'),
  rule('opencode', 'claude:work'), // the loop the walk's `seen` guard exists for
];

describe('ruleTargetNotIn — a rule may only name a stored profile', () => {
  const stored = ['claude:work', 'claude:personal', 'opencode'];

  it('allows a target that is a stored profile', () => {
    expect(ruleTargetNotIn(rule('claude:work', 'claude:personal'), stored)).toBeUndefined();
  });

  it('allows the delete gesture — `to === ""` names nothing', () => {
    expect(ruleTargetNotIn(rule('claude:work', ''), stored)).toBeUndefined();
  });

  it('refuses a target that is no stored profile, naming the rule', () => {
    const problem = ruleTargetNotIn(rule('claude:work', 'gone'), stored);
    expect(problem).toContain('claude:work → gone');
    expect(problem).toContain('not a profile');
  });

  it('refuses a rule at every hop of a chain, not only from the bound profile — no stored profile, however deep, may be the thing a rule points at', () => {
    const problem = ruleTargetNotIn(rule('opencode', 'gone'), stored);
    expect(problem).toContain('opencode → gone');
  });
});

describe('rulesTargeting — the rules a delete must not orphan', () => {
  it('names only the rules that point AT the account', () => {
    const target = rulesTargeting(chain, 'claude:work');
    expect(target.map(r => r.from)).toEqual(['opencode']);
  });

  it('is empty when nothing points at the account — the account is freely deletable', () => {
    expect(rulesTargeting(chain, 'spare')).toEqual([]);
  });

  it('treats the delete gesture (to === "") as naming nothing, so a half-written rule never blocks a delete', () => {
    const withEmpty = [...chain, rule('claude:work', '')];
    expect(rulesTargeting(withEmpty, 'claude:work')).toEqual([rule('opencode', 'claude:work')]);
  });
});

describe('rulesSourcedFrom — what dies with the account it fed', () => {
  it('finds the rules whose `from` is the account being deleted', () => {
    expect(rulesSourcedFrom(chain, 'claude:work').map(r => r.to)).toEqual(['claude:personal']);
  });
});

describe('the week-of-nothing scenario, closed at both ends', () => {
  const stored = ['claude:personal', 'opencode'];

  it('the write side refuses to create the stale rule in the first place', () => {
    expect(ruleTargetNotIn(rule('claude:personal', 'claude:work'), stored)).toMatch(
      /claude:work.*not a profile/,
    );
  });

  it('and a delete now refuses to leave one behind, naming the rule the user must repoint first', () => {
    const stillTargeting = rulesTargeting(
      [rule('claude:personal', 'claude:work'), rule('claude:work', 'opencode')],
      'claude:work',
    );
    expect(stillTargeting.map(r => r.from)).toEqual(['claude:personal']);
  });
});