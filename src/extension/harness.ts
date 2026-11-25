import type { Channel } from '../engine/messages.ts';
import type {
  EffortLevel,
  LaneRole,
  Profile,
  SpawnRecord,
  WorkerRole,
} from '../shared/protocol.ts';
import type { SessionLimit } from './session-limit.ts';
import type { AdoptedClaim } from './worker-registry.ts';
import { type Capability, VSCODE_CAPABILITY } from '../engine/capability.ts';
import { type GuideCounts, normalizeCounts } from '../engine/core.ts';
import { onStop, type StopInput } from '../engine/engine.ts';
import { parallelBlocks } from '../engine/parallel-brief.ts';
import { type Recipes, SEED } from '../tracker/recipes/seed.ts';
import {
  adoptWorker,
  type BackgroundReport,
  planWorker,
  readSpawnRecord,
  type SilenceReport,
  type SilenceRuling,
  type StepObservation,
  type WorkerFootprint,
  type WorkerOutcome,
} from './agent-runtime.ts';
import { BE_BRIEF_RULE } from './be-brief.ts';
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
import { type HubAccount, servicesLine } from './mcp-hub.ts';
import { stoppedDirtyEntry } from './stopped-dirty.ts';
import { validatorResumePart } from './validator-resume.ts';
import { planSession } from './worker-sessions.ts';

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
  step?: { page?: string; task?: string; exit?: string; at: string };
  /** The tracker root the worker runs in — set by the host, which knows which folder it spawned in. */
  root?: string;
  /** When the run really started, if not now — a worker taken over from a previous window was
   *  spawned before this host existed, and its board clock must not restart at the reload. */
  startedAt?: string;
  /** What the run was spawned with, once it has been (`planWorker`). */
  spawned?: SpawnRecord;
  /** The message a triage worker was dispatched on — see `BoardAgent.message`. */
  triageMessage?: { id: string; text?: string };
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
  /** The MCP accounts a worker can ask through `guide mcp`, as of its spawn (`mcp-hub.ts`). */
  mcpAccounts?: () => HubAccount[];
  /** The skill names a lane on `profile` is offered, for its brief's tag line; undefined = all on file. */
  skillNames?: (profile: Profile) => string[] | undefined;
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
  /** How the session ended and what its stderr said last — see `WorkerOutcome.ended`. */
  ended: string;
  /** The CLI's exit code; `null` when it was killed. Absent in results built by hand. */
  code?: null | number;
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
 * The `lane-rules` page: the standing rules every run of `role` reads alike. Empty when the read
 * fails or nothing is filed, and then the start page keeps printing them.
 */
async function readLaneRules(root: string, role: 'task' | 'validate'): Promise<string> {
  try {
    const out = await runGuide(['step', JSON.stringify({ page: 'lane-rules', role })], {
      root,
      timeoutMs: 30_000,
    });
    const at = out.search(/^(STANDING CONTEXT|HARNESS DEFECTS|USER RULES|CHECKS)/m);
    return at === -1 ? '' : out.slice(at).trim();
  } catch {
    return '';
  }
}

/**
 * The task brief's skill block: one `tag: names` line and the `skills` page call, from the
 * tracker's tags (`skill-tags.ts`), narrowed to the skills `only` names. A lane's CLI lists skills
 * by name only (`plugins.ts`), so this is where it learns what each is for. Empty when nothing is
 * on file yet.
 */
async function readSkills(root: string, only?: string[]): Promise<string> {
  try {
    const out = await runGuide(
      ['step', JSON.stringify({ page: 'skills', ...(only ? { only } : {}) })],
      {
        root,
        timeoutMs: 30_000,
      },
    );
    const at = out.indexOf('SKILLS —');
    return at === -1 ? '' : out.slice(at).trim();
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
  /** That message's words, so the board row can say which message the worker is on. */
  messageText?: string;
  /**
   * True when the task handed off is ALREADY `in_progress` — a worker was interrupted mid-run and
   * this spawn is the RESUME. The supervisor selects the active task before the next leaf (see
   * `task-supervisor.ts`), so this is how the brief knows to re-read the work page and continue
   * from the task's `work_log` instead of restarting it from scratch. `false`/unset = a fresh
   * open task, worked from `start`.
   */
  resume?: boolean;
  /** Directory the worker process starts in — a lane's recipe space. Unset = the project root. */
  cwd?: string;
  /** Whole brief, given by the caller (weaver, resolution reviewer): replaces the role's own. */
  brief?: string;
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
  const { role, taskId, messageId, messageText, resume } = opts;
  ctx.onUpdate?.({
    agent: `worker-${taskId && role === 'validate' ? 'validate' : role}`,
    lane: role,
    taskId,
    ...(messageId ? { triageMessage: { id: messageId, text: messageText } } : {}),
    state: 'starting',
    message: `spawning ${role} worker via ${asg.profile.backend} (${asg.model})${taskId ? ` on ${taskId}` : ''}${resume ? ' (resume)' : ''}`,
  });

  // A worker on a task runs in a conversation the harness names, so the judge and the context
  // meter find its transcript exactly — see `worker-sessions.ts`.
  const onTask = taskId !== undefined && role !== 'triage';
  const session = onTask
    ? planSession({ root: ctx.projectRoot, role, task: taskId, profile: asg.profile })
    : undefined;
  // A resume is always a fresh session: the successor is briefed with the task's whole work log.
  const brief =
    opts.brief !== undefined
      ? { system: '', prompt: opts.brief, laneRules: false }
      : await briefText(
          ctx,
          role,
          taskId,
          messageId,
          resume,
          onTask && resume === true,
          ctx.mcpAccounts?.() ?? [],
          asg.profile,
        );
  const idleMs = ctx.workerIdleMs ?? DEFAULT_WORKER_IDLE_MS;
  let run: ReturnType<typeof planWorker>;
  try {
    run = planWorker({
      role,
      model: asg.model,
      profile: asg.profile,
      effort: asg.effort,
      brief: brief.prompt,
      system: brief.system,
      laneRules: brief.laneRules,
      sessionArgs: session?.args,
      transcript: session?.transcript,
      guideCliBin: ctx.guideCliBin,
      nodeBin: ctx.nodeBin,
      projectRoot: ctx.projectRoot,
      ...(opts.cwd !== undefined && { cwd: opts.cwd }),
      subject: taskId ?? messageId,
      agent: `worker-${role}`,
      idleMs,
      onSilence: ctx.onSilence,
      onBackground: backgroundLogger(ctx, role, taskId),
      onStep: step => {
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
    spawned: run.spawned,
  });

  const out = await run();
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
    onBackground: backgroundLogger(ctx, role, taskId),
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
    ...(role === 'triage' && claim.subject ? { triageMessage: { id: claim.subject } } : {}),
    state: 'working',
    startedAt: claim.startedAt,
    spawned: await readSpawnRecord(claim.runDir),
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
  await logStoppedDirty(ctx, role, out.workedTaskId ?? taskId, out);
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
    ended: out.ended,
    code: out.code,
    ...(out.limit ? { limit: out.limit } : {}),
    durationMs: out.durationMs,
  };
}

/**
 * A run the HARNESS ended (supervisor, user, account cap, context cap) leaves its uncommitted files
 * in the task's work log, so the next worker reads them first — see `stopped-dirty.ts`. A run that
 * ended on its own said what it left. Triage serves a message, not a task.
 */
async function logStoppedDirty(
  ctx: HarnessContext,
  role: WorkerRole,
  taskId: string | undefined,
  out: WorkerOutcome,
): Promise<void> {
  if (role === 'triage' || !taskId) return;
  if (!(out.canceled || out.stopped || out.limit || out.contextCapped)) return;
  const text = await stoppedDirtyEntry(ctx.projectRoot, out.ended.split(';')[0] ?? 'stopped');
  if (!text) return;
  await runGuide(['step', JSON.stringify({ page: 'progress', task: taskId, text })], {
    root: ctx.projectRoot,
    timeoutMs: 30_000,
    caller: 'host',
  }).catch(() => undefined);
}

/**
 * Logs a command the worker left running in the background to the task it serves, so the work log
 * shows the command is still going (USER, 2026-10-21: "updating the progress that hey, it's still
 * running, test 42% complete"). Triage serves a message, not a task: nothing to log to.
 */
function backgroundLogger(
  ctx: HarnessContext,
  role: WorkerRole,
  taskId: string | undefined,
): ((report: BackgroundReport) => void) | undefined {
  if (role === 'triage' || !taskId) return undefined;
  return report => {
    const line = report.lastLine.replaceAll('`', "'").slice(0, 200);
    const text =
      `Background command still running: \`${report.path}\`, ${Math.round(report.bytes / 1024)} KB of output` +
      (report.percent === undefined ? '' : `, ${report.percent}%`) +
      (line ? `. Last line: \`${line}\`` : '');
    void runGuide(['step', JSON.stringify({ page: 'progress', task: taskId, text })], {
      root: ctx.projectRoot,
      timeoutMs: 30_000,
      caller: 'host',
    }).catch(() => undefined);
  };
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

/**
 * How a worker learns external services exist. It has no MCP tools of its own (`NO_MCP_ARGS`); the
 * host's brokers hold them, one account per step of the `mcp` lane, and route each request to an
 * account that has the service. So the worker is told services, not accounts: which it can ask for
 * now, and which are back later or wait for the user. No `mcp` lane, no line.
 * Triage and validate workers get only signed-in services: a service waiting on the user's sign-in is
 * noise to them (~1K tokens per run when 18 of 27 waited), and a task worker is the one that defers on it.
 */
export function mcpLine(accounts: HubAccount[], role: WorkerRole = 'task'): string {
  if (accounts.length === 0) return '';
  const services = servicesLine(accounts, Date.now(), role === 'triage' || role === 'validate');
  if (services === '- none connected' && role !== 'task') return '';
  return [
    `EXTERNAL SERVICES — facts outside repo: tickets, docs, mail, calendar, chats. Task names ticket, link or doc → ask before guessing or editing. Ask: \`guide mcp '{"ask":"<what you need>","service":"<name>"}'\`; separate agent answers, read-only unless "write":true. One service's tools in detail: \`guide mcp '{"about":"<name>"}'\`. {"help":"mcp"}.`,
    services,
  ].join('\n');
}

/** The standing brief any worker starts from. */
/**
 * Where the worker is, and that this folder is what the work is about. Claude Code loads every
 * ancestor CLAUDE.md, and a monorepo-level CLAUDE.md speaks of the progress-harness tracker; a
 * triage worker in a sibling app read that as the subject and filed that app's complaint against the
 * harness panel (`fjnij8v89hh6c57c0b8u`).
 */
export function folderLine(root: string): string {
  return (
    `Already in ${root}. Run commands bare — never prefix \`cd ${root} &&\`.\n` +
    `This folder IS the subject: every task and message here is about code under ${root}. ` +
    'Harness/tracker rules from parent CLAUDE.md files describe the tool you run, not the app you work on.\n' +
    `USER RULES COVER THIS FOLDER ONLY: every rule from the tracker (standing context, moment rules) is about ${root} and nothing outside it — "commit" means commit files under ${root}, never files elsewhere.`
  );
}

/**
 * The brief's last part: the start page, or — when it could not be read (timeout under load) — the
 * worker's own subject (triage: its message, else the triage page). Undefined for a task worker with
 * no task: that worker must not be spawned.
 */
/** Validator line forbidding the folder's install-build; command text comes from recipe data. */
export function noInstallBuildRule(r: Recipes = SEED): string {
  return `NO BUILD THAT INSTALLS: never run \`${r.installBuild}\` in progress-harness (it syncs installed extension the user runs) — refused for validators. Read, test, typecheck only. Criterion says bundle rebuilt? \`test ~/.vscode/extensions/local.progress-harness-0.1.0/dist/<file> -nt <changed src file>\` in "check" proves it.`;
}

export function startFromPart(
  next: string,
  role: 'task' | 'triage',
  taskId?: string,
  messageId?: string,
): string | undefined {
  if (next.trim()) return `Start from this page:\n${next}`;
  const payload =
    role === 'triage'
      ? messageId
        ? { page: 'triage', message: messageId }
        : { page: 'triage' }
      : taskId && { page: 'start', task: taskId };
  if (!payload) return undefined;
  return `Start page could not be read. Start on your own subject: guide step '${JSON.stringify(payload)}'`;
}

async function briefText(
  ctx: HarnessContext,
  role: WorkerRole,
  taskId?: string,
  messageId?: string,
  resume?: boolean,
  handedOff?: boolean,
  accounts: HubAccount[] = [],
  profile?: Profile,
): Promise<{ system: string; prompt: string; laneRules: boolean }> {
  const root = ctx.projectRoot;
  const skills =
    role === 'task' ? await readSkills(root, profile && ctx.skillNames?.(profile)) : '';
  const next = role === 'task' || role === 'triage' ? await readNext(root) : '';
  const startPart =
    role === 'task' || role === 'triage' ? startFromPart(next, role, taskId, messageId) : '';
  // An unreadable start page with no subject to fall back on: no brief, so no worker. A blank
  // "Start from this page:" sent a triage worker into an hour of task work via bare `{}`.
  if (startPart === undefined) throw new Error(`${role} worker not spawned: start page unreadable`);
  const index = role === 'task' || role === 'triage' ? await readHelpIndex(root) : '';
  const laneRules = role === 'task' || role === 'validate' ? await readLaneRules(root, role) : '';
  const work = resume ? await readWorkPage(root, taskId) : '';
  const fullLog = handedOff || role === 'validate' ? await readFullLog(root, taskId) : '';
  const roleLine =
    role === 'triage'
      ? `TRIAGE worker: ONE unprocessed message → tasks. Never execute tasks.${messageId ? ` Spawned for ${messageId} — that message only.` : ''} Every file you read in code for a task goes in its "files": later workers re-check the task when one changes. One message per wake, then return. Final triage call (done, zero-work, covered_by) ENDS RUN — harness stops you the moment it lands, no turn after. Something got in your way? File it (enrich/capture) BEFORE that call.`
      : role === 'validate'
        ? `VALIDATE worker: task ${taskId ?? '(see dispatch page)'} is "validating" — its worker called it finished, NOTHING checked yet. Not done until you say so. Verify independently. You are READER: read work, run check, file verdict. Editing tools denied on your command line; no shell writes around that either. Something wrong = "reject" with gap named, NOT fix: pass you repaired yourself = pass you reviewed yourself, worthless receipt. LEFTOVER PROCESSES BEFORE ANY PASS: a worker's background run (\`nohup yes &\` to test CPU load, a dev server, a browser) outlives it. Run \`guide procs --since <time of the worker's first log line on this task>\`; stop every one the worker started with \`guide procs kill <pid>...\` (any OS — never \`pkill\`, \`kill\` or \`ps\`); leave the user's own apps. Name what you stopped in your verdict.`
        : resume
          ? `TASK worker: RESUME task ${taskId ?? '(the in-progress one)'} where previous worker stopped, then return.`
          : `TASK worker: execute exactly ONE task${taskId ? ` (${taskId})` : ''}, then return.`;
  /** Task 3s1sfe52nl5n77chfino: one proven criterion used to carry the rest. Builder and validator alike. */
  const proofRule =
    role === 'task' || role === 'validate'
      ? '\nEVERY CRITERION PROVEN ON ITS OWN, BY A RUN: test, build, script or measurement that can fail, as that criterion\'s "checked", chained into "check". One proven criterion never carries another. A read stands only as named "exception" on its entry: 2 = fact on disk the work did not write, read that fails when false; 4 = red step of test-first, read from fix commit\'s parent; 5 = removal, negated read. 1 = no command can exist (look, wording, audit): validator judges it or asks user. File the worker wrote is never proof. Green test may encode the bug; story with no assertions shows presence, not behaviour. {"help":"complete-acs"}.'
      : '';
  /** USER, 2026-11-08: twelve workers each parked "repo is conflicted, how to recover?" on a history one operation restore repaired in minutes. */
  const blockerRule =
    role === 'task' || role === 'triage'
      ? '\nREMOVE BLOCKERS YOU CAN REMOVE, THEN CONTINUE. Broken repo state (conflicts or divergence from one bad operation), hung or crashed process, missing dependency, stale build, wrong config, failing setup step: investigate and repair it yourself. Prefer reversible repairs (e.g. restore VCS to the operation before the one that broke it) and log what you did and how to undo it. "Not my task" or "I did not cause it" is never a reason to stop: while it blocks you, removing it IS your task. Question is only for what you truly cannot do or decide: choice with no clearly best option, fact only user has, action outside your reach (their hardware key, credentials, unrecoverable loss of someone\'s work).'
      : '';
  /** USER, 2026-11-08: FD1 and r8ai parked "the done-when says X, only you can widen it" when a standing rule or an earlier answer already decided it. */
  const precedenceRule =
    '\nSTANDING RULES AND PAST USER ANSWERS OUTRANK A STALE DONE-WHEN OR AC. When one conflicts with them, the rule/answer decides: ' +
    (role === 'validate'
      ? 'judge by it, and in "reject" name the done-when/AC the worker must revise to match it. Never send it to the user as "only they can widen it".'
      : 'revise the done-when/AC yourself ("revise" page, cite the rule or answer), then continue. Question only when no rule or answer covers it.');
  /** The progress-log mandate — the ONLY record a later resume or the validator has of this run. */
  const progressRule =
    'LOG PROGRESS AFTER EACH REAL CHUNK — resume starts from it, not zero: ' +
    '{"page":"progress","task":"<id>","text":"<what got done>"}. Append-only. Concrete ("built X, wired Y, verified Z"), one per real step. ' +
    // Token audit 9ptvq77m19ax5z6vxd5g, 2026-10-04: 172 turns holding only a progress call = 10.5% of
    // 91.4M tokens; each such turn re-reads the whole context for one line of log.
    // Plain wording per note nbqo4eq, 2026-10-12: the bare "whole context" re-read wording was unclear to the user.
    'Send progress call IN SAME MESSAGE as your next real tool call (parallel calls, one turn) — never turn of its own. ' +
    // Audit y6pua1f61v1zieebrrsx, 2026-10-25: wording alone left 88% of progress calls alone in their turn;
    // one Bash command carrying both needs no parallel-call discipline.
    'EASIEST: chain it into next Bash command — `guide step \'{"page":"progress",...}\'; <next command>` — one call, log and work together. ' +
    'Why: each turn, model re-reads whole conversation so far and is billed for all of it. ' +
    'Turn with only progress log = one extra full read for one log line. ' +
    'Log sent with next tool call = that turn gone; log still written, nothing skipped. ' +
    // The cadence is what makes the board's quiet warning mean something.
    'NO time limit. Slow fine; nothing stops you for it. ' +
    // WORDED AROUND A PROVIDER FILTER, 2026-09-21: an earlier wording that named the worker's own
    // transcript read, to Anthropic's safeguard classifier, as a request to export a model's
    // reasoning, and 12 of 52 runs were refused before their first turn (`model-refusal.ts`). The
    // facts stay; that phrasing must not come back (`supervisor-wiring.test.ts` guards it).
    'Quiet is not: ~10 min without tracker call and a SUPERVISOR starts looking into your run — ' +
    'the pages you have called, processes under it, its output, task. ' +
    'Working run: left alone. Unreadable run: may be stopped, all unlogged lost; then supervisor decides task — ' +
    'it may split it into subtasks, hand it back, or freeze it with question for user. ' +
    'BEFORE any step taking minutes (build, big read, long test run): log what comes; log again when it returns. ' +
    'Hard rule. Supervisor cannot tell slow from stuck; only you can. ' +
    // Supervisor handoff on ye8x7481nq38h42621lt, 2026-09-25: a worker spent its whole turn on a
    // progress note describing what it was about to do, then returned without touching a file.
    // USER, 2026-10-28 (task 048lh9d1ty66pztd38zg): plan like superpowers writing-plans, but never
    // bother the user to offer approaches. Sources: docs/planning-and-splitting.md.
    'PLAN SILENTLY, ONCE: non-trivial work → files, steps, check per step; log it as one [decision]. ' +
    'Never ask user just to pick approach — take best one, log why. Small clear task: just do it. ' +
    'WORK BEFORE YOU WRITE ABOUT WORK. No re-planning — ask, criteria, log = plan. Open target files now; ' +
    'real change in first few minutes. Progress entry reports work done, never replaces it. ' +
    'Turn ending on what you WOULD do = no progress. ' +
    'Log WHY too, in "text": "[finding] <non-obvious thing learned>", "[decision] <choice, and why>". ' +
    'Resume and validator read exactly these words — write for engineer who was not there.';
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
    'EVERY text you write (task fields, evidence, notes, log lines, questions, answers, defer reason/next, MCP asks, final report) is read by USER and later agents: MARKDOWN, plain words, context. ' +
    'Read {"help":"writing"} before first one — rules there.';
  /**
   * Task jblajjraejxb5xtpr3i1: workers learned standing rules are theirs to change only by being
   * refused. One line in every lane says so; the how lives in `{"help":"topic"}` (pointer, not copy).
   */
  const rulesEditableRule =
    'STANDING RULES ARE YOURS TO EDIT: add, fix, merge or retire one when work shows it missing, wrong or duplicated. How: {"help":"topic"}.';
  /**
   * USER REPORT (msg ibuhz1qi3gg43918u7ha): tasks filed with a prose `summary` showed as a wall of
   * bold text on the board. Filing pages refuse it (`summaryRefusal`, `src/tracker/step.ts`); the
   * brief says it first so a filing lands right the first time.
   */
  const titleRule =
    'TASK "summary" = SHORT TITLE: one line, ~10 words, carries the idea, max 220 chars — board shows it as card heading. ' +
    'Long text, detail, context → "ask" (task body). Longer or multi-line summary is refused, nothing written.';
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
  /**
   * USER RULING, 2026-11-09 (rkmwkz7xpw7vee67lfv5): nine children built an in-memory model of the
   * weave lane with unit tests; nothing in the running product imported it, and the validator
   * approved on those tests passing. A criterion about what the product DOES is met only by the
   * product doing it, so the proof has to start where a user or the product itself starts.
   */
  const wiredRule =
    'REACHED, NOT STRANDED. Work is met only where the user meets it: code the RUNNING product calls, a doc readers can find, a finding or decision recorded where it is applied. ' +
    'Work only its own tests reach = not done, however green they are. Proof starts where the user starts and shows the effect, not a model of it. ' +
    'Every acChecks entry carries "reachedFrom":"<something openable — path, URL, `command`, page → how it gets to the new work>" (tracker refuses one without it, one naming nothing openable, or one naming only tests), or "noEntryPoint":"<why nothing reaches it by nature>". ' +
    'Splitting? each child\'s done-when names where its piece is reached from; a piece nothing reaches yet needs a sibling that connects it — never leave that to "later" or "the caller".';
  const acHonestyRule =
    'CLAIM ONLY WHAT YOU SAW. Validator and human read each acChecks entry. ' +
    '"checked" = command you RAN or file+lines you READ, repeatable exactly; ' +
    '"result" = what CAME BACK — exit code, counts, line — not your conclusion about it ' +
    '("47 passed, 0 failed", "exit 0, prints new footer"; not "tests pass" or "works as expected"). ' +
    'Could NOT verify one? Do NOT dress it as a pass: leave unclaimed, log why ' +
    '({"page":"progress","task":"<id>","text":"[finding] AC<N> not verified — <why>"}), finish or hand back. ' +
    'Cheap, nobody penalised: VALIDATOR re-runs what you named. Unseen pass fails there, returns as rejection beside your log; ' +
    'flagged one tells it where to look.';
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
    'ACCEPTANCE CRITERIA ARE SPEC, AND THEY COME FIRST — test-first, not form at end. ' +
    'FILING work (triage, capture, extend): criteria before anyone executes, each naming its proof. ' +
    'Never write task or criterion that prescribes loading machine (CPU burners, stress tools, extra processes to raise load) — name slowed code under test instead. ' +
    'DOING work: making them true IS work. ' +
    'Work reveals demand they miss (edge case, other caller, second surface)? ' +
    'ADD it: {"page":"revise","task":"<id>","acs":["<new criterion>"]} — appends, dedupes, loses nothing agreed. ' +
    'Log why it appeared; satisfy now or file that piece as child task. From then on: contract. ' +
    'Investigation finding or note is NOT AC — never in acs[]: log it as [finding], or {"page":"discovery"} / {"page":"enrich"}. ' +
    'An AC that ORDERS work (a {"page":"depends"} edge)? Read each named task\'s state FIRST — ' +
    'a wait on an already-done task holds nothing until it reopens, so word it over OPEN blockers only, or name the finished ones as satisfied up front. ' +
    'NEVER drop criterion to make completion pass. ' +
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
   *
   * FINDINGS IN ONE COMMAND PER PASS. The first `extend` hands the task back and the lane stops the
   * worker (`enforceClaim`), so a finding filed in a later tool call never lands in this run.
   * MEASURED 2026-10-12 (task 9ptvq77m19ax5z6vxd5g): Storydeck audit workers filed one finding per
   * run, 3-7 restarts per task, 16.7% of all tokens in 10h; one run (session 7f709ff9) chained five
   * `guide step -` calls in one Bash command and all five landed.
   * CHILDREN THE SAME WAY. MEASURED 2026-10-28 (task 176qves1wkwem7g1crww): 34 parents in one
   * project filed 4+ rounds of exactly one extend each — file one, work it, come back, file next.
   */
  const noSubagentsRule =
    'NO subagents (Agent/Task tool). You are fresh agent for this unit. ' +
    'Would-be subagent brief: read-only investigation → RESEARCH CHILD; work that edits → CHILD TASK. ' +
    'RESEARCH CHILD = question needing many reads (not one grep): ' +
    '{"page":"research","task":"<id>","question":"<what to find out>","context":"<facts, file paths, what you already know>","skills":["<name>"]}. ' +
    'It sees ONLY what you hand it: no brief, no rules, no skills unless named in "skills". ' +
    'Runs in parallel — keep working, do not wait on it. Read answer: {"page":"research","task":"<id>","id":"<rid>"}; ' +
    'list all: no "id". Read every answered one before complete. Caps: 3 running per task, 5 per run; ' +
    'running ones die when your run ends. ' +
    'CHILD TASK: {"page":"extend","task":"<id>","ask":"<the piece>","verify":"<done-when>"}. ' +
    'PER-ITEM ASK: ask lists N independent items (specs, files, endpoints), each with its own measure → ' +
    'one child per item, filed in your first minutes; "do it whole" never covers a list of separate items. ' +
    'PLAN ALL CHILDREN FIRST: list every piece whole ask needs, then file them ALL in ONE Bash command — ' +
    'one `guide step -` extend per child, chained; never file one, work it, file next. ' +
    'SPLIT ONLY WHEN PIECES COST LESS THAN ONE GO: each child restarts, re-reads brief and code. ' +
    'Fits one run → do it whole, no children. Cut only where one piece could pass review while its neighbour fails; ' +
    'fold setup, tests, docs into piece that needs them. ' +
    'ONE LEVEL AT A TIME: file direct children only; each child decides its own split. ' +
    'Child needs sibling done first → {"page":"depends"} edge, same command. ' +
    'Returns your task to pool, ENDS YOUR RUN. Children run first, one at a time; ' +
    'then task comes back — gather results, file another round, or finish. ' +
    'FINDINGS: finish whole pass first, then file EVERY finding of it in ONE Bash command — ' +
    'one `guide step -` extend per finding, chained in that command. ' +
    'First extend stops run: finding left for later call costs whole restart of task.';
  /** The agent-initiated handoff: the one way a worker trades a context grown too large for a fresh one. */
  // USER, 2026-09-26: restart every time a finding is logged and the agent is done elaborating on
  // it — the log is the whole context a successor needs. The context caps are the backstop.
  // HAND OFF AT THE CAP, NOT AFTER EVERY FINDING. MEASURED 2026-09-26 on the work account: a
  // successor spends ~5 turns reading the brief, the log and the code again before it adds
  // anything, so a forced restart at 60K cost twice the tokens it saved, and one at 100-120K saved
  // 1-3%. Logging each finding as it lands is what makes a restart cheap; the cap decides when.
  const handoffRule =
    'LOG EACH [finding] AND [decision] THE MOMENT YOU HAVE IT — log is ALL successor gets. ' +
    'HAND OFF ONLY AT CONTEXT CAP. Past it harness adds "⚠ CONTEXT CAP" note after each tool result — expected, act on it: ' +
    'finish current thought, log it, then ONE call {"page":"handoff","task":"<id>","text":"<exact next step>","files":["<path>:<from>-<to>"]} and return ("files" = what you already read). ' +
    'Only verification and commit left, no criterion still open? Log progress "[done] <what is finished>", then finish instead of handing off; past cap complete refuses open criteria without it. ' +
    'Task stays in progress; fresh worker continues from your log. Below cap keep going — restart re-reads brief and code, costs more than it saves. ' +
    'Past hard cap harness stops run itself; unlogged = lost.';
  // MACHINE BUSY — see `load-gate.ts`. USER, 2026-10-29: deferring to a quieter moment is not
  // always an option, so the worker keeps working with what exists.
  const busyRule =
    'MACHINE BUSY: harness adds "⚠ MACHINE BUSY" note after each tool result while load is high — wall-clock timings then INVALID. ' +
    'Keep working: compare CPU time or counts, repeat runs, report noise. Never defer, revert or drop change only because wall-time gain cannot be measured. ' +
    // OBSERVED 2026-11-07: a task told its worker to hold load at 300-500 with `nohup yes &`; it
    // starved every lane for hours. The in-run guard is `loadExcess` in `run-descendants.ts`.
    'NEVER LOAD SHARED MACHINE ON PURPOSE: no CPU burners, stress tools, or extra processes to raise load — other lanes and user share it; harness stops them ("⚠ LOAD GUARD"). ' +
    "To test behaviour under load, slow code under test instead: scaled timeouts/time, fake clocks, run's own concurrency limits.";
  /**
   * PARK WHAT IS NOT YOURS. User message, 2026-09-25: agents find bugs, failing tests, leftovers
   * and improvements unrelated to their task, and those must become Claude messages the user
   * approves (or autoaccepts) into triage — not tasks filed straight onto the board, and not
   * notes lost with the transcript. `park` is that door (`runPark`, `src/tracker/step.ts`).
   */
  const parkRule =
    "NOT THIS TASK'S WORK (bug, failing test, uncommitted leftovers, improvement)? " +
    'No fix here, no drop: park it, carry on — {"page":"park","task":"<id>","kind":"bug|failing-test|leftover|improvement|other","text":"<what, where, how to see it>"}. ' +
    'The user approves it into triage. Send without "text" first to read user\'s policy on what to keep.';
  /**
   * READ THE PAGE AS TEXT, NOT AS A PICTURE. Measured on the work account's transcripts, Sep 20-26:
   * 215 image Reads cost 206.8M context tokens (7.4% of the spend), ~28.3K per PNG and retained
   * for the rest of the session; 86% of all Read tokens were images, mostly the worker's own board
   * shots from a browser CLI. Nothing in the brief asked for them — workers
   * reached for a screenshot by habit. USER NOTE on dwzldgw2sjyfb8x7uw9r: an image is read ONCE,
   * with the task in mind, its findings stored, and re-read only if unavoidable — so a genuinely
   * visual question still gets its one look, and the log carries it from then on.
   */
  const imageRule =
    'READ PAGES AS TEXT, NEVER AS SCREENSHOTS. PNG = ~28K tokens, kept rest of run. ' +
    'Do NOT Read a .png/.jpg you or tool just produced (screenshot of board or app) to check what page shows. ' +
    'Dump as text: the accessibility tree or DOM text, attributes, computed styles — via whatever browser tool project provides. ' +
    'Only truly visual question (layout, overlap, colour) earns image: look at it ONCE, same turn log EVERY detail the task needs from it (text, values, layout, colours, what is wrong) as a [finding] that starts with the image path — that text replaces image from then on. ' +
    'BEFORE you Read any image, search the work log for its path. [finding] describes it? Work from that. Re-read it only for a question that text cannot answer; log what second look added. ' +
    'Task attachment: read recorded description (`guide attachment list <task-id>`); open only if it falls short, then `guide attachment describe` it.';
  /**
   * EDIT FILES WITH THE EDIT TOOL. Measured 2026-10-03 (msg 6iav0l36): task workers made 238 edits
   * through python3 heredocs against 40 Edit calls; each heredoc repeats the whole old and new text
   * in the transcript, ~9% of a capped worker's context.
   */
  const editRule =
    'EDIT FILES WITH Edit TOOL, not python3/sed heredoc scripts — heredoc repeats whole old+new text in context. ' +
    'Write only for new file or full rewrite.';
  /**
   * NEVER WAIT, DEFER. Claude Code refuses a foreground `sleep N` with its own text ("Blocked:
   * standalone sleep …, use Monitor …"), which no hook can change — PreToolUse, PostToolUse and
   * PostToolUseFailure all stay silent on it (probed 2026-10-03) — and it names Monitor, a tool a
   * worker does not have (`WORKER_TOOLS`). So the brief says what that refusal means here.
   * No background builds: the 2026-10-04 audit found workers backgrounding a build or test, ending
   * the turn to wait, and losing it with the run — 9.9% of all tokens, redone by the next worker.
   * Supervisor, 2026-10-04 (msg m3fbwej0): a worker still ended on a background 50x loop and
   * "I'll pick up when it finishes", so the brief names that closing move outright.
   * 2026-10-21 audit: 17 calls still ran past the 10-min cap and were backgrounded, then polled;
   * Same audit: 30 of 32 turns that came over 5 min after the previous one were task workers right
   * after a test run, each re-writing its whole context at 1.25x (23.8% of harness spend). No 1h
   * cache fixes that cheaper: flat 1h costs task workers +14.8% (`backends/claude.ts`), and
   * switching to 1h mid-run re-writes the whole conversation at 2x (PROBED 2026-10-21, `claude -p`
   * with `promptCacheTtl` changed in `.claude/settings.local.json`; a `--settings` file is not
   * re-read at all). So no gap between turns may pass 5 min: a long command runs in the
   * background and the worker waits on it in slices of at most 4 min, each one a cache read.
   * A capped `sh -c` wait loop does not trip the sleep guard (probed 2026-10-21).
   */
  const waitRule =
    'NEVER WAIT BY ENDING TURN: no standalone `sleep`, no retry loop. "Blocked: standalone sleep" = do not wait, ignore its Monitor hint: Monitor is NOT available to you. ' +
    'ENDING YOUR TURN ENDS YOUR RUN: no turn comes back to collect a background job; it is killed, next worker redoes it. ' +
    'CACHE LIVES 5 MIN: turn coming 5+ min after previous one rewrites whole context, ~12x cost of cache read. No Bash call over 4 min. ' +
    'Command may pass 4 min (suite, build, repeat-run loop)? Start it under `nohup`: `nohup <cmd> > /tmp/<name>.log 2>&1 & echo $!` — plain `&` job dies with its shell when Bash call returns. Run has NO time budget: 30+ min job is fine while you poll it. ' +
    'Then wait in slices, ONE Bash call per slice: `timeout 240 sh -c "while kill -0 <pid> 2>/dev/null; do sleep 5; done"; tail -5 /tmp/<name>.log` — repeat until job is gone. ' +
    'Harness reads that log itself: logs its progress to task (last line, %) and keeps supervisor off while log grows. No progress log per slice; log only what you learn ([finding] first failure). ' +
    'Never end turn with background job still running or "I will pick up when it finishes" — that work is lost unverified. ' +
    'Waiting on service, person, reset, remote CI: {"page":"defer","task":"<id>","until":"<ISO time>","reason":"<what it waits on>","next":"<what to redo>"}, then return. {"help":"defer"}.';
  /**
   * A VALIDATOR WAITS THE SAME WAY, MINUS DEFER. Audit 2026-10-24 (10h): validators' `sleep 240`
   * refused 4 times, their `until grep` loops killed 5 times, all 4 cache-lost turns were validators
   * waiting on a background check. A validator never defers or keeps a process: it returns a verdict.
   */
  const validateWaitRule =
    waitRule.slice(0, waitRule.indexOf(' Waiting on service')) +
    ' EVERY PROCESS YOU START IS KILLED AT RUN END: wait for check inside run, verdict after.';
  /**
   * ONE FULL RUN PER ROUND. User message, 2026-10-21 (msg ydf5asqn), tokens over time: a run per
   * error re-reads the suite's cost for each one. The validator half lists every failure in its
   * reject, so the next worker does not re-run to find the next one. Affected tests only: every
   * lane starting the full suite pushed machine load to 45; the complete check runs it detached.
   */
  const debugRule =
    'DEBUG RUN IN FULL ONCE: test/lint/typecheck run to see what breaks = whole run, output saved to file (`> /tmp/<task id>-<name>.log 2>&1`), all errors in it. ' +
    'Then work from file, no re-run to see next error. While fixing one error, may stop at first error (one test file) for quick feedback. ' +
    'TESTS: AFFECTED TESTS ONLY while iterating — only the tests covering files you changed; never whole suite or broad browser run. ' +
    'full suite = complete check: it runs slow checks detached, so your run never starts it.';
  /**
   * KEEP A PROCESS ON PURPOSE, OR SEE IT KILLED. User message, 2026-10-03 (msg akfrdnzix84sughamnkf):
   * a task may leave a process running past its run only if it waits on that result and no other
   * task's change can disturb it; anything else is stopped at run end (`reapLeftovers`), and the
   * worker is told so and confirms it. A pid in `$GUIDE_KEEP_FILE` is spared — `spareKept`.
   */
  const keepRule =
    'WARNING: EVERY PROCESS YOU START IS KILLED AT RUN END (SIGTERM, children too). ' +
    'Keep one alive ONLY if BOTH: task deliberately waits on its result (then defer, next run reads it), AND no code change from other tasks can disturb it. ' +
    'Keep = `echo <pid> >> "$GUIDE_KEEP_FILE"`; its children kept with it. ' +
    'May run unattended: ONLY what survives code changes — download, remote/CI job, job on own fixed copy of code. ' +
    'NEVER keep: dev server, watcher, test run, build — anything reading working tree. ' +
    'Anything else still running when you return gets killed: confirm first, in log — {"page":"progress","task":"<id>","text":"[decision] killed at run end, ok: <cmd>"}.';
  /**
   * WHERE A REPLY GOES, WHERE A DECISION GOES, AND THE PAGE THAT REACHES NEITHER.
   *
   * Three user notes on k8j9965jo8vubd6an15r (dx0eaa2c, dx224631, dxc57a36, all 2026-10-07) report
   * the same loss: the worker wrote its answer into an `enrich` note and the user never received
   * it. `enrich` appends to `dx_notes`, which the board paints for agents; `note` writes the row
   * `listAnsweredUnacknowledgedNotes` feeds `board.notes`, the Answers tab (`AnswersTab.vue`).
   * Nothing in this brief named either route, so a worker used the one page it already knew.
   * The payload shapes ride with the rule because naming the right page without the call still
   * costs the navigation the rule exists to save.
   * User message hg35f0ujcy34li1t49mr, 2026-10-13: a reply leaning on task ids, commit hashes and
   * "index entry"/"backfilled" was unreadable to them, so the rule also says how a reply must read.
   */
  const answerRule =
    'ANSWER TO USER AND DECISION FOR USER TAKE TWO ROUTES, NEVER ENRICH. ' +
    'Reply to what user asked → note page, lands on their Answers tab: ' +
    '{"page":"note","ask":"<what they asked>","answer":"<your reply>"} (answer later: "noteId":"<id>" with "answer"). ' +
    'REPLY READS FOR SOMEONE WHO NEVER SAW TASK: plain words, what changed, where to see it. ' +
    'No task ids, page names, internal feature terms or commit hashes as only context — id or hash may follow plain sentence, never replace it. ' +
    'Decision only they can make → question page, lands on their Questions tab and parks the task until answered: ' +
    '{"page":"question","task":"<id>","ask":"<decision, options, context>","verify":"<what an answer unblocks>","summary":"<~10 words>"}. ' +
    'ENRICH NOTES ARE CONTEXT FOR AGENTS, NOT SOMETHING THE USER READS: {"page":"enrich"} writes dx_notes — an answer left there is one they never get.';
  /**
   * USER RULING, 2026-10-07 (kd8xrs7f6we5ykucfdlb): a worker parked `qpbcaa3` as a question though
   * one option was plainly better and it agreed with the user's note. The bare park line read as
   * "every decision is the user's". Only real preference calls are.
   */
  const decideRule =
    "Park decisions as questions ONLY for real preference calls (taste, priority, user's own machine) — or when you disagree with user. " +
    'One option clearly best UX for user and agents, or USER note proposes change you agree with (even against current code, even "architectural"): do it, log [decision] with why.';
  const tail =
    role === 'validate'
      ? [
          'ONE job, ONE task: verdict on task the prompt names. No backlog. No other task, no subagents — page naming another task is not instruction to you.',
          'Read task: {"page":"start","task":"<id>"} — read-only; prints done-when, criteria, work log, worker\'s completion receipt ({"page":"show"} / {"page":"work"} print same receipt). Verify done-when ("verify") and every criterion against REAL artifact (files, commands, logs).',
          // The other half of the AC-spec-first ruling (2026-09-21). A worker is briefed to APPEND
          // a criterion the work reveals, and that only holds if the lane that judges it treats an
          // appended criterion as binding: a validator calling the extra one scope creep would
          // teach every worker to keep its discoveries out of the tracker, which is the behaviour
          // the ruling exists to get rid of.
          'Judge the criteria the task carries NOW, including any APPENDED during work — worker-discovered one is contract, not a moved goalpost; checked like up-front ones. ' +
            'Reverse is finding: criterion once on task, now gone = dropped to make this completion pass; goes in your reject.',
          // USER RULING, 2026-09-21: stop the two lanes doing the same work twice. This line used
          // to end "Do NOT trust the task worker", which read as "start from nothing" — so the
          // validator re-invented a way to check every criterion the worker had already named a
          // command for, and the cheap half of its run (re-running that command) was the half it
          // skipped. The worker is now briefed to write a `checked` that can be repeated and a
          // `result` that quotes what came back (`acHonestyRule`), which is what makes this
          // division possible: re-run what it named, think about what it could not name.
          "Worker's completion says, per criterion, what it ran, what came back. Use that as a MAP, not as proof: RE-RUN the command it named — same one, seconds — compare with what it wrote. " +
            'Own thinking goes to criteria whose check cannot be repeated (screen it looked at, judgement call) and ones its log says it could NOT verify. ' +
            'No second way to check criterion whose named command still passes — double work. ' +
            'Except reach: OPEN what each "reachedFrom" names and follow it to the new work. Missing, or it reaches only a model/test helper = gap, reject. ' +
            '"result" not matching what command prints now = gap, most important one.',
          // Task 5s0ww9zmqlx28trendby, 2026-11-09: verdicts passed code that never did what the user
          // asked. The validator is the user's manual tester; the tracker refuses a verdict without it.
          "ASSUME THE WORKER IS WRONG, then try to prove it. Why: the worker believes it is done, and a worker that is wrong believes so too, so its word proves nothing; your worth is catching what it got wrong. Check the main use yourself, since it may be broken too, but do not stop at the happy path: try the edges, empty and repeated runs, the failure path, and the parts of the ask the worker did not mention. First read what was ASKED — originating messages and parent ask on the start page; criteria are only the worker's reading of it, and criteria that shrank the ask = gap. " +
            'Then: "given that request, and the worker says done — what would show it is NOT?" Find that cheapest observation and make it. Shown not done = reject with the gap. Tried hard and could not = satisfied, approve. Holds for any deliverable — code, doc, research, decision, config, data. ' +
            'Each criterion you answer (not one a validated subtask carries): use the deliverable where the user would and record "accepted":"<what you did to catch it not done → what you saw>" with "acceptedBy", best possible: ' +
            '"run" you used the delivered thing itself, the way the user will (ran the command, opened the page, followed the doc, re-derived the finding from its sources); "spec" a test that specifies the asked behaviour, mocks only at outer boundaries — only where this folder has tests (its recipes/tooling say); "looked" you inspected it; "user" user confirmed via a "confirmAcs" question. ' +
            'Anything below "run" carries "acceptedWhyNot":"<why better was impossible>". Challenge work: invent user stories past the ones it was built for, plus edge cases, and play them. Guides = how to exercise each product, bound to its paths: {"page":"guides"}. Every changed file (bar tests, docs) has covering guide: follow each, check lane followed it best it could, name all in "guides". File with no guide, or guide falls short: research how user uses that product, read EVERY guide, settle whole set (extend, merge, split, new, retire), lose nothing, then follow. No reliable way: ask user, stop till answered, file answer as guide. A test file is "spec", never "run". Delivered thing you can call or open yourself (command, script, server, file) = do it, against throwaway state where it writes; "cannot launch from here" is no reason then. ' +
            'Verdict also carries "request":"<what was asked, in user\'s terms → what delivery does for it>". Parent: re-accept only what no validated subtask covers, plus that the subtasks add up to the whole ask.',
          // USER, 2026-10-14 (note dx069cc8): a worker's record may pass and still not prove its
          // criterion — a whole-suite run, a happy-path test. Passing is not enough; fit is judged.
          'Judge each worker record ENOUGH for its criterion: does named command test THAT criterion (its edge, its refusal), or just pass (whole suite, happy path)? Not enough = not proof, even when command passes. Never trust record unrun: no one knows it ran after last change.',
          // USER, 2026-10-14 (answer to qvn2lu3): a missing proof is the validator's to fill, not a
          // reason to send the task back. Reject is for work not done.
          'Worker left criterion unproven, or its proof not enough? Prove it YOURSELF (run its edge, write the check). No bureaucratic reject. ' +
            'Reject (reopens task) ONLY for criterion NOT MET, or new unmet criterion task reasonably needs. ' +
            // USER, 2026-10-15 (answer to q8diyr0): naming a new criterion in the reject is not
            // enough — the validator adds it, so it binds the next worker like any other.
            'New one: ADD it first — {"page":"revise","task":"<id>","acs":["<criterion>"]} — then reject with gap on its number. ' +
            'Gap is own unit of work? file subtask: {"page":"extend","task":"<id>","ask":"<the piece>","verify":"<done-when>"}, then reject naming it — parent waits for it.',
          // Supervisor, 2026-09-30 (hghpdwawycngbuj6yo8r): three validators replayed `opencode run`
          // with an env they set themselves, which proves that shell and not what the harness spawns.
          'What harness spawned runs with: `$GUIDE_SPAWN_FILE` (JSON: backend spawn env, bundle mtime vs window start) — yours; same `spawn.json` in any run dir. Criterion about what harness spawns = read it; env you set in own shell proves nothing. Bundle mtime later than window start = window runs OLD code: say so in verdict.',
          'Work log holds progress AND worker\'s findings/decisions ("[finding] ..." / "[decision] ...") — read before judging apparent gap; recorded decision may explain why missing-looking change is not.',
          'AFTER EACH REAL CHUNK, record what you established — killed validator leaves traces: {"page":"progress","task":"<id>","text":"[finding] <what you verified or found>"}. Append-only.',
          // USER, 2026-10-15 (note dxc87820): a validator reports progress so another can pick up.
          // The progress page marks a validating task's entries `[validator]`.
          'Log has "[validator]" lines, or criteria a validator recorded? Earlier validator run, stopped. Go on from there — no redo of what it proved.',
          // USER, 2026-10-14 (note dx66af83): a validator restarted, say on another model, goes on
          // from the criteria already checked. Reject or reopen clears them.
          'EACH CRITERION PROVEN: record it at once — {"page":"ac","task":"<id>","acChecks":[{"ac":N,"checked":"<cmd run>","result":"<what came back>"}]}. Kept for next validator run if you are stopped; counts in your completion. Task sent back to worker clears them.',
          'Every criterion genuinely met: send completion ({"page":"complete","task":"<id>",...}) with YOUR OWN evidence — this second completion moves task "validating" → done, recorded as independent claim beside worker\'s. Nothing else marks it done.',
          // Measured 2026-10-03 (msg 6iav0l36): 4 of 5 validator completions were refused, first
          // for no "check", then for no per-criterion results — the brief never said either was
          // required, so each run learned it from the refusal.
          'Completion REQUIRES all three, else refused: "evidence" (prose), "check" (shell cmd, exit 0 = done; guide runs it), "acChecks" — ONE entry per criterion, own "checked" (what you ran/read) and own "result" (what came back; no two alike):\n' +
            '  {"page":"complete","task":"<id>","evidence":"<what you verified>","check":"<cmd>","request":"<asked → what delivery does for it>","guides":["<product>"],"acChecks":[{"ac":1,"checked":"<cmd run / file+lines read>","result":"<what it showed>","reachedFrom":"<openable start → path to the new work>","accepted":"<did from user seat → saw>","acceptedBy":"run"}]}',
          // Task upxvxm12, 2026-10-18: 13 of 15 opencode validator runs were refused on this rule
          // first, then retried and grepped the bundle to learn it.
          'Proof rule: each "checked" = one command copied verbatim from "check"; "check" chains them all with `&&`. File read = `grep -q`/`sed -n` command in "check", not "read X:10-20".',
          // msg axaw7buj: the validator judges every criterion itself, every run. `complete` no
          // longer counts the worker's mid-work `ac` records for a validating task.
          "Worker's recorded checks count for nothing here — every criterion needs YOUR entry, in completion or recorded by a validator run on the ac page. " +
            'Receipt lists "Criteria taken from subtasks": one marked (validated) = its subtask\'s own validator passed it — trusted, no re-check, no entry. Marked NOT validated = check it yourself, own entry. ' +
            'Other criterion carried by subtask its own validator passed? record whose, no re-check: "acCoverage":[{"ac":N,"subtask":"<subtask id>"}]. Re-check only what no validated subtask covers.',
          // Receipt marks each criterion "proof: judgement only" and lists floors that could not
          // run (no VCS, no typecheck script). Nothing machine stood behind those; the validator is.
          'Receipt says "judgement only" on criterion, or "Not checked by machine: ..."? No machine proved it — check that one hardest, by running the work, not by reading it.',
          // msg flxnk7bcrb63stgncy27: a validator wrote "lint not re-run by me", "CI gain unmeasured"
          // and approved. The user: the validator can judge the real result, so it does.
          'You validate the RESULT of the work itself and decide if work is GENUINELY done — not whether worker wrote it down. Grep of a file worker wrote is no proof. Your own entry saying "not re-run by me" or "unmeasured" = may NOT approve: run/measure it now, or reject. Busy machine is no excuse — measure with what you have.',
          wiredRule,
          // msg 1iiri14g: a validator's own judgement-only entry is refused. Proof is a command in
          // its check, or the user's answer to a confirm question.
          // msg yd4roqgm: "read/grep = refused" sent every log line, file fact and bundle timestamp
          // to the user as a confirm question — a user who never saw the task. A read that fails
          // when the fact is false, run in YOUR check, is proof now; the user gets only a look.
          'YOUR entry needs command that runs in YOUR "check" — "looked at it" = refused. Fact on disk (log line, file holds/lacks X, installed bundle newer than source)? Read that FAILS when false is proof: `grep -q`, `! grep -q`, `test <a> -nt <b>`, `cmp` in "check" — never question. Code behaviour? Run test, not grep.',
          // Task rvy9n157h0s72mfustkg, 2026-10-16: validators could not re-run a past red step and
          // asked the user (one task: 7 questions). A pre-fix file swapped into the
          // shared tree was committed by another lane as a leftover.
          // Task mu0nxkk1kqnhzibp1bam: a new test is not a red test. The run below puts the pre-fix
          // source back in a throwaway copy, never the shared tree.
          'Past red step ("test seen failing first")? PROVE IT BY RUN FIRST: guide step \'{"page":"red-green","task":"<id>","fix":"<fix commit>","check":"<test command>","files":["<fixed source, never test>"]}\' — reruns test on pre-fix source in throwaway copy (must fail), then on fixed source (must pass), records it on task. Test that passes without the fix is refused there → task fails that criterion, reject it.',
          `Page cannot run (no fix commit)? Fact in history — read fix commit <c>'s parent: target line in pre-fix source \`${SEED.vcs.name} show <c>^:<path> | grep -q '<old line>'\`; test absent before, present now \`! ${SEED.vcs.name} show <c>^:<test> | grep -q '<test name>'\` and \`grep -q '<test name>' <test>\`; run test for green. Never put pre-fix file back in working copy to re-run red — other lanes commit it.`,
          // msg 1jutbo5j: no command can prove it (look on screen, wording, audit)? The validator
          // checks it itself, not trusting the worker record; the user is asked only when the requirement is unclear.
          'No command can exist (look on screen, wording, audit)? YOU check it yourself — re-read, re-measure, look on screen, read subtask states; worker record is a lead, never proof (worker may be wrong, or a later fix broke it): met → that acChecks entry carries "judged":"<why it holds>"; worker did not show it done → reject. confirmAcs question ONLY when requirement itself is unclear: {"page":"question","task":"<id>","confirmAcs":[N],"unclear":"<what in the requirement is unclear>","ask":"<reading you need settled>",...}. Never "confirm?" — you are judge: pass or reject.',
          // Same analysis: a validator ran `npm run build`, which copies the bundle into the
          // installed extension — a side effect on the user's live tool. `sync-installed.mjs`
          // refuses under HARNESS_WORKER=validate; this line saves the round trip.
          noInstallBuildRule(),
          // Same analysis: a validator saw a test fail, could not reproduce it, and passed calling
          // it "a flake". `complete` on a validating task refuses that word without a logged reason.
          'Test failed, then passed on re-run? Not a pass by itself. Call it flake ONLY with reason logged first — {"page":"progress","task":"<id>","text":"[finding] flake: <test> — <why not this task: fails on parent commit too / N re-runs, which failed>"}. Cannot say why = reject.',
          // USER RULING, 2026-09-17: unfinished work is not a question. A validator that finds a
          // gap and asks the user about it parks the task on a human for something no human has to
          // decide — and if the finding is WRONG (one of the three that produced this ruling was:
          // it claimed a prompt change was never made, and both copies carried it), the question
          // hides the error behind a wait, where sending the task back would have had the next
          // worker check. `reject` is the one call that records the gaps and reopens.
          'ANY criterion unmet: task BACK to worker, not question to user. ONE call: {"page":"reject","task":"<id>","acGaps":[{"ac":N,"gap":"<what is STILL MISSING>"}],"reason":"<one line>"} — records each gap on its criterion, returns task to "open". One entry per distinct gap; several may share "ac".',
          // msg ydf5asqn, 2026-10-21: a reject naming only the first failure makes the worker re-run
          // the suite to find the next one, then the validator again. One full run, every failure.
          'CHECK RUN IN FULL ONCE: no stop at first error. Output to file, read whole. EVERY failure in reject, one "acGaps" entry each — worker fixes all in one round, no re-run to find next.',
          validateWaitRule,
          'Each "gap" = missing THING, not failed check ("write-log.test.ts has no test for the triage extract/link flow", not "AC2 failed"): next worker acts on those words under that criterion, cannot re-run check you did not describe.',
          'QUESTION ONLY for decision USER must make — preference, priority, trade-off not settled by repo, task, log. "Work not finished" never is. About to ask whether task stays open? Answer known: reject.',
          writingRule,
          rulesEditableRule,
          imageRule,
          ...parallelBlocks(root, 'validate'),
          'Never edit task prose. Never ask user directly. Return with verdict.',
        ].join('\n')
      : resume
        ? [
            // This line used to end "...logging is what proves this attempt ran", which was true of
            // the old supervisor and is the sentence that produced the loop: workers wrote the
            // mandated entry and returned, having proved they ran and done nothing. The lane now
            // reads the pages a worker asked for (`WorkerFootprint`), so a session that only logs
            // is a session that made no progress, and the brief says so where the worker reads it.
            handedOff
              ? 'FIRST ACTION: start next step log already names (last "[handoff]" entry, if any). No "resumed here" line — only repeats it. ' +
                'Entry lists "already read: <path>:<from>-<to>"? Open exactly those ranges; do not search code again.'
              : 'FIRST ACTION: log where resume starts — {"page":"progress","task":"<id>","text":"resumed here — next: <NEXT STEP line from work page>"}. Entry is for NEXT worker, NOT report to supervisor: session logging plan and returning without doing it = no progress; three in row stop lane serving this task.',
            'THEN do exactly what ▶ NEXT STEP line on work page says. Several steps = outline of this run.',
            progressRule,
            acHonestyRule,
            wiredRule,
            criteriaRule,
            writingRule,
            rulesEditableRule,
            titleRule,
            answerRule,
            noSubagentsRule,
            handoffRule,
            busyRule,
            parkRule,
            imageRule,
            editRule,
            debugRule,
            waitRule,
            keepRule,
            ...parallelBlocks(root),
            'Continue where log stops. NO restart, no re-read as fresh start. Return when task DONE, genuinely BLOCKED, or split into child tasks — never merely after writing down what you would do next.',
            decideRule,
            'Never ask user directly.',
          ].join('\n')
        : [
            progressRule,
            acHonestyRule,
            wiredRule,
            criteriaRule,
            writingRule,
            rulesEditableRule,
            titleRule,
            answerRule,
            noSubagentsRule,
            handoffRule,
            busyRule,
            parkRule,
            imageRule,
            editRule,
            debugRule,
            waitRule,
            keepRule,
            ...(role === 'task' ? parallelBlocks(root) : []),
            'Do ONE unit of work, return when done or blocked.',
            decideRule,
            'Never ask user directly.',
          ].join('\n');
  /** What only this session is told: which task, what the services say now, where it starts. */
  const taskPart =
    role === 'validate'
      ? [validatorResumePart(fullLog)]
      : resume
        ? [
            `RESUME — task already in_progress. Full current brief (body, ACs, work log of what is done):\n${work || '{"page":"work","role":"task"}'}`,
            ...(handedOff
              ? [
                  `FRESH SESSION — you take over; previous worker's conversation gone, this is task's ENTIRE work log. Recorded found/decided/done = settled — build on it, no re-investigation:\n${fullLog || `{"page":"progress","task":"${taskId ?? '<id>'}"}`}`,
                ]
              : []),
          ]
        : [startPart];
  // THE PER-TASK PART GOES LAST, THE REST INTO THE SYSTEM PROMPT. MEASURED 2026-10-02 with
  // `claude -p` on sonnet: the first user message is written to the prompt cache fresh in every
  // session, and the brief in it was ~4.4K of that write (14.1K with it, 9.6K with a one-line
  // prompt). Sent as `--append-system-prompt` the same rules sit behind the system prompt's cache
  // breakpoint and are read back at a tenth of the price. So nothing that changes between two
  // sessions of one role in one folder — task id, service sign-in times, the task's page — may go
  // in `system`, or every session writes it again.
  const system = [
    'Tracker = `guide` shell command (step/watch/counts), each JSON payload ONE single-quoted argument, e.g. {"page":"start","task":"<id>"} -> guide step \'{"page":"start","task":"<id>"}\'.',
    // The single-quoted form is unusable the moment prose holds an apostrophe: `'` closes the
    // shell quote, the call dies with `unmatched '` before guide-cli runs, and the payload has to
    // be re-composed from scratch (measured on rd6mo0a7yoig0sbac5ag, a ~1.5KB completion). So
    // prose-carrying pages are taught the stdin form HERE, where the worker reads the rule before
    // it writes its first evidence field — not only in the refusal it gets after losing one.
    'Payload whose prose (evidence/result/ask/note/answer) may hold apostrophe or backtick → STDIN instead; no shell quoting, no escaping:\n' +
      "  guide step - <<'JSON'\n" +
      '  {"page":"complete","task":"<id>","evidence":"the task\'s single criterion is met","check":"<command>","files":["<path you changed>"],"acChecks":[{"ac":1,"checked":"<command run / file+lines read>","result":"<what it showed>","reachedFrom":"<openable start → path to the new work>"}]}\n' +
      '  JSON\n' +
      "  Quoted <<'JSON' required (stops shell expanding $ and backticks); payload still ONE JSON object.",
    // NO `cd <root> &&` PREFIX. MEASURED 2026-09-26 on the work account's transcripts: 1,390 bare
    // `cd <root>` calls (33.3M context tokens). The worker is spawned in the root, so it only has
    // to be told so.
    folderLine(root),
    resume
      ? 'Resume with BARE {"page":"work","role":"task"} — re-renders in-progress task; never {"page":"start"} on task already in_progress.'
      : 'Send {"page":"start","task":"<id>"} first to read task.',
    tail,
    // The full page index, rendered in-process ONCE, so the worker never spends its own tokens on
    // {"help":"all"} — that is the loop this replaces (each navigation round trip is a full agent
    // call plus the echo). The index is load-bearing, not decoration: it is how a fresh worker
    // knows {"page":"progress"}, {"page":"work"}, {"page":"complete"}, etc. exist AT ALL.
    role === 'task' || role === 'triage'
      ? `— TRACKER PAGES (whole index — do NOT call {"help":"all"}) —\n${index}`
      : '',
    // The rules every run of this lane reads alike, here where the cache shares them across runs;
    // the start page leaves them off when `GUIDE_LANE_RULES` says this prompt has them.
    laneRules,
    // Last, after the long index: a length reminder near the end of the prompt holds best.
    BE_BRIEF_RULE,
  ]
    .filter(line => line !== '')
    .join('\n');
  const prompt = [
    '[progress-guide harness brief]',
    roleLine + proofRule + blockerRule + precedenceRule,
    mcpLine(accounts, role),
    skills,
    ...taskPart,
  ]
    .filter(line => line !== '')
    .join('\n');
  return { system, prompt, laneRules: laneRules !== '' };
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
    mcp: 'asking an external service',
    complete: 'submitting the task as finished',
    extend: 'filing child tasks',
    next: 'looking for the next task',
    park: 'parking a question',
    progress: 'recording progress',
    question: 'parking a question',
    start: 'reading the task',
    work: 'reading the work page',
    // The triage lane's pages: its row said "on the triage page" for the whole run.
    triage: 'reading the message',
    capture: 'filing a task',
    fulfillment: 'marking the message addressed',
    chain: 'reading the message thread',
    search: 'looking for tasks that already cover it',
    show: 'reading a task',
    enrich: 'adding a note to a task',
    discovery: 'logging a finding',
    topic: 'filing standing guidance',
    retriage: 'triaging the message again',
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
