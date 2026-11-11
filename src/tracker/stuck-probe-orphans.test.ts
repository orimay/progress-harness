import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROBE, probeArg } from './stuck-probe.ts';

// A check leaves nothing running behind it: not when its shell exits early, not when the probe is stopped.
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ok: () => boolean, ms = 40_000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 50));
  return ok();
};

function probe(cmd: string) {
  const dir = mkdtempSync(join(tmpdir(), 'orphan-'));
  const pidFile = join(dir, 'pid');
  const p = spawn(process.execPath, ['-e', PROBE, probeArg(cmd.replace('PIDFILE', pidFile), [], dir, true)], {
    stdio: 'ignore',
  });
  const leftover = async () => {
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
    return Number(readFileSync(pidFile, 'utf8').trim());
  };
  return { p, leftover };
}

describe('check leaves no process behind', () => {
  it('a background child of a shell that already exited is stopped', async () => {
    const { p, leftover } = probe('sleep 60 & echo $! > PIDFILE');
    const pid = await leftover();
    expect(await until(() => p.exitCode !== null)).toBe(true);
    expect(await until(() => !alive(pid))).toBe(true);
  }, 90_000);

  it('stopping the probe stops the whole check', async () => {
    const { p, leftover } = probe('sleep 60 & echo $! > PIDFILE; wait');
    const pid = await leftover();
    p.kill('SIGTERM');
    expect(await until(() => !alive(pid))).toBe(true);
  }, 90_000);
});
