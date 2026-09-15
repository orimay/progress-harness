import type { Channel } from '../engine/messages.ts';
import type { EffortLevel, Profile, WorkerRole } from '../shared/protocol.ts';
import { VSCODE_CAPABILITY, type Capability } from '../engine/capability.ts';
import { normalizeCounts, type GuideCounts } from '../engine/core.ts';
import { onStop, type StopInput } from '../engine/engine.ts';
import { planWorker } from './agent-runtime.ts';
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

/** Live progress callback the extension host uses to push snapshots to the webview. */
export type WorkerReporter = (update: WorkerUpdate) => void;

export interface WorkerUpdate {
  agent: string;
  state: 'starting' | 'working' | 'waiting' | 'returned' | 'failed';
  message: string;
  lane?: WorkerRole;
}

/** Which profile + model (and effort) runs a given kind of work (null = lane disabled / unconfigured). */
export interface WorkerAssignment {
  role: WorkerRole;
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
  /** Per-worker subprocess ceiling. Default 3 minutes. */
  workerTimeoutMs?: number;
  onUpdate?: WorkerReporter;
}

export interface WorkerResult {
  lastStepOut: string;
  workedTaskId?: string;
  canceled: boolean;
}

/** Read fresh counts; null when the tracker is unreachable or unparseable. */
async function readCounts(): Promise<{ counts: GuideCounts | null; exit: number; output: string }> {
  try {
    const out = await runGuide(['counts', '--json']);
    return { counts: normalizeCounts(JSON.parse(out)), exit: 0, output: out };
  } catch (err) {
    const e = err as { code?: number; output?: string; message?: string };
    return { counts: null, exit: e.code ?? 2, output: e.output ?? e.message ?? '' };
  }
}

/** Read the tracker's "next" page so the first worker gets a real starting brief. */
async function readNext(): Promise<string> {
  try {
    return await runGuide(['step', JSON.stringify({ page: 'next', probe: true })], {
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
  let repeatWait = false;

  for (let gateCount = 0; gateCount < HARD_GATE_BOUND; gateCount++) {
    const { counts, exit, output } = await readCounts();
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
      repeatWait = true;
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

      // Independent validation pass against the task the worker just finished.
      const validate = ctx.assignments.validate;
      if (role === 'task' && workerRes.workedTaskId && validate) {
        const v = await runWorker(ctx, validate, {
          role: 'validate',
          taskId: workerRes.workedTaskId,
        });
        if (v.lastStepOut) stepOut = v.lastStepOut;
      }

      continues = res.nextContinues;
      repeatWait = false;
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
}

/** Run ONE worker to completion: a `claude -p` / `opencode run` subprocess doing one unit of work. */
export async function runWorker(
  ctx: HarnessContext,
  asg: WorkerAssignment,
  opts: RunWorkerOpts,
): Promise<WorkerResult> {
  const { role, taskId, messageId } = opts;
  ctx.onUpdate?.({
    agent: `worker-${taskId && role === 'validate' ? 'validate' : role}`,
    lane: role,
    state: 'starting',
    message: `spawning ${role} worker via ${asg.profile.backend} (${asg.model})${taskId ? ` on ${taskId}` : ''}`,
  });

  const brief = await briefText(ctx, role, taskId, messageId);
  const timeoutMs = ctx.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  const run = planWorker({
    role,
    model: asg.model,
    profile: asg.profile,
    effort: asg.effort,
    brief,
    guideCliBin: ctx.guideCliBin,
    nodeBin: ctx.nodeBin,
    projectRoot: ctx.projectRoot,
    timeoutMs,
  });

  ctx.onUpdate?.({
    agent: `worker-${role}`,
    lane: role,
    state: 'working',
    message: `${asg.profile.backend} worker running (${asg.model})`,
  });

  const out = await run();
  if (out.canceled) {
    ctx.onUpdate?.({
      agent: `worker-${role}`,
      lane: role,
      state: 'failed',
      message: `worker ${role} did not return before ${Math.round(timeoutMs / 1000)}s limit`,
    });
  } else {
    ctx.onUpdate?.({
      agent: `worker-${role}`,
      lane: role,
      state: 'returned',
      message: `worker ${role} done (${Math.round(out.durationMs / 1000)}s)`,
    });
  }
  return { lastStepOut: out.stepOut, workedTaskId: out.workedTaskId, canceled: out.canceled };
}

/** The standing brief any worker starts from. */
async function briefText(
  ctx: HarnessContext,
  role: WorkerRole,
  taskId?: string,
  messageId?: string,
): Promise<string> {
  const next = role === 'task' || role === 'triage' ? await readNext() : '';
  const roleLine =
    role === 'triage'
      ? `TRIAGE worker: turn ONE unprocessed message into tasks. Never execute tasks.${messageId ? ` You were spawned for ${messageId} — work that message only.` : ''} One message per wake, then return.`
      : role === 'validate'
        ? `VALIDATE worker: independently verify task ${taskId ?? '(see the dispatch page)'} was actually completed.`
        : `TASK worker: execute exactly ONE task${taskId ? ` (${taskId})` : ''}, then return.`;
  const tail =
    role === 'validate'
      ? [
          'Read the task with {"page":"start","task":"<id>"}. Verify its done-when ("verify") and every acceptance criterion against the REAL artifact (files, commands, logs). Do NOT trust the task worker.',
          'If every criterion is genuinely met: re-send the completion check ({"page":"complete","task":"<id>",...}) with evidence so the task stays done.',
          'If ANY criterion is not met: park an actionable review decision on the task with {"page":"question","task":"<id>","ask":"...","verify":"...","summary":"..."} naming exactly what is missing.',
          "Never edit the task's prose. Never ask the user directly. Return when you have a verdict.",
        ].join('\n')
      : [
          `Start from this page:\n${next}`,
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
    'Send {"page":"start","task":"<id>"} first to read the task.',
    tail,
  ].join('\n');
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
 * Per-worker subprocess ceiling. NOT a tuning knob — it is what makes the task lane livable.
 *
 * MEASURED 2026-09-15 (task kcuqddl50xvkwpxtawxa): at the old 180_000 this killed EVERY task
 * worker mid-work. Six consecutive harness task/validate sessions that day ran 118s, 148s, 172s,
 * 173s, 176s, 177s — all pinned against the 3-minute wall, none of them able to reach a
 * completion. The task therefore never left `open`, so the supervisor re-served the same row,
 * hit its back-to-back attempt cap and painted `held` — which is exactly the "I don't see task
 * workers doing anything" the user reported. A real task worker reads a tracker page, the code,
 * runs a check and commits: tens of minutes, not three.
 *
 * The ceiling still exists, because a hung subprocess must not own the lane forever — it is just
 * set where only a genuinely stuck worker can reach it.
 */
const DEFAULT_WORKER_TIMEOUT_MS = 1_800_000;
