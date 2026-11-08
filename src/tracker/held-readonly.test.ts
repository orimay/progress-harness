import { SEED } from './recipes/seed.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runReadOnly } from './held-readonly.ts';

const roots: string[] = [];

function tree(repo = true): string {
  const root = mkdtempSync(join(tmpdir(), 'held-ro-'));
  roots.push(root);
  writeFileSync(join(root, 'a.txt'), 'one\n');
  if (repo) {
    execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: root });
    execFileSync(SEED.vcs.name, ['add', '.'], { cwd: root });
  }
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe('read-only run in a held lane', () => {
  it('passes when the work only reads', async () => {
    const root = tree();
    const r = await runReadOnly(root, () => readFileSync(join(root, 'a.txt'), 'utf8'));
    expect(r.ok).toBe(true);
    expect(r.result).toBe('one\n');
  });

  it('is caught when the work writes a new file', async () => {
    const root = tree();
    const r = await runReadOnly(root, () => writeFileSync(join(root, 'new.txt'), 'x'));
    expect(r.ok).toBe(false);
    expect(r.before).not.toEqual(r.after);
    expect(r.reason).toMatch(/fingerprint/i);
  });

  it('is caught when the work edits an existing file', async () => {
    const root = tree();
    const r = await runReadOnly(root, async () => writeFileSync(join(root, 'a.txt'), 'changed\n'));
    expect(r.ok).toBe(false);
  });

  it('fails closed when no fingerprint can be taken', async () => {
    const root = tree(false);
    const r = await runReadOnly(root, () => undefined);
    expect(r.ok).toBe(false);
  });
});
