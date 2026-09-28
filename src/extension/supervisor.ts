/**
 * THE SUPERVISOR: the judge every lane asks when a worker is not producing work.
 *
 * TWO EVENTS reach it, and until 2026-09-21 only the first one did:
 *
 *   1. A worker that has STOPPED TALKING while still running — everything down to `subjectTask`.
 *   2. A worker that has EXITED having moved nothing — `ExitFacts` / `ruleOnExit`, at the bottom.
 *      That event used to be answered by the lane itself, with an attempt cap and then with a
 *      growing backoff: both of them ways of spending time instead of deciding anything. The judge
 *      decides it now, and its handoff note is what makes the next run different from the last.
 *
 * The rest of this header is about the first event.
 *
 * It used to be a timer. A worker that made no `guide step` call and wrote no output for ten
 * minutes was SIGTERMed, on the theory that silence means wedged. MEASURED 2026-09-17: a task
 * worker running the full vitest suite (51 files, ~15s of test time on top of a cold vite build,
 * inside an agent turn that had already been reading for minutes) was cut off mid-run, and
 * everything it had not written to the tracker went with it. Slow is what the productive runs look
 * like, and no clock can tell slow from stuck.
 *
 * So nothing is stopped on a clock any more. The silence window is now only how often a quiet
 * worker gets LOOKED AT, and this module is what does the looking:
 *
 *   1. HEURISTICS FIRST — cheap, local, and enough for the common case. Are there processes still
 *      running under the worker (a build, a test run, a big grep)? How long has it been quiet
 *      compared with how long it has been running? Did it ever reach the tracker at all?
 *   2. ESCALATE WHEN INCONCLUSIVE — hand the case file (its step calls, its output, what is running
 *      under it) to a judge agent that reads it and rules in words.
 *
 * SIX POWERS, and the judge is expected to USE them rather than hand the decision back (the user's
 * ruling, 2026-09-17: "judge must be able to deal with the task, inspect, etc. it just thrown a
 * question for user to decide to split that long task or retry. should have decided itself!"). So
 * the judge reads the repo and the task itself, and a question is the LAST resort — for a call only
 * the user can make, not for a call the judge did not want to make:
 *   - keep waiting (the default, and what every failure mode falls back to);
 *   - stop the worker and FREEZE the task: a question is parked on it, which holds it out of the
 *     pool until the user answers. This is the default fate of a stopped run, because a task handed
 *     straight back to the pool is picked up within seconds and fails the same way — the lane spins
 *     on it and nobody is told;
 *   - stop the worker and RELEASE the task back to the pool, for the case the judge can name as a
 *     one-off (a killed tool, a flaky network read) where the next attempt starts clean;
 *   - add context to the task — `enrich` as the `supervisor` caller, which a LIVE worker is
 *     notified of, labelled as the supervisor's handoff and never as the user's;
 *   - SPLIT the task it was working on: a run that goes silent under a task too big to finish in one
 *     is the commonest case there is, and decomposing it is a judgement the judge can make on the
 *     evidence. The parts go back to the pool as subtasks and the parent is handed back with them —
 *     no user round-trip;
 *   - park a question for the user, which is also what a freeze is made of. Only for what the judge
 *     genuinely cannot decide: a scope or product call, not "retry or split?".
 *
 * THE BIAS IS DELIBERATE AND ONE-WAY: every uncertainty resolves to "keep waiting". A supervisor
 * that throws, a judge that will not start, an unparseable ruling, a `ps` that fails, a worker that
 * speaks while the judge reads — all of them keep the worker. The cost of waiting on a wedged
 * worker is one idle lane; the cost of stopping a working one is the work.
 *
 * Nothing here talks to the tracker or to VS Code: the host applies the powers (`index.ts`), this
 * decides. That is what makes every rule below testable without a subprocess.
 */
import { type ChildProcess, execFileSync, spawn } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { setTimeout as sleep } from 'timers/promises';
import type { Profile } from '../shared/protocol.ts';
import type {
  SilenceReport,
  StepObservation,
  WorkerFootprint,
} from './agent-runtime.ts';
import { resolveExecutable } from './exec.ts';
import { disablePluginsArgs } from './plugins.ts';
import type { OpencodeSession, WorkerSession } from './worker-sessions.ts';
import {
  claimWorker,
  judgeRegistryPath,
  liveGroup,
  reapForeignWorkers,
  type ReapDeps,
  releaseWorker,
  type WorkerClaim,
} from './worker-registry.ts';
import { FINDING_KINDS, type FindingKind } from '../tracker/db/messages.ts';
import {
  classifyJudgeRefusal,
  judgeRunError,
  type JudgeRefusalKind,
} from './judge-audit.ts';
import {
  detectSessionLimit,
  limitInLog,
  type SessionLimit,
  untilInWords,
} from './session-limit.ts';

/** One process running under the worker, as `ps` reports it. */
export interface DescendantProc {
  pid: number;
  /** The command line, trimmed — "npx vitest run", "node …/tsc", "rg -n …". */
  command: string;
  /**
   * TRUE WHEN THE PROCESS CONSUMED CPU between two nearby samples of the group — the difference
   * between a run in flight (`vitest run` computing) and a process merely parked on the process
   * table (a hung `docker`, a process waiting on stdin, a watch-mode runner nobody will answer).
   * Also true for a process that first appeared in the SECOND sample: it just started working.
   * Two samples a couple of seconds apart, not spin counts or io-wait heuristics: a build that
   * swings between heavy compute and short IO waits still grows across that gap, while a genuinely
   * stalled process shows no growth at all.
   *
   * MEASURED 2026-09-23: 41 of 554 worker sessions over Sep 10–21 ended in a supervisor stop, and
   * the ordinary shape was a worker deep in a genuine long op being ruled WEDGED on a moderate
   * silence alone. A busy child is the mechanical proof of life that half of the riddle wanted —
   * "is it actually doing something", answered from the process table rather than guessed by a
   * model (user's ruling: "the judge must look INSIDE at what the subject is running, CPU usage,
   * stuck means an exceptional timeout not a moderate one").
   */
  busy: boolean;
  /**
   * The process's accumulated CPU time in `ps`'s OWN words ("0:04.17", "D-00:12:00") — what the
   * judge reads. Deliberately never parsed into milliseconds: it is evidence for a person, and
   * parsing the `time` column in every format BSD and Linux ship it was a bug farm with no owner.
   * `descendantsOf` compares the raw token between its two samples instead of doing arithmetic.
   */
  cpu: string;
}

/** The case file the rules read: the runtime's report plus what the host could see about it. */
export interface SilenceFacts extends SilenceReport {
  /**
   * Processes in the worker's process group, the worker itself excluded.
   *
   * NULL MEANS UNKNOWN, never "none". `ps` can fail (a sandbox, a race with an exiting group), and
   * reading that as "nothing is running" is exactly the mistake that would kill a busy worker. An
   * unknown is escalated to the judge instead, and the judge failing keeps the worker.
   */
  descendants: DescendantProc[] | null;
  /**
   * The tracker's own page for the task the worker was holding (`{"page":"work","task":<id>}`), as
   * text. This is what lets the judge rule ON THE TASK rather than only on the silence: its title,
   * its verify, its work log and its notes WITH THEIR HANDLES — which a split has to carry.
   *
   * Absent when the worker held no task (triage) or when the read failed; the judge is told which.
   */
  taskView?: string;
  /** Why `taskView` is absent when a task WAS held — the tracker's error, or "empty page". Printed in
   *  its place so a judge (and whoever reads its ruling) sees the cause, not a bare "unreadable". */
  taskViewWhy?: string;
  /** Where the worker's own transcript is and how to read it — see `transcriptHints`. Empty when it
   *  could not be located; the judge is told so rather than left to assume there is none. */
  transcripts?: string[];
  /** Where the transcript was looked for when `transcripts` is empty — see `transcriptStore`. */
  transcriptStore?: string;
}

/** One subtask a `split` verdict asks for — the same shape the tracker's `split` page takes. */
export interface SplitPart {
  title: string;
  /** Done-when, concrete enough to check: file paths, line numbers, a test command. */
  verify: string;
  summary?: string;
  /** Note handles (`dx1a2b3c`) from the parent that belong on THIS part. Every handle the parent
   *  carries must appear on at least one part or the tracker refuses the split. */
  notes?: string[];
}

/** What the supervisor decides. `wait` keeps the worker; the other two end it. */
export interface SupervisorVerdict {
  /**
   * - `wait`    — leave it running, look again later.
   * - `stop`    — end the worker and FREEZE the task: a question is parked on it (the judge's, or
   *               one the host writes), which takes it out of the pool until the user answers. A
   *               task whose worker went silent is a task the next worker fails on the same way,
   *               so it waits for a person rather than being re-served in seconds.
   * - `release` — end the worker and hand the task straight back to the pool. ONLY for a silence a
   *               judge can name as a one-off, where the next attempt genuinely starts clean.
   * - `split`   — end the worker and DECOMPOSE the task into `parts`. The tracker creates them as
   *               subtasks and hands the parent back to the pool behind them, so work resumes on a
   *               piece that fits. This is the judge deciding instead of asking, which is the point.
   */
  action: 'release' | 'split' | 'stop' | 'wait';
  /** One sentence, in the supervisor's own words: what it saw and what it decided. Shown on the
   *  lane row and written to the activity feed, so it is written for a person. */
  reason: string;
  /** Context to push onto the task — a running worker is notified of it (see `addTaskContext`).
   *  Use it the way the user would: tell the worker what it appears to be stuck on. */
  note?: string;
  /** The question parked on the task — what a `stop` freezes it with. The judge supplies it when
   *  it has something specific to ask; otherwise the host writes the plain one. Applied after the
   *  worker is gone, never while it runs: parking evicts the holder (see `runQuestion`). */
  question?: { ask: string; summary?: string; verify?: string };
  /** A problem with HOW the task was handled — the brief, the tracker, the lane, the task's own
   *  wording — that is not the task's work. The judge cannot reach the tracker, so the host parks
   *  it for the user (`{"page":"park"}`), exactly as a worker files what it finds. Rides along with
   *  any action, `wait` included: parking does not touch the task, so it never evicts a worker. */
  finding?: { kind: FindingKind; text: string };
  /** The subtasks a `split` creates, in the order they should be worked. Required by that action
   *  and ignored by every other one. */
  parts?: SplitPart[];
  /** How long to wait before looking again (only meaningful with `wait`). */
  recheckMs?: number;
  /** True when a judge agent produced this, false/absent when the heuristics did. The board says
   *  which, because "a model read the transcript" and "no children were running" are different
   *  claims to make about the same run. */
  judged?: boolean;
  /** THE ACCOUNT IS OUT OF BUDGET UNTIL A STATED TIME, and this is which cap and when. Set only by
   *  `limited()`. The host reads it to put the whole PROFILE on hold — every lane, not just this
   *  one — and to fall back to a configured account if there is one (`session-limit.ts`). Absent on
   *  every other verdict, so a host that ignores it just keeps the plain `wait`. */
  limited?: SessionLimit;
  /** THE JUDGE ITSELF COULD NOT BE RUN — its process refused to start (exit code, API error refs
   *  on stderr, a missing binary), which is a fact about the account and its environment, never
   *  about the task it was to judge. Set only by `judgeUnavailable()`, and read by the host exactly
   *  like `limited`: the run's attempt is retracted, and the pairs that refused were remembered
   *  (`judge-audit.ts`) so the next ruling walks past them instead of paying the dead spawn again. */
  judgeRefused?: { kind: JudgeRefusalKind; why: string };
}

/**
 * How long a worker whose children are CONSUMING CPU is left alone before the judge is asked
 * anyway — how long the heuristics themselves keep waiting with a busy process under them.
 *
 * A child burning CPU is the strongest evidence of life this module has: that is what work looks
 * like from outside, and it is read off the process table, not guessed from a clock. So this is an
 * EXCEPTIONAL bar and not a moderate one (it used to be 30 minutes for ANY children, whatever they
 * were doing — the user's point exactly: "stuck means an exceptional timeout, not a moderate one").
 * It is not infinite: a runaway that computes forever without producing a result is real, so past
 * it the run goes to the judge, which now sees the CPU evidence and is told that busy is not a
 * wedge (see `judgePrompt`).
 */
const BUSY_JUDGE_MS = 7_200_000;

/**
 * How long children that are present but NOT consuming CPU are tolerated before the judge is
 * asked. A hung `docker`, a process waiting on stdin and a watch-mode test runner nobody will
 * answer all keep the group populated forever at zero CPU — measured, that IS what a wedged run
 * looks like once you can tell it apart from a slow one. It still takes an exceptional wait to
 * even ASK (an hour and a half, the same bar as `HARD_WEDGE_MS`): a child might be idle for a
 * moment inside a legitimate run, and every reading here answers the same measure, "stuck is an
 * exceptional timeout, not a moderate one".
 */
const FROZEN_JUDGE_MS = 5_400_000;

/**
 * The one case the heuristics will end a run on their own: silence this long with NOTHING running
 * under the worker and no judge available. An hour and a half is chosen to be longer than any
 * plausible single tool call, and it is only reached when the judge could not be asked — with a
 * judge, the ruling is the judge's.
 */
const HARD_WEDGE_MS = 5_400_000;

/** How often a `wait` says to look again by default. */
const RECHECK_MS = 300_000;

/** How long between the two `ps` reads that determine whether each child is consuming CPU. Long
 *  enough that a process that is genuinely computing grows its CPU time in between (a sub-second
 *  window can land entirely inside an IO wait); short enough that a ruling is never held up by it.
 *  The pause only happens when a silence is already being ruled on, which is the rare event. */
const CPU_SAMPLE_GAP_MS = 2_500;

/** `ps -o time=` output, raw: "0:00.01", "1:12.45", possibly "D-00:12:00". Never parsed. */
interface GroupSample {
  command: string;
  cpu: string;
}

/** Read the group once: pid → { command, cpu }, the leader excluded, null when unreadable. */
function readGroup(pid: number): Map<number, GroupSample> | null {
  let out: string;
  try {
    // Workers are spawned `detached`, so pid IS the group id and `-g` lists the whole group: the
    // agent CLI plus every tool it started. `command=` (not `comm=`) keeps the arguments, which is
    // the difference between "node" and "node …/vitest run". `time=` is accumulated CPU time,
    // which is what makes "is this child doing anything" answerable rather than guessed.
    out = execFileSync('ps', ['-o', 'pid=,time=,command=', '-g', String(pid)], {
      encoding: 'utf8',
      timeout: 5_000,
    });
  } catch {
    // An empty group exits non-zero on BSD `ps`, and so does a failure. The two are
    // indistinguishable from here, so both read as UNKNOWN: never as "nothing is running" (2026-09-17:
    // a busy worker was killed over a group read that had actually failed).
    return null;
  }
  const procs = new Map<number, GroupSample>();
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const childPid = Number(match[1]);
    if (childPid === pid) continue;
    procs.set(childPid, { command: match[3].trim(), cpu: match[2] });
  }
  return procs;
}

/**
 * Processes in a worker's group, the leader excluded, with a live reading of whether each child is
 * CONSUMING CPU (two samples, `CPU_SAMPLE_GAP_MS` apart). Null when it cannot be read — see
 * `SilenceFacts.descendants`, where null means unknown and never "none".
 */
export async function descendantsOf(
  pid: number,
  opts?: {
    /** Test seam: how long to wait between the two samples. */
    sampleGapMs?: number;
  },
): Promise<DescendantProc[] | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const first = readGroup(pid);
  if (first === null) return null;
  await sleep(opts?.sampleGapMs ?? CPU_SAMPLE_GAP_MS);
  const second = readGroup(pid);
  if (second === null) {
    // The second read failed after the first succeeded (the group exited between samples, a race).
    // Report what the first read saw and mark every child BUSY: activity cannot be disproved from
    // here, and the one-way bias of this whole module says the uncertainty keeps the worker.
    return [...first].map(([childPid, s]) => ({
      pid: childPid,
      command: s.command,
      cpu: s.cpu,
      busy: true,
    }));
  }
  const procs: DescendantProc[] = [];
  for (const [childPid, s] of second) {
    const before = first.get(childPid);
    procs.push({
      pid: childPid,
      command: s.command,
      cpu: s.cpu,
      // New since the first sample (it just started working) or its accumulated CPU time grew.
      busy: before === undefined || before.cpu !== s.cpu,
    });
  }
  // A child present in the first read and gone by the second EXITED between samples: dropped, not
  // reported — a dead child is not evidence against the worker (rather the opposite).
  return procs;
}

/** The running commands in a sentence, shortened — it goes on the board, beside the lane. */
export function describeChildren(procs: DescendantProc[], max = 3): string {
  const names = procs.slice(0, max).map(p => clamp(p.command, 60));
  const rest = procs.length - names.length;
  return names.join(', ') + (rest > 0 ? ` (+${rest} more)` : '');
}

function clamp(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

function seconds(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 120 ? `${s}s` : `${Math.round(s / 60)}m`;
}

/**
 * THE CHEAP HALF. Returns a verdict when the case is clear, and NULL when it is not — null means
 * "escalate", never "do nothing".
 *
 * Only four situations are clear enough to rule on without reading anything:
 *
 *   - Children are RUNNING and CONSUMING CPU, inside the exceptional bar. This is a run in flight
 *     — what a build, a test run, a long read looks like from the process table — and no clock is
 *     allowed to end it before the judge can see the CPU evidence (`BUSY_JUDGE_MS`).
 *   - Children are present but CONSUMING NOTHING, inside the exceptional bar. That is the hung-tool
 *     case: a group that stays populated at zero CPU is a wedged run, not a slow one, and it is
 *     tolerated only to `FROZEN_JUDGE_MS` before the judge is asked to read it.
 *   - The group is EMPTY and the silence has passed the wedge cap. Nothing is running, nothing has
 *     been said for an hour and a half, and there is no fourth thing this could be.
 *   - The worker has been quiet since before it could have started — a run that never produced a
 *     single byte or step call in that long is a failed spawn, not a slow one.
 *
 * Everything else — an empty group at twenty minutes (an agent between tool calls looks exactly
 * like this: `--output-format text` prints nothing until the end), an unreadable process group, a
 * long run with children still up — is the judge's.
 */
export function heuristicVerdict(
  facts: SilenceFacts,
): null | SupervisorVerdict {
  const { descendants, quietMs, steps } = facts;
  if (descendants === null) return null;
  if (descendants.length > 0) {
    const busy = descendants.some(p => p.busy);
    const count = `${descendants.length} process${descendants.length === 1 ? '' : 'es'}`;
    if (busy) {
      // A child consumed CPU across the two samples: work is in flight. Waiting on a clock is the
      // exact mistake of 2026-09-17 (no clock tells slow from stuck), so this waits up to the
      // EXCEPTIONAL bar, then escalates to a judge that has been shown the CPU numbers and told
      // that busy is not a wedge. Never `stop` from here — ending a computing run is the
      // unrecoverable error.
      if (quietMs < BUSY_JUDGE_MS) {
        return {
          action: 'wait',
          reason: `quiet ${seconds(quietMs)}, but the work is running: ${count} under it and consuming CPU — ${describeChildren(descendants)}`,
          recheckMs: RECHECK_MS,
        };
      }
      return null;
    }
    // Children present, none consuming CPU across the two samples — a group that stays populated
    // at zero CPU is what a hung `docker` or an unanswered watch runner looks like. Tolerated to
    // the same exceptional bar as an empty group, then escalated (never `stop`: freezing is a
    // judge's or an empty-group's call, not a heuristic's).
    if (quietMs < FROZEN_JUDGE_MS) {
      return {
        action: 'wait',
        reason: `quiet ${seconds(quietMs)}, but ${count} still under it and consuming no CPU — not touching it yet, ${describeChildren(descendants)}`,
        recheckMs: RECHECK_MS,
      };
    }
    return null;
  }
  if (quietMs >= HARD_WEDGE_MS) {
    // NEVER `release` from here. Handing the task back to the pool says "this will work next time",
    // and that is a judgement — the heuristics have just established that they cannot read this
    // run at all. Freezing it costs one task's progress until the user looks; re-serving it costs
    // a lane that retries the same wedge every hour.
    const wrote = steps.some(s => s.page !== undefined);
    // The question NAMES THE TASK. Nobody can rule on "retry task:9k83sgv4adfljkyezuta?" — the
    // user said exactly that, 2026-09-17 — and this is the one question shape that reaches them
    // without a judge having written it.
    const headline = /Work: \S+ "([^"]+)"/.exec(facts.taskView ?? '')?.[1];
    return {
      action: 'stop',
      reason: `quiet ${seconds(quietMs)} with nothing running under it and ${wrote ? 'progress recorded on the task' : 'no tracker call at all'} — treating it as wedged`,
      question: {
        ask: `A worker on ${headline ? `the task "${headline}"` : 'this task'} was stopped after ${seconds(quietMs)} of silence — no tracker call, no output, no process running under it${wrote ? '; what it did record is in the work log above' : '; it never reached the tracker, so nothing was recorded'}. No judge was available to read the run, which is the only reason this is being asked of you rather than decided.\n\nShould the task be tried again as it stands, or does something about it need to change first?`,
        summary: 'retry the task, or change it first?',
        verify:
          'the user has said whether this task is retried as-is or reworked',
      },
    };
  }
  return null;
}

/**
 * WHERE THE WORKER'S OWN TRANSCRIPT IS — the thing that actually says what it was doing.
 *
 * The case file carries what the harness saw from outside: step calls, stdout, the process group.
 * None of that shows the worker's reasoning, the tool call it is blocked on, or the error it read
 * three turns ago. Both CLIs keep a full transcript, in completely different places, and NEITHER of
 * them tells the harness where — a `-p` run prints no session id with `--output-format text`. So the
 * path is RECOVERED here (by project directory and modification time) and handed to the judge,
 * which has the read access to open it.
 *
 * The user's ruling, 2026-09-17, answering the very question this replaces: "it must have checked
 * transcripts and decide by itself". Both backends, hence the two branches.
 */
/**
 * The place `transcriptHints` looks: opencode's sqlite file, or claude's per-project directory.
 * Named to the judge when nothing is found there, so "could not be located" says WHERE it looked —
 * the difference between a wrong account directory and a run that never wrote one.
 */
export function transcriptStore(
  opts: Pick<Parameters<typeof transcriptHints>[0], 'backend' | 'configDir' | 'cwd' | 'home'>,
): string {
  const home = opts.home ?? homedir();
  if (opts.backend === 'opencode') return join(home, '.local', 'share', 'opencode', 'opencode.db');
  // claude writes one JSONL per session under a directory named after the working directory, with
  // every non-alphanumeric character replaced by a dash.
  const slug = opts.cwd.replace(/[^a-zA-Z0-9]/g, '-');
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- an EMPTY CLAUDE_CONFIG_DIR means the default, which `??` would keep.
  return join(opts.configDir || join(home, '.claude'), 'projects', slug);
}

export function transcriptHints(opts: {
  backend: Profile['backend'];
  cwd: string;
  /** Epoch ms the run started. A file untouched since well before that belongs to another run. */
  startedAt: number;
  /** The run's `CLAUDE_CONFIG_DIR`. A worker on a non-default account writes its transcripts under
   *  that directory, and looking in `~/.claude` instead is how every such run reached its judge
   *  with "(its transcript could not be located)" (2026-09-26). */
  configDir?: string;
  /** The session the harness recorded when it spawned this run (`recordedSession`). A Claude
   *  record names the run's transcript exactly, so nothing is guessed from the directory. */
  recorded?: OpencodeSession | WorkerSession;
  /** Test seam: the home directory the CLIs store under. */
  home?: string;
  /** Test seam: when a transcript was last written and when it was CREATED. Birth time is what
   *  tells this run's session from a stranger's, and no test can backdate a real file's. */
  statFile?: (path: string) => null | { at: number; born: number };
}): string[] {
  if (opts.backend === 'opencode') {
    // opencode keeps every session in ONE sqlite database (tables: session, session_message,
    // message, part, project, project_directory) rather than a file per run — MEASURED 2026-09-17
    // by reading `.tables` on the file below. So the pointer is a query, not a path.
    const db = transcriptStore(opts);
    if (!existsSync(db)) return [];
    const title = opts.recorded && 'title' in opts.recorded ? opts.recorded.title : undefined;
    return [
      `opencode stores every session in sqlite at ${db}.`,
      title
        ? `Find this run: sqlite3 "${db}" "SELECT id FROM session WHERE title = '${title}'" — the harness spawned this worker under that title.`
        : `Find this run: sqlite3 "${db}" "SELECT id, created_at FROM session ORDER BY created_at DESC LIMIT 5" — the newest session working in ${opts.cwd} is this worker.`,
      `Read it: sqlite3 "${db}" "SELECT m.role, p.type, substr(p.text,1,2000) FROM part p JOIN message m ON m.id = p.message_id WHERE m.session_id = '<id>' ORDER BY p.id DESC LIMIT 40"`,
    ];
  }
  // THE HARNESS KNOWS THE FILE. It chose the session id at spawn and recorded where the CLI writes
  // it, so the directory guess below is only for a run with no record (triage, or one from before
  // the record existed). Other runs write into the same directory at the same time, and the guess
  // has handed a judge the wrong one before (2026-09-17, below).
  if (opts.recorded && 'transcript' in opts.recorded && existsSync(opts.recorded.transcript)) {
    return [
      `claude writes this run's transcript as JSONL. The harness recorded its exact file when it spawned the worker: ${opts.recorded.transcript}`,
      'Read that file and no other: every other file in its directory belongs to another session.',
      'Read the end of it with: tail -c 60000 <path> — each line is one event; the last entries it wrote are what it was doing, and a `tool_use` with no `tool_result` after it is what it is BLOCKED ON.',
    ];
  }
  const dir = transcriptStore(opts);
  let names: string[];
  try {
    names = readdirSync(dir).filter(n => n.endsWith('.jsonl'));
  } catch {
    return [];
  }
  // The five minutes of slack cover a clock skew, not a different session.
  const floor = opts.startedAt - 300_000;
  const files = names
    .map(name => {
      try {
        const st = opts.statFile
          ? opts.statFile(join(dir, name))
          : (({ mtimeMs, birthtimeMs, ctimeMs }) => ({
              at: mtimeMs,
              born: birthtimeMs || ctimeMs,
            }))(statSync(join(dir, name)));
        return st ? { name, at: st.at, born: st.born } : null;
      } catch {
        return null;
      }
    })
    .filter(
      (f): f is { name: string; at: number; born: number } =>
        f !== null && f.at >= floor,
    )
    .sort((a, b) => b.at - a.at);
  if (files.length === 0) return [];
  // THE RUN'S OWN FILE WAS BORN WHEN THE RUN WAS. A `claude -p` worker opens a new session, so a
  // transcript created before this worker started belongs to somebody else — another lane, another
  // window, a person working in the same repo. They all write to this one directory, and offering
  // the newest three by mtime is how a judge came to read a STRANGER'S dead session and rule the
  // live worker a "crashed/orphaned session" (2026-09-17, task aqb4t6 — it was stopped mid-work).
  const own = files.filter(f => f.born >= floor);
  const listed = (own.length > 0 ? own : files).slice(0, 3);
  return [
    `claude writes this run's transcript as JSONL under ${dir}. Most recently written first:`,
    ...listed.map(
      f =>
        `  ${join(dir, f.name)} (started ${new Date(f.born).toISOString()}, last written ${new Date(f.at).toISOString()})`,
    ),
    own.length > 0
      ? 'Those were created after this run started, so one of them is its own.'
      : 'NONE of these was created after this run started — every one of them may belong to another session sharing this directory. Confirm before you trust it (see below), and if you cannot, rule on the tracker and the process list alone.',
    "CONFIRM THE FILE IS THIS RUN'S before you read anything into it: `head -c 4000 <path>` and check the first user message is the harness brief for the task named above. A transcript that ends in a completed tool call and goes quiet is a FINISHED session — somebody else's. This worker is still running (see the pid above), so its transcript cannot have ended.",
    // Worded to stay clear of the provider's `reasoning_extraction` safeguard, same as the worker
    // brief (see `model-refusal.ts`): "what it was thinking" reads as asking for a model's own
    // reasoning, "the last entries it wrote" describes exactly the same lines in the same file.
    'Read the end of one with: tail -c 60000 <path> — each line is one event; the last entries it wrote are what it was doing, and a `tool_use` with no `tool_result` after it is what it is BLOCKED ON.',
  ];
}

/** The judge's one tracker command, on its PATH when the host hands it the tracker CLI. */
/** First line of every judge prompt. The harness-brief prefix keeps the tracker's sweep from filing
 *  it as a user message (`isNonUserPrompt`); `JUDGE lane` names the lane in its transcript, the way
 *  `TASK worker:` / `VALIDATE worker:` name theirs, so per-lane accounting counts judges apart. */
export const JUDGE_BRIEF_MARKER = '[progress-guide harness brief] JUDGE lane — supervisor ruling, not user input';

export const JUDGE_TRACKER_COMMAND = 'guide-show';

/**
 * How to run a command the judge is allowed. The allow-list matches a command by how it STARTS, so
 * `cd <root> && git status` and `git -C <root> status` are denied where `git status` runs — which is
 * how a judge reported "every git read was auto-denied" (supervisor finding, 2026-09-26). It
 * already runs in the workspace; saying so is the fix.
 */
const JUDGE_COMMAND_RULES = [
  `- You are already in the workspace. Run commands bare: \`git status\`, \`jj log\`, \`tail -50 <file>\`. Never \`cd … &&\`, never \`git -C\`: those are denied.`,
  `- Read any task from the tracker with \`${JUDGE_TRACKER_COMMAND} <task-id>\` (e.g. \`${JUDGE_TRACKER_COMMAND} task:abc123\`): its page, criteria and work log. It only reads.`,
  '- You cannot run builds or tests: `vpx tsc`, `npm test`, `vitest` and the like are denied to you. The task\'s worker has a shell and can. A criterion that needs one is checked by the worker, not by you: rule "release" with the exact command in your "note". Never "stop" only because you could not run it.',
];

/**
 * How the judge files a problem with how the task was HANDLED — told in both case files, in words
 * short enough to survive being skimmed (user, 2026-09-25: "it should know of this capability and
 * have a perfect caveman prompt for it").
 */
const FINDING_RULES = [
  '- "finding" = you saw something wrong with HOW this task is being handled, not with the task\'s own work. Bad brief. Wrong lane. Tracker did something odd. Task wording sends workers the wrong way. Same mistake every run. File it: "finding":{"kind":"bug"|"improvement"|"other","text":"<what is wrong, where, how to see it>"}. The harness parks it for the user, who decides if it becomes a task. It rides along with any action and touches nothing else. Nothing wrong with the handling? Leave it out.',
];

/**
 * The case file, written for the judge to read.
 *
 * It is not the judge's only source any more: the judge runs IN THE WORKSPACE with read-only tools
 * (see `judgeCommand`), so it can open the files the run was touching. What it cannot get that way
 * is the tracker's side — so the task's own page is pasted in below, work log and note handles
 * included, and the judge is told to go and look at anything it is unsure about.
 */
export function judgePrompt(facts: SilenceFacts): string {
  const steps = facts.steps.length
    ? facts.steps
        .map(s => `  - ${s.at} ${stepLine(s)}`)
        .join('\n')
    : '  (none — it never reached the tracker)';
  const running =
    facts.descendants === null
      ? '  (could not be read — treat as unknown, not as "nothing is running")'
      : facts.descendants.length === 0
        ? '  (none)'
        : facts.descendants
            .map(
              p =>
                `  - ${p.pid} ${clamp(p.command, 160)} — ${p.busy ? `CONSUMING CPU (${p.cpu})` : `idle (${p.cpu})`}`,
            )
            .join('\n');
  return [
    // The marker the tracker's message queue filters on (`isNonUserPrompt` in `db/messages.ts`).
    // This prompt is delivered on a judge's stdin INSIDE a project the tracker is watching, so
    // without it the sweep records the case file as a message the user wrote and a triage worker
    // is spawned to answer it — which is what happened to `message:p42ux62h7j762zn1dqqj`
    // (the user, 2026-09-17: "i didn't write any messages").
    JUDGE_BRIEF_MARKER,
    '',
    'You are supervising ONE agent worker that has gone silent. Decide what happens to it.',
    '',
    // THE ONE FACT THE JUDGE KEPT GETTING WRONG. A ruling is only ever asked for while the worker
    // process is alive — the runtime asks from inside that run — so "the session crashed", "this is
    // an orphan" and "the run already ended" are not findings, they are misreadings of whatever the
    // judge was looking at (usually another session's transcript). MEASURED 2026-09-17: a worker
    // that had filed a progress line five minutes earlier was ruled "a crashed/orphaned session,
    // not a live one" and stopped mid-task.
    `The worker process (pid ${facts.pid}) IS RUNNING RIGHT NOW — the harness is asking you from`,
    'inside that run. It has not crashed, it is not an orphan, and its session has not ended. The',
    'only question is whether it is MAKING PROGRESS. If your evidence says the session is over, your',
    'evidence is about some other session: say so and rule "wait" rather than ruling on it.',
    '',
    `Lane: ${facts.role}`,
    `Working on: ${facts.subject ?? '(not recorded)'}`,
    `Running for: ${seconds(facts.runningMs)}`,
    `Silent for: ${seconds(facts.quietMs)} (no tracker call, no output)`,
    '',
    'Tracker calls it made, oldest first:',
    steps,
    '',
    'Processes running under it right now, with accumulated CPU time:',
    running,
    '',
    // The task page prints `work_log` in full — every `{"page":"progress"}` entry the run wrote.
    // That log is the run's own account of why it is taking this long, and it is the difference
    // between "silent for 40 minutes" and "silent for 40 minutes, halfway through a migration it
    // said it was starting". The judge is told to read it before it counts the silence against it.
    'The task it is working on, as the tracker has it — READ ITS WORK LOG: those are the progress',
    'reports this run filed itself, and they are the only place it says what it is in the middle of:',
    '---',
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
    facts.taskView?.trim() ||
      `(could not be read${facts.taskViewWhy ? `: ${facts.taskViewWhy}` : ''} — judge on the evidence below alone)`,
    '---',
    '',
    'Its own transcript — open it, this is the evidence the harness cannot summarise:',
    facts.transcripts?.length
      ? facts.transcripts
          .map(l => (l.startsWith(' ') ? l : `  ${l}`))
          .join('\n')
      : `  (its transcript could not be located${facts.transcriptStore ? ` — nothing written since this run started under ${facts.transcriptStore}` : ''})`,
    '',
    'The tail of its output:',
    '---',
    // `claude -p --output-format text` prints NOTHING until the run ends, so a live worker's stdout
    // is always empty. Saying so keeps the judge from reading the blank as a dead run and sends it
    // to the transcript, which is the live output.
    facts.stdoutTail.slice(-6_000) ||
      '(nothing yet — the CLI prints its output only when the run ends; the transcript above is what it is writing now)',
    '---',
    '',
    "The harness's own log for this run (stderr lines, earlier rulings):",
    facts.log.length ? facts.log.slice(-20).map(l => `  ${clamp(l, 400)}`).join('\n') : '  (empty)',
    '',
    'You have read-only access to the repository this run is working in. USE IT before you rule:',
    'open the files the task names, read the test it is trying to pass, check whether the change it',
    'describes is already on disk. A ruling you can point at a file for is worth four you guessed.',
    ...JUDGE_COMMAND_RULES,
    '',
    'What you need to know to judge this:',
    '- Silence is NOT evidence of a wedge. A test suite, a build, a long read or a single long model turn are all minutes of it, and the CLI prints nothing until the run ends.',
    '- A child process CONSUMING CPU is a run in flight: that is the mechanical proof of life, and no amount of silence counts against it (a build computing for an hour is a build working). Only an IDLE child among running ones is worth reading, and even idle-for-a-while is not stuck on this evidence alone. "Stuck" means an exceptional timeout, not a moderate one.',
    '- Stopping a worker loses everything it has not written to the tracker. Waiting on a wedged worker only costs an idle lane.',
    '- So WAIT unless you can point at something in the evidence above that says the run is over or cannot finish.',
    '- YOU ARE THE JUDGE. If the run has to end, decide what happens to the task. Do not park a question because the choice is hard: "retry it, or split it?" is YOUR call, made on the evidence above, and asking it is the one answer that is always wrong.',
    '- Your "reason", "note" and "question" are read LATER, raw, by a person who was not there — the reason on the board, the question by the user, the note by the next worker. Write them in the language of the task and its context (English only when nothing there names another), in plain sentences that need none of the evidence above to be understood.',
    '',
    'Reply with ONE JSON object and nothing else:',
    '{"action":"wait"|"stop"|"release"|"split","reason":"<one sentence a person reads>","note":"<optional: context to push onto the task; a running worker is told about it, so write it as you would to the worker>","parts":[{"title":"...","verify":"...","summary":"...","notes":["dx1a2b3c"]}],"question":"<optional: a decision only the user can make>","finding":{"kind":"bug","text":"<optional: what is wrong with how this task is handled>"},"recheckMs":<optional ms to wait before looking again>}',
    '',
    '- "wait" keeps it running.',
    '- "split" ends it and DECOMPOSES the task into "parts", which become subtasks and go back into the pool in the order you give; the parent follows them. Choose it when the task is simply bigger than one run — a worker that went quiet under a task that names three or four separate pieces of work is the ordinary case, and this is the fix for it. Every part needs a "title" and a "verify" that can be checked (a file path, a test command). If the task page above lists notes, give every handle in it to whichever part it belongs on: "notes":["dx1a2b3c"]. A handle left off every part is refused.',
    '- "release" ends it and hands the task straight back to the pool, to be picked up again within seconds. Only choose it if you can name what made this a ONE-OFF (a tool that was killed, a network read that failed, a machine that was asleep) and why the next attempt starts clean.',
    '- "stop" ends it and FREEZES the task: your "question" (or a plain one if you give none) is parked on it and no worker picks it up until the user answers. Keep it for what only the user can settle — whether the feature is still wanted, which of two designs to take, permission for something destructive. Not for "should this be retried".',
    '- Use "note" when you can see what it is stuck on: that is the one way to help a worker that is still alive. It rides along with any action, so a "split" can also tell the parts what the last run learned.',
    '- Your "note" REPLACES your previous handoff on this task (the note the task page labels `supervisor`), which is retired when yours lands. Carry forward whatever in it still holds, drop what the evidence overturned, and never contradict a USER note: if you disagree with one, say so in "question" with every reason at once.',
    ...FINDING_RULES,
  ].join('\n');
}

/** Read a judge's reply. Anything unreadable returns null, which the caller treats as "wait". */
export function parseVerdict(raw: string): null | SupervisorVerdict {
  const obj = lastVerdictObject(raw);
  if (!obj) return null;
  const action = obj.action;
  if (
    action !== 'wait' &&
    action !== 'stop' &&
    action !== 'release' &&
    action !== 'split'
  )
    return null;
  const reason =
    typeof obj.reason === 'string' && obj.reason.trim()
      ? obj.reason.trim()
      : '';
  if (!reason) return null;
  const note =
    typeof obj.note === 'string' && obj.note.trim()
      ? obj.note.trim()
      : undefined;
  const ask =
    typeof obj.question === 'string' && obj.question.trim()
      ? obj.question.trim()
      : undefined;
  const recheckMs =
    typeof obj.recheckMs === 'number' && Number.isFinite(obj.recheckMs)
      ? obj.recheckMs
      : undefined;
  const parts = readParts(obj.parts);
  const finding = readFinding(obj.finding);
  if (action === 'split' && !parts) {
    // The judge decided the run has to end and the task has to change, but did not write parts the
    // tracker would accept. Ending it is still the ruling — it just has to be a freeze, because a
    // task the judge has called too big is not one to hand straight back to the pool.
    return {
      action: 'stop',
      reason,
      note,
      question: ask ? { ask } : undefined,
      finding,
      judged: true,
    };
  }
  return {
    action,
    reason,
    note,
    finding,
    parts: action === 'split' ? parts : undefined,
    question: ask ? { ask } : undefined,
    recheckMs,
    judged: true,
  };
}

/**
 * The last JSON object in a reply that looks like a verdict.
 *
 * Not `lastIndexOf('{')`: a verdict carrying `parts` CONTAINS objects, and the last brace in it
 * opens the final part, whose slice parses as a part and is not a verdict at all. (That is not a
 * hypothetical — it made every split ruling read as unparseable, which resolves to "wait", which
 * means the judge's decision silently did nothing.) So the braces are matched properly, strings and
 * escapes respected, and the LAST balanced top-level object carrying an `action` wins — a preamble
 * still cannot be mistaken for the ruling.
 */
function lastVerdictObject(raw: string): null | Record<string, unknown> {
  const text = raw.trim();
  if (!text) return null;
  let found: null | Record<string, unknown> = null;
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      if (depth === 0) continue;
      depth--;
      if (depth !== 0 || start === -1) continue;
      try {
        const parsed: unknown = JSON.parse(text.slice(start, i + 1));
        if (typeof parsed === 'object' && parsed !== null && 'action' in parsed)
          found = parsed as Record<string, unknown>;
      } catch {
        /* not a verdict; keep scanning */
      }
      start = -1;
    }
  }
  return found;
}

/** The `parts` of a split, kept only if every one of them is something the tracker would take:
 *  a title and a checkable verify. One bad part invalidates the split — the tracker creates parts
 *  all-or-nothing, so half a decomposition is not a thing that can exist. */
function readParts(value: unknown): SplitPart[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parts: SplitPart[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const part = raw as Record<string, unknown>;
    const title = typeof part.title === 'string' ? part.title.trim() : '';
    const verify = typeof part.verify === 'string' ? part.verify.trim() : '';
    if (!title || !verify) return undefined;
    const summary =
      typeof part.summary === 'string' && part.summary.trim()
        ? part.summary.trim()
        : undefined;
    const notes = Array.isArray(part.notes)
      ? part.notes
          .filter(
            (n): n is string =>
              typeof n === 'string' && NOTE_HANDLE.test(n.trim()),
          )
          .map(n => n.trim())
      : undefined;
    parts.push({
      title,
      verify,
      summary,
      notes: notes?.length ? notes : undefined,
    });
  }
  return parts;
}

/** A finding is kept when it says something; an unknown or missing `kind` is filed as `other`
 *  rather than losing what the judge saw. */
function readFinding(
  value: unknown,
): undefined | { kind: FindingKind; text: string } {
  if (typeof value !== 'object' || value === null) return undefined;
  const { kind, text } = value as Record<string, unknown>;
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const known = (FINDING_KINDS as readonly unknown[]).includes(kind);
  return { kind: known ? (kind as FindingKind) : 'other', text: text.trim() };
}

/** The shape the tracker mints note handles in — `dx` + six hex. Anything else in a part's `notes`
 *  is a hallucinated handle and is dropped rather than sent. */
const NOTE_HANDLE = /^dx[0-9a-f]{6}$/i;

/**
 * WHY THE JUDGE WOULD BE RULING BLIND, or undefined when it has something to read.
 *
 * The task page (title, done-when, work log, notes) and the run's transcript are the only evidence
 * about the WORK; the step timestamps and the stdout tail are evidence about the process. MEASURED
 * 2026-09-26 on task:m364zaqmixba19h8eda2: an exit judge was handed "(could not be read)" for the
 * page and "(could not be located)" for the transcript, ruled from two tracker-call timestamps,
 * and flagged it itself. A judge with neither is not asked — the harness rules on what it can see
 * and says which source was missing and why.
 */
export function blindReason(
  facts: Pick<ExitFacts, 'taskView' | 'taskViewWhy' | 'transcripts' | 'transcriptStore'>,
): string | undefined {
  if (facts.taskView?.trim() || facts.transcripts?.length) return undefined;
  const page = facts.taskViewWhy ?? 'no task was recorded for this run';
  const transcript = facts.transcriptStore
    ? `nothing written since the run started under ${facts.transcriptStore}`
    : 'no transcript store is known for this backend';
  return `the judge would be ruling blind — no task page (${page}) and no transcript (${transcript})`;
}

/**
 * THE RULING. Heuristics first, the judge when they are inconclusive, and "keep waiting" whenever
 * neither can say anything — including when there is no judge to ask at all.
 */
export async function superviseSilence(
  facts: SilenceFacts,
  deps: { judge?: (prompt: string) => Promise<string> },
): Promise<SupervisorVerdict> {
  const quick = heuristicVerdict(facts);
  if (quick) return quick;
  if (!deps.judge) {
    return {
      action: 'wait',
      reason: `quiet ${seconds(facts.quietMs)} and the process probes cannot tell whether it is working — no judge profile is configured, so it is left to run`,
      recheckMs: RECHECK_MS,
    };
  }
  // A live worker is never stopped on a ruling made from nothing; the hard-wedge heuristic above
  // still catches the run that truly went dead.
  const blind = blindReason(facts);
  if (blind) {
    return {
      action: 'wait',
      reason: `quiet ${seconds(facts.quietMs)}; ${blind} — leaving the worker running`,
      recheckMs: RECHECK_MS,
    };
  }
  let raw: string;
  try {
    raw = await deps.judge(judgePrompt(facts));
  } catch (err) {
    return {
      action: 'wait',
      reason: `quiet ${seconds(facts.quietMs)}; the judge could not be run (${err instanceof Error ? err.message : String(err)}) — leaving the worker running`,
      recheckMs: RECHECK_MS,
    };
  }
  const verdict = parseVerdict(raw);
  if (!verdict) {
    // Still `wait` — a running worker is never stopped over a judge that could not be reached. But
    // the reason has to name the CAUSE: "no verdict that could be read" sent whoever read the board
    // looking at the judge's prompt, and the judge had never been asked anything by an account that
    // could answer (2026-09-21).
    const refusal = lockedOutReply(raw);
    // A CAPPED JUDGE IS NOT A REASON TO TOUCH A RUNNING WORKER. The worker has its own budget — it
    // may be on another account entirely — and it is still working; the only thing unavailable is
    // the ruling. So this waits, exactly like the logged-out case, and says which of the two it is.
    // It waits until the RESET rather than the default recheck, because that is when an answer
    // becomes possible again, and it hands the cap up so the host can hold the profile.
    const capped = detectSessionLimit(raw);
    if (capped) {
      return {
        action: 'wait',
        reason:
          `quiet ${seconds(facts.quietMs)}; the judge's account is out of budget, not the worker ` +
          `(it answered "${capped.raw}"${resetWords(capped)}) — leaving the worker running`,
        recheckMs: capped.resetsAt === undefined ? RECHECK_MS : undefined,
        limited: capped,
      };
    }
    return {
      action: 'wait',
      reason: refusal
        ? `quiet ${seconds(facts.quietMs)}; the judge's account is logged out (it answered "${refusal}") — leaving the worker running until someone logs it back in`
        : `quiet ${seconds(facts.quietMs)}; the judge did not return a verdict that could be read — leaving the worker running`,
      recheckMs: RECHECK_MS,
    };
  }
  return verdict;
}

/** How long a judge agent may take before its silence is read as "no verdict". It reads files and
 *  a transcript now, not one prompt, so this is minutes rather than seconds — and the worker it is
 *  judging keeps running the whole time. */
const JUDGE_TIMEOUT_MS = 420_000;

/** Judges still running. A judge is a plain child of the extension host, so a window reload
 *  mid-ruling left it re-parented to launchd — MEASURED 2026-09-25: five `opencode run` judges, each
 *  started 1–3 minutes before an `activating` line in `harness.log`, still running 6–11 h later. */
const liveJudges = new Set<ChildProcess>();

/** How long a judge that was told to stop has before its whole group is SIGKILLed. */
const JUDGE_KILL_GRACE_MS = 3_000;

/** Kill every judge still running — `deactivate` calls this. A judge only reads, so nothing is
 *  lost by cutting it off; its ruling had no host left to receive it anyway. SIGKILL straight away:
 *  a host that is going away cannot wait out a grace period. */
export function stopJudges(): void {
  for (const child of liveJudges) {
    signalJudge(child, 'SIGKILL');
    // Released here, not left to the `exit` handler: the host is going away and may not live to
    // see that event, and a record left behind would name a pid the next activation could reuse.
    if (child.pid) releaseWorker(child.pid, judgeRegistryPath());
  }
  liveJudges.clear();
}

/**
 * Kill every judge a host that is gone left running — a crash, SIGKILL or force-quit skips
 * `deactivate`, so `stopJudges` never ran for them. Activation calls this. Same ownership and
 * pid-reuse rules as `reapForeignWorkers`, but the whole group is SIGKILLed: a judge only reads, so
 * there is no write to cut in half, and opencode sits on a SIGTERM while it sleeps out a 429. The
 * group form only when the pid still leads its group — see `signal` in worker-registry.ts.
 */
export function reapOrphanedJudges(deps: ReapDeps = {}): WorkerClaim[] {
  return reapForeignWorkers({
    terminate: pid => {
      try {
        process.kill(liveGroup(pid) === pid ? -pid : pid, 'SIGKILL');
        return true;
      } catch {
        return false;
      }
    },
    ...deps,
    file: deps.file ?? judgeRegistryPath(),
  });
}

/**
 * End a judge the host gave up on, AND EVERYTHING IT STARTED. A lone `child.kill` reached only the
 * CLI itself: what it had spawned outlived it, and a CLI that sat on the SIGTERM (opencode sleeping
 * out a 429's retry-after) outlived it too. The judge leads its own process group (`detached` in
 * `judgeRunner`), so the group is signalled — SIGTERM first, SIGKILL after the grace, unconditionally:
 * the leader may be gone while a child it started is not. The timer is unref'd so it never holds the
 * host open.
 */
function endJudge(child: ChildProcess): void {
  signalJudge(child, 'SIGTERM');
  setTimeout(() => signalJudge(child, 'SIGKILL'), JUDGE_KILL_GRACE_MS).unref();
}

function signalJudge(child: ChildProcess, sig: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      /* already gone */
    }
  }
}

/**
 * What the judge is allowed to do in the repository: READ, and nothing else.
 *
 * It needs this to rule at all — "is the change it describes already on disk", "what is the test it
 * is trying to pass", "what does its transcript say it is blocked on" are all file reads, and
 * without them the judge is guessing from a stdout tail. Every entry is a read: no Write, no Edit,
 * no `guide` (the tracker is written by the HOST, after the worker is gone — a judge writing to a
 * task its worker still holds would evict it), and no bare `Bash`, which would be all of the above
 * through the back door. Anything not listed is denied outright in non-interactive mode, so a judge
 * that tries is refused rather than left hanging on a prompt.
 */
const JUDGE_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'Bash(tail:*)',
  'Bash(head:*)',
  'Bash(wc:*)',
  'Bash(ls:*)',
  'Bash(jq:*)',
  'Bash(sqlite3:*)',
  'Bash(git log:*)',
  'Bash(git diff:*)',
  'Bash(git status:*)',
  // jj, because that is what several of these repos are actually versioned with (the user's
  // ruling, 2026-09-17) — and "has this change landed already" is a question the history answers
  // faster than the working copy does. Read-only subcommands only: no `new`, `squash`, `abandon`.
  'Bash(jj log:*)',
  'Bash(jj diff:*)',
  'Bash(jj show:*)',
  'Bash(jj status:*)',
  'Bash(jj file show:*)',
  'Bash(jj op log:*)',
  'Bash(jj evolog:*)',
].join(',');

/** Where the tracker CLI lives — the same bundle a worker's `guide` shim execs. */
/** The tools behind `JUDGE_TOOLS`, by name — what the judge's `--tools` loads. */
const JUDGE_TOOL_NAMES = [...new Set(JUDGE_TOOLS.split(',').map(t => t.replace(/\(.*$/, '')))].join(
  ',',
);

export interface JudgeTracker {
  guideCliBin: string;
  nodeBin: string;
}

/**
 * THE TRACKER, READ-ONLY. A judge ruled blind without it (supervisor finding, 2026-09-26: every
 * `node guide-cli.cjs show` was auto-denied, so the judge could not look up the task it was
 * judging, its parent or a sibling). Allowing the CLI itself would hand it `step complete` and
 * every other write through the same prefix, so the shim takes a task id and nothing else and only
 * ever builds a `show` page. The id is checked before it is spliced into the JSON: a quote in it
 * could add a second `"page"` key, and `JSON.parse` keeps the last one.
 */
export function writeJudgeShim(dir: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const shim = join(binDir, JUDGE_TRACKER_COMMAND);
  writeFileSync(
    shim,
    [
      '#!/bin/sh',
      `case "$1" in ''|*[!a-z0-9:]*) echo 'usage: ${JUDGE_TRACKER_COMMAND} <task-id>' >&2; exit 2;; esac`,
      'exec "$GUIDE_NODE_BIN" "$GUIDE_CLI_BIN" step "{\\"page\\":\\"show\\",\\"task\\":\\"$1\\"}"',
    ].join('\n'),
  );
  chmodSync(shim, 0o755);
  return binDir;
}

/**
 * Run a judge agent on the case file: the same CLI a worker runs, with none of a worker's
 * equipment. No `guide` shim (it must not write to the tracker — the host applies the powers), no
 * worker-registry claim (it is not a lane and must not appear on the board as one), no permission
 * bypass (it has nothing to do in the repo). It reads the prompt and answers.
 */
export function judgeRunner(
  profile: Profile,
  model: string,
  opts?: { cwd?: string; timeoutMs?: number; tracker?: JudgeTracker },
): (prompt: string) => Promise<string> {
  const timeoutMs = opts?.timeoutMs ?? JUDGE_TIMEOUT_MS;
  return prompt =>
    new Promise<string>((resolve, reject) => {
      const {
        cmd,
        args,
        env: accountEnv,
      } = judgeCommand(profile, model, { cwd: opts?.cwd, tracker: opts?.tracker });
      // Drop an inherited CLAUDE_CONFIG_DIR first: the profile decides the account, not whatever
      // the extension host happened to be launched with.
      const env = { ...process.env, ...accountEnv };
      if (!accountEnv.CLAUDE_CONFIG_DIR) delete env.CLAUDE_CONFIG_DIR;
      const shimDir = opts?.tracker ? mkdtempSync(join(tmpdir(), 'ph-judge-')) : undefined;
      if (shimDir && opts?.tracker) {
        env.PATH = `${writeJudgeShim(shimDir)}:${env.PATH ?? ''}`;
        env.GUIDE_CLI_BIN = opts.tracker.guideCliBin;
        env.GUIDE_NODE_BIN = opts.tracker.nodeBin;
        if (opts.cwd) {
          env.GUIDE_PROJECT_ROOT = opts.cwd;
          env.GUIDE_DB_DIR = opts.cwd;
        }
      }
      const dropShim = () => {
        if (shimDir) rmSync(shimDir, { recursive: true, force: true });
      };
      const startedAt = Date.now();
      let child: ChildProcess;
      try {
        // IN THE WORKSPACE: the read-only tools above are worth nothing pointed at the extension
        // host's own directory. This is the same tree the worker it is judging is working in.
        // `detached` makes it its own process-group leader, so `endJudge` can reach what it spawns.
        child = spawn(cmd, args, {
          cwd: opts?.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        });
      } catch (err) {
        dropShim();
        reject(
          judgeRunError({
            err: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - startedAt,
          }),
        );
        return;
      }
      liveJudges.add(child);
      // ON DISK TOO: `liveJudges` dies with this host, and a host that crashes skips `stopJudges`.
      // The record is what lets the next activation find the judge (`reapOrphanedJudges`).
      const pid = child.pid;
      if (pid) claimWorker({ pid, role: 'judge', command: cmd, root: opts?.cwd }, judgeRegistryPath());
      child.on('exit', () => {
        dropShim();
        liveJudges.delete(child);
        if (pid) releaseWorker(pid, judgeRegistryPath());
      });
      let out = '';
      // STDERR IS READ, not merely piped. An unread pipe fills at 64KB and the child then blocks
      // on its next write — a judge that "timed out" while it was in fact stuck writing a warning.
      // It is also the only place a CLI says why it refused to start.
      let err = '';
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        endJudge(child);
        reject(
          judgeRunError({
            err: `the judge did not answer within ${Math.round(timeoutMs / 1000)}s`,
            durationMs: Date.now() - startedAt,
          }),
        );
      }, timeoutMs);
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
        if (out.length > 100_000) out = out.slice(-100_000);
      });
      child.stderr?.on('data', (d: Buffer) => {
        err += d.toString();
        if (err.length > 8_000) err = err.slice(-8_000);
        // A CAPPED JUDGE IS ENDED THE MOMENT IT SAYS SO — see `limitInLog`. opencode sleeps on a
        // 429's retry-after instead of exiting, and measured 2026-09-25 two judges in a row sat out
        // the whole 420s timeout that way while the walk's next step was free.
        const limit = done ? undefined : limitInLog(err);
        if (!limit) return;
        done = true;
        clearTimeout(timer);
        endJudge(child);
        reject(
          judgeRunError({
            err: `the judge's account is out of budget: ${limit.raw}`,
            durationMs: Date.now() - startedAt,
            limit,
          }),
        );
      });
      child.on('error', err => {
        dropShim();
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(
          judgeRunError({
            err: err.message,
            durationMs: Date.now() - startedAt,
          }),
        );
      });
      child.on('close', code => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        // A CLI that failed says so on stderr and writes nothing to stdout. Resolving that as an
        // empty answer reported it as "the judge said nothing readable", which is true and useless;
        // the rejection carries the reason the CLI actually gave, with the exit status and the
        // runtime attached so the audit can name them.
        if (!out.trim()) {
          reject(
            judgeRunError({
              err: `the judge exited ${code ?? 'with no status'} without answering${err.trim() ? `: ${err.trim().split('\n').slice(-3).join(' ')}` : ''}`,
              ...(code !== null && code !== undefined
                ? { exitCode: code }
                : {}),
              durationMs: Date.now() - startedAt,
            }),
          );
          return;
        }
        resolve(out);
      });
      child.stdin?.end(prompt + '\n');
    });
}

/** The judge's command line: the one-shot form of each CLI, with READ access to the workspace and
 *  no way to write to it. */
export function judgeCommand(
  profile: Profile,
  model: string,
  opts?: { cwd?: string; tracker?: JudgeTracker },
): { args: string[]; cmd: string; env: Record<string, string> } {
  if (profile.backend === 'opencode') {
    // Same lookup the workers get: an extension host often inherits a PATH without `opencode` in
    // it, and a judge that cannot be spawned is a judge that never rules. opencode has no
    // per-invocation allow-list flag, so its tool access is whatever that install permits — the
    // prompt asks it to read, and the tracker is not reachable from it either way (no `guide` shim
    // on this child's PATH, unlike a worker's).
    const base =
      resolveExecutable('opencode') ?? process.env.OPENCODE_BIN ?? 'opencode';
    // `--print-logs` so a cap, or any other provider error, is said out loud rather than
    // leaving an empty answer and a 0 exit — see `workerCommand` for what that cost.
    return {
      cmd: base,
      args: ['run', '--print-logs', '--model', model],
      env: {},
    };
  }
  const args = [
    '-p',
    '--model',
    model,
    '--output-format',
    'text',
    '--allowedTools',
    opts?.tracker ? `${JUDGE_TOOLS},Bash(${JUDGE_TRACKER_COMMAND}:*)` : JUDGE_TOOLS,
    // `--allowedTools` only gates permission; every tool's schema is still loaded on every turn.
    // MEASURED 2026-09-26: `claude -p` first-turn context 28.7K by default, 17.1K with the tool set
    // narrowed and slash commands off — and 1,796 judge turns ran on the work account since the
    // Friday reset. So the judge is handed only the tools its allow-list names.
    '--tools',
    JUDGE_TOOL_NAMES,
    '--disable-slash-commands',
  ];
  // NOBODY IS THERE TO ANSWER A PERMISSION PROMPT. The default (`--permission-prompts host`) sends
  // anything outside the allow-list above to an SDK host that this spawn does not have, and the
  // judge then waits on an answer that can never arrive — until the timeout kills it. `none` denies
  // it instead, which is the whole intent of an allow-list.
  args.push('--permission-prompts', 'none');
  // AND NO PLUGINS, which is why judges were timing out (MEASURED 2026-09-17, both lanes: "the
  // judge did not answer within 420s"). The judge runs in the tracker's own root, so it inherited
  // the progress-guide plugin — whose Stop hook exists to refuse to let a turn end while the
  // tracker has open work. That is right for a worker and fatal for a judge: it has open work by
  // definition (the very task it is judging), so its ruling was blocked and it was pushed to keep
  // going until it was killed. Measured with the plugin off: 7 seconds. Every plugin is disabled
  // rather than that one, because a judge needs none of them — it reads and rules, and anything
  // that hooks its turn can only stop it from doing that.
  for (const flag of disablePluginsArgs(opts?.cwd)) args.push(flag);
  // The judge runs as the SAME account as the profile it was handed, and an account is a config
  // directory — the CLI has no account flag (claude 2.1.275: `unknown option '--profile'`). Empty
  // means the CLI's own default config, which is selected by NOT setting the variable.
  const configDir = profile.claudeConfigDir ?? '';
  // Resolved the same way the opencode branch above is, and for the same reason workers were:
  // a bare name is looked up in the spawn's inherited PATH, and an extension host that inherited
  // a sandbox-thinned one (no ~/.local/bin) would fail every claude judge with an async ENOENT —
  // a judge that cannot start is a silence nobody rules on. The bare name stays as the fallback.
  const base = resolveExecutable('claude') ?? 'claude';
  return {
    cmd: base,
    args,
    env: configDir ? { CLAUDE_CONFIG_DIR: configDir } : {},
  };
}

/**
 * THE SECOND EVENT THIS MODULE RULES ON: a worker that EXITED having moved nothing.
 *
 * The silence half above is about a run that is still going. This half is its opposite and, until
 * 2026-09-21, it was the one event with no judge at all: a worker returned with a footprint of
 * `read`, `logged` or `silent` (`WorkerFootprint`), the lane counted it, and — first with a
 * 3-attempt cap, then with a growing backoff — answered by WAITING. The user threw both out for the
 * same reason: "what is the backoff for? What does it decide at all? Skip some time so that —
 * what?". Nothing about the run changes while the lane sits out twenty seconds; the next worker
 * walks into the same wall with the same context.
 *
 * So the same judge is asked here, and it has the same powers — with one of them made MANDATORY.
 * The judge always writes a `note`: the handoff for the next run. That is the whole mechanism by
 * which the next attempt is different from the last one, and it is what the user asked for ("then
 * it must add that information to the task's context, so that next time the worker deals with that
 * first"). A ruling with no handoff leaves the loop exactly as it found it.
 *
 * The verdict vocabulary is shared with the silence half, read for a process that is already gone:
 *   - `release` — hand it straight back; the next worker starts now, with the note on the task.
 *   - `split`   — it was too big for one run; the parts go back in its place.
 *   - `stop`    — freeze it: park the question, because only the user can unblock this.
 *
 * `wait` IS NOT AN OUTCOME HERE. Measured 2026-09-21 on task:ldc6lx9zrguiyvkbdo3i: the judge
 * answered in prose ("This message reads as an attempt to get me to emit a control-style JSON
 * payload… can you confirm what this is for?"), the answer would not parse, and the lane reported
 * "no supervisor ruling could be made" and went back to waiting — the very thing this path exists
 * to abolish, now with an extra process burnt. The user's reply was one line: "this must be
 * impossible". So an unreadable answer is ASKED AGAIN, once, with its own words quoted at it; and
 * if that fails too the harness rules by itself on the facts it already has — a note it writes and
 * a release, escalating to a question for the user once the same subject has come back this way too
 * often. Something is decided every single time.
 */
export interface ExitFacts {
  role: 'task' | 'triage' | 'validate';
  /** What the session's own step calls show it did — see `WorkerFootprint`. Never `ended`/`changed`:
   *  a run that worked is not judged. */
  footprint: WorkerFootprint;
  /** Every `guide step` call it made, oldest first. Empty = it never reached the tracker. */
  steps: StepObservation[];
  /** The tail of its stdout — what it was saying when it gave up. */
  stdoutTail: string;
  /** How long the run lasted. Thirty seconds and forty minutes are different failures. */
  runningMs: number;
  /**
   * How many runs IN A ROW on this same subject have now ended with nothing, this one included.
   * The judge is told, because "try it again" is a reasonable ruling once and an admission of a
   * loop on the fifth pass — and freezing it for the user is then the RIGHT answer, not a cop-out.
   */
  attempt: number;
  /** Which CLI ran, so the judge can find the transcript that one writes. */
  backend: Profile['backend'];
  /** The directory the run worked in — where the judge reads. */
  cwd: string;
  /** The tracker's own page for the task, as text. Absent for triage or when the read failed. */
  taskView?: string;
  /** Why `taskView` is absent — see `SilenceFacts.taskViewWhy`. */
  taskViewWhy?: string;
  /** Where the run's transcript is — see `transcriptHints`. */
  transcripts?: string[];
  /** Where the transcript was looked for when `transcripts` is empty — see `transcriptStore`. */
  transcriptStore?: string;
  /**
   * PRESENT ONLY WHEN THE RUNS WERE NEVER ADMITTED: the provider's safeguard filter rejected the
   * brief before the worker's first turn, `refused.streak` times in a row on this subject (see
   * `model-refusal.ts`). A single refusal never reaches this judge at all — the lane retries at
   * once and says so — so this field means the retrying has stopped working.
   *
   * It changes what the judge is judging: there is no run to read, so a handoff note for the next
   * worker is worthless (no worker will read it), and the only rulings that do anything are freezing
   * the subject with a question the USER can act on, or handing it back once more.
   */
  refused?: {
    /** Refusals in a row on this subject, this one included. */
    streak: number;
    /** The provider's label for why, e.g. `reasoning_extraction`. */
    category?: string;
    /** The model that refused, as the lane has it configured. */
    model?: string;
    /** `req_…`, which is what makes it reportable to Anthropic. */
    requestId?: string;
  };
}

/** What the footprint says, in the words a person would use. */
function footprintInWords(footprint: WorkerFootprint): string {
  if (footprint === 'silent')
    return 'it never reached the tracker at all — not one `guide step` call';
  if (footprint === 'read')
    return 'it only READ the tracker (it looked at the task and never wrote anything back)';
  if (footprint === 'logged')
    return 'it wrote a progress line and nothing else — a plan for what it was about to do, filed instead of the doing';
  return `its footprint was "${footprint}"`;
}

/**
 * One tracker call as a case file lists it: the page (or what a page-less call asked for), the
 * task, and how it ended. A call that FAILED says so — a failed `complete` read as a plain
 * `complete` is exactly the result that vanished without trace.
 */
function stepLine(step: StepObservation): string {
  const what = step.page ?? (step.asked ? `{"${step.asked}"}` : '(a request naming no page)');
  const outcome =
    step.exit === undefined
      ? ' — no result recorded (still running, or killed mid-call)'
      : step.exit === '0'
        ? ''
        : ` — FAILED (exit ${step.exit})`;
  return `${what}${step.task ? ` ${step.task}` : ''}${outcome}`;
}

/** The case file for a run that is already over. */
export function exitPrompt(facts: ExitFacts): string {
  const steps = facts.steps.length
    ? facts.steps
        .map(s => `  - ${s.at} ${stepLine(s)}`)
        .join('\n')
    : '  (none — it never reached the tracker)';
  return [
    // Same marker as the silence prompt, and for the same reason: this is delivered on a judge's
    // stdin inside a project the tracker sweeps, and without it the case file is recorded as a
    // message the user wrote.
    JUDGE_BRIEF_MARKER,
    '',
    'An agent worker has just ENDED ITS RUN having accomplished nothing on the tracker. Decide what',
    'happens to the work it was given.',
    '',
    // The mirror image of the silence prompt's standing correction. There, the judge kept reading a
    // live run as finished; here it must not be told to wait for a process that is gone.
    'The worker process is ALREADY GONE. There is nothing to wait for and nothing to interrupt —',
    'the only question is what the NEXT run gets.',
    '',
    `Lane: ${facts.role}`,
    `Working on: ${facts.taskView ? 'the task below' : '(no task page available)'}`,
    `The run lasted: ${seconds(facts.runningMs)}`,
    `What it did: ${footprintInWords(facts.footprint)}`,
    facts.attempt > 1
      ? `THIS IS RUN ${facts.attempt} IN A ROW on this subject that has ended with nothing. The ${facts.attempt - 1} before it were handed back and changed nothing either.`
      : 'This is the first run on this subject that has ended with nothing.',
    '',
    // THE RUN NEVER HAPPENED. Said here, in the case file, because everything above and below it is
    // written for a worker that had a turn and wasted it — and a judge reading that framing against
    // an empty run writes a handoff note to a worker that will never read it.
    ...(facts.refused
      ? [
          `WHY THERE IS NOTHING TO READ: the worker never got a turn. The provider's own safety filter rejected the harness brief before the model saw it${
            facts.refused.category
              ? ` (it labelled it "${facts.refused.category}")`
              : ''
          }, and it has now done so ${facts.refused.streak} times in a row on this subject${
            facts.refused.model ? ` on ${facts.refused.model}` : ''
          }${facts.refused.requestId ? `, most recently request ${facts.refused.requestId}` : ''}.`,
          'The lane retried immediately each time, which is why you are only being asked now. Judge',
          'accordingly:',
          '- This is NOT evidence about the task. Nothing has been tried on it. Do not rule on whether it is too big, blocked or badly written.',
          '- A handoff note changes NOTHING here: no worker is reading it, because no worker is being admitted. Write one anyway (it is required) but keep it to the fact that the requests are being rejected.',
          '- "release" is a bet that the rejection was intermittent. The lane has already made that bet three times.',
          '- "stop" is usually the honest ruling: the only fixes belong to the USER — bind this lane to a different model, or report the rejection to Anthropic with the request id above. Put THAT to them in your question, and say plainly that the task itself is untouched. Nothing has been retried on another model behind their back, and nothing will be.',
          '',
        ]
      : []),
    'Tracker calls it made, oldest first:',
    steps,
    '',
    'The task it was working on, as the tracker has it — READ ITS WORK LOG and its notes; they are',
    'what the last runs left behind, and the note you write joins them:',
    '---',
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
    facts.taskView?.trim() ||
      `(could not be read${facts.taskViewWhy ? `: ${facts.taskViewWhy}` : ''} — judge on the evidence below alone)`,
    '---',
    '',
    'Its own transcript — open it. This is where it says what it could not get past:',
    facts.transcripts?.length
      ? facts.transcripts
          .map(l => (l.startsWith(' ') ? l : `  ${l}`))
          .join('\n')
      : `  (its transcript could not be located${facts.transcriptStore ? ` — nothing written since this run started under ${facts.transcriptStore}` : ''})`,
    '',
    'The tail of its output:',
    '---',
    facts.stdoutTail.slice(-6_000) || '(nothing)',
    '---',
    '',
    'You have read-only access to the repository this run worked in. USE IT: open the files the task',
    'names, read the check it was supposed to make pass, see whether the change is already on disk.',
    'A run that "did nothing" quite often did the work and failed to file it, and that is something',
    'you can see and the harness cannot.',
    ...JUDGE_COMMAND_RULES,
    '',
    'What you need to know to judge this:',
    '- A run ending with nothing is NOT proof the task is impossible. The commonest causes are a task too big to finish in one run, a blocker the run hit and did not write down, and a run that spent its whole turn reading.',
    "- The next worker starts from the task's context and nothing else. Whatever this run learned is lost unless you write it down — that is what your note is for.",
    '- Handing it straight back with no note means the next run repeats this one exactly. If you cannot name what will be different next time, that is a reason to split it or to freeze it, not a reason to retry it.',
    '- Your "reason", "note" and "question" are read LATER, raw, by a person who was not there — the reason on the board, the note by the next worker, the question by the user. Write them in the language of the task and its context (English only when nothing there names another), in plain sentences that need none of this case file to be understood.',
    '',
    'Reply with ONE JSON object and nothing else:',
    '{"action":"release"|"split"|"stop"|"wait","reason":"<one sentence a person reads>","note":"<REQUIRED: the handoff for the next run>","parts":[{"title":"...","verify":"...","summary":"...","notes":["dx1a2b3c"]}],"question":"<only with stop: the decision the user has to make>","finding":{"kind":"bug","text":"<optional: what is wrong with how this task is handled>"}}',
    '',
    '- "note" IS REQUIRED, whatever else you decide. It is pushed onto the task and it is the first thing the next worker reads, so write it TO THAT WORKER: what this run got stuck on, what it already tried, what to do first. Do not repeat what the task page above already says — only what is missing from it.',
    '- Your "note" REPLACES your previous handoff on this task (the note the task page labels `supervisor`), which is retired when yours lands. Carry forward whatever in it still holds, drop what the evidence overturned, and never contradict a USER note: if you disagree with one, say so in "question" with every reason at once.',
    '- "release" hands the task straight back to the pool; a worker picks it up within seconds, now with your note on it. Choose it when you can say what the next run will do differently.',
    '- "split" DECOMPOSES the task into "parts", which become subtasks worked in the order you give, the parent following them. Choose it when the run ran out of turn rather than out of ideas — a task naming three or four separate pieces of work is the ordinary case. Every part needs a "title" and a checkable "verify". If the task page lists note handles, give each one to the part it belongs on ("notes":["dx1a2b3c"]); a handle left off every part is refused.',
    '- "stop" FREEZES the task on your "question" and no worker touches it until the user answers. This is the right ruling for a real blocker only a person can clear — a missing credential, a decision about scope, a destructive change nobody has authorised. It is also the right ruling once retrying has plainly stopped working: a loop nobody is told about is worse than a question.',
    '- "wait" means you could not rule. Prefer any of the three above; there is no run left to wait for.',
    ...FINDING_RULES,
  ].join('\n');
}

/**
 * The judge is out of action for a reason no run can work around: the account it runs under is
 * logged out. The task is frozen — not because of anything about the task, and the question says
 * so in as many words. It is the one honest thing to park: the alternative is a lane re-serving
 * the same task every few seconds against a supervisor that cannot rule on any of it.
 */
function lockedOut(facts: ExitFacts, refusal: string): SupervisorVerdict {
  return {
    action: 'stop',
    reason: `the judge could not rule because its account is logged out — it answered "${refusal}", and it will answer that to every run until someone logs it back in`,
    note: harnessNote(facts),
    question: {
      ask:
        `The judge account is logged out. Every prompt gets the same reply — "${refusal}" — so this run came back ` +
        'unjudged and the next one will too, on every lane. Nothing about the task itself is known to be wrong.\n\n' +
        'Log the account the judge runs under back in (`/login` in that profile), then answer this question to put the task back into the pool.',
      summary: 'the judge account is logged out — log it in?',
      verify:
        'the judge account is logged in again and the user has released this task',
    },
  };
}

/**
 * THE RULING ON AN ENDED RUN. No heuristics half here: "the worker came back with nothing" is
 * already the finding, and the only thing left to decide is what the next run gets — which is a
 * judgement about the task, never about a process. Without a judge the lane is told to look again
 * later, which is the one behaviour this whole change exists to make rare.
 */
/**
 * How many runs in a row may end with nothing before the USER is asked about the task.
 *
 * Not a cap on attempts — the task is never abandoned. It is the point at which "hand it back with
 * a note" has demonstrably stopped working, and a loop nobody is told about is worse than a
 * question (the same rule the judge is given in its own brief).
 */
export const ASK_THE_USER_AFTER = 4;

/**
 * THE JUDGE CANNOT ANSWER BECAUSE NOBODY IS LOGGED IN — and that is not a judge answering badly.
 *
 * Measured 2026-09-21: every judge call for two minutes came back with the four words
 * `Not logged in · Please run /login`, on stdout, so the CLI "answered" and the reply parsed as
 * prose. Read as prose it cost a second call per run (asking a logged-out CLI to try again), and
 * after four runs the user was asked a question about the TASK — is it too big, is it blocked —
 * about a task that was never the problem. The account was.
 *
 * Kept narrow: an auth refusal from the CLI, not any sentence containing the word login. A judge
 * that WROTE about logging in while ruling has an action in its reply, and this is only ever
 * consulted on a reply that had none.
 */
const LOCKED_OUT = [
  /\bnot logged in\b/i,
  /\bplease run \/login\b/i,
  /\binvalid api key\b/i,
  /\bauthentication[_ ]error\b/i,
  /\bcredentials? (?:have )?expired\b/i,
];

/** The auth refusal the judge CLI gave, or undefined when its silence was not an auth refusal. */
export function lockedOutReply(raw: string): string | undefined {
  const text = raw.trim().replace(/\s+/g, ' ');
  return LOCKED_OUT.some(re => re.test(text))
    ? replyTail(text, 200)
    : undefined;
}

/** The tail of the judge's own words, for the log line and for asking it again. */
function replyTail(raw: string, max = 400): string {
  const text = raw.trim().replace(/\s+/g, ' ');
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

/**
 * THE HANDOFF THE HARNESS CAN WRITE WITHOUT A JUDGE.
 *
 * Thin on purpose: it is everything the host actually observed and not one word of diagnosis. A
 * note like this is worth less than a judge's, and it is worth incomparably more than nothing —
 * the next worker at least learns that the last one existed and got nowhere.
 */
function harnessNote(facts: ExitFacts): string {
  const last = facts.steps[facts.steps.length - 1];
  return [
    `A previous run on this ended without changing anything (${footprintInWords(facts.footprint)}).`,
    last
      ? `The last tracker call it made was ${stepLine(last)}.`
      : undefined,
    `It ran for ${seconds(facts.runningMs)}.`,
    facts.attempt > 1
      ? `That is ${facts.attempt} runs in a row on this.`
      : undefined,
    "The supervisor gave no reading of it, so this note is the harness's own:",
    'START BY FINDING OUT WHY THE LAST RUN GOT NOWHERE — read the work log below, and if the task',
    'is too big to finish in one run, split it rather than starting it again.',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * What to do when the judge could not be read AT ALL — never "nothing".
 *
 * Twice through the same subject is bad luck; four times is a system that is not working, and the
 * person who owns it gets asked. Either way the task carries a note it did not have before.
 */
function unjudged(facts: ExitFacts, why: string): SupervisorVerdict {
  const note = harnessNote(facts);
  if (facts.attempt >= ASK_THE_USER_AFTER) {
    return {
      action: 'stop',
      reason: `${why} — and this is run ${facts.attempt} in a row on this subject that ended with nothing, so it is being put to you rather than tried again`,
      note,
      question: {
        ask: `${facts.attempt} runs in a row on this task have ended without changing anything, and the supervisor could not be reached to rule on any of them — ${why}.\n\nWhat should happen to the task next: is it too big, is it blocked on something, or should the lane keep trying?`,
      },
    };
  }
  return {
    action: 'release',
    reason: `${why} — handing it back with what the harness itself could see (run ${facts.attempt} on this subject)`,
    note,
  };
}

/**
 * THE JUDGE COULD NOT BE ASKED AT ALL — its CLI refused to start (exit code, API error refs on
 * stderr, a missing binary). There is no run to read and nothing about the subject to decide,
 * because the same spawn would refuse ANY other case identically: the failure belongs to the
 * account, not to the task.
 *
 * So it gets the `limited` treatment, not the `unjudged` one. MEASURED 2026-09-23: a judge that
 * exited 1 cost four false "run N ended with nothing" notes on a healthy task and parked a
 * question about whether the TASK was too big. `wait` instead: no attempt is counted, no note is
 * written onto the subject, no question is parked, and the refusal is handed up so the host
 * remembers the pair (`judge-audit.ts`) and walks past it next time.
 */
function judgeUnavailable(facts: ExitFacts, why: string): SupervisorVerdict {
  return {
    action: 'wait',
    reason:
      `${why} — a judge that cannot run has read nothing, so run ${facts.attempt} says nothing about ` +
      'the subject either: it is not being counted, nothing was written onto the task, and nothing ' +
      'is asked about it',
    recheckMs: RECHECK_MS,
    judgeRefused: { kind: classifyJudgeRefusal(why), why },
  };
}

/** "resets 5pm (in 42m)", or nothing at all when the CLI named no time — a fragment, so the
 *  sentences that carry it read as sentences whether or not a reset was there to read. */
function resetWords(limit: SessionLimit): string {
  if (!limit.resetLabel && limit.resetsAt === undefined) return '';
  const until =
    limit.resetsAt === undefined ? undefined : untilInWords(limit.resetsAt);
  if (!limit.resetLabel) return `, resets ${until}`;
  return `, resets ${limit.resetLabel}${until ? ` (${until})` : ''}`;
}

/**
 * THE JUDGE'S ACCOUNT IS OUT OF BUDGET UNTIL A STATED TIME — and unlike every other reason a
 * ruling cannot be had, this one ENDS BY ITSELF.
 *
 * So it is neither `lockedOut` (which freezes the subject on a question, because a logged-out
 * account stays logged out until a person acts) nor `unjudged` (which hands the task back with a
 * note and counts the attempt against it). It is a `wait`: the subject keeps its state, the attempt
 * is not counted, and NO note is written onto it — a handoff reading "the last run got nowhere"
 * would be a claim about the subject, and nothing was learned about the subject here.
 *
 * NOTHING IS ASKED OF THE USER. That is the whole correction: this path parked six questions in
 * three minutes asking whether six healthy tasks were too big. A cap needs no decision — it needs
 * the time to pass, or an account the user has already said may be used instead. `limited` carries
 * the cap to the host, which holds the profile and picks the fallback (`session-limit.ts`).
 */
function limited(facts: ExitFacts, limit: SessionLimit): SupervisorVerdict {
  const when = resetWords(limit) || ', and it named no reset time';
  return {
    action: 'wait',
    reason:
      `the judge's account is out of budget, not the task — it answered "${limit.raw}"${when}, ` +
      `so run ${facts.attempt} is not being ruled on and nothing is being asked about the subject`,
    recheckMs: limit.resetsAt === undefined ? RECHECK_MS : undefined,
    limited: limit,
  };
}

/**
 * THE RULING ON AN ENDED RUN. No heuristics half: "the worker came back with nothing" is already
 * the finding, and the only thing left to decide is what the next run gets — a judgement about the
 * task, never about a process.
 *
 * `onRaw` is how the judge's own words reach the log. They were invisible until 2026-09-21, which
 * is why a judge answering in prose looked like a judge saying nothing.
 */
export async function ruleOnExit(
  facts: ExitFacts,
  deps: {
    judge?: (prompt: string) => Promise<string>;
    onRaw?: (note: string) => void;
  },
): Promise<SupervisorVerdict> {
  if (!deps.judge) {
    return unjudged(
      facts,
      'no judge profile is configured to rule on this run',
    );
  }
  // A refused run never had a turn, so it has no transcript by construction and its case file is
  // the refusal itself — that one is still the judge's.
  const blind = facts.refused ? undefined : blindReason(facts);
  if (blind) {
    deps.onRaw?.(`not asked: ${blind}`);
    return unjudged(facts, blind);
  }
  let lastJudgeRefusal: string | undefined;
  const ask = async (prompt: string): Promise<null | string> => {
    try {
      return await deps.judge!(prompt);
    } catch (err) {
      // Keep the refusal: a judge that could not run is an account fact, and the NEXT decision —
      // `wait` instead of `unjudged` — is made off exactly what the CLI said.
      lastJudgeRefusal = `the judge could not be run: ${err instanceof Error ? err.message : String(err)}`;
      deps.onRaw?.(lastJudgeRefusal);
      return null;
    }
  };

  const first = await ask(exitPrompt(facts));
  // ONLY A JUDGE THAT REFUSED TO RUN ENDS HERE. `ask` returns null exactly when the judge threw,
  // and a thrown judge is by construction an account problem (the prompt was never answered — the
  // CLI refused to start) — so nothing was read and nothing was learned about the subject.
  if (first === null) return judgeUnavailable(facts, lastJudgeRefusal!);
  const verdict = parseVerdict(first);
  // NO SECOND ASK, AND NO QUESTION ABOUT THE TASK. A logged-out CLI will say the same four words to
  // every prompt, on every lane, for as long as it is logged out, so asking twice doubles the cost
  // of a ruling nobody can get and the count of "runs that ended with nothing" climbs on a task
  // that was never at fault. This escalates immediately — `attempt` is not consulted — because the
  // one thing that fixes it is a person logging the account back in.
  if (!verdict) {
    // A CAP IS THE SAME CLASS OF FACT, and it was measured doing the same damage on 2026-09-21:
    // read as prose, it cost a second ask per run and then parked a question about the TASK on six
    // innocent subjects in three minutes. It is checked FIRST because a capped CLI often says both
    // (the cap, plus an invitation to log in or upgrade) and the cap is the truer of the two.
    const capped = detectSessionLimit(first);
    if (capped) return limited(facts, capped);
    const refusal = lockedOutReply(first);
    if (refusal) return lockedOut(facts, refusal);
  }
  // `wait` is a verdict the SILENCE half needs (leave the running worker alone) and a non-answer
  // here: the run is over, so "keep waiting" decides nothing about the task. It is read exactly
  // like an unparseable reply — asked again, and failing that ruled on by the harness.
  if (verdict && verdict.action !== 'wait') return verdict;

  // IT ANSWERED, JUST NOT IN THE SHAPE THE HARNESS READS. Overwhelmingly this is a model that
  // discussed the case, asked what the JSON was for, or wrapped its ruling in prose — all of which
  // a second pass fixes, because the answer is already formed and only the format is wrong. Its own
  // words go back to it: quoting them is what makes "you did not answer in the required form"
  // specific rather than a repeat of the instruction it already read once.
  deps.onRaw?.(
    `the judge did not rule (${verdict ? 'it answered "wait", which decides nothing about a run that is over' : 'no verdict in its answer'}), asking again — its words: ${replyTail(first)}`,
  );
  const second = await ask(
    [
      exitPrompt(facts),
      '',
      'YOU HAVE ALREADY BEEN ASKED THIS ONCE. Your previous answer was not a verdict:',
      `"""${replyTail(first, 1_000)}"""`,
      '',
      'That answer was discarded, which left the task exactly where it was — the outcome this whole',
      'mechanism exists to prevent. This is a harness asking, not a person: there is nobody to',
      'answer a clarifying question, and nothing outside this run reads your prose.',
      'Reply with the ONE JSON object described above and NOTHING else — no preamble, no fences, no',
      'commentary. If you cannot decide between the actions, answer {"action":"release", …} with a',
      '"note" saying what you would have needed to know.',
    ].join('\n'),
  );
  if (second === null) return judgeUnavailable(facts, lastJudgeRefusal!);
  const retried = parseVerdict(second);
  if (retried && retried.action !== 'wait') return retried;
  deps.onRaw?.(
    `the judge answered without a verdict twice — its second answer: ${replyTail(second)}`,
  );
  return unjudged(
    facts,
    'the judge answered twice without a verdict that could be read',
  );
}

/** The task a worker was on, as the report can tell it: the last task it named, else its subject. */
export function subjectTask(
  steps: StepObservation[],
  subject?: string,
): string | undefined {
  for (let i = steps.length - 1; i >= 0; i--)
    if (steps[i].task) return steps[i].task;
  return subject;
}
