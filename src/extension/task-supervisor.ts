/**
 * The TASK supervisor: a task worker runs because a servable task exists, never because somebody
 * pressed a button. The twin of `triage-supervisor.ts`, and deliberately the same shape — two
 * lanes that spawn on two different signals should not be two different mechanisms to reason
 * about.
 *
 * Two mechanisms, and they answer two different questions:
 *
 *   - a **SELECT** (`nextLeaf`) answers "what is servable right now?" — the backlog that exists at
 *     start-up, after a resume, and after every worker returns. A subscription can never report
 *     rows written before it was opened, so without this half a tracker full of open work sits
 *     idle until the next write.
 *   - a **LIVE SELECT** on the `task` table (`watchTables`) answers "did anything change?" — a task
 *     captured or unblocked from anywhere (another terminal, another window, a worker agent) wakes
 *     this supervisor on the write, with no poll interval in between.
 *
 * WHAT "SERVABLE" MEANS is `pickServable` below, and it has two halves:
 *
 *   - a **RESUME** (`activeTask`): an already-`in_progress` task is served FIRST, before any
 *     `open` leaf. A worker that was interrupted mid-run (killed, timed out, session dropped)
 *     leaves its task `in_progress` with the handoff `work_log` still on it; without this half the
 *     lane would walk past the interrupted work forever and start a different task — the interrupt
 *     already lost the worker's progress, losing the task's too is compounding the loss. The
 *     resumed worker reads the bare work page and continues from the log.
 *   - a **SELECT** (`nextLeaf`): the open backlog, when no task is in progress. This is the SAME
 *     walk the guide step protocol runs when a worker asks for its next task, so this lane can
 *     never be handed work the tracker itself would refuse to serve. That walk already means:
 *     `state === 'open'`, not dependency-blocked, not parked on an unanswered question, no
 *     still-pending children, and archived rows ignored — with priority order applied. Re-deriving
 *     any of that here would be a second, drifting definition of readiness, which is how a lane
 *     ends up spawning workers on tasks that cannot progress.
 *
 * The two halves are ordered by the ROUTER's own order — the router resumes the active task before
 * it ever offers the next leaf (see `runRouter` in `step.ts`), so this lane serves the same order
 * the tracker would. A task the router would refuse (parked on an unanswered question, dependency-
 * blocked) is not served here either: `hasOpenQuestion` is the same parked-gate the router applies,
 * and `nextLeaf` already encodes the rest.
 *
 * The invariants:
 *
 *   - ONE task worker alive at a time. Enforced by a single `inFlight` promise, not by a lock in
 *     the store: the extension host is one JavaScript thread, so a boolean checked and set without
 *     an intervening `await` cannot race, and a second lock would only be a second thing to get
 *     out of sync with this one.
 *   - ONE task per worker. `drain()` takes the one row `pickServable` names, hands it to `spawn`,
 *     and does not look at the pool again until that worker has returned.
 *   - A WORKER ONLY RUNS WHILE ITS TASK IS `in_progress`. The row leaving that state means the unit
 *     of work this process was spawned for is no longer its to do, so it is asked to stop rather
 *     than left to own the lane until it happens to exit. See `enforceClaim`.
 *   - THE VALIDATE PASS NO LONGER COUNTS AGAINST THE CAP (changed 2026-09-16, user ruling: "while
 *     one validates, another may start working on another task"). It used to run INSIDE the
 *     caller's `spawn` promise, so this supervisor held `inFlight` through it and the next task
 *     could not start until the previous task's check had returned. Validation is now its own lane
 *     (`validate-supervisor.ts`), handed the finished task id and drained beside this one. So a
 *     second agent subprocess CAN be alive next to a task worker — a validate worker, on a
 *     different, already-finished task. What this cap still means is exact and unchanged: one TASK
 *     worker at a time. Written down because leaving it implicit is how a second concurrent worker
 *     in THIS lane would sneak in.
 *
 * NO POLL LOOP AND NO TIMED RE-CHECK — the lane reacts, or it sleeps (task e8psvvpneuj8kpyyx6bx).
 * There used to be a `recheckMs` safety tick here: it re-asked whether the subscription was still
 * attached and re-ran the backlog SELECT every 5s. It never spawned by itself, but it was still a
 * timer deciding when the lane looks at the tracker, and the user's ruling is that supervision is
 * the two SELECTs and nothing else. Re-attaching after a runtime swap is now driven by the events
 * that actually cause one: the extension host stops and restarts both supervisors when the project
 * root or the start/pause switch changes, and `retry()` is the "look again" for a lane that went
 * `held`. If the tracker is not up when the supervisor starts, the lane reports that and waits for
 * one of those events rather than burning a tick a second on it.
 */
import { RecordId, type Surreal } from 'surrealdb';
import type { ReviewPlan } from '../engine/resolution-review.ts';
import type { ParallelView } from '../shared/protocol.ts';
import type { WorkerFootprint } from './agent-runtime.ts';
import type { AdoptedRun, WorkerClaim } from './worker-registry.ts';
import { laneCapacity } from '../engine/isolation-recipe.ts';
import {
  type LaneTask,
  overlaps,
  type ResolutionVerdict,
  checkDeadWeave,
  cleanOrphanSpaces,
  runLanes,
  WeaveLane,
  type WeaveRequest,
} from '../engine/lane-pool.ts';
import { parallelStatus, recordSetupCost } from '../engine/parallel-guard.ts';
import { msOf, type TaskRecord } from '../tracker/db/schema.ts';
import {
  getTask,
  hasOpenQuestion,
  IN_PROGRESS_QUERY,
  insertTask,
  LIVE_TASKS_QUERY,
  isBlocked,
  listActiveTasks,
  nextLeaf,
  pickActiveTask,
  setTaskState,
  withoutBlocked,
} from '../tracker/db/tasks.ts';
import { justCloseNote } from '../tracker/dx-notes.ts';
import { type TableWatch, watchTables } from '../tracker/watch.ts';
import { NO_RULING_WAIT_MS, UNATTENDED_HOLD_MS, waitInWords } from './retry-wait.ts';
import { SERVER_ERROR_WAIT_MS } from './server-error.ts';

/** What one spawn attempt did. `skipped` stops the drain: retrying instantly would spin. */
export const TaskSpawn = {
  /** A worker ran AND left a footprint on the tracker — it ended its unit of work, or changed
   *  something. Real work: the lane goes straight on. */
  worked: 'worked',
  /**
   * A worker ran and came back with NOTHING: it only read, only wrote down what it meant to do
   * next, or never reached the tracker at all. The host reads this off the worker's own step calls
   * (`WorkerFootprint` in `agent-runtime.ts`) rather than the lane guessing at it from the row.
   * THE HOST HAS ALREADY DEALT WITH IT by the time the lane sees this word: a run that came back
   * with nothing goes to the judge (`ruleOnStalledExit` in `index.ts`), which hands the task back
   * with a handoff note on it, splits it, or freezes it with a question for the user. So the lane
   * simply looks again — the task it is about has either changed or left the pool, and if it is
   * still servable it is servable with something new on it.
   */
  stalled: 'stalled',
  /**
   * A worker came back with nothing AND NO RULING COULD BE MADE — no judge could be reached, or its
   * answer could not be read. The one case left where the lane waits: it looks again after
   * `NO_RULING_WAIT_MS` rather than re-serving the same task into the same silence immediately.
   * Not a cap and not a punishment; nothing is abandoned.
   */
  deferred: 'deferred',
  /** No worker could be run right now — e.g. the task lane has no profile bound. */
  skipped: 'skipped',
  /**
   * THE ACCOUNT RAN OUT MID-RUN AND THE LANE'S CHAIN HAS A STEP THAT CAN TAKE OVER NOW. The host
   * has put the capped pair on hold, so the next spawn walks past it: the lane goes straight round — to the same task, still in progress,
   * instead of waiting out `UNATTENDED_HOLD_MS` beside a stand-in that is free. User message,
   * 2026-09-25: "If a model runs out of tokens, the other model should take over right away."
   */
  rerouted: 'rerouted',
  /**
   * OPENCODE'S SERVER FAILED THE RUN BEFORE IT GOT A TURN (`server-error.ts`). Not an attempt: the
   * dispatch is taken back off the cap, and the lane waits `serverErrorWaitMs.retry` on this task
   * before serving it again.
   */
  crashed: 'crashed',
  /** The same, `SERVER_ERRORS_BEFORE_THE_PAUSE` times in a row: the server looks down, so the wait
   *  on this task is `serverErrorWaitMs.pause`. Still not an attempt. */
  serverDown: 'serverDown',
} as const;
export type TaskSpawn = (typeof TaskSpawn)[keyof typeof TaskSpawn];

/**
 * THE ONE RULE turning what a worker did into what the lane does about it, so the host and the
 * tests cannot drift apart on it: ending a unit of work or changing something is work; reading,
 * or writing down an intention, is not. See `WorkerFootprint` in `agent-runtime.ts`.
 */
export function spawnFor(footprint: WorkerFootprint): TaskSpawn {
  return footprint === 'ended' || footprint === 'changed' ? TaskSpawn.worked : TaskSpawn.stalled;
}

/** Coarse supervisor state, for logs and for the Board's lane panel. */
export const TaskState = {
  stopped: 'stopped',
  /** Attached, nothing servable — waiting on the LIVE SELECT. */
  idle: 'idle',
  /** A worker is running. Exactly one, by construction. */
  working: 'working',
  /** Nothing can be spawned AT ALL — an unconfigured lane, a foreign claim, an exclusive check,
   *  a worker that failed to start. Never an attempt count: a task that keeps coming back unmoved
   *  is waited on, not given up on. */
  held: 'held',
  /**
   * BETWEEN RUNS, UNDER A RULING. The last worker came back having done nothing, the supervisor
   * ruled on it, and the lane is holding the next spawn for as long as the ruling says. Separate
   * from `idle` since 2026-09-21: the board painted this lane "watching for work" while four open
   * tasks sat in the tracker, which reads as a lane that has lost them rather than one that is
   * deliberately pausing over one of them.
   */
  supervised: 'supervised',
} as const;
export type TaskState = (typeof TaskState)[keyof typeof TaskState];

export interface TaskSupervisorDeps {
  /**
   * The worker a previous window left running in this lane, taken over at activation — asked once
   * per pass, before anything is picked. Absent, or `undefined`, when there is none left to take.
   */
  adopted?: () => AdoptedRun | undefined;
  /** The shared tracker connection. Called on every (re)attach so a swapped runtime is picked up. */
  connect: () => Promise<Surreal>;
  /** Run ONE task worker on this ONE task, resolving when it (and any validate pass) has returned. */
  /** Runs one worker on `task`, started in `cwd` (a recipe space; unset = the project root). */
  spawn: (task: TaskRecord, cwd?: string) => Promise<TaskSpawn>;
  /** The project the lanes run in. Set = up to `lanes` workers at once, each in a recipe space, when its isolation recipe passes (`laneCapacity`). Unset = one worker, in the real tree. */
  projectDir?: string;
  /** Workers wanted at once; `laneCapacity` may grant fewer. Default 1. */
  lanes?: number | (() => number);
  /**
   * Validate lane for a change still in its recipe space: runs the validator there and resolves
   * `true` when it approved (task `done`). Asked only with more than one lane, and only when the
   * worker completed (task `validating`). Approved changes then land one at a time through the
   * weave lane; a rejected one never lands.
   */
  awaitVerdict?: (task: TaskRecord, cwd: string) => Promise<boolean>;
  /**
   * Where a task's change sits while it is in a lane: called with the space before its worker
   * starts and with `undefined` once the lane is done with it. The validate lane picks a completed
   * row up while the worker is still exiting, so it must find the space from the start — else it
   * validates the real tree, rejects, and the change never lands.
   */
  laneSpace?: (taskId: string, cwd: string | undefined) => void;
  /**
   * Weaver: resolves a landing the source refused, in the lane's space, from the records of every
   * involved task. With `reviewResolution` a conflict no longer requeues the task.
   */
  weave?: (req: WeaveRequest) => Promise<void>;
  /** Validate lane for a resolution: ONE review judged against the ACs of every involved task. */
  reviewResolution?: (req: {
    tasks: LaneTask[];
    space: string;
    plan: ReviewPlan;
  }) => Promise<ResolutionVerdict>;
  /**
   * WHY the last spawn was skipped, when the host knows something the lane does not. `skipped` used
   * to be painted with one hardcoded guess — "the lane has no profile bound" — which is the right
   * answer to exactly one of its causes. A lane skipped because its ACCOUNT is out of budget until
   * a stated time was being told to check the Profiles tab (2026-09-22). The host answers instead,
   * in its own sentence; `undefined` keeps the old wording, which is still right when nothing
   * better is known.
   */
  skipReason?: () => string | undefined;

  /** Told on every state change, so the host can log it / paint it. */
  onState?: (state: TaskState, detail: string) => void;
  /**
   * Stop the worker running on this task — it no longer has one. See `enforceClaim` below for why
   * this is an invariant of the lane and not a cleanup nicety. `state` is what the row says now
   * (`validating`, `done`, `open`, … or `gone` for a deleted row), so the host can say WHY.
   */
  stopWorker?: (task: TaskRecord, state: string) => void;
  /**
   * The exclusive check holding the tree right now, or null. A check that cannot be isolated
   * (docker, a port, a database, a browser) runs in the tree ITSELF, and a worker started while it
   * runs edits the files under it — the red that comes back is about the edit, not about the work.
   * So the lane holds its NEXT spawn until the window closes; nothing running is ever interrupted.
   * See tracker/exclusive.ts. Absent means "never held", which is what every test and every host
   * that does not wire it gets.
   */
  exclusiveHold?: () => null | { cmd: string };
  /**
   * THE MACHINE IS BUSY AND A TASK WORKER ALREADY RUNS ON IT (`load-gate.ts`): the lane holds its
   * next spawn, a second CPU-heavy worker would only make every timing noise. Absent = never held.
   */
  loadHold?: () => null | { load: number; threshold: number; running: number };
  /** How often a lane held by such a window looks again. The window closes with no live event, so
   *  this is the only thing that ends the hold. */
  exclusiveRecheckMs?: number;
  /**
   * EVERY WORKER PROCESS RUNNING ON THIS MACHINE RIGHT NOW, whichever window started it — the
   * worker registry's live view (`aliveClaims`), which is the only store that can tell a task
   * somebody is working from a task somebody left behind.
   *
   * The tracker cannot answer that question. `in_progress` is a checkout, not a lock: it stays set
   * behind a worker that was killed, and it is set the same way by a second editor window three
   * seconds after this one claimed it. The registry answers it by process — each spawn writes its
   * pid, its role and the `task:<id>` it was spawned on, and `aliveClaims` drops the entries whose
   * pid is gone or whose pid the kernel has recycled onto something else.
   *
   * Absent means "no evidence", which is what every test and every host that does not wire it gets:
   * the lane behaves exactly as it did before this dep existed.
   */
  liveWorkers?: () => WorkerClaim[];
  /**
   * A task the host has taken out of this lane for the session — a supervisor `stop` that the
   * tracker would not park. The row stays `in_progress`, so resume-first would serve it straight
   * back into the same ruling (task:aaajausn95c0kcauaa2e, 2026-09-26: ~100 times).
   */
  heldOut?: (taskId: string) => boolean;
  /** How many dispatches one task may get inside `windowMs` — `DISPATCH_CAP` unless a test sets it. */
  dispatchCap?: { max: number; windowMs: number };
  /** How long a crashed task waits — `SERVER_ERROR_WAIT_MS` unless a test sets it. */
  serverErrorWaitMs?: { retry: number; pause: number };
}

export interface TaskSupervisor {
  /** Task lanes running now and the weave lane's state; `lanes` = how many may run at once. */
  parallelView(): { lanes: number; wanted: number; lanesWhy?: string } & Pick<ParallelView, 'taskLanes' | 'weave'>;
  /** Attach the live subscription and serve whatever is already servable. Idempotent. */
  start: () => void;
  /**
   * Look again NOW: drop whatever wait an unjudged run has earned and re-attach. The lane
   * recovers on its own since the cap went away, so this is no longer the only way out of a stuck
   * pool — it is the way to skip the wait when the user has just FIXED the cause (bound the lane,
   * changed the model) and does not want to sit it out.
   */
  retry: () => void;
  /** Detach and stop spawning. Any worker already running is left to finish. */
  stop: () => Promise<void>;
  /** Current state — the same value the last `onState` reported. */
  state: () => TaskState;
  /**
   * Count `id` as this lane's own claim. The board's Take over sets a task `in_progress` from this
   * window; without this the lane would read that seconds-old claim as another lane's worker coming
   * up (`foreignFreshClaim`) and hold it for the grace window. Call before the page runs. Takes the
   * short id the board carries as well as the full `task:` one.
   */
  claimed: (id: string) => void;
}

/**
 * How long a task that went `in_progress` under someone else counts as "a worker is coming up on
 * it" rather than "a worker died on it". See `foreignFreshClaim`. Minutes, not seconds: an agent
 * process takes its time to start and reach its first tracker write, and the two errors are not
 * symmetric — erring long means an abandoned task waits a few minutes for its resume, erring short
 * means two agents editing one tree.
 */
export const FOREIGN_CLAIM_GRACE_MS = 180_000;

/** How often a lane held by an exclusive check looks again — seconds, not milliseconds: the thing
 *  it waits for is a test suite, and a busy poll would be the only cost of a rare collision. */
const DEFAULT_EXCLUSIVE_RECHECK_MS = 2_000;

/**
 * How often a lane held because a LIVE WORKER holds its only servable task looks again.
 *
 * Normally nothing waits for this: the other window's worker finishes its unit of work, the task
 * leaves `in_progress`, and the live subscription re-runs the drain on that write. The recheck is
 * for the run that ends WITHOUT a tracker write — the process crashed, was signalled, or was a
 * hand-started `claude` that never touched this task's row at all. Half a minute, because the thing
 * it is waiting for is an operating-system process exiting and there is no event for it.
 */
export const LIVE_CLAIM_RECHECK_MS = 30_000;

/**
 * At most this many dispatches of ONE task per hour. A task that keeps coming back — handed off,
 * stalled, resumed — is passed over until its oldest dispatch leaves the window, and the rest of the
 * pool is served meanwhile. Measured 2026-10-01: 465 task sessions covered 188 tasks, one of them
 * dispatched 59 times. Waited on, never given up on: the cap releases by itself.
 */
export const DISPATCH_CAP = { max: 6, windowMs: 3_600_000 };

const bareId = (id: unknown): string => String(id).replace(/^task:⟨?|⟩$/g, '');
const PATH_RE = /(?:[\w.-]+\/)+[\w.-]+\.\w+/g;

/**
 * The lane's view of a tracker task, with what a resolution review needs from its verification
 * records: `proofs` from its own per-AC checks (a run is rerunnable; a read or a judgement is not,
 * so a touched AC blocks), `covers` from the parent's ACs recorded as carried by this task.
 */
export function laneTaskOf(t: TaskRecord, parent?: TaskRecord): LaneTask {
  const own = (t.ac_checks ?? []).filter(c => !c.subtask);
  const covers = (parent?.ac_checks ?? [])
    .filter(c => c.subtask && bareId(c.subtask) === bareId(t.id))
    .map(c => ({ ac: c.ac, text: parent!.acs?.[c.ac - 1] ?? '' }));
  return {
    id: String(t.id),
    tags: t.tags ?? [],
    acs: t.acs ?? [],
    ...(t.parent && { parent: String(t.parent) }),
    ...(covers.length > 0 && { covers }),
    ...(own.length > 0 && {
      proofs: own.map(c => ({
        ac: c.ac,
        ...(c.exception === undefined && !c.judgement && { check: c.checked }),
        files: [...new Set(`${c.checked} ${c.reachedFrom ?? ''}`.match(PATH_RE) ?? [])],
      })),
    }),
  };
}

export function createTaskSupervisor(deps: TaskSupervisorDeps): TaskSupervisor {
  const recheckMs = deps.exclusiveRecheckMs ?? DEFAULT_EXCLUSIVE_RECHECK_MS;
  /** The pending "look again" timer — an exclusive window that may have closed, a wait that may
   *  be up, or a hold nothing else will wake. One timer for all three: each only ever means
   *  "re-run the drain later". The SOONER deadline wins: a 2s busy re-check asked while a 180s
   *  grace wait is pending used to be dropped, leaving a ready task unserved for the long wait. */
  let recheck: null | ReturnType<typeof setTimeout> = null;
  let recheckAt = Infinity;
  const lookAgainIn = (ms: number): void => {
    if (stopped) return;
    const at = Date.now() + ms;
    if (recheck !== null) {
      if (at >= recheckAt) return;
      clearTimeout(recheck);
    }
    recheckAt = at;
    recheck = setTimeout(() => {
      recheck = null;
      recheckAt = Infinity;
      if (!stopped) void drain();
    }, ms);
  };

  let started = false;
  let stopped = false;
  let state: TaskState = TaskState.stopped;
  let attached: null | { db: Surreal; watch: TableWatch } = null;
  let attaching = false;
  let draining: null | Promise<void> = null;
  /** A `drain()` call absorbed by the in-flight pass — it may carry a write that pass never read. */
  let drainAgain = false;
  /**
   * THE ONE VARIABLE THIS LANE REACTS TO: the task it would serve right now, or null for "nothing".
   *
   * Two writers and one reader, which is the whole supervision model. The writers are the two
   * selects the ask names — the plain SELECT (`pickServable`) that `start()` runs so a pool that
   * existed before this window opened is not invisible, and the LIVE SELECT on `task`, whose
   * callback re-runs that same SELECT so an event and a start-up are indistinguishable downstream.
   * The reader is `drainOnce`. Empty means nothing is spawned and nothing waits; non-empty means
   * one worker for that one row; and the same variable is re-read after the worker returns, which
   * is how "more work → a FRESH agent, otherwise idle" falls out without anybody scheduling it.
   */
  let servable: null | TaskRecord = null;
  /**
   * Every task THIS supervisor has handed to a worker, for the lifetime of the process. Read by
   * `foreignFreshClaim` alone, to tell our own resume-first re-serve from another lane's brand-new
   * claim. Kept rather than cleared on completion: a task served once is ours for the rest of the
   * run, and the set is bounded by the number of tasks one window works.
   */
  const dispatched = new Set<string>();
  /** When each task was dispatched inside the cap window, oldest first. See `DISPATCH_CAP`. */
  const dispatchTimes = new Map<string, number[]>();
  const cap = deps.dispatchCap ?? DISPATCH_CAP;
  /** The moment `id` may be dispatched again, or null when it is under the cap now. */
  const cappedUntil = (id: string): null | number => {
    const now = Date.now();
    const recent = (dispatchTimes.get(id) ?? []).filter(t => now - t < cap.windowMs);
    dispatchTimes.set(id, recent);
    return recent.length >= cap.max ? recent[0] + cap.windowMs : null;
  };
  /**
   * The task this lane is waiting on because NO RULING COULD BE MADE about the last run on it, and
   * the moment it may be served again. The last remnant of the attempt cap and the backoff that
   * replaced it — and unlike both, it is not reached by a task going badly. It is reached only when
   * the judge could not be asked at all (`TaskSpawn.deferred`), and it clears itself. `crashed`
   * marks the other wait: the server failed the last run (`TaskSpawn.crashed` / `serverDown`).
   */
  let waiting: null | { crashed?: boolean; key: string; until: number } = null;
  const serverErrorWait = deps.serverErrorWaitMs ?? SERVER_ERROR_WAIT_MS;

  /**
   * The tasks workers are running on RIGHT NOW, by id — at most `lanes` of them. Set before
   * `deps.spawn` and cleared after it returns — the subjects `enforceClaim` checks on every live event.
   */
  const running = new Map<string, TaskRecord>();
  /** When each running task's lane started it (ISO) — the board's per-lane timer. */
  const laneStarted = new Map<string, string>();
  /** Tasks we have already signalled about, so a burst of live events signals once, not once per
   *  event. Cleared with `running`. */
  const signalled = new Set<string>();
  /** How many workers may run at once: `laneCapacity` of the project, read at `start`. One without
   *  a `projectDir` or a passing isolation recipe. */
  let lanes = 1;
  /** Why `lanes` is 1 although more could be wanted: the setting, or the capacity check's failure. */
  let lanesWhy: string | undefined;
  /** Parallel state the last capacity read saw; a change re-reads capacity at the next drain. */
  let capKey = '';
  /** Lane count the setting asked for at the last capacity read. */
  let capWanted = 1;
  /** Lane self-test still running in the background; no worker is dispatched until it settles. */
  let capPending: Promise<void> | undefined;
  const wantedLanes = (): number => (typeof deps.lanes === 'function' ? deps.lanes() : (deps.lanes ?? 1));
  const parallelKey = (dir: string): string => {
    const p = parallelStatus(dir);
    return JSON.stringify([wantedLanes(), p.parallel, p.setupCostAt ?? null, p.impossible ?? null]);
  };
  /** Parallel switched off in the project's state: flag cleared or an impossible-verdict holds. */
  const parallelOff = (): boolean => {
    if (!deps.projectDir) return false;
    const p = parallelStatus(deps.projectDir);
    return !p.parallel || p.impossible !== undefined;
  };
  /** Reads lane capacity (runs the self-test when parallel is on); returns the failure, if any. */
  const readCapacity = (dir: string): string | undefined => {
    const wanted = wantedLanes();
    const cap = laneCapacity(dir, wanted);
    capWanted = wanted;
    lanes = cap.lanes;
    if (cap.failure === undefined && cap.setupCostMs !== undefined) recordSetupCost(dir, cap.setupCostMs);
    capKey = parallelKey(dir);
    // Self-test running in the background (it can take minutes): the host stays free, dispatch
    // waits for it in `drainOnce`, and its verdict is read and shown the moment it settles.
    if (cap.pending) {
      const pending = cap.pending.then(() => {
        if (capPending === pending) capPending = undefined;
        if (stopped) return;
        const failure = readCapacity(dir);
        deps.onState?.(
          state,
          failure === undefined
            ? `parallel lanes on: up to ${lanes} task workers at once`
            : `parallel lanes unavailable, tasks run in the real tree: ${failure}`,
        );
      });
      capPending = pending;
    }
    lanesWhy =
      wanted <= 1
        ? 'setting progressHarness.taskLanes is 1'
        : lanes <= 1
          ? `capacity: ${cap.failure ?? 'lane capacity is 1'}`
          : undefined;
    return wanted > 1 && lanes <= 1 ? (cap.failure ?? 'lane capacity is 1') : undefined;
  };
  /** Workers taken over from a previous window that still hold a lane (only counted with lanes > 1). */
  let adoptedLive = 0;
  /** A worker that could not start holds the lane until then (or `retry`), so its unclaim write does not spin it. */
  let heldUntil = 0;
  const areaOf = (t: TaskRecord): LaneTask => laneTaskOf(t);
  /** A task already running, or one whose area overlaps a running one, is not dispatched now. */
  // A task waiting on one still in a lane waits until its change has LANDED: approved (done) is
  // not enough while the change sits in that lane's space.
  const laneBusy = (t: TaskRecord): boolean =>
    running.has(String(t.id)) ||
    [...running.values()].some(r => overlaps(areaOf(t), areaOf(r))) ||
    (t.blocked_by ?? []).some(b => running.has(String(b)));

  /**
   * A WORKER ONLY RUNS WHILE ITS TASK IS `in_progress`. The moment the row leaves that state the
   * worker is asked to stop.
   *
   * This is the lane's rule, not a cleanup: a task worker is spawned for ONE unit of work, and
   * `in_progress` is the tracker saying that unit is still outstanding and held by a process. When
   * the worker submits the completion the row becomes `validating` — a verdict the VALIDATE lane
   * owns, on its own worker — and when it parks a question or hands the task back, the row is
   * somebody else's again. In all three cases the process has no task left, so anything it still
   * does is done to a task it does not hold.
   *
   * MEASURED 2026-09-17 on `task:hjgbyv256knbd2d0l4cg`: the worker's last tracker write was at
   * 08:49:40Z and the process was still alive 24 minutes later. `deps.spawn` resolves on process
   * EXIT, so the lane held its one-worker slot the whole time — no error, no state change, the board
   * simply quiet with 55 tasks open. A ceiling would not have caught it either: the run was well
   * inside the 30-minute worker timeout.
   *
   * Driven by the live `task` subscription, so there is no timer here — the state change IS the
   * event, which is the same rule the rest of this lane runs on (task e8psvvpneuj8kpyyx6bx).
   */
  const enforceClaim = async (db: Surreal): Promise<void> => {
    for (const [id, task] of [...running]) {
      if (signalled.has(id)) continue;
      const row = await getTask(db, task.id).catch(() => undefined);
      const now = row?.state ?? 'gone';
      // Re-checked after the read: a burst of live events runs this concurrently, and each call
      // passed the guard above before any of them got here.
      if (now === 'in_progress' || signalled.has(id) || !running.has(id)) continue;
      signalled.add(id);
      deps.stopWorker?.(task, now);
    }
    // AND NOTHING IS SAID ABOUT IT — user ruling, 2026-09-21: "the process must be killed instantly
    // and silently, with no logs — that is the natural behaviour for every task". This fires on
    // every task the lane finishes, so the earlier `finishing up on <id>` lane state was a line the
    // board got once per task for the ordinary end of a worker. The state the row moved to is the
    // event, and the lane goes on saying `task worker on <id>` for the seconds until the process
    // exits — which is true: it is still holding that process, and it stops holding it the moment
    // it is gone.
  };

  /**
   * THE DISPATCH IS THE CLAIM — the lane marks the task `in_progress` itself, before the worker runs.
   *
   * It used to wait for the WORKER to claim its own task with `{"page":"start"}`, which is a
   * subprocess boot, a system prompt, a brief and however many turns of reading later — measured at
   * six minutes on 59gzbw4ch76qw3y3uh1a (spawned 00:05:24Z, first tracker write 00:11:38Z). For
   * that whole window the board said "task worker on 59gzbw…" while the tracker still said `open`,
   * so the Tasks tab showed nothing in progress and the two halves of the panel contradicted each
   * other. Worse than cosmetic: `in_progress` is what tells every OTHER reader — this lane's own
   * resume half, a plugin session on the same store, the "in progress, but not in a lane here" row
   * — that somebody is holding this task. An unclaimed dispatched task is servable to all of them.
   *
   * The claim is the truth as soon as the spawn exists: a process is being started for this task.
   * The row goes back to `open` if the spawn declines or throws (below), and a worker that dies
   * holding it is released by the stranded-task sweep (`stranded-tasks.ts`).
   *
   * `resume` is decided from the row as it was READ, before this runs, so a freshly claimed open
   * task is still briefed as a fresh start and not as a resume.
   */
  /**
   * THE FOREIGN FRESH CLAIM — the one reason this lane refuses a task it would otherwise resume
   * (task joe15rx2fm9kpbua2fu5, the user's own report: several workers were dispatched onto one
   * in-progress task within moments of each other, each ran its own copy of the same surrealkv
   * repro, and five-plus orphaned zsh/surreal processes on different ports were left mid-test with
   * nobody to reap them).
   *
   * The RESUME half of `pickServable` serves an `in_progress` task FIRST, and it must: an
   * interrupted worker's task is otherwise walked past forever. What it cannot tell apart is an
   * interrupted run from a run that started a moment ago in ANOTHER lane. The "one task worker at
   * a time" invariant above is a single in-process `inFlight` promise, which is exactly as wide as
   * this extension host — so a second host, a reload, or a lane driven by the plugin's hooks sees
   * a bare `in_progress` row and reads it as work to resume.
   *
   * The two facts that separate them are both already here. OWNERSHIP: `dispatched` is every task
   * THIS supervisor has spawned a worker for, so a task we claimed and are still serving is never
   * refused by this rule — resume-first across back-to-back sessions is untouched, which matters
   * because `started_at` is stamped once at the claim and a long task stays young for its first
   * minutes. AGE: `started_at` is stamped `time::now()` on entry to `in_progress` and cleared on
   * every exit (`setTaskState`), so it dates the CURRENT run. A claim that is not ours and is only
   * seconds old is another lane's worker still coming up, not a corpse.
   *
   * Returns the held line to show, or `null` to serve the task normally. Refusing is safe to
   * recover from and needs no timer: the live subscription re-runs the drain on every `task` write,
   * so the other lane's first progress entry re-asks the question, and once the window has passed
   * the resume happens as it always did.
   */
  const foreignFreshClaim = (task: TaskRecord): null | string => {
    if (task.state !== 'in_progress') return null;
    if (dispatched.has(String(task.id))) return null;
    if (!task.started_at) return null;
    const ageMs = Date.now() - msOf(task.started_at);
    // A negative age is a clock skew between this host and the tracker, not a fresh claim; it is
    // read as "no evidence" rather than as an infinitely young run.
    if (ageMs < 0 || ageMs >= FOREIGN_CLAIM_GRACE_MS) return null;
    const secs = Math.round(ageMs / 1000);
    return (
      `${String(task.id)} went in-progress ${secs}s ago and this lane did not start it — another ` +
      "lane's worker is coming up on it, so no second worker is being dispatched. The lane looks " +
      'again on the next write to that task.'
    );
  };

  /**
   * A LIVE WORKER PROCESS IS ALREADY ON THIS TASK — the guard `foreignFreshClaim` above cannot be,
   * because it reasons from a timestamp and this one reasons from the process table.
   *
   * The two cover different holes and both are needed. `foreignFreshClaim` catches the seconds
   * between another lane claiming a task and its worker producing any evidence — including a lane
   * on a DIFFERENT machine, which no registry here can see. It expires, though, and it has to: an
   * interrupted worker's task must become resumable again, and the only way to tell "interrupted"
   * from "still running" out of a tracker row is to wait and see. This guard is the other half —
   * for as long as the process is actually alive, on this machine, whichever window spawned it, the
   * task is not ours to serve, and no grace window makes it ours.
   *
   * SCOPED TO `role === 'task'` deliberately. Two lanes may legitimately hold a worker on the SAME
   * task id — a task worker, and after a completion a validate worker — and each lane enforces its
   * own claim on its own state word (see `stopWorkersFor`). Unscoped, this lane would refuse to
   * resume a task its own validate pass is finishing with.
   *
   * It also sees a worker that has been signalled and is winding down: every sweep in
   * `worker-registry.ts` keeps a signalled entry, marked `stoppedAt`, until its pid is gone, so a
   * task stopped under a still-running worker is not served again until that process exits.
   */
  const liveWorkerOn = (task: TaskRecord): null | WorkerClaim => {
    const id = String(task.id);
    return (deps.liveWorkers?.() ?? []).find(c => c.role === 'task' && c.subject === id) ?? null;
  };

  /**
   * The task the last `pickServable` PASSED OVER because a live worker holds it, and the claim that
   * proved it. Only read when the pass-over left nothing else to serve — the lane is then held on a
   * fact no tracker row states, and saying "nothing servable" there would be a lie about a board
   * that can plainly show the task sitting in progress.
   */
  let passedOver: null | { id: string; claim: WorkerClaim } = null;
  /** The task the last `pickServable` passed over because it hit `DISPATCH_CAP`, and when it frees. */
  let capped: null | { id: string; until: number } = null;
  /** Pass `task` over when it is at the cap, remembering the one that frees first. */
  const atCap = (task: TaskRecord): boolean => {
    const id = String(task.id);
    const until = cappedUntil(id);
    if (until === null) return false;
    if (!capped || until < capped.until) capped = { id, until };
    return true;
  };
  /** Tasks already named in a pass-over lane line — one line per task, not one per pass. */
  const declaredDone = new Set<string>();

  const heldByLiveWorker = (id: string, claim: WorkerClaim): string =>
    `${id} already has a live task worker on it (pid ${claim.pid}` +
    `${claim.host === undefined ? '' : `, under editor host ${claim.host}`}) that this window did ` +
    'not start — a second worker on one task means two agents editing one checkout, so none is ' +
    'being dispatched. The lane looks again when that process exits.';

  const countChildren = async (db: Surreal, task: TaskRecord): Promise<number> => {
    const [n] = await db.query<[number]>(
      'RETURN array::len((SELECT VALUE id FROM task WHERE parent = $id))',
      { id: task.id },
    );
    return n;
  };

  const claimForDispatch = async (db: Surreal, task: TaskRecord): Promise<TaskRecord> => {
    if (task.state === 'in_progress') return task;
    await setTaskState(db, task.id, 'in_progress');
    // Re-read, because this row is also the BASELINE the no-progress check compares against: left
    // as the pre-claim snapshot, the claim itself would read as the worker having moved the task
    // and the anti-spin cap would never see a spin again.
    return (await getTask(db, task.id)) ?? task;
  };

  /** Hand a claim back when no worker will run after all — an unworked `in_progress` row is a
   *  hold nobody is holding, and the next reader has no way to tell that from live work. */
  const unclaim = async (db: Surreal, claimed: TaskRecord, original: TaskRecord): Promise<void> => {
    if (original.state === 'in_progress' || claimed.state !== 'in_progress') return;
    await setTaskState(db, claimed.id, 'open').catch(() => undefined);
  };

  /**
   * The held line, so a human can see what actually blocked the lane — not just the task id and a
   * count. The board renders this verbatim (RightNowPanel's reason line / useBoard's heldTitle).
   *
   * Which is why the QUOTED parts are clamped. A task's title is whatever was filed as one, and a
   * decision filed as a task carries its whole argument there — task:ldc6lx9zrguiyvkbdo3i is 1.4k
   * characters of prose. Pasted in whole, the lane's own sentence ("still servable after 3
   * attempts") is buried in the middle of a red wall, and the board reads as a crash rather than
   * as a lane waiting for a human. The id stays unclamped: it is the part you act on.
   */
  const brief = (text: string, max: number): string =>
    text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

  /**
   * WHY NOTHING IS SERVABLE, counted from the tracker rather than left as "nothing to pick up".
   *
   * Reported 2026-09-21: the board said "Task lane — watching for work" with four open tasks in
   * the tracker, which is true and useless. `nextLeaf` refuses a task for exactly three reasons —
   * it is parked on an unanswered question, it is blocked by unfinished work, or it sits under
   * something that is — and an in-progress task is skipped when a question parks it too. The lane
   * says which, so the reader knows whether to answer a question or to wait.
   */
  const whyNothingServable = async (db: Surreal, except?: string): Promise<string> => {
    const all = await listActiveTasks(db);
    // `except` is the capped task, already named in the line this one follows.
    const live = all.filter(t => t.id.toString() !== except);
    if (live.length === 0) {
      return except === undefined
        ? 'the tracker holds no unfinished task — waiting on the live subscription'
        : 'no other unfinished task';
    }
    const byId = new Map(all.map(t => [t.id.toString(), t]));
    const of = (state: string): TaskRecord[] => live.filter(t => t.state === state);
    // `questions` is a STATE, not a flag: the schema event moves a task there the moment it carries
    // an unanswered question, so a parked task is never `open` and counting `open` alone found one
    // task where the user could see four.
    const parked = of('questions').length;
    const open = of('open');
    const blocked = open.filter(t => isBlocked(t, byId)).length;
    // Everything left is open and clear in itself, so what refused it was the WALK: an ancestor is
    // blocked or parked, or a subtask of it is still unfinished.
    const unreachable = open.length - blocked;
    const why: string[] = [];
    if (parked > 0) why.push(`${parked} parked on an unanswered question`);
    if (blocked > 0) why.push(`${blocked} blocked by unfinished work`);
    if (unreachable > 0) {
      why.push(`${unreachable} behind an ancestor or a subtask that is not finished`);
    }
    if (of('in_progress').length > 0) {
      why.push(
        `${of('in_progress').length} in progress — held by a worker this lane does not own, or parked`,
      );
    }
    if (of('validating').length > 0)
      why.push(`${of('validating').length} waiting on the validate lane`);
    if (of('feedback').length > 0) why.push(`${of('feedback').length} in feedback`);
    const counted = live.length === 1 ? '1 unfinished task' : `${live.length} unfinished tasks`;
    if (except !== undefined) return `the other ${counted}, none servable: ${why.join(', ')}`;
    return `${counted}, none servable: ${why.join(', ')} — waiting on the live subscription`;
  };

  const waitingDetail = (task: TaskRecord, key: string, until: number): string => {
    const bits = [
      `${key} "${brief(task.title ?? task.summary ?? 'untitled', 100)}" came back with nothing and no supervisor ruling could be made about it — trying it again in ${waitInWords(until - Date.now())}`,
    ];
    bits.push(
      'nothing was decided about this task, so nothing about it has changed — check that a profile is bound in the Profiles tab',
    );
    if (task.pending_review) {
      bits.push(
        'pending_review is set — a triage-lane change must be reconciled before complete is allowed',
      );
    }
    if (task.work_log && task.work_log.length > 0) {
      bits.push(`last log entry: ${brief(task.work_log[task.work_log.length - 1], 160)}`);
    }
    return bits.join(' — ');
  };

  // Only (state, detail) transitions reach `onState`. A burst of live events re-runs the same
  // SELECT and lands on the same annotation repeatedly; replaying idle/held would spam the log AND
  // re-push a snapshot the Board already has. A NEW task line (`task worker on <id>`) still emits, because
  // its detail differs.
  // `topic`: a detail that only re-measures the same hold (the load number) is the same news.
  let last: { state: TaskState; detail: string; topic?: string } = {
    state: TaskState.stopped,
    detail: '',
  };
  const setState = (next: TaskState, detail: string, topic?: string): void => {
    if (last.state === next && (last.detail === detail || (topic !== undefined && last.topic === topic))) return;
    last = { state: next, detail, ...(topic !== undefined && { topic }) };
    state = next;
    deps.onState?.(next, detail);
  };

  const ensureAttached = async (): Promise<null | Surreal> => {
    if (stopped || attaching) return attached?.db ?? null;
    attaching = true;
    try {
      const db = await deps.connect();
      if (attached?.db === db) return db;
      if (attached) {
        const stale = attached;
        attached = null;
        await stale.watch.kill().catch(() => undefined);
      }
      // Unfiltered on purpose, and UPDATE is the important half here: most tasks become servable by
      // an UPDATE (a question answered, a blocker finished, a child completed), not by a CREATE.
      // The authoritative answer is the `pickServable` SELECT `drain` runs, never the event itself.
      // Two things happen on a `task` event, in this order: the worker that no longer holds its task
      // is asked to stop, and then the lane looks for work. The order matters — the second half is
      // absorbed by the in-flight promise while a worker runs, so checking the claim after it would
      // never run until that worker exited, which is the exact wait being fixed.
      const watch = await watchTables(db, ['task'], () => {
        void enforceClaim(db).finally(() => void drain());
      });
      if (stopped) await watch.kill().catch(() => undefined);
      else attached = { db, watch };
      return db;
    } finally {
      attaching = false;
    }
  };

  /**
   * Take the one servable task, run ONE worker on it, repeat until nothing is servable.
   * Re-entrant calls (a live event arriving mid-run) do not start a second pass — they are
   * absorbed by the in-flight promise, which is the one-at-a-time invariant.
   */
  const drain = (): Promise<void> => {
    // ABSORBED, NOT DROPPED. USER REPORT, 2026-10-06: a project lane sat idle beside a task the
    // router would serve. The validator's `reject` sets the task `open` as its LAST write; the
    // event for it arrived while the pass started by its earlier writes was still concluding
    // "nothing servable", and with no further write nothing ever looked again. So a call that
    // lands mid-pass buys one more pass after a pass that ended idle — still one pass at a time.
    // Only idle: a held pass is waiting on purpose (a timer, `retry`), and its own claim/unclaim
    // writes would otherwise re-arm this into a spin.
    if (draining) {
      drainAgain = true;
      return draining;
    }
    drainAgain = false;
    // A FAILED PASS IS REPORTED HERE, because every caller hands this promise to the floor
    // (`void drain()` on the live event and in `attachAndSelect`). USER REPORT, 2026-09-15:
    // "i clicked continue work on harness, but no worker started" — and the board said nothing.
    // An error raised while the lane looked for its task (the SELECT, the claim write, the
    // unclaim) was an unobserved rejection: the lane kept painting the state it was already in,
    // nothing reached the output channel or the feed, and the press looked like it had worked.
    // A lane that cannot start says why, in the same place every other reason is said.
    draining = drainOnce()
      .catch((err: unknown) => {
        setState(
          TaskState.held,
          `the task lane stopped on an error and started nothing: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        draining = null;
        if (drainAgain && !stopped && state === TaskState.idle) void drain();
        // A held pass still owes the absorbed write a look — after the short re-check, not at once
        // (no spin), and not after the hold's own long wait (a task finished meanwhile sat unserved).
        else if (drainAgain && !stopped) lookAgainIn(recheckMs);
      });
    return draining;
  };

  /**
   * The one servable task right now: the in-progress (interrupted) task first, else the next open
   * leaf. The RESUME half is what keeps an interrupted worker's task reachable — see the header.
   * The parked-gate (`hasOpenQuestion`) mirrors the router, which also refuses to resume a task
   * parked on an answer the worker cannot supply.
   */
  const pickServable = async (db: Surreal): Promise<null | TaskRecord> => {
    passedOver = null;
    capped = null;
    const [inProgress] = await db.query<[TaskRecord[]]>(IN_PROGRESS_QUERY);
    // A TASK ITS OWN NOTE DECLARES DONE IS LEFT FOR A HUMAN TO CLOSE. Served again, it is read by a
    // worker that dies before the close (ix7bruuphc52lsdbp2gb: 4 runs, 0 progress), and served
    // first it holds the whole lane. Filtered out of the resume pick rather than returned-and-
    // skipped, so a second in-progress task behind it is still the one resumed.
    const rows: TaskRecord[] = [];
    for (const task of inProgress ?? []) {
      const note = justCloseNote(task.dx_notes);
      if (!note) rows.push(task);
      else if (!declaredDone.has(String(task.id))) {
        declaredDone.add(String(task.id));
        setState(
          TaskState.held,
          `passing over ${String(task.id)}: its note [${note.id}] says the work is done — it needs a human to close it, not another worker`,
        );
      }
    }
    // A task still waiting on its dependencies is not work, whatever its state says: resumed, its
    // worker only finds it blocked and hands it back.
    const resumable = (await withoutBlocked(db, rows)).filter(t => !laneBusy(t) && !atCap(t));
    const active = pickActiveTask(resumable);
    if (active && !hasOpenQuestion(active) && !deps.heldOut?.(String(active.id))) {
      const claim = liveWorkerOn(active);
      // PASS OVER IT, do not hold on it. The resume half is the ONE place a task another window is
      // working gets served, and the open backlog behind it is still entirely ours — holding the
      // whole lane because somebody else is busy would trade one bug for an idle window. This is
      // what "the second window just serves a different task" means.
      if (!claim) return active;
      passedOver = { id: String(active.id), claim };
    }
    // The cap is a SKIP in the walk, not a stop: an open capped task first in order would
    // otherwise hide every task behind it (msg:1zrw68x3krxof1bhk3ht, 103 waiting).
    const leaf = await nextLeaf(db, t => laneBusy(t) || atCap(t));
    if (!leaf || deps.heldOut?.(String(leaf.id))) return null;
    // An OPEN task can carry a live worker too: a task set back to open by hand while its worker
    // winds down, and a hand-started `claude` is in no lane at all.
    const claim = liveWorkerOn(leaf);
    if (!claim) return leaf;
    passedOver = { id: String(leaf.id), claim };
    return null;
  };

  const drainOnce = async (): Promise<void> => {
    while (!stopped) {
      // Lane self-test running in the background: lane count is unknown until it settles.
      if (capPending) {
        await capPending;
        continue;
      }
      // A WORKER A PREVIOUS WINDOW LEFT RUNNING HOLDS ONE LANE until it ends: with one lane that is
      // the whole supervisor; with more, the other lanes fill beside it.
      const adopted = deps.adopted?.();
      if (adopted) {
        setState(
          TaskState.working,
          `task worker on ${adopted.subject ?? 'its last subject'} — taken over from a previous window`,
        );
        if (lanes <= 1) {
          await adopted.done.catch(() => undefined);
          continue;
        }
        adoptedLive++;
        void adopted.done
          .catch(() => undefined)
          .finally(() => {
            adoptedLive--;
            if (!stopped) void drain();
          });
        continue;
      }
      // Parallel switched off mid-run: drain — no new spawn until lanes in flight have landed, then one lane.
      if (lanes > 1 && parallelOff()) {
        lanes = 1;
        const p = parallelStatus(deps.projectDir!);
        const why = p.impossible ?? p.evidence;
        deps.onState?.(state, `parallel lanes off, one lane in the real tree from now: ${why ?? 'hand-back failed'}`);
      }
      // PARALLEL PROVEN MID-RUN: research or repair recorded a passing self-test — re-read capacity
      // so more lanes open now, without a reload.
      // LANE COUNT CHANGED on the board: lowered too, so fewer lanes open from the next spawn.
      if (
        deps.projectDir &&
        ((lanes <= 1 && wantedLanes() > 1) || wantedLanes() !== capWanted) &&
        parallelKey(deps.projectDir) !== capKey
      ) {
        readCapacity(deps.projectDir);
        if (lanes > 1) deps.onState?.(state, `parallel lanes on: up to ${lanes} task workers at once`);
      }
      // Every lane taken: a worker ending calls `drain` again.
      if (running.size + adoptedLive >= lanes) return;
      if (Date.now() < heldUntil) return;
      const db = attached?.db ?? (await ensureAttached());
      if (!db || stopped) return;

      // HOLD THE NEXT SPAWN, never the running worker. The window belongs to a check that cannot
      // be isolated; starting a second worker into it is what turns its result into noise.
      const held = deps.exclusiveHold?.() ?? null;
      if (held) {
        setState(
          TaskState.held,
          `holding the next spawn while an exclusive check runs in the project root (${held.cmd}) — a worker started now would edit the tree under it`,
        );
        lookAgainIn(recheckMs);
        return;
      }

      const busy = deps.loadHold?.() ?? null;
      if (busy) {
        setState(
          TaskState.held,
          `holding the next spawn: machine busy (load ${busy.load.toFixed(0)}, over ${busy.threshold.toFixed(0)}) with ${busy.running} task worker(s) already running`,
          'machine-busy',
        );
        lookAgainIn(recheckMs);
        return;
      }

      servable = await pickServable(db);
      const next = servable;
      if (!next) {
        // Other lanes still running: their end calls `drain` again, and the board keeps naming them.
        if (running.size || adoptedLive) return;
        // Nothing left to serve BECAUSE of a live worker, not because the pool is empty — `held`,
        // and named, so the board says which process and which task rather than "watching for work"
        // beside a task the Tasks tab shows in progress.
        if (passedOver) {
          setState(TaskState.held, heldByLiveWorker(passedOver.id, passedOver.claim));
          lookAgainIn(LIVE_CLAIM_RECHECK_MS);
          return;
        }
        if (capped) {
          setState(
            TaskState.supervised,
            `${capped.id} was dispatched ${cap.max} times within ${waitInWords(cap.windowMs)} — ` +
              `leaving it alone, trying it again in ${waitInWords(capped.until - Date.now())}; ` +
              (await whyNothingServable(db, capped.id)),
          );
          lookAgainIn(capped.until - Date.now());
          return;
        }
        setState(TaskState.idle, await whyNothingServable(db));
        return;
      }
      const key = String(next.id);
      // Refuse a claim that is not ours and is seconds old — see `foreignFreshClaim`. Checked
      // before anything else, so another lane's worker cannot be mistaken for this lane's spin.
      const foreign = foreignFreshClaim(next);
      if (foreign) {
        setState(TaskState.held, foreign);
        // The grace window EXPIRING is not an event anybody writes, so without this the lane would
        // sit on a dead claim until something else touched the row.
        lookAgainIn(FOREIGN_CLAIM_GRACE_MS);
        return;
      }
      // THE LAST WAIT IN THIS LANE, and it is not about the task going badly: it is reached only
      // when the judge could not rule on the previous run at all (`TaskSpawn.deferred`). A task the
      // supervisor DID rule on is served again immediately, because the ruling changed something —
      // a handoff note on it, parts in its place, or a question that takes it out of the pool. The
      // lane is `idle` while it waits, because it is going to look by itself; `held` is for the
      // holds a human has to clear.
      if (waiting?.key === key) {
        const left = waiting.until - Date.now();
        if (left > 0) {
          setState(
            TaskState.supervised,
            waiting.crashed
              ? `${key}: the last run died on an infrastructure error before it got a turn — not counted against the task, trying it again in ${waitInWords(left)}`
              : waitingDetail(next, key, waiting.until),
          );
          lookAgainIn(left);
          return;
        }
        waiting = null;
      }

      // The pick is a read from before the awaits above: a worker can land this very task in
      // between (its end runs on its own promise), and serving the stale row runs it twice.
      const fresh = await getTask(db, next.id).catch(() => null);
      if (stopped) return;
      if (!fresh || fresh.state !== next.state || laneBusy(fresh)) continue;
      dispatched.add(key);
      dispatchTimes.set(key, [...(dispatchTimes.get(key) ?? []), Date.now()]);
      const claimed = await claimForDispatch(db, next);
      const childrenBefore = await countChildren(db, next);
      running.set(key, claimed);
      laneStarted.set(key, new Date().toISOString());
      signalled.delete(key);
      setState(TaskState.working, `task worker on ${[...running.keys()].join(', ')}`);
      // The worker runs beside this loop, so the next free lane is filled now; its end calls `drain`.
      void runDispatched(db, next, claimed, childrenBefore).catch((err: unknown) => {
        setState(
          TaskState.held,
          `the task lane stopped on an error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  };

  /** Runs `deps.spawn` for one task — in a recipe space through `runLanes` when the project has
   *  more than one lane — and reads what the worker did. */
  /** One weave lane for every lane this supervisor runs: one landing at a time, across tasks. */
  const weaveLane = new WeaveLane();
  const reopen = async (id: string): Promise<void> => {
    const db = await deps.connect();
    await setTaskState(db, new RecordId('task', id.replace(/^task:⟨?|⟩$/g, '')), 'open');
  };
  const fileRepairTask = async (t: { summary: string; ask: string }): Promise<string> => {
    const row = await insertTask(await deps.connect(), {
      title: t.ask,
      summary: t.summary,
      verify:
        'Recipe self-test passes and parallel is on again, or an impossible-verdict is recorded.',
    });
    return String(row.id);
  };
  const spawnInLane = async (task: TaskRecord): Promise<TaskSpawn> => {
    if (!deps.projectDir) return deps.spawn(task);
    let outcome = TaskSpawn.skipped as TaskSpawn;
    // The parent's records say which of its ACs this task covers.
    const parent = task.parent
      ? await getTask(await deps.connect(), task.parent as RecordId<'task'>).catch(() => null)
      : null;
    const [result] = await runLanes({
      weaveLane,
      projectDir: deps.projectDir,
      wanted: lanes,
      tasks: [laneTaskOf(task, parent ?? undefined)],
      // Wanted lanes but got one: say why in the log instead of silently using the real tree.
      onFallback: (reason: string) => deps.onState?.(state, `parallel lanes unavailable, task runs in the real tree: ${reason}`),
      // Hand-back broke: parallel is switched off and the evidence goes into a task on the board.
      fileRepairTask,
      // A red rerun, or the review marking one task incompatible: only that task goes back to work.
      onReopen: (id: string) => void reopen(id),
      // A reopened child leaves the parent ACs it covered uncovered: the parent waits on it again.
      onCoverageLost: ({ parent }: { parent: string }) => void reopen(parent),
      spawn: async (lane, cwd) => {
        deps.laneSpace?.(String(task.id), cwd);
        outcome = await deps.spawn(task, cwd);
        // Proofs exist only once the worker completed; the lane keeps this object as the landed
        // record a later resolution review reads, so they are filled in here.
        const db = await deps.connect();
        const row = await getTask(db, task.id).catch(() => undefined);
        if (!row) return;
        const parent = row.parent
          ? await getTask(db, row.parent).catch(() => undefined)
          : undefined;
        Object.assign(lane, laneTaskOf(row, parent ?? undefined));
      },
      // task -> validate -> weave: a completed change is judged in its space before it lands.
      ...(lanes > 1 &&
        deps.awaitVerdict && {
          validate: async (_: LaneTask, cwd: string) => {
            const row = await getTask(await deps.connect(), task.id);
            return row?.state === 'validating' ? deps.awaitVerdict!(row, cwd) : undefined;
          },
        }),
      ...(deps.weave &&
        deps.reviewResolution && {
          weave: deps.weave,
          reviewResolution: deps.reviewResolution,
        }),
      // A call only the user can make lands in the tracker's lane_question table.
      ...(lanes > 1 && { questions: await deps.connect() }),
    }).finally(() => deps.laneSpace?.(String(task.id), undefined));
    if (result?.reopened || result?.held) return outcome;
    // Its change could not land even on a fresh source: the source is untouched, and the task goes
    // back to the queue, uncounted, to run again on whatever the source holds by then.
    if (
      result?.conflict !== undefined &&
      outcome !== TaskSpawn.crashed &&
      outcome !== TaskSpawn.serverDown
    )
      return TaskSpawn.rerouted;
    return outcome;
  };

  const runDispatched = async (
    db: Surreal,
    next: TaskRecord,
    claimed: TaskRecord,
    childrenBefore: number,
  ): Promise<void> => {
    const key = String(next.id);
    // A spawn that THREW is not a spawn that declined: folding both into `skipped` made every
    // crash read as "lane unconfigured?" on the board, an explanation for a cause that did not
    // happen. Each holds, and each says which one it was.
    let outcome: TaskSpawn;
    try {
      outcome = await spawnInLane(next);
    } catch (err) {
      running.delete(key);
      laneStarted.delete(key);
      heldUntil = Date.now() + UNATTENDED_HOLD_MS;
      await unclaim(db, claimed, next);
      const why = err instanceof Error ? err.message : String(err);
      setState(TaskState.held, `the task worker for ${key} failed to start: ${why}`);
      // Held, but not LATCHED — see the triage lane's twin.
      lookAgainIn(UNATTENDED_HOLD_MS);
      return;
    }
    running.delete(key);
    laneStarted.delete(key);
    if (stopped) return;
    // Kept claimed: the stand-in picks the same task up as the in-progress one, first. The capped
    // run got no turn, so it is not a dispatch: counted, it can put the task at the cap and hide
    // it from the stand-in, leaving an `in_progress` claim nobody holds (msg:s1qauhbehh4hfueqvqco).
    if (outcome === TaskSpawn.rerouted) {
      dispatchTimes.get(key)?.pop();
      void drain();
      return;
    }
    // The server failed the run before it got a turn: no attempt was made, so none is counted.
    if (outcome === TaskSpawn.crashed || outcome === TaskSpawn.serverDown) {
      dispatchTimes.get(key)?.pop();
      const wait = outcome === TaskSpawn.crashed ? serverErrorWait.retry : serverErrorWait.pause;
      waiting = { crashed: true, key, until: Date.now() + wait };
      void drain();
      return;
    }
    // A run that filed a subtask handed work to a child; it is not a spin. Counted, a parent
    // working through one child per run hits the cap and the lane idles beside it
    // (msg:yvd20empoeq6fpe0h7ld).
    if ((await countChildren(db, next)) > childrenBefore) dispatchTimes.get(key)?.pop();
    if (outcome === TaskSpawn.skipped) {
      heldUntil = Date.now() + UNATTENDED_HOLD_MS;
      await unclaim(db, claimed, next);
      setState(
        TaskState.held,
        deps.skipReason?.() ??
          `no task worker could be started for ${key} — the task lane has no profile bound (Profiles tab)`,
      );
      lookAgainIn(UNATTENDED_HOLD_MS);
      return;
    }
    // THE WORKER SAYS WHAT IT DID; the lane does not guess, and it no longer COUNTS either.
    //
    // `stalled` means the session left no footprint on the tracker — read-only, or a "resumed
    // here — next: …" line written before the work and nothing after it. The lane used to answer
    // that by itself: three of them and it latched, then (from 2026-09-20) by waiting a little
    // longer each time. Both were ways of spending time instead of deciding anything, and the
    // user threw them out — the host asks the JUDGE now, before this promise resolves, and by
    // the time `stalled` gets here the task has a handoff note on it, has been decomposed, or is
    // frozen on a question. So the loop simply goes round: whatever is servable now is servable
    // on different terms than a moment ago.
    //
    // `deferred` is the one case with nothing to go on — no judge could be reached at all — and
    // only there does this lane wait before serving the SAME task again. Anything else servable
    // is served in the meantime, because the wait is pinned to the task and not to the lane.
    if (outcome === TaskSpawn.deferred) {
      waiting = { key, until: Date.now() + NO_RULING_WAIT_MS };
    }
    void drain();
  };

  /**
   * Attach the live subscription, then run the plain SELECT once through `drain`. Both halves feed
   * `servable`; a failure here is reported, not retried on a timer (see the header).
   */
  const attachAndSelect = (): void => {
    void ensureAttached()
      .then(() => {
        if (!stopped) void drain();
      })
      .catch((err: unknown) => {
        const why = err instanceof Error ? err.message : String(err);
        setState(TaskState.held, `cannot watch the tracker: ${why}`);
      });
  };

  return {
    /** The board's view of parallel lanes: task lanes running now and the weave lane. */
    parallelView: () => ({
      // Off on disk (impossible-verdict, failed hand-back) shows at once, before the next drain.
      lanes: lanes > 1 && parallelOff() ? 1 : lanes,
      wanted: wantedLanes(),
      ...(lanesWhy !== undefined && { lanesWhy }),
      taskLanes: [...running.entries()].map(([taskId, t]) => ({
        taskId,
        ...(t.summary && { summary: t.summary }),
        ...(laneStarted.has(taskId) && { startedAt: laneStarted.get(taskId) }),
      })),
      weave: {
        queue: [...weaveLane.queue],
        ...(weaveLane.current && { current: { ...weaveLane.current } }),
        held: [...weaveLane.held],
        ...(weaveLane.question && { question: weaveLane.question }),
      },
    }),
    start: () => {
      if (started) return;
      started = true;
      stopped = false;
      lanes = 1;
      let fallback = '';
      if (deps.projectDir) {
        checkDeadWeave(deps.projectDir, fileRepairTask);
        const failure = readCapacity(deps.projectDir);
        if (failure !== undefined) fallback = ` — parallel lanes unavailable, tasks run in the real tree: ${failure}`;
        // A killed lane's space is kept for its task while that task is still live (recipe `reuse`).
        const dir = deps.projectDir;
        void deps
          .connect()
          .then(db => db.query<[TaskRecord[]]>(LIVE_TASKS_QUERY))
          .then(([rows]) => new Set((rows ?? []).map(t => String(t.id))))
          .catch(() => new Set<string>())
          .then(live => cleanOrphanSpaces(dir, id => live.has(id)));
      }
      setState(TaskState.idle, `task supervisor started${fallback}`);
      attachAndSelect();
    },
    retry: () => {
      waiting = null;
      heldUntil = 0;
      if (recheck !== null) clearTimeout(recheck);
      recheck = null;
      // Also the recovery path for a lane that never managed to attach: `ensureAttached` runs
      // again here, which is what the deleted tick used to be for.
      if (!stopped) attachAndSelect();
    },
    stop: async () => {
      stopped = true;
      if (recheck !== null) clearTimeout(recheck);
      recheck = null;
      started = false;
      servable = null;
      // The worker itself is left to finish (`stop` detaches, it does not kill), but this lane is no
      // longer the thing watching its claim — so it must not signal one after it has stopped either.
      running.clear();
      signalled.clear();
      const stale = attached;
      attached = null;
      setState(TaskState.stopped, 'task supervisor stopped');
      await stale?.watch.kill().catch(() => undefined);
    },
    state: () => state,
    claimed: id => {
      // Keyed the way `String(task.id)` prints it: 4.0 brackets an id that starts with a digit.
      dispatched.add(String(new RecordId('task', bareId(id))));
    },
  };
}
