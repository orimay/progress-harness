import { createHash } from 'crypto';
/**
 * ONE EDITOR WINDOW PER FOLDER — and the second window says so instead of quietly working beside
 * it.
 *
 * THE PROBLEM. Two VS Code windows open on the same project are two extension hosts, each with its
 * own lanes, reading and writing the same tracker. `task-supervisor.ts`'s `liveWorkerOn` closed the
 * mechanical hole (a task a live worker already holds is not handed to a second one), but it closed
 * it SILENTLY: both boards still paint as if they owned the folder, both offer Continue work, and
 * the person at either one has no way to tell that the work they are watching is somebody else's.
 * What the user asked for instead is visible: the second window's board is BLOCKED, and the only
 * control on it is **Take over**.
 *
 * WHERE THE RECORD LIVES: the temp dir, beside the worker registry (`worker-registry.ts`), NOT in
 * `<root>/.guide/`.
 *   · Activation closes the tracker-creation gate (`setGuideDirCreation(false)`) — opening a board
 *     is a read, and no code path may bring a `.guide/` into being as a side effect. A record kept
 *     there could never be claimed in a folder that has no tracker yet, which is a folder two
 *     windows can perfectly well be open on.
 *   · Ownership is decided by PIDS, and a pid only means something on the machine that minted it.
 *     A reboot clears the temp dir and every process it could possibly describe, in one stroke —
 *     the same reasoning `registryPath()` is built on.
 * It is deliberately NOT `.guide/presence.json` (`tracker/db/takeover.ts`): that heartbeat is
 * stamped by every guide-cli connect, so it says "an AGENT is running here", which a worker of the
 * OTHER window sets just as readily as one of ours. It cannot tell two windows apart, and this can.
 *
 * THE HAND-OFF, and why it is ordered the way it is. The one thing that must never happen is both
 * windows running at once, so no window ever takes the folder off another window that still has a
 * live worker. Window B presses Take over; that only writes a CLAIM. Window A sees the claim, pauses
 * itself (the user's own pause switch — see `paused-default.ts`), and marks the record `yielding` so
 * B knows it was heard. A's running worker is not killed: pause stops the NEXT worker and lets the
 * current one finish, because a worker cut off between an edit and its `guide step` page loses the
 * work it did. When A's last worker is gone, A writes the record over to B — and records itself as
 * `handedFrom`, so B has one last gate of its own: B does not unblock while any live worker in the
 * registry still names A's host pid. That gate is what makes the ordering safe even when A dies
 * mid-hand-off, leaving orphans behind it that nobody has reaped yet.
 *
 * Everything that decides is `decide()`, which is pure: it takes the record on disk, who we are,
 * and two probes (is that host alive, how many live workers did it spawn), and returns the state to
 * paint plus the record to write. The file half below is a thin shell around it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { Ownership } from '../shared/protocol.ts';
import { aliveClaims, INSTANCE_ID, type ReapDeps, sharedStateDir } from './worker-registry.ts';

/** One editor window, as ownership identifies it. */
export interface WindowId {
  /** The extension host's token (`INSTANCE_ID`) — distinguishes a reload from the host it replaced. */
  instance: string;
  /** The extension host's pid — what makes "is that window still there" answerable. */
  host: number;
  /** The editor process that spawned the host — the same across a window reload, different for
   *  another window. Absent on records written before it existed. */
  editor?: number;
}

/** The folder-ownership record both windows read and one of them holds. */
export interface OwnerRecord {
  owner: WindowId;
  /** When the current owner took it (epoch ms). */
  since: number;
  /** A window that has pressed Take over and is waiting for the owner to let go. */
  claimant?: WindowId & { at: number };
  /** True once the owner has SEEN the claim and paused itself. Purely so the waiting window can
   *  say "the other window is finishing" rather than "the other window has not answered". */
  yielding?: boolean;
  /** The window this record was just handed over BY. The new owner stays blocked until that host
   *  has no live worker left — see the hand-off note above. Cleared once it is clear. */
  handedFrom?: WindowId;
}

/** One turn of the ownership state machine. */
export interface OwnershipDecision {
  state: Ownership;
  /** The record to persist, or null when nothing changed on disk this turn. */
  write: null | OwnerRecord;
  /** The sentence the board prints and the log records — written for the person reading it. */
  detail: string;
}

export interface DecideInput {
  /** The record as it is on disk, or null when the folder is unowned. */
  record: null | OwnerRecord;
  self: WindowId;
  /** Is that extension-host pid still a running process? */
  hostAlive: (pid: number) => boolean;
  /** How many live workers the registry says that host spawned. */
  liveWorkersOf: (pid: number) => number;
  now?: number;
}

const sameWindow = (a: undefined | WindowId, b: WindowId): boolean =>
  a !== undefined && a.instance === b.instance && a.host === b.host;

const workerWord = (n: number): string => `${n} worker${n === 1 ? '' : 's'}`;

/**
 * THE WHOLE RULE, pure. Called on a timer by the host; every transition below is one turn of it.
 *
 * Read it as four situations: nobody owns the folder, we own it, we own it and somebody wants it,
 * somebody else owns it.
 */
export function decide(input: DecideInput): OwnershipDecision {
  const { record, self, hostAlive, liveWorkersOf } = input;
  const now = input.now ?? Date.now();

  // NOBODY OWNS IT. Take it — this is the ordinary case for the first window opened on a folder.
  if (!record) {
    return {
      state: Ownership.owner,
      write: { owner: self, since: now },
      detail: 'this window is working this folder',
    };
  }

  if (sameWindow(record.owner, self)) {
    // WE OWN IT, BUT WE WERE JUST HANDED IT and the window we took it from may still have a worker
    // finishing. This is the gate that keeps two windows from running for a moment: the record
    // already says the folder is ours, and we still do not unblock.
    if (record.handedFrom) {
      const left = liveWorkersOf(record.handedFrom.host);
      if (left > 0) {
        return {
          state: Ownership.waiting,
          write: null,
          detail: `the other window has ${workerWord(left)} still finishing — this board unblocks when they have exited`,
        };
      }
      const { handedFrom: _gone, ...cleared } = record;
      return {
        state: Ownership.owner,
        write: cleared,
        detail: 'this window took the folder over — the other window has stopped',
      };
    }

    // SOMEBODY WANTS IT. Only a claim from a window that is still there counts: a claimant that has
    // since been closed must not hold us paused forever.
    if (record.claimant && !sameWindow(record.claimant, self)) {
      if (!hostAlive(record.claimant.host)) {
        const { claimant: _gone, yielding: _also, ...cleared } = record;
        return {
          state: Ownership.owner,
          write: cleared,
          detail: 'the other window closed before taking over — this window keeps the folder',
        };
      }
      const mine = liveWorkersOf(self.host);
      if (mine > 0) {
        return {
          state: Ownership.yielding,
          write: record.yielding ? null : { ...record, yielding: true },
          detail: `another window asked to take this folder over — work here is paused, and it hands over once ${workerWord(mine)} here have finished`,
        };
      }
      return {
        state: Ownership.blocked,
        write: {
          owner: { instance: record.claimant.instance, host: record.claimant.host },
          since: now,
          handedFrom: self,
        },
        detail: 'another window took this folder over — press Take over to take it back',
      };
    }

    return { state: Ownership.owner, write: null, detail: 'this window is working this folder' };
  }

  // SOMEBODY ELSE OWNS IT. If their window is gone, the folder is free — but their workers may not
  // be (nothing kills a subprocess when its parent dies), so the same gate applies.
  const ownerGone = !hostAlive(record.owner.host);
  if (ownerGone) {
    const left = liveWorkersOf(record.owner.host);
    if (left > 0) {
      return {
        state: Ownership.waiting,
        write: null,
        detail: `the window that was working this folder is gone, but ${workerWord(left)} it started are still running — this board unblocks when they have exited`,
      };
    }
    return {
      state: Ownership.owner,
      write: { owner: self, since: now },
      detail: 'the window that was working this folder is gone — this window has it now',
    };
  }

  // Their window is alive. We are either waiting on a Take over we already pressed, or blocked.
  if (sameWindow(record.claimant, self)) {
    return {
      state: Ownership.waiting,
      write: null,
      detail: record.yielding
        ? 'the other window is stopping — this board unblocks when its workers have exited'
        : 'waiting for the other window to stop working this folder',
    };
  }
  return {
    state: Ownership.blocked,
    write: null,
    detail: 'another editor window is working this folder — press Take over to move the work here',
  };
}

/**
 * Press Take over: write OUR claim onto the record without touching who owns it. Claiming is all
 * this does — the hand-off itself is the owner's to make, on its own terms and in its own time.
 *
 * A folder with no record, or one whose owner is us already, is simply taken: there is nobody to
 * ask. Returns the record as it now stands.
 */
export function claim(record: null | OwnerRecord, self: WindowId, now = Date.now()): OwnerRecord {
  if (!record) return { owner: self, since: now };
  if (sameWindow(record.owner, self)) return record;
  return { ...record, claimant: { ...self, at: now }, yielding: undefined };
}

/** This window, as ownership identifies it. */
export function thisWindow(): WindowId {
  return { instance: INSTANCE_ID, host: process.pid, editor: process.ppid };
}

/** True when the record's owner is an earlier host of THIS editor window — a reload, whose workers
 *  are this window's own work and may be adopted. Another window's (or an unknown) owner is not. */
export function isReloadOf(record: null | OwnerRecord, self: WindowId): boolean {
  const owner = record?.owner;
  return !!owner && owner.instance !== self.instance && owner.editor !== undefined && owner.editor === self.editor;
}

/** Where a folder's record lives. Hashed, because a path is not a filename and two folders with
 *  the same basename are two folders.
 *
 *  NOT moved by `PROGRESS_HARNESS_STATE_DIR`: a dev script activating on a folder the real window
 *  owns must read that record, so it paints `blocked` and runs no lanes on the live tracker. With
 *  a live owner that decision writes nothing, so the record is read and left as it was. */
export function ownerPath(root: string): string {
  const slug = createHash('sha1').update(root).digest('hex').slice(0, 16);
  return join(sharedStateDir(), 'folders', `${slug}.json`);
}

/** The record on disk, or null when there is none (or it cannot be read — a hand-edited or
 *  half-written file is treated as "unowned", which the next write repairs). */
export function readOwner(root: string, file?: string): null | OwnerRecord {
  const path = file ?? ownerPath(root);
  try {
    if (!existsSync(path)) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const rec = parsed as OwnerRecord;
    return rec.owner && typeof rec.owner.host === 'number' ? rec : null;
  } catch {
    return null;
  }
}

/** Write the record, atomically renamed into place — same shape as the worker registry's write. */
export function writeOwner(root: string, record: OwnerRecord, file?: string): void {
  const path = file ?? ownerPath(root);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2));
    renameSync(tmp, path);
  } catch {
    /* best-effort: a folder whose record cannot be written is one nobody can be blocked out of,
       which is the safe direction for a failure in an advisory lock. */
  }
}

/**
 * Is that extension-host pid still a running process? Signal 0 delivers nothing and only asks.
 * `EPERM` means the process exists and belongs to someone else — alive, and not ours to touch.
 */
export function hostIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * LET A FOLDER GO — for the window that is walking away from it (the board switched to another
 * root), not for one that is being taken over.
 *
 * Refuses while this window still has a live worker: our host is alive and our worker is still
 * writing into that folder, so the other window's board is right to stay blocked. Deleting the
 * record there would tell it the folder is free while it is not. Once the workers are gone the
 * record goes, and the next window to look simply takes it. Returns whether it let go.
 */
export function release(
  root: string,
  self: WindowId,
  liveWorkersOf: (pid: number) => number = pid => liveWorkersOfHost(pid),
  file?: string,
): boolean {
  const path = file ?? ownerPath(root);
  const record = readOwner(root, path);
  if (!record || !sameWindow(record.owner, self)) return false;
  if (liveWorkersOf(self.host) > 0) return false;
  try {
    rmSync(path, { force: true });
  } catch {
    /* advisory — a record we cannot delete is one the next window reaps by pid instead */
  }
  return true;
}

/** Live workers the registry says a given extension host spawned. Claims from a build before
 *  `WorkerClaim.host` existed name no host and are not counted against one. */
export function liveWorkersOfHost(pid: number, deps: ReapDeps = {}): number {
  return aliveClaims(deps).filter(c => c.host === pid).length;
}

/**
 * ONE TURN, against the filesystem: read, decide, write what the decision says to write.
 *
 * Separated from `decide` only by the two file calls, so the rule above can be driven through every
 * ordering a test cares about without a process table or a real editor window.
 */
export function step(
  root: string,
  self: WindowId,
  probes: { hostAlive: (pid: number) => boolean; liveWorkersOf: (pid: number) => number },
  file?: string,
): OwnershipDecision {
  const decision = decide({ record: readOwner(root, file), self, ...probes });
  if (decision.write) writeOwner(root, decision.write, file);
  return decision;
}
