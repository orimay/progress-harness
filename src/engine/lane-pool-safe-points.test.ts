import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { RECIPE_PATH } from './isolation-recipe.ts';
import { cleanOrphanSpaces, type LaneTask, runLanes } from './lane-pool.ts';
import { parallelStatus, recordSetupCost } from './parallel-guard.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

/**
 * Spec rkmwkz7: a lane's space is synced only at safe points (before its own check, at hand-back);
 * a clean landing reruns the change's checks even when the recipe has no `rerun` step; any recipe
 * step failing switches parallel off; a killed lane's space is reused when its task resumes.
 */

const PASSING = {
  setup:
    'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || cp "$f" "$GUIDE_SOURCE/$f"; done',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};

function project(recipe: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'lane-safe-'));
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  writeFileSync(join(dir, 'a.txt'), 'orig\n');
  mkdirSync(join(dir, '.guide'), { recursive: true });
  writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(recipe));
  recordSetupCost(dir, 1);
  return dir;
}

const writeA = async (task: LaneTask, cwd: string) =>
  writeFileSync(join(cwd, 'a.txt'), `${task.id}\n`);

describe('safe-point sync', () => {
  it('runs the recipe reuse step on the space before the validate lane judges it', async () => {
    const dir = project({ ...PASSING, reuse: 'touch "$GUIDE_SPACE/synced"' });
    let synced: boolean | undefined;
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'a', tags: ['x'] }],
      spawn: writeA,
      validate: async (_t, cwd) => ((synced = existsSync(join(cwd, 'synced'))), true),
    });
    expect(synced).toBe(true);
  });

  it('a failing reuse step switches parallel off', async () => {
    const dir = project({ ...PASSING, reuse: 'exit 4' });
    const filed: string[] = [];
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'a', tags: ['x'] }],
      spawn: writeA,
      validate: async () => true,
      fileRepairTask: t => (filed.push(t.summary), 'r1'),
    }).catch(() => undefined);
    expect(parallelStatus(dir).parallel).toBe(false);
    expect(filed).toHaveLength(1);
  });
});

describe('clean landing reruns the change checks', () => {
  it('without a rerun step, a red recorded proof check keeps the change out and reopens the task', async () => {
    const dir = project(PASSING);
    const reopened: string[] = [];
    const [r] = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        {
          id: 'a',
          tags: ['x'],
          proofs: [{ ac: 1, check: 'grep -q nope a.txt', files: ['a.txt'] }],
        },
      ],
      spawn: writeA,
      validate: async () => true,
      onReopen: id => reopened.push(id),
    });
    expect(r.reopened).toBe(true);
    expect(reopened).toEqual(['a']);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('orig\n');
  });

  it('without a rerun step, green recorded proof checks land the change', async () => {
    const dir = project(PASSING);
    const [r] = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['x'], proofs: [{ ac: 1, check: 'grep -q a a.txt', files: ['a.txt'] }] },
      ],
      spawn: writeA,
      validate: async () => true,
    });
    expect(r.reopened).toBeUndefined();
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a\n');
  });
});

describe('every recipe step failure switches parallel off', () => {
  it('a failing teardown step', async () => {
    const dir = project({
      ...PASSING,
      teardown: `${PASSING.teardown}; [ -e "$GUIDE_SOURCE/a.txt" ] && grep -q a "$GUIDE_SOURCE/a.txt" && exit 5; exit 0`,
    });
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'a', tags: ['x'] }],
      spawn: writeA,
      validate: async () => true,
      fileRepairTask: () => 'r1',
    });
    expect(parallelStatus(dir).parallel).toBe(false);
    expect(parallelStatus(dir).evidence).toContain('teardown');
  });
});

describe('conflict and origin step failures switch parallel off', () => {
  const clash = async (recipe: object) => {
    const dir = project(recipe);
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['x'] },
        { id: 'b', tags: ['y'] },
      ],
      spawn: async (t, cwd) => (
        await new Promise(r => setTimeout(r, t.id === 'b' ? 300 : 20)),
        writeFileSync(join(cwd, 'a.txt'), `${t.id}\n`)
      ),
      validate: async () => true,
      fileRepairTask: () => 'r1',
      weave: async c => writeFileSync(join(c.space, 'a.txt'), 'woven\n'),
      reviewResolution: async () => ({ accept: true }),
    }).catch(() => undefined);
    return parallelStatus(dir);
  };

  it('a conflict step that exits non-zero', async () => {
    const st = await clash({ ...PASSING, conflict: `${PASSING.conflict}; exit 6` });
    expect(st.parallel).toBe(false);
    expect(st.evidence).toContain('conflict');
  });

  it('an origin step that exits non-zero', async () => {
    const st = await clash({ ...PASSING, origin: 'exit 7' });
    expect(st.parallel).toBe(false);
    expect(st.evidence).toContain('origin');
  });
});

describe('a dead weave is caught at every batch, not only at start', () => {
  it('a landing marker left by a dead process switches parallel off before the next batch lands', async () => {
    const dir = project(PASSING);
    writeFileSync(
      join(dir, '.guide', 'weave-landing.json'),
      JSON.stringify({ task: 'z', pid: 2 ** 22 + 7 }),
    );
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'a', tags: ['x'] }],
      spawn: writeA,
      validate: async () => true,
      fileRepairTask: () => 'r1',
    });
    expect(parallelStatus(dir).parallel).toBe(false);
    expect(parallelStatus(dir).evidence).toContain('died mid-hand-back');
  });
});

describe('a killed lane space is reused when its task resumes', () => {
  it('keeps a dead lane space its task still wants, and the resumed task works in it after reuse', async () => {
    const dir = project({ ...PASSING, reuse: 'touch "$GUIDE_SPACE/reused"' });
    // A lane for task "a" was killed: its space carries half-done work, its owner pid is gone.
    let killed = '';
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'a', tags: ['x'] }],
      spawn: async (_t, cwd) => {
        killed = cwd;
        writeFileSync(join(cwd, 'half.txt'), 'half\n');
        throw new Error('lane killed');
      },
      keepSpaceOnError: true,
      ownerPid: 2 ** 22 + 7,
    }).catch(() => undefined);
    expect(existsSync(join(killed, 'half.txt'))).toBe(true);
    expect(cleanOrphanSpaces(dir, id => id === 'a')).toEqual([]);
    let cwd = '';
    let hadHalf = false;
    let reused = false;
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'a', tags: ['x'] }],
      spawn: async (_t, c) => (
        (cwd = c),
        (hadHalf = existsSync(join(c, 'half.txt'))),
        (reused = existsSync(join(c, 'reused'))),
        writeA(_t, c)
      ),
      validate: async () => true,
    });
    expect(cwd).toBe(killed);
    expect(hadHalf).toBe(true);
    expect(reused).toBe(true);
  });

  it('tears down a dead lane space no open task wants', async () => {
    const dir = project({ ...PASSING, reuse: 'true' });
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'gone', tags: ['x'] }],
      spawn: async () => {
        throw new Error('lane killed');
      },
      keepSpaceOnError: true,
      ownerPid: 2 ** 22 + 7,
    }).catch(() => undefined);
    expect(cleanOrphanSpaces(dir, () => false)).toHaveLength(1);
  });

  it('a live process keeps its lane space even when the space owner is gone', async () => {
    const dir = project({ ...PASSING, reuse: 'true' });
    let space = '';
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'live', tags: ['x'] }],
      spawn: async (_t, cwd) => {
        space = cwd;
        throw new Error('host gone');
      },
      keepSpaceOnError: true,
      ownerPid: 2 ** 22 + 9,
    }).catch(() => undefined);
    const worker = spawn('sleep', ['30'], { cwd: space, stdio: 'ignore' });
    try {
      expect(cleanOrphanSpaces(dir, () => false)).toEqual([]);
      expect(existsSync(space)).toBe(true);
    } finally {
      worker.kill();
    }
    await new Promise(r => worker.once('exit', r));
    expect(cleanOrphanSpaces(dir, () => false)).toHaveLength(1);
  });
});
