import { SEED } from './recipes/seed.ts';
import { describe, expect, it } from 'vitest';
import { isWeakCheck } from './skip-validation.ts';

const CMD = 'npx faketest run src/tracker/skip-validation.test.ts';

describe('what counts as a weak check', () => {
  it('flags commands that only search, print, count or read history', () => {
    for (const c of [
      'grep -c foo src/a.ts',
      'cd /x && rg -n foo src | wc -l',
      'test -f src/a.ts && cat src/a.ts',
      `${SEED.vcs.name} diff --stat HEAD`,
      `${SEED.vcs.name} log -1`,
      'n=$(grep -c foo a.ts); test "$n" -gt 0',
    ])
      expect(isWeakCheck(c)).toBe(true);
  });

  it('passes commands that run the work, even mixed with reads', () => {
    for (const c of [
      CMD,
      'npm run build',
      'cd /x && npx faketest run a.test.ts | grep -q passed',
      'node scripts/check.mjs',
      `${SEED.vcs.name} commit -m x`,
    ])
      expect(isWeakCheck(c)).toBe(false);
  });
});
