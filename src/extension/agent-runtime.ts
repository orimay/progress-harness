/**
 * Agent-subprocess worker transport. Gets rid of the direct-LLM turn loop for production workers:
 * each worker is ONE subprocess running the official engine on this machine —
 *   - `claude -p --model <M>`                        (Claude Code CLI; your signed-in subscription,
 *                                                    or another account via CLAUDE_CONFIG_DIR)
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
import { disablePluginsArgs } from './plugins.ts';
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
  /** How long a worker may stay SILENT — no `guide step` call, no output — before the SUPERVISOR
   *  is asked what to do about it. It is not a deadline and nothing is stopped when it elapses:
   *  it is only how often a quiet worker gets looked at (see `onSilence`). */
  idleMs: number;
  /**
   * THE JUDGE. Called when the worker has been quiet for `idleMs`, with everything known about the
   * run, and its ruling decides whether the worker keeps going or is stopped.
   *
   * This replaces the unconditional kill that used to sit on that timer. A wall of silence is not
   * evidence of a wedge — a full test suite, a big build or a long read are all minutes of it — so
   * "silent for N seconds" now starts an investigation instead of ending a run.
   *
   * WITHOUT A HANDLER NOTHING IS STOPPED. The default is to keep waiting: a run cut off loses
   * everything it has not written down, and no host that declines to supervise should be able to
   * cause that. It is asked again every `idleMs` (or when its ruling says to look sooner).
   */
  onSilence?: (report: SilenceReport) => Promise<SilenceRuling> | SilenceRuling;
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

/** Everything known about a worker that has stopped talking — the case file the supervisor rules on. */
export interface SilenceReport {
  role: 'task' | 'triage' | 'validate';
  /** The task (or message) the worker was spawned for, as `WorkerBrief.subject`. */
  subject?: string;
  /** The worker's pid, which is also its process-GROUP id (workers are spawned `detached`). */
  pid: number;
  /** How long it has been since the last `guide step` call or byte of output. */
  quietMs: number;
  /** How long the worker has been running in total — a wedge at minute two reads differently. */
  runningMs: number;
  /** Every `guide step` call it made, oldest first. Empty = it never reached the tracker at all. */
  steps: StepObservation[];
  /** The tail of its stdout — what it was saying just before it went quiet. */
  stdoutTail: string;
  /** The host's own log for this run (spawn errors, stderr lines, earlier rulings). */
  log: string[];
  /** Which CLI is running, so the supervisor can find the transcript THAT one writes — the two
   *  keep them in entirely different places (see `transcriptHints`). */
  backend: Profile['backend'];
  /** The directory the worker is working in: where the judge reads, and half of what locates the
   *  transcript. */
  cwd: string;
}

/** What the supervisor decides to do with a silent worker. `stop` is the only thing that ends a run. */
export type SilenceRuling =
  | {
      action: 'stop';
      reason: string;
      /** True when the task should go back to the pool rather than stay in progress. The stop
       *  itself does not release anything — the host does, once the process is actually gone. */
      release?: boolean;
    }
  | {
      action: 'wait';
      /** One sentence for the log and the board. */
      reason: string;
      /** Look again after this long instead of after another `idleMs`. */
      recheckMs?: number;
    };

/** How often the step log is re-read while a worker runs. Cheap: a small append-only file. */
const STEP_POLL_MS = 2_000;

/** How often the silence watchdog looks; the window itself is `WorkerBrief.idleMs`. */
const IDLE_CHECK_MS = 5_000;

/** Bounds on a ruling's `recheckMs`, so one bad number cannot turn the supervisor into a spinner
 *  (or into something that never looks again). */
const MIN_RECHECK_MS = 60_000;
const MAX_RECHECK_MS = 1_800_000;

/** How much of the worker's stdout the supervisor is handed. Enough to read what it was doing. */
const STDOUT_TAIL = 8_000;

export interface WorkerOutcome {
  /** Last `guide step` stdout the worker produced (its Step gateway page). */
  stepOut: string;
  /** Short task id captured from the worker's `{"page":"start",...}` call, for the validator. */
  workedTaskId?: string;
  /** What the session actually did, from the pages it asked for — see `WorkerFootprint`. */
  footprint: WorkerFootprint;
  /** Every `guide step` call it made, oldest first — the account of the run in its own words. Kept
   *  after the exit because a run that came back with NOTHING is judged on it (`ruleOnExit`), the
   *  same way a run that went quiet is judged on the live copy of this list. */
  steps: StepObservation[];
  /** The tail of its stdout, for the same judge. */
  stdoutTail: string;
  code: null | number;
  canceled: boolean;
  /** Set when the SUPERVISOR ended this run: its sentence, and whether the task goes back to the
   *  pool. Absent on every other exit, including a worker that returned on its own. */
  stopped?: { reason: string; release: boolean };
  durationMs: number;
  log: string[];
}

/** Spawn one worker subprocess with a fresh shim dir; resolves when it exits or times out. */
export function planWorker(brief: WorkerBrief): () => Promise<WorkerOutcome> {
  const dir = mkdtempSync(join(tmpdir(), 'ph-worker-'));
  const binDir = join(dir, 'bin');
  const stepLog = join(dir, 'steps.log');
  mkdirSync(binDir, { recursive: true });

  // `guide` shim: exec the standalone tracker CLI. It does NOT tee any more — the CLI writes its
  // own step log (`withStepLog`, tracker/step-log.ts) whenever `GUIDE_STEP_LOG` is set, so the
  // record survives the workers that never touch this shim. MEASURED 2026-09-17: a worker ran
  // `vpx bun packages/guide-cli/src/index.ts step …` for its whole 60-minute run, this shim was
  // never invoked, no step log was ever created, and the harness judged the run as wedged while it
  // was writing progress lines.
  const shim = join(binDir, 'guide');
  writeFileSync(shim, ['#!/bin/sh', 'exec "$GUIDE_NODE_BIN" "$GUIDE_CLI_BIN" "$@"'].join('\n'));
  chmodSync(shim, 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    GUIDE_CLI_BIN: brief.guideCliBin,
    GUIDE_NODE_BIN: brief.nodeBin,
    GUIDE_PROJECT_ROOT: brief.projectRoot,
    GUIDE_DB_DIR: brief.projectRoot,
    GUIDE_STEP_LOG: stepLog,
    HARNESS_WORKER: brief.role,
  };

  // WHICH CLAUDE ACCOUNT, and only from the profile. The host's own CLAUDE_CONFIG_DIR is dropped
  // first so an inherited one cannot decide the account behind the profile's back — a worker bound
  // to the default account must run against the CLI's default config even when VS Code itself was
  // launched pointing somewhere else.
  const { cmd, args, env: accountEnv } = workerCommand(brief);
  delete env.CLAUDE_CONFIG_DIR;
  Object.assign(env, accountEnv);

  return () =>
    new Promise<WorkerOutcome>(resolve => {
      const started = Date.now();
      const log: string[] = [];
      let stdoutBuf = '';
      let child: ChildProcess | null = null;
      // Liveness, not a stopwatch, and not a verdict either. A wall-clock limit stops the
      // productive runs — the ones deep enough in a task to be slow — and everything the worker has
      // not written down goes with it. Silence alone is no better a signal: a full test suite is
      // ten quiet minutes by itself. So `idleMs` elapsing STARTS AN INVESTIGATION (`onSilence`) and
      // the supervisor's ruling is the only thing that ends a run early.
      // A stop SIGTERMs the worker's whole GROUP, so the tools it spawned go with it rather than
      // outliving it. SIGTERM, not SIGKILL — a worker cut off mid-write is how half-applied tracker
      // writes happen (see `dedupeById` in db/tasks.ts); one that ignores it is reaped at the next
      // activation instead.
      let settled = false;
      let lastBeat = Date.now();
      let silenced = false;
      let stopped: undefined | { reason: string; release: boolean };
      // How long the worker may stay quiet before the supervisor is asked AGAIN. It starts at
      // `idleMs` and is pushed out by every `wait` ruling, so a supervisor that says "a test run is
      // in flight, look again in five minutes" is not re-asked five seconds later; any sign of life
      // resets it (see `beat`).
      let quietWindow = brief.idleMs;
      // A ruling is in flight. Nothing else may be asked, and nothing may act on a stale one.
      let judging = false;
      const steps: StepObservation[] = [];
      const beat = () => {
        lastBeat = Date.now();
        quietWindow = brief.idleMs;
      };
      const kill = () => {
        if (!child?.pid) return;
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      };
      const timer = setInterval(() => {
        if (judging || settled) return;
        if (Date.now() - lastBeat < quietWindow) return;
        if (!child?.pid) return;
        judging = true;
        // The state the ruling is ABOUT. If the worker speaks while the supervisor deliberates,
        // the ruling is about a worker that no longer exists — see the guard below.
        const beatAt = lastBeat;
        const quietMs = Math.max(0, Date.now() - lastBeat);
        const report: SilenceReport = {
          role: brief.role,
          subject: brief.subject,
          pid: child.pid,
          quietMs,
          runningMs: Date.now() - started,
          backend: brief.profile.backend,
          cwd: brief.projectRoot,
          steps: [...steps],
          stdoutTail: stdoutBuf.slice(-STDOUT_TAIL),
          log: [...log],
        };
        // NO HANDLER MEANS KEEP WAITING. Killing by default is what this replaced.
        const ask = async (): Promise<SilenceRuling> =>
          brief.onSilence
            ? await brief.onSilence(report)
            : {
                action: 'wait',
                reason: `quiet for ${Math.round(quietMs / 1000)}s — no supervisor is attached, so it is left to run`,
              };
        void ask()
          .catch((err: unknown) => {
            // A supervisor that throws must not be able to end a run: the safe reading of "I do not
            // know" is the one that keeps the work.
            const message = err instanceof Error ? err.message : String(err);
            const ruling: SilenceRuling = {
              action: 'wait',
              reason: `the supervisor failed to rule (${message}) — leaving the worker running`,
            };
            return ruling;
          })
          .then(ruling => {
            // Settled, gone, or ALIVE AGAIN — a worker that logged a step while the judge was
            // reading has answered the only question being asked, and its ruling is now stale.
            if (settled || !child?.pid || lastBeat !== beatAt) return;
            if (ruling.action === 'stop') {
              silenced = true;
              stopped = { reason: ruling.reason, release: ruling.release === true };
              log.push(`supervisor stopped the worker: ${ruling.reason}`);
              kill();
              return;
            }
            log.push(`supervisor: ${ruling.reason}`);
            const recheck = Math.min(
              MAX_RECHECK_MS,
              Math.max(MIN_RECHECK_MS, ruling.recheckMs ?? brief.idleMs),
            );
            // Measured from the ruling, not from the last beat: "look again in five minutes" means
            // five minutes from now, however long the worker had already been quiet.
            quietWindow = Math.max(0, Date.now() - lastBeat) + recheck;
          })
          .finally(() => {
            judging = false;
          });
      }, IDLE_CHECK_MS);
      // What the worker says it is doing, while it does it: the shim appends one block per `guide
      // step` call, and this reads the ones that appeared since the last tick. It runs whether or
      // not anyone is listening, because a step call is also this run's heartbeat.
      let consumed = 0;
      const observe = (step: StepObservation) => {
        // Kept for the supervisor: the pages a worker asked for ARE the account of its run, and a
        // silence is only readable next to what came before it.
        steps.push(step);
        brief.onStep?.(step);
      };
      // Registered for the life of this run only: `finish` drops it, so a write against the same
      // task after the worker is gone cannot vouch for a run that no longer exists.
      laneBeats.set(brief.role, beat);
      const stepTimer = setInterval(() => {
        const next = drainStepLog(stepLog, consumed, observe);
        if (next !== consumed) beat();
        consumed = next;
      }, STEP_POLL_MS);
      const finish = (patch: Partial<WorkerOutcome>) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        clearInterval(stepTimer);
        if (laneBeats.get(brief.role) === beat) laneBeats.delete(brief.role);
        // The last calls a worker makes are its most telling (`complete`, or a `question` it
        // parked), and they land between the final tick and the exit — so drain once more before
        // the shim dir is removed.
        drainStepLog(stepLog, consumed, observe);
        if (child?.pid) releaseWorker(child.pid);
        const { stepOut, workedTaskId, footprint } = readStepLog(stepLog);
        cleanup(dir);
        resolve({
          stepOut,
          workedTaskId,
          footprint,
          steps: [...steps],
          stdoutTail: stdoutBuf.slice(-STDOUT_TAIL),
          code: patch.code ?? null,
          canceled: patch.canceled ?? false,
          stopped,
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
        beat();
        stdoutBuf += s;
        if (stdoutBuf.length > 200_000) stdoutBuf = stdoutBuf.slice(-200_000);
        brief.onChunk?.(s);
      });
      child.stderr?.on('data', (d: Buffer) => {
        const s = d.toString();
        beat();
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

/** The command line AND the account-selecting environment one worker runs as. `env` is an overlay
 *  on the worker environment `planWorker` builds, and it is where the Claude account lives: the
 *  CLI has no account flag, so a non-default account is `CLAUDE_CONFIG_DIR` and nothing else. */
export interface WorkerCommand {
  cmd: string;
  args: string[];
  /** Extra environment for this worker — `CLAUDE_CONFIG_DIR` when it runs as a non-default Claude
   *  account, empty otherwise. */
  env: Record<string, string>;
}

/** The tools a VALIDATE worker is denied — every one of them a way to change the tree it was sent
 *  to judge. Names as the CLI spells them (`--disallowedTools Edit Write …`). */
export const VALIDATOR_DENIED_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/** The exact command line one worker runs as. Exported so the assembled argv (and the account
 *  environment with it) can be inspected rather than re-derived by a copy of this function. */
export function workerCommand(brief: WorkerBrief): WorkerCommand {
  if (brief.profile.backend === 'opencode') {
    const base = resolveExecutable('opencode') ?? process.env.OPENCODE_BIN ?? null;
    // `--print-logs` IS NOT DEBUG NOISE, IT IS THE ONLY CHANNEL. MEASURED 2026-09-24: `opencode run`
    // against a CAPPED model printed `build · <model>` and NOTHING ELSE, then exited 0 — the cap
    // (`AI_APICallError: Rate limit exceeded`) is written to the log stream, which is off unless
    // this flag is set. So a capped account looked exactly like a worker that did nothing: no hold
    // was ever taken, nothing waited for the reset, and the same account was spawned again on the
    // next dispatch. USER, 2026-09-24: "I know for sure it is out of limits, so it must stop."
    const args = ['run', '--print-logs', '--model', brief.model];
    // opencode's name for an effort level is a model `variant` ("provider-specific reasoning
    // effort"), so the same per-stage setting rides that flag there.
    if (brief.effort) args.push('--variant', brief.effort);
    return { cmd: base ?? 'opencode', args, env: {} };
  }
  const args = ['-p', '--model', brief.model];
  if (brief.effort) args.push('--effort', brief.effort);
  // --max-turns is now the ONLY ceiling on a run: the subprocess timeout this comment used to point
  // at (`DEFAULT_WORKER_TIMEOUT_MS`) is gone, along with every other wall clock on a working agent
  // — a worker is stopped because its task left the lane's state, or because the judge ruled, never
  // because a number ran out. The ceiling that is left is generous for the same reason the 3-minute
  // wall had to go: a task worker spends turns reading the tracker, the code and its checks long
  // before it writes anything, so 40 cut real work off mid-flight.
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
  // THE VALIDATOR DOES NOT EDIT. It reads the work, runs the check and files a verdict — and the
  // only thing that made it a VERIFIER rather than a second worker was the wording of its prompt,
  // which is not a mechanism. A validator that "just fixes the small thing it found" has reviewed
  // its own work, and the receipt it writes is then a receipt for nothing. The editing tools are
  // taken away at the command line, so the rule holds whatever the model decides. Bash stays —
  // it is how the check runs — so this is a wall, not a vacuum: `sed -i` is still reachable, and
  // the prompt still carries the rule. What it buys is that the easy, thoughtless edit is gone.
  if (brief.role === 'validate') args.push('--disallowedTools', ...VALIDATOR_DENIED_TOOLS);

  // AND NO PLUGINS. A worker runs in the tracker's own root, so it inherits whatever that project
  // enables — and the project settings file WINS over `~/.claude`, so switching a plugin off for
  // the user does nothing here. MEASURED 2026-09-18: every recent worker transcript shows the
  // progress-guide Stop hook firing and BLOCKING the turn end ("SESSION NOT COMPLETE — open work
  // (43 open …)"), the same wedge that was timing judges out at 420s. The tracker always has open
  // work, so that hook can only push a finished worker to keep burning turns against the 200-turn
  // ceiling. The LANE decides what a worker runs next, not a hook inside it.
  for (const flag of disablePluginsArgs(brief.projectRoot)) args.push(flag);
  // WHICH CLAUDE ACCOUNT this worker runs as. There is no flag for it: claude 2.1.275 has no
  // `--profile` (it answers `error: unknown option '--profile'`), and the account is selected
  // entirely by CLAUDE_CONFIG_DIR — the config directory carrying that account's own sign-in.
  // Empty/absent means the CLI's own default config, i.e. the account it is signed in as, and
  // then the variable is NOT set at all rather than set to a default path: setting it would move
  // the default account's config out from under it (its json lives at `~/.claude.json`, outside
  // `~/.claude`), which is exactly the breakage this flag-free mechanism avoids.
  const configDir = brief.profile.claudeConfigDir ?? '';
  // Resolved the same way `opencode` is above: a bare name is looked up in the spawn's inherited
  // PATH, and an extension host that inherited a sandbox-thinned one (no ~/.local/bin) would fail
  // every claude worker with an async ENOENT. The bare name stays as the fallback.
  const base = resolveExecutable('claude') ?? 'claude';
  return { cmd: base, args, env: configDir ? { CLAUDE_CONFIG_DIR: configDir } : {} };
}

/**
 * THE OTHER HEARTBEAT: a tracker write the HOST saw, fed back into the run's quiet clock.
 *
 * The clock used to have one feeder — the shim's tee'd step log, polled here. A worker whose
 * `guide` calls reach the tracker by any other route (a subagent, an absolute path, the
 * machine-level shim) therefore looked silent while it was filing progress. USER REPORT,
 * 2026-09-17: a worker wrote a progress line at 18:06 and was reported "quiet for 601s" at 18:07,
 * then stopped as a crashed session at 18:11 — it was working the whole time.
 *
 * The board already reads those writes off `work_log` on every repaint (`noteTrackerWrite` in
 * `agents.ts`); this is the same evidence reaching the clock that decides whether to judge the run.
 */
const laneBeats = new Map<string, () => void>();

/** A lane's worker just wrote to the tracker: it is alive, whatever the step log says. */
export function noteWorkerActivity(lane: string): void {
  laneBeats.get(lane)?.();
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
export type WorkerFootprint = 'changed' | 'ended' | 'logged' | 'read' | 'silent';

/** Pages that END a worker's unit of work: done, or parked on a decision only a human can make. */
const ENDING_PAGES = new Set(['complete', 'question']);

/** Pages that only WRITE DOWN what the worker intends or noticed — never the work itself. */
const LOGGING_PAGES = new Set(['note', 'progress']);

/**
 * Pages that only LOOK. Anything not listed here and not logging is treated as a write, so a page
 * added to the tracker later reads as work rather than as a spin: the cost of being wrong that way
 * is a task served one extra time, and the cost of being wrong the other way is the 45-minute loop.
 */
const READING_PAGES = new Set([
  'context',
  'discovery',
  'entry',
  'expiring',
  'next',
  'search',
  'show',
  'start',
  'state',
  'thoughts',
  'work',
  'writes',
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
