/**
 * ── WHAT A WORKER STARTED, STOPPED WHEN ITS RUN ENDS ────────────────────────────────────────────
 *
 * The group SIGTERM in `agent-runtime.ts` only reaches processes still in the worker's process
 * group, and the ones that leak are exactly the ones that are not. MEASURED 2026-09-26
 * (`.guide/audits/process-audit-2026-09-26.md`): 12 `playwright-cli` daemons, each leading its OWN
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
import { execFile } from 'child_process';
import { tmpdir } from 'os';

/** How often the process table is read while a worker runs. */
export const DESCENDANT_POLL_MS = 3_000;

export interface ProcRow {
  pid: number;
  ppid: number;
  /** `ps -o lstart=`, raw — only ever compared, never parsed. */
  started: string;
  command: string;
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/;

export function parseProcessTable(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of out.split('\n')) {
    const m = ROW.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), started: m[3], command: m[4] });
  }
  return rows;
}

/** The whole process table, or null when `ps` could not be read (never "no processes"). */
export function readProcessTable(): Promise<null | ProcRow[]> {
  return new Promise(resolve => {
    execFile(
      'ps',
      ['-axo', 'pid=,ppid=,lstart=,command='],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 5_000 },
      (err, out) => resolve(err ? null : parseProcessTable(out)),
    );
  });
}

/**
 * Processes that must outlive the run that happened to start them. A project's tracker SurrealDB
 * is spawned `detached` by the first `guide` call that finds it down — often a worker's — and is
 * shared by every lane and window on that root. A scratch one under the temp dir is a test fixture
 * and is reaped like anything else. The checkspace warmer (`tracker/checkspace.ts`) is left to
 * finish its copy: it removes its own lock when it does.
 */
export function outlivesRun(command: string): boolean {
  if (/\brsync\b/.test(command)) return true;
  const store = /\bsurreal\b.*\bstart\b.*\bsurrealkv:(\S+\/\.guide\/db)\b/.exec(command);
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
    // A seen process that re-parented to launchd is still a parent: the Chrome a playwright daemon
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
