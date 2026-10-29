import type { Surreal } from 'surrealdb';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { printObstaclePrompt, runStep } from './step.ts';

/** Task `jlu846eo1nt8cmsyd38m`: 10 specs, 4 worker runs, 0 extends (task b8obtg89j17ph375b3ad). */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-per-item-root-'));

async function capture(fn: () => Promise<unknown> | unknown): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await fn();
  log.mockRestore();
  return out.join('\n');
}

describe('per-item split', () => {
  let db: Surreal;
  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  async function start(acs: string[]): Promise<string> {
    const t = await insertTask(db, { title: 'Speed up specs', summary: 'Speed up specs', verify: 'faster', acs }, { embedding: ZERO_EMBEDDING });
    return capture(() => runStep(db, JSON.stringify({ page: 'start', task: shortId(t.id) }), ArgvKind.requests));
  }

  it('start page suggests one child per item for "each of the top N"', async () => {
    const out = await start(['each of the top 10 slowest specs is cut by 20%']);
    expect(out).toContain('PER-ITEM WORK');
    expect(out).toContain('"page":"extend"');
  });

  it('word number matches too', async () => {
    expect(await start(['Each of the three endpoints answers under 50ms'])).toContain('PER-ITEM WORK');
  });

  it('plain AC gets no suggestion', async () => {
    expect(await start(['the suite is faster overall'])).not.toContain('PER-ITEM WORK');
  });

  it('task that already has children gets no suggestion', async () => {
    const t = await insertTask(db, { title: 'P', summary: 'P', verify: 'v', acs: ['each of the top 5 files'] }, { embedding: ZERO_EMBEDDING });
    await insertTask(db, { title: 'C', summary: 'C', parent: t.id }, { embedding: ZERO_EMBEDDING });
    const out = await capture(() => runStep(db, JSON.stringify({ page: 'start', task: shortId(t.id) }), ArgvKind.requests));
    expect(out).not.toContain('PER-ITEM WORK');
  });

  it('complete-page text limits extend/split warning to follow-up problems', async () => {
    const out = await capture(() => printObstaclePrompt());
    expect(out).toContain('FOLLOW-UP PROBLEMS ONLY');
    expect(out).toContain('not a ban on children');
    expect(out).not.toMatch(/^\s*NOT \{"page":"extend"\}/m);
  });

  it('worker brief carries the per-item rule', () => {
    const harness = readFileSync(join(__dirname, '../extension/harness.ts'), 'utf8');
    expect(harness).toContain('ask lists N independent items (specs, files, endpoints), each with its own measure → ');
    expect(harness).toContain('one child per item, filed in your first minutes');
  });
});
