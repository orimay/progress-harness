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

/**
 * The task id in the form the BOARD uses — short, with the `task:` table prefix off. The host talks
 * in full record ids (`task:abc…`) while every row the webview paints is keyed by the short id, and
 * the link from a worker to its task only resolves if the two agree.
 */
export function shortTaskId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  return id.startsWith('task:') ? id.slice('task:'.length) : id;
}

/**
 * Every task a harness worker has been dispatched to in this session, live or finished.
 *
 * It answers "is this OURS?" for a task id, which the board cannot ask of `liveAgents()` alone: that
 * only knows the ONE task each lane holds right now. A task the task lane worked an hour ago is
 * still ours, and a task in_progress that never appears here is not — it belongs to another session
 * against the same tracker, or is a claim nobody released.
 */
const heldTasks = new Set<string>();

/** Short ids of every task a harness lane has held this session. */
export function harnessHeldTasks(): ReadonlySet<string> {
  return heldTasks;
}

/** Record one worker lifecycle event. Returns the row it produced. */
export function applyWorkerUpdate(update: WorkerUpdate): BoardAgent {
  // A `starting` update is a NEW RUN under a name a finished worker already used — the rows are
  // keyed by lane name, so the dead worker's row is what `agents.get` returns here. USER REPORT,
  // 2026-09-17: the Board showed "quiet 17m" on a task worker that had been running 13m 45s,
  // because the fresh run inherited the PREVIOUS run's `lastStepAt`. Nothing this worker did (or
  // failed to do) can be older than its own spawn, so a new run carries nothing across.
  const previous = update.state === 'starting' ? undefined : agents.get(update.agent);
  const taskId = shortTaskId(update.taskId);
  const row: BoardAgent = {
    name: update.agent,
    role: laneOf(update),
    alive: update.state !== 'returned' && update.state !== 'failed',
    briefed: update.message,
    // A host update carries no step of its own ("spawning…", "done (42s)"), and must not erase the
    // last thing the worker itself said — the row would otherwise lose its only worker-sourced line
    // every time the host mentioned the run.
    taskId: taskId ?? previous?.taskId,
    lastStep: update.step?.page ?? previous?.lastStep,
    lastStepAt: update.step?.at ?? previous?.lastStepAt,
    // Stamped once, on the update that starts the run: `starting` is the first update a worker
    // emits, and the ones after it must not restart the clock the board prints.
    startedAt:
      update.state === 'starting' || !previous?.startedAt
        ? new Date().toISOString()
        : previous.startedAt,
  };
  if (taskId) heldTasks.add(taskId);
  agents.set(update.agent, row);
  return row;
}

/**
 * A tracker write the HOST observed on a task, as evidence that the worker holding it is talking.
 *
 * The quiet clock had exactly one feeder: the step-log poll in `agent-runtime.ts`, which reads the
 * shim's tee'd file. But the board also reads the tasks' `work_log` on every repaint, and a line
 * appearing there is the same worker saying the same thing by another route. USER REPORT,
 * 2026-09-17: a progress line had landed seconds ago and the lane still read "quiet". Only moves
 * the clock FORWARD, and never past a stamp older than the run (a leftover line from an earlier
 * worker on the same task must not vouch for this one).
 */
export function noteTrackerWrite(taskId: string, at: string): void {
  const stamp = Date.parse(at);
  if (!Number.isFinite(stamp)) return;
  for (const row of agents.values()) {
    if (!row.alive || row.taskId !== taskId) continue;
    if (row.startedAt && stamp < Date.parse(row.startedAt)) continue;
    if (row.lastStepAt && stamp <= Date.parse(row.lastStepAt)) continue;
    row.lastStepAt = at;
  }
}

/** The rows a snapshot should carry. A fresh array each call — snapshots are posted, not shared. */
export function liveAgents(): BoardAgent[] {
  return [...agents.values()];
}

/** Drop everything (deactivation, and a clean slate for tests). */
export function resetAgents(): void {
  agents.clear();
  heldTasks.clear();
}
