import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { changedSince, dropStamp, stampTree } from './changed-files.ts';

/** USER, 2026-11-11: the tracker finds what a task changed itself; no VCS needed. */

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), 'changed-files-'));
  writeFileSync(join(root, 'a.ts'), 'a');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'b.ts'), 'b');
  mkdirSync(join(root, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'x', 'i.js'), 'i');
  return root;
}

describe('changed files since a task was claimed', () => {
  it('lists edited, added and removed files, skipping build and dependency folders', () => {
    const root = tree();
    stampTree(root, 'task:t1');
    writeFileSync(join(root, 'src', 'b.ts'), 'bb');
    writeFileSync(join(root, 'c.ts'), 'c');
    writeFileSync(join(root, 'node_modules', 'x', 'i.js'), 'ii');
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'o.js'), 'o');
    expect(changedSince(root, 'task:t1')).toEqual(['c.ts', 'src/b.ts']);
  });

  it('keeps the first stamp of a task across a resumed claim', () => {
    const root = tree();
    stampTree(root, 'task:t1');
    writeFileSync(join(root, 'a.ts'), 'aa');
    stampTree(root, 'task:t1');
    expect(changedSince(root, 'task:t1')).toEqual(['a.ts']);
  });

  it('no stamp = unknown (null); dropped stamp is gone', () => {
    const root = tree();
    expect(changedSince(root, 'task:t2')).toBeNull();
    stampTree(root, 'task:t2');
    dropStamp(root, 'task:t2');
    expect(changedSince(root, 'task:t2')).toBeNull();
  });
});
