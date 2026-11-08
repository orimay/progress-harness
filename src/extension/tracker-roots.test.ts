import { SEED } from '../tracker/recipes/seed.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TrackerRootKind } from '../shared/protocol.ts';
import {
  CHILD_SCAN_DEPTH,
  enumerateRoots,
  fsScanIo,
  relationOf,
  resolveRootChoice,
  type RootScanIo,
  SKIP_CHILD_DIRS,
} from './tracker-roots.ts';

/**
 * The root picker's ENUMERATION and ORDERING, asserted without a filesystem where a fake is
 * enough, and against a real scratch tree where the point is that the real `readdirSync` walk
 * agrees with it.
 *
 * The defect these replace: the board had no notion of candidate roots at all. It took
 * `workspaceFolders[0]`, connected, and the connect created `.guide/` there — so opening the panel
 * from a subdirectory minted a fresh empty tracker and the real backlog looked deleted. Note that
 * NO existing spec in this repo asserted `root === workspaceFolders[0]`, so nothing here had to be
 * unlearned; the two smoke scripts that set `workspaceFolders` only feed the probe a root.
 */

/** A fake tree: the set of folders that hold a tracker, plus the directory listing. */
const fakeIo = (tree: Record<string, string[]>, trackers: string[]): RootScanIo => ({
  hasTracker: dir => trackers.includes(dir),
  subdirs: dir => tree[dir] ?? [],
});

describe('enumerateRoots', () => {
  const tree: Record<string, string[]> = {
    '/w': ['apps', 'packages', 'node_modules', ...SEED.repoMarkers],
    '/w/apps': ['web'],
    '/w/apps/web': ['app'],
    '/w/packages': ['core', 'server'],
    '/w/packages/core': ['src'],
  };

  it('offers the current folder first even when it holds no tracker', async () => {
    const roots = await enumerateRoots('/w/apps', fakeIo(tree, ['/w']));
    expect(roots[0]).toMatchObject({
      dir: '/w/apps',
      kind: TrackerRootKind.current,
      distance: 0,
      hasTracker: false,
      rel: '.',
    });
  });

  it('lists parents that hold a tracker, nearest first, and skips those that do not', async () => {
    const io = fakeIo(tree, ['/w', '/a']);
    // `/a` is not an ancestor of `/w/apps/web/app`; `/w` is, three levels up.
    const roots = await enumerateRoots('/w/apps/web/app', io);
    const parents = roots.filter(r => r.kind === TrackerRootKind.parent);
    expect(parents.map(p => [p.dir, p.distance])).toEqual([['/w', 3]]);
    expect(roots.some(r => r.dir === '/a')).toBe(false);
  });

  it('orders several tracker-holding parents by ascending distance', async () => {
    const io = fakeIo(tree, ['/w', '/w/apps', '/w/apps/web']);
    const roots = await enumerateRoots('/w/apps/web/app', io);
    expect(roots.filter(r => r.kind === TrackerRootKind.parent).map(p => p.dir)).toEqual([
      '/w/apps/web',
      '/w/apps',
      '/w',
    ]);
  });

  it('lists children that hold a tracker by ascending depth, alphabetically within a depth', async () => {
    const io = fakeIo(tree, ['/w/packages/server', '/w/packages/core', '/w/apps']);
    const roots = await enumerateRoots('/w', io);
    const children = roots.filter(r => r.kind === TrackerRootKind.child);
    expect(children.map(c => [c.dir, c.distance])).toEqual([
      ['/w/apps', 1],
      ['/w/packages/core', 2],
      ['/w/packages/server', 2],
    ]);
  });

  it('puts the three groups in picker order: current, then parents, then children', async () => {
    const io = fakeIo(tree, ['/w', '/w/apps/web']);
    const roots = await enumerateRoots('/w/apps', io);
    expect(roots.map(r => r.kind)).toEqual([
      TrackerRootKind.current,
      TrackerRootKind.parent,
      TrackerRootKind.child,
    ]);
  });

  it('never descends into node_modules or a dot-directory', async () => {
    const visited: string[] = [];
    const io: RootScanIo = {
      hasTracker: () => false,
      subdirs: dir => {
        visited.push(dir);
        return tree[dir] ?? [];
      },
    };
    await enumerateRoots('/w', io);
    expect(visited).toContain('/w/apps');
    expect(visited.some(v => v.includes('node_modules'))).toBe(false);
    expect(visited.some(v => v.includes(`/${SEED.repoMarkers[0]}`))).toBe(false);
    expect(SKIP_CHILD_DIRS.has('node_modules')).toBe(true);
  });

  it('stops at the depth bound', async () => {
    const deep: Record<string, string[]> = {
      '/w': ['a'],
      '/w/a': ['b'],
      '/w/a/b': ['c'],
      '/w/a/b/c': ['d'],
      '/w/a/b/c/d': [],
    };
    const io = fakeIo(deep, ['/w/a/b/c', '/w/a/b/c/d']);
    const roots = await enumerateRoots('/w', io);
    // Depth 3 reaches `/w/a/b/c` and never `/w/a/b/c/d`.
    expect(CHILD_SCAN_DEPTH).toBe(3);
    expect(roots.filter(r => r.kind === TrackerRootKind.child).map(c => c.dir)).toEqual([
      '/w/a/b/c',
    ]);
  });

  it('carries a relative path per row so two same-named folders are distinguishable', async () => {
    const io = fakeIo(tree, ['/w/packages/core', '/w/apps/web']);
    const rows = await enumerateRoots('/w', io);
    expect(rows.find(r => r.dir === '/w/packages/core')?.rel).toBe('packages/core');
    expect(rows.find(r => r.dir === '/w/packages/core')?.label).toBe('core');
  });
});

describe('enumerateRoots over a real directory tree', () => {
  const base = mkdtempSync(join(tmpdir(), 'ph-roots-'));
  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  mkdirSync(join(base, 'repo', '.guide'), { recursive: true });
  mkdirSync(join(base, 'repo', 'apps', 'client'), { recursive: true });
  mkdirSync(join(base, 'repo', 'packages', 'lib', '.guide'), { recursive: true });
  mkdirSync(join(base, 'repo', 'node_modules', 'junk', '.guide'), { recursive: true });

  const io = fsScanIo(dir => join(dir, '.guide'));

  it('finds the repo-root tracker as a parent and the package tracker as a child', async () => {
    const rows = await enumerateRoots(join(base, 'repo', 'apps'), io);
    expect(rows[0].dir).toBe(join(base, 'repo', 'apps'));
    expect(rows[0].hasTracker).toBe(false);
    expect(rows.filter(r => r.kind === TrackerRootKind.parent).map(r => r.dir)).toContain(
      join(base, 'repo'),
    );
    const fromRepo = await enumerateRoots(join(base, 'repo'), io);
    expect(fromRepo.filter(r => r.kind === TrackerRootKind.child).map(r => r.dir)).toEqual([
      join(base, 'repo', 'packages', 'lib'),
    ]);
  });

  it('does not offer a tracker buried in node_modules', async () => {
    const rows = await enumerateRoots(join(base, 'repo'), io);
    expect(rows.some(r => r.dir.includes('node_modules'))).toBe(false);
  });
});

describe('resolveRootChoice', () => {
  it("prefers the user's own pick over the setting, the workspace folder and the cwd", () => {
    expect(
      resolveRootChoice({
        chosen: '/picked',
        configured: '/configured',
        workspaceFolder: '/ws',
        cwd: '/cwd',
      }),
    ).toBe('/picked');
  });

  it('falls back through setting, workspace folder, then cwd', () => {
    expect(
      resolveRootChoice({ configured: '/configured', workspaceFolder: '/ws', cwd: '/cwd' }),
    ).toBe('/configured');
    expect(resolveRootChoice({ workspaceFolder: '/ws', cwd: '/cwd' })).toBe('/ws');
    expect(resolveRootChoice({ cwd: '/cwd' })).toBe('/cwd');
  });

  it('treats an empty or blank pick as no pick at all', () => {
    expect(resolveRootChoice({ chosen: '   ', workspaceFolder: '/ws', cwd: '/cwd' })).toBe('/ws');
  });
});

describe('relationOf', () => {
  it('names how the picked folder relates to the previous one', () => {
    expect(relationOf('/w/apps', '/w/apps')).toBe(TrackerRootKind.current);
    expect(relationOf('/w/apps', '/w')).toBe(TrackerRootKind.parent);
    expect(relationOf('/w', '/w/apps')).toBe(TrackerRootKind.child);
    expect(relationOf('/w', '/other')).toBeNull();
  });
});
