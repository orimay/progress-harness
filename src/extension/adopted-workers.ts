/**
 * THE WORKERS THIS HOST TOOK OVER FROM A PREVIOUS WINDOW (`adoptForeignWorkers`), from activation
 * until each one exits.
 *
 * Measured on a real reload, 2026-09-25: the takeover only started WATCHING a worker once a lane
 * took it, and every window opens paused, so the board showed nothing while three workers ran. The
 * user pressed Stop, which killed them but left them here; on Continue each lane took over a dead
 * worker and the run-ended judge read each one as a silent run — it released one task and parked a
 * bogus question on another. So:
 *
 *  - `adopt` starts the watch AT ACTIVATION, paused or not: the watch is what paints the worker's
 *    row on its subject. A claim whose pid is already gone is not adopted at all.
 *  - `take` hands a lane the run that is already being watched, so the lane counts it as its one
 *    worker and starts nobody beside it until it exits. It never hands over a dead pid, and never a
 *    worker running in another folder: that folder's own lane takes it.
 *  - `drop` is what Stop and "end other sessions" call with the pids they signalled: those claims
 *    leave the pending list, and their end is not read.
 *  - A run is READ (the lane's own reading, which is where the judge sits) only when it ended on its
 *    own. A run this host stopped, or found already dead, was never the worker's doing.
 */
import type { WorkerRole } from '../shared/protocol.ts';
import type { WorkerResult } from './harness.ts';
import { type AdoptedClaim, type AdoptedRun, inRoot } from './worker-registry.ts';

export interface AdoptedWorkersDeps {
  /** Follow the claim until it exits, painting its row — `runAdoptedWorker`. */
  watch: (claim: AdoptedClaim) => Promise<WorkerResult>;
  /** How a run that ended on its own is read — the lane's reader, judge included. */
  read: (claim: AdoptedClaim, result: WorkerResult) => unknown;
  alive: (pid: number) => boolean;
}

interface Entry {
  claim: AdoptedClaim;
  done: Promise<unknown>;
  taken: boolean;
  /** Stopped by this host, or found dead: its end is not read. */
  unread: boolean;
}

export interface AdoptedWorkers {
  adopt: (claims: AdoptedClaim[]) => void;
  take: (role: WorkerRole, root: string) => AdoptedRun | undefined;
  drop: (pids: number[]) => void;
  /** The claims no lane has taken yet — in `root` alone when one is named. */
  pending: (root?: string) => AdoptedClaim[];
}

export function createAdoptedWorkers(deps: AdoptedWorkersDeps): AdoptedWorkers {
  let entries: Entry[] = [];

  const settle = (entry: Entry, result: WorkerResult | undefined): unknown => {
    entries = entries.filter(e => e !== entry);
    return result && !entry.unread ? deps.read(entry.claim, result) : undefined;
  };

  return {
    adopt: claims => {
      for (const claim of claims) {
        if (!deps.alive(claim.pid)) continue;
        const entry: Entry = { claim, done: Promise.resolve(), taken: false, unread: false };
        entries.push(entry);
        entry.done = deps.watch(claim).then(
          result => settle(entry, result),
          () => settle(entry, undefined),
        );
      }
    },
    take: (role, root) => {
      for (const entry of entries) {
        if (entry.taken || entry.unread || entry.claim.role !== role) continue;
        if (!inRoot(entry.claim, root)) continue;
        if (!deps.alive(entry.claim.pid)) {
          entry.unread = true;
          continue;
        }
        entry.taken = true;
        return { subject: entry.claim.subject, done: entry.done };
      }
      return undefined;
    },
    drop: pids => {
      for (const entry of entries) if (pids.includes(entry.claim.pid)) entry.unread = true;
    },
    pending: root =>
      entries
        .filter(e => !e.taken && !e.unread && (root === undefined || inRoot(e.claim, root)))
        .map(e => e.claim),
  };
}
