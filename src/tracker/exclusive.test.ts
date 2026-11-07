import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exclusiveHold, holdExclusive } from './exclusive.ts';

/**
 * The note that buys an unisolated check its window. Every case below is really the same question
 * asked twice: does a live window stop a spawn, and does a dead one fail to.
 */

const roots: string[] = [];

function root(): string {
  const r = mkdtempSync(join(tmpdir(), 'exclusive-'));
  roots.push(r);
  return r;
}

function writeNote(r: string, note: unknown): void {
  mkdirSync(join(r, '.guide'), { recursive: true });
  writeFileSync(join(r, '.guide', 'exclusive-check'), JSON.stringify(note));
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('the exclusive-check window', () => {
  it('is not held when nothing claimed it', () => {
    expect(exclusiveHold(root())).toBeNull();
  });

  it('is held while a live check holds it, and names the command for the board', () => {
    const r = root();
    holdExclusive(r, 'docker compose up -d && npm test');
    const held = exclusiveHold(r);
    expect(held?.cmd).toBe('docker compose up -d && npm test');
    expect(held?.pid).toBe(process.pid);
  });

  it('is free again the moment the check releases it', () => {
    const r = root();
    const release = holdExclusive(r, 'npm test');
    release();
    expect(exclusiveHold(r)).toBeNull();
  });

  it('is free when the process that claimed it is gone — a dead lane must not stop the live one', () => {
    const r = root();
    // PID 0x7FFFFFFF is above every pid_max in use; `kill -0` on it is ESRCH, not EPERM.
    writeNote(r, { at: Date.now(), cmd: 'npm test', pid: 0x7fffffff });
    expect(exclusiveHold(r)).toBeNull();
  });

  it('stays held past any old cap while its owner lives — checks have no time cap', () => {
    const r = root();
    writeNote(r, { at: Date.now() - 7_200_000, cmd: 'npm test', pid: process.pid });
    expect(exclusiveHold(r)?.cmd).toBe('npm test');
  });

  it('is free when the note cannot be read as one — every doubt resolves to "not held"', () => {
    const r = root();
    mkdirSync(join(r, '.guide'), { recursive: true });
    writeFileSync(join(r, '.guide', 'exclusive-check'), 'not json at all');
    expect(exclusiveHold(r)).toBeNull();
    writeNote(r, { cmd: 'npm test' });
    expect(exclusiveHold(r)).toBeNull();
  });
});
