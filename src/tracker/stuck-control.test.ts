import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { controlLiveRun, listLiveRuns } from './stuck-control.ts';
import { probeArg } from './stuck-probe.ts';

const runner = join(import.meta.dirname, 'stuck-runner.ts');
const until = async (ok: () => boolean, ms = 20000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 50));
  }
};

describe('live check runs in the control folder', () => {
  it('lists nothing for a missing or empty folder', () => {
    expect(listLiveRuns(join(tmpdir(), 'nope-stuck-ctl-xyz'))).toEqual([]);
    expect(listLiveRuns(mkdtempSync(join(tmpdir(), 'sc-')))).toEqual([]);
  });

  it('skips a .run file whose pid is dead or whose body is garbage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-'));
    writeFileSync(join(dir, '999999.run'), JSON.stringify({ cmd: 'x', cwd: '/', startedAt: 1 }));
    writeFileSync(join(dir, `${process.pid}.run`), 'not json');
    expect(listLiveRuns(dir)).toEqual([]);
  });

  it('refuses a word other than overrule/stop and a bad pid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-'));
    expect(() => controlLiveRun(dir, 12, 'kill' as never)).toThrow();
    expect(() => controlLiveRun(dir, -1, 'stop')).toThrow();
    expect(() => controlLiveRun(dir, 1.5, 'stop')).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a real run is listed, Stop ends it and its .run file vanishes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-'));
    const c = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', runner,
      probeArg('sh', ['-c', 'sleep 60'], dir)], { env: { ...process.env, GUIDE_STUCK_CONTROL_DIR: dir }, stdio: 'ignore' });
    const exited = new Promise<void>(r => c.on('exit', () => r()));
    await until(() => listLiveRuns(dir).length === 1);
    const [run] = listLiveRuns(dir);
    expect(run!.pid).toBe(c.pid);
    expect(run!.cmd).toContain('sleep 60');
    controlLiveRun(dir, run!.pid, 'stop');
    await exited;
    expect(existsSync(join(dir, `${c.pid}.run`))).toBe(false);
    expect(listLiveRuns(dir)).toEqual([]);
  }, 30000);
});
