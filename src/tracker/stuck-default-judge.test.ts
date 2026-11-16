import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCheck } from './gate.ts';

// Default judge (no GUIDE_STUCK_JUDGE): a real model call decides suspect runs.
const KEYS = ['GUIDE_STUCK_MS', 'GUIDE_STUCK_JUDGE', 'GUIDE_STUCK_BACKOFF_MS'];
const held: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of KEYS) held[k] = process.env[k];
  delete process.env.GUIDE_STUCK_JUDGE;
  process.env.GUIDE_STUCK_MS = '2500';
  process.env.GUIDE_STUCK_BACKOFF_MS = '2000';
});
afterEach(() => {
  for (const k of KEYS) {
    if (held[k] === undefined) delete process.env[k];
    else process.env[k] = held[k];
  }
});
const dir = () => mkdtempSync(join(tmpdir(), 'stuck-default-'));

it('a busy run that keeps printing step by step is judged working and finishes', () => {
  // Spins the CPU and prints a step every 6s, past the 2.5s threshold, so it turns suspect between lines.
  const cmd = `node -e "const t0=Date.now();let i=0;while(i<4){if(Date.now()-t0>6000*(i+1)){i++;console.log('step '+i+' of 4 done')}}"`;
  const r = runCheck(cmd, dir());
  expect(r.output).toContain('step 4 of 4 done');
  expect(r.timedOut).toBe(false);
  expect(r.exitCode).toBe(0);
}, 180_000);

it('a run that hangs after one line is judged stuck and stopped', () => {
  const r = runCheck(`node -e "console.log('waiting for lock');while(true){}"`, dir());
  expect(r.timedOut).toBe(true);
  expect(r.exitCode).toBe(124);
  expect(r.output).toMatch(/judged stuck/);
}, 180_000);
