import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SEED } from './recipes/seed.ts';

const RUNNER = SEED.testRunners[0]!;

const gate = join(import.meta.dirname, 'gate.ts');

/** Fake runner on PATH: logs start/end lines to $LOG, sleeps between them. */
function setup() {
  const base = mkdtempSync(join(tmpdir(), 'heavy-slot-'));
  const bin = join(base, 'bin');
  mkdirSync(bin);
  for (const name of [RUNNER, 'quick']) {
    const f = join(bin, name);
    writeFileSync(f, `#!/bin/sh\necho "start $1" >> "$LOG"\nsleep 1\necho "end $1" >> "$LOG"\necho "Test Files 1 passed"\n`);
    chmodSync(f, 0o755);
  }
  const folders = ['a', 'b'].map(n => {
    const d = join(base, n);
    mkdirSync(d);
    return d;
  });
  return { base, bin, folders, log: join(base, 'log'), slots: join(base, 'slots') };
}

function run(env: NodeJS.ProcessEnv, cmd: string, cwd: string): Promise<number> {
  const script = `import { runCheck } from ${JSON.stringify(gate)}; const r = runCheck(${JSON.stringify(cmd)}, ${JSON.stringify(cwd)}); process.exit(r.exitCode);`;
  return new Promise(res => {
    const p = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', script], { env, stdio: 'ignore' });
    p.on('exit', code => res(code ?? 1));
  });
}

function startBoth(cmdA: string, cmdB: string, extra: NodeJS.ProcessEnv = {}) {
  const s = setup();
  const env = { ...process.env, ...extra, PATH: `${s.bin}:${process.env.PATH}`, LOG: s.log, GUIDE_HEAVY_SLOT_DIR: s.slots, GUIDE_HEAVY_SLOT_HELD: undefined };
  return Promise.all([run(env, cmdA, s.folders[0]!), run(env, cmdB, s.folders[1]!)]).then(codes => ({
    codes,
    lines: readFileSync(s.log, 'utf8').trim().split('\n'),
    slots: s.slots,
  }));
}

describe('heavy checks share one machine-wide slot', () => {
  it('second folder heavy check waits until the first ends', async () => {
    const { codes, lines } = await startBoth(`${RUNNER} A`, `${RUNNER} B`);
    expect(codes).toEqual([0, 0]);
    expect(lines).toHaveLength(4);
    // never two starts in a row: each run ends before the other starts
    expect(lines[0]!.split(' ')[0]).toBe('start');
    expect(lines[1]!.split(' ')[0]).toBe('end');
    expect(lines[1]!.split(' ')[1]).toBe(lines[0]!.split(' ')[1]);
  }, 30_000);

  it('every heavy run is logged with its slot wait, run time and outcome, for judging the cap', async () => {
    const { slots } = await startBoth(`${RUNNER} A`, `${RUNNER} B`);
    const runs = readFileSync(join(slots, 'runs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as { slots: number; waitMs: number; ms: number; exitCode: number; timedOut: boolean; load: number; cores: number });
    expect(runs).toHaveLength(2);
    for (const r of runs) {
      expect(r.slots).toBe(1);
      expect(r.ms).toBeGreaterThanOrEqual(900);
      expect(r.exitCode).toBe(0);
      expect(r.timedOut).toBe(false);
      // how loaded the machine was when the run ended, for judging what the cap leaves the user
      expect(r.load).toBeGreaterThanOrEqual(0);
      expect(r.cores).toBeGreaterThan(0);
    }
    // one of the two waited for the other's whole run
    expect(Math.max(...runs.map(r => r.waitMs))).toBeGreaterThanOrEqual(800);
  }, 30_000);

  it('GUIDE_HEAVY_SLOTS=0 lifts the cap, and the log says so', async () => {
    const { lines, slots } = await startBoth(`${RUNNER} A`, `${RUNNER} B`, { GUIDE_HEAVY_SLOTS: '0' });
    expect(lines.slice(0, 2).every(l => l.startsWith('start'))).toBe(true);
    const runs = readFileSync(join(slots, 'runs.jsonl'), 'utf8').trim().split('\n');
    expect(runs.map(l => (JSON.parse(l) as { slots: number }).slots)).toEqual([0, 0]);
  }, 30_000);

  it('GUIDE_HEAVY_SLOTS=2 lets two heavy checks run at once', async () => {
    const { lines } = await startBoth(`${RUNNER} A`, `${RUNNER} B`, { GUIDE_HEAVY_SLOTS: '2' });
    expect(lines.slice(0, 2).every(l => l.startsWith('start'))).toBe(true);
  }, 30_000);

  it('light checks do not queue', async () => {
    const { lines } = await startBoth('quick A', 'quick B');
    expect(lines.slice(0, 2).every(l => l.startsWith('start'))).toBe(true);
  }, 30_000);

  it('slot left by a dead process is reclaimed', async () => {
    const s = setup();
    mkdirSync(s.slots, { recursive: true });
    writeFileSync(join(s.slots, 'slot-0.lock'), '999999');
    const env = { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, LOG: s.log, GUIDE_HEAVY_SLOT_DIR: s.slots, GUIDE_HEAVY_SLOT_HELD: undefined };
    expect(await run(env, `${RUNNER} A`, s.folders[0]!)).toBe(0);
  }, 30_000);
});
