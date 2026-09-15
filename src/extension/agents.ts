/**
 * The host's record of which workers exist right now — the single source the Board's workers list
 * is painted from.
 *
 * Why this file exists: the workers list used to be built two different ways. Every full snapshot
 * (`buildSnapshot`) hard-coded `agents: []`, and a worker row was added only as a one-off OVERLAY
 * on top of the last snapshot at the instant a `WorkerUpdate` arrived. So a row appeared on an
 * update and was erased again by the very next full snapshot — and full snapshots are pushed
 * constantly, both by the update handler itself and by the board's LIVE SELECT on every tracker
 * write. The result the user saw was a worker "appearing every few seconds for a brief moment"
 * while it was in fact running the whole time.
 *
 * The fix is to have ONE place that knows about workers and to make the snapshot read it, so a
 * running worker is in every snapshot from the moment it starts until it returns, no matter what
 * else triggers a repaint.
 *
 * `alive` here means exactly what the Board counts as visible-and-running: the row is present in
 * `BoardSnapshot.agents` (RightNowPanel renders every entry) and its dot is green while `alive` is
 * true. A finished worker is NOT deleted — it stays with `alive: false` carrying its last message,
 * until the next worker of the same name replaces it. That keeps the last outcome readable without
 * a timer that would make rows vanish on their own again.
 */
import type { BoardAgent, WorkerRole } from '../shared/protocol.ts';
import type { WorkerUpdate } from './harness.ts';

/** Ordered by first appearance, so the list does not reshuffle under the reader. */
const agents = new Map<string, BoardAgent>();

/** Infer the lane from the agent name when an update did not carry one. */
function laneOf(update: WorkerUpdate): WorkerRole {
  if (update.lane) return update.lane;
  if (update.agent.startsWith('worker-triage')) return 'triage';
  if (update.agent.startsWith('worker-validate')) return 'validate';
  return 'task';
}

/** Record one worker lifecycle event. Returns the row it produced. */
export function applyWorkerUpdate(update: WorkerUpdate): BoardAgent {
  const row: BoardAgent = {
    name: update.agent,
    role: laneOf(update),
    alive: update.state !== 'returned' && update.state !== 'failed',
    briefed: update.message,
  };
  agents.set(update.agent, row);
  return row;
}

/** The rows a snapshot should carry. A fresh array each call — snapshots are posted, not shared. */
export function liveAgents(): BoardAgent[] {
  return [...agents.values()];
}

/** Drop everything (deactivation, and a clean slate for tests). */
export function resetAgents(): void {
  agents.clear();
}
