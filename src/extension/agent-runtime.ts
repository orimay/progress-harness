/**
 * Agent-subprocess worker transport. Gets rid of the direct-LLM turn loop for production workers:
 * each worker is ONE subprocess running the official engine on this machine —
 *   - `claude -p --profile <P> --model <M>`          (Claude Code CLI; your signed-in subscription)
 *   - `opencode run --model <M>`                     (installed opencode CLI; its own auth)
 * which is the sanctioned way to use a Claude subscription (and the opencode way to use yours).
 * The agent reaches the vendored tracker through a `guide` PATH shim that executes
 * `dist/guide-cli.cjs`; every `guide step` call is tee'd to a log so the parent gate can read the
 * worker's last step page (and the task it started), exactly like the old subprocess harnesses.
 *
 * No secrets are handled here: the subprocess brings its own session/auth.
 */
import { type ChildProcess, spawn } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { EffortLevel, Profile } from '../shared/protocol.ts';
import { resolveExecutable } from './exec.ts';
import { claimWorker, releaseWorker } from './worker-registry.ts';

export interface WorkerBrief {
  role: 'task' | 'triage' | 'validate';
  model: string;
  profile: Profile;
  /** Effort level passed to the CLI (claude `--effort <level>`, opencode `--variant
   *  <level>`); unset = the CLI's own default. */
  effort?: EffortLevel;
  brief: string;
  guideCliBin: string;
  nodeBin: string;
  projectRoot: string;
  /** The task (or message) this worker is being spawned for — recorded in the worker registry so
   *  a later host can tell which task a dead worker was holding. See `worker-registry.ts`. */
  subject?: string;
  /** How long a worker may stay SILENT — no `guide step` call, no output — before it is stopped.
   *  It is NOT a run limit: a worker that keeps working keeps running, however long that takes,
   *  because everything it has not logged dies with it when it is cut off. */
  idleMs: number;
  onChunk?: (chunk: string) => void;
  /**
   * Called as the worker WORKS, once per `guide step` call it makes — the only account of what a
   * running worker is doing that comes from the worker itself. Everything else the board knows
   * about a live run is the host's own guesswork ("spawned it", "the process is alive"), which is
   * how two lanes could read as "working" for 25 minutes with nothing to show. Each step call is
   * the worker naming the page it just used, so the board can say "it is on `progress` for abc123"
   * and, when the stream goes quiet, say THAT instead.
   */
  onStep?: (step: StepObservation) => void;
}

/** One `guide step` call, as the tee'd step log records it. */
export interface StepObservation {
  /** The page the worker asked for (`start`, `work`, `progress`, `complete`, …). */
  page?: string;
  /** The task the call named, when it named one. */
  task?: string;
  /** When the host SAW it — the shim appends after the call returns, so this trails by the call. */
  at: string;
}

/** How often the step log is re-read while a worker runs. Cheap: a small append-only file. */
const STEP_POLL_MS = 2_000;

/** How often the silence watchdog looks; the window itself is `WorkerBrief.idleMs`. */
const IDLE_CHECK_MS = 5_000;

export interface WorkerOutcome {
  /** Last `guide step` stdout the worker produced (its Step gateway page). */
  stepOut: string;
  /** Short task id captured from the worker's `{"page":"start",...}` call, for the validator. */
  workedTaskId?: string;
  /** What the session actually did, from the pages it asked for — see `WorkerFootprint`. */
  footprint: WorkerFootprint;
  code: null | number;
  canceled: boolean;
  durationMs: number;
  log: string[];
}

/** Spawn one worker subprocess with a fresh shim dir; resolves when it exits or times out. */
export function planWorker(brief: WorkerBrief): () => Promise<WorkerOutcome> {
  const dir = mkdtempSync(join(tmpdir(), 'ph-worker-'));
  const binDir = join(dir, 'bin');
  const stepLog = join(dir, 'steps.log');
  mkdirSync(binDir, { recursive: true });

  // `guide` shim: exec the standalone tracker CLI, tee raw step output to the step log so the
  // parent gate can read the worker's final step page after the subprocess exits.
  const shim = join(binDir, 'guide');
  writeFileSync(
    shim,
    [
      '#!/bin/sh',
      'if [ "$1" = "step" ]; then',
      '  out="$("$GUIDE_NODE_BIN" "$GUIDE_CLI_BIN" "$@" 2>&1)"; code=$?',
      '  printf \'# req %s\\n\' "$2" | base64 >> "$GUIDE_STEP_LOG"',
      '  printf "%s\\n" "$out" >> "$GUIDE_STEP_LOG"',
      "  printf '%s\\n' '--end--' >> \"$GUIDE_STEP_LOG\"",
      '  printf "%s\\n" "$out"',
      '  exit $code',
      'fi',
      'exec "$GUIDE_NODE_BIN" "$GUIDE_CLI_BIN" "$@"',
    ].join('\n'),
  );
  chmodSync(shim, 0o755);

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    GUIDE_CLI_BIN: brief.guideCliBin,
    GUIDE_NODE_BIN: brief.nodeBin,
    GUIDE_PROJECT_ROOT: brief.projectRoot,
    GUIDE_DB_DIR: brief.projectRoot,
    GUIDE_STEP_LOG: stepLog,
    HARNESS_WORKER: brief.role,
  };

  const { cmd, args } = workerCommand(brief);

  return () =>
    new Promise<WorkerOutcome>(resolve => {
      const started = Date.now();
      const log: string[] = [];
      let stdoutBuf = '';
      let child: ChildProcess | null = null;
      // Liveness, not a stopwatch. A wall-clock limit stops the productive runs — the ones deep
      // enough in a task to be slow — and everything the worker has not written down goes with it.
      // So the only thing that ends a run early is SILENCE: no `guide step` call and no output for
      // `idleMs`, which is a worker that is wedged rather than working.
      // SIGTERM the worker's whole GROUP, so the tools it spawned go with it rather than outliving
      // it. SIGTERM, not SIGKILL — a worker cut off mid-write is how half-applied tracker writes
      // happen (see `dedupeById` in db/tasks.ts); one that ignores it is reaped at the next
      // activation instead.
      let lastBeat = Date.now();
      let silenced = false;
      const timer = setInterval(() => {
        if (Date.now() - lastBeat < brief.idleMs) return;
        if (!child?.pid) return;
        silenced = true;
        log.push(`no step call or output for ${Math.round(brief.idleMs / 1000)}s — stopping worker`);
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      }, IDLE_CHECK_MS);
      // What the worker says it is doing, while it does it: the shim appends one block per `guide
      // step` call, and this reads the ones that appeared since the last tick. It runs whether or
      // not anyone is listening, because a step call is also this run's heartbeat.
      let consumed = 0;
      const stepTimer = setInterval(() => {
        const next = drainStepLog(stepLog, consumed, brief.onStep ?? (() => undefined));
        if (next !== consumed) lastBeat = Date.now();
        consumed = next;
      }, STEP_POLL_MS);
      let settled = false;
      const finish = (patch: Partial<WorkerOutcome>) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        clearInterval(stepTimer);
        // The last calls a worker makes are its most telling (`complete`, or a `question` it
        // parked), and they land between the final tick and the exit — so drain once more before
        // the shim dir is removed.
        drainStepLog(stepLog, consumed, brief.onStep ?? (() => undefined));
        if (child?.pid) releaseWorker(child.pid);
        const { stepOut, workedTaskId, footprint } = readStepLog(stepLog);
        cleanup(dir);
        resolve({
          stepOut,
          workedTaskId,
          footprint,
          code: patch.code ?? null,
          canceled: patch.canceled ?? false,
          durationMs: Date.now() - started,
          log,
        });
      };

      try {
        // `detached` makes the worker its own process-group leader, which is the only way to
        // terminate the tools it spawns along with it — see `worker-registry.ts`. It is NOT
        // unref'd: this parent stays attached to its stdio and awaits its exit exactly as before.
        child = spawn(cmd, args, {
          cwd: brief.projectRoot,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        });
      } catch (err) {
        log.push(`spawn failed: ${err instanceof Error ? err.message : String(err)}`);
        finish({ code: null, canceled: true });
        return;
      }

      // Claimed the moment it exists, released the moment it exits: between those two points this
      // pid is on disk under this host's token, so a host that replaces this one can shut it down.
      if (child.pid)
        claimWorker({ pid: child.pid, role: brief.role, command: cmd, subject: brief.subject });

      child.stdin?.end(brief.brief + '\n');
      child.stdout?.on('data', (d: Buffer) => {
        const s = d.toString();
        lastBeat = Date.now();
        stdoutBuf += s;
        if (stdoutBuf.length > 200_000) stdoutBuf = stdoutBuf.slice(-200_000);
        brief.onChunk?.(s);
      });
      child.stderr?.on('data', (d: Buffer) => {
        const s = d.toString();
        lastBeat = Date.now();
        log.push('stderr: ' + s.split('\n').slice(0, 4).join('\n'));
      });
      child.on('error', err => {
        log.push(`worker error: ${err.message}`);
        finish({ code: null, canceled: true });
      });
      child.on('close', code => {
        // A worker we stopped for silence exits like any other; `silenced` is the only thing that
        // tells this exit apart from a worker that finished and said so.
        finish({ code, canceled: silenced });
      });
    });
}

/** The exact command line one worker runs as. Exported so the assembled argv can be inspected
 *  (and asserted on) rather than re-derived by a copy of this function. */
export function workerCommand(brief: WorkerBrief): { cmd: string; args: string[] } {
  if (brief.profile.backend === 'opencode') {
    const base = resolveExecutable('opencode') ?? process.env.OPENCODE_BIN ?? null;
    const args = ['run', '--model', brief.model];
    // opencode's name for an effort level is a model `variant` ("provider-specific reasoning
    // effort"), so the same per-stage setting rides that flag there.
    if (brief.effort) args.push('--variant', brief.effort);
    return { cmd: base ?? 'opencode', args };
  }
  const args = ['-p'];
  if (brief.profile.claudeProfile) args.push('--profile', brief.profile.claudeProfile);
  args.push('--model', brief.model);
  if (brief.effort) args.push('--effort', brief.effort);
  // --max-turns is the second ceiling on the same run, and it has to leave the same headroom as
  // the subprocess timeout (see DEFAULT_WORKER_TIMEOUT_MS in harness.ts): a task worker spends
  // turns reading the tracker, the code and its checks long before it writes anything, so 40 cut
  // real work off mid-flight just as the 3-minute wall did.
  // --exclude-dynamic-system-prompt-sections keeps the system prompt byte-identical across
  // workers so Anthropic's prefix cache hits on it every turn. Per-machine bits (cwd/env/git)
  // move to the first user message instead. Only applies with the DEFAULT system prompt — so
  // never add --system-prompt/--append-system-prompt to this command line, or the caching
  // benefit (and the flag) silently stop applying.
  args.push(
    '--dangerously-skip-permissions',
    '--output-format',
    'text',
    '--max-turns',
    '200',
    '--exclude-dynamic-system-prompt-sections',
  );
  return { cmd: 'claude', args };
}

/** One tee'd `guide step` call: what was asked for, and what the tracker printed back. */
export interface StepBlock {
  page?: string;
  task?: string;
  body: string;
}

/** Split the tee'd step log into the calls it recorded, newest last. */
export function parseStepBlocks(raw: string): StepBlock[] {
  return raw.split('--end--\n').filter(Boolean).map(parseStepBlock);
}

function parseStepBlock(block: string): StepBlock {
  let body = block;
  const reqMatch = /^# req\s+([A-Za-z0-9+/=]+)$/m.exec(body);
  let page: string | undefined;
  let task: string | undefined;
  if (reqMatch) {
    try {
      const req = JSON.parse(Buffer.from(reqMatch[1], 'base64').toString('utf8')) as {
        page?: string;
        task?: string;
      };
      page = req.page;
      task = req.task;
    } catch {
      /* not a JSON payload */
    }
    body = body.replace(reqMatch[0], '').trimStart();
  }
  return { page, task, body: body.trim() };
}

/**
 * WHAT A WORKER ACTUALLY DID — the one answer every lane needs, read from the only record of it.
 *
 * The lanes used to each reconstruct this from a different side channel: the task lane diffed the
 * task row, the handover asked "did it call `start`?", the validate lane trusted a queue snapshot.
 * Three inferences, three bugs, all shipped green — and all of them guessing at something the
 * worker had already written down. Every `guide step` call goes through the shim, which tees the
 * request to the step log, so the pages a worker asked for ARE its record of the session.
 *
 * - `ended`     — it called `complete` or `question`: the unit of work is over, finished or parked.
 *                 This is the ONLY footprint that means the task is ready for a validator.
 * - `changed`   — it called a page that writes something else (revise, split, chain, capture, …).
 *                 It did real work and stopped mid-task; the next dispatch continues that work.
 * - `logged`    — `progress` (or `note`) and nothing more. A resumed worker writes its "next: …"
 *                 line BEFORE doing the thing, so this is a plan, not a result. This is the shape
 *                 that looped on task:tmmhvmhc5ply524j9wp2 — 30 workers, 45 minutes, one log line
 *                 each and the task exactly where it started.
 * - `read`      — it only looked (start, work, show, search, …).
 * - `silent`    — it never reached the tracker at all.
 *
 * Only `ended` and `changed` are work. The rest are a worker that came back with nothing, which is
 * what the anti-spin cap in `task-supervisor.ts` exists to count.
 */
export type WorkerFootprint = 'ended' | 'changed' | 'logged' | 'read' | 'silent';

/** Pages that END a worker's unit of work: done, or parked on a decision only a human can make. */
const ENDING_PAGES = new Set(['complete', 'question']);

/** Pages that only WRITE DOWN what the worker intends or noticed — never the work itself. */
const LOGGING_PAGES = new Set(['progress', 'note']);

/**
 * Pages that only LOOK. Anything not listed here and not logging is treated as a write, so a page
 * added to the tracker later reads as work rather than as a spin: the cost of being wrong that way
 * is a task served one extra time, and the cost of being wrong the other way is the 45-minute loop.
 */
const READING_PAGES = new Set([
  'start',
  'work',
  'next',
  'show',
  'search',
  'state',
  'context',
  'discovery',
  'thoughts',
  'writes',
  'entry',
  'expiring',
]);

/** Classify one session's step calls. See `WorkerFootprint`. */
export function footprintOf(blocks: StepBlock[]): WorkerFootprint {
  let seen = false;
  let logged = false;
  let changed = false;
  for (const block of blocks) {
    if (!block.page) continue;
    seen = true;
    if (ENDING_PAGES.has(block.page)) return 'ended';
    if (LOGGING_PAGES.has(block.page)) logged = true;
    else if (!READING_PAGES.has(block.page)) changed = true;
  }
  if (!seen) return 'silent';
  if (changed) return 'changed';
  return logged ? 'logged' : 'read';
}

/** Parse the tee'd step log for the worker's final step page, the task it started, and what it did. */
export function readStepLog(stepLog: string): {
  stepOut: string;
  workedTaskId?: string;
  footprint: WorkerFootprint;
} {
  if (!existsSync(stepLog)) return { stepOut: '', footprint: 'silent' };
  let stepOut = '';
  let workedTaskId: string | undefined;
  const blocks = parseStepBlocks(readFileSync(stepLog, 'utf8'));
  for (const block of blocks) {
    if (block.page === 'start' && block.task) workedTaskId = block.task;
    if (block.body) stepOut = block.body;
  }
  return { stepOut, workedTaskId, footprint: footprintOf(blocks) };
}

/**
 * Report every NEW step call in the log since the last read. Returns the new count of consumed
 * blocks, so the caller carries the cursor and this stays a pure read of an append-only file.
 */
export function drainStepLog(
  stepLog: string,
  consumed: number,
  report: (step: StepObservation) => void,
): number {
  let blocks: StepBlock[];
  try {
    if (!existsSync(stepLog)) return consumed;
    blocks = parseStepBlocks(readFileSync(stepLog, 'utf8'));
  } catch {
    // The shim appends while we read. A torn read is not worth a thrown error in a poll timer —
    // the next tick sees the same blocks plus whatever landed since.
    return consumed;
  }
  const at = new Date().toISOString();
  for (const block of blocks.slice(consumed)) report({ page: block.page, task: block.task, at });
  return blocks.length;
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}
