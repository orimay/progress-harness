import type { Surreal } from 'surrealdb';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { shortId } from '../tracker/display.ts';
import { SEED } from '../tracker/recipes/seed.ts';
import { runStep } from '../tracker/step.ts';
import { stoppedDirtyEntry } from './stopped-dirty.ts';

/** A harness stop logs the files it left dirty; the next `start` prints that entry first. */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-stopped-dirty-'));
  execFileSync(SEED.vcs.name, ['init', '--quiet'], { cwd: dir });
  return dir;
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('a stopped worker leaves its dirty files in the work log', () => {
  let db: Surreal;
  let sid: string;
  let root: string;

  beforeEach(async () => {
    root = repo();
    vi.stubEnv('GUIDE_PROJECT_ROOT', root);
    vi.stubEnv('HARNESS_WORKER', 'task');
    ({ db } = await createMemDb());
    const task = await insertTask(
      db,
      { title: 'speed up tests', summary: 'speed up tests', verify: 'suite faster', acs: ['suite faster'] },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
    expect((await step(db, { page: 'start', task: sid })).code).toBe(0);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('clean working copy: no entry', async () => {
    expect(await stoppedDirtyEntry(root, 'stopped by the supervisor')).toBeUndefined();
  });

  it('not a repository: no entry, no throw', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'harness-stopped-plain-'));
    expect(await stoppedDirtyEntry(plain, 'stopped')).toBeUndefined();
  });

  it('reads dirty files through the VCS recipe, naming its command', async () => {
    const fake = { ...SEED.vcs, dirtyFiles: ['sh', '-c', 'echo " M from-fake-vcs.ts"'] };
    const text = await stoppedDirtyEntry(root, 'stopped', fake);
    expect(text).toContain('`from-fake-vcs.ts`');
    expect(text).toContain('sh -c');
  });

  it('no VCS recipe: no entry, no throw, even with files on disk', async () => {
    writeFileSync(join(root, 'a.ts'), 'x');
    expect(await stoppedDirtyEntry(root, 'stopped', { ...SEED.vcs, dirtyFiles: [] })).toBeUndefined();
  });

  it('dirty files are logged and the next start prints them before the rest of the page', async () => {
    writeFileSync(join(root, 'vue-setup.ts'), 'half done');
    writeFileSync(join(root, 'reset-modules.ts'), 'half done');
    const text = await stoppedDirtyEntry(root, 'stopped at the context hard cap');
    expect(text).toContain('vue-setup.ts');
    expect(text).toContain('reset-modules.ts');
    expect((await step(db, { page: 'progress', task: sid, text })).code).toBe(0);

    const { code, out } = await step(db, { page: 'start', task: sid });
    expect(code).toBe(0);
    const warn = out.indexOf('STOPPED WITH UNCOMMITTED CHANGES');
    expect(warn).toBeGreaterThan(-1);
    expect(out.indexOf('vue-setup.ts')).toBeGreaterThan(warn);
    expect(warn).toBeLessThan(out.indexOf('Work log'));
  });

  it('a later progress entry clears the warning', async () => {
    writeFileSync(join(root, 'a.ts'), 'x');
    const text = await stoppedDirtyEntry(root, 'stopped');
    await step(db, { page: 'progress', task: sid, text });
    await step(db, { page: 'progress', task: sid, text: 'committed a.ts' });
    const { out } = await step(db, { page: 'start', task: sid });
    expect(out).not.toContain('STOPPED WITH UNCOMMITTED CHANGES');
  });
});
