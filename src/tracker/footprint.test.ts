import { SEED } from './recipes/seed.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { formatFootprint, freshnessLine, parseFootprint, treeFootprint } from './footprint.ts';

/**
 * The footprint exists for ONE reader: a validator deciding whether the green it just saw belongs
 * to the task it is ruling on. So these tests are written from that reader's side — does the line
 * say "unchanged" only when nothing moved, and does it refuse to say anything at all when there is
 * nothing honest to say.
 */

const roots: string[] = [];

function gitRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'footprint-'));
  roots.push(root);
  execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: root });
  writeFileSync(join(root, 'a.txt'), 'one\n');
  writeFileSync(join(root, 'b.txt'), 'two\n');
  execFileSync(SEED.vcs.name, ['add', '.'], { cwd: root });
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe('the tree footprint', () => {
  it('is stable when nothing is touched — the same tree digests the same twice', () => {
    const root = gitRepo();
    const first = treeFootprint(root);
    expect(first).not.toBeNull();
    expect(first?.files).toBe(2);
    expect(treeFootprint(root)).toEqual(first);
  });

  it('moves when a tracked file is edited — that is the whole point of taking it', () => {
    const root = gitRepo();
    const before = treeFootprint(root);
    writeFileSync(join(root, 'a.txt'), 'one, changed\n');
    // mtime is pushed explicitly: two writes inside the same millisecond would otherwise leave the
    // size as the only signal, and this test must fail for the right reason.
    const later = Date.now() / 1000 + 10;
    utimesSync(join(root, 'a.txt'), later, later);
    expect(treeFootprint(root)?.digest).not.toBe(before?.digest);
  });

  it('is null where no VCS defines the tree — better nothing than a digest over build output', () => {
    const bare = mkdtempSync(join(tmpdir(), 'footprint-bare-'));
    roots.push(bare);
    writeFileSync(join(bare, 'x.txt'), 'x\n');
    expect(treeFootprint(bare)).toBeNull();
  });

  it('round-trips through the stored string, and rejects anything else', () => {
    const fp = { digest: 'abc123def456', files: 42 };
    expect(parseFootprint(formatFootprint(fp))).toEqual(fp);
    expect(parseFootprint(undefined)).toBeNull();
    expect(parseFootprint('')).toBeNull();
    expect(parseFootprint('nodigestslash')).toBeNull();
  });
});

describe('the freshness line the validator reads', () => {
  const fp = (digest: string) => ({ digest, files: 3 });

  it('says UNCHANGED only when the two digests match', () => {
    expect(freshnessLine(fp('aaa'), fp('aaa'))).toContain('UNCHANGED');
  });

  it('says MOVED, and names both sides, when another lane has been working', () => {
    const line = freshnessLine(fp('aaa'), fp('bbb'));
    expect(line).toContain('MOVED');
    expect(line).toContain('aaa/3');
    expect(line).toContain('bbb/3');
  });

  it('never dresses a missing stamp up as "unchanged"', () => {
    const line = freshnessLine(null, fp('aaa'));
    expect(line).toContain('not established');
    expect(line).not.toContain('UNCHANGED');
  });

  it('says so plainly when no footprint can be taken here at all', () => {
    const line = freshnessLine(fp('aaa'), null);
    expect(line).toContain('cannot be checked');
    expect(line).toContain('aaa/3');
  });
});
