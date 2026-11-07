import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Ownership } from '../shared/protocol.ts';
import { adoptForeignWorkers, INSTANCE_ID, loadClaims } from './worker-registry.ts';
import {
  claim,
  decide,
  isReloadOf,
  liveWorkersOfHost,
  ownerPath,
  type OwnerRecord,
  readOwner,
  release,
  step,
  type WindowId,
  writeOwner,
} from './folder-ownership.ts';

/**
 * TWO WINDOWS, ONE FOLDER — driven the way they actually meet: two `step()` callers over one
 * record file, each with its own view of which hosts are alive and which workers are running.
 *
 * The one thing these pin above all others is the ORDERING: the window taking over must not
 * unblock while the window it took from still has a live worker. Everything else here is the
 * approach to that moment and the way back out of it.
 */

const A: WindowId = { instance: 'hA', host: 4001 };
const B: WindowId = { instance: 'hB', host: 4002 };

const ROOT = '/some/project';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-ownership-'));
  file = join(dir, 'owner.json');
});

afterEach(() => {
  rmSync(dir, { force: true, recursive: true });
});

/** The world both windows probe: who is running, and how many workers each host has left. */
function world(opts: { alive?: number[]; workers?: Record<number, number> } = {}) {
  const alive = new Set(opts.alive ?? [A.host, B.host]);
  const workers = opts.workers ?? {};
  return {
    alive,
    workers,
    hostAlive: (pid: number) => alive.has(pid),
    liveWorkersOf: (pid: number) => workers[pid] ?? 0,
  };
}

describe('one window on an unowned folder', () => {
  it('takes the folder and paints a normal board', () => {
    const w = world();
    const first = step(ROOT, A, w, file);
    expect(first.state).toBe(Ownership.owner);
    expect(readOwner(ROOT, file)?.owner).toEqual(A);

    // And keeps it, turn after turn, without rewriting the record it already holds.
    const again = step(ROOT, A, w, file);
    expect(again.state).toBe(Ownership.owner);
    expect(again.write).toBeNull();
    expect(readOwner(ROOT, file)?.since).toBe(first.write?.since);
  });
});

describe('a second window on the same folder', () => {
  it('is blocked, and says which window has it', () => {
    const w = world();
    step(ROOT, A, w, file);
    const second = step(ROOT, B, w, file);
    expect(second.state).toBe(Ownership.blocked);
    expect(second.detail).toContain('another editor window');
    // Blocked is a read: it must not disturb the record the other window holds.
    expect(second.write).toBeNull();
    expect(readOwner(ROOT, file)?.owner).toEqual(A);
  });

  it('takes the folder outright when the window that held it is gone', () => {
    step(ROOT, A, world(), file);
    const afterAClosed = step(ROOT, B, world({ alive: [B.host] }), file);
    expect(afterAClosed.state).toBe(Ownership.owner);
    expect(readOwner(ROOT, file)?.owner).toEqual(B);
  });

  it('does NOT take a dead window’s folder while that window’s workers are still running', () => {
    step(ROOT, A, world(), file);
    // A's host is gone; the worker it spawned is not. Nothing kills a subprocess when its parent
    // dies, so this is the ordinary state after a window crash, not an exotic one.
    const orphaned = world({ alive: [B.host], workers: { [A.host]: 1 } });
    const held = step(ROOT, B, orphaned, file);
    expect(held.state).toBe(Ownership.waiting);
    expect(held.detail).toContain('still running');
    expect(readOwner(ROOT, file)?.owner).toEqual(A);

    const freed = step(ROOT, B, world({ alive: [B.host] }), file);
    expect(freed.state).toBe(Ownership.owner);
    expect(readOwner(ROOT, file)?.owner).toEqual(B);
  });
});

describe('the hand-off', () => {
  it('moves the block to the other window once its workers have actually exited', () => {
    // A owns the folder and has a worker running in it.
    let w = world({ workers: { [A.host]: 1 } });
    expect(step(ROOT, A, w, file).state).toBe(Ownership.owner);
    expect(step(ROOT, B, w, file).state).toBe(Ownership.blocked);

    // B presses Take over. That writes a claim and nothing else — the folder is still A's.
    writeOwner(ROOT, claim(readOwner(ROOT, file), B), file);
    expect(readOwner(ROOT, file)?.owner).toEqual(A);

    // A sees the claim: it pauses and marks itself yielding, but does NOT hand over — its worker
    // is mid-run, and pause lets a running worker finish rather than cutting it off.
    const aYields = step(ROOT, A, w, file);
    expect(aYields.state).toBe(Ownership.yielding);
    expect(aYields.detail).toContain('paused');
    expect(readOwner(ROOT, file)?.yielding).toBe(true);
    expect(readOwner(ROOT, file)?.owner).toEqual(A);

    // THE ORDERING. B is waiting, not owning, for as long as that worker is alive.
    const bWaits = step(ROOT, B, w, file);
    expect(bWaits.state).toBe(Ownership.waiting);
    expect(bWaits.detail).toContain('stopping');
    expect(readOwner(ROOT, file)?.owner).toEqual(A);

    // A's worker exits. A hands the folder over and becomes the blocked window itself.
    w = world();
    const aHandsOver = step(ROOT, A, w, file);
    expect(aHandsOver.state).toBe(Ownership.blocked);
    expect(readOwner(ROOT, file)?.owner).toEqual(B);
    expect(readOwner(ROOT, file)?.handedFrom).toEqual(A);

    // Only now does B unblock — and the hand-off marker is cleared behind it.
    const bTakes = step(ROOT, B, w, file);
    expect(bTakes.state).toBe(Ownership.owner);
    expect(readOwner(ROOT, file)?.handedFrom).toBeUndefined();

    // And A, now blocked, is offered the same Take over in the other direction.
    expect(step(ROOT, A, w, file).state).toBe(Ownership.blocked);
  });

  it('does not unblock the taking-over window while the other window still has a live worker', () => {
    // The hand-off has already been written — A handed over — but a worker A spawned is STILL
    // running. This is the one ordering that would let both windows work at once, and the record
    // saying the folder is B's is deliberately not enough on its own.
    const handed: OwnerRecord = { owner: B, since: Date.now(), handedFrom: A };
    writeOwner(ROOT, handed, file);

    const stillBusy = step(ROOT, B, world({ workers: { [A.host]: 2 } }), file);
    expect(stillBusy.state).toBe(Ownership.waiting);
    expect(stillBusy.detail).toContain('2 workers');
    expect(stillBusy.write).toBeNull();

    // Even with A's window itself gone, the workers it left behind still hold B blocked.
    const hostGoneWorkerLeft = step(
      ROOT,
      B,
      world({ alive: [B.host], workers: { [A.host]: 1 } }),
      file,
    );
    expect(hostGoneWorkerLeft.state).toBe(Ownership.waiting);

    const clear = step(ROOT, B, world(), file);
    expect(clear.state).toBe(Ownership.owner);
  });

  it('gives the folder back when the window that asked for it closes before the hand-off', () => {
    step(ROOT, A, world({ workers: { [A.host]: 1 } }), file);
    writeOwner(ROOT, claim(readOwner(ROOT, file), B), file);
    // A pauses...
    expect(step(ROOT, A, world({ workers: { [A.host]: 1 } }), file).state).toBe(Ownership.yielding);
    // ...and then B's window is closed. A must not sit paused forever waiting for a window that
    // is not there to take anything.
    const kept = step(ROOT, A, world({ alive: [A.host] }), file);
    expect(kept.state).toBe(Ownership.owner);
    expect(readOwner(ROOT, file)?.claimant).toBeUndefined();
    expect(readOwner(ROOT, file)?.owner).toEqual(A);
  });

  it('hands over immediately when the owning window has no worker running', () => {
    step(ROOT, A, world(), file);
    writeOwner(ROOT, claim(readOwner(ROOT, file), B), file);
    expect(step(ROOT, A, world(), file).state).toBe(Ownership.blocked);
    expect(step(ROOT, B, world(), file).state).toBe(Ownership.owner);
  });
});

describe('pressing Take over', () => {
  it('claims an unowned folder outright — there is nobody to ask', () => {
    expect(claim(null, B).owner).toEqual(B);
  });

  it('is a no-op on a folder this window already owns', () => {
    const mine: OwnerRecord = { owner: B, since: 1 };
    expect(claim(mine, B)).toBe(mine);
  });

  it('names the claimant without touching who owns it, and drops a stale yielding mark', () => {
    const held: OwnerRecord = { owner: A, since: 1, yielding: true };
    const claimed = claim(held, B, 99);
    expect(claimed.owner).toEqual(A);
    expect(claimed.claimant).toEqual({ ...B, at: 99 });
    expect(claimed.yielding).toBeUndefined();
  });
});

describe('walking away from a folder', () => {
  it('lets it go once this window has no worker left in it', () => {
    step(ROOT, A, world(), file);
    expect(release(ROOT, A, () => 0, file)).toBe(true);
    expect(readOwner(ROOT, file)).toBeNull();
  });

  it('keeps it while a worker of this window is still running there', () => {
    step(ROOT, A, world(), file);
    expect(release(ROOT, A, () => 1, file)).toBe(false);
    expect(readOwner(ROOT, file)?.owner).toEqual(A);
  });

  it('never lets go of a folder another window owns', () => {
    step(ROOT, A, world(), file);
    expect(release(ROOT, B, () => 0, file)).toBe(false);
    expect(readOwner(ROOT, file)?.owner).toEqual(A);
  });
});

describe('the record on disk', () => {
  it('reads a missing or unusable file as an unowned folder', () => {
    expect(readOwner(ROOT, join(dir, 'nothing-here.json'))).toBeNull();
    writeOwner(ROOT, { owner: A, since: 1 }, file);
    expect(readOwner(ROOT, file)?.owner).toEqual(A);
  });

  it('keeps one folder’s record apart from another’s', () => {
    expect(ownerPath('/a/project')).not.toBe(ownerPath('/b/project'));
    expect(ownerPath('/a/project')).toBe(ownerPath('/a/project'));
  });
});

describe('counting a host’s live workers', () => {
  it('counts only the claims that host spawned, and ignores claims that name no host', async () => {
    const registry = join(dir, 'workers.json');
    const claims = [
      { instance: 'hA', host: A.host, pid: 10, role: 'task', command: 'claude', startedAt: '' },
      { instance: 'hA', host: A.host, pid: 11, role: 'task', command: 'claude', startedAt: '' },
      { instance: 'hB', host: B.host, pid: 12, role: 'task', command: 'claude', startedAt: '' },
      { instance: 'old', pid: 13, role: 'task', command: 'claude', startedAt: '' },
    ];
    writeFileSync(registry, JSON.stringify(claims));
    await loadClaims(registry);
    const deps = { file: registry, alive: () => true, commandOf: () => 'claude -p' };
    expect(liveWorkersOfHost(A.host, deps)).toBe(2);
    expect(liveWorkersOfHost(B.host, deps)).toBe(1);
    // A pid that has exited is not a live worker, whoever spawned it.
    expect(liveWorkersOfHost(A.host, { ...deps, alive: (pid: number) => pid !== 10 })).toBe(1);
  });
});

describe('a reload whose old host died with workers still running', () => {
  it('waits on them, then owns the folder once this host has adopted them', async () => {
    const registry = join(dir, 'workers.json');
    const dead = { instance: 'old', host: 89887 };
    const self: WindowId = { instance: INSTANCE_ID, host: process.pid };
    const orphan = (pid: number, subject: string) => ({
      ...dead, pid, subject, role: 'task', command: 'claude', runDir: `/tmp/run-${pid}`, startedAt: '',
    });
    writeFileSync(registry, JSON.stringify([orphan(66587, 't1'), orphan(80046, 't2')]));
    writeOwner(ROOT, { owner: dead, since: 1 }, file);
    const procs = { file: registry, alive: (pid: number) => pid !== dead.host, commandOf: () => 'claude -p' };
    const probes = { hostAlive: procs.alive, liveWorkersOf: (pid: number) => liveWorkersOfHost(pid, procs) };

    await loadClaims(registry);
    expect(step(ROOT, self, probes, file).state).toBe(Ownership.waiting);

    const adopted = await adoptForeignWorkers(procs);
    expect(adopted.map(c => c.subject)).toEqual(['t1', 't2']);
    await loadClaims(registry);
    expect(step(ROOT, self, probes, file).state).toBe(Ownership.owner);
    expect(readOwner(ROOT, file)?.owner).toEqual(self);
    // Both still claimed, now under this host — the task lane's live-worker guard keeps seeing them.
    expect(liveWorkersOfHost(self.host, procs)).toBe(2);
  });
});

describe('the rule itself', () => {
  it('never writes a record while it is only reading a blocked board', () => {
    const blocked = decide({
      record: { owner: A, since: 1 },
      self: B,
      hostAlive: () => true,
      liveWorkersOf: () => 0,
    });
    expect(blocked.state).toBe(Ownership.blocked);
    expect(blocked.write).toBeNull();
  });
});

describe('a reload versus another editor window', () => {
  const old: WindowId = { instance: 'hOld', host: 5001, editor: 900 };
  const rec = (owner: WindowId): OwnerRecord => ({ owner, since: 1 });
  it('treats a dead owner from this same editor as a reload', () => {
    expect(isReloadOf(rec(old), { instance: 'hNew', host: 5002, editor: 900 })).toBe(true);
  });
  it('does not treat a dead owner from a different editor as a reload', () => {
    expect(isReloadOf(rec(old), { instance: 'hNew', host: 5002, editor: 901 })).toBe(false);
  });
  it('does not treat a record without an editor pid as a reload', () => {
    expect(isReloadOf(rec({ instance: 'hOld', host: 5001 }), { instance: 'hNew', host: 5002, editor: 900 })).toBe(false);
  });
  it('does not treat its own record as a reload', () => {
    expect(isReloadOf(rec(old), old)).toBe(false);
    expect(isReloadOf(null, old)).toBe(false);
  });
});
