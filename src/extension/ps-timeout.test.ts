/**
 * A `ps` that cannot answer (killed on its timeout while the machine stalls) says nothing about a
 * pid. Only a definite "no such pid" may drop a claim: reading a live worker as gone on reload
 * released its task and served it again as RESUME while the first worker still ran.
 */
import { spawn as rawSpawn, type ChildProcess } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ps = vi.hoisted(() => ({ timesOut: false }));

vi.mock('../shared/low-priority.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../shared/low-priority.ts')>();
  // What node throws when its timeout kills `ps`: no exit status, no output.
  const timedOut = () => Object.assign(new Error('spawnSync ps ETIMEDOUT'), { code: 'ETIMEDOUT', status: null, stdout: '' });
  const execFileSync = ((...a: Parameters<typeof real.execFileSync>) => {
    if (ps.timesOut && a[0] === 'ps') throw timedOut();
    return real.execFileSync(...a);
  }) as typeof real.execFileSync;
  const execFile = Object.assign(
    (...a: unknown[]) => (real.execFile as (...x: unknown[]) => unknown)(...a),
    {
      [promisify.custom]: (file: string, ...rest: unknown[]) =>
        ps.timesOut && file === 'ps'
          ? Promise.reject(Object.assign(timedOut(), { code: null, killed: true }))
          : (promisify(real.execFile) as (...x: unknown[]) => Promise<unknown>)(file, ...rest),
    },
  );
  return { ...real, execFileSync, execFile };
});

const { aliveClaims, listClaims, processSnapshot, reapOnReload, liveCommandsSettled } = await import(
  './worker-registry.ts'
);

let dir: string;
let file: string;
let worker: ChildProcess;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ph-ps-timeout-'));
  file = join(dir, 'workers.json');
  worker = rawSpawn('sleep', ['30'], { stdio: 'ignore' });
  ps.timesOut = false;
});
afterEach(() => {
  worker.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const seed = (pid: number): void => {
  writeFileSync(
    file,
    JSON.stringify([
      { instance: 'h-previous-window', pid, role: 'task', command: 'sleep', subject: 'task-x', startedAt: '2026-10-19T18:40:27.000Z' },
    ]),
  );
};

// What execFile rejects with when its timeout kills `ps`.
const timedOutPs = () => Promise.reject(Object.assign(new Error('ps timed out'), { killed: true, code: null, stdout: '' }));

describe('a reload while ps cannot answer', () => {
  it('keeps a live worker’s claim and does not strand its task', async () => {
    seed(worker.pid!);
    ps.timesOut = true;
    const signalled: number[] = [];
    const reload = await reapOnReload({ file, terminate: pid => (signalled.push(pid), true) });
    expect(reload.stranded).toEqual([]);
    expect(signalled).toEqual([]);
    expect((await listClaims(file)).map(c => c.pid)).toEqual([worker.pid]);
  });

  it('keeps it on the activation snapshot too, and the lane still counts it', async () => {
    seed(worker.pid!);
    ps.timesOut = true;
    const snap = await processSnapshot([file], timedOutPs);
    const reload = await reapOnReload({ ...snap, file, terminate: () => true });
    expect(reload.stranded).toEqual([]);
    expect(aliveClaims({ ...snap, file }).map(c => c.pid)).toEqual([worker.pid]);
    expect(aliveClaims({ file }).map(c => c.pid)).toEqual([worker.pid]);
    await liveCommandsSettled();
    expect(aliveClaims({ file }).map(c => c.pid)).toEqual([worker.pid]);
  });

  it('still reaps a dead pid and hands its task back', async () => {
    // 99999 is past the highest pid macOS hands out, so it never runs.
    seed(99_999);
    ps.timesOut = true;
    const reload = await reapOnReload({ file, terminate: () => true });
    expect(reload.stranded).toEqual(['task-x']);
    expect(await listClaims(file)).toEqual([]);
  });

  it('reaps a dead pid that ps answers for', async () => {
    seed(99_999);
    const reload = await reapOnReload({ file, terminate: () => true });
    expect(reload.stranded).toEqual(['task-x']);
    expect(await listClaims(file)).toEqual([]);
  });
});
