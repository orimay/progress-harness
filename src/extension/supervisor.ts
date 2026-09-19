/**
 * THE SUPERVISOR: what happens when a worker stops talking.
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
 *   - add context to the task — `enrich` with `fromUser`, which a LIVE worker is notified of, so
 *     the supervisor can tell a worker what it seems to be stuck on exactly as the user would;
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
import { existsSync, readdirSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { Profile } from '../shared/protocol.ts';
import type { SilenceReport, StepObservation } from './agent-runtime.ts';
import { resolveExecutable } from './exec.ts';
import { disablePluginsArgs } from './plugins.ts';

/** One process running under the worker, as `ps` reports it. */
export interface DescendantProc {
  pid: number;
  /** The command line, trimmed — "npx vitest run", "node …/tsc", "rg -n …". */
  command: string;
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
  /** Where the worker's own transcript is and how to read it — see `transcriptHints`. Empty when it
   *  could not be located; the judge is told so rather than left to assume there is none. */
  transcripts?: string[];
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
  /** The subtasks a `split` creates, in the order they should be worked. Required by that action
   *  and ignored by every other one. */
  parts?: SplitPart[];
  /** How long to wait before looking again (only meaningful with `wait`). */
  recheckMs?: number;
  /** True when a judge agent produced this, false/absent when the heuristics did. The board says
   *  which, because "a model read the transcript" and "no children were running" are different
   *  claims to make about the same run. */
  judged?: boolean;
}

/**
 * How long a worker with ACTIVE CHILD PROCESSES is left alone before the judge is asked anyway.
 *
 * A build or a test run under a worker is the normal reason for a long silence, and the
 * heuristics say so. But a child process is not proof of progress either: a hung `docker`, a
 * process waiting on stdin, a watch-mode test runner nobody will ever answer all keep the group
 * populated forever. So "something is running" buys generous time, not unlimited time.
 */
const LONG_RUN_MS = 1_800_000;

/**
 * The one case the heuristics will end a run on their own: silence this long with NOTHING running
 * under the worker and no judge available. An hour and a half is chosen to be longer than any
 * plausible single tool call, and it is only reached when the judge could not be asked — with a
 * judge, the ruling is the judge's.
 */
const HARD_WEDGE_MS = 5_400_000;

/** How often a `wait` says to look again by default. */
const RECHECK_MS = 300_000;

/** Processes in a worker's group, the leader excluded. Null when it cannot be read — see
 *  `SilenceFacts.descendants`. */
export function descendantsOf(pid: number): DescendantProc[] | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let out: string;
  try {
    // Workers are spawned `detached`, so pid IS the group id and `-g` lists the whole group: the
    // agent CLI plus every tool it started. `command=` (not `comm=`) keeps the arguments, which is
    // the difference between "node" and "node …/vitest run".
    out = execFileSync('ps', ['-o', 'pid=,command=', '-g', String(pid)], {
      encoding: 'utf8',
      timeout: 5_000,
    });
  } catch {
    // An empty group exits non-zero on BSD `ps`, and so does a failure. The two are
    // indistinguishable from here, so both read as UNKNOWN: never as "nothing is running".
    return null;
  }
  const procs: DescendantProc[] = [];
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const childPid = Number(match[1]);
    if (childPid === pid) continue;
    procs.push({ pid: childPid, command: match[2].trim() });
  }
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
 * Only three situations are clear enough to rule on without reading anything:
 *
 *   - Something is RUNNING under the worker and the silence is still within a plausible build or
 *     test run. That is what work looks like from outside; leave it.
 *   - The group is EMPTY and the silence has passed the wedge cap. Nothing is running, nothing has
 *     been said for an hour and a half, and there is no fourth thing this could be.
 *   - The worker has been quiet since before it could have started — a run that never produced a
 *     single byte or step call in that long is a failed spawn, not a slow one.
 *
 * Everything else — an empty group at twenty minutes (an agent between tool calls looks exactly
 * like this: `--output-format text` prints nothing until the end), an unreadable process group, a
 * long run with children still up — is the judge's.
 */
export function heuristicVerdict(facts: SilenceFacts): null | SupervisorVerdict {
  const { descendants, quietMs, steps } = facts;
  if (descendants === null) return null;
  if (descendants.length > 0) {
    if (quietMs < LONG_RUN_MS) {
      return {
        action: 'wait',
        reason: `quiet ${seconds(quietMs)}, but ${descendants.length} process${descendants.length === 1 ? '' : 'es'} still running under it — ${describeChildren(descendants)}`,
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
        ask: `A worker on ${headline ? `the task "${headline}"` : 'this task'} went ${seconds(quietMs)} without a tracker call or a byte of output, with no process running under it, and was stopped${wrote ? ' — what it did record is in the work log above' : ' — it never reached the tracker, so nothing was recorded'}. No judge was available to read the run, which is the only reason this is being asked of you rather than decided. Should this task be tried again as it stands, or does something about it need to change first?`,
        summary: 'retry the task, or change it first?',
        verify: 'the user has said whether this task is retried as-is or reworked',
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
export function transcriptHints(opts: {
  backend: Profile['backend'];
  cwd: string;
  /** Epoch ms the run started. A file untouched since well before that belongs to another run. */
  startedAt: number;
  /** Test seam: the home directory the CLIs store under. */
  home?: string;
  /** Test seam: when a transcript was last written and when it was CREATED. Birth time is what
   *  tells this run's session from a stranger's, and no test can backdate a real file's. */
  statFile?: (path: string) => { at: number; born: number } | null;
}): string[] {
  const home = opts.home ?? homedir();
  if (opts.backend === 'opencode') {
    // opencode keeps every session in ONE sqlite database (tables: session, session_message,
    // message, part, project, project_directory) rather than a file per run — MEASURED 2026-09-17
    // by reading `.tables` on the file below. So the pointer is a query, not a path.
    const db = join(home, '.local', 'share', 'opencode', 'opencode.db');
    if (!existsSync(db)) return [];
    return [
      `opencode stores every session in sqlite at ${db}.`,
      `Find this run: sqlite3 "${db}" "SELECT id, created_at FROM session ORDER BY created_at DESC LIMIT 5" — the newest session working in ${opts.cwd} is this worker.`,
      `Read it: sqlite3 "${db}" "SELECT m.role, p.type, substr(p.text,1,2000) FROM part p JOIN message m ON m.id = p.message_id WHERE m.session_id = '<id>' ORDER BY p.id DESC LIMIT 40"`,
    ];
  }
  // claude writes one JSONL per session under a directory named after the working directory, with
  // every non-alphanumeric character replaced by a dash.
  const slug = opts.cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const dir = join(home, '.claude', 'projects', slug);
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
    .filter((f): f is { name: string; at: number; born: number } => f !== null && f.at >= floor)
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
    'Read the end of one with: tail -c 60000 <path> — each line is one event; the last assistant entries are what it was thinking, and a `tool_use` with no `tool_result` after it is what it is BLOCKED ON.',
  ];
}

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
        .map(s => `  - ${s.at} ${s.page ?? '(unknown page)'}${s.task ? ` ${s.task}` : ''}`)
        .join('\n')
    : '  (none — it never reached the tracker)';
  const running =
    facts.descendants === null
      ? '  (could not be read)'
      : facts.descendants.length === 0
        ? '  (none)'
        : facts.descendants.map(p => `  - ${p.pid} ${clamp(p.command, 160)}`).join('\n');
  return [
    // The marker the tracker's message queue filters on (`isNonUserPrompt` in `db/messages.ts`).
    // This prompt is delivered on a judge's stdin INSIDE a project the tracker is watching, so
    // without it the sweep records the case file as a message the user wrote and a triage worker
    // is spawned to answer it — which is what happened to `message:p42ux62h7j762zn1dqqj`
    // (the user, 2026-09-17: "i didn't write any messages").
    '[progress-guide harness brief] supervisor judge — not user input',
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
    'Processes running under it right now:',
    running,
    '',
    // The task page prints `work_log` in full — every `{"page":"progress"}` entry the run wrote.
    // That log is the run's own account of why it is taking this long, and it is the difference
    // between "silent for 40 minutes" and "silent for 40 minutes, halfway through a migration it
    // said it was starting". The judge is told to read it before it counts the silence against it.
    'The task it is working on, as the tracker has it — READ ITS WORK LOG: those are the progress',
    'reports this run filed itself, and they are the only place it says what it is in the middle of:',
    '---',
    facts.taskView?.trim() || '(could not be read — judge on the evidence below alone)',
    '---',
    '',
    'Its own transcript — open it, this is the evidence the harness cannot summarise:',
    facts.transcripts?.length
      ? facts.transcripts.map(l => (l.startsWith(' ') ? l : `  ${l}`)).join('\n')
      : '  (its transcript could not be located)',
    '',
    'The tail of its output:',
    '---',
    facts.stdoutTail.slice(-6_000) || '(nothing)',
    '---',
    '',
    'You have read-only access to the repository this run is working in. USE IT before you rule:',
    'open the files the task names, read the test it is trying to pass, check whether the change it',
    'describes is already on disk. A ruling you can point at a file for is worth four you guessed.',
    '',
    'What you need to know to judge this:',
    '- Silence is NOT evidence of a wedge. A test suite, a build, a long read or a single long model turn are all minutes of it, and the CLI prints nothing until the run ends.',
    '- Stopping a worker loses everything it has not written to the tracker. Waiting on a wedged worker only costs an idle lane.',
    '- So WAIT unless you can point at something in the evidence above that says the run is over or cannot finish.',
    '- YOU ARE THE JUDGE. If the run has to end, decide what happens to the task. Do not park a question because the choice is hard: "retry it, or split it?" is YOUR call, made on the evidence above, and asking it is the one answer that is always wrong.',
    '',
    'Reply with ONE JSON object and nothing else:',
    '{"action":"wait"|"stop"|"release"|"split","reason":"<one sentence a person reads>","note":"<optional: context to push onto the task; a running worker is told about it, so write it as you would to the worker>","parts":[{"title":"...","verify":"...","summary":"...","notes":["dx1a2b3c"]}],"question":"<optional: a decision only the user can make>","recheckMs":<optional ms to wait before looking again>}',
    '',
    '- "wait" keeps it running.',
    '- "split" ends it and DECOMPOSES the task into "parts", which become subtasks and go back into the pool in the order you give; the parent follows them. Choose it when the task is simply bigger than one run — a worker that went quiet under a task that names three or four separate pieces of work is the ordinary case, and this is the fix for it. Every part needs a "title" and a "verify" that can be checked (a file path, a test command). If the task page above lists notes, give every handle in it to whichever part it belongs on: "notes":["dx1a2b3c"]. A handle left off every part is refused.',
    '- "release" ends it and hands the task straight back to the pool, to be picked up again within seconds. Only choose it if you can name what made this a ONE-OFF (a tool that was killed, a network read that failed, a machine that was asleep) and why the next attempt starts clean.',
    '- "stop" ends it and FREEZES the task: your "question" (or a plain one if you give none) is parked on it and no worker picks it up until the user answers. Keep it for what only the user can settle — whether the feature is still wanted, which of two designs to take, permission for something destructive. Not for "should this be retried".',
    '- Use "note" when you can see what it is stuck on: that is the one way to help a worker that is still alive. It rides along with any action, so a "split" can also tell the parts what the last run learned.',
  ].join('\n');
}

/** Read a judge's reply. Anything unreadable returns null, which the caller treats as "wait". */
export function parseVerdict(raw: string): null | SupervisorVerdict {
  const obj = lastVerdictObject(raw);
  if (!obj) return null;
  const action = obj.action;
  if (action !== 'wait' && action !== 'stop' && action !== 'release' && action !== 'split')
    return null;
  const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : '';
  if (!reason) return null;
  const note = typeof obj.note === 'string' && obj.note.trim() ? obj.note.trim() : undefined;
  const ask =
    typeof obj.question === 'string' && obj.question.trim() ? obj.question.trim() : undefined;
  const recheckMs =
    typeof obj.recheckMs === 'number' && Number.isFinite(obj.recheckMs) ? obj.recheckMs : undefined;
  const parts = readParts(obj.parts);
  if (action === 'split' && !parts) {
    // The judge decided the run has to end and the task has to change, but did not write parts the
    // tracker would accept. Ending it is still the ruling — it just has to be a freeze, because a
    // task the judge has called too big is not one to hand straight back to the pool.
    return { action: 'stop', reason, note, question: ask ? { ask } : undefined, judged: true };
  }
  return {
    action,
    reason,
    note,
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
function lastVerdictObject(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  if (!text) return null;
  let found: Record<string, unknown> | null = null;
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
      typeof part.summary === 'string' && part.summary.trim() ? part.summary.trim() : undefined;
    const notes = Array.isArray(part.notes)
      ? part.notes
          .filter((n): n is string => typeof n === 'string' && NOTE_HANDLE.test(n.trim()))
          .map(n => n.trim())
      : undefined;
    parts.push({ title, verify, summary, notes: notes?.length ? notes : undefined });
  }
  return parts;
}

/** The shape the tracker mints note handles in — `dx` + six hex. Anything else in a part's `notes`
 *  is a hallucinated handle and is dropped rather than sent. */
const NOTE_HANDLE = /^dx[0-9a-f]{6}$/i;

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
      reason: `quiet ${seconds(facts.quietMs)} and the heuristics cannot tell whether it is working — no judge profile is configured, so it is left to run`,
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
    return {
      action: 'wait',
      reason: `quiet ${seconds(facts.quietMs)}; the judge did not return a verdict that could be read — leaving the worker running`,
      recheckMs: RECHECK_MS,
    };
  }
  return verdict;
}

/** How long a judge agent may take before its silence is read as "no verdict". It reads files and
 *  a transcript now, not one prompt, so this is minutes rather than seconds — and the worker it is
 *  judging keeps running the whole time. */
const JUDGE_TIMEOUT_MS = 420_000;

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

/**
 * Run a judge agent on the case file: the same CLI a worker runs, with none of a worker's
 * equipment. No `guide` shim (it must not write to the tracker — the host applies the powers), no
 * worker-registry claim (it is not a lane and must not appear on the board as one), no permission
 * bypass (it has nothing to do in the repo). It reads the prompt and answers.
 */
export function judgeRunner(
  profile: Profile,
  model: string,
  opts?: { cwd?: string; timeoutMs?: number },
): (prompt: string) => Promise<string> {
  const timeoutMs = opts?.timeoutMs ?? JUDGE_TIMEOUT_MS;
  return prompt =>
    new Promise<string>((resolve, reject) => {
      const { cmd, args, env: accountEnv } = judgeCommand(profile, model, { cwd: opts?.cwd });
      // Drop an inherited CLAUDE_CONFIG_DIR first: the profile decides the account, not whatever
      // the extension host happened to be launched with.
      const env = { ...process.env, ...accountEnv };
      if (!accountEnv.CLAUDE_CONFIG_DIR) delete env.CLAUDE_CONFIG_DIR;
      let child: ChildProcess;
      try {
        // IN THE WORKSPACE: the read-only tools above are worth nothing pointed at the extension
        // host's own directory. This is the same tree the worker it is judging is working in.
        child = spawn(cmd, args, { cwd: opts?.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      let out = '';
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* already gone */
        }
        reject(new Error(`the judge did not answer within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
        if (out.length > 100_000) out = out.slice(-100_000);
      });
      child.on('error', err => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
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
  opts?: { cwd?: string },
): { args: string[]; cmd: string; env: Record<string, string> } {
  if (profile.backend === 'opencode') {
    // Same lookup the workers get: an extension host often inherits a PATH without `opencode` in
    // it, and a judge that cannot be spawned is a judge that never rules. opencode has no
    // per-invocation allow-list flag, so its tool access is whatever that install permits — the
    // prompt asks it to read, and the tracker is not reachable from it either way (no `guide` shim
    // on this child's PATH, unlike a worker's).
    const base = resolveExecutable('opencode') ?? process.env.OPENCODE_BIN ?? 'opencode';
    return { cmd: base, args: ['run', '--model', model], env: {} };
  }
  const args = ['-p', '--model', model, '--output-format', 'text', '--allowedTools', JUDGE_TOOLS];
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
  return { cmd: 'claude', args, env: configDir ? { CLAUDE_CONFIG_DIR: configDir } : {} };
}

/** The task a worker was on, as the report can tell it: the last task it named, else its subject. */
export function subjectTask(steps: StepObservation[], subject?: string): string | undefined {
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i].task) return steps[i].task;
  return subject;
}
