/**
 * WHO OWNS A RUNNING WORKER — and how a worker whose owner is gone gets shut down.
 *
 * A worker is a `claude -p` / `opencode run` SUBPROCESS of the extension host. Nothing on macOS or
 * Linux kills a child when its parent dies, and the harness deliberately does not kill running
 * workers on `deactivate` either ("no call here touches a worker that is already running"). So a
 * window reload, an extension-host crash, or a `Developer: Reload Window` leaves a worker ALIVE
 * with nobody watching it. It keeps going: it holds a task `in_progress`, writes work-log lines,
 * and finishes (or does not) against the same tracker the new window is now reading. That is what
 * a board showing "task X running" with no lane on X actually is — not another person's session,
 * one of ours that outlived its owner.
 *
 * THE TOKEN. Each extension host mints `INSTANCE_ID` once, at load. Every worker it spawns is
 * written to a registry file with that token and its pid. On activation the new host reaps: any
 * entry whose token is NOT the current one, whose pid is still alive, and whose process still looks
 * like the worker we recorded, is signalled and dropped. Mismatch = orphan = shut down, which is
 * exactly the holder-token check the user asked for, resolved locally instead of through the
 * tracker — a worker holds a PROCESS, and the thing that can prove it is still the same process is
 * the machine it runs on, not a row in a shared database.
 *
 * SIGTERM, NEVER SIGKILL. A worker cut off mid-write is how the tracker ends up with half-applied
 * writes — `listActiveTasks`' `dedupeById` exists because stale `task_state` index entries do
 * survive a killed writer. A worker that ignores SIGTERM stays in the registry and is signalled
 * again by the next reap, which is strictly better than corrupting the store to be rid of it.
 *
 * The registry is a FILE, not extension state, because the reaper has to see entries written by a
 * host process that no longer exists (and may have died without running any teardown at all).
 */
import { execFile, execFileSync } from '../shared/low-priority.ts';
import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { promisify } from 'util';
import { parseShellRecords, SHELLS_FILE } from './run-descendants.ts';

/** One spawned worker, as the registry records it. */
export interface WorkerClaim {
  /** The extension host that spawned it — `INSTANCE_ID` at the time of the spawn. */
  instance: string;
  /**
   * The PID OF THE HOST PROCESS that spawned it, which is what makes "orphan" decidable.
   *
   * A foreign `instance` alone does not mean the worker is abandoned — it means somebody else
   * spawned it, and that somebody may be alive and watching it. The difference was invisible until
   * a task worker ran `scripts/create-task-intent-probe.mjs`, which activates the built bundle in
   * a plain node process: that activation minted its own `INSTANCE_ID`, read every live claim as
   * an orphan of a previous window, and SIGTERMed the worker that had just started it. Measured
   * 2026-09-17 on task:tmmhvmhc5ply524j9wp2 — 30 consecutive workers killed themselves by doing
   * exactly what their task said to do, each inside a minute, and the registry was emptied under
   * the running host every time. Two VS Code windows on one machine were killing each other's
   * workers by the same rule.
   *
   * Absent on entries written by builds before this field existed; those fall back to the old
   * behaviour, which is the safe direction for a stale file.
   */
  host?: number;
  pid: number;
  role: string;
  /**
   * Short task/message id the worker was spawned on, when there is one. Not decoration: it is how
   * a later host knows WHICH task a dead worker was holding, and therefore which one to hand back
   * to the pool — see `stranded-tasks.ts`. Without it the tracker keeps a task `in_progress`
   * forever behind a process that no longer exists.
   */
  subject?: string;
  /**
   * The tracker root the worker was spawned against (its cwd). One window switches between
   * folders, and a worker keeps running in the folder it was started in, so a board has to know
   * which of the machine's workers are ITS folder's: those it may offer to stop, the rest it offers
   * to open. Absent on entries from older builds, which count as the current folder's — the
   * behaviour before this field existed.
   */
  root?: string;
  /**
   * The worker's per-run dir: its step log (`steps.log`) and the files its stdout and stderr are
   * written to (`stdout.log`, `stderr.log`). The worker holds those files, not a pipe to its host,
   * so it survives a window reload — and this is how the next host finds what it is still saying.
   * Absent on entries from older builds.
   */
  runDir?: string;
  /** The lane agent name the board shows the run under (`worker-task`, …). */
  agent?: string;
  /** The `CLAUDE_CONFIG_DIR` the worker runs under, so a host that adopts it can still find its
   *  transcript. Absent for the default account and on entries from older builds. */
  configDir?: string;
  /** Executable name the spawn used (`claude`, `opencode`, an absolute path). Checked against the
   *  live process before anything is signalled — pids are reused, and a recycled pid belonging to
   *  something else must never be killed on the strength of a stale entry. */
  command: string;
  startedAt: string;
  /**
   * When a sweep here signalled it while it was still running. A signalled worker is winding down,
   * not gone — still writing work-log lines, possibly still editing the checkout — so its entry is
   * kept until its pid is gone, and `aliveClaims` (and through it the task lane's live-worker
   * guard) keeps seeing it on its task. Also how `reapForeignWorkers` knows that an entry whose
   * pid has gone was one it stopped, and hands its task back then.
   */
  stoppedAt?: string;
}

/**
 * This extension host's token. Minted once per process: a reload gets a new host, therefore a new
 * token, therefore every entry the old host left behind reads as foreign.
 */
export const INSTANCE_ID = `h${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 6)
  .toString(36)
  .padStart(6, '0')}`;

/** The directory every host-shared file lives in: this registry, `judges.json`, and the folder
 *  ownership records. Under the temp dir on purpose: a reboot clears it, and a reboot also clears
 *  every process it could possibly describe. */
export function sharedStateDir(): string {
  return join(tmpdir(), 'progress-harness');
}

/** Where the worker and judge registries live: `sharedStateDir()`, unless
 *  `PROGRESS_HARNESS_STATE_DIR` moves it. The dev scripts that call the built bundle's `activate()`
 *  set it (via `scripts/isolate-host-state.mjs`) so their activation pass cannot release, reap or
 *  adopt what the real window's live workers hold. Read at call time, not at load. */
export function hostStateDir(): string {
  return process.env.PROGRESS_HARNESS_STATE_DIR || sharedStateDir();
}

/** Where each worker's sampled descendants are kept until its reap — see `recordRunDescendants`. */
export function runLedgerDir(): string {
  return join(hostStateDir(), 'run-descendants');
}

/** Where the registry lives — see `hostStateDir()`. */
export function registryPath(): string {
  return join(hostStateDir(), 'workers.json');
}

/** Where judges are recorded (`judgeRunner` in supervisor.ts). A file of its own, not rows in
 *  `workers.json`: a judge is no lane, so it must never be adopted, stranded or shown as a worker —
 *  it only needs reaping when the host that spawned it died without `deactivate`. */
export function judgeRegistryPath(): string {
  return join(hostStateDir(), 'judges.json');
}

/** Injection seam — the tests drive real files but never real processes. */
export interface ReapDeps {
  file?: string;
  /** Is this pid a live process? */
  alive?: (pid: number) => boolean;
  /** The live process's command line, or undefined if it is gone or `ps` could not answer — `alive`
   *  tells the two apart. */
  commandOf?: (pid: number) => string | undefined;
  /** Signal it. Returns whether the signal was delivered. */
  terminate?: (pid: number) => boolean;
}

/**
 * THE FILE, READ AND WRITTEN OFF THE HOST THREAD. A sync read of this tiny file took 155 ms on a
 * starved machine (real-window startup, harness.log 2026-10-14), and it is read on every frame.
 * `cached` keeps the last copy of each file: every read and write here refreshes it, and
 * `aliveClaims` answers from it.
 */
const cached = new Map<string, { claims: WorkerClaim[]; at: number }>();
/** Bumped by every write, so a read that started before it never puts the old copy back. */
const written = new Map<string, number>();

async function read(file: string): Promise<WorkerClaim[]> {
  const version = written.get(file);
  let claims: WorkerClaim[] = [];
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (Array.isArray(parsed)) claims = parsed as WorkerClaim[];
  } catch {
    // Missing, or a truncated or hand-edited registry: not worth failing activation over. The
    // cost of treating it as empty is that one round of orphans survives, and the next spawn
    // rewrites it.
  }
  if (written.get(file) === version) cached.set(file, { claims, at: Date.now() });
  return claims;
}

/**
 * Read-modify-write, atomically renamed into place. Two windows spawning in the same instant can
 * still lose one entry — the loser's worker then goes unreaped until it exits on its own, which is
 * the behaviour before this file existed. Locking would buy a rarer version of a recoverable miss.
 * Within this host every change goes through `change`, one at a time per file, so two of its own
 * never interleave.
 */
async function write(file: string, claims: WorkerClaim[]): Promise<void> {
  written.set(file, (written.get(file) ?? 0) + 1);
  cached.set(file, { claims, at: Date.now() });
  try {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(claims, null, 2));
    await rename(tmp, file);
  } catch {
    /* best-effort: the registry is an aid to cleanup, never a precondition for running work */
  }
}

const changing = new Map<string, Promise<unknown>>();

/** Run one read-modify-write of `file` after every earlier one this host started on it. */
function change<T>(file: string, edit: (claims: WorkerClaim[]) => Promise<T> | T): Promise<T> {
  const next = (changing.get(file) ?? Promise.resolve()).then(async () => edit(await read(file)));
  changing.set(file, next.catch(() => undefined));
  return next;
}

const refreshing = new Set<string>();

/** The last copy of `file` this host read or wrote, refreshed in the background (one read at a
 *  time) once it is a second old. Empty until the first read lands. */
function cachedClaims(file: string): WorkerClaim[] {
  const copy = cached.get(file);
  if ((!copy || Date.now() - copy.at >= LIVE_COMMANDS_MS) && !refreshing.has(file)) {
    refreshing.add(file);
    void read(file).finally(() => refreshing.delete(file));
  }
  return copy?.claims ?? [];
}

/** Read `file` now: the copy `aliveClaims` answers from is fresh once this settles. */
export function loadClaims(file?: string): Promise<WorkerClaim[]> {
  return read(file ?? registryPath());
}

/** Record a worker this host just spawned. */
export function claimWorker(
  claim: Omit<WorkerClaim, 'instance' | 'startedAt'>,
  file?: string,
): Promise<void> {
  const path = file ?? registryPath();
  return change(path, claims =>
    write(path, [
      ...claims.filter(c => c.pid !== claim.pid),
      { ...claim, instance: INSTANCE_ID, host: process.pid, startedAt: new Date().toISOString() },
    ]),
  );
}

/** Does this claim belong to the folder `root`? A claim that names no root does — see `root`. */
export function inRoot(claim: WorkerClaim, root: string): boolean {
  return claim.root === undefined || claim.root === root;
}

/** Workers running in a folder other than the one the board is on. */
export interface ElsewhereWorkers {
  dir: string;
  workers: number;
}

/**
 * Group the claims that are NOT `root`'s by the folder they run in, in first-seen order. A folder
 * `isOpen` says is already a tab is left out — its tab is the way there, not an offer.
 */
export function workersElsewhere(
  claims: WorkerClaim[],
  root: string,
  isOpen: (dir: string) => boolean = () => false,
): ElsewhereWorkers[] {
  const byDir = new Map<string, number>();
  for (const claim of claims) {
    if (inRoot(claim, root) || isOpen(claim.root!)) continue;
    byDir.set(claim.root!, (byDir.get(claim.root!) ?? 0) + 1);
  }
  return [...byDir].map(([dir, workers]) => ({ dir, workers }));
}

/** Drop a worker that has exited. */
export function releaseWorker(pid: number, file?: string): Promise<void> {
  const path = file ?? registryPath();
  return change(path, claims => write(path, claims.filter(c => c.pid !== pid)));
}

/** Everything the registry currently holds — for the log line and for tests. Queued behind this
 *  host's pending changes, so it sees every claim and release already asked for. */
export function listClaims(file?: string): Promise<WorkerClaim[]> {
  return change(file ?? registryPath(), claims => claims);
}

/**
 * One pid as `ps` sees it. ONLY A DEFINITE "NO SUCH PID" READS GONE: `ps` exiting 1 with no output,
 * or `kill(pid, 0)` finding nothing. A `ps` that could not answer (killed on its timeout while the
 * host stalled, or did not spawn) says nothing, so the pid reads alive while `kill(pid, 0)` finds
 * it, with no command known. Reading it as gone released a live worker's task on reload and served
 * it again as RESUME while the worker still ran (harness.log, 2026-10-19).
 */
function probe(pid: number): { alive: boolean; command?: string } {
  try {
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
    return { alive: true, command };
  } catch (err) {
    const { status, stdout } = err as { status?: unknown; stdout?: unknown };
    if (status === 1 && !String(stdout ?? '').trim()) return { alive: false };
    return { alive: pidExists(pid) };
  }
}

const liveAlive = (pid: number): boolean => probe(pid).alive;
const liveCommand = (pid: number): string | undefined => probe(pid).command;

/** The process group a live pid belongs to, or undefined when the pid is gone. */
export function liveGroup(pid: number): number | undefined {
  try {
    const out = execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
    const pgid = Number.parseInt(out, 10);
    return Number.isNaN(pgid) ? undefined : pgid;
  } catch {
    return undefined; // `ps` exits non-zero when the pid is gone
  }
}

/** Every live process whose parent chain reaches `root`, from one `ps` reading; none when `ps`
 *  cannot answer. */
export function descendantsOf(root: number): number[] {
  let out: string;
  try {
    out = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 });
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const line of out.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length) {
    for (const child of children.get(queue.pop() as number) ?? []) {
      if (found.includes(child) || child === root) continue;
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

export function signal(
  pid: number,
  groupOf: (pid: number) => number | undefined = liveGroup,
): boolean {
  // GROUP-SIGNAL ONLY A GROUP WE LEAD. A worker is spawned `detached`, so it IS its own group
  // leader and `-pid` is exactly its own tools (see agent-runtime.ts) — but that is a property of
  // the live process, not of the registry entry, and the entry can be older than that spawn flag,
  // or name a pid the kernel has since recycled. `kill(-pid)` does not ask whose group it is: it
  // signals whatever group carries that id, which for a non-leader pid is some other process's
  // group — the extension host's own, if the worker inherited it. Terminating the group of the
  // editor that spawned us is not a recoverable mistake, so the group form is used only when the
  // process table still says this pid leads its group, and the single process otherwise.
  const grouped = groupOf(pid) === pid;
  // The group misses what left it (a detached daemon, a check runner in its own group), and once
  // the worker is gone those re-parent to init and no walk finds them. So the tree below the pid is
  // read and stopped FIRST, while its parent chain still reaches the worker.
  for (const child of descendantsOf(pid)) {
    try {
      process.kill(child, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  try {
    process.kill(grouped ? -pid : pid, 'SIGTERM');
    return true;
  } catch {
    if (!grouped) return false;
    try {
      process.kill(pid, 'SIGTERM');
      return true;
    } catch {
      return false;
    }
  }
}

/** A claim just signalled: kept, marked `stoppedAt`, while its pid still runs — undefined once it
 *  is gone. See `WorkerClaim.stoppedAt`. */
function stillStopping(
  claim: WorkerClaim,
  alive: (pid: number) => boolean,
): WorkerClaim | undefined {
  if (!alive(claim.pid)) return undefined;
  return { ...claim, stoppedAt: claim.stoppedAt ?? new Date().toISOString() };
}

/** Another LIVE extension host spawned this worker, so it has a parent watching it and is not this
 *  process's to reap, adopt or release. The same pid under a different instance is NOT elsewhere:
 *  this process reloaded in place, so the host that spawned it is gone even though its pid is not. */
function hostedElsewhere(claim: WorkerClaim, alive: (pid: number) => boolean): boolean {
  return claim.host !== undefined && claim.host !== process.pid && alive(claim.host);
}

/**
 * The tasks a previous window's workers were holding, read before the reap drops their entries so
 * activation can hand them back. A claim whose host is still running is left out — that host is
 * alive and its worker is still on the task. Without this guard any other process running
 * `activate()` (a second window, a smoke script) released every live worker's task on the machine.
 */
export async function strandedHolds(deps: ReapDeps = {}): Promise<string[]> {
  const alive = deps.alive ?? liveAlive;
  return (await read(deps.file ?? registryPath()))
    .filter(claim => claim.instance !== INSTANCE_ID && !hostedElsewhere(claim, alive))
    .flatMap(claim => (claim.subject === undefined ? [] : [claim.subject]));
}

/** What one reap did: the workers it signalled, and the ones it stopped that are now gone. */
export interface ReapResult {
  /** Signalled on this sweep, so the caller can say so in the log and in the activity feed — a
   *  worker disappearing from under a task is exactly the kind of thing that must not happen
   *  silently. */
  signalled: WorkerClaim[];
  /** Stopped by a sweep here AND gone: the only workers whose tasks are free to hand back. A
   *  signalled worker still running stays registered and is not in this list until a later sweep
   *  finds its pid gone. */
  released: WorkerClaim[];
}

/**
 * Shut down every worker some OTHER extension host left running, and forget each once it is gone.
 *
 * Entries whose process is already gone and that no sweep here signalled are dropped without a
 * word: that is the normal case, a clean exit the owner never got to record.
 */
export function reapForeignWorkers(deps: ReapDeps = {}, root?: string): Promise<ReapResult> {
  const path = deps.file ?? registryPath();
  return change(path, claims => reapClaims(path, claims, deps, root));
}

async function reapClaims(
  path: string,
  claims: WorkerClaim[],
  deps: ReapDeps,
  root: string | undefined,
): Promise<ReapResult> {
  const alive = deps.alive ?? liveAlive;
  const commandOf = deps.commandOf ?? liveCommand;
  const terminate = deps.terminate ?? signal;

  const kept: WorkerClaim[] = [];
  const signalled: WorkerClaim[] = [];
  const released: WorkerClaim[] = [];
  for (const claim of claims) {
    // `root` narrows it to one folder: a worker running in another folder is that folder's to
    // stop, and the board offers to open it instead.
    if (claim.instance === INSTANCE_ID || (root !== undefined && !inRoot(claim, root))) {
      kept.push(claim);
      continue;
    }
    // A LIVE HOST'S WORKERS ARE NOT ORPHANS, whoever is asking. `host` is the process that spawned
    // the worker: if it is still running and it is not this process, that worker has a parent
    // watching it, and reaping it here is killing somebody else's live work — see `WorkerClaim.host`.
    // The same pid under a different instance IS an orphan: this process reloaded in place, so the
    // host that spawned it is gone even though its pid is not.
    if (hostedElsewhere(claim, alive)) {
      kept.push(claim);
      continue;
    }
    // PID REUSE GUARD. The recorded command must still be visible in the live process's command
    // line; otherwise this pid now belongs to something else and killing it would be a bug far
    // worse than the orphan it was meant to clean up.
    const cmd = alive(claim.pid) ? commandOf(claim.pid) : undefined;
    // Alive with no command known: `ps` could not answer. Not gone, and not safe to signal either.
    if (cmd === undefined && alive(claim.pid)) {
      kept.push(claim);
      continue;
    }
    if (!cmd || !cmd.includes(baseName(claim.command))) {
      // Gone — nothing to kill, nothing to keep. One a sweep here signalled is handed back now.
      if (claim.stoppedAt) released.push(claim);
      continue;
    }
    if (terminate(claim.pid)) {
      signalled.push(claim);
      const stopping = stillStopping(claim, alive);
      if (stopping) kept.push(stopping);
      else released.push(claim);
    }
    // A worker that refused the signal stays out of `kept` on purpose: the entry is foreign, and
    // the next activation re-reads the process table anyway. It is not this host's to own.
  }
  await write(path, kept);
  return { signalled, released };
}

/**
 * THE RELOAD PATH'S REAP: the tasks a previous window's workers were holding, and the reap itself,
 * in the order activation needs. The holds are read BEFORE the reap, because the reap drops the
 * entries of workers that are gone and these are the only record of their tasks. A worker the reap
 * signalled that is still winding down keeps its entry (`WorkerClaim.stoppedAt`), so its task is
 * left out of `stranded`: it is not free until a later sweep finds its pid gone.
 */
export async function reapOnReload(deps: ReapDeps = {}): Promise<{
  signalled: WorkerClaim[];
  stranded: string[];
}> {
  const holds = await strandedHolds(deps);
  const { signalled } = await reapForeignWorkers(deps);
  const stillClaimed = new Set((await read(deps.file ?? registryPath())).map(c => c.subject));
  return { signalled, stranded: holds.filter(subject => !stillClaimed.has(subject)) };
}

/** A claim `adoptForeignWorkers` took over: it always has a run dir to follow. */
export type AdoptedClaim = WorkerClaim & { runDir: string };

/**
 * A worker `adoptForeignWorkers` took over, as the lane that owns its role runs it: the lane counts
 * it as its one running worker and starts nothing else until `done` settles.
 */
export interface AdoptedRun {
  subject?: string;
  done: Promise<unknown>;
}

/**
 * TAKE OVER THE WORKERS A PREVIOUS HOST LEFT RUNNING, instead of reaping them.
 *
 * A reload replaces the host, not the worker: the worker writes to files in its `runDir`, not to a
 * pipe, so it is still doing its task and the next host can still read what it says. Killing it
 * throws away work the user never asked to stop. A claim is adopted when the reap would otherwise
 * signal it (foreign instance, its host gone, pid alive, command still matching) AND it has a
 * `runDir` to follow. It is rewritten under this host's `INSTANCE_ID` and `process.pid`, so every
 * later `reapForeignWorkers` sweep in this host reads it as its own.
 *
 * Everything else is left exactly as it was, for the reap that follows: a claim with no `runDir`
 * (older builds) has nothing to follow, a dead pid has nothing to adopt, and a `stoppedAt` claim was
 * already signalled — adopting it would hand a lane a run the harness decided to end, and its end
 * would then be judged as a completed run.
 */
export function adoptForeignWorkers(deps: ReapDeps = {}): Promise<AdoptedClaim[]> {
  const path = deps.file ?? registryPath();
  return change(path, claims => adoptClaims(path, claims, deps));
}

async function adoptClaims(path: string, found: WorkerClaim[], deps: ReapDeps): Promise<AdoptedClaim[]> {
  const alive = deps.alive ?? liveAlive;
  const commandOf = deps.commandOf ?? liveCommand;

  const adopted: AdoptedClaim[] = [];
  const claims = found.map(claim => {
    const { runDir } = claim;
    if (claim.instance === INSTANCE_ID || runDir === undefined) return claim;
    // Another live host's worker has a parent watching it — see `reapForeignWorkers`.
    if (hostedElsewhere(claim, alive)) return claim;
    // Already signalled and winding down: the reap keeps it until the pid is gone.
    if (claim.stoppedAt !== undefined) return claim;
    if (!alive(claim.pid)) return claim;
    const cmd = commandOf(claim.pid);
    if (!cmd || !cmd.includes(baseName(claim.command))) return claim;
    const taken = { ...claim, runDir, instance: INSTANCE_ID, host: process.pid };
    adopted.push(taken);
    return taken;
  });
  if (adopted.length > 0) await write(path, claims);
  return adopted;
}

/**
 * STOP EVERY WORKER, including this host's own — the user asking for the machine to go quiet NOW,
 * which pause deliberately does not do (pause stops the NEXT worker and lets the running one
 * finish). Same two guards as the reap: a pid that is gone is skipped, and a pid whose live command
 * no longer matches what we recorded is somebody else's process and is never signalled.
 *
 * SIGTERM, still. A worker is asked to stop, not cut down: its progress is durable only as far as
 * the `guide step` pages it has already sent, and killing it between the edit and the page is how
 * work disappears from the tracker while surviving on disk. A worker that ignores the signal keeps
 * its entry — `aliveClaims` is what the caller watches to know whether the machine is actually
 * quiet, and it is allowed to still say "not yet".
 */
export function stopAllWorkers(deps: ReapDeps = {}, root?: string): Promise<WorkerClaim[]> {
  const path = deps.file ?? registryPath();
  return change(path, claims => stopClaims(path, claims, deps, root));
}

async function stopClaims(
  path: string,
  claims: WorkerClaim[],
  deps: ReapDeps,
  root: string | undefined,
): Promise<WorkerClaim[]> {
  const alive = deps.alive ?? liveAlive;
  const commandOf = deps.commandOf ?? liveCommand;
  const terminate = deps.terminate ?? signal;

  const kept: WorkerClaim[] = [];
  const stopped: WorkerClaim[] = [];
  for (const claim of claims) {
    // Another folder's worker is left alone — see `reapForeignWorkers`.
    if (root !== undefined && !inRoot(claim, root)) {
      kept.push(claim);
      continue;
    }
    if (!alive(claim.pid)) continue;
    const cmd = commandOf(claim.pid);
    if (cmd === undefined) {
      kept.push(claim); // `ps` could not answer: still running, not safe to signal
      continue;
    }
    if (!cmd.includes(baseName(claim.command))) continue;
    if (!terminate(claim.pid)) {
      kept.push(claim); // refused the signal: still ours, still running, try again next time
      continue;
    }
    stopped.push(claim);
    // Winding down is still running: kept until the pid is gone — see `WorkerClaim.stoppedAt`.
    const stopping = stillStopping(claim, alive);
    if (stopping) kept.push(stopping);
  }
  await write(path, kept);
  return stopped;
}

/**
 * STOP THE WORKERS SPAWNED ON ONE SUBJECT — the enforcement behind "a worker only runs while its
 * task is in_progress" (`task-supervisor.ts`).
 *
 * A task worker has exactly one unit of work, and the tracker state of that unit is what says the
 * work is still outstanding. The moment the row leaves `in_progress` — completed into `validating`,
 * parked on a question, handed back to the pool — there is nothing left for that process to do, and
 * everything it does from then on is done against a task somebody else now owns. MEASURED
 * 2026-09-17 on `task:hjgbyv256knbd2d0l4cg`: the worker finished at 08:49:40Z and was still running
 * 24 minutes later, holding the lane's one-worker-at-a-time slot with 55 tasks open and the board
 * showing nothing at all.
 *
 * This host's OWN workers are included — unlike `reapForeignWorkers`, the point here is not
 * ownership but the task: our own finished worker is exactly the one to stop. Same two guards as the
 * other sweeps (dead pid skipped, live command must still match) and the same SIGTERM-only rule.
 *
 * `role` NARROWS IT TO ONE LANE, and every caller passes it. Two lanes can legitimately hold a
 * worker on the SAME task id — a task worker and, after a completion, a validator — and each lane
 * enforces its own claim on its own state word (`in_progress` for the task lane, `validating` for
 * the validate lane). Unscoped, one lane's enforcement SIGTERMs the other lane's live worker:
 * measured 2026-09-17 on task:tmmhvmhc5ply524j9wp2, where the validate lane held a stale id for a
 * task that had been sent back and was being worked again, and every tracker write made its
 * `enforceClaim` kill the task worker seconds after the task lane spawned it. Three of those in a
 * row and the task lane held the task as a spin — the workers had returned without a footprint
 * because they had been signalled, not because they did nothing.
 */
export function stopWorkersFor(
  subject: string,
  role?: string,
  deps: ReapDeps = {},
): Promise<WorkerClaim[]> {
  const path = deps.file ?? registryPath();
  return change(path, claims => stopSubject(path, claims, subject, role, deps));
}

/** How long a stop waits for the worker's tool command in flight — long enough for a chain of
 *  `guide step` calls, short enough that a backgrounded shell does not hold the lane. */
export const COMMAND_GRACE_MS = 30_000;
const COMMAND_POLL_MS = 100;

/**
 * `stopWorkersFor`, AFTER THE TOOL COMMAND RUNNING NOW HAS EXITED.
 *
 * A worker files every finding of a pass in one Bash command, one `guide step -` extend per
 * finding. The first extend hands the task back, and a stop sent then killed the very command that
 * was still filing the rest. MEASURED (task 6tawn6yjr94qru61xxti): 12 restarts in 10h followed an
 * extend, and re-filing the lost findings cost 2.7% of paid spend. Each tool command's shell is
 * recorded in the run dir (`SHELLS_FILE`), so the stop waits until no recorded shell is alive, at
 * most `graceMs`, then signals once as before.
 */
export async function stopWorkersAfterCommand(
  subject: string,
  role?: string,
  deps: ReapDeps & { graceMs?: number } = {},
): Promise<WorkerClaim[]> {
  const claims = (await read(deps.file ?? registryPath())).filter(
    claim => claim.subject === subject && (role === undefined || claim.role === role),
  );
  const shells = (
    await Promise.all(
      claims.map(claim =>
        claim.runDir
          ? readFile(join(claim.runDir, SHELLS_FILE), 'utf8').then(parseShellRecords, () => [])
          : [],
      ),
    )
  ).flat();
  const deadline = Date.now() + (deps.graceMs ?? COMMAND_GRACE_MS);
  while (shells.some(shell => pidAlive(shell.pid)) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, COMMAND_POLL_MS));
  return stopWorkersFor(subject, role, deps);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function stopSubject(
  path: string,
  claims: WorkerClaim[],
  subject: string,
  role: string | undefined,
  deps: ReapDeps,
): Promise<WorkerClaim[]> {
  const alive = deps.alive ?? liveAlive;
  const commandOf = deps.commandOf ?? liveCommand;
  const terminate = deps.terminate ?? signal;

  const kept: WorkerClaim[] = [];
  const stopped: WorkerClaim[] = [];
  for (const claim of claims) {
    if (claim.subject !== subject || (role !== undefined && claim.role !== role)) {
      kept.push(claim);
      continue;
    }
    if (!alive(claim.pid)) continue;
    const cmd = commandOf(claim.pid);
    if (!cmd || !cmd.includes(baseName(claim.command))) {
      kept.push(claim);
      continue;
    }
    if (!terminate(claim.pid)) {
      kept.push(claim); // refused the signal: still running, still ours to try again
      continue;
    }
    stopped.push(claim);
    // Kept while it winds down, so the lane's live-worker guard holds the task until it is gone.
    const stopping = stillStopping(claim, alive);
    if (stopping) kept.push(stopping);
  }
  await write(path, kept);
  return stopped;
}

const LIVE_COMMANDS_MS = 1000;
let liveCommandsCache: { asked: Set<number>; at: number; commands: Map<number, string> } | undefined;
let liveCommandsRefresh: Promise<void> | undefined;

/** One `ps` for the whole pid list, off the host: the answer lands in `liveCommandsCache`. */
function refreshLiveCommands(pids: number[]): Promise<void> {
  liveCommandsRefresh ??= (async () => {
    const commands = new Map<number, string>();
    let answered = true;
    try {
      const { stdout } = await promisify(execFile)('ps', ['-o', 'pid=,command=', '-p', pids.join(',')], {
        encoding: 'utf8',
        timeout: 2000,
      });
      parsePs(stdout, commands);
    } catch (err) {
      // `ps` exits non-zero when any listed pid is gone, yet still prints the live ones. Any other
      // failure (killed on timeout, spawn error) has no numeric exit code and answers nothing.
      const { code, stdout } = err as { code?: unknown; stdout?: unknown };
      answered = typeof code === 'number';
      if (answered && typeof stdout === 'string') parsePs(stdout, commands);
    }
    if (answered) liveCommandsCache = { asked: new Set(pids), at: Date.now(), commands };
  })().finally(() => {
    liveCommandsRefresh = undefined;
  });
  return liveCommandsRefresh;
}

/**
 * The command line of every pid still running, without ever holding the host for `ps`. A frame asks
 * "which workers are alive?" several times (once per folder tab, again for the lane), and the
 * ownership poll asks every two seconds; a blocking `ps` here was 111 ms of a 219 ms activation
 * block in a real window (harness.log, 2026-10-13). So the answer is the last `ps` (one call for
 * every pid, refreshed in the background once it is a second old), and a pid that `ps` has not
 * been asked about yet reads alive while `kill(pid, 0)` finds it, with the command its claim
 * recorded. That can count a reused pid for a second, never misses a live worker.
 */
function liveCommands(claims: WorkerClaim[]): Map<number, string> {
  const pids = claims.map(claim => claim.pid);
  const cache = liveCommandsCache;
  if (pids.length > 0 && (!cache || Date.now() - cache.at >= LIVE_COMMANDS_MS || pids.some(pid => !cache.asked.has(pid)))) {
    void refreshLiveCommands(pids);
  }
  const commands = new Map<number, string>();
  for (const claim of claims) {
    if (cache?.asked.has(claim.pid)) {
      const command = cache.commands.get(claim.pid);
      if (command !== undefined) commands.set(claim.pid, command);
    } else if (pidExists(claim.pid)) {
      commands.set(claim.pid, claim.command);
    }
  }
  return commands;
}

/** Test seam: the `ps` a call to `aliveClaims` started, if any. */
export function liveCommandsSettled(): Promise<void> {
  return liveCommandsRefresh ?? Promise.resolve();
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // there, but not ours to signal
  }
}

function parsePs(out: string, commands: Map<number, string>): void {
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) commands.set(Number(m[1]), m[2].trim());
  }
}

/**
 * `alive` and `commandOf` for every pid and host the given registries list, from ONE `ps` call
 * that does not hold the host while it runs: activation's blocking `ps` was 238 ms of a 610 ms own
 * block (harness.log, 2026-10-10). Activation sweeps both registries four times (adopt, holds,
 * reap, judges) on this one answer. A worker signalled during the sweeps still reads alive here, so
 * it is kept as `stoppedAt` until a later sweep finds it gone. A pid first listed after the `ps` ran
 * (another window claimed a worker meanwhile) is asked about on its own, never read as gone. So is
 * every pid when the `ps` itself failed (timed out under load, or did not spawn): its empty output
 * says nothing about which pids run.
 */
export async function processSnapshot(
  files: string[],
  ps: (pidList: string) => Promise<string> = async pidList =>
    (await promisify(execFile)('ps', ['-o', 'pid=,command=', '-p', pidList], {
      encoding: 'utf8',
      timeout: 2000,
    })).stdout,
): Promise<Pick<ReapDeps, 'alive' | 'commandOf'>> {
  const pids = await registryPids(files);
  const live = new Map<number, string>();
  let answered = true;
  if (pids.length > 0) {
    let out = '';
    try {
      out = await ps(pids.join(','));
    } catch (err) {
      // `ps` exits non-zero when any listed pid is gone, yet still prints the live ones. Any other
      // failure (killed on timeout, spawn error) has no numeric exit code and answers nothing.
      const { code, stdout } = err as { code?: unknown; stdout?: unknown };
      answered = typeof code === 'number';
      out = answered && typeof stdout === 'string' ? stdout : '';
    }
    parsePs(out, live);
  }
  const asked = new Set(answered ? pids : []);
  return {
    alive: pid => (asked.has(pid) ? live.has(pid) : liveAlive(pid)),
    commandOf: pid => (asked.has(pid) ? live.get(pid) : liveCommand(pid)),
  };
}

async function registryPids(files: string[]): Promise<number[]> {
  const pids = new Set<number>();
  for (const claim of (await Promise.all(files.map(read))).flat()) {
    pids.add(claim.pid);
    if (claim.host !== undefined) pids.add(claim.host);
  }
  return [...pids];
}

/** The workers the registry lists that are STILL running — what "are they gone yet?" reads. */
export function aliveClaims(deps: ReapDeps = {}): WorkerClaim[] {
  const claims = cachedClaims(deps.file ?? registryPath());
  const live =
    deps.alive && deps.commandOf ? new Map() : liveCommands(claims);
  const alive = deps.alive ?? ((pid: number) => live.has(pid));
  const commandOf = deps.commandOf ?? ((pid: number) => live.get(pid));
  return claims.filter(claim => {
    if (!alive(claim.pid)) return false;
    const cmd = commandOf(claim.pid);
    // Alive with no command known (`ps` could not answer) still counts: never miss a live worker.
    return cmd === undefined || cmd.includes(baseName(claim.command));
  });
}

/** `/opt/homebrew/bin/claude` -> `claude`, so the reuse guard compares the part a `ps` line shows
 *  whichever way the executable was resolved at spawn time. */
function baseName(command: string): string {
  const cut = command.lastIndexOf('/');
  return cut === -1 ? command : command.slice(cut + 1);
}
