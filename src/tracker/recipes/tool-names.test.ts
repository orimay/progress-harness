import { afterEach, describe, expect, it } from 'vitest';
import { useRecipes } from '../checkspace.ts';
import { noteMeasuredThen } from '../dx-notes.ts';
import { unreportedTestRun } from '../gate.ts';
import { SEED } from './seed.ts';

afterEach(() => useRecipes(SEED));

describe('tool names come from recipe data', () => {
  it('seed: its runner and `bun test` are runners, a silent run is refused', () => {
    expect(unreportedTestRun(`npx ${SEED.testRunners[0]} run a.test.ts`, '')).toBeDefined();
    expect(unreportedTestRun('bun test a', '')).toBeDefined();
    expect(unreportedTestRun('bun run a', '')).toBeUndefined();
    expect(unreportedTestRun('faketest a', '')).toBeUndefined();
  });

  it('swapping recipes changes the detected runner', () => {
    useRecipes({ ...SEED, testRunners: ['faketest'], testSubcommandRunners: ['fk'] });
    expect(unreportedTestRun('faketest a', '')).toBeDefined();
    expect(unreportedTestRun('fk test a', '')).toBeDefined();
    expect(unreportedTestRun(`npx ${SEED.testRunners[0]} run a`, '')).toBeUndefined();
    expect(unreportedTestRun('bun test a', '')).toBeUndefined();
  });

  it('swapping recipes changes which backticked command counts as a re-measure recipe', () => {
    const note = '3 tests failed, see `faketool check`';
    expect(noteMeasuredThen(note)).toBe(true);
    useRecipes({ ...SEED, cliTools: ['faketool'] });
    expect(noteMeasuredThen(note)).toBe(false);
    expect(noteMeasuredThen('3 tests failed, see `npm test`')).toBe(true);
  });
});
