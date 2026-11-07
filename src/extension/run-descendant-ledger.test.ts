import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  reapDeadRunLedgers,
  readProcessTable,
  recordRunDescendants,
  RunDescendants,
} from './run-descendants.ts';
import { slow } from '../test-scale.ts';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ok: () => boolean, ms = slow(20_000)): Promise<boolean> => {
  for (const end = Date.now() + slow(ms); Date.now() < end; ) {
    if (ok()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return ok();
};
const spawned: number[] = [];
afterEach(() => {
  for (const pid of spawned.splice(0))
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
});

describe.skipIf(process.platform === 'win32')('a dead worker’s orphans are reaped at activation', () => {
  it('SIGTERMs the live orphan, leaves an unrelated pid and a start-time mismatch alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-ledger-'));
    // The "worker": a shell that backgrounds a sleep and prints its pid.
    const worker = spawn('sh', ['-c', 'sleep 300 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] });
    spawned.push(worker.pid as number);
    const orphan = await new Promise<number>(r => worker.stdout.once('data', d => r(Number(String(d).trim()))));
    spawned.push(orphan);
    const unrelated = spawn('sleep', ['300'], { stdio: 'ignore' }).pid as number;
    const reused = spawn('sleep', ['300'], { stdio: 'ignore' }).pid as number;
    spawned.push(unrelated, reused);

    const rows = (await readProcessTable()) ?? [];
    const descendants = new RunDescendants();
    descendants.observe(worker.pid as number, rows);
    await recordRunDescendants(dir, worker.pid as number, descendants, rows);
    // A second dead run whose ledger names a live pid with another start time: a recycled pid.
    writeFileSync(
      join(dir, '999999.json'),
      JSON.stringify({
        worker: { pid: 999999, started: 'Thu Jan  1 00:00:00 2026' },
        procs: [{ pid: reused, ppid: 1, started: 'Thu Jan  1 00:00:00 2026', command: 'sleep 300' }],
      }),
    );

    // A live worker is never reaped.
    expect(await reapDeadRunLedgers(dir)).not.toContain(orphan);
    expect(alive(orphan)).toBe(true);

    worker.kill('SIGKILL');
    expect(await until(() => !alive(worker.pid as number))).toBe(true);
    const stopped = await reapDeadRunLedgers(dir);

    expect(stopped).toEqual([orphan]);
    expect(await until(() => !alive(orphan))).toBe(true);
    expect(alive(unrelated)).toBe(true);
    expect(alive(reused)).toBe(true);
    // Ledgers of dead runs are dropped: a second activation stops nothing.
    expect(await reapDeadRunLedgers(dir)).toEqual([]);
  }, slow(60_000));

  it('stops a nohup child of a recorded Bash-call shell group no sample saw, once the worker is gone', async () => {
    // OBSERVED 2026-11-07: after a force-stop, 280 `nohup yes` and a `nohup npm test` (ppid 1) ran
    // on. The Bash-call shell exits at once, so only its process group still names the run.
    const dir = mkdtempSync(join(tmpdir(), 'ph-ledger-'));
    const at = Date.now();
    const shell = spawn('sh', ['-c', 'nohup sleep 300 >/dev/null 2>&1 & echo $!'], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const orphan = await new Promise<number>(r => shell.stdout.once('data', d => r(Number(String(d).trim()))));
    spawned.push(orphan);
    expect(await until(() => !alive(shell.pid as number))).toBe(true);
    const worker = spawn('sleep', ['300'], { stdio: 'ignore' });
    spawned.push(worker.pid as number);
    const rows = (await readProcessTable()) ?? [];
    await recordRunDescendants(dir, worker.pid as number, new RunDescendants(), rows, [
      { pid: shell.pid as number, at: Math.floor(at / 1000) * 1000 },
    ]);
    worker.kill('SIGKILL');
    expect(await until(() => !alive(worker.pid as number))).toBe(true);
    expect(await reapDeadRunLedgers(dir)).toEqual([orphan]);
    expect(await until(() => !alive(orphan))).toBe(true);
  }, slow(60_000));

  it('a missing ledger dir stops nothing', async () => {
    expect(await reapDeadRunLedgers(join(tmpdir(), 'ph-ledger-none-xyz'))).toEqual([]);
  });
});
