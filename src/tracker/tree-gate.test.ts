import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SEED } from './recipes/seed.ts';
import { uncommittedFiles } from './tree-gate.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'tree-gate-'));

describe('uncommitted files come from the VCS recipe', () => {
  it('a fake recipe is what gets asked', () => {
    const vcs = { ...SEED.vcs, uncommitted: [['sh', '-c', 'echo a.ts'], ['sh', '-c', 'printf "b.ts\\n.guide/x\\n"']] };
    expect(uncommittedFiles(dir(), vcs)).toEqual(['a.ts', 'b.ts']);
  });

  it('no recipe: unrun (null), not clean', () => {
    expect(uncommittedFiles(dir(), { ...SEED.vcs, uncommitted: [] })).toBeNull();
  });

  it('a failing command: unrun (null)', () => {
    expect(uncommittedFiles(dir(), { ...SEED.vcs, uncommitted: [['sh', '-c', 'exit 3']] })).toBeNull();
  });
});
