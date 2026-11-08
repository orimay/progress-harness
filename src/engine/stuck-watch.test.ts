import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createStuckWatch, type Verdict } from './stuck-watch.ts';
import { useTestTimeout } from './test-timeout.ts';
import { slow } from '../test-scale.ts';

useTestTimeout();

const kids: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const k of kids.splice(0)) k.kill('SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(script: string): { child: ChildProcess; cwd: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'guide-stuck-'));
  dirs.push(cwd);
  const child = spawn(process.execPath, ['-e', script], { cwd, stdio: 'ignore' });
  kids.push(child);
  return { child, cwd };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(script: string, judgeSays: Verdict, extra: { etaMs?: number; startedAt?: number } = {}) {
  const { child, cwd } = run(script);
  const asked: number[] = [];
  let stopped = 0;
  const watch = createStuckWatch({
    pid: child.pid!,
    cwd,
    ...extra,
    judge: async () => {
      asked.push(Date.now());
      return judgeSays;
    },
    stop: () => {
      stopped++;
      child.kill('SIGKILL');
    },
  });
  return { watch, asked, stopped: () => stopped, cwd };
}

/** A loaded machine gives one thread far under the busy share of a core: spin 8 threads. */
const SPIN = "const{Worker}=require('worker_threads');for(let i=0;i<7;i++)new Worker('for(;;){}',{eval:true});for(;;){}";

/** Ticks until the judge is asked once (a starved spin may read idle for a few windows). */
async function untilAsked(watch: { tick(): Promise<unknown> }, asked: number[]) {
  await watch.tick();
  for (const end = Date.now() + slow(60_000); asked.length === 0 && Date.now() < end; ) {
    await wait(600);
    await watch.tick();
  }
}

async function ticks(watch: { tick(): Promise<unknown> }, n: number) {
  await watch.tick();
  for (let i = 0; i < n; i++) {
    await wait(600);
    await watch.tick();
  }
}

describe('stuck watch', () => {
  it('an empty busy loop is judged stuck and stopped', async () => {
    const { watch, asked, stopped } = setup(SPIN, 'stuck');
    await untilAsked(watch, asked);
    expect(asked.length).toBeGreaterThan(0);
    expect(watch.state().verdict).toBe('stuck');
    expect(stopped()).toBe(1);
  }, slow(90_000));

  it('a silent run writing files is never sent to the judge nor stopped', async () => {
    const { watch, asked, stopped, cwd } = setup(
      "const fs=require('fs');let i=0;setInterval(()=>{fs.writeFileSync('f'+(i++)+'.txt','x');for(const t=Date.now();Date.now()-t<80;);},100)",
      'stuck',
      { etaMs: 10, startedAt: Date.now() - 60_000 },
    );
    // Each tick follows a file the run really wrote: a starved child that wrote nothing between
    // two samples IS silent, so the test waits on the write, not on a fixed 600ms.
    const wrote = async (n: number) => {
      while (readdirSync(cwd).length <= n) await wait(50);
      return readdirSync(cwd).length;
    };
    let seen = await wrote(0);
    await watch.tick();
    for (let i = 0; i < 3; i++) {
      seen = await wrote(seen);
      await watch.tick();
    }
    expect(asked).toEqual([]);
    expect(stopped()).toBe(0);
    expect(watch.state().verdict).not.toBe('stuck');
  });

  it('a user overrule keeps a stuck-judged run alive', async () => {
    const { watch, asked, stopped } = setup('for(;;){}', 'stuck');
    watch.overrule();
    await ticks(watch, 2);
    expect(stopped()).toBe(0);
    expect(asked).toEqual([]);
  });

  it('far past its median with flat signals is suspect even when idle', async () => {
    const { watch, asked } = setup('setInterval(()=>{},1000)', 'working', {
      etaMs: 100,
      startedAt: Date.now() - 10_000,
    });
    await ticks(watch, 1);
    expect(asked.length).toBe(1);
  });

  it('a not-stuck verdict backs off before the judge is asked again', async () => {
    // Idle and far past its median: suspect from the second sample on, whatever the CPU share.
    const { watch, asked, stopped } = setup('setInterval(()=>{},1000)', 'working', {
      etaMs: 100,
      startedAt: Date.now() - 10_000,
    });
    // No sleeps between ticks: the far-past path needs no CPU window, only sample count.
    await watch.tick();
    await watch.tick();
    expect(asked.length).toBe(1);
    for (let i = 0; i < 4; i++) await watch.tick();
    expect(asked.length).toBe(1);
    expect(stopped()).toBe(0);
  }, slow(30_000));

  it('user stop stops the run', async () => {
    const { watch, stopped } = setup('setInterval(()=>{},1000)', 'working');
    watch.userStop();
    expect(stopped()).toBe(1);
    expect(watch.state().verdict).toBe('stopped');
  });
});
