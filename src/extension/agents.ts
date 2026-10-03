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

/** Ordered by first appearance, so the list does not reshuffle under the reader. Keyed by folder
 *  AND name: every folder's task lane runs a `worker-task`, and two open folders must not share one
 *  row. */
const agents = new Map<string, BoardAgent>();

function rowKey(update: WorkerUpdate): string {
  return `${update.root ?? ''}\u0000${update.agent}`;
}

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

/**
 * THE ONE CHANGE NOTIFICATION — the agents' answer to the board's LIVE SELECT.
 *
 * Every other board surface repaints off a tracker live query (`BOARD_TABLES`, src/tracker/watch.ts),
 * but this registry is IN-PROCESS state: a worker starting, changing lane, going quiet or dying is
 * not a row anywhere, so no live query can ever fire for it. The only thing that can repaint a lane
 * badge is the code that mutated it remembering to ask for a push — and "remembering" is not a
 * guarantee, it is a call site waiting to be forgotten by whoever adds the second one.
 *
 * So the registry announces its own changes and the host subscribes ONCE (`activate`, index.ts),
 * making this the agents' equivalent of a LIVE SELECT: the mutation itself is what schedules the
 * repaint, and a future caller of `applyWorkerUpdate` gets that for free.
 *
 * Deliberately payload-free, exactly as `watchTables` is: a notification is only the TRIGGER, and
 * the authoritative answer is a fresh read (`liveAgents()`) taken by the snapshot build.
 */
type AgentsListener = () => void;
const listeners = new Set<AgentsListener>();

/** Subscribe to registry changes. Returns the unsubscribe. */
export function onAgentsChanged(listener: AgentsListener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/** Copied before iterating so a listener that unsubscribes itself cannot skip the next one. */
function announce(): void {
  for (const listener of [...listeners]) listener();
}

/** Record one worker lifecycle event. Returns the row it produced. */
export function applyWorkerUpdate(update: WorkerUpdate): BoardAgent {
  // A `starting` update is a NEW RUN under a name a finished worker already used — the rows are
  // keyed by lane name, so the dead worker's row is what `agents.get` returns here. USER REPORT,
  // 2026-09-17: the Board showed "quiet 17m" on a task worker that had been running 13m 45s,
  // because the fresh run inherited the PREVIOUS run's `lastStepAt`. Nothing this worker did (or
  // failed to do) can be older than its own spawn, so a new run carries nothing across.
  const previous = update.state === 'starting' ? undefined : agents.get(rowKey(update));
  const taskId = shortTaskId(update.taskId);
  const ended = update.state === 'returned' || update.state === 'failed';
  const row: BoardAgent = {
    name: update.agent,
    role: laneOf(update),
    alive: !ended,
    briefed: update.message,
    // A host update carries no step of its own ("spawning…", "done (42s)"), and must not erase the
    // last thing the worker itself said — the row would otherwise lose its only worker-sourced line
    // every time the host mentioned the run.
    taskId: taskId ?? previous?.taskId,
    // Not carried onto an ended row: a finished triage run kept quoting its message, so an idle
    // lane read as still working on it (user report, 2026-10-03).
    message: update.triageMessage ?? (ended ? undefined : previous?.message),
    lastStep: update.step?.page ?? previous?.lastStep,
    lastStepAt: update.step?.at ?? previous?.lastStepAt,
    // Stamped once, on the update that starts the run: `starting` is the first update a worker
    // emits, and the ones after it must not restart the clock the board prints. A taken-over run
    // carries its real spawn time, so a reload does not reset its clock to 0.
    startedAt:
      update.startedAt ??
      (update.state === 'starting' || !previous?.startedAt
        ? new Date().toISOString()
        : previous.startedAt),
    // Stamped once, on the update that ENDS the run, and kept by every later update about the same
    // finished worker — a second `returned` (the host says it more than once: the process exit and
    // the outcome line) must not reset the "ended Xs ago" counter the board ticks against it. A new
    // run clears it by construction: `previous` is dropped on `starting`.
    endedAt: ended ? (previous?.endedAt ?? new Date().toISOString()) : undefined,
    root: update.root ?? previous?.root,
    spawned: update.spawned ?? previous?.spawned,
  };
  if (taskId) heldTasks.add(taskId);
  agents.set(rowKey(update), row);
  announce();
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
 *
 * The one mutation that does NOT `announce()`, on purpose: its only caller is `buildSnapshot`
 * itself, which folds the work log and then reads `liveAgents()` — so the change is already in the
 * snapshot being built, and announcing would buy nothing but one redundant full board read per
 * progress line a worker writes.
 */
export function noteTrackerWrite(taskId: string, at: string): string[] {
  const stamp = Date.parse(at);
  if (!Number.isFinite(stamp)) return [];
  const lanes: string[] = [];
  for (const row of agents.values()) {
    if (!row.alive || row.taskId !== taskId) continue;
    if (row.startedAt && stamp < Date.parse(row.startedAt)) continue;
    if (row.lastStepAt && stamp <= Date.parse(row.lastStepAt)) continue;
    row.lastStepAt = at;
    // The LANE this vouches for, so the caller can move the runtime's quiet clock too — the board
    // row and that clock are two different pieces of state, and updating only the row is how a
    // worker came to be painted as working and judged as silent in the same minute.
    if (row.role) lanes.push(row.role);
  }
  return lanes;
}

/** The rows a snapshot should carry. A fresh array each call — snapshots are posted, not shared. */
export function liveAgents(): BoardAgent[] {
  return [...agents.values()];
}

/** Drop everything (deactivation, and a clean slate for tests) — subscriptions included, so a
 *  reactivated host subscribes once rather than pushing twice per change. */
export function resetAgents(): void {
  agents.clear();
  heldTasks.clear();
  listeners.clear();
}
