/**
 * `aliveClaims` runs on every frame, several times per frame, and in the ownership poll. It must
 * ask `ps` about every claim at once, share that answer across the asks that follow, and never hold
 * the host while `ps` runs: until the first answer lands, a pid reads alive while it exists.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ps = vi.hoisted(() => vi.fn<(file: string, args: string[]) => Promise<{ stdout: string }>>());
const execFileSync = vi.hoisted(() => vi.fn());
vi.mock('../shared/low-priority.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../shared/low-priority.ts')>()),
  execFile: Object.assign(() => undefined, { [promisify.custom]: ps }),
  execFileSync,
}));

const { aliveClaims, liveCommandsSettled, loadClaims } = await import('./worker-registry.ts');

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ph-registry-ps-'));
  file = join(dir, 'workers.json');
  ps.mockReset();
  execFileSync.mockReset();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Pids the test process can see without `ps`: itself, and one that cannot exist.
const LIVE = process.pid;
const GONE = 2 ** 22 + 7;

const claim = (pid: number) => ({
  instance: 'h-other',
  pid,
  role: 'task',
  subject: `task:${pid}`,
  root: '/r',
  command: '/opt/homebrew/bin/claude',
  startedAt: '2026-10-01T00:00:00.000Z',
});

describe('asking which workers are alive', () => {
  it('answers at once from the pid, then from one `ps` for every claim', async () => {
    writeFileSync(file, JSON.stringify([claim(LIVE), claim(GONE)]));
    await loadClaims(file);
    // `ps` exits non-zero when a pid is gone but still prints the live ones.
    ps.mockRejectedValue(Object.assign(new Error('exit 1'), { code: 1, stdout: `  ${LIVE} claude -p work\n` }));

    expect(aliveClaims({ file }).map(c => c.pid)).toEqual([LIVE]);
    await liveCommandsSettled();
    expect(aliveClaims({ file }).map(c => c.pid)).toEqual([LIVE]);
    expect(aliveClaims({ file }).map(c => c.pid)).toEqual([LIVE]);

    expect(ps).toHaveBeenCalledTimes(1);
    expect(ps.mock.calls[0]?.[1]).toEqual(['-o', 'pid=,command=', '-p', `${LIVE},${GONE}`]);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('drops a pid whose process now runs something else, once `ps` has said so', async () => {
    writeFileSync(file, JSON.stringify([claim(LIVE), claim(LIVE + 1)]));
    await loadClaims(file);
    ps.mockResolvedValue({ stdout: `${LIVE} /usr/bin/vim notes\n` });
    aliveClaims({ file });
    await liveCommandsSettled();
    expect(aliveClaims({ file }).map(c => c.pid)).not.toContain(LIVE);
  });
});
