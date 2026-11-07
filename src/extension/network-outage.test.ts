import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import { appendWorkLog, getTask, insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { offlineSince, readNetwork } from './network-down.ts';
import { createTaskSupervisor, TaskSpawn } from './task-supervisor.ts';
import { slow } from '../test-scale.ts';

/**
 * INTERNET DOWN, THEN UP, THROUGH THE TASK LANE. User report 2026-10-26. The spawn below stands in
 * for a worker CLI: while `online` is false it exits on the CLI's connection error, and the host's
 * reading of that run (`readNetwork` → `crashed`) is what the lane gets back.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(cond: () => boolean, ms = slow(5_000)): Promise<void> {
  const deadline = Date.now() + slow(ms);
  while (Date.now() < deadline && !cond()) await settle(20);
}

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`harness-outage_${Date.now()}`));
});
afterEach(async () => {
  await db.close();
});

describe('task lane across a network outage', () => {
  it('stays up while offline, resumes by itself when the network returns, and keeps the work log exact', async () => {
    const task = await insertTask(db, { title: 'long task', summary: 'outage' }, NO_EMBED);
    let online = true;
    let runs = 0;
    let offlineRuns = 0;
    let sawOffline: number | undefined;
    let done = false;
    const served: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        runs++;
        served.push(String(next.id));
        await settle(5);
        if (runs === 1) {
          // Before the outage: real work, logged, then the network drops mid-task.
          await appendWorkLog(db, next.id, 'built the parser');
          online = false;
          return TaskSpawn.worked;
        }
        const output = online ? 'complete sent' : 'API Error: Connection error.';
        const reading = readNetwork({ stdoutTail: output });
        if (reading.offline) {
          offlineRuns++;
          sawOffline = offlineSince();
          // Five failed tries, then the network comes back.
          if (offlineRuns === 5) online = true;
          return TaskSpawn.crashed;
        }
        await appendWorkLog(db, next.id, 'wired the parser in');
        await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        done = true;
        return TaskSpawn.worked;
      },
      // Two dispatches allowed: were the offline runs counted, the task would cap out mid-outage.
      dispatchCap: { max: 2, windowMs: 3_600_000 },
      serverErrorWaitMs: { retry: 30, pause: 60_000 },
    });
    sup.start();
    await until(() => done);
    await sup.stop();

    // Offline: the lane kept serving the same task, with no crash and no cap.
    expect(offlineRuns).toBe(5);
    expect(sawOffline).toBeTypeOf('number');
    expect(new Set(served)).toEqual(new Set([String(task.id)]));
    // Back online: it resumed by itself and finished, and the offline flag is gone.
    expect(runs).toBe(7);
    expect(offlineSince()).toBeUndefined();
    const after = await getTask(db, task.id);
    expect(after?.state).toBe('done');
    // Nothing lost, nothing duplicated, nothing written by the outage itself.
    expect(after?.work_log).toEqual(['built the parser', 'wired the parser in']);
  });
});
