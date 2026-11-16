import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCheck } from './gate.ts';

// A check stops on a stuck verdict: no new output and no file change past the threshold.
describe('stuck verdict', () => {
  let held: string | undefined;
  beforeEach(() => {
    held = process.env.GUIDE_STUCK_MS;
    process.env.GUIDE_STUCK_MS = '1500';
    process.env.GUIDE_STUCK_JUDGE = ''; // no model call: every suspect run is judged stuck
  });
  afterEach(() => {
    if (held === undefined) delete process.env.GUIDE_STUCK_MS;
    else process.env.GUIDE_STUCK_MS = held;
    delete process.env.GUIDE_STUCK_JUDGE;
  });
  const dir = () => mkdtempSync(join(tmpdir(), 'stuck-'));

  it('a flat busy-loop is stopped by a stuck verdict', () => {
    const r = runCheck(`node -e "while(true){}"`, dir());
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBe(124);
    expect(r.output).toMatch(/stuck/i);
  }, 30_000);

  it('a busy-loop that printed once then went flat is still stopped', () => {
    const r = runCheck(`node -e "console.log('hi');while(true){}"`, dir());
    expect(r.exitCode).toBe(124);
    expect(r.output).toContain('hi');
  }, 30_000);

  it('a silent check that keeps writing files runs past the threshold and completes', () => {
    const cmd = `node -e "const fs=require('fs');let i=0;const t=setInterval(()=>{fs.writeFileSync('f'+i,String(i));if(++i>8){clearInterval(t)}},500)"`;
    const r = runCheck(cmd, dir());
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(0);
  }, 30_000);

  it('a check that keeps printing runs past the threshold and keeps its exit code', () => {
    // Load-proof: threshold 3s leaves room for slow node startup; prints every 250ms (12x margin)
    // for ~4s, so the run still outlasts the threshold.
    process.env.GUIDE_STUCK_MS = '3000';
    const cmd = `node -e "let i=0;console.log('start');const t=setInterval(()=>{console.log('tick'+i);if(++i>15){clearInterval(t);process.exitCode=3}},250)"`;
    const t0 = Date.now();
    const r = runCheck(cmd, dir());
    expect(Date.now() - t0).toBeGreaterThan(3000);
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(3);
    expect(r.output).toContain('tick15');
  }, 30_000);
});
