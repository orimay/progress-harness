import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { signal } from './worker-registry.ts';
import { slow } from '../test-scale.ts';

/** A stop reaches every process below the worker, also one that left its group. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ok: () => boolean, ms = slow(10_000)) => {
  for (const end = Date.now() + slow(ms); Date.now() < end; ) {
    if (ok()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return ok();
};

const FAKE_WORKER = `
const { spawn } = require('node:child_process');
const g = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
console.log(g.pid);
setInterval(() => {}, 1000);
`;

describe('stopping a worker', () => {
  it('stops a grandchild that runs in its own process group', async () => {
    const worker = spawn(process.execPath, ['-e', FAKE_WORKER], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const grandchild = await new Promise<number>(r =>
      worker.stdout!.once('data', d => r(Number(String(d).trim()))),
    );
    try {
      expect(alive(grandchild)).toBe(true);
      expect(signal(worker.pid!)).toBe(true);
      expect(await until(() => !alive(worker.pid!))).toBe(true);
      expect(await until(() => !alive(grandchild))).toBe(true);
    } finally {
      for (const pid of [grandchild, worker.pid!]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
  }, slow(30_000));

  it('signals nothing for a pid that is gone', () => {
    expect(signal(2 ** 22 - 3)).toBe(false);
  });
});
