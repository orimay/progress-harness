import { describe, expect, it } from 'vitest';
import { isTestPath, isWeakCheck, skipValidation } from './skip-validation.ts';

/**
 * The rule that decides whether a validator is spawned at all. It is worth spelling out in tests
 * because it is a rule about COST on one side and about the one thing the lane exists for on the
 * other: every false "skip" here is a self-assessed change landing unjudged.
 */

const CMD = 'npx vitest run src/tracker/skip-validation.test.ts';

describe('what counts as a test file', () => {
  it('recognises the shapes this repo and its neighbours actually use', () => {
    for (const p of [
      'src/tracker/step.test.ts',
      'src/webview/useBoard.spec.tsx',
      'tests/smoke.js',
      '__tests__/thing.mjs',
      'pkg/thing_test.go',
      'api/test_client.py',
      'spec/models/user_spec.rb',
    ])
      expect(isTestPath(p)).toBe(true);
  });

  it('does not mistake ordinary source for a test', () => {
    for (const p of [
      'src/tracker/step.ts',
      'src/latest/contest.ts',
      'docs/testing.md',
      'src/protest/index.ts',
    ])
      expect(isTestPath(p)).toBe(false);
  });
});

describe('skipping the validator', () => {
  it('skips when every criterion is a real command and no test moved', () => {
    const d = skipValidation([CMD, CMD], ['src/tracker/step.ts']);
    expect(d.skip).toBe(true);
    expect(d.reason).toContain('2 criteria');
  });

  it('keeps the validator when a criterion rests on judgement, and names which one', () => {
    const d = skipValidation([CMD, undefined], ['src/tracker/step.ts']);
    expect(d.skip).toBe(false);
    expect(d.reason).toContain('AC 2');
  });

  it('keeps it when a "check" is a command that cannot fail', () => {
    expect(skipValidation([CMD, 'true'], ['src/a.ts']).skip).toBe(false);
    expect(skipValidation([''], ['src/a.ts']).skip).toBe(false);
  });

  it('keeps it when a check only reads text — grep -c proves a string exists, not behaviour', () => {
    const d = skipValidation([CMD, 'grep -c "isWeakCheck" src/tracker/skip-validation.ts'], [
      'src/tracker/step.ts',
    ]);
    expect(d.skip).toBe(false);
    expect(d.reason).toContain('AC 2');
  });

  it('keeps it when the change touches the tests the checks rest on — the point of the rule', () => {
    const d = skipValidation([CMD], ['src/tracker/step.ts', 'src/tracker/step.test.ts']);
    expect(d.skip).toBe(false);
    expect(d.reason).toContain('step.test.ts');
  });

  it('keeps it when nothing can say what moved — "I cannot tell" is not "nothing did"', () => {
    expect(skipValidation([CMD], null).skip).toBe(false);
  });

  it('keeps it when there are no criteria at all', () => {
    expect(skipValidation([], ['src/a.ts']).skip).toBe(false);
  });
});

describe('what counts as a weak check', () => {
  it('flags commands that only search, print, count or read history', () => {
    for (const c of [
      'grep -c foo src/a.ts',
      'cd /x && rg -n foo src | wc -l',
      'test -f src/a.ts && cat src/a.ts',
      'git diff --stat HEAD',
      'jj log -r @',
      'n=$(grep -c foo a.ts); test "$n" -gt 0',
    ])
      expect(isWeakCheck(c)).toBe(true);
  });

  it('passes commands that run the work, even mixed with reads', () => {
    for (const c of [
      CMD,
      'npm run build',
      'cd /x && npx vitest run a.test.ts | grep -q passed',
      'node scripts/check.mjs',
      'git commit -m x',
    ])
      expect(isWeakCheck(c)).toBe(false);
  });
});
