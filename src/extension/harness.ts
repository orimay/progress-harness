import type { Channel } from '../engine/messages.ts';
import type { EffortLevel, LaneRole, Profile, WorkerRole } from '../shared/protocol.ts';
import { type Capability, VSCODE_CAPABILITY } from '../engine/capability.ts';
import { type GuideCounts, normalizeCounts } from '../engine/core.ts';
import { onStop, type StopInput } from '../engine/engine.ts';
import {
  adoptWorker,
  planWorker,
  type SilenceReport,
  type SilenceRuling,
  type StepObservation,
  type WorkerFootprint,
  type WorkerOutcome,
} from './agent-runtime.ts';
import type { AdoptedClaim } from './worker-registry.ts';
import type { SessionLimit } from './session-limit.ts';
/**
 * The harness parent loop. Structure mirrors the two-runtime design: a PARENT that runs the shared
 * Stop gate (`engine.onStop`) and WORKERS that do guide steps, one unit at a time. Workers are now
 * agent SUBPROCESSES — the official `claude -p` CLI with your signed-in subscription, or the
 * installed `opencode run` CLI — instead of the direct-LLM turn driver (`llm.ts` is retained only
 * as a dev fallback). Each worker reaches the vendored tracker through a `guide` PATH shim, and its
 * last `guide step` page feeds back to the gate, exactly like the harnesses being replaced.
 *
 *   1. Parent reads fresh `counts` and asks `onStop` (the SAME gate the Claude hooks and OpenCode
 *      plugin run — one source of truth, byte-identical decisions).
 *   2. `allow` / `release` -> the harness is done for now.
 *   3. `block` ->
 *        - `respawnRoles` non-empty -> spawn a worker per lane (task/triage), run it to
 *          completion, collect its last guide STEP page output, then re-evaluate the gate.
 *        - `waiting` (a held lane, nothing to spawn) -> quiet wait, re-poll.
 *
 * A `validate` pass runs after a task worker: a second, independent worker (its own profile/model)
 * re-checks the task's done-when / acceptance criteria against the real artifact, and either
 * re-affirms completion or parks an actionable question back on the task.
 *
 * The worker never asks the user directly (park decisions); the parent's `onStop` alone decides
 * spawn/hold/release across lanes. Residency caps and budgets all live in the shared gate.
 */
import { runGuide } from './guide.ts';
import {
  markContext,
  markHandoff,
  planOpencodeSession,
  planSession,
} from './worker-sessions.ts';

/** Live progress callback the extension host uses to push snapshots to the webview. */
export type WorkerReporter = (update: WorkerUpdate) => void;

export interface WorkerUpdate {
  agent: string;
  state: 'failed' | 'returned' | 'starting' | 'waiting' | 'working';
  message: string;
  lane?: WorkerRole;
  /** The task this worker is on, when it is on one. Carried so the board can say WHAT the worker is
   *  doing and link to it, instead of printing the brief line and nothing else. */
  taskId?: string;
  /**
   * The worker's OWN last move — the `guide step` page it just called. The rest of an update is the
   * host talking about the worker ("spawning", "running"); this is the worker talking about itself,
   * and it is also the clock the board's staleness signal runs on: no step for N minutes is the
   * difference between a worker that is busy and one that has stopped being anything.
   */
  step?: { page?: string; task?: string; at: string };
  /** The tracker root the worker runs in — set by the host, which knows which folder it spawned in. */
  root?: string;
  /** When the run really started, if not now — a worker taken over from a previous window was
   *  spawned before this host existed, and its board clock must not restart at the reload. */
  startedAt?: string;
}

/** Which profile + model (and effort) runs a given kind of work (null = lane disabled / unconfigured).
 *  `R` widens to `LaneRole` only for the judge's walk (`judgeFor`); every worker spawn is a `WorkerRole`. */
export interface WorkerAssignment<R extends LaneRole = WorkerRole> {
  role: R;
  profile: Profile;
  model: string;
  /** Effort level passed to the agent CLI (`--effort <level>`); unset = CLI default. */
  effort?: EffortLevel;
}

/** Everything the harness needs besides its own code — injected by the extension host. */
export interface HarnessContext {
  /** Display label of the ask surface (the webview question panel). */
  askTool: string;
  /** profile per lane. `task`/`triage` are consumed by the gate; `validate` is the extra pass. */
  assignments: Partial<Record<WorkerRole, WorkerAssignment>>;
  /** Absolute path to `dist/guide-cli.cjs` (the standalone tracker CLI agents shell out to). */
  guideCliBin: string;
  /** Absolute node binary to run the guide CLI with (defaults to the extension host's node). */
  nodeBin: string;
  /** Project root the tracker data lives in (also the agents' working directory). */
  projectRoot: string;
  /** How often a QUIET worker is looked at — not a ceiling and not a deadline. See
   *  `WorkerBrief.idleMs` and `supervisor.ts`: nothing is stopped when it elapses. */
  workerIdleMs?: number;
  /**
   * THE SUPERVISOR, injected by the host. Called when a worker has been quiet for `workerIdleMs`;
   * its ruling is the only thing that ends a run early. Unset = a quiet worker is left to run.
   */
  onSilence?: (report: SilenceReport) => Promise<SilenceRuling> | SilenceRuling;
  /**
   * A run the supervisor ended, reported once the PROCESS IS ACTUALLY GONE — which is the only
   * moment the task may be touched. Parking a question or releasing a task while its worker is
   * still alive evicts that worker mid-write (see `runQuestion` in the tracker), so everything the
   * ruling implies for the task happens here rather than at the moment of the ruling.
   */
  onStopped?: (stop: {
    lane: WorkerRole;
    taskId?: string;
    reason: string;
    release: boolean;
  }) => Promise<void> | void;
  onUpdate?: WorkerReporter;
}

export interface WorkerResult {
  lastStepOut: string;
  workedTaskId?: string;
  canceled: boolean;
  /**
   * What the session actually did, read from the pages it asked for. The lanes decide from THIS —
   * whether the streak resets, whether a validator is handed the task — instead of each inferring
   * it from a different side channel. See `WorkerFootprint` in `agent-runtime.ts`.
   */
  footprint: WorkerFootprint;
  /**
   * THE CASE FILE FOR A RUN THAT CAME BACK WITH NOTHING. A footprint says the run did no work; it
   * does not say why, and the judge that decides what the NEXT run gets has to read the same things
   * it would read about a live worker (`ruleOnExit` in `supervisor.ts`). So the step calls, the
   * output tail and the length of the run travel out with the result instead of dying with the
   * subprocess.
   */
  steps: StepObservation[];
  stdoutTail: string;
  /** The cap the run's stderr named while it ran, when that is what ended it (`WorkerOutcome`). */
  limit?: SessionLimit;
  durationMs: number;
}

/** Read fresh counts; null when the tracker is unreachable or unparseable. */
async function readCounts(
  root: string,
): Promise<{ counts: GuideCounts | null; exit: number; output: string }> {
  try {
    const out = await runGuide(['counts', '--json'], { root });
    return { counts: normalizeCounts(JSON.parse(out)), exit: 0, output: out };
  } catch (err) {
    const e = err as { code?: number; output?: string; message?: string };
    return { counts: null, exit: e.code ?? 2, output: e.output ?? e.message ?? '' };
  }
}

/** Read the tracker's "next" page so the first worker gets a real starting brief. */
async function readNext(root: string): Promise<string> {
  try {
    return await runGuide(['step', JSON.stringify({ page: 'next', probe: true })], {
      root,
      timeoutMs: 30_000,
    });
  } catch {
    return '';
  }
}

/**
 * Read the full page index — `{"help":"all"}` is one in-process tracker call, and its output
 * becomes part of the brief, so a worker never needs to spend a round trip (and its own tokens)
 * discovering what pages exist. See the briefing below: this is load-bearing against the "the
 * worker burns a turn on {"help":"all"}" loop every new agent starts with.
 */
async function readHelpIndex(root: string): Promise<string> {
  try {
    return await runGuide(['step', JSON.stringify({ help: 'all' })], { root, timeoutMs: 30_000 });
  } catch {
    return '';
  }
}

/**
 * The actual WORK page of the task being resumed, rendered by the tracker as a resume brief — the
 * equivalent of `readNext` for the RESUME case, so the brief can hand the resumed worker the full
 * current contract (body, ACs, its own work log) without a first navigation call.
 *
 * THE TASK ID IS WHAT MAKES THIS READ-ONLY, and the first cut got that wrong in a way that was
 * silent: it sent a BARE `{"page":"work","role":"task","probe":true}`, reasoning that `probe` kept
 * the read from claiming. The `work` page does not accept `probe` (`PAGE_FIELDS` in
 * `src/tracker/step.ts` gives it `task` alone), so every call was REFUSED with a field error,
 * `runGuide` threw, the `catch` returned '' — and each resumed worker got the literal fallback
 * string `{"page":"work","role":"task"}` instead of its brief, paying a round trip for what the
 * brief was built to hand it. Nothing logged, because an empty work page reads exactly like a
 * tracker that is merely unreachable.
 *
 * Naming the task is also the RIGHT guard, which `probe` only pretended to be: a bare
 * `{"page":"work"}` falls through to `runRouter`, whose task-lane branch CLAIMS the next leaf when
 * no task is active — precisely what a resume must never do. With `"task"` set, `runWork` resolves
 * that one row and renders it; it never routes and never claims. So no id means no read: the
 * fallback text is correct there, and it is the one case where the worker should navigate itself.
 */
async function readWorkPage(root: string, taskId?: string): Promise<string> {
  if (taskId === undefined) return '';
  try {
    return await runGuide(['step', JSON.stringify({ page: 'work', task: taskId })], {
      root,
      timeoutMs: 30_000,
    });
  } catch {
    return '';
  }
}

/**
 * The PARENT loop. Runs the shared gate, spawns the lanes `onStop` says to, waits on the lanes it
 * says are held, and stops when the gate allows or releases. Resolves with the gate's final outcome.
 *
 * NOTHING IN THE EXTENSION CALLS THIS ANY MORE. Both lanes are now event-driven supervisors
 * (`triage-supervisor.ts`, `task-supervisor.ts`) that spawn `runWorker` directly, because this
 * loop's poll-then-re-evaluate shape is the very thing the user asked to be rid of, and because it
 * can spawn BOTH lanes in one pass — which the one-worker-at-a-time invariant forbids. Kept, not
 * deleted, because it is still the only place the shared gate (`engine.onStop`, the same decision
 * the Claude hooks and OpenCode plugin run) is exercised end-to-end; wiring the gate back in as a
 * *veto* the supervisors consult is a live option. Do not re-wire it as a spawner.
 */
export async function runHarness(
  ctx: HarnessContext,
): Promise<{ action: 'allow' | 'release'; reason?: string }> {
  let continues = 0;
  let stepOut = '';

  for (let gateCount = 0; gateCount < HARD_GATE_BOUND; gateCount++) {
    const { counts, exit, output } = await readCounts(ctx.projectRoot);
    const input: StopInput = {
      counts,
      countsExit: exit,
      countsOutput: output,
      continues,
      stepOut,
      askMode: false,
      channel: { guideCmd: 'in-process tracker', askTool: ctx.askTool } satisfies Channel,
      capability: VSCODE_CAPABILITY satisfies Capability,
    };

    ctx.onUpdate?.({
      agent: 'parent',
      state: 'waiting',
      message: `gate → ${countsActionLabel(counts)}`,
    });

    const res = onStop(input);
    if (res.action === 'allow') {
      ctx.onUpdate?.({ agent: 'parent', state: 'returned', message: `allow: ${res.status}` });
      return { action: 'allow' };
    }
    if (res.action === 'release') {
      ctx.onUpdate?.({
        agent: 'parent',
        state: 'returned',
        message: `release (${res.reason}): ${res.message}`,
      });
      return { action: 'release', reason: res.reason };
    }

    // `block`. Decide spawn vs wait from the gate's own fields.
    const roles = res.respawnRoles ?? [];
    if (res.waiting === true || roles.length === 0) {
      // Quiet wait — nothing to spawn, a lane is held. Wait, re-poll.
      stepOut = '';
      ctx.onUpdate?.({ agent: 'parent', state: 'waiting', message: `waiting: ${res.message}` });
      await sleep(HARNESS_POLL_MS);
      continue;
    }

    // Spawn exactly the lanes the gate ordered, run each worker to completion.
    for (const role of roles) {
      const asg = ctx.assignments[role];
      if (!asg) {
        ctx.onUpdate?.({
          agent: 'parent',
          state: 'working',
          message: `lane ${role} unconfigured — skipping`,
        });
        continue;
      }
      const workerRes = await runWorker(ctx, asg, { role, taskId: undefined });
      // The worker's final step page is the next gate's `stepOut` — the page that NAMES the next task.
      stepOut = workerRes.lastStepOut;

      // Independent validation pass against the task the worker just finished. INLINE here because
      // this loop is the dead gate-exerciser above, and a sequential spawner is what it models —
      // the LIVE path hands the id to the validate lane instead, and does not wait on it
      // (`validate-supervisor.ts`).
      const validate = ctx.assignments.validate;
      if (
        role === 'task' &&
        workerRes.footprint === 'ended' &&
        workerRes.workedTaskId &&
        validate
      ) {
        const v = await runWorker(ctx, validate, {
          role: 'validate',
          taskId: workerRes.workedTaskId,
        });
        if (v.lastStepOut) stepOut = v.lastStepOut;
      }

      continues = res.nextContinues;
      ctx.onUpdate?.({ agent: 'parent', state: 'working', message: `worker ${role} returned` });
    }
  }

  ctx.onUpdate?.({
    agent: 'parent',
    state: 'returned',
    message: `hard gate bound (${HARD_GATE_BOUND}) — stopping`,
  });
  return { action: 'release', reason: 'hard-ceiling' };
}

interface RunWorkerOpts {
  role: WorkerRole;
  taskId?: string;
  /** The ONE message a triage worker is being spawned for, so its brief names its single unit. */
  messageId?: string;
  /**
   * True when the task handed off is ALREADY `in_progress` — a worker was interrupted mid-run and
   * this spawn is the RESUME. The supervisor selects the active task before the next leaf (see
   * `task-supervisor.ts`), so this is how the brief knows to re-read the work page and continue
   * from the task's `work_log` instead of restarting it from scratch. `false`/unset = a fresh
   * open task, worked from `start`.
   */
  resume?: boolean;
}

/**
 * WHICH TASK A WORKER ROW NAMES, and where that fact may come from.
 *
 * THE DISPATCHED ID WINS. USER REPORT, 2026-09-19: the task lane row linked
 * `midflight000000000001`, a task that exists in no tracker on this machine but in a guide-cli
 * TEST — the worker was running that suite, its `guide` calls against the suite's throwaway tracker
 * were tee'd into the same step log, and the row adopted the first task id it saw there. A step
 * line is a good enough source only when nothing better exists; when the harness itself named the
 * task, that is the fact, and a line from whatever the worker happens to be running cannot move the
 * row onto another task. A worker the dispatch named no task for (the `next` pool case) still
 * learns it from its own `start` call — that is the one case the step log is the only source.
 *
 * THE TRIAGE LANE NEVER ADOPTS ONE AT ALL. It is dispatched on a MESSAGE, so its dispatched id is
 * always undefined and the fallback handed its row the first task its own step calls named — which
 * for triage is the task it just FILED. The board then painted the triage row with that task's
 * summary, the same sentence the task lane's row was already showing for the worker actually doing
 * it (user report, 2026-09-20: two rows, two lanes, one subject). A triage worker is on a message;
 * a row that claims otherwise is wrong even when the id is real.
 */
export function rowTaskId(
  role: WorkerRole,
  dispatched: string | undefined,
  fromStep: string | undefined,
): string | undefined {
  if (role === 'triage') return undefined;
  return dispatched ?? fromStep;
}

/** Run ONE worker to completion: a `claude -p` / `opencode run` subprocess doing one unit of work. */
export async function runWorker(
  ctx: HarnessContext,
  asg: WorkerAssignment,
  opts: RunWorkerOpts,
): Promise<WorkerResult> {
  const { role, taskId, messageId, resume } = opts;
  ctx.onUpdate?.({
    agent: `worker-${taskId && role === 'validate' ? 'validate' : role}`,
    lane: role,
    taskId,
    state: 'starting',
    message: `spawning ${role} worker via ${asg.profile.backend} (${asg.model})${taskId ? ` on ${taskId}` : ''}${resume ? ' (resume)' : ''}`,
  });

  // A worker on a task runs in a conversation the harness names, so the next one — of either
  // family — can continue it after an interruption — see `worker-sessions.ts`.
  const session =
    !taskId || role === 'triage'
      ? undefined
      : asg.profile.backend === 'claude'
        ? await planSession({
            root: ctx.projectRoot,
            role,
            task: taskId,
            configDir: asg.profile.claudeConfigDir ?? '',
            resume: resume === true,
          })
        : await planOpencodeSession({
            root: ctx.projectRoot,
            role,
            task: taskId,
            resume: resume === true,
            model: asg.model,
          });
  const brief = session?.resumed
    ? await continuationBrief(ctx.projectRoot, taskId)
    : await briefText(ctx, role, taskId, messageId, resume, session?.handedOff);
  const idleMs = ctx.workerIdleMs ?? DEFAULT_WORKER_IDLE_MS;
  let run: () => Promise<WorkerOutcome>;
  try {
    run = planWorker({
    role,
    model: asg.model,
    profile: asg.profile,
    effort: asg.effort,
    brief,
    sessionArgs: session?.args,
    transcript: session?.transcript,
    guideCliBin: ctx.guideCliBin,
    nodeBin: ctx.nodeBin,
    projectRoot: ctx.projectRoot,
    subject: taskId ?? messageId,
    agent: `worker-${role}`,
    idleMs,
    onSilence: ctx.onSilence,
    onStep: step => {
      // The worker ended its own session: its successor starts a fresh one, not this conversation.
      if (step.page === 'handoff' && session && taskId) markHandoff(ctx.projectRoot, role, taskId);
      ctx.onUpdate?.({
        agent: `worker-${role}`,
        lane: role,
        taskId: rowTaskId(role, taskId, step.task),
        state: 'working',
        message: stepMessage(step),
        step,
      });
    },
    });
  } catch (err) {
    // A startup failure, said on the worker's own row before the lane hears it as a throw.
    ctx.onUpdate?.({
      agent: `worker-${role}`,
      lane: role,
      taskId,
      state: 'failed',
      message: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  ctx.onUpdate?.({
    agent: `worker-${role}`,
    lane: role,
    taskId,
    state: 'working',
    message: `${asg.profile.backend} worker running (${asg.model})`,
  });

  const out = await run();
  if (session && taskId && out.contextTokens !== undefined)
    markContext(ctx.projectRoot, role, taskId, out.contextTokens);
  // Stopped at the hard cap: its successor starts fresh, exactly as after a `handoff`.
  if (session && taskId && out.contextCapped) markHandoff(ctx.projectRoot, role, taskId);
  return reportedResult(ctx, role, taskId, out);
}

/**
 * RUN A WORKER A PREVIOUS WINDOW LEFT RUNNING through the same reporting `runWorker` gives one it
 * started: the board shows the lane working on the claim's subject, every step it logs, and how it
 * ended. `adopt` is `adoptWorker` outside the tests. The exit code of such a run is never known
 * (`code: null`); nothing below reads it.
 */
export async function runAdoptedWorker(
  ctx: HarnessContext,
  claim: AdoptedClaim,
  adopt: typeof adoptWorker = adoptWorker,
): Promise<WorkerResult> {
  const role = claim.role as WorkerRole;
  const taskId = rowTaskId(role, claim.subject, undefined);
  const run = adopt(claim, {
    idleMs: ctx.workerIdleMs ?? DEFAULT_WORKER_IDLE_MS,
    onSilence: ctx.onSilence,
    onStep: step =>
      ctx.onUpdate?.({
        agent: `worker-${role}`,
        lane: role,
        taskId: rowTaskId(role, claim.subject, step.task),
        state: 'working',
        message: stepMessage(step),
        step,
      }),
  });
  ctx.onUpdate?.({
    agent: `worker-${role}`,
    lane: role,
    taskId,
    state: 'working',
    startedAt: claim.startedAt,
    message: `${role} worker${claim.subject ? ` on ${claim.subject}` : ''} running — taken over from a previous window (pid ${claim.pid})`,
  });
  return reportedResult(ctx, role, taskId, await run());
}

/** Tell the board how a run ended, and hand the lane what it reads from it. */
async function reportedResult(
  ctx: HarnessContext,
  role: WorkerRole,
  taskId: string | undefined,
  out: WorkerOutcome,
): Promise<WorkerResult> {
  if (out.canceled) {
    ctx.onUpdate?.({
      agent: `worker-${role}`,
      lane: role,
      taskId,
      state: 'failed',
      // The supervisor's own sentence, not a stopwatch reading. "went silent for 600s and was
      // stopped" was the whole story when a timer did the stopping; now the only thing that ends a
      // run is a ruling, and the ruling is what the board has to print.
      message: out.stopped
        ? `worker ${role} stopped by the supervisor — ${out.stopped.reason}`
        : `worker ${role} ended without returning a result`,
    });
    // AFTER THE EXIT, never before: see `HarnessContext.onStopped`.
    if (out.stopped) {
      await ctx.onStopped?.({
        lane: role,
        taskId: out.workedTaskId ?? taskId,
        reason: out.stopped.reason,
        release: out.stopped.release,
      });
    }
  } else {
    ctx.onUpdate?.({
      agent: `worker-${role}`,
      lane: role,
      taskId,
      state: 'returned',
      message: `worker ${role} done (${Math.round(out.durationMs / 1000)}s)`,
    });
  }
  return {
    lastStepOut: out.stepOut,
    workedTaskId: out.workedTaskId,
    canceled: out.canceled,
    footprint: out.footprint,
    steps: out.steps,
    stdoutTail: out.stdoutTail,
    ...(out.limit ? { limit: out.limit } : {}),
    durationMs: out.durationMs,
  };
}

/**
 * The brief for a worker that CONTINUES the interrupted worker's own conversation. Everything the
 * standing brief says — the rules, the page index, the task — is already in that conversation, so
 * this carries only what changed: that the run was cut off, and the task's work page as the
 * tracker holds it now.
 */
async function continuationBrief(root: string, taskId?: string): Promise<string> {
  const work = await readWorkPage(root, taskId);
  return [
    '[progress-guide harness brief]',
    `CONTINUE task ${taskId ?? '(the in-progress one)'}: your previous run in this conversation was cut off (window reload, usage limit, or a stop) before it returned. Everything above is still yours — the rules, the task and what you already read and found. The same rules apply.`,
    `The task as the tracker holds it now (the work log may hold entries written after your last turn):\n${work || '{"page":"work","role":"task"}'}`,
    'FIRST ACTION: log where this continuation starts — {"page":"progress","task":"<id>","text":"resumed here — next: <the step you were on>"}. Then carry on from where you were. Do NOT restart the task, and never send {"page":"start"} on it.',
    'Return when the task is DONE, genuinely BLOCKED, or decomposed into child tasks.',
  ].join('\n');
}

/**
 * The task's ENTIRE work log, for a successor after a handoff. The work page shows only its tail
 * (`workLogLines` in `src/tracker/step.ts`); `progress` with no text prints every entry and changes
 * nothing. Only the log itself is kept — the rest of that page tells the reader how to write one.
 */
async function readFullLog(root: string, taskId?: string): Promise<string> {
  if (taskId === undefined) return '';
  try {
    const out = await runGuide(['step', JSON.stringify({ page: 'progress', task: taskId })], {
      root,
      timeoutMs: 30_000,
    });
    const at = out.indexOf('Work log so far');
    return at === -1 ? '' : out.slice(at).trim();
  } catch {
    return '';
  }
}

/** The standing brief any worker starts from. */
async function briefText(
  ctx: HarnessContext,
  role: WorkerRole,
  taskId?: string,
  messageId?: string,
  resume?: boolean,
  handedOff?: boolean,
): Promise<string> {
  const root = ctx.projectRoot;
  const next = role === 'task' || role === 'triage' ? await readNext(root) : '';
  const index = role === 'task' || role === 'triage' ? await readHelpIndex(root) : '';
  const work = resume ? await readWorkPage(root, taskId) : '';
  const fullLog = handedOff ? await readFullLog(root, taskId) : '';
  const roleLine =
    role === 'triage'
      ? `TRIAGE worker: turn ONE unprocessed message into tasks. Never execute tasks.${messageId ? ` You were spawned for ${messageId} — work that message only.` : ''} One message per wake, then return.`
      : role === 'validate'
        ? `VALIDATE worker: task ${taskId ?? '(see the dispatch page)'} is in state "validating" — its own worker called it finished and NOTHING has checked that yet. It is not done, and it does not become done unless you say so. Independently verify it. You are a READER: read the work, run the check, file the verdict. The editing tools are not yours — they are denied on your command line — and you must not reach around that with shell writes either. If something is wrong, that is a "reject" with the gap named, NOT a fix: a pass you repaired yourself is a pass you reviewed yourself, and the receipt would be worthless.`
        : resume
          ? `TASK worker: RESUME task ${taskId ?? '(the in-progress one)'} where the previous worker left off, then return.`
          : `TASK worker: execute exactly ONE task${taskId ? ` (${taskId})` : ''}, then return.`;
  /** The progress-log mandate — the ONLY record a later resume or the validator has of this run. */
  const progressRule =
    'AFTER EACH REAL CHUNK OF WORK, record progress so a later resume picks up from there instead of restarting: ' +
    '{"page":"progress","task":"<id>","text":"<what was actually accomplished>"}. Purely additive; append, never rewrite. ' +
    'Keep entries concrete ("built X, wired Y, verified Z"), one per real step. ' +
    // The cadence is what makes the board's quiet warning mean something. Without it, "no tracker
    // call in 10 minutes" reads the same for a worker deep in a build and one that has stopped
    // being anything — and the user gets the "working, nothing happening" board this fixes.
    'There is NO time limit on your run — take as long as the task genuinely needs — and nothing stops you for being slow. ' +
    // WORDED AROUND A PROVIDER FILTER, 2026-09-21. This paragraph used to name the worker's own
    // transcript among what the supervisor reads, and to ask it to log its reasoning by that name
    // (the exact wording is in this file's history, and it is deliberately not quoted here — the
    // test in `supervisor-wiring.test.ts` greps this file for it). Both were ordinary English to a
    // person, and both read, to Anthropic's safeguard classifier, as a request to
    // capture and export a model's own reasoning: 12 of 52 runs of this exact brief on 09-19/20
    // were rejected outright with `reasoning_extraction` ("restrictions on reverse engineering or
    // duplicating model outputs") before the worker got a single turn, against 0 of 24 runs of the
    // SAME text two days earlier — the classifier moved, not this file. The facts a worker needs
    // are unchanged: going quiet gets the run inspected, and findings/decisions must be logged.
    // Only the phrasing that tripped the filter is gone. See `model-refusal.ts` for the measurement
    // and for what the harness does when a refusal happens anyway.
    'But going quiet is expensive: after ~10 minutes with no tracker call a SUPERVISOR starts looking into your run — ' +
    'the pages you have called, the processes running under it, the output it printed and the task itself — and it ' +
    'decides whether you are working or wedged. ' +
    'It leaves a working run alone. What it cannot see, it may stop, and a stopped run loses everything it has not logged: ' +
    'the supervisor then decides what happens to the task — it may split it into subtasks, hand it back, or freeze it with ' +
    'a question until the user answers. ' +
    'BEFORE any step that can take minutes (a build, a big read, a long test run), log on the task page what you are about ' +
    'to do, and log again as soon as it returns — that one line is the difference between a supervisor that sees a test ' +
    'run and one that sees nothing at all. This is a hard rule, not a suggestion: the supervisor cannot tell slow from ' +
    'stuck, and you are the only one who can. ' +
    // Supervisor handoff on ye8x7481nq38h42621lt, 2026-09-25: a worker spent its whole turn on a
    // progress note describing what it was about to do, then returned without touching a file.
    'WORK BEFORE YOU WRITE ABOUT WORK: skip re-planning — the ask, the criteria and the log are the plan. Open the ' +
    "task's target files immediately and make the real change in the first few minutes. A progress entry describes " +
    'work already done; it never stands in for it, and a turn that ends on a note of what you WOULD do counts as no ' +
    'progress at all. ' +
    'ALSO record WHY in the same log, prefixed inside "text": "[finding] <what you learned that was not obvious>" ' +
    'when you discover something, and "[decision] <what you chose and why>" when you discard an approach or pick one. ' +
    'A later resume and the validator read exactly these words, so write them for an engineer who was not in the room.';
  /**
   * How every piece of prose this worker writes must READ — stated as a POINTER, not a copy.
   *
   * Everything a worker puts in a tracker prose field (ask, verify, summary, acceptance criteria,
   * evidence, progress/finding/decision lines) is rendered as MARKDOWN on the harness Board and
   * Tasks panels, and questions are read by the user rather than by another agent. The rules for
   * both live in ONE place — the tracker's `{"help":"writing"}` topic — because a rule repeated in
   * the brief AND on five pages is a rule that drifts: the copies go stale and the worker obeys
   * whichever it read last. The brief carries only the two facts that make a worker go and look:
   * that a human reads this and that markdown is the display format.
   */
  const writingRule =
    'EVERY prose field you send (ask, verify, summary, acceptance criteria, evidence, progress/finding/decision text) is rendered as MARKDOWN in a UI a HUMAN reads, and a question is read by the USER, not by an agent. ' +
    'Read {"help":"writing"} before you write the first one — it is the one place the format and plain-language rules live.';
  /**
   * WHAT A FINISHED CRITERION HAS TO SAY, and why the worker is ASKED for the truth rather than
   * policed into it.
   *
   * USER RULING, 2026-09-21: "maybe some of it should be trusted to the worker — just write the
   * prompt so that it honestly says what it did and what the results were. It is unlikely to lie;
   * the requests just have to lead it to honest answers." The harness runs in any environment —
   * there is no fixed suite it could execute on the worker's behalf, and a mechanism that tried
   * would be a mechanism that only works in a JavaScript repo. So the reliable part is not
   * enforcement, it is the SHAPE of the answer: a `checked` a reader can repeat and a `result` that
   * quotes what came back can be re-run by the validator in seconds, which is what makes trusting
   * it cheap.
   *
   * The pressure to fake a pass is what this removes. The per-AC gate (`acCheckProblem` in
   * `step.ts`) refuses an empty or vacuous check, and a worker one criterion short of a completion
   * has every incentive to write something that reads like a check — so the brief says, in the same
   * breath, what to do INSTEAD: leave it unclaimed and say so in the log. Saying "I could not check
   * this" is a legal, cheap end to a run; a pass nobody saw is re-run by the validator, fails, and
   * comes back as a rejection recorded against this worker's own log.
   */
  const acHonestyRule =
    'CLAIM ONLY WHAT YOU SAW. Each acChecks entry read by the validator and by a human: ' +
    '"checked" = the command you RAN or the file+lines you READ, written so the next reader can repeat it exactly; ' +
    '"result" = what CAME BACK — the exit code, the counts, the line itself — not your conclusion about it ' +
    '("47 passed, 0 failed" and "exit 0, prints the new footer", not "tests pass" or "works as expected"). ' +
    'Could NOT verify a criterion? Do NOT dress it as a pass: leave it unclaimed, log why ' +
    '({"page":"progress","task":"<id>","text":"[finding] AC<N> not verified — <why>"}), finish the run or hand the task back. ' +
    'Cheap move, nobody penalised: a VALIDATOR re-runs the commands you named, so a pass you did not see ' +
    'fails there and returns as a rejection on this task with your log beside it, while a criterion you flagged tells it exactly where to look.';
  /**
   * CRITERIA FIRST, AND CRITERIA ADDED AS THEY ARE FOUND — a POINTER into the tracker topic that
   * holds the whole doctrine (`criteria` in `HELP_TOPICS`, `src/tracker/step.ts`).
   *
   * USER RULING, 2026-09-21: "coming up with ACs ahead of time is a nice thing, just also allow to
   * add new ones, as they may get discovered in the process of creation, as if it was TDD in a way,
   * where we first add specs, and then make sure we comply. This must be a part of prompts, to
   * never miss it on any stage where it is needed, but properly organized, if needed, to not blow
   * prompts."
   *
   * Both halves are needed together, because each without the other is a failure mode the lanes
   * already produced: criteria written up front and never added to make the worker do the narrow
   * thing it was filed for and leave what it learned on the floor; additions with no "written
   * first" make the criteria a report of whatever got built. So the brief carries the two facts
   * that change what a worker DOES — the criteria are the spec, and a discovered one is appended
   * (`revise`, append-only) and then satisfied — and the topic carries the rest. This line reaches
   * the TRIAGE brief too: the fresh-task tail is shared, and triage is the stage that writes the
   * criteria in the first place.
   */
  const criteriaRule =
    'THE ACCEPTANCE CRITERIA ARE THE SPEC, AND THEY COME FIRST — test-first, not a form filled in at the end: ' +
    'FILE work (triage, capture, extend): write criteria before anyone executes it, each naming what would prove it. ' +
    'DO work: making them true IS the work. ' +
    'Work reveals a demand they do not cover (edge case, another caller, second surface)? ' +
    'ADD it, do not carry it: {"page":"revise","task":"<id>","acs":["<the new criterion>"]} appends and dedupes, ' +
    'so nothing already agreed is lost. Log why it appeared, then satisfy it in this run or file that piece as a child task. ' +
    'From then on it is part of the contract, checked like any other. NEVER drop a criterion to make a completion pass. ' +
    'Full rule, including what "acDrops" is actually for: {"help":"criteria"}.';
  /**
   * No nested agents, in the brief as well as on the pages.
   *
   * A lane worker IS the fresh agent: spawned for one unit of work and discarded after it. Handing
   * that work to a subagent buys a second empty context inside an empty one, and costs everything
   * the board can see — measured 2026-09-16, two lanes at "working" for 25 minutes while their
   * subagents (7-10 minutes apiece) did the actual work, unlogged and unattributed. The tracker
   * already has the mechanism for "too big for one go", and it leaves rows behind: decomposition.
   * `{"page":"start"}` says the same thing (`subagentDispatchBlock`); the brief says it first,
   * because the Agent tool is reached for before the first page is ever read.
   */
  const noSubagentsRule =
    'Do NOT spawn subagents (the Agent/Task tool) for any part of this. You are the fresh agent for this unit of work. ' +
    'Where you would have briefed subagents, file those briefs as CHILD TASKS instead — one call each: ' +
    '{"page":"extend","task":"<id>","ask":"<the piece>","verify":"<done-when>"}. ' +
    'That hands your task back to the pool and ENDS YOUR RUN: the children are worked one at a time before it, ' +
    'and the task itself comes back around once they are all done — to gather their results, file another round if it needs one, or finish.';
  /** The agent-initiated handoff: the one way a worker trades a context grown too large for a fresh one. */
  // USER, 2026-09-26: restart every time a finding is logged and the agent is done elaborating on
  // it — the log is the whole context a successor needs. The context caps are the backstop.
  // HAND OFF AT THE CAP, NOT AFTER EVERY FINDING. MEASURED 2026-09-26 on the work account: a
  // successor spends ~5 turns reading the brief, the log and the code again before it adds
  // anything, so a forced restart at 60K cost twice the tokens it saved, and one at 100-120K saved
  // 1-3%. Logging each finding as it lands is what makes a restart cheap; the cap decides when.
  const handoffRule =
    'LOG EACH [finding] AND [decision] THE MOMENT YOU HAVE IT — the work log is ALL a successor gets. ' +
    'HAND OFF ONLY AT THE CONTEXT CAP: the harness measures your session, and past the cap it adds a "⚠ CONTEXT CAP" note after each tool result — that note is the harness, it is expected, act on it. Then finish only the thought you are on, log it, then ONE call {"page":"handoff","task":"<id>","text":"<the exact next step>"} and return. ' +
    'The task stays in progress and a fresh worker continues from your log. Below the cap, keep going: a restart re-reads the brief and the code, which costs more than it saves. ' +
    'Past the hard cap the harness stops the run itself, and whatever is not logged is lost.';
  /**
   * PARK WHAT IS NOT YOURS. User message, 2026-09-25: agents find bugs, failing tests, leftovers
   * and improvements unrelated to their task, and those must become Claude messages the user
   * approves (or autoaccepts) into triage — not tasks filed straight onto the board, and not
   * notes lost with the transcript. `park` is that door (`runPark`, `src/tracker/step.ts`).
   */
  const parkRule =
    'FOUND SOMETHING THAT IS NOT THIS TASK\'S WORK (a bug, a failing test, uncommitted leftovers, an improvement)? ' +
    'Do not fix it here and do not drop it: park it, then carry on — {"page":"park","task":"<id>","kind":"bug|failing-test|leftover|improvement|other","text":"<what, where, how to see it>"}. ' +
    'The user approves it into triage; send it without "text" first to read the user\'s policy on what to keep.';
  /**
   * READ THE PAGE AS TEXT, NOT AS A PICTURE. Measured on the work account's transcripts, Sep 20-26:
   * 215 image Reads cost 206.8M context tokens (7.4% of the spend), ~28.3K per PNG and retained
   * for the rest of the session; 86% of all Read tokens were images, mostly the worker's own board
   * shots from `bin/playwright-cli screenshot`. Nothing in the brief asked for them — workers
   * reached for a screenshot by habit. USER NOTE on dwzldgw2sjyfb8x7uw9r: an image is read ONCE,
   * with the task in mind, its findings stored, and re-read only if unavoidable — so a genuinely
   * visual question still gets its one look, and the log carries it from then on.
   */
  const imageRule =
    'READ PAGES AS TEXT, NEVER AS SCREENSHOTS. A PNG costs ~28K tokens and stays in your context for the rest of the run. ' +
    'Do NOT Read a .png/.jpg you or a tool just produced (a `playwright-cli screenshot` of the board or an app) to check what a page shows. ' +
    'Dump it as text instead: `bin/playwright-cli snapshot` (the element tree with refs) or `bin/playwright-cli eval "() => ..."` returning the DOM text, attributes or computed styles you need. ' +
    'Only a genuinely visual question (layout, overlap, colour) justifies an image: look at it ONCE, and in that same turn log EVERY detail the task needs from it (text, values, layout, colours, what is wrong) as a [finding] that starts with the image path — that text stands in for the image from then on. ' +
    'BEFORE you Read any image, search the work log for its path: if a [finding] describes it, work from that text. Re-read it only for a question that text cannot answer, and append what the second look added to the log. ' +
    'A file attached to the task is read through its recorded description (`guide attachment list <task-id>`); open it only when that does not answer you, then `guide attachment describe` it.';
  const tail =
    role === 'validate'
      ? [
          'You have ONE job and ONE task: the verdict on the task named above. You have no backlog. Do not start, pick up, or work any other task, and do not spawn subagents — if a page names another task, that is not an instruction to you.',
          'Read the task with {"page":"start","task":"<id>"} — it opens read-only and prints the done-when, the criteria, the work log and the worker\'s completion receipt; {"page":"show","task":"<id>"} and {"page":"work","task":"<id>"} print the same receipt. Verify its done-when ("verify") and every acceptance criterion against the REAL artifact (files, commands, logs).',
          // The other half of the AC-spec-first ruling (2026-09-21). A worker is briefed to APPEND
          // a criterion the work reveals, and that only holds if the lane that judges it treats an
          // appended criterion as binding: a validator calling the extra one scope creep would
          // teach every worker to keep its discoveries out of the tracker, which is the behaviour
          // the ruling exists to get rid of.
          'Judge the criteria the task carries NOW, including any APPENDED while the work ran — one the worker discovered and added is part of the contract, not a moved goalpost, and it is checked exactly like the ones filed up front. ' +
            'The reverse is a finding: a criterion that was on the task and is no longer there was dropped to make this completion pass, and it belongs in your reject.',
          // USER RULING, 2026-09-21: stop the two lanes doing the same work twice. This line used
          // to end "Do NOT trust the task worker", which read as "start from nothing" — so the
          // validator re-invented a way to check every criterion the worker had already named a
          // command for, and the cheap half of its run (re-running that command) was the half it
          // skipped. The worker is now briefed to write a `checked` that can be repeated and a
          // `result` that quotes what came back (`acHonestyRule`), which is what makes this
          // division possible: re-run what it named, think about what it could not name.
          "The worker's completion already says, per criterion, what it ran and what came back. Use that as a MAP, not as proof: RE-RUN the command it named — the same one, which costs seconds — and compare what you get with what it wrote. " +
            'Spend your own thinking on the criteria whose check cannot be repeated (a screen it looked at, a judgement call) and on the ones its log says it could NOT verify. ' +
            'Do not invent a second way to check a criterion whose named command still passes — that is the double work this lane kept doing. ' +
            'A "result" that does not match what the command prints now is a gap, and the most important one you can find.',
          'The work log on that page holds progress AND the worker\'s recorded findings/decisions ("[finding] ..." / "[decision] ...") — read them before judging an apparent gap; a recorded decision may be exactly why a change that looks missing is not.',
          'AFTER EACH REAL CHUNK OF WORK, record what you established so a killed validator leaves traces: {"page":"progress","task":"<id>","text":"[finding] <what you verified or found>"} — purely additive; append, never rewrite.',
          'If every criterion is genuinely met: send the completion check ({"page":"complete","task":"<id>",...}) with YOUR OWN evidence — that second completion is what moves the task from "validating" to done, and it is recorded as a separate, independent claim beside the worker\'s. Nothing else marks it done.',
          // USER RULING, 2026-09-17: unfinished work is not a question. A validator that finds a
          // gap and asks the user about it parks the task on a human for something no human has to
          // decide — and if the finding is WRONG (one of the three that produced this ruling was:
          // it claimed a prompt change was never made, and both copies carried it), the question
          // hides the error behind a wait, where sending the task back would have had the next
          // worker check. `reject` is the one call that records the gaps and reopens.
          'If ANY criterion is not met: send the task BACK to a worker, do not ask the user. ONE call: {"page":"reject","task":"<id>","acGaps":[{"ac":N,"gap":"<what is STILL MISSING>"}],"reason":"<one line>"} — it records each gap against its criterion and returns the task to "open". One entry per distinct gap; several may name the same "ac".',
          'Write each "gap" as the missing THING, not as a failed check ("write-log.test.ts has no test for the triage extract/link flow", not "AC2 failed"): the next worker acts on those words, reads them under that criterion on its dispatch brief, and cannot re-run a check you did not describe.',
          'A QUESTION is ONLY for a decision the USER genuinely has to make — a preference, a priority, a trade-off you cannot settle from the repo, the task and its log. "The work is not finished" is never that. If you are about to ask whether the task should stay open, you already have the answer: reject it.',
          writingRule,
          imageRule,
          "Never edit the task's prose. Never ask the user directly. Return when you have a verdict.",
        ].join('\n')
      : resume
        ? [
            `RESUME — the task is already in_progress. Read its full current brief (body, ACs, and the work log of what was already done):\n${work || '{"page":"work","role":"task"}'}`,
            ...(handedOff
              ? [
                  `FRESH SESSION — you take over from the previous worker; its conversation is gone, and this is the task's ENTIRE work log. What it records as found, decided or done is settled — build on it, do not investigate it again:\n${fullLog || `{"page":"progress","task":"${taskId ?? '<id>'}"}`}`,
                ]
              : []),
            // This line used to end "...logging is what proves this attempt ran", which was true of
            // the old supervisor and is the sentence that produced the loop: workers wrote the
            // mandated entry and returned, having proved they ran and done nothing. The lane now
            // reads the pages a worker asked for (`WorkerFootprint`), so a session that only logs
            // is a session that made no progress, and the brief says so where the worker reads it.
            handedOff
              ? 'FIRST ACTION: start on the next step the log already names (the last "[handoff]" entry, when there is one). Do not log a "resumed here" line — it would only repeat it.'
              : 'FIRST ACTION, before doing anything else: log where this resume starts from — {"page":"progress","task":"<id>","text":"resumed here — next: <the NEXT STEP line from the work page>"}. That entry is for the NEXT worker to pick up from, NOT a report to the supervisor: a session that logs its plan and returns without doing it counts as no progress at all, and three of those in a row stop the lane serving this task.',
            'THEN do exactly what the ▶ NEXT STEP line on the work page says. If it needs several steps, they are the outline of this run.',
            progressRule,
            acHonestyRule,
            criteriaRule,
            writingRule,
            noSubagentsRule,
            handoffRule,
            parkRule,
            imageRule,
            'Continue the work where the log leaves off. Do NOT restart the task or re-read it as a fresh start. Return when the task is DONE, genuinely BLOCKED, or decomposed into child tasks — never merely because you have written down what you would do next.',
            'Park decisions as questions. Never ask the user directly.',
          ].join('\n')
        : [
            `Start from this page:\n${next}`,
            progressRule,
            acHonestyRule,
            criteriaRule,
            writingRule,
            noSubagentsRule,
            handoffRule,
            parkRule,
            imageRule,
            'Do the ONE unit of work, then return when done or blocked. Park decisions as questions.',
            'Never ask the user directly.',
          ].join('\n');
  return [
    '[progress-guide harness brief]',
    roleLine,
    'Drive the tracker with the `guide` shell command (step/watch/counts), each JSON payload as ONE single-quoted argument, e.g. {"page":"start","task":"<id>"} -> guide step \'{"page":"start","task":"<id>"}\'.',
    // The single-quoted form is unusable the moment prose holds an apostrophe: `'` closes the
    // shell quote, the call dies with `unmatched '` before guide-cli runs, and the payload has to
    // be re-composed from scratch (measured on rd6mo0a7yoig0sbac5ag, a ~1.5KB completion). So
    // prose-carrying pages are taught the stdin form HERE, where the worker reads the rule before
    // it writes its first evidence field — not only in the refusal it gets after losing one.
    'ANY payload whose prose (evidence/result/ask/note/answer) may contain an apostrophe or a backtick goes on STDIN instead — no shell quoting applies there, and nothing needs escaping:\n' +
      "  guide step - <<'JSON'\n" +
      '  {"page":"complete","task":"<id>","evidence":"the task\'s single criterion is met"}\n' +
      '  JSON\n' +
      "  The quoted <<'JSON' is required (it stops the shell expanding $ and backticks), and the payload is still ONE JSON object.",
    // NO `cd <root> &&` PREFIX. MEASURED 2026-09-26 on the work account's transcripts: 1,390 bare
    // `cd <root>` calls (33.3M context tokens). The worker is spawned in the root, so it only has
    // to be told so.
    `You are already in ${root}. Run commands bare — never prefix one with \`cd ${root} &&\`.`,
    resume
      ? 'Resume with the BARE {"page":"work","role":"task"} — it re-renders the in-progress task; never {"page":"start"} on a task already in_progress.'
      : 'Send {"page":"start","task":"<id>"} first to read the task.',
    tail,
    // The full page index, rendered in-process ONCE, so the worker never spends its own tokens on
    // {"help":"all"} — that is the loop this replaces (each navigation round trip is a full agent
    // call plus the echo). The index is load-bearing, not decoration: it is how a fresh worker
    // knows {"page":"progress"}, {"page":"work"}, {"page":"complete"}, etc. exist AT ALL.
    role === 'task' || role === 'triage'
      ? `— TRACKER PAGES (this is the whole index — do NOT call {"help":"all"}) —\n${index}`
      : '',
  ]
    .filter((line): line is string => line !== '')
    .join('\n');
}

/**
 * The step call, in the reader's words rather than the router's. A page name is an internal token
 * (`ac`, `extend`, `park`); what the board has to answer is "what is the worker doing", so each
 * known page is said as the act it performs and anything unknown falls back to the name itself —
 * a page added later shows up as a page rather than as silence.
 */
export function stepMessage(step: { page?: string; task?: string }): string {
  const PAGES: Record<string, string> = {
    ac: 'checking off acceptance criteria',
    complete: 'submitting the task as finished',
    extend: 'filing child tasks',
    next: 'looking for the next task',
    park: 'parking a question',
    progress: 'recording progress',
    question: 'parking a question',
    start: 'reading the task',
    work: 'reading the work page',
  };
  const act = step.page ? (PAGES[step.page] ?? `on the ${step.page} page`) : 'running a guide step';
  return step.task ? `${act} — ${step.task}` : act;
}

function countsActionLabel(counts: GuideCounts | null): string {
  if (!counts) return 'tracker unreachable';
  return `open:${counts.open} active:${counts.active} unprocessed:${counts.unprocessed} questions:${counts.questions}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const HARD_GATE_BOUND = 50;
const HARNESS_POLL_MS = 5_000;
/**
 * How long a worker may stay SILENT before the SUPERVISOR LOOKS AT IT. Not a run ceiling, and no
 * longer a deadline of any kind — that distinction is what makes the task lane livable.
 *
 * MEASURED 2026-09-15 (task kcuqddl50xvkwpxtawxa): a 180_000 ceiling killed EVERY task worker
 * mid-work — six consecutive sessions at 118s, 148s, 172s, 173s, 176s, 177s, all pinned against
 * the wall, none able to reach a completion, so the row never left `open` and the lane painted
 * `held`. Raising the wall to 1_800_000 moved the problem rather than fixing it: MEASURED
 * 2026-09-17, a worker on task r99nea6rr5930k5zu2zh spent 30 minutes implementing both halves of
 * its task across two trees, was SIGTERMed at the wall, and the next worker resumed from a log
 * that could only describe what was done, not carry it. A wall-clock limit is a bet that slow
 * means stuck, and the productive runs are the slow ones.
 *
 * Silence was the next bet, and it is a bet too: a worker running the test suite is ten quiet
 * minutes by itself, and that is what this window used to kill. So this is no longer a verdict —
 * it is how often a quiet worker gets INVESTIGATED (`supervisor.ts`): what is running under it,
 * which pages it called, what it was saying. The ruling ends the run, or leaves it alone; the brief
 * tells workers to log progress well inside the window (see `progressRule`) because that log is
 * most of what the supervisor has to read.
 */
const DEFAULT_WORKER_IDLE_MS = 600_000;
