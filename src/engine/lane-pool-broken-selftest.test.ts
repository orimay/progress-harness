import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runParallelPage } from '../tracker/parallel-page.ts';
import { RECIPE_PATH } from './isolation-recipe.ts';
import { runLanes } from './lane-pool.ts';
import { parallelStatus, recordSetupCost } from './parallel-guard.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

const BROKEN = {
  setup: 'mkdir -p "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE"',
  contribute: 'echo broken-on-purpose; exit 7',
  conflict: 'true',
  teardown: 'rm -rf "$GUIDE_SPACE"',
};

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lane-broken-'));
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  mkdirSync(join(dir, '.guide'), { recursive: true });
  writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(BROKEN));
  recordSetupCost(dir, 1);
  return dir;
}

afterEach(() => vi.restoreAllMocks());

describe('pre-lane self-test fails', () => {
  it('switches parallel off, files one repair task, page prints off', async () => {
    const dir = project();
    const filed: { summary: string; ask: string }[] = [];
    const fileRepairTask = (t: { summary: string; ask: string }) => {
      filed.push(t);
      return `task:r${filed.length}`;
    };
    const ran: string[] = [];
    for (const id of ['a', 'b']) {
      await runLanes({
        projectDir: dir,
        wanted: 2,
        tasks: [{ id, tags: [] }],
        spawn: async t => void ran.push(t.id),
        fileRepairTask,
      });
    }
    expect(ran).toEqual(['a', 'b']);
    expect(filed).toHaveLength(1);
    expect(filed[0].ask).toContain('broken-on-purpose');
    expect(parallelStatus(dir).parallel).toBe(false);
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => void out.push(s));
    expect(runParallelPage(dir, {})).toBe(0);
    expect(out.join('\n')).toMatch(/^parallel: off/);
    expect(out.join('\n')).toContain('repair task: task:r1');
  });
});
