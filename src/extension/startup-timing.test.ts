import { AsyncResource } from 'node:async_hooks';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { flushLogLines, logFilePath, setLogFileRoot } from './log-file.ts';
import { ownTime, startupBegin, startupEnd } from './startup-timing.ts';

const busy = (ms: number) => {
  const start = performance.now();
  while (performance.now() - start < ms);
};
const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * The startup line's event-loop delay is the whole host's, other extensions included; `own blocks`
 * is the part of it this extension's code held. A foreign block must not show there.
 */
describe('own blocks on the startup line', () => {
  it('counts callbacks descending from ownTime and leaves foreign ones out', async () => {
    setLogFileRoot(mkdtempSync(join(tmpdir(), 'startup-timing-')));
    startupBegin();
    // The profile needs real samples, so this one keeps real time: the timer's block is made far
    // longer than `ownTime`'s own, which under load took 114 ms of GC and timer setup.
    ownTime(() => {
      busy(20);
      setTimeout(() => busy(200), 5);
    });
    setTimeout(() => busy(800), 1);
    await tick(450);
    startupEnd('done');
    flushLogLines();
    const line = readFileSync(logFilePath()!, 'utf8').trim().split('\n').at(-1)!;
    const max = Number(/own blocks max (\d+) ms/.exec(line)?.[1]);
    expect(max).toBeGreaterThanOrEqual(200);
    expect(max).toBeLessThan(800);
    expect(line).toMatch(/event loop delay max \d+ ms/);
    // The longest own block is named: the timer that ran it and the function the profile caught in it.
    expect(line).toMatch(/max block \d+ ms in Timeout — self .*; own frame busy startup-timing\.test\.ts:\d+ \d+ ms/);
  });

  it('names who called an exec wrapper, not only the wrapper', async () => {
    setLogFileRoot(mkdtempSync(join(tmpdir(), 'startup-timing-')));
    // Stands in for `low-priority.ts`'s wrapper: the frame the profile catches is the wrapper itself.
    function execFileSync(ms: number) {
      const start = performance.now();
      while (performance.now() - start < ms);
    }
    function sweepFolders() {
      execFileSync(80);
    }
    startupBegin();
    ownTime(() => setTimeout(sweepFolders, 5));
    await tick(200);
    startupEnd('done');
    flushLogLines();
    const line = readFileSync(logFilePath()!, 'utf8').trim().split('\n').at(-1)!;
    expect(line).toMatch(/own frame execFileSync startup-timing\.test\.ts:\d+ ← sweepFolders startup-timing\.test\.ts:\d+ \d+ ms/);
  });

  it('keeps its total under the wall time when the meter starts inside a callback', async () => {
    setLogFileRoot(mkdtempSync(join(tmpdir(), 'startup-timing-')));
    // A clock only `busy` moves: under load, starting the profiler inside `ownTime` took 287 ms of
    // real time and passed for an own block.
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    onTestFinished(() => now.mockRestore());
    const busy = (ms: number) => {
      clock += ms;
    };
    const begun = performance.now();
    // VS Code calls `activate()` from inside one of its own callbacks, whose end the hook then sees
    // without its start.
    await new Promise<void>(resolve =>
      setImmediate(() => {
        ownTime(() => {
          startupBegin();
          setTimeout(() => busy(30), 5);
        });
        resolve();
      }),
    );
    for (let i = 0; i < 5; i++) {
      setTimeout(() => busy(100), 1);
      await tick(60);
    }
    startupEnd('done');
    flushLogLines();
    const wall = performance.now() - begun;
    const line = readFileSync(logFilePath()!, 'utf8').trim().split('\n').at(-1)!;
    const total = Number(/own blocks .* total (\d+) ms/.exec(line)?.[1]);
    expect(Number(/own blocks max (\d+) ms/.exec(line)?.[1])).toBeLessThan(100);
    expect(total).toBeLessThan(wall);
  });

  it('counts a callback run synchronously inside ownTime once', () => {
    setLogFileRoot(mkdtempSync(join(tmpdir(), 'startup-timing-')));
    const begun = performance.now();
    startupBegin();
    ownTime(() => new AsyncResource('nested').runInAsyncScope(() => busy(50)));
    startupEnd('done');
    flushLogLines();
    const wall = performance.now() - begun;
    const line = readFileSync(logFilePath()!, 'utf8').trim().split('\n').at(-1)!;
    expect(Number(/own blocks .* total (\d+) ms/.exec(line)?.[1])).toBeLessThan(wall);
  });
});
