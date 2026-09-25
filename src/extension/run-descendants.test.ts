import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { outlivesRun, parseProcessTable, type ProcRow, RunDescendants } from './run-descendants.ts';

const T0 = 'Fri Sep 26 10:00:00 2026';
const T1 = 'Fri Sep 26 10:05:00 2026';
const row = (pid: number, ppid: number, command = 'node x', started = T0): ProcRow => ({
  pid,
  ppid,
  started,
  command,
});

describe('a worker’s descendants are tracked past the moment they re-parent', () => {
  it('parses `ps -axo pid=,ppid=,lstart=,command=` rows, single-digit days included', () => {
    const rows = parseProcessTable(
      '  101     1 Fri Sep  5 14:20:24 2026     /opt/homebrew/bin/opencode run --model m\n' +
        '92165 88000 Tue Sep 22 16:43:29 2026     node cli.js daemon\n',
    );
    expect(rows).toEqual([
      {
        pid: 101,
        ppid: 1,
        started: 'Fri Sep  5 14:20:24 2026',
        command: '/opt/homebrew/bin/opencode run --model m',
      },
      {
        pid: 92165,
        ppid: 88000,
        started: 'Tue Sep 22 16:43:29 2026',
        command: 'node cli.js daemon',
      },
    ]);
  });

  it('keeps a daemon and the browser it launches after its own parent has exited', () => {
    const run = new RunDescendants();
    // worker 10 → Bash shell 11 → playwright-cli 12 → daemon 13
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
    expect(outlivesRun('sh -c rsync "$@" && touch x')).toBe(true);
    expect(outlivesRun(fixture)).toBe(false);
    expect(outlivesRun(slashTmp)).toBe(false);
    expect(outlivesRun('node nuxt.mjs dev --port 3199')).toBe(false);

    const run = new RunDescendants();
    const rows = [row(10, 1), row(40, 10, tracker), row(41, 10, fixture)];
    run.observe(10, rows);
    expect(run.leftovers(10, rows).map(r => r.pid)).toEqual([41]);
  });
});
