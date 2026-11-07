import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SEED } from '../tracker/recipes/seed.ts';
import {
  outlivesRun,
  parseKeptPids,
  parseProcessTable,
  parseShellRecords,
  type ProcRow,
  readProcessTable,
  RunDescendants,
  shellGroupLeftovers,
  spareKept,
  stopLeftovers,
  STRANDED_SCRATCH_MS,
  strandedScratchDaemons,
} from './run-descendants.ts';

const T0 = 'Fri Sep 26 10:00:00 2026';
const T1 = 'Fri Sep 26 10:05:00 2026';
const row = (pid: number, ppid: number, command = 'node x', started = T0): ProcRow => ({
  pid,
  ppid,
  started,
  command,
});

describe('a worker’s descendants are tracked past the moment they re-parent', () => {
  it('parses `ps -axo pid=,ppid=,pgid=,lstart=,command=` rows, single-digit days included', () => {
    const rows = parseProcessTable(
      '  101     1   101 Fri Sep  5 14:20:24 2026     /opt/homebrew/bin/opencode run --model m\n' +
        '92165 88000 63609 Tue Sep 22 16:43:29 2026     node cli.js daemon\n',
    );
    expect(rows).toEqual([
      {
        pid: 101,
        ppid: 1,
        pgid: 101,
        started: 'Fri Sep  5 14:20:24 2026',
        command: '/opt/homebrew/bin/opencode run --model m',
      },
      {
        pid: 92165,
        ppid: 88000,
        pgid: 63609,
        started: 'Tue Sep 22 16:43:29 2026',
        command: 'node cli.js daemon',
      },
    ]);
  });

  it('keeps a daemon and the browser it launches after its own parent has exited', () => {
    const run = new RunDescendants();
    // worker 10 → Bash shell 11 → browsebot-cli 12 → daemon 13
    run.observe(10, [row(10, 1), row(11, 10), row(12, 11), row(13, 12)]);
    // the cli and shell exit, the daemon is re-parented to launchd, then starts Chrome 14
    run.observe(10, [row(10, 1), row(13, 1), row(14, 13, 'Google Chrome')]);
    // the worker itself has exited
    const left = run.leftovers(10, [row(13, 1), row(14, 13, 'Google Chrome'), row(99, 1)]);
    expect(left.map(r => r.pid).sort()).toEqual([13, 14]);
  });

  it('never names a recycled pid — same pid, different start time', () => {
    const run = new RunDescendants();
    run.observe(10, [row(10, 1), row(20, 10)]);
    expect(run.leftovers(10, [row(20, 1, 'unrelated', T1)])).toEqual([]);
  });

  it('never names the worker itself or anything outside its tree', () => {
    const run = new RunDescendants();
    run.observe(10, [row(10, 1), row(30, 1), row(31, 30)]);
    expect(run.leftovers(10, [row(10, 1), row(30, 1), row(31, 30)])).toEqual([]);
  });

  it('leaves a project’s tracker daemon and a checkspace warmer running, reaps a temp-dir fixture', () => {
    const tracker =
      'surreal start --bind 127.0.0.1:1 --allow-all surrealkv:/Users/me/Projects/x/.guide/db';
    const fixture = `surreal start --bind 127.0.0.1:2 surrealkv:${join(tmpdir(), 'ph-ws-abc')}/.guide/db`;
    const slashTmp = 'surreal start --bind 127.0.0.1:3 surrealkv:/tmp/topic-verify-Wbic/.guide/db';
    expect(outlivesRun(tracker)).toBe(true);
    expect(outlivesRun(`sh -c ${SEED.sync.cmd[0]} "$@" && touch x`)).toBe(true);
    expect(outlivesRun(fixture)).toBe(false);
    expect(outlivesRun(slashTmp)).toBe(false);
    expect(outlivesRun('node fakegen.mjs dev --port 3199')).toBe(false);

    const run = new RunDescendants();
    const rows = [row(10, 1), row(40, 10, tracker), row(41, 10, fixture)];
    run.observe(10, rows);
    expect(run.leftovers(10, rows).map(r => r.pid)).toEqual([41]);
  });
});

describe('scratch tracker daemons no run sampled are swept once they are old', () => {
  const tracker = 'surreal start --bind 127.0.0.1:1 surrealkv:/Users/me/Projects/x/.guide/db';
  const scratch = `surreal start --bind 127.0.0.1:2 surrealkv:${join(tmpdir(), 'ph-brief-root-a')}/.guide/db`;
  // T0 is past the gate, T1 one ms short of it.
  const now = Date.parse(T1) + STRANDED_SCRATCH_MS - 1;

  it('names an old orphaned scratch daemon and nothing else', () => {
    const rows = [
      row(50, 1, scratch), // stranded: init's, older than the gate
      row(51, 1, scratch, T1), // a test run may still use it
      row(52, 10, scratch), // its spawner is alive
      row(53, 999, scratch), // its spawner is gone (no ppid 1 on Windows)
      row(54, 1, tracker), // a project's own daemon
      row(55, 1, 'node vite dev'),
      row(10, 1),
    ];
    expect(strandedScratchDaemons(rows, now).map(r => r.pid)).toEqual([50, 53]);
  });
});

describe('what a Bash call backgrounded is found by its process group', () => {
  const SHELL_AT = 'Fri Sep 26 10:00:00 2026';
  const at = Date.parse(SHELL_AT);
  const member = (pid: number, pgid: number, command: string, started = T1): ProcRow => ({
    pid,
    ppid: 1,
    pgid,
    started,
    command,
  });

  it('reads the records the wrapper shell appends', () => {
    expect(parseShellRecords(`500 ${at / 1000}\n\ngarbage\n501 ${at / 1000 + 1}\n`)).toEqual([
      { pid: 500, at },
      { pid: 501, at: at + 1000 },
    ]);
  });

  it('names a re-parented server in a recorded shell’s group once the shell is gone', () => {
    const rows = [
      member(600, 500, 'node vite-plus run storydeck'),
      member(601, 500, 'node storydeck dev -p 6006'),
      member(700, 700, 'Safari'),
    ];
    expect(shellGroupLeftovers([{ pid: 500, at }], rows, -1).map(r => r.pid)).toEqual([600, 601]);
  });

  it('leaves a group alone whose leader pid was reused by another process', () => {
    // pid 500 was the shell; it now belongs to a process started five minutes later, under
    // another name, leading its own group.
    const rows = [member(500, 500, 'Safari', T1), member(501, 500, 'Safari helper', T1)];
    expect(shellGroupLeftovers([{ pid: 500, at }], rows, -1)).toEqual([]);
  });

  it('names the shell itself while it is still running, and spares the tracker daemon', () => {
    const tracker = 'surreal start --bind 127.0.0.1:1 surrealkv:/Users/me/p/.guide/db';
    const rows = [member(500, 500, '/bin/zsh -c faketest', SHELL_AT), member(501, 500, tracker)];
    expect(shellGroupLeftovers([{ pid: 500, at }], rows, -1).map(r => r.pid)).toEqual([500]);
  });
});

describe('a process the task declared kept outlives the reap', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = async (pid: number): Promise<boolean> => {
    for (let i = 0; i < 50; i++) {
      if (!alive(pid)) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return false;
  };

  it('reads the pids the worker appended, one per line or space', () => {
    expect(parseKeptPids('123\n456 789\n\nnot-a-pid\n')).toEqual([123, 456, 789]);
  });

  it('spares a kept pid and every process below it, and nothing else', () => {
    const rows = [row(20, 10), row(21, 20), row(22, 21), row(30, 10), row(31, 30)];
    expect(spareKept(rows, [20], rows).map(r => r.pid)).toEqual([30, 31]);
  });

  it('signals the undeclared leftover and leaves the declared one running', async () => {
    const forever = ['-e', 'setInterval(() => {}, 1000)'];
    const kept = spawn(process.execPath, forever, { stdio: 'ignore' });
    const other = spawn(process.execPath, forever, { stdio: 'ignore' });
    const pids = [kept.pid as number, other.pid as number];
    try {
      const rows = await readProcessTable();
      expect(rows).not.toBeNull();
      const run = new RunDescendants();
      run.observe(process.pid, rows as ProcRow[]);
      // Only the two this test started: the faketest worker's other children are not ours to stop.
      const left = run.leftovers(process.pid, rows as ProcRow[]).filter(r => pids.includes(r.pid));
      expect(left.map(r => r.pid).sort()).toEqual([...pids].sort());
      const declared = parseKeptPids(`${kept.pid}\n`);
      expect(stopLeftovers(spareKept(left, declared, rows as ProcRow[]))).toEqual([other.pid]);
      expect(await gone(other.pid as number)).toBe(true);
      expect(alive(kept.pid as number)).toBe(true);
    } finally {
      kept.kill('SIGKILL');
      other.kill('SIGKILL');
    }
  });
});
