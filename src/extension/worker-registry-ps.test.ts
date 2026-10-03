/**
 * `aliveClaims` runs on every frame, several times per frame. It must ask `ps` about every claim at
 * once, and share that answer across the asks of one frame, never spawn per claim.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileSync = vi.hoisted(() => vi.fn());
vi.mock('../shared/low-priority.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../shared/low-priority.ts')>()),
  execFileSync,
}));

const { aliveClaims } = await import('./worker-registry.ts');

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ph-registry-ps-'));
  file = join(dir, 'workers.json');
  execFileSync.mockReset();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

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
  it('runs one `ps` for every claim, shared by the asks that follow', () => {
    writeFileSync(file, JSON.stringify([claim(101), claim(102), claim(103)]));
    // pid 102 is gone: `ps` exits non-zero but still prints the live ones.
    execFileSync.mockImplementation(() => {
      throw Object.assign(new Error('exit 1'), {
        stdout: '  101 claude -p work\n  103 /opt/homebrew/bin/claude -p\n',
      });
    });

    expect(aliveClaims({ file }).map(c => c.pid)).toEqual([101, 103]);
    expect(aliveClaims({ file }).map(c => c.pid)).toEqual([101, 103]);
    expect(aliveClaims({ file }).map(c => c.pid)).toEqual([101, 103]);

    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(execFileSync.mock.calls[0]?.[1]).toEqual(['-o', 'pid=,command=', '-p', '101,102,103']);
  });

  it('drops a pid whose process now runs something else', () => {
    writeFileSync(file, JSON.stringify([claim(201)]));
    execFileSync.mockReturnValue('201 /usr/bin/vim notes\n');
    expect(aliveClaims({ file })).toEqual([]);
  });
});
