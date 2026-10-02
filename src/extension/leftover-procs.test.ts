import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  orphansSince,
  parseWindowsTable,
  type ProcRow,
  readProcessTable,
  stopLeftovers,
} from './run-descendants.ts';

/**
 * A WORKER'S STRAY PROCESS IS STOPPED BY THE VALIDATOR, ON ANY OS.
 *
 * `nohup yes >/dev/null &` from a worker's Bash call re-parents to init before the host's 3 s
 * descendant sample sees it, so the run-end reap never names it. The validator brief sends the
 * validator to `guide procs`, which lists orphans started since the worker began and stops the ones
 * it picks with Node's `process.kill`. The brief builder is not exported, so its wording is asserted
 * on the source, as in `ac-honesty.test.ts`.
 */
const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');
const cli = readFileSync(join(__dirname, '..', 'tracker', 'index.ts'), 'utf8');

const row = (pid: number, ppid: number, started: string, command = 'yes'): ProcRow => ({
  pid,
  ppid,
  started,
  command,
});

describe('the validator stops what a worker left running', () => {
  it('is told to, before any pass, through `guide procs` and never a platform tool', () => {
    expect(harness).toContain('LEFTOVER PROCESSES BEFORE ANY PASS');
    expect(harness).toContain('guide procs --since');
    expect(harness).toContain('guide procs kill <pid>...');
    expect(harness).toContain('never \\`pkill\\`, \\`kill\\` or \\`ps\\`');
    expect(cli).toContain("if (cmd === 'procs')");
  });

  it('reads the Windows process table the CIM query prints', () => {
    const rows = parseWindowsTable(
      '4 0 2026-10-01T08:00:00Z \r\n7120 6044 2026-10-01T18:13:05Z C:\\Windows\\yes.exe\r\n',
    );
    expect(rows).toEqual([
      row(4, 0, '2026-10-01T08:00:00Z', ''),
      row(7120, 6044, '2026-10-01T18:13:05Z', 'C:\\Windows\\yes.exe'),
    ]);
  });

  it('lists orphans started in the window — parent gone, init, or a recycled parent pid', () => {
    const since = Date.parse('2026-10-01T18:00:00Z');
    const rows = [
      row(1, 0, '2026-09-01T00:00:00Z', '/sbin/launchd'),
      row(50, 1, '2026-10-01T17:00:00Z', 'Safari'), // before the window
      row(51, 1, '2026-10-01T18:05:00Z', 'yes'), // adopted by init
      row(52, 999, '2026-10-01T18:05:00Z', 'yes'), // parent gone (Windows keeps the dead ppid)
      row(60, 1, '2026-10-01T18:01:00Z', 'bash'),
      row(61, 60, '2026-10-01T18:02:00Z', 'node test'), // live parent: not an orphan
      row(70, 1, '2026-10-01T18:09:00Z', 'new owner of 71s old pid'),
      row(71, 70, '2026-10-01T18:05:00Z', 'yes'), // parent younger than child: recycled pid
      row(80, 1, '2026-10-01T18:05:00Z', 'surreal start surrealkv:/Users/me/p/.guide/db'),
      row(81, 1, '2026-10-01T18:05:00Z', '/usr/libexec/remindd'), // the OS's own services
      row(82, 1, '2026-10-01T18:05:00Z', 'C:\\Windows\\System32\\svchost.exe -k netsvcs'),
    ];
    const pids = orphansSince(rows, since, -1).map(r => r.pid);
    expect(pids).toEqual([51, 52, 60, 70, 71]);
  });

  it('finds a real detached child after its parent exited, and stops it', async () => {
    const since = Date.now() - 2_000;
    // The parent starts a detached, never-ending node and exits at once — a `nohup x &`.
    const out = spawnSync(
      process.execPath,
      [
        '-e',
        "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid)",
      ],
      { encoding: 'utf8' },
    );
    const pid = Number(out.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    try {
      const rows = await readProcessTable();
      expect(rows).not.toBeNull();
      const found = orphansSince(rows as ProcRow[], since).filter(r => r.pid === pid);
      expect(found.map(r => r.pid)).toEqual([pid]);
      expect(stopLeftovers(found)).toEqual([pid]);
      let alive = true;
      for (let i = 0; i < 50 && alive; i++) {
        await new Promise(r => setTimeout(r, 100));
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* stopped */
      }
    }
  });
});
