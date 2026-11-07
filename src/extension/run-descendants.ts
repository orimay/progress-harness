/**
 * ── WHAT A WORKER STARTED, STOPPED WHEN ITS RUN ENDS ────────────────────────────────────────────
 *
 * The group SIGTERM in `agent-runtime.ts` only reaches processes still in the worker's process
 * group, and the ones that leak are exactly the ones that are not. MEASURED 2026-09-26
 * (`.guide/audits/process-audit-2026-09-26.md`): 12 `browsebot-cli` daemons, each leading its OWN
 * group with a Chrome tree under it, and 8 dev servers sitting in the group of the claude Bash-tool
 * shell that started them — all re-parented to launchd once the worker that started them exited,
 * some of them 25 days old. macOS will not show another process's environment (`ps -E` prints
 * nothing), so a marker variable cannot find them afterwards either.
 *
 * So the tree is SAMPLED while the run is alive — every process whose parent chain reaches the
 * worker, or reaches a process already seen, keyed by pid AND start time so a recycled pid is never
 * mistaken for one — and whatever is still alive when the run ends is sent SIGTERM. A process that
 * lives and dies between two samples is missed, which costs nothing: it is already gone.
 */
import { execFile } from '../shared/low-priority.ts';
import { SEED } from '../tracker/recipes/seed.ts';
import { mkdir, readdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

/** How often the process table is read while a worker runs. */
export const DESCENDANT_POLL_MS = 3_000;

export interface ProcRow {
  pid: number;
  ppid: number;
  /** The process group — survives re-parenting. Absent on Windows, which has none. */
  pgid?: number;
  /** `ps -o stat=` — `R…` is runnable. Absent on Windows. */
  state?: string;
  /** `ps -o lstart=`, raw — only ever compared, never parsed. */
  started: string;
  command: string;
}

// `stat` optional: a row without it (an older `ps` format) still parses, its state unknown.
const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\S+)\s+)?(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/;

export function parseProcessTable(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of out.split('\n')) {
    const m = ROW.exec(line);
    if (m)
      rows.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        pgid: Number(m[3]),
        ...(m[4] ? { state: m[4] } : {}),
        started: m[5],
        command: m[6],
      });
  }
  return rows;
}

/** Windows has no `ps`, and Node no process listing: one CIM query, one row per process, the
 *  start time as UTC ISO so it reads like `lstart` does — compared raw, parsed by `startedMs`. */
const WIN_TABLE =
  'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToUniversalTime().ToString(\'yyyy-MM-ddTHH:mm:ssZ\')) $($_.CommandLine)" }';

const WIN_ROW = /^\s*(\d+)\s+(\d+)\s+(\d{4}-\d\d-\d\dT[\d:]+Z)\s?(.*)$/;

export function parseWindowsTable(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = WIN_ROW.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), started: m[3], command: m[4] });
  }
  return rows;
}

/**
 * How many times a failed reading is tried. MEASURED 2026-10-03: under 16 parallel runs of
 * `agent-runtime.test.ts` one `ps -axo` took 4.6 s, and readings ran into the 5 s timeout it had
 * then. A null sample left a short run with none, and a null reap stopped nothing — the leftovers
 * ran on. So the timeout is 15 s, and a failed reading is tried again at once.
 */
const READ_TRIES = 3;

/** The whole process table, or null when `READ_TRIES` readings failed (never "no processes"). */
export async function readProcessTable(): Promise<null | ProcRow[]> {
  for (let tries = 0; tries < READ_TRIES; tries++) {
    const rows = await readProcessTableOnce();
    if (rows) return rows;
  }
  return null;
}

function readProcessTableOnce(): Promise<null | ProcRow[]> {
  const win = process.platform === 'win32';
  return new Promise(resolve => {
    execFile(
      win ? 'powershell.exe' : 'ps',
      win ? ['-NoProfile', '-NonInteractive', '-Command', WIN_TABLE] : ['-axo', 'pid=,ppid=,pgid=,stat=,lstart=,command='],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 15_000 },
      (err, out) => resolve(err ? null : win ? parseWindowsTable(out) : parseProcessTable(out)),
    );
  });
}

/** When a row's process started, in ms — `lstart` is local time, the Windows form is UTC. */
export function startedMs(row: ProcRow): number {
  return Date.parse(row.started);
}

/** The OS's own services: launchd starts them all day, and no worker ever does. */
const OS_OWNED = /^(\/System\/|\/usr\/libexec\/|\/usr\/sbin\/|\/sbin\/|[A-Z]:\\Windows\\)/i;

/**
 * Processes nobody owns any more, started at or after `since`: the parent is gone, or is the init
 * process / a user-session reaper that adopted it. This is where `nohup yes &` from a worker's Bash
 * call ends up — re-parented before the host's 3 s sample ever sees it as the worker's. The user's
 * own apps land here too, so this is a list for a reader to judge, never something to kill blind.
 * A parent younger than its child is a recycled pid: the real parent is gone.
 */
export function orphansSince(rows: ProcRow[], since: number, self = process.pid): ProcRow[] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  return rows.filter(row => {
    if (row.pid === self || row.pid <= 4) return false;
    const at = startedMs(row);
    if (!(at >= since) || outlivesRun(row.command) || OS_OWNED.test(row.command)) return false;
    const parent = byPid.get(row.ppid);
    return (
      row.ppid <= 1 ||
      parent === undefined ||
      startedMs(parent) > at ||
      /(^|\/)(launchd|init|systemd)(\s|$)/.test(parent.command)
    );
  });
}

/** A tracker SurrealDB's command line; the group is its store path. */
const TRACKER_DAEMON = /\bsurreal\b.*\bstart\b.*\bsurrealkv:(\S+\/\.guide\/db)\b/;

/**
 * Processes that must outlive the run that happened to start them. A project's tracker SurrealDB
 * is spawned `detached` by the first `guide` call that finds it down — often a worker's — and is
 * shared by every lane and window on that root. A scratch one under the temp dir is a test fixture
 * and is reaped like anything else. The checkspace warmer (`tracker/checkspace.ts`) is left to
 * finish its copy: it removes its own lock when it does.
 */
export function outlivesRun(command: string): boolean {
  if (new RegExp(`\\b${SEED.sync.cmd[0]}\\b`).test(command)) return true;
  const store = TRACKER_DAEMON.exec(command);
  if (!store) return false;
  const path = store[1];
  return ![tmpdir(), '/tmp/', '/private/tmp/', '/private/var/folders/'].some(dir =>
    path.startsWith(dir),
  );
}

export class RunDescendants {
  private readonly seen = new Map<number, ProcRow>();

  /** Fold one reading of the process table in: every process below `root` or below one already seen. */
  public observe(root: number, rows: ProcRow[]): void {
    const children = new Map<number, ProcRow[]>();
    for (const row of rows) {
      const list = children.get(row.ppid);
      if (list) list.push(row);
      else children.set(row.ppid, [row]);
    }
    const alive = new Map(rows.map(row => [row.pid, row]));
    // A seen process that re-parented to launchd is still a parent: the Chrome a browsebot daemon
    // launches after its own parent exited belongs to the run all the same.
    const queue = [
      root,
      ...[...this.seen.values()].filter(r => sameProc(alive.get(r.pid), r)).map(r => r.pid),
    ];
    while (queue.length) {
      const pid = queue.pop() as number;
      for (const child of children.get(pid) ?? []) {
        if (child.pid === root || this.seen.has(child.pid)) continue;
        this.seen.set(child.pid, child);
        queue.push(child.pid);
      }
    }
  }

  /** Every process seen so far, alive or not. */
  public seenProcs(): ProcRow[] {
    return [...this.seen.values()];
  }

  /** The seen processes still alive in `rows` (same pid, same start time) that do not outlive the run. */
  public leftovers(root: number, rows: ProcRow[]): ProcRow[] {
    const alive = new Map(rows.map(row => [row.pid, row]));
    return [...this.seen.values()].filter(
      r => r.pid !== root && sameProc(alive.get(r.pid), r) && !outlivesRun(r.command),
    );
  }
}

function sameProc(live: ProcRow | undefined, seen: ProcRow): boolean {
  return live !== undefined && live.started === seen.started;
}

/** SIGTERM each leftover — never SIGKILL, same rule as the worker itself. Returns the pids signalled. */
export function stopLeftovers(procs: ProcRow[]): number[] {
  const stopped: number[] = [];
  for (const proc of procs) {
    try {
      process.kill(proc.pid, 'SIGTERM');
      stopped.push(proc.pid);
    } catch {
      /* already gone */
    }
  }
  return stopped;
}

/** How old an unowned scratch daemon must be before it is stopped: longer than any test run. */
export const STRANDED_SCRATCH_MS = 60 * 60_000;

/**
 * ── SCRATCH TRACKER DAEMONS NO RUN SAMPLED ───────────────────────────────────────────────────────
 *
 * A test that opens a tracker on a `mkdtemp` root starts a detached daemon on it, and a test run
 * outside a worker (or one no sample caught) leaves it running for good. MEASURED 2026-10-03: 19
 * such daemons, up to 2 days old, 3 more per run of `brief-system-prompt.test.ts`. So any scratch
 * daemon (`outlivesRun` false) adopted by init and older than `minAgeMs` is a leftover: a live test
 * run still holds a younger one, and a project's own daemon is never scratch.
 */
export function strandedScratchDaemons(
  rows: ProcRow[],
  now = Date.now(),
  minAgeMs = STRANDED_SCRATCH_MS,
): ProcRow[] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  return rows.filter(
    row =>
      TRACKER_DAEMON.test(row.command) &&
      !outlivesRun(row.command) &&
      (row.ppid <= 1 || !byPid.has(row.ppid)) &&
      now - startedMs(row) >= minAgeMs,
  );
}

/** SIGTERM every stranded scratch daemon on this machine. Returns the pids signalled. */
export async function reapStrandedScratchDaemons(): Promise<number[]> {
  const rows = await readProcessTable();
  return rows ? stopLeftovers(strandedScratchDaemons(rows)) : [];
}

/**
 * ── WHAT A BASH CALL BACKGROUNDED, FOUND BY ITS PROCESS GROUP ────────────────────────────────────
 *
 * Sampling misses `vp run storydeck &`: the Bash-tool shell that starts it exits within
 * milliseconds, and the server is re-parented to launchd before any sample sees it under the
 * worker. MEASURED 2026-10-03, in a sibling project: worker 35922's reap stopped 8 processes, and a
 * storydeck dev server it started (pid 63624, ppid 1) was still running long after. Its process
 * group was 63609 — the shell's own pid, because the claude CLI starts each Bash call as a group
 * leader — and a process group outlives re-parenting.
 *
 * So each worker, whatever its backend, runs its tool commands through a wrapper shell (`SHELL`,
 * which opencode reads, and `CLAUDE_CODE_SHELL`, which claude reads first) that writes
 * `<pid> <epoch seconds>` to the run dir before it execs the real shell, and at run end every live
 * process in one of those groups is a leftover too. The worker's own group is one of them: a
 * backend that runs its shells without a group of their own leaves what they start in it.
 */
export const SHELLS_FILE = 'shells';

/** One Bash call's shell: its pid, which is its process group, and when it started (ms). */
export interface ShellRecord {
  pid: number;
  at: number;
}

/** The wrapper script. Named after the real shell by the caller: claude accepts a
 *  `CLAUDE_CODE_SHELL` only when its path says bash or zsh, and opencode reads `$SHELL`'s name. */
export function shellWrapper(record: string, realShell: string): string {
  return [
    '#!/bin/sh',
    `echo "$$ $(date +%s)" >> ${JSON.stringify(record)}`,
    `exec ${JSON.stringify(realShell)} "$@"`,
    '',
  ].join('\n');
}

export function parseShellRecords(text: string): ShellRecord[] {
  const records: ShellRecord[] = [];
  for (const line of text.split('\n')) {
    const m = /^(\d+) (\d+)$/.exec(line.trim());
    if (m) records.push({ pid: Number(m[1]), at: Number(m[2]) * 1000 });
  }
  return records;
}

/**
 * The live processes in a recorded shell's group that do not outlive the run. A pid is never
 * handed out while a group of that id still has members, so a group whose leader is gone is the
 * shell's own. A live leader that started at another time than the record is a recycled pid that
 * now leads its own group: that group is left alone.
 */
export function shellGroupLeftovers(
  shells: ShellRecord[],
  rows: ProcRow[],
  self = process.pid,
): ProcRow[] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const groups = new Set<number>();
  for (const shell of shells) {
    const leader = byPid.get(shell.pid);
    if (leader && Math.abs(startedMs(leader) - shell.at) > 2_000) continue;
    groups.add(shell.pid);
  }
  return rows.filter(
    row =>
      row.pgid !== undefined &&
      groups.has(row.pgid) &&
      row.pid !== self &&
      !outlivesRun(row.command),
  );
}

/**
 * ── A RUN THAT LOADS THE WHOLE MACHINE, CUT BACK WHILE IT IS ALIVE ───────────────────────────────
 *
 * OBSERVED 2026-11-07: a worker started 320 `nohup yes >/dev/null &` to hold load at 300-500 on 10
 * cores, as its task's text prescribed. The run-end reap is right, but the run lasted 3.5 hours,
 * and every other lane and the laptop starved meanwhile. So each sample also counts the runnable
 * processes in the run's tree and its recorded shell groups. Past `2 x cores` (a full test suite
 * holds about one per core) the ones the worker no longer waits on — re-parented out of its live
 * tree, which is where `nohup … &` lands — are returned to stop. The caller asks for it to be
 * sustained over several samples first.
 */
export function loadLimit(cores: number): number {
  return 2 * cores;
}

export function loadExcess(
  root: number,
  rows: ProcRow[],
  shells: ShellRecord[],
  cores: number,
  self = process.pid,
): ProcRow[] {
  const children = new Map<number, ProcRow[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row);
    else children.set(row.ppid, [row]);
  }
  const tree = new Map<number, ProcRow>();
  for (const queue = [root]; queue.length; )
    for (const child of children.get(queue.pop() as number) ?? [])
      if (!tree.has(child.pid) && child.pid !== root) {
        tree.set(child.pid, child);
        queue.push(child.pid);
      }
  const run = new Map(tree);
  for (const row of shellGroupLeftovers(shells, rows, self)) run.set(row.pid, row);
  run.delete(root);
  run.delete(self);
  const runnable = [...run.values()].filter(row => row.state?.startsWith('R'));
  if (runnable.length <= loadLimit(cores)) return [];
  return runnable.filter(row => !tree.has(row.pid) && !outlivesRun(row.command));
}

/** Consecutive over-limit samples before `loadExcess` is acted on: ~9 s at `DESCENDANT_POLL_MS`. */
export const LOAD_SUSTAIN_SAMPLES = 3;

/**
 * ── WHAT A TASK DELIBERATELY LEFT RUNNING ────────────────────────────────────────────────────────
 *
 * User message, 2026-10-03 (msg akfrdnzix84sughamnkf): a task may leave a process it started
 * running past its run when it waits on that process's result and no other task's change can
 * disturb it — a long benchmark, a download, a remote job. The worker appends the pid to
 * `$GUIDE_KEEP_FILE` (`KEEP_FILE` in the run dir); everything else is still stopped. Only a pid the
 * run itself left is ever in the reap's list, so a stale or foreign pid there spares nothing.
 */
export const KEEP_FILE = 'keep';

export function parseKeptPids(text: string): number[] {
  return text
    .split(/\s+/)
    .filter(word => /^\d+$/.test(word))
    .map(Number);
}

/** `procs` without each kept pid and every process below one in `rows`. */
export function spareKept(procs: ProcRow[], kept: number[], rows: ProcRow[]): ProcRow[] {
  const spared = new Set(kept);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows)
      if (!spared.has(row.pid) && spared.has(row.ppid)) {
        spared.add(row.pid);
        grew = true;
      }
  }
  return procs.filter(proc => !spared.has(proc.pid));
}

/**
 * ── WHAT A DEAD WORKER STARTED, STOPPED AT THE NEXT ACTIVATION ───────────────────────────────────
 *
 * The run-end reap lives in the host. A host that dies (window reload, crash) before its worker
 * ends never reaps, and the worker's orphans — an `npm exec faketest` re-parented to init — ran on.
 * So each sample is also written to a ledger file per worker, `<dir>/<worker pid>.json`, and the
 * next activation SIGTERMs, for every ledger whose worker is gone (pid absent, or the pid now
 * carries another start time), the seen processes still alive with the same pid AND start time.
 */
interface RunLedger {
  worker: { pid: number; started?: string };
  procs: ProcRow[];
  /** The run's Bash-call shells: what they backgrounded re-parents before any sample sees it. */
  shells?: ShellRecord[];
}

export function runLedgerPath(dir: string, root: number): string {
  return join(dir, `${root}.json`);
}

/** Write the worker's seen descendants to its ledger. Advisory: a failed write is ignored. */
export async function recordRunDescendants(
  dir: string,
  root: number,
  descendants: RunDescendants,
  rows: ProcRow[],
  shells: ShellRecord[] = [],
): Promise<void> {
  const ledger: RunLedger = {
    worker: { pid: root, started: rows.find(row => row.pid === root)?.started },
    procs: descendants.seenProcs(),
    shells,
  };
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(runLedgerPath(dir, root), JSON.stringify(ledger));
  } catch {
    /* advisory */
  }
}

export async function dropRunLedger(dir: string, root: number): Promise<void> {
  await rm(runLedgerPath(dir, root), { force: true }).catch(() => undefined);
}

/** SIGTERM the live leftovers of every ledger whose worker is gone, and drop those ledgers. */
export async function reapDeadRunLedgers(dir: string): Promise<number[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const ledgers = names.filter(name => /^\d+\.json$/.test(name));
  if (!ledgers.length) return [];
  const rows = await readProcessTable();
  if (!rows) return [];
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const stopped: number[] = [];
  for (const name of ledgers) {
    const path = join(dir, name);
    let ledger: RunLedger;
    try {
      ledger = JSON.parse(await readFile(path, 'utf8')) as RunLedger;
    } catch {
      await rm(path, { force: true }).catch(() => undefined);
      continue;
    }
    const live = byPid.get(ledger.worker.pid);
    if (live && (ledger.worker.started === undefined || live.started === ledger.worker.started)) continue;
    const left = new Map(
      [
        ...ledger.procs.filter(proc => sameProc(byPid.get(proc.pid), proc) && !outlivesRun(proc.command)),
        ...shellGroupLeftovers(ledger.shells ?? [], rows),
      ]
        .filter(proc => proc.pid !== process.pid && proc.pid !== ledger.worker.pid)
        .map(proc => [proc.pid, proc]),
    );
    stopped.push(...stopLeftovers([...left.values()]));
    await rm(path, { force: true }).catch(() => undefined);
  }
  return stopped;
}
