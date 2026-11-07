import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSampler, type SignalSnapshot } from './change-signals.ts';
import { useTestTimeout } from './test-timeout.ts';
import { slow } from '../test-scale.ts';

useTestTimeout();

const kids: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const k of kids.splice(0)) k.kill('SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(script: string): { pid: number; cwd: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'guide-signals-'));
  dirs.push(cwd);
  const child = spawn(process.execPath, ['-e', script], { cwd, stdio: 'ignore' });
  kids.push(child);
  return { pid: child.pid!, cwd };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sampleTwice(pid: number, cwd: string): Promise<SignalSnapshot> {
  const sampler = createSampler({ pid, cwd, outputBytes: () => 0 });
  await wait(300);
  sampler.sample();
  await wait(1200);
  return sampler.sample();
}

describe('change signals sampler', () => {
  it('a silent run writing files shows file writes moving', async () => {
    const { pid, cwd } = run(
      "const fs=require('fs');let i=0;setInterval(()=>fs.writeFileSync('f'+(i++)+'.txt','x'),100)",
    );
    const snap = await sampleTwice(pid, cwd);
    expect(snap.moved.fileWrites).toBe(true);
    expect(snap.moved.outputBytes).toBe(false);
    expect(snap.signals.fileWrites).toBeGreaterThan(0);
  });

  it('an empty busy loop shows CPU busy with every progress signal flat', async () => {
    // A loaded machine gives one thread far under CPU_BUSY_SHARE of a core: spin
    // 8 threads, and sample successive windows until one reads busy.
    const { pid, cwd } = run(
      "const{Worker}=require('worker_threads');for(let i=0;i<7;i++)new Worker('for(;;){}',{eval:true});for(;;){}",
    );
    const sampler = createSampler({ pid, cwd, outputBytes: () => 0 });
    sampler.sample();
    let snap: SignalSnapshot;
    for (let i = 0; ; i++) {
      await wait(1200);
      snap = sampler.sample();
      expect(snap.moved).toMatchObject({
        outputBytes: false,
        fileWrites: false,
        children: false,
        network: false,
        probe: false,
      });
      expect(snap.progressing).toBe(false);
      if (snap.cpuBusy || i >= 20) break;
    }
    expect(snap.cpuBusy).toBe(true);
    expect(snap.moved.cpuTime).toBe(true);
  }, slow(60_000));

  it('a probe value change counts as progress', async () => {
    const { pid, cwd } = run('setInterval(()=>{},1000)');
    let n = 0;
    const sampler = createSampler({ pid, cwd, probe: () => n });
    sampler.sample();
    n = 5;
    const snap = sampler.sample();
    expect(snap.moved.probe).toBe(true);
    expect(snap.progressing).toBe(true);
  });

  it('a gone process reports alive false and nothing moving', () => {
    const sampler = createSampler({ pid: 999_999, cwd: mkdtempSync(join(tmpdir(), 'guide-signals-')) });
    const snap = sampler.sample();
    expect(snap.alive).toBe(false);
    expect(snap.cpuBusy).toBe(false);
  });
});
