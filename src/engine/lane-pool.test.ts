import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RECIPE_PATH } from './isolation-recipe.ts';
import { type LaneTask, runLanes } from './lane-pool.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

const PASSING = {
  setup: 'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};

function project(recipe?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'lane-pool-'));
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  if (recipe !== undefined) {
    mkdirSync(join(dir, '.guide'), { recursive: true });
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(recipe));
  }
  return dir;
}

/** Spawn that records every start/end and the folder each worker ran in. */
function recorder() {
  let live = 0;
  const log = { maxLive: 0, cwds: new Map<string, string>(), order: [] as string[], spaceHadSeed: new Map<string, boolean>() };
  const spawn = async (task: LaneTask, cwd: string): Promise<void> => {
    live++;
    log.maxLive = Math.max(log.maxLive, live);
    log.cwds.set(task.id, cwd);
    log.spaceHadSeed.set(task.id, existsSync(join(cwd, 'seed.txt')));
    log.order.push(`start ${task.id}`);
    await new Promise(r => setTimeout(r, 50));
    log.order.push(`end ${task.id}`);
    live--;
  };
  return { log, spawn };
}

describe('runLanes', () => {
  it('passing recipe: two tasks on disjoint areas run at once, each in its own space', async () => {
    const dir = project(PASSING);
    const { log, spawn } = recorder();
    await runLanes({ projectDir: dir, wanted: 2, tasks: [{ id: 'a', tags: ['ui'] }, { id: 'b', tags: ['db'] }], spawn });
    expect(log.maxLive).toBe(2);
    const a = log.cwds.get('a');
    const b = log.cwds.get('b');
    expect(a).not.toBe(dir);
    expect(b).not.toBe(dir);
    expect(a).not.toBe(b);
    expect(log.spaceHadSeed.get('a')).toBe(true);
    expect(log.spaceHadSeed.get('b')).toBe(true);
    expect(existsSync(a!)).toBe(false);
  });

  it('passing recipe: same-area pair runs one after the other', async () => {
    const { log, spawn } = recorder();
    await runLanes({ projectDir: project(PASSING), wanted: 2, tasks: [{ id: 'a', tags: ['ui', 'x'] }, { id: 'b', tags: ['ui'] }], spawn });
    expect(log.maxLive).toBe(1);
    expect(log.order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('untagged task counts as touching every area', async () => {
    const { log, spawn } = recorder();
    await runLanes({ projectDir: project(PASSING), wanted: 3, tasks: [{ id: 'a', tags: [] }, { id: 'b', tags: ['db'] }], spawn });
    expect(log.maxLive).toBe(1);
  });

  it('same-area task waits while a disjoint one still runs alongside', async () => {
    const { log, spawn } = recorder();
    await runLanes({
      projectDir: project(PASSING),
      wanted: 2,
      tasks: [{ id: 'a', tags: ['ui'] }, { id: 'b', tags: ['ui'] }, { id: 'c', tags: ['db'] }],
      spawn,
    });
    expect(log.maxLive).toBe(2);
    expect(log.order.indexOf('start b')).toBeGreaterThan(log.order.indexOf('end a'));
  });

  it('no recipe: one lane only, in the real tree', async () => {
    const dir = project();
    const { log, spawn } = recorder();
    await runLanes({ projectDir: dir, wanted: 4, tasks: [{ id: 'a', tags: ['ui'] }, { id: 'b', tags: ['db'] }], spawn });
    expect(log.maxLive).toBe(1);
    expect(log.cwds.get('a')).toBe(dir);
    expect(log.cwds.get('b')).toBe(dir);
  });

  it('failing recipe: one lane only, in the real tree', async () => {
    const dir = project({ ...PASSING, contribute: 'true' });
    const { log, spawn } = recorder();
    await runLanes({ projectDir: dir, wanted: 4, tasks: [{ id: 'a', tags: ['ui'] }, { id: 'b', tags: ['db'] }], spawn });
    expect(log.maxLive).toBe(1);
    expect(log.cwds.get('b')).toBe(dir);
  });
});
