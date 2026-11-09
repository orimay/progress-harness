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
import { type ChildProcess, spawn } from '../shared/low-priority.ts';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { open, readFile } from 'fs/promises';
import { availableParallelism, tmpdir } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';
import { StringDecoder } from 'string_decoder';
import type { EffortLevel, Profile, SpawnRecord } from '../shared/protocol.ts';
import type { BrokerSpec } from '../tracker/mcp-broker.ts';
import {
  backendBin,
  backendFor,
  backendOf,
  backendOfCommand,
  runCommand,
} from './backends/index.ts';
import {
  CONTEXT_HARD_CAP,
  CONTEXT_SOFT_CAP,
  CONTEXT_HOOK_FILE,
  type ContextReading,
  contextHookReply,
} from './context-cap.ts';
import { GUIDE_SHIM } from './guide-shim.ts';
import { loadNote, readLoad } from './load-gate.ts';
import { appendLogLine } from './log-file.ts';
import {
  DESCENDANT_POLL_MS,
  KEEP_FILE,
  LOAD_SUSTAIN_SAMPLES,
  loadExcess,
  parseKeptPids,
  parseShellRecords,
  readProcessTable,
  RunDescendants,
  recordRunDescendants,
  dropRunLedger,
  SHELLS_FILE,
  type ProcRow,
  type ShellRecord,
  shellGroupLeftovers,
  shellWrapper,
  spareKept,
  stopLeftovers,
  strandedScratchDaemons,
} from './run-descendants.ts';
import {
  accountAnswered,
  limitHold,
  limitInLog,
  type SessionLimit,
} from './session-limit.ts';
import { HOST_STARTED_AT } from './stale-window.ts';
import {
  claimWorker,
  releaseWorker,
  signal,
  type WorkerClaim,
  runLedgerDir,
} from './worker-registry.ts';

export interface WorkerBrief {
  role: 'task' | 'triage' | 'validate';
  model: string;
  profile: Profile;
  /** Effort level passed to the CLI (claude `--effort <level>`, opencode `--variant
   *  <level>`); unset = the CLI's own default. */
  effort?: EffortLevel;
  /** The per-session prompt, sent on stdin. */
  brief: string;
  /** What every session of this role in this folder is told alike (`RunSpec.system`). */
  system?: string;
  /** `system` holds this lane's `lane-rules` page, so the start page leaves those rules off. */
  laneRules?: boolean;
  /** Claude: `--session-id <uuid>` or `--resume <uuid>`; opencode: `--title <t>` or `--session <id>`
   *  — see `worker-sessions.ts`. */
  sessionArgs?: string[];
  /** The transcript this run writes (`worker-sessions.ts`), read for its context size by the
   *  backend's `contextOf` — see `context-cap.ts`. Unset = the run is not metered. */
  transcript?: string;
  guideCliBin: string;
  nodeBin: string;
  projectRoot: string;
  /** Directory the worker process starts in (a lane's recipe space). Unset = `projectRoot`. */
  cwd?: string;
  /** The task (or message) this worker is being spawned for — recorded in the worker registry so
   *  a later host can tell which task a dead worker was holding. See `worker-registry.ts`. */
  subject?: string;
  /** The lane agent name the board shows this run under (`worker-task`, …), recorded on the claim. */
  agent?: string;
  /** How long a worker may stay SILENT — no `guide step` call, no output — before the SUPERVISOR
   *  is asked what to do about it. It is not a deadline and nothing is stopped when it elapses:
   *  it is only how often a quiet worker gets looked at (see `onSilence`). */
  idleMs: number;
  /** How long one run may go on, TALKING OR NOT, before the judge is asked about it anyway — then
   *  again every bound after. Silence alone never catches a run that loops on tracker calls: an
   *  OC triage ran 1404s on one message, logging all the way, and nobody looked (2026-10-28).
   *  Defaults to `TRIAGE_RUN_BOUND_MS` for triage, none for the other roles. */
  runBoundMs?: number;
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
  /**
   * Called while a command the worker left running in the background keeps writing its output
   * file: once when the file is first seen growing, then at most every `BACKGROUND_REPORT_MS`.
   * The host logs it to the task, so the board and a resume can see the command is still going.
   */
  onBackground?: (report: BackgroundReport) => void;
}

/** What a background command's output file shows, for `WorkerBrief.onBackground`. */
export interface BackgroundReport {
  path: string;
  bytes: number;
  /** The last non-empty line, ANSI codes and carriage-return redraws removed. */
  lastLine: string;
  /** The last `NN%` the tail of the file shows, when it shows one. */
  percent?: number;
}

/** One `guide step` call, as the tee'd step log records it. */
export interface StepObservation {
  /** The page the worker asked for (`start`, `work`, `progress`, `complete`, …). */
  page?: string;
  /** The task the call named, when it named one. */
  task?: string;
  /** What a call that names no page asked for instead (`help`, `probe`, …). */
  asked?: string;
  /** The call's exit code once it has finished (`0` = it landed), or `threw`. */
  exit?: string;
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
  /** Set when the judge is asked because the run passed `WorkerBrief.runBoundMs`, not because it
   *  went quiet. The run's length at that moment. */
  overrunMs?: number;
  /** How long the worker has been running in total — a wedge at minute two reads differently. */
  runningMs: number;
  /** Every `guide step` call it made, oldest first. Empty = it never reached the tracker at all. */
  steps: StepObservation[];
  /** The tail of its stdout — what it was saying just before it went quiet. */
  stdoutTail: string;
  /** The host's own log for this run (spawn errors, stderr lines, earlier rulings). */
  log: string[];
  /** Which CLI is running (`AgentBackend.id`), so the supervisor can find the transcript THAT one
   *  writes — each keeps them in its own place (see `transcriptHints`). */
  backend: string;
  /** The directory the worker is working in: where the judge reads, and half of what locates the
   *  transcript. */
  cwd: string;
  /** The `CLAUDE_CONFIG_DIR` the worker runs under, when its profile sets one. claude writes its
   *  transcripts under THAT directory, not `~/.claude` — see `transcriptHints`. */
  configDir?: string;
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

/** How often the worker's stdout/stderr files are read for what it wrote since the last tick. */
const OUTPUT_POLL_MS = 500;

/** How often the run's transcript is read for its context size — one turn takes seconds anyway. */
const CONTEXT_POLL_MS = 2_000;

/** One triage run handles ONE message; past this it is looked at however busy it seems. */
export const TRIAGE_RUN_BOUND_MS = 600_000;

/** How often the silence watchdog looks; the window itself is `WorkerBrief.idleMs`. */
const IDLE_CHECK_MS = 5_000;

/** Bounds on a ruling's `recheckMs`, so one bad number cannot turn the supervisor into a spinner
 *  (or into something that never looks again). */
const MIN_RECHECK_MS = 60_000;
const MAX_RECHECK_MS = 1_800_000;

/** How long an open tool call holds the silence judge off: Bash's 10-minute cap on a foreground
 *  command, plus a minute for the result to reach the transcript. A worker inside its own test run
 *  is waiting, not wedged; audit 2026-10-21 found every judge ruling in 10 hours was on one. */
const LIVE_CALL_MS = 660_000;

/** How often a background command's output file is looked at. A `stat` and a 4 KB read. */
const BACKGROUND_POLL_MS = 2_000;

/** How often a growing background command is reported to the task, after its first report. */
const BACKGROUND_REPORT_MS = 240_000;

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
  /** The tail of its stderr — where a crash, an API error or a rate limit is said. */
  stderrTail: string;
  /** HOW THE SESSION ENDED, in one sentence, taken before the run dir is removed — see `endedHow`.
   *  The run dir (and its `stderr.log`) is gone by the time anyone judges the run; this is not. */
  ended: string;
  code: null | number;
  canceled: boolean;
  /** Set when the SUPERVISOR ended this run: its sentence, and whether the task goes back to the
   *  pool. Absent on every other exit, including a worker that returned on its own. */
  stopped?: { reason: string; release: boolean };
  /** Set when the run's own stderr said its account is out of budget, and the run was stopped for
   *  it there and then — see `limitInLog`. The lanes read it before anything else about the run. */
  limit?: SessionLimit;
  /** The context size of its last turn, when the run was metered — see `context-cap.ts`. */
  contextTokens?: number;
  /** True when the harness stopped the run for passing `CONTEXT_HARD_CAP`. */
  contextCapped?: boolean;
  durationMs: number;
  log: string[];
}

/**
 * THE FILES A WORKER IS HANDED, CHECKED BEFORE IT IS BORN. Every absolute path on its command line
 * and behind its `guide` shim must exist, or the worker starts already broken and cannot tell why:
 * MEASURED on msg:4altf6ckmhenj788ahsq, a pre-reload host spawned a validator with an
 * `--mcp-config` file a rebuild had deleted, and it ran without the tool its brief named. This
 * turns that into a startup failure the lane reports, instead of a run working with half its
 * equipment.
 */
export function missingWorkerFiles(
  brief: WorkerBrief,
  command: WorkerCommand,
): string[] {
  const named = [
    brief.guideCliBin,
    brief.nodeBin,
    command.cmd,
    ...command.args,
  ];
  return [...new Set(named.filter(p => isAbsolute(p) && !existsSync(p)))];
}

/** The run-dir file a `SpawnRecord` is written to, and the env var that names it to the worker. */
export const SPAWN_FILE = 'spawn.json';

/** The `SpawnRecord` a run left in its run dir, or undefined when it left none. */
export async function readSpawnRecord(dir: string): Promise<SpawnRecord | undefined> {
  try {
    return JSON.parse(
      await readFile(join(dir, SPAWN_FILE), 'utf8'),
    ) as SpawnRecord;
  } catch {
    return undefined;
  }
}

/** What this spawn carries: the backend's env and the bundle beside the guide CLI, stat'ed now. */
function spawnRecord(
  guideCliBin: string,
  env: Record<string, string>,
): SpawnRecord {
  const path = join(dirname(guideCliBin), 'extension.cjs');
  let mtime: null | string = null;
  try {
    mtime = statSync(path).mtime.toISOString();
  } catch {
    // No bundle there (a test, or a CLI run from source): nothing to date.
  }
  return {
    env,
    bundle: {
      path,
      mtime,
      hostStartedAt: new Date(HOST_STARTED_AT).toISOString(),
    },
  };
}

/** Spawn one worker subprocess with a fresh shim dir; resolves when it exits or times out. Throws,
 *  before anything is created, when a file the worker is handed is missing (`missingWorkerFiles`).
 *  The returned run carries its `SpawnRecord` as `spawned`, also written to the run dir. */
export function planWorker(
  brief: WorkerBrief,
): (() => Promise<WorkerOutcome>) & { spawned: SpawnRecord } {
  const command = workerCommand(brief);
  const missing = missingWorkerFiles(brief, command);
  if (missing.length > 0)
    throw new Error(
      `worker cannot start: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing — if the extension was rebuilt, run Developer: Reload Window`,
    );
  const dir = mkdtempSync(join(tmpdir(), 'ph-worker-'));
  const binDir = join(dir, 'bin');
  const stepLog = join(dir, 'steps.log');
  // The worker's stdio lives in the run dir, not in pipes to this host: a pipe dies with the
  // extension host on a window reload, and the worker then dies on its next write. A file does not.
  const briefFile = join(dir, 'brief.txt');
  const stdoutFile = join(dir, 'stdout.log');
  const stderrFile = join(dir, 'stderr.log');
  const contextFile = join(dir, 'context.json');
  const spawnFile = join(dir, SPAWN_FILE);
  mkdirSync(binDir, { recursive: true });

  // `guide` shim: exec the standalone tracker CLI. It does NOT tee any more — the CLI writes its
  // own step log (`withStepLog`, tracker/step-log.ts) whenever `GUIDE_STEP_LOG` is set, so the
  // record survives the workers that never touch this shim. MEASURED 2026-09-17: a worker ran
  // `node /opt/guide/cli.js step …` for its whole 60-minute run, this shim was
  // never invoked, no step log was ever created, and the harness judged the run as wedged while it
  // was writing progress lines.
  const shim = join(binDir, 'guide');
  writeFileSync(shim, GUIDE_SHIM);
  chmodSync(shim, 0o755);

  // The shell every tool command runs in records its pid, so what it backgrounds is found by its
  // process group when the run ends — see `shellGroupLeftovers`. Windows has no `sh` to wrap.
  const realShell = workerShell(process.env);
  const shell = realShell && join(dir, 'shell', basename(realShell));
  if (realShell && shell) {
    mkdirSync(dirname(shell));
    writeFileSync(shell, shellWrapper(join(dir, SHELLS_FILE), realShell));
    chmodSync(shell, 0o755);
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    GUIDE_CLI_BIN: brief.guideCliBin,
    GUIDE_NODE_BIN: brief.nodeBin,
    GUIDE_PROJECT_ROOT: brief.projectRoot,
    GUIDE_DB_DIR: brief.projectRoot,
    GUIDE_STEP_LOG: stepLog,
    GUIDE_CONTEXT_FILE: contextFile,
    GUIDE_CONTEXT_HOOK: join(dir, CONTEXT_HOOK_FILE),
    GUIDE_SPAWN_FILE: spawnFile,
    // Pids the task leaves running on purpose — see `spareKept`.
    GUIDE_KEEP_FILE: join(dir, KEEP_FILE),
    ...(shell ? { SHELL: shell, CLAUDE_CODE_SHELL: shell } : {}),
    HARNESS_WORKER: brief.role,
    ...(brief.laneRules ? { GUIDE_LANE_RULES: brief.role } : {}),
    // What `guide mcp` logs its answers on: a task or validate run's subject is its task.
    ...(brief.role !== 'triage' && brief.subject
      ? { GUIDE_TASK_ID: brief.subject }
      : {}),
    // A triage run's subject is its message: `capture` reads it to refuse filing that message at root.
    ...(brief.role === 'triage' && brief.subject ? { GUIDE_MESSAGE_ID: brief.subject } : {}),
  };

  // WHICH CLAUDE ACCOUNT, and only from the profile. The host's own CLAUDE_CONFIG_DIR is dropped
  // first so an inherited one cannot decide the account behind the profile's back — a worker bound
  // to the default account must run against the CLI's default config even when VS Code itself was
  // launched pointing somewhere else.
  const { cmd, args, env: accountEnv } = command;
  delete env.CLAUDE_CONFIG_DIR;
  Object.assign(env, accountEnv);
  const spawned = spawnRecord(brief.guideCliBin, accountEnv);
  writeFileSync(spawnFile, JSON.stringify(spawned, null, 2) + '\n');

  const run = () =>
    new Promise<WorkerOutcome>(resolve => {
      let child: ChildProcess | null = null;
      // A stop SIGTERMs the worker's whole GROUP, so the tools it spawned go with it rather than
      // outliving it. SIGTERM, not SIGKILL — a worker cut off mid-write is how half-applied tracker
      // writes happen (see `dedupeById` in db/tasks.ts); one that ignores it is reaped at the next
      // activation instead.
      const kill = () => {
        if (!child?.pid) return;
        // The whole tree below it too — see `signal`.
        if (!signal(child.pid)) child.kill('SIGTERM');
      };
      const finish = watchRun(
        {
          ...brief,
          dir,
          backend: brief.profile.backend,
          cwd: brief.cwd ?? brief.projectRoot,
          configDir: accountEnv.CLAUDE_CONFIG_DIR,
          started: Date.now(),
          pid: () => child?.pid,
          kill,
          account: { profile: brief.profile.name, model: brief.model },
        },
        resolve,
      );

      const fds: number[] = [];
      try {
        writeFileSync(briefFile, workerStdin(brief) + '\n');
        fds.push(
          openSync(briefFile, 'r'),
          openSync(stdoutFile, 'a'),
          openSync(stderrFile, 'a'),
        );
        // `detached` makes the worker its own process-group leader, which is the only way to
        // terminate the tools it spawns along with it — see `worker-registry.ts` — and puts it in
        // its own session, so the host going away sends it nothing. Its stdio is the run-dir files,
        // so nothing it holds is tied to this host either: it outlives a window reload, and the next
        // host finds it through the claim's `runDir`. It is NOT unref'd: this host still awaits its
        // exit while it is alive.
        child = spawn(cmd, args, {
          cwd: brief.cwd ?? brief.projectRoot,
          env,
          stdio: [fds[0], fds[1], fds[2]],
          detached: true,
        });
      } catch (err) {
        finish(
          { code: null, canceled: true },
          `spawn failed: ${errorText(err)}`,
        );
        return;
      } finally {
        // The worker holds its own copies; ours are not needed once it has them.
        for (const fd of fds) closeSync(fd);
      }

      // Claimed the moment it exists, released the moment it exits: between those two points this
      // pid is on disk under this host's token, so a host that replaces this one can shut it down.
      if (child.pid)
        void claimWorker({
          pid: child.pid,
          role: brief.role,
          command: cmd,
          subject: brief.subject,
          root: brief.projectRoot,
          runDir: dir,
          agent: brief.agent,
          configDir: accountEnv.CLAUDE_CONFIG_DIR,
        });

      child.on('error', err => {
        finish({ code: null, canceled: true }, `worker error: ${err.message}`);
      });
      // A worker we stopped for silence exits like any other; `finish` tells this exit apart from a
      // worker that finished and said so.
      child.on('close', (code, signal) => finish({ code, signal }));
    });
  return Object.assign(run, { spawned });
}

/** What a host that did not start a run can still be told about it — the watching half of a
 *  `WorkerBrief`, for `adoptWorker`. */
export type WorkerWatch = Pick<
  WorkerBrief,
  'idleMs' | 'runBoundMs' | 'onChunk' | 'onSilence' | 'onStep' | 'onBackground'
>;

/** How often an adopted worker's pid is checked: it is not our child, so no `exit` event comes. */
const PID_POLL_MS = 1_000;

/**
 * WATCH A WORKER THIS HOST DID NOT START — one a previous host (a window before a reload) spawned
 * and left running. Everything `planWorker` knows about a live run it reads from the run dir, so
 * the same watch runs here on the claim's `runDir`: its output, its steps (the ones written before
 * this host existed too), the silence judge and the stop. The one thing missing is the exit: the
 * worker is not a child of this process, so its pid is polled, and its exit code is never known.
 */
export function adoptWorker(
  claim: WorkerClaim & { runDir: string },
  watch: WorkerWatch,
): () => Promise<WorkerOutcome> {
  return () =>
    new Promise<WorkerOutcome>(resolve => {
      const finish = watchRun(
        {
          ...watch,
          role: claim.role as WorkerBrief['role'],
          subject: claim.subject,
          dir: claim.runDir,
          backend: backendOfCommand(claim.command).id,
          cwd: claim.root ?? process.cwd(),
          configDir: claim.configDir,
          started: Date.parse(claim.startedAt),
          pid: () => claim.pid,
          // The same stop the registry's sweeps use: SIGTERM, to the group only if it leads one.
          kill: () => void signal(claim.pid),
        },
        resolve,
      );
      const poll = setInterval(() => {
        if (pidAlive(claim.pid)) return;
        clearInterval(poll);
        finish(
          { code: null },
          'the adopted worker exited (exit code unknown: not our child)',
        );
      }, PID_POLL_MS);
    });
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One run as the watch sees it, whoever started it. */
interface RunWatch extends WorkerWatch {
  role: WorkerBrief['role'];
  subject?: string;
  /** The run dir: `steps.log`, `stdout.log`, `stderr.log`. Removed when the run is finished. */
  dir: string;
  backend: string;
  cwd: string;
  configDir?: string;
  /** When the worker started, for `runningMs` and `durationMs`. */
  started: number;
  /** The worker's pid; undefined until it is spawned. */
  pid: () => number | undefined;
  /** Stop it — SIGTERM only. */
  kill: () => void;
  /** See `WorkerBrief.transcript`. */
  transcript?: string;
  /** The account and model it spends — see `readHold`. Absent on an adopted run: its claim names
   *  neither. */
  account?: { profile: string; model: string };
}

/**
 * The watch both `planWorker` and `adoptWorker` run: the silence judge, the step log, the output
 * files. Returns `finish`, which the caller invokes once the worker is gone (with a log line when
 * there is one to add); it resolves the run exactly once.
 */
type RunPatch = Pick<WorkerOutcome, 'code'> & {
  canceled?: boolean;
  signal?: NodeJS.Signals | null;
};

function watchRun(
  run: RunWatch,
  resolve: (outcome: WorkerOutcome) => void,
): (patch: RunPatch, note?: string) => void {
  const stepLog = join(run.dir, 'steps.log');
  const log: string[] = [];
  let stdoutBuf = '';
  let stderrBuf = '';
  // Liveness, not a stopwatch, and not a verdict either. A wall-clock limit stops the
  // productive runs — the ones deep enough in a task to be slow — and everything the worker has
  // not written down goes with it. Silence alone is no better a signal: a full test suite is
  // ten quiet minutes by itself. So `idleMs` elapsing STARTS AN INVESTIGATION (`onSilence`) and
  // the supervisor's ruling is the only thing that ends a run early.
  let settled = false;
  let lastBeat = Date.now();
  let silenced = false;
  let stopped: undefined | { reason: string; release: boolean };
  // How long the worker may stay quiet before the supervisor is asked AGAIN. It starts at
  // `idleMs` and is pushed out by every `wait` ruling, so a supervisor that says "a test run is
  // in flight, look again in five minutes" is not re-asked five seconds later; any sign of life
  // resets it (see `beat`).
  let quietWindow = run.idleMs;
  // A ruling is in flight. Nothing else may be asked, and nothing may act on a stale one.
  let judging = false;
  // The run length at which the judge is next asked regardless of silence (see `runBoundMs`).
  const bound = run.runBoundMs ?? (run.role === 'triage' ? TRIAGE_RUN_BOUND_MS : undefined);
  let nextBound = bound;
  const steps: StepObservation[] = [];
  const beat = () => {
    lastBeat = Date.now();
    quietWindow = run.idleMs;
  };
  // Tool calls the transcript shows started and not yet answered, by id → when they started.
  const openCalls = new Map<string, number>();
  const inLiveCall = () => [...openCalls.values()].some(at => Date.now() - at < LIVE_CALL_MS);
  // Output files of commands left running in the background, with the size last seen. A file that
  // grows is a command still working, so the worker waiting on it is not judged.
  const outputs = new Map<string, { bytes: number; reportedAt: number }>();
  let outputGrewAt = 0;
  const timer = setInterval(() => {
    if (judging || settled) return;
    const runningMs = Date.now() - run.started;
    const overrun = nextBound !== undefined && runningMs >= nextBound;
    if (!overrun) {
      if (Date.now() - lastBeat < quietWindow) return;
      if (inLiveCall()) return;
      if (Date.now() - outputGrewAt < 2 * BACKGROUND_POLL_MS) return;
    }
    const pid = run.pid();
    if (!pid) return;
    if (overrun && bound !== undefined) nextBound = runningMs + bound;
    judging = true;
    // The state the ruling is ABOUT. If the worker speaks while the supervisor deliberates,
    // the ruling is about a worker that no longer exists — see the guard below.
    const beatAt = lastBeat;
    const quietMs = Math.max(0, Date.now() - lastBeat);
    const report: SilenceReport = {
      role: run.role,
      subject: run.subject,
      pid,
      quietMs,
      ...(overrun ? { overrunMs: runningMs } : {}),
      runningMs,
      backend: run.backend,
      cwd: run.cwd,
      configDir: run.configDir,
      steps: [...steps],
      stdoutTail: stdoutBuf.slice(-STDOUT_TAIL),
      log: [...log],
    };
    // NO HANDLER MEANS KEEP WAITING. Killing by default is what this replaced.
    const ask = async (): Promise<SilenceRuling> =>
      run.onSilence
        ? await run.onSilence(report)
        : {
            action: 'wait',
            reason: `quiet for ${Math.round(quietMs / 1000)}s — no supervisor is attached, so it is left to run`,
          };
    void ask()
      .catch((err: unknown) => {
        // A supervisor that throws must not be able to end a run: the safe reading of "I do not
        // know" is the one that keeps the work.
        const ruling: SilenceRuling = {
          action: 'wait',
          reason: `the supervisor failed to rule (${errorText(err)}) — leaving the worker running`,
        };
        return ruling;
      })
      .then(ruling => {
        // Settled, gone, or ALIVE AGAIN — a worker that logged a step while the judge was
        // reading has answered the only question being asked, and its ruling is now stale.
        // An overrun ask is not about silence, so a step logged meanwhile does not make it stale.
        if (settled || !run.pid() || (!overrun && lastBeat !== beatAt)) return;
        if (ruling.action === 'stop') {
          silenced = true;
          stopped = { reason: ruling.reason, release: ruling.release === true };
          log.push(`supervisor stopped the worker: ${ruling.reason}`);
          run.kill();
          return;
        }
        log.push(`supervisor: ${ruling.reason}`);
        const recheck = Math.min(
          MAX_RECHECK_MS,
          Math.max(MIN_RECHECK_MS, ruling.recheckMs ?? run.idleMs),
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
  const observe = (step: StepObservation) => {
    // Kept for the supervisor: the pages a worker asked for ARE the account of its run, and a
    // silence is only readable next to what came before it.
    steps.push(step);
    run.onStep?.(step);
  };
  // Registered for the life of this run only: `finish` drops it, so a write against the same
  // task after the worker is gone cannot vouch for a run that no longer exists.
  laneBeats.set(run.role, beat);
  // One drain at a time: two over the same `steps` would report the same new call twice.
  const drain = serial(() => drainStepLog(stepLog, steps, observe));
  const stepTimer = setInterval(() => {
    void drain().then(changed => {
      if (changed) beat();
    });
  }, STEP_POLL_MS);
  // Everything the worker writes lands in its run-dir files; this reads what appeared since the
  // last tick, and is the only reader of its output there is.
  const stdout = tailFile(join(run.dir, 'stdout.log'));
  const stderr = tailFile(join(run.dir, 'stderr.log'));
  // A CAP ENDS THE RUN WHERE IT IS SAID, not when the CLI gets round to exiting: opencode sleeps on
  // a 429 for as long as the gateway's retry-after (hours), and nothing it does in that time can
  // succeed. The partial last line is carried so a sentence split across two reads is still read.
  let limit: SessionLimit | undefined;
  let errCarry = '';
  const readCap = (err: string) => {
    const text = errCarry + err;
    errCarry = text.slice(text.lastIndexOf('\n') + 1).slice(-2_000);
    if (limit) return;
    limit = limitInLog(text, undefined, run.backend);
    if (!limit) return;
    log.push(`the account is out of budget — stopped the run: ${limit.raw}`);
    run.kill();
  };
  // AND A CAP ANOTHER RUN FOUND ON THIS SAME ACCOUNT AND MODEL ends this one too — user message,
  // 2026-10-01: a capped account "should abort right away and get picked by active agent". The hold
  // is the shared fact (`session-limit.ts`); this run would only walk into the same wall, so it is
  // stopped as if it had read the cap itself, and its lane reroutes to the next step with budget.
  const readHold = () => {
    if (limit || !run.account || !run.pid()) return;
    const hold = limitHold(run.account.profile, run.account.model);
    if (!hold) return;
    limit = hold.limit;
    log.push(
      `the account is out of budget (another run hit the cap) — stopped the run: ${limit.raw}`,
    );
    run.kill();
  };
  const pump = serial(async () => {
    const out = await stdout();
    if (out) {
      beat();
      stdoutBuf += out;
      if (stdoutBuf.length > 200_000) stdoutBuf = stdoutBuf.slice(-200_000);
      run.onChunk?.(out);
    }
    const err = await stderr();
    if (err) {
      beat();
      stderrBuf = (stderrBuf + err).slice(-STDOUT_TAIL);
      log.push('stderr: ' + err.split('\n').slice(0, 4).join('\n'));
      readCap(err);
    }
    readHold();
  });
  const outputTimer = setInterval(() => void pump(), OUTPUT_POLL_MS);
  // THE CONTEXT METER — see `context-cap.ts`. The transcript is tailed like the output files; a
  // resumed session's history is read once, on the first tick, and gives its size at once.
  const { contextOf, toolCallsOf } = backendOf(run.backend);
  const transcript =
    run.transcript && (contextOf || toolCallsOf) ? tailFile(run.transcript) : undefined;
  let transcriptCarry = '';
  let contextTokens: number | undefined;
  let contextCapped = false;
  let softLogged = false;
  // A session born past the soft cap (system prompt, tools and brief alone) is measured from its
  // first reading: capping it on the absolute size would stop it before it could act at all.
  let caps: { soft: number; hard: number } | undefined;
  let lastReading: ContextReading | undefined;
  // MACHINE BUSY — see `load-gate.ts`. Read on every meter tick, metered run or not; the hook file
  // is rewritten only when the note changes.
  let busyNote: string | undefined;
  // LOAD GUARD — set once the run's own processes were cut back; see `loadExcess`.
  let guardNote: string | undefined;
  const writeHook = () => {
    const extra = [busyNote, guardNote].filter(Boolean).join('\n\n') || undefined;
    try {
      writeFileSync(join(run.dir, CONTEXT_HOOK_FILE), contextHookReply(lastReading, extra) ?? '');
    } catch {
      /* the run dir is gone: the run is ending */
    }
  };
  const meter = serial(async () => {
    const note = loadNote(readLoad());
    if ((note === undefined) !== (busyNote === undefined)) {
      busyNote = note;
      writeHook();
    }
    if (!transcript) return;
    const text = transcriptCarry + (await transcript());
    const cut = text.lastIndexOf('\n') + 1;
    transcriptCarry = text.slice(cut);
    const calls = toolCallsOf?.(text.slice(0, cut));
    for (const { id, at } of calls?.opened ?? []) openCalls.set(id, at);
    // A command that returns ends a wait, so silence is counted from its return, not from before it.
    for (const id of calls?.closed ?? []) if (openCalls.delete(id)) beat();
    for (const file of calls?.outputs ?? []) {
      const path = isAbsolute(file) ? file : join(run.cwd, file);
      if (!outputs.has(path)) outputs.set(path, { bytes: 0, reportedAt: 0 });
    }
    const tokens = contextOf?.(text.slice(0, cut));
    if (tokens === undefined || tokens === contextTokens) return;
    contextTokens = tokens;
    // A new turn is a reply from the provider: the account is answering, whatever a hold says.
    if (run.account) {
      accountAnswered({
        ...run.account,
        repliedAt: Date.now() - CONTEXT_POLL_MS,
        capsSpanModels: backendOf(run.backend).capsSpanModels,
      });
    }
    caps ??=
      tokens >= CONTEXT_SOFT_CAP
        ? { soft: tokens + CONTEXT_SOFT_CAP, hard: tokens + CONTEXT_HARD_CAP }
        : { soft: CONTEXT_SOFT_CAP, hard: CONTEXT_HARD_CAP };
    const { soft, hard } = caps;
    const reading: ContextReading = { tokens, soft, hard };
    lastReading = reading;
    try {
      writeFileSync(join(run.dir, 'context.json'), JSON.stringify(reading));
    } catch {
      /* the run dir is gone: the run is ending */
    }
    writeHook();
    const who = `worker ${run.role}${run.subject ? ` on ${run.subject}` : ''}`;
    if (tokens >= soft && !softLogged) {
      softLogged = true;
      appendLogLine(
        `context cap: ${who} at ${Math.round(tokens / 1000)}K tokens (soft cap ${Math.round(soft / 1000)}K) — every tool result now tells it to log and hand off`,
      );
    }
    if (tokens >= hard && !contextCapped) {
      contextCapped = true;
      const line = `context cap: ${who} at ${Math.round(tokens / 1000)}K tokens (hard cap ${Math.round(hard / 1000)}K) — stopped; the next worker starts a fresh session from the work log`;
      log.push(line);
      appendLogLine(line);
      run.kill();
    }
  });
  const meterTimer = setInterval(() => void meter(), CONTEXT_POLL_MS);
  const watchOutputs = serial(async () => {
    for (const [path, seen] of outputs) {
      const tail = await readOutputTail(path);
      if (!tail || tail.bytes === seen.bytes) continue;
      seen.bytes = tail.bytes;
      outputGrewAt = Date.now();
      beat();
      if (Date.now() - seen.reportedAt < BACKGROUND_REPORT_MS) continue;
      seen.reportedAt = Date.now();
      run.onBackground?.({ path, ...tail });
    }
  });
  const outputsTimer = setInterval(() => void watchOutputs(), BACKGROUND_POLL_MS);
  // Everything the worker started, sampled while it runs, so what outlives it can be stopped when
  // the run ends — see `run-descendants.ts`.
  const descendants = new RunDescendants();
  // A reading still in flight when the run ends is kept, and the reap waits for it. MEASURED
  // 2026-10-01: under load one `ps` took 1.7 s, and a short run's only sample landed after the run
  // ended — dropping it meant the daemon it held was never stopped.
  let sampling: Promise<void> | undefined;
  // `GUIDE_LOAD_GUARD_CORES` pins the core count for tests only.
  const cores = Number(process.env.GUIDE_LOAD_GUARD_CORES) || availableParallelism();
  let overLimit = 0;
  const guardLoad = async (root: number, rows: ProcRow[], shells: ShellRecord[]) => {
    const excess = spareKept(loadExcess(root, rows, shells, cores), await readKept(run.dir), rows);
    overLimit = excess.length ? overLimit + 1 : 0;
    if (overLimit < LOAD_SUSTAIN_SAMPLES) return;
    overLimit = 0;
    const stopped = stopLeftovers(excess);
    if (!stopped.length) return;
    const who = `worker ${run.role}${run.subject ? ` on ${run.subject}` : ''}`;
    const line = `load guard: ${who} kept more than ${2 * cores} processes busy on ${cores} cores — stopped ${stopped.length} it backgrounded: ${stopped.join(', ')}`;
    log.push(line);
    appendLogLine(line);
    guardNote = `⚠ LOAD GUARD (from harness that runs you) — you held more than ${2 * cores} processes busy on ${cores} cores; the harness stopped ${stopped.length} you backgrounded (pids ${stopped.join(', ')}). Never load the shared machine on purpose. To test under load, slow the code under test instead (scaled timeouts, fake clocks, the run's own concurrency limits).`;
    writeHook();
  };
  const descendantTimer = setInterval(() => {
    const root = run.pid();
    if (!root || sampling) return;
    sampling = readProcessTable()
      .then(async rows => {
        if (!rows) return;
        descendants.observe(root, rows);
        const shells = [{ pid: root, at: run.started }, ...(await readShells(run.dir))];
        await guardLoad(root, rows, shells);
        return recordRunDescendants(runLedgerDir(), root, descendants, rows, shells);
      })
      .finally(() => {
        sampling = undefined;
      });
  }, DESCENDANT_POLL_MS);
  return (patch, note) => {
    if (settled) return;
    settled = true;
    if (note) log.push(note);
    clearInterval(timer);
    clearInterval(stepTimer);
    clearInterval(outputTimer);
    clearInterval(meterTimer);
    clearInterval(descendantTimer);
    clearInterval(outputsTimer);
    if (laneBeats.get(run.role) === beat) laneBeats.delete(run.role);
    void settle(patch, note);
  };

  async function settle(patch: RunPatch, note: string | undefined): Promise<void> {
    // What it wrote between the last tick and the exit.
    await pump();
    await meter();
    // The last calls a worker makes are its most telling (`complete`, or a `question` it
    // parked), and they land between the final tick and the exit — so drain once more before
    // the shim dir is removed.
    await drain();
    const pid = run.pid();
    if (pid) await releaseWorker(pid);
    // Read before the run dir goes. The worker's own group is one of them.
    const shells = await readShells(run.dir);
    const kept = await readKept(run.dir);
    if (pid)
      void Promise.resolve(sampling).then(() =>
        reapLeftovers(pid, descendants, [{ pid, at: run.started }, ...shells], kept).finally(() =>
          dropRunLedger(runLedgerDir(), pid),
        ),
      );
    const { stepOut, workedTaskId, footprint } = await readStepLog(stepLog);
    cleanup(run.dir);
    const stderrTail = stderrBuf.slice(-STDOUT_TAIL);
    resolve({
      stepOut,
      workedTaskId,
      footprint,
      steps: [...steps],
      stdoutTail: stdoutBuf.slice(-STDOUT_TAIL),
      stderrTail,
      ended: endedHow({
        code: patch.code,
        signal: patch.signal ?? null,
        note,
        stopped,
        limit,
        contextCapped,
        stderrTail,
        stdoutTail: stdoutBuf,
      }),
      code: patch.code,
      // A worker we stopped for silence exits like any other; `silenced` is the only thing that
      // tells this exit apart from a worker that finished and said so.
      canceled: patch.canceled ?? silenced,
      stopped,
      ...(limit ? { limit } : {}),
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(contextCapped ? { contextCapped } : {}),
      durationMs: Date.now() - run.started,
      log,
    });
  }
}

/**
 * HOW A SESSION ENDED, in one sentence the exit judge and the host log can read after the run dir
 * is gone. MEASURED 2026-09-28, session e142e80a: a run ended with no error, no stdout and no
 * tracker write, its run dir was deleted before the judge looked, and `stderr.log` — the only
 * place a rate limit or an API error would have been — went with it. The run was recorded exactly
 * like a worker that ran and did nothing. The stderr tail is what tells the two apart.
 */
export function endedHow(end: {
  code: null | number;
  signal: NodeJS.Signals | null;
  note?: string;
  stopped?: { reason: string };
  limit?: SessionLimit;
  contextCapped?: boolean;
  stderrTail: string;
  stdoutTail: string;
}): string {
  const how = end.stopped
    ? `stopped by the supervisor (${end.stopped.reason})`
    : end.limit
      ? `stopped because the account is out of budget (${end.limit.raw})`
      : end.contextCapped
        ? 'stopped at the context hard cap'
        : end.note
          ? end.note
          : end.signal
            ? `killed by ${end.signal}`
            : end.code === null
              ? 'exited, exit code unknown'
              : `exited with code ${end.code}`;
  const err = end.stderrTail
    .trim()
    .split('\n')
    .slice(-6)
    .join('\n')
    .slice(-1_000);
  // A CLI THAT DIES ON ITS ACCOUNT PRINTS WHY TO STDOUT. MEASURED 2026-11-06: exit 1, empty stderr,
  // stdout `Claude Code can't use your Claude subscription…` — the question only said "code 1".
  const out = end.stdoutTail.trim().split('\n').slice(-6).join('\n').slice(-1_000);
  const said = err
    ? `; stderr ended with:\n${err}`
    : out && end.code !== 0
      ? `; nothing on stderr; stdout ended with:\n${out}`
      : `; nothing on stderr${out ? '' : ' and nothing on stdout'}`;
  return how + said;
}

/**
 * One SIGTERM is not always the end. MEASURED 2026-10-03: node 22's `--watch` handles it by
 * stopping its child and exiting, but a restart a file change armed just before still fires, spawns
 * a new child and drops the handler's wait — the watcher runs on. Asked again, it stops the new
 * child itself. So what is still there a second later is asked again, up to `REAP_ASKS` times in all.
 * By pid, not from a fresh table: a later `ps` would run on whatever `PATH` holds by then.
 */
const REAP_ASKS = 3;
const REAP_ASK_AGAIN_MS = 1_000;

/** Stop what the finished run left behind. Logged to the host log only: the run is already over. */
async function reapLeftovers(
  root: number,
  descendants: RunDescendants,
  shells: ShellRecord[],
  kept: number[],
): Promise<void> {
  const rows = await readProcessTable();
  if (!rows) return;
  const procs = new Map(
    spareKept(
      [
        ...descendants.leftovers(root, rows),
        ...shellGroupLeftovers(shells, rows),
        // Scratch daemons any earlier test run stranded, swept on the same table.
        ...strandedScratchDaemons(rows),
      ],
      kept,
      rows,
    )
      .filter(proc => proc.pid !== root)
      .map(proc => [proc.pid, proc]),
  );
  const stopped = stopLeftovers([...procs.values()]);
  if (stopped.length)
    appendLogLine(
      `worker ${root} ended — stopped ${stopped.length} process(es) it left running: ${stopped.join(', ')}`,
    );
  let left = [...procs.values()].filter(proc => stopped.includes(proc.pid));
  for (let ask = 1; ask < REAP_ASKS && left.length; ask++) {
    await new Promise(r => setTimeout(r, REAP_ASK_AGAIN_MS));
    const again = stopLeftovers(left);
    left = left.filter(proc => again.includes(proc.pid));
  }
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
 *  to judge. */
export const VALIDATOR_DENIED_TOOLS = [
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
];

/**
 * THE ONLY TOOLS A WORKER IS GIVEN. Every tool's schema is re-read on every turn. MEASURED
 * 2026-09-26, `claude -p` on sonnet, first-turn context: 28.7K by default, 17.1K with this list and
 * `--disable-slash-commands` — a floor under each of ~12K worker turns a week. Chosen from what
 * workers called since 09-24: Bash 9998, Read 268, Grep 259, Edit 89, Glob 74, Write 73; the rest
 * were ToolSearch lookups for tools a worker has no use for. WebFetch+WebSearch would add 1.4K, and
 * no worker called them.
 * `Skill` is here, and slash commands are on, so a worker sees every skill by name and description
 * and loads one when it needs it. USER RULING, 2026-09-29: all skills available. MEASURED the same
 * day on haiku: 16.1K -> 18.7K per turn, read from the prompt cache at a tenth of the price.
 */
export const WORKER_TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'Grep',
  'Glob',
  'Skill',
];

/** Prints what the context meter wrote for the hook (`contextHookReply`), after every tool call. */
const CONTEXT_CAP_HOOKS = {
  PostToolUse: [
    {
      hooks: [
        {
          type: 'command',
          command: 'cat "$GUIDE_CONTEXT_HOOK" 2>/dev/null || true',
        },
      ],
    },
  ],
};

/** How the host starts an MCP broker (`src/tracker/mcp-broker.ts`, `mcp-hub.ts`) on one account and
 *  model. */
export function brokerSpec(profile: Profile, model: string): BrokerSpec {
  const b = backendFor(profile);
  return b.broker(profile, model, backendBin(b));
}

/** What a worker reads on stdin: the session's prompt, and the standing instructions after it when
 *  its CLI cannot take them as a system prompt — the brief's marker line stays first either way. */
export function workerStdin(brief: WorkerBrief): string {
  if (!brief.system || backendFor(brief.profile).systemPrompt) return brief.brief;
  return `${brief.brief}\n${brief.system}`;
}

/** The exact command line one worker runs as. Exported so the assembled argv (and the account
 *  environment with it) can be inspected rather than re-derived by a copy of this function. */
export function workerCommand(brief: WorkerBrief): WorkerCommand {
  return runCommand({
    profile: brief.profile,
    model: brief.model,
    effort: brief.effort,
    cwd: brief.projectRoot,
    tools: WORKER_TOOLS,
    // --max-turns is now the ONLY ceiling on a run: the subprocess timeout this comment used to
    // point at (`DEFAULT_WORKER_TIMEOUT_MS`) is gone, along with every other wall clock on a working
    // agent — a worker is stopped because its task left the lane's state, or because the judge
    // ruled, never because a number ran out. The ceiling that is left is generous for the same
    // reason the 3-minute wall had to go: a task worker spends turns reading the tracker, the code
    // and its checks long before it writes anything, so 40 cut real work off mid-flight.
    maxTurns: 200,
    // THE VALIDATOR DOES NOT EDIT. It reads the work, runs the check and files a verdict — and the
    // only thing that made it a VERIFIER rather than a second worker was the wording of its prompt,
    // which is not a mechanism. A validator that "just fixes the small thing it found" has reviewed
    // its own work, and the receipt it writes is then a receipt for nothing. The editing tools are
    // taken away at the command line, so the rule holds whatever the model decides. Bash stays —
    // it is how the check runs — so this is a wall, not a vacuum: `sed -i` is still reachable, and
    // the prompt still carries the rule. What it buys is that the easy, thoughtless edit is gone.
    denied: brief.role === 'validate' ? VALIDATOR_DENIED_TOOLS : undefined,
    slashCommands: true,
    // Plugins: only the chosen ones (none by default). A worker runs in the tracker's own root, so
    // it inherits whatever that project enables — and the project settings file WINS over
    // `~/.claude`, so switching a plugin off for the user does nothing here. MEASURED 2026-09-18:
    // every recent worker transcript shows the progress-guide Stop hook firing and BLOCKING the turn
    // end ("SESSION NOT COMPLETE — open work (43 open …)"), the same wedge that was timing judges
    // out at 420s. The tracker always has open work, so that hook can only push a finished worker
    // to keep burning turns against the 200-turn ceiling. The LANE decides what a worker runs next,
    // not a hook inside it.
    hooks: CONTEXT_CAP_HOOKS,
    sessionArgs: brief.sessionArgs,
    system: brief.system,
  });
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
  /** The request's first key when it names no page (`help`, `probe`, …), so it is not "unknown". */
  asked?: string;
  body: string;
  /** The call's exit code, or `threw`; absent while it is still running (or was killed). */
  exit?: string;
}

/**
 * Split the tee'd step log into the calls it recorded, one per `# req`, in the order they started.
 * A call's `# req` line is written before it runs and its output after, as one `# res <request>
 * <exit>` record (`withStepLog`) — so concurrent calls interleave headers and results, and each
 * result is paired with the oldest still-open call that made the same request. A `# req` with no
 * result yet is a call still running, or killed mid-call. A result whose `# req` never landed (a
 * request with no payload) is a block of its own.
 */
export function parseStepBlocks(raw: string): StepBlock[] {
  const blocks: StepBlock[] = [];
  const open: { request: string; block: StepBlock }[] = [];
  for (const piece of raw
    .split('--end--\n')
    .flatMap(chunk => chunk.split(/^(?=# re[qs] )/m))) {
    const res = /^# res (\S+) (\S+)\n?/.exec(piece);
    if (res) {
      const [header, request, exit] = res;
      const body = piece.slice(header.length).trim();
      const at = open.findIndex(call => call.request === request);
      if (at === -1) blocks.push({ ...parseRequest(request), body, exit });
      else Object.assign(open.splice(at, 1)[0].block, { body, exit });
      continue;
    }
    const req = /^# req\s+([A-Za-z0-9+/=]+)$/m.exec(piece);
    if (!req) {
      if (piece.trim()) blocks.push({ body: piece.trim() });
      continue;
    }
    // An output right under its header is the shim's older form, which had no `# res`.
    const block = {
      ...parseRequest(req[1]),
      body: piece.replace(req[0], '').trim(),
    };
    blocks.push(block);
    if (!block.body) open.push({ request: req[1], block });
  }
  return blocks;
}

function parseRequest(request: string): Omit<StepBlock, 'body'> {
  try {
    const req = JSON.parse(
      Buffer.from(request, 'base64').toString('utf8'),
    ) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const page = str(req.page);
    return {
      page,
      task: str(req.task),
      asked: page ? undefined : Object.keys(req)[0],
    };
  } catch {
    return {};
  }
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
export type WorkerFootprint =
  'changed' | 'ended' | 'logged' | 'read' | 'silent';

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
  'mcp',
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
export async function readStepLog(stepLog: string): Promise<{
  stepOut: string;
  workedTaskId?: string;
  footprint: WorkerFootprint;
}> {
  let text: string;
  try {
    text = await readFile(stepLog, 'utf8');
  } catch {
    return { stepOut: '', footprint: 'silent' };
  }
  let stepOut = '';
  let workedTaskId: string | undefined;
  const blocks = parseStepBlocks(text);
  for (const block of blocks) {
    if (block.page === 'start' && block.task) workedTaskId = block.task;
    if (block.body) stepOut = block.body;
  }
  return { stepOut, workedTaskId, footprint: footprintOf(blocks) };
}

/**
 * Report every NEW step call in the log since the last read, and fill in the exit of any call in
 * `seen` (everything reported so far, in order) that has finished since. Returns whether anything
 * changed, so the caller can count it as a heartbeat.
 */
export async function drainStepLog(
  stepLog: string,
  seen: readonly StepObservation[],
  report: (step: StepObservation) => void,
): Promise<boolean> {
  let blocks: StepBlock[];
  try {
    blocks = parseStepBlocks(await readFile(stepLog, 'utf8'));
  } catch {
    // Not there yet, or the shim appends while we read. A torn read is not worth a thrown error in
    // a poll timer — the next tick sees the same blocks plus whatever landed since.
    return false;
  }
  let changed = false;
  for (const [i, step] of seen.entries()) {
    const exit = blocks[i]?.exit;
    if (step.exit === undefined && exit !== undefined) {
      step.exit = exit;
      changed = true;
    }
  }
  const at = new Date().toISOString();
  for (const { page, task, asked, exit } of blocks.slice(seen.length)) {
    report({ page, task, asked, exit, at });
    changed = true;
  }
  return changed;
}

/** A reader of what was appended to `file` since the previous call — '' when nothing was, or the
 *  file does not exist yet. Decodes across reads, so a character split between two ticks is whole.
 *  Off the host thread: a sync `openSync` here took 350 ms on a starved machine (real-window
 *  startup, harness.log 2026-10-14). Calls run one after another, so two never read one offset. */
function tailFile(file: string): () => Promise<string> {
  const decoder = new StringDecoder('utf8');
  let offset = 0;
  const readMore = async (): Promise<string> => {
    let handle;
    try {
      handle = await open(file, 'r');
    } catch {
      return '';
    }
    try {
      const { size } = await handle.stat();
      if (size <= offset) return '';
      const buf = Buffer.alloc(size - offset);
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      offset += bytesRead;
      return decoder.write(buf.subarray(0, bytesRead));
    } catch {
      return '';
    } finally {
      await handle.close();
    }
  };
  return serial(readMore);
}

/** `fn`, with each call starting only once the previous one has settled. */
/** The size of a background command's output file and what its tail shows; undefined when it
 *  cannot be read (not created yet, or removed). */
async function readOutputTail(path: string): Promise<Omit<BackgroundReport, 'path'> | undefined> {
  let handle;
  try {
    handle = await open(path, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, 4_096);
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, size - length);
    // oxlint-disable-next-line no-control-regex -- ANSI escapes are what is being removed.
    const text = buf.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    const lastLine = text.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean).at(-1) ?? '';
    const percents = [...text.matchAll(/(\d{1,3}(?:\.\d+)?)\s?%/g)].map(m => Number(m[1])).filter(n => n <= 100);
    return { bytes: size, lastLine, ...(percents.length ? { percent: percents.at(-1) } : {}) };
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

function serial<T>(fn: () => Promise<T>): () => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return () => {
    const next = last.then(fn);
    last = next.catch(() => undefined);
    return next;
  };
}

/** The shell a worker's tool commands run in, to be wrapped: an inherited `CLAUDE_CODE_SHELL`, else
 *  `$SHELL` when it is bash or zsh (all claude accepts), else bash. None on Windows. */
export function workerShell(env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform === 'win32') return undefined;
  return [env.CLAUDE_CODE_SHELL, env.SHELL].find(
    sh => sh && /^(bash|zsh)$/.test(basename(sh)) && existsSync(sh),
  ) ?? '/bin/bash';
}

async function readShells(dir: string): Promise<ShellRecord[]> {
  try {
    return parseShellRecords(await readFile(join(dir, SHELLS_FILE), 'utf8'));
  } catch {
    return [];
  }
}

async function readKept(dir: string): Promise<number[]> {
  try {
    return parseKeptPids(await readFile(join(dir, KEEP_FILE), 'utf8'));
  } catch {
    return [];
  }
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}
