import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { addTopicEntry } from './db/topics.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * LANE RULES (`k06cpotyg4sjsu6w1ude`): the rules every run of a lane reads alike — `all-work`, the
 * lane's own tag, subject-free start rules, where checks run — are one page the harness puts in the
 * cached system prompt. A start page whose run says it carries them (`GUIDE_LANE_RULES`) leaves
 * them off; any other reader still gets them on the start page.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-lane-rules-'));
const SUBJECT = 'mobile-app';

const ALL_WORK = 'Plain words in every reply';
const TASK_LANE = 'Task workers commit small';
const VALIDATE_LANE = 'Validators rerun every check';
const SUBJECT_RULE = 'Touch targets are 44px';
const START_ALL = 'Read the design doc first';
const START_SUBJECT = 'Open the phone simulator first';
const CHECK_NOTE = 'PROJECT ROOT';

const ENV = ['GUIDE_PROJECT_ROOT', 'GUIDE_DB_DIR', 'GUIDE_LANE_RULES', 'GUIDE_TASK_ID', 'HARNESS_WORKER'];
const savedEnv = new Map(ENV.map(name => [name, process.env[name]]));

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

function seedTask(fields: Partial<TaskRecord> = {}): Promise<TaskRecord> {
  return insertTask(
    db,
    { title: 'restyle the settings screen', summary: 'settings screen', verify: 'it matches', tags: [SUBJECT], ...fields },
    { embedding: ZERO_EMBEDDING },
  );
}

beforeEach(async () => {
  for (const name of ENV) delete process.env[name];
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
  await addTopicEntry(db, { tags: ['all-work'], text: ALL_WORK });
  await addTopicEntry(db, { tags: ['lane/task'], text: TASK_LANE });
  await addTopicEntry(db, { tags: ['lane/validate'], text: VALIDATE_LANE });
  await addTopicEntry(db, { tags: [SUBJECT], text: SUBJECT_RULE });
  await addTopicEntry(db, { tags: ['moment/start'], text: START_ALL });
  await addTopicEntry(db, { tags: ['moment/start', SUBJECT], text: START_SUBJECT });
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('lane-rules page', () => {
  it('task lane: all-work, lane/task, subject-free start rules and the check note — nothing per-task', async () => {
    const { code, out } = await step({ page: 'lane-rules', role: 'task' });
    expect(code).toBe(0);
    for (const text of [ALL_WORK, TASK_LANE, START_ALL, CHECK_NOTE]) expect(out).toContain(text);
    for (const text of [VALIDATE_LANE, SUBJECT_RULE, START_SUBJECT]) expect(out).not.toContain(text);
  });

  it('validate lane: all-work and lane/validate only', async () => {
    const { code, out } = await step({ page: 'lane-rules', role: 'validate' });
    expect(code).toBe(0);
    for (const text of [ALL_WORK, VALIDATE_LANE]) expect(out).toContain(text);
    for (const text of [TASK_LANE, START_ALL, SUBJECT_RULE]) expect(out).not.toContain(text);
  });

  it('refuses a missing or unknown role', async () => {
    expect((await step({ page: 'lane-rules' })).code).not.toBe(0);
    expect((await step({ page: 'lane-rules', role: 'boss' })).code).not.toBe(0);
  });

  it('prints nothing but its call when the index holds no lane rule', async () => {
    ({ db } = await createMemDb());
    const { code, out } = await step({ page: 'lane-rules', role: 'validate' });
    expect(code).toBe(0);
    expect(out).not.toContain('STANDING');
  });
});

describe('start page under GUIDE_LANE_RULES', () => {
  it('leaves off what the lane-rules page holds and keeps the task\'s own rules', async () => {
    process.env.HARNESS_WORKER = 'task';
    process.env.GUIDE_LANE_RULES = 'task';
    const task = await seedTask();
    const { code, out } = await step({ page: 'start', task: shortId(task.id) });
    expect(code).toBe(0);
    for (const text of [SUBJECT_RULE, START_SUBJECT]) expect(out).toContain(text);
    for (const text of [ALL_WORK, TASK_LANE, START_ALL, CHECK_NOTE]) expect(out).not.toContain(text);
  });

  it('without it the start page prints every rule, as before', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await seedTask();
    const { code, out } = await step({ page: 'start', task: shortId(task.id) });
    expect(code).toBe(0);
    for (const text of [ALL_WORK, TASK_LANE, SUBJECT_RULE, START_ALL, START_SUBJECT, CHECK_NOTE])
      expect(out).toContain(text);
  });

  it('a validator whose prompt holds the task lane\'s rules still gets its own', async () => {
    process.env.HARNESS_WORKER = 'validate';
    process.env.GUIDE_LANE_RULES = 'task';
    const task = await seedTask({ state: 'validating' });
    const { out } = await step({ page: 'start', task: shortId(task.id) });
    for (const text of [ALL_WORK, VALIDATE_LANE, SUBJECT_RULE]) expect(out).toContain(text);
  });
});

describe('lane-rules names the harness tracker', () => {
  it('every lane, even with no rule filed, is told how to file a harness defect', async () => {
    for (const role of ['task', 'validate']) {
      const { code, out } = await step({ page: 'lane-rules', role });
      expect(code).toBe(0);
      expect(out).toContain('"tracker":"harness"');
      expect(out).toContain('"page":"capture"');
    }
    ({ db } = await createMemDb());
    expect((await step({ page: 'lane-rules', role: 'validate' })).out).toContain('"tracker":"harness"');
  });
});
