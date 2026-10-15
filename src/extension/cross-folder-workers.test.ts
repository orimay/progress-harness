import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listClaims,
  reapForeignWorkers,
  stopAllWorkers,
  type WorkerClaim,
  workersElsewhere,
} from './worker-registry.ts';

/**
 * A WORKER STAYS IN THE FOLDER IT WAS STARTED IN. The board can be switched from folder A to
 * folder B while A's worker keeps running; B's board must offer to open A, never to stop A's
 * worker from B.
 */
const A = '/work/folder-a';
const B = '/work/folder-b';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ph-cross-folder-'));
  file = join(dir, 'workers.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const claim = (pid: number, over: Partial<WorkerClaim> = {}): WorkerClaim => ({
  instance: 'h-other-window',
  pid,
  role: 'task',
  command: 'claude',
  startedAt: '2026-09-25T08:00:00.000Z',
  ...over,
});

const probes = (killed: number[]) => ({
  file,
  // A signalled worker exits on the signal, so its entry goes and only the other folder's is left.
  alive: (pid: number) => !killed.includes(pid),
  commandOf: () => 'claude -p',
  terminate: (pid: number) => (killed.push(pid), true),
});

describe('workers in another folder', () => {
  it('are grouped by the folder they run in, and this folder’s are not among them', async () => {
    const claims = [claim(1, { root: A }), claim(2, { root: B }), claim(3, { root: A }), claim(4)];
    expect(workersElsewhere(claims, B)).toEqual([{ dir: A, workers: 2 }]);
    expect(workersElsewhere(claims, A)).toEqual([{ dir: B, workers: 1 }]);
  });

  it('are not offered for a folder already open as a tab', async () => {
    const C = '/work/folder-c';
    const claims = [claim(1, { root: A }), claim(2, { root: C })];
    expect(workersElsewhere(claims, B, dir => dir === A)).toEqual([{ dir: C, workers: 1 }]);
  });

  it('are not reached by Stop workers pressed in this folder', async () => {
    writeFileSync(file, JSON.stringify([claim(1, { root: A }), claim(2, { root: B })]));
    const killed: number[] = [];
    await stopAllWorkers(probes(killed), B);
    expect(killed).toEqual([2]);
    expect(await listClaims(file)).toMatchObject([{ pid: 1, root: A }]);
  });

  it('are not reached by Stop other sessions pressed in this folder', async () => {
    writeFileSync(file, JSON.stringify([claim(1, { root: A }), claim(2, { root: B })]));
    const killed: number[] = [];
    await reapForeignWorkers(probes(killed), B);
    expect(killed).toEqual([2]);
    expect(await listClaims(file)).toMatchObject([{ pid: 1, root: A }]);
  });
});
