import { type ChildProcess, execFile, execSync, spawn } from '../../shared/low-priority.ts';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Surreal } from 'surrealdb';
import { SEED } from '../recipes/seed.ts';
import { retryConflictingQueries, retryOnConflict } from './conflict.ts';
import { ensureGuideDir } from './guide-dir.ts';
import { readOrCreateNamespace, readRecordedPort, writeRecordedPort } from './project-registry.ts';
import { applySchema } from './schema.ts';
import { migrateLegacyStateFiles } from './session-state.ts';
import { readTagNames } from './tag-names.ts';

// The port a FIRST guide-cli daemon on this machine prefers, and the port every existing hook
// script and the opencode plugin default `GUIDE_DB_URL` to.
// It is no longer a machine-wide singleton: `resolveProjectDaemon` below only adopts it when no
// other project's daemon already authoritatively holds it (see that function's doc comment).
// A project that gets it keeps it forever via `.guide/port` — this is why the CURRENT real
// project's tracker, already running here, never has to move.
export const PORT = 27184;
const HOST = '127.0.0.1';
const DB_NAME = 'guide';
const RPC_TIMEOUT_MS = 3000;
/** The second handshake attempt's budget — a busy daemon answers late, not never. */
const RPC_RETRY_TIMEOUT_MS = 10_000;
/**
 * Ceiling on how long a freshly spawned daemon may take to answer a query. Opening a large
 * surrealkv store is genuinely slow (the recovered tracker store took far longer than the 5s this
 * used to allow, which made every cold guide-cli invocation fail and forced a manual `nohup surreal
 * start`), so the ceiling is generous and we poll until the daemon actually answers rather than
 * assuming any fixed duration.
 */
const DEFAULT_START_TIMEOUT_MS = 120_000;

/**
 * Walk up from `start` looking for a project root marker.
 * Markers come by tier from the seed recipe `rootMarkers` (the store is not open yet): today
 * tier 1 is the monorepo marker (wins over any nested repo), tier 2 the repo marker.
 * Undefined when neither tier finds a marker by the time it reaches $HOME or the filesystem root.
 */
function searchRoot(from: string): string | undefined {
  const start = resolve(from);
  const home = homedir();

  const walkUp = (hasMarker: (dir: string) => boolean): string | undefined => {
    let dir = start;
    for (;;) {
      if (hasMarker(dir)) return dir;
      if (dir === home || dir === dirname(dir)) return undefined;
      dir = dirname(dir);
    }
  };

  for (const tier of SEED.rootMarkers) {
    const found = walkUp(dir => tier.some(m => existsSync(join(dir, m))));
    if (found) return found;
  }
  return undefined;
}

/**
 * The project root: `searchRoot` from `cwd`, and failing that from the directory of the ENTRY
 * SCRIPT.
 *
 * The fallback exists because `step -` — the stdin escape hatch the worker contract tells agents
 * to use for long payloads — is normally run by ABSOLUTE entry path from a session scratchpad,
 * which is in no project at all. Consulting only `process.cwd()` killed that invocation before the
 * page ran; piped through `grep` it looked like a page that ran and did nothing, and the natural
 * re-send duplicated the `capture` (an exact-match guard in `runCapture` catches that now, but
 * the fallback is still what keeps the first send from vanishing). The entry script lives in the
 * tracker's own repo, so the fallback resolves the very same root — and therefore the very same
 * `.guide` store — that a caller standing in the repo root would get.
 *
 * cwd still WINS whenever it resolves, so running the CLI against another project from inside that
 * project is unaffected; the fallback only ever fires where there was no answer at all before.
 *
 * Throws if neither origin finds a marker. Callers must let that surface on stderr with a non-zero
 * exit (`main()`'s catch in index.ts does) — a silent stdout no-op is what invites the re-send.
 */
export function findProjectRoot(
  cwd: string = process.cwd(),
  entry: string | undefined = process.argv[1],
): string {
  const fromCwd = searchRoot(cwd);
  if (fromCwd) return fromCwd;

  const fromEntry = entry ? searchRoot(dirname(resolve(entry))) : undefined;
  if (fromEntry) return fromEntry;

  throw new Error(
    `Could not find project root (${SEED.rootMarkers.flat().join(' or ')}) walking up from ${cwd}` +
      (entry ? ` or from the entry script ${entry}` : ''),
  );
}

async function isServerRunning(port: number): Promise<boolean> {
  try {
    await execFileAsync('curl', ['-sf', `http://${HOST}:${port}/health`], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Readiness probe for a daemon we just spawned: connect, sign in and run a trivial query, all
 * under one timeout. Stricter than a bare WebSocket-accepts check on purpose — SurrealDB binds
 * the port before a large surrealkv store has finished opening, so "accepts a WebSocket" is not
 * yet "can serve queries", and returning at that point pushes the wait onto the first real
 * statement.
 */
async function isDaemonAnswering(port: number, namespace: string): Promise<boolean> {
  const probe = new Surreal();
  try {
    await Promise.race([
      (async () => {
        await probe.connect(`ws://${HOST}:${port}/rpc`);
        await probe.signin({ username: 'root', password: 'root' });
        await probe.use({ namespace, database: DB_NAME });
        await probe.query('RETURN 1');
      })(),
      new Promise((_, reject) =>
        setTimeout(() => {
          reject(new Error('timeout'));
        }, RPC_TIMEOUT_MS),
      ),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    await probe.close().catch(() => undefined);
  }
}

/**
 * Whether the daemon on `port` answers a query over plain HTTP. Only meaningful next to a FAILED
 * `isDaemonAnswering`: storage answering while the RPC socket does not is the wedged-websocket
 * shape `stopWedgedWebsocketDaemon` clears. A daemon still opening its store answers neither.
 */
async function isHttpAnswering(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://${HOST}:${port}/sql`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from('root:root').toString('base64')}`,
      },
      body: 'RETURN 1;',
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * PID of whatever process is actually LISTENing on `port` right now, or null if nothing is (or
 * `lsof` itself is unavailable). Used only to settle a startup race (see `startDaemon`) — checking
 * `child.exitCode` alone is not enough, because a losing sibling's own bind failure can take
 * noticeably longer to surface (confirmed empirically: ~900ms) than the WINNING daemon takes to
 * start answering queries, so "our own child hasn't exited YET" is not proof we won.
 */
async function listeningPid(port: number): Promise<null | number> {
  try {
    const out = (
      await execFileAsync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], {
        encoding: 'utf8',
        timeout: 2000,
      })
    ).stdout.trim();
    const pid = Number(out.split('\n')[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Is anything at all listening at `port`? Used to decide, without a `lsof`/argv inspection, that a
 * port is ours to bind — a plain TCP connect attempt is enough to tell "occupied" from "free".
 */
function isPortOpen(port: number, host: string = HOST): Promise<boolean> {
  return new Promise(settle => {
    const socket = createConnection({ port, host, timeout: 500 });
    const finish = (open: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      settle(open);
    };
    socket.once('connect', () => {
      finish(true);
    });
    socket.once('timeout', () => {
      finish(false);
    });
    socket.once('error', () => {
      finish(false);
    });
  });
}

/**
 * Ask the OS for a currently-free TCP port by binding to port 0 and reading back what it chose,
 * then releasing it immediately. There is an inherent (and here, acceptable — single-machine,
 * low-frequency) TOCTOU race between the release and whoever binds it next; the mechanism this
 * implements never trusts that race alone for CORRECTNESS (a project only ever "owns" a port once
 * its own daemon is confirmed listening there, see `resolveProjectDaemon`), only for picking a
 * likely-free starting point.
 */
export function findFreePort(host: string = HOST): Promise<number> {
  return new Promise((settle, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, host, () => {
      const address = srv.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      srv.close(() => {
        settle(port);
      });
    });
  });
}

/**
 * Does the SurrealDB instance listening at `port` already carry `namespace`? `INFO FOR ROOT`
 * lists every namespace WITHOUT creating one (unlike `USE`, which auto-creates as root) — the only
 * way to tell "this is a daemon we (this project) already claimed before" from "this port has
 * somebody else's fresh or foreign SurrealDB on it" without ever touching the other project's data.
 */
export async function portServesNamespace(port: number, namespace: string): Promise<boolean> {
  const probe = new Surreal();
  try {
    await Promise.race([
      probe.connect(`ws://${HOST}:${port}/rpc`),
      new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error('timeout'));
        }, RPC_TIMEOUT_MS);
      }),
    ]);
    await probe.signin({ username: 'root', password: 'root' });
    const [info] = await probe.query<[{ namespaces?: Record<string, string> }]>('INFO FOR ROOT');
    return namespace in (info?.namespaces ?? {});
  } catch {
    return false;
  } finally {
    await probe.close().catch(() => undefined);
  }
}

/**
 * The port a project with no `.guide/port` yet should try first. Always `PORT` (27184) in
 * production — overridable via `GUIDE_DAEMON_DEFAULT_PORT` so tests/scratch projects never even
 * probe the real machine's default daemon, let alone risk claiming or displacing it.
 */
function defaultPort(env: Record<string, string | undefined> = process.env): number {
  const raw = env.GUIDE_DAEMON_DEFAULT_PORT;
  if (raw === undefined || raw.trim() === '') return PORT;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : PORT;
}

/**
 * How long `startDaemon` keeps polling for readiness, in ms. Override with
 * `GUIDE_DAEMON_START_TIMEOUT_MS` (a positive number of milliseconds); anything unparseable or
 * non-positive falls back to the default.
 */
export function startTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.GUIDE_DAEMON_START_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_START_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_START_TIMEOUT_MS;
}

/**
 * Extract the project root a daemon serves from its command line. SurrealDB is started with
 * `surrealkv:<root>/.guide/db` as its data-path argument, so the argv of the process listening
 * on our port tells us exactly which project's tracker it is serving. Returns null when the
 * command line can't be read or carries no `surrealkv:` path.
 */
export function rootFromCommandLine(commandLine: string): null | string {
  const match = commandLine.match(/surrealkv:([^\s]+)/);
  return match ? match[1] : null;
}

/**
 * How long a daemon gets to shut itself down cleanly after SIGTERM before we give up on it. Ample
 * on purpose: SurrealDB flushes and compacts a large surrealkv store on the way out, and waiting
 * minutes is strictly better than the alternative (see `terminatePid`).
 */
const SHUTDOWN_GRACE_MS = 120_000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Ask a process to exit and wait until it actually has. Returns true once it is gone, false if it
 * was still alive when `graceMs` ran out.
 *
 * SIGTERM only — deliberately no SIGKILL escalation, ever. surrealkv is an LSM store: a kill
 * landing mid-write leaves value-log pointers with no durable value behind them. That is not
 * theoretical, it happened on 2026-08-19, when rapid kill/restart cycles on this port left 646
 * dangling vlog pointers plus orphaned numeric database ids and the whole tracker read as empty;
 * recovery was hours of KV-level forensics and 3 task records were lost for good. So when a daemon
 * will not stop politely we report that and let the caller fail loudly, rather than trading the
 * store for a free port.
 *
 * When SIGTERM does not work, the rule is: report it, do not escalate, and LEAVE THE PROCESS
 * ALIVE. Never SIGKILL a surreal — including a scratch one under `/T`, whose store is disposable
 * and whose port and few MB the OS reclaims at the next reboot. A daemon that will not die is
 * worth one ephemeral port; a predicate deciding it is "safe" to destroy a store is worth the
 * 2026-08-19 incident all over again.
 *
 * Worked example, pid 31952 (scratch store `…/T/guide-isolation-lEdpDj/.guide/db`, alive 29h
 * across three SIGTERMs, `Ss`, 0% CPU): it was never SIGTERM-deaf. The handler HAD run — no TCP
 * socket left open at all, port 59666 answers `connection refused` — and `sample` shows the main
 * thread parked in `_pthread_join`/`__ulock_wait` while the `surrealkv-commit-coordinator` thread
 * sits in `pthread_cond_wait` and the process still holds `LOCK` and the WAL fds. So the hang is
 * surrealkv shutdown never joining its commit coordinator, AFTER the listener is gone: nothing
 * about it is scratch-specific, so it can strand a real project daemon too (filed separately).
 * Handled per this rule = left alive, diagnosed, documented. Further signals are pointless; the
 * store directory was NOT swept out from under it, it still exists on disk.
 */
export async function terminatePid(pid: number, graceMs = SHUTDOWN_GRACE_MS): Promise<boolean> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // race: process already died — nothing to wait for
    return true;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(50);
  }
  return !isPidAlive(pid);
}

/** How long the HTTP-yes / websocket-no split must hold before the holder counts as wedged, so a
 * single slow websocket handshake under load never costs a daemon restart. */
const WEDGE_CONFIRM_MS = 15_000;
/** How long the first SIGTERM's graceful drain gets before we check whether it is stuck. */
const WEDGE_DRAIN_MS = 30_000;

/** The process calls `stopWedgedWebsocketDaemon` makes. Parameters only so that every branch can
 * be asserted without a real wedged daemon. */
export interface WedgeStopper {
  signal: (pid: number) => void;
  isAlive: (pid: number) => boolean;
  ports: (pid: number) => Promise<number[] | undefined>;
  sleep: (ms: number) => Promise<void>;
}

const realWedgeStopper: WedgeStopper = {
  signal: pid => process.kill(pid, 'SIGTERM'),
  isAlive: pid => isPidAlive(pid),
  ports: pid => listeningPortsForPid(pid),
  sleep,
};

async function waitForExit(pid: number, ms: number, stopper: WedgeStopper): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!stopper.isAlive(pid)) return true;
    await stopper.sleep(250);
  }
  return !stopper.isAlive(pid);
}

/**
 * Stop a daemon whose store answers over HTTP but whose websocket RPC no longer accepts sessions,
 * so a fresh one can be spawned on the same store. Returns true once the process is gone.
 *
 * Measured on pid 37935 (surreal 3.2.4, 2026-11-03): one dead client connection (`CLOSED`) kept a
 * server-side task alive forever. New websocket upgrades got no reply at all while `/sql` answered
 * in under 1ms, and SIGTERM's graceful shutdown tore the listener down and then waited on that
 * same task indefinitely. A SECOND SIGTERM is surreal's own "terminate immediately" — still a
 * signal surreal handles, not a SIGKILL — and it exited in 3s with the store intact (it reopened
 * with every task, after WAL replay). `terminatePid`'s no-escalation rule stands for every other
 * shape: the second signal is sent only once the listener is gone (graceful shutdown provably
 * started, so no client can be mid-write), and never when `lsof` cannot say.
 */
export async function stopWedgedWebsocketDaemon(
  pid: number,
  stopper: WedgeStopper = realWedgeStopper,
  drainMs = WEDGE_DRAIN_MS,
  graceMs = SHUTDOWN_GRACE_MS,
): Promise<boolean> {
  try {
    stopper.signal(pid);
  } catch {
    return true;
  }
  if (await waitForExit(pid, drainMs, stopper)) return true;
  const ports = await stopper.ports(pid);
  if (ports === undefined || ports.length > 0) return false;
  try {
    stopper.signal(pid);
  } catch {
    return true;
  }
  return waitForExit(pid, graceMs, stopper);
}

/**
 * The `surreal` build this CLI spawns, pinned instead of implied by whatever happens to sit in
 * `~/.surrealdb`. 3.2.4 is the build every project daemon on this machine runs, and `schema.ts`
 * records the schema as re-verified on it (first measured on 3.0.0). Never pin backwards: a store
 * written by a newer engine must not be reopened by an older one.
 *
 * Deliberately a const here rather than package.json or a config file of its own: `ensureBinary`
 * is the only consumer. Exported only so a test can assert the mismatch report against the pin
 * instead of re-typing the string. NOTE `package.json`'s `surrealdb` dependency is the CLIENT
 * library on a different version line — do not "reconcile" the two.
 */
export const SURREAL_VERSION = '3.2.4';

/** `surreal version` prints `3.0.0 for macos on aarch64`; the leading semver is the whole answer.
 * Measured on this machine 2026-09-07 — `~/.surrealdb/surreal version` exits 0 with that line. */
export function parseSurrealVersion(output: string): string | undefined {
  return /^\s*v?(\d+\.\d+\.\d+[\w.+-]*)/.exec(output)?.[1];
}

/**
 * The words a run gets when the binary it is about to spawn is not the pinned build, or
 * `undefined` when it matches. `found === undefined` means `<bin> version` did not run or did not
 * parse — reported as such rather than crashed on, because the pin exists to diagnose.
 */
export function surrealVersionReport(
  found: string | undefined,
  binPath: string,
): string | undefined {
  if (found === SURREAL_VERSION) return undefined;
  const what = found === undefined ? 'did not report a readable version' : `reports ${found}`;
  return (
    `SurrealDB version mismatch: tracker pins ${SURREAL_VERSION}, but ${binPath} ${what}.\n` +
    '  That path is the binary tracker SPAWNS. `surreal` on PATH may be a different build, so ' +
    '`surreal version` answers the wrong question; run recovery commands with that path, never ' +
    'bare `surreal`, or the store opens under an engine that did not write it.\n' +
    '  To install the pinned build: curl -sSf https://install.surrealdb.com | sh -s -- --version ' +
    `v${SURREAL_VERSION}`
  );
}

/** The version check's one subprocess, run once per `ensureBinary` call. A binary that cannot even
 * print its version is still handed to the caller as a mismatch report, never as a throw. */
async function readSurrealVersion(binPath: string): Promise<string | undefined> {
  try {
    // Async: this runs on every daemon start, in the extension host too, where a synchronous
    // exec of the surreal binary held the event loop 509 ms in a profiled activation (2026-09-30).
    const { stdout } = await execFileAsync(binPath, ['version'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    return parseSurrealVersion(stdout);
  } catch {
    return undefined;
  }
}

/**
 * The pinned `surreal` binary, installing it only if nothing is there at all.
 *
 * The two branches treat a version mismatch ASYMMETRICALLY on purpose:
 *  · An EXISTING binary only WARNS and proceeds. Throwing would lock every Claude session on this
 *    machine out of its live tracker the moment the user upgraded their own surreal, and this
 *    process is usually the only route back in. The pin is here to make the divergence sayable.
 *  · A FRESH auto-install that lands on something other than the pin FAILS. That branch is what
 *    produced the "build nobody chose" in the first place (it used to take `latest.txt`, v3.2.4 on
 *    2026-09-07), and at that point no store exists and no daemon is running, so nothing is being
 *    protected by proceeding.
 */
async function ensureBinary(): Promise<string> {
  const surrealBin = join(homedir(), '.surrealdb', 'surreal');
  if (existsSync(surrealBin)) {
    const report = surrealVersionReport(await readSurrealVersion(surrealBin), surrealBin);
    if (report !== undefined) console.warn(`WARNING: ${report}`);
    return surrealBin;
  }

  console.log(`SurrealDB not found. Installing v${SURREAL_VERSION}...`);
  try {
    // `--version` is a real installer flag, not a guess: https://install.surrealdb.com (read
    // 2026-09-07) parses `-v|--version` into `VERSION`, builds its download URL from it, and
    // `download.surrealdb.com/latest.txt` returns a `v`-prefixed tag — hence the `v` here.
    execSync(`curl -sSf https://install.surrealdb.com | sh -s -- --version v${SURREAL_VERSION}`, {
      stdio: 'inherit',
      timeout: 60000,
    });
  } catch {
    throw new Error(
      'Failed to install SurrealDB. Install manually:\n' +
        `  curl -sSf https://install.surrealdb.com | sh -s -- --version v${SURREAL_VERSION}\n` +
        'Then retry.',
    );
  }

  if (!existsSync(surrealBin)) {
    throw new Error(
      `SurrealDB installed but binary not found at ${surrealBin}. The installer prefers ` +
        '/usr/local/bin and falls back to ~/.surrealdb only when that is not writable, so check ' +
        'whether it landed on your PATH instead.',
    );
  }
  const report = surrealVersionReport(await readSurrealVersion(surrealBin), surrealBin);
  if (report !== undefined) {
    throw new Error(`Refusing to spawn a just-installed SurrealDB.\n${report}`);
  }
  console.log(`SurrealDB v${SURREAL_VERSION} installed successfully.`);
  return surrealBin;
}

/** Where a project's `surreal` processes write their own stdout/stderr, so a start failure can
 * report what SurrealDB itself said instead of only that it never answered. */
const DAEMON_LOG_FILENAME = 'daemon.log';
/** How long the poll loop below waits between readiness probes. */
const DAEMON_POLL_MS = 200;
/** How long a SurrealDB process this call spawned gets to stop after we give up on it. Far
 * shorter than `SHUTDOWN_GRACE_MS` on purpose: it has not served a query yet, so it has nothing
 * substantial to flush, and the caller is already failing. */
const ABANDON_GRACE_MS = 10_000;

/** Bytes already in the daemon log, i.e. where THIS attempt's output will start. */
function daemonLogSize(logPath: string): number {
  try {
    return statSync(logPath).size;
  } catch {
    return 0;
  }
}

/** Whatever `surreal` appended to the log since `from`, ready to fold into an error message. */
function daemonLogTail(logPath: string, from: number, limit = 2000): string {
  let text = '';
  try {
    text = readFileSync(logPath).subarray(from).toString('utf8').trim();
  } catch {
    return '';
  }
  if (text === '') return `\nSurrealDB itself logged nothing to ${logPath}.`;
  const tail = text.length > limit ? `…${text.slice(-limit)}` : text;
  return `\nSurrealDB itself said (${logPath}):\n${tail}`;
}

/** Has this child process finished, either by exiting or by being signalled? */
function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Spawn a detached SurrealDB daemon serving `root/.guide/db` on `port` under `namespace`, then
 * poll until it answers a query (up to `startTimeoutMs()`) AND the process actually LISTENing on
 * `port` is the one this call itself spawned — the second check catches the rare startup race
 * where some OTHER process (typically a sibling `resolveProjectDaemon` call for a different
 * project, contending for the same preferred starting port) won the bind on `port` between our
 * freshness check and our spawn. Comparing `listeningPid(port)` against `child.pid` is used rather
 * than only `child.exitCode`, because a losing child's own bind-failure exit can lag noticeably
 * behind the WINNING daemon starting to answer queries — trusting "our child hasn't exited yet" at
 * that moment is not proof we won (see `resolveProjectDaemon`, which retries on a different port
 * instead of ever touching whatever is actually there).
 *
 * Three things it will NOT do, each measured:
 *  · Wait out the ceiling on a process that is already gone. Both race checks above sit behind
 *    "the port answers", so a lane whose own `surreal` died silently reached neither and burned
 *    the full 120s (1 of 10 cold lanes, ~2 runs in 8). The commonest cause is a duplicate writer:
 *    `Database at <root>/.guide/db/LOCK is already locked by another process`, exit 1 in under a
 *    second.
 *  · Discard what SurrealDB said. `stdio` was `'ignore'`, which is why every such failure read as
 *    an unexplained timeout; the process now logs to `.guide/daemon.log` and this call reports the
 *    slice its own attempt appended.
 *  · Leave the process it spawned behind when it gives up — a second writer on a held surrealkv
 *    store is the 2026-08-19 corruption shape. SIGTERM only, never SIGKILL.
 */
export async function startDaemon(root: string, port: number, namespace: string): Promise<void> {
  const logPath = join(ensureGuideDir(root), DAEMON_LOG_FILENAME);
  const logFrom = daemonLogSize(logPath);

  const surrealBin = await ensureBinary();
  const log = openSync(logPath, 'a');
  let child;
  try {
    child = spawn(
      surrealBin,
      [
        'start',
        '--bind',
        `${HOST}:${port}`,
        '--user',
        'root',
        '--pass',
        'root',
        '--log',
        'warn',
        '--allow-all',
        `surrealkv:${root}/.guide/db`,
      ],
      {
        detached: true,
        // Not `'ignore'`: surreal's own diagnosis of why it never answered (a bind failure, or the
        // "IO error ... lock" a SECOND writer on one surrealkv store gets) was being discarded, so
        // every start failure read as an unexplained timeout. The log file is per project store and
        // append-only, and each attempt reports only the slice it appended (`logFrom`).
        stdio: ['ignore', log, log],
      },
    );
  } finally {
    closeSync(log);
  }
  child.unref();

  /**
   * Give up on this attempt — after stopping the SurrealDB process it spawned, because leaving
   * that behind is exactly the second writer on one surrealkv store that the 2026-08-19 incident
   * was (`docs/INCIDENT_2026-08-19_DB_RECOVERY.md`). SIGTERM only, never SIGKILL.
   */
  const abandon = async (reason: string): Promise<never> => {
    // `child.pid` is undefined only when the spawn itself never produced a process — and NEVER
    // pass 0 to `terminatePid`: `process.kill(0, …)` signals this process's whole group.
    const pid = child.pid;
    const stopped = pid === undefined ? true : await terminatePid(pid, ABANDON_GRACE_MS);
    throw new Error(
      reason +
        (stopped
          ? ''
          : `\nIts pid ${String(pid)} did not stop within ${Math.round(ABANDON_GRACE_MS / 1000)}s — ` +
            'it may still be holding the store; SIGTERM it again, never -9.') +
        daemonLogTail(logPath, logFrom),
    );
  };

  const ceiling = startTimeoutMs();
  const start = Date.now();
  while (Date.now() - start < ceiling) {
    // Poll until the daemon actually answers a query. A big store can take minutes to open, and it
    // binds the port well before then, so neither the health check nor a WebSocket upgrade alone
    // means ready.
    if ((await isServerRunning(port)) && (await isDaemonAnswering(port, namespace))) {
      const holder = await listeningPid(port);
      if (holder !== null && holder !== child.pid) {
        return abandon(
          `Lost a startup race for port ${port}: pid ${holder} is listening there, not the ` +
            `SurrealDB process this call spawned (pid ${String(child.pid)}). Not claiming it.`,
        );
      }
      if (holder === null && hasExited(child)) {
        return abandon(
          `Lost a startup race for port ${port}: the SurrealDB process this call spawned already ` +
            'exited, but something else now answers there. Not claiming it.',
        );
      }
      return;
    }
    // Both race checks above sit behind "it answers", so a lane whose OWN child died silently used
    // to reach neither and spun out the whole ceiling — measured as a 120s hang on a lane that had
    // spawned a duplicate writer on an already-held store. There is nothing left to wait for once
    // our own process is gone, so fail in seconds and say why.
    if (hasExited(child)) {
      return abandon(
        `The SurrealDB process this call spawned for port ${port} (pid ${String(child.pid)}) ` +
          `exited after ${Date.now() - start}ms without answering ` +
          `(code ${String(child.exitCode)}, signal ${String(child.signalCode)}).`,
      );
    }
    // `await`, not the `execSync('sleep 0.2')` this used to be: a synchronous sleep blocks the
    // event loop, so the child's own exit is never even delivered between polls and the check
    // above could not fire.
    await sleep(DAEMON_POLL_MS);
  }
  return abandon(
    `SurrealDB failed to answer within ${Math.round(ceiling / 1000)}s. Opening a large store can take ` +
      'longer — raise GUIDE_DAEMON_START_TIMEOUT_MS (milliseconds) and try again.\n' +
      'If it is wedged instead: kill any orphaned surreal processes (SIGTERM, never -9 — a SIGKILL ' +
      'mid-write can corrupt the store) and retry.\n' +
      `  lsof -ti tcp:${port} -sTCP:LISTEN | xargs kill`,
  );
}

export interface ProjectDaemon {
  port: number;
  namespace: string;
}

/**
 * Resolve the SurrealDB port + namespace this PROJECT (`root`) should use, spawning a daemon if
 * needed — without ever stopping, restarting, or otherwise touching a daemon this project did not
 * itself just spawn. Replaces the old machine-wide "kill and restart on root mismatch" singleton
 * (the exact mechanism behind the 2026-08-19 data-loss incident, see
 * `docs/INCIDENT_2026-08-19_DB_RECOVERY.md`) with per-project isolation:
 *
 * 1. `namespace` is this project's own, stable forever (`project-registry.ts`).
 * 2. The candidate port is whatever `.guide/port` last recorded, or the shared default `PORT`
 *    (27184) on a project's very first run — which is also why the CURRENT, already-running
 *    project keeps 27184 with zero disruption: nothing else is contending for it.
 * 3. Nothing listening at the candidate port → it is free and ours; spawn there, record it.
 * 4. Something listening AND it already carries our namespace → it is our own daemon from a
 *    previous run (or one we share the candidate port with legitimately); reuse it as-is.
 * 5. Something listening WITHOUT our namespace → NOT authorized. It may be a different project's
 *    daemon, or a foreign/unrelated process. Per the incident's hard lesson we never kill or
 *    restart it — we claim a different, OS-verified-free port instead and overwrite `.guide/port`.
 * 6. …but never by adding a writer to a store that already has one: before any spawn, and again
 *    after a failed one, `adoptStoreDaemon` looks for a `surreal` process serving THIS store on
 *    ANY port and adopts it (steps 2-5 only ever look at one port, which is how a lane whose
 *    namespace probe came back false ended up spawning a duplicate writer and hanging 120s).
 *
 * SPAWNING IS SERIALISED PER ROOT (`.guide/daemon.pid`, see `withDaemonLock`). Steps 3-5 above
 * only settle a race between DIFFERENT projects for one port; N processes of the SAME project
 * starting COLD all found their candidate port free at the same instant, all lost the bind to each
 * other, and all retried on a fresh port of their own — measured: 10 simultaneous cold
 * `step {"help":"ops"}` calls left ELEVEN daemons on eleven ports, every one of them opening the
 * SAME surrealkv store, and 2 of the 10 timed out waiting. Concurrent writers on one surrealkv
 * store is the shape of the 2026-08-19 corruption incident, so this is a correctness bug and not a
 * tidiness one. With the lock, the loser waits for the winner and then ADOPTS its daemon.
 */
export async function resolveProjectDaemon(root: string): Promise<ProjectDaemon> {
  const namespace = readOrCreateNamespace(root);

  // Fast path: a daemon for this project is already up (this run's winner, or a previous run's).
  // Costs one TCP connect when nothing is there, and never takes the lock.
  const running = await adoptRunningDaemon(root, namespace);
  if (running) return running;

  return withDaemonLock(root, namespace, async () => {
    // Re-probe under the lock: the holder we queued behind has just recorded its port.
    const winner = await adoptRunningDaemon(root, namespace);
    return winner ?? (await spawnProjectDaemon(root, namespace));
  });
}

/**
 * The daemon this project can simply reuse, or undefined if there is none. That is the recorded
 * `.guide/port` (or the shared default on a first run) with something listening on it that already
 * carries THIS project's namespace — i.e. steps 2 and 4 of `resolveProjectDaemon`'s contract.
 * Never spawns, never writes anything but `.guide/port`, and never touches a daemon serving a
 * namespace that is not ours.
 */
async function adoptRunningDaemon(
  root: string,
  namespace: string,
): Promise<ProjectDaemon | undefined> {
  const recordedPort = readRecordedPort(root);
  const candidatePort = recordedPort ?? defaultPort();
  if (!(await isPortOpen(candidatePort))) return undefined;
  if (!(await portServesNamespace(candidatePort, namespace))) return undefined;
  if (!(await rememberedHolderServes(root, candidatePort))) {
    const holder = await storeHolderOnPort(root, candidatePort);
    if (holder === null) return undefined;
    if (holder !== undefined) rememberHolder(root, holder, candidatePort);
  }
  if (recordedPort === null) writeRecordedPort(root, candidatePort);
  return { namespace, port: candidatePort };
}

/**
 * THE NAMESPACE IS NOT AN IDENTITY.
 *
 * `portServesNamespace` was the whole of step 4, and a namespace is not unique to a project: every
 * tracker created before per-project namespaces got the legacy name `agent`, so three roots on
 * one machine all carry it AND all recorded
 * the shared default port 27184. Whichever of them spawns first owns that port; the other two then
 * saw "something is listening and it serves `agent`" and adopted a daemon holding SOMEBODY ELSE'S
 * store. Every query then succeeded — the schema applies, `USE agent` works — and answered with
 * empty row sets, which is a board of zeros with an empty task list, an empty questions tab and no
 * error at all. USER REPORT, 2026-09-19: "the board lost all the current tasks again".
 *
 * A daemon is ours only if a process serving THIS root's store is the one listening there — the
 * same evidence `adoptStoreDaemon` already trusts, read from the holder's own command line.
 *
 * Inconclusive is not a rejection: when `lsof` cannot say which ports a holder listens on, this
 * accepts, which is the behaviour that existed before. What it refuses is the case it was written
 * for — a store with NO daemon of its own, next to a port that something else is answering on.
 */
export async function servesThisStore(
  root: string,
  port: number,
  pidsForStore: (root: string) => Promise<number[]> = daemonPidsForStore,
  portsForPid: (pid: number) => Promise<number[] | undefined> = pid => listeningPortsForPid(pid),
): Promise<boolean> {
  return (await storeHolderOnPort(root, port, pidsForStore, portsForPid)) !== null;
}

/**
 * `servesThisStore`, naming the holder: its pid when one is seen listening on `port`, `undefined`
 * when the answer is an inconclusive accept (the listing failed, or `lsof` could not say), and
 * `null` when refused.
 */
async function storeHolderOnPort(
  root: string,
  port: number,
  pidsForStore: (root: string) => Promise<number[]> = daemonPidsForStore,
  portsForPid: (pid: number) => Promise<number[] | undefined> = pid => listeningPortsForPid(pid),
): Promise<null | number | undefined> {
  let pids: number[];
  try {
    pids = await pidsForStore(root);
  } catch {
    return undefined;
  }
  if (pids.length === 0) return null;
  const holderPorts = await Promise.all(pids.map(pid => portsForPid(pid)));
  const listening = pids.find((_, i) => holderPorts[i]?.includes(port));
  if (listening !== undefined) return listening;
  return holderPorts.includes(undefined) ? undefined : null;
}

/**
 * THE HOLDER, REMEMBERED. `servesThisStore` reads the WHOLE process table and then runs `lsof` on
 * every holder, and it did so on every connect — every `guide` call and every board (re)connect —
 * to re-establish a fact that almost never changes. MEASURED 2026-09-26 on an idle machine: 64ms
 * for `ps -axo` plus 42ms for `lsof`, against 7ms for `ps -o command= -p <pid>`; under load the
 * full listing has been measured at 375ms and past 5s (see `PS_TIMEOUT_MS`).
 *
 * So the holder last confirmed is kept in `.guide/daemon-holder` as `<pid> <port>` — a file, not
 * module state, because each `guide` call is its own process — and re-checked with that one
 * single-pid `ps`: the live command line must still name THIS store and bind THIS port, which is
 * the same evidence the full sweep trusts. A holder that exited, or a pid recycled by something
 * else, fails the check, is forgotten, and the full discovery runs as before.
 */
const HOLDER_FILENAME = 'daemon-holder';

/** How a lookup reads one live pid's command line (`undefined` when that pid is gone). A
 * parameter only so the cache can be asserted without a real daemon. */
export type CommandReader = (pid: number) => Promise<string | undefined>;

const runPsForPid: CommandReader = async pid => {
  try {
    const out = await execFileAsync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
    });
    return out.stdout.trim() || undefined;
  } catch {
    return undefined; // `ps` exits non-zero when the pid is gone
  }
};

/** Is `commandLine` a surreal serving `root`'s store bound to `port`? */
export function servesStoreOnPort(commandLine: string, root: string, port: number): boolean {
  const store = /surrealkv:(.+)\/\.guide\/db(?:\s|$)/.exec(commandLine);
  const bind = /--bind\s+\S*:(\d+)(?:\s|$)/.exec(commandLine);
  return (
    store !== null &&
    bind !== null &&
    Number(bind[1]) === port &&
    canonicalPath(store[1]) === canonicalPath(root)
  );
}

function holderPath(root: string): string {
  return join(ensureGuideDir(root), HOLDER_FILENAME);
}

export function rememberHolder(root: string, pid: number, port: number): void {
  try {
    writeFileSync(holderPath(root), `${pid} ${port}\n`);
  } catch {
    /* best-effort: without it the next lookup simply runs the full discovery */
  }
}

function forgetHolder(root: string): void {
  try {
    unlinkSync(holderPath(root));
  } catch {
    /* already gone */
  }
}

/** Does the remembered holder still serve `root`'s store on `port`? Forgets it when not. */
export async function rememberedHolderServes(
  root: string,
  port: number,
  commandOf: CommandReader = runPsForPid,
): Promise<boolean> {
  let pid: number;
  let heldPort: number;
  try {
    [pid, heldPort] = (await readFile(holderPath(root), 'utf8')).trim().split(/\s+/).map(Number);
  } catch {
    return false;
  }
  if (heldPort === port && Number.isInteger(pid) && pid > 0) {
    const commandLine = await commandOf(pid);
    if (commandLine !== undefined && servesStoreOnPort(commandLine, root, port)) return true;
  }
  forgetHolder(root);
  return false;
}

/**
 * Start this project's daemon and record where it landed. Only ever called with the per-root spawn
 * lock held (or after waiting for it hit its ceiling), and only once `adoptRunningDaemon` has said
 * there is nothing to reuse.
 */
async function spawnProjectDaemon(root: string, namespace: string): Promise<ProjectDaemon> {
  // Before spawning anything: is some process ALREADY serving this project's store, on any port?
  // `adoptRunningDaemon` only ever looks at the recorded/default port, so a daemon that had been
  // moved to an OS-chosen one — or one whose namespace probe timed out under a cold-start storm —
  // read as "nothing to reuse" here, and this function then spawned a SECOND writer on the very
  // store that daemon holds. That writer can never answer (surrealkv is single-writer), so the
  // lane burned the whole start ceiling and died: measured 120s on 1 of 10 cold lanes, ~2 runs in
  // 8. Adopting is always right, and never adding a second writer is the 2026-08-19 invariant.
  const holder = await adoptStoreDaemon(root, namespace);
  if (holder) return holder;

  const candidatePort = readRecordedPort(root) ?? defaultPort();
  let firstFailure: string | undefined;

  if (!(await isPortOpen(candidatePort))) {
    // The candidate port looked free, but another PROJECT's `resolveProjectDaemon` call may be
    // racing us for that exact same port right now (both saw it free, both spawned there). If ours
    // loses that race, `startDaemon` throws instead of silently claiming a foreign daemon — retry
    // once on a fresh, OS-verified-free port rather than surfacing the race to the caller.
    try {
      await startDaemon(root, candidatePort, namespace);
      writeRecordedPort(root, candidatePort);
      return { namespace, port: candidatePort };
    } catch (error) {
      // Kept, not swallowed: when the fresh-port attempt fails too, this is the error that says
      // why the FIRST one did, and discarding it turned every such failure into an unexplained
      // timeout on a port nobody had asked for.
      firstFailure = errorText(error);
    }
  }

  // A failed start is itself evidence that somebody else may have just come up on this store, so
  // re-attempt adoption before ever spawning again.
  const late = await adoptStoreDaemon(root, namespace);
  if (late) return late;

  // Something else holds the candidate port and it is not ours: claim a different, OS-verified-free
  // port instead of ever killing or restarting whatever is there.
  const freshPort = await findFreePort();
  try {
    await startDaemon(root, freshPort, namespace);
  } catch (error) {
    throw new Error(
      errorText(error) +
        (firstFailure === undefined
          ? ''
          : `\nThe earlier attempt on port ${candidatePort} had failed with: ${firstFailure}`),
      { cause: error },
    );
  }
  writeRecordedPort(root, freshPort);
  return { namespace, port: freshPort };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A `ps` that is slow under load is not evidence of anything: 5s was measured timing out on this
 * machine, so the call gets longer and is tried more than once before anyone concludes a store is
 * unheld. The worst case is deliberately bounded at 30s — well inside the 120s daemon-start
 * ceiling this ever runs under, and a caller that blocks for 30s is still better than one that
 * puts a second writer on a held surrealkv store. */
const PS_TIMEOUT_MS = 10_000;
const PS_ATTEMPTS = 3;

/** How this module asks the OS for the process table. A parameter only so that the retry and the
 * give-up arm below can be asserted without wedging a real `ps`. */
export type ProcessLister = () => Promise<string>;

const execFileAsync = promisify(execFile);

// Async, not `execSync`: this runs on every connect, and in the extension host a synchronous `ps`
// froze the whole host for its duration — measured 375–389 ms on a 926-process machine.
// `maxBuffer` well above the 1 MiB default, which a long process table can pass.
const runPs: ProcessLister = async () =>
  (
    await execFileAsync('ps', ['-axo', 'pid=,command='], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    })
  ).stdout;

/**
 * The process table, or an exception — never a plausible-looking empty answer.
 *
 * MEASURED 2026-09-20, `daemon-adopt-race.test.ts` failing about 1 run in 3 and leaving orphaned
 * `surreal` processes behind: under a loaded machine `ps` itself hit the 5s timeout
 * (`spawnSync /bin/sh ETIMEDOUT`, SIGTERM). The old code caught that and returned `[]`, which
 * `adoptStoreDaemon` reads as "NOTHING holds this store" — and then spawns a second writer on a
 * held surrealkv store, the exact shape of the 2026-08-19 corruption incident. One observed run
 * got as far as `Database at <root>/.guide/db/LOCK is already locked by another process`.
 *
 * So a listing that cannot be taken is retried, and if it still cannot be taken it THROWS. Every
 * caller is safe under a throw: `adoptStoreDaemon` fails the start loudly instead of duplicating
 * the writer, and `servesThisStore` already treats "cannot tell" as "ours".
 */
async function processListing(lister: ProcessLister): Promise<string> {
  let last: unknown;
  for (let attempt = 1; attempt <= PS_ATTEMPTS; attempt++) {
    try {
      return await lister();
    } catch (error) {
      last = error;
    }
  }
  throw new Error(
    `could not read the process table after ${PS_ATTEMPTS} attempts (${errorText(last)}) — ` +
      'refusing to answer "no daemon holds this store", because that answer spawns a second ' +
      'writer on a store that may well be held.',
  );
}

/**
 * Every SurrealDB process currently serving `root`'s store, identified by the one thing that says
 * so unambiguously: the `surrealkv:<root>/.guide/db` data-path argument in its command line. A
 * port sweep cannot find these — a daemon that lost a port race is moved to an OS-chosen ephemeral
 * port — and the store, not the port, is what may only ever have ONE writer.
 */
export async function daemonPidsForStore(
  root: string,
  lister: ProcessLister = runPs,
): Promise<number[]> {
  // A relative or empty root would make the needle match unrelated processes; refuse rather than
  // hand a caller a pid list it may be about to signal.
  if (!isAbsolute(root) || root === '/') {
    throw new Error(
      `daemonPidsForStore needs an absolute project root, got ${JSON.stringify(root)}`,
    );
  }
  // Compared by realpath, not by spelling: the CLI roots at `process.cwd()`, which macOS hands
  // back realpath'd (`/private/tmp/X`), while the extension roots at the workspace path (`/tmp/X`).
  // A literal match missed the other side's daemon, spawned a second writer, and that one died
  // with `Database at /tmp/X/.guide/db/LOCK is already locked by another process`.
  const store = canonicalPath(root);
  const listing = await processListing(lister);
  return listing
    .split('\n')
    .filter(line => {
      const held = line.match(/surrealkv:(.+)\/\.guide\/db(?:\s|$)/);
      return held !== null && canonicalPath(held[1]) === store;
    })
    .map(line => Number(line.trim().split(/\s+/)[0]))
    .filter(pid => Number.isInteger(pid) && pid > 0);
}

/** `path` with every symlink resolved, or `path` itself when it does not exist (yet). */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** How this module asks the OS which ports a pid listens on. A parameter only so that both
 * failure arms below can be asserted without a real wedged daemon. */
export type LsofRunner = (pid: number) => Promise<string>;

const runLsof: LsofRunner = async pid =>
  (
    await execFileAsync('lsof', ['-Pan', '-p', String(pid), '-iTCP', '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 2000,
    })
  ).stdout;

/**
 * Every TCP port `pid` is LISTENing on — an EMPTY list when it definitively listens on nothing,
 * and `undefined` when `lsof` could not say at all.
 *
 * That distinction is load-bearing: "holds the store and listens on nothing" is the wedged-shutdown
 * shape (see `terminatePid`) and gets its own diagnosis, so collapsing it with "we could not look"
 * — which the old single `catch { return [] }` did — would make that diagnosis lie on any machine
 * without `lsof`. Measured on this machine: `lsof` exits 1 with no output when it ran and found
 * nothing to report, and `execFile` rejects with `code: 'ENOENT'` when the binary is not there,
 * so the exit code separates them.
 */
export async function listeningPortsForPid(
  pid: number,
  lsof: LsofRunner = runLsof,
): Promise<number[] | undefined> {
  let out: string;
  try {
    out = await lsof(pid);
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? [] : undefined;
  }
  const ports = out.matchAll(/:(\d+)\s+\(LISTEN\)/g);
  return [...ports].map(match => Number(match[1])).filter(port => Number.isInteger(port));
}

/** One process holding this project's store, with whatever `lsof` could establish about its
 * listening sockets (`undefined` ports = `lsof` could not say). */
export interface StoreHolder {
  pid: number;
  ports: number[] | undefined;
}

/**
 * Why we are refusing to start, written for whoever has to clear it.
 *
 * Two states that used to share one message, because they need opposite advice:
 *  · a holder that DOES listen but has not answered yet is a sibling still opening the store, and
 *    SIGTERM is the right nudge if it never gets there;
 *  · a holder with ZERO listening sockets already tore its listener down and wedged in surrealkv
 *    shutdown. It will never answer, and SIGTERM will NOT clear it — measured on pid 31952, which
 *    absorbed three SIGTERMs and stayed `Ss` for 29h+ with its main thread parked in
 *    `_pthread_join` on an un-joinable surrealkv commit coordinator. Telling that reader to SIGTERM
 *    again just sends them round the loop they already ran.
 */
export function storeHolderRefusal(
  root: string,
  holders: StoreHolder[],
  timeoutMs: number,
): string {
  const seconds = Math.round(timeoutMs / 1000);
  const store = `${root}/.guide/db`;
  const inspect = `  ps -axo pid=,command= | grep 'surrealkv:${store}'`;
  const neverTwo =
    'Not starting a second writer on a surrealkv store that is already held — two writers ' +
    'corrupt it.';
  const wedged = holders.filter(holder => holder.ports?.length === 0).map(holder => holder.pid);
  const others = holders.filter(holder => holder.ports?.length !== 0).map(holder => holder.pid);

  if (wedged.length === 0) {
    return (
      `SurrealDB process(es) ${holders.map(holder => holder.pid).join(', ')} already hold this ` +
      `project's store (${store}) but none of them answered a query within ${seconds}s. ` +
      `${neverTwo}\nStop the wedged process (SIGTERM, never -9) and retry:\n${inspect}`
    );
  }
  const tail =
    others.length === 0
      ? ''
      : `\nProcess(es) ${others.join(', ')} DO listen but did not answer within ${seconds}s; ` +
        'those can be stopped with SIGTERM (never -9).';
  return (
    `SurrealDB process(es) ${wedged.join(', ')} hold this project's store (${store}) with NO ` +
    'listening socket at all: their shutdown already tore the listener down and then wedged ' +
    'inside surrealkv, so they will never answer and SIGTERM will NOT clear them. ' +
    `${neverTwo} And never SIGKILL a surreal — a kill mid-write corrupts the store.\n` +
    'The store cannot be released without ending that process, so the options are: work against ' +
    'a different project root, or reboot.\n' +
    `${inspect}${tail}`
  );
}

/**
 * The daemon already serving THIS project's STORE, wherever it listens — or undefined when nothing
 * holds the store at all and spawning is therefore safe.
 *
 * Waits (up to `startTimeoutMs()`) while a process does hold the store but is not answering for
 * our namespace yet: that is a sibling lane whose daemon is still opening the store, and waiting
 * for it is the whole point of the per-root lock. Throws rather than returning if the holder never
 * answers — spawning a second writer on a held surrealkv store is the 2026-08-19 corruption shape
 * and is never the better outcome (see `docs/INCIDENT_2026-08-19_DB_RECOVERY.md`).
 */
async function adoptStoreDaemon(
  root: string,
  namespace: string,
): Promise<ProjectDaemon | undefined> {
  const deadline = Date.now() + startTimeoutMs();
  // pid → when it was first seen answering HTTP but not the websocket (see `stopWedgedWebsocketDaemon`)
  const wsWedgedSince = new Map<number, number>();
  for (;;) {
    const pids = await daemonPidsForStore(root);
    if (pids.length === 0) return undefined;
    const holders: StoreHolder[] = await Promise.all(
      pids.map(async pid => ({ pid, ports: await listeningPortsForPid(pid) })),
    );
    let stoppedWedged = false;
    for (const holder of holders) {
      let wsWedged = false;
      for (const port of holder.ports ?? []) {
        // `isDaemonAnswering`, not `portServesNamespace`: identity is already settled by the store
        // path in this process's own command line, and asking whether the namespace is LISTED
        // would reject a perfectly good daemon that simply has not been used yet (a namespace
        // comes into existence on first `USE`). What is left to establish is only readiness.
        if (await isDaemonAnswering(port, namespace)) {
          writeRecordedPort(root, port);
          rememberHolder(root, holder.pid, port);
          return { namespace, port };
        }
        if (await isHttpAnswering(port)) wsWedged = true;
      }
      if (!wsWedged) {
        wsWedgedSince.delete(holder.pid);
        continue;
      }
      const since = wsWedgedSince.get(holder.pid) ?? Date.now();
      wsWedgedSince.set(holder.pid, since);
      if (Date.now() - since >= WEDGE_CONFIRM_MS && (await stopWedgedWebsocketDaemon(holder.pid))) {
        wsWedgedSince.delete(holder.pid);
        stoppedWedged = true;
      }
    }
    // the store may be free now: look again before the deadline can refuse it
    if (stoppedWedged) continue;
    if (Date.now() >= deadline) {
      throw new Error(storeHolderRefusal(root, holders, startTimeoutMs()));
    }
    await sleep(DAEMON_POLL_MS);
  }
}

const DAEMON_LOCK_FILENAME = 'daemon.pid';
const DAEMON_LOCK_POLL_MS = 100;
/** Margin on top of `startTimeoutMs()` before a waiter stops believing in the lock holder. The
 * holder is legitimately allowed the FULL start timeout to open a big store, so anything shorter
 * would abandon the lock exactly when it is doing its job. */
const DAEMON_LOCK_EXTRA_WAIT_MS = 30_000;

/**
 * Run `spawn` with every OTHER guide-cli process on THIS project held off, so that N cold lanes
 * produce ONE daemon on the store instead of N.
 *
 * Same `wx`-flag pid file as `withSchemaLock`, and advisory in the same way — nothing here may
 * wedge the CLI forever:
 *  · The holder is up and its daemon is now answering → the waiter returns THAT daemon and never
 *    spawns at all. This is the normal exit, and it is why the lock does not simply serialise a
 *    stampede of spawns.
 *  · The holder died (crash, SIGTERM, `kill -9` on the guide-cli process) without releasing → its
 *    pid is gone, so a waiter that sees the SAME dead owner twice in a row deletes the stale file
 *    and claims it. A stale lock therefore costs one poll interval, not a wedged CLI.
 *  · The holder is alive but wedged, or opening a huge store is genuinely slower than the ceiling
 *    (`startTimeoutMs()` plus a margin, since that is how long a legitimate holder may need) →
 *    we proceed WITHOUT the lock, which is exactly the pre-lock behaviour.
 */
async function withDaemonLock(
  root: string,
  namespace: string,
  spawn: () => Promise<ProjectDaemon>,
): Promise<ProjectDaemon> {
  const lockPath = join(ensureGuideDir(root), DAEMON_LOCK_FILENAME);
  const ceiling = Date.now() + startTimeoutMs() + DAEMON_LOCK_EXTRA_WAIT_MS;
  let held = false;
  let seenDeadOwner = '';

  while (!held && Date.now() < ceiling) {
    try {
      await writeFile(lockPath, String(process.pid), { flag: 'wx' });
      held = true;
      break;
    } catch {
      // Somebody else is spawning for this root right now.
    }

    const winner = await adoptRunningDaemon(root, namespace);
    if (winner) return winner;

    let owner = '';
    try {
      owner = (await readFile(lockPath, 'utf8')).trim();
    } catch {
      continue; // released between our failed claim and this read — try to claim it again
    }
    const ownerPid = Number(owner);
    if (Number.isInteger(ownerPid) && ownerPid > 0 && !isPidAlive(ownerPid)) {
      // Confirm the file has not changed hands since we read it, so a steal cannot delete the
      // lock a LIVE successor just wrote; a genuinely stale lock still reads the same twice.
      if (seenDeadOwner === owner) {
        try {
          await unlink(lockPath);
        } catch {
          // someone else stole it first — just loop
        }
      }
      seenDeadOwner = owner;
      continue;
    }
    seenDeadOwner = '';
    await sleep(DAEMON_LOCK_POLL_MS);
  }

  try {
    return await spawn();
  } finally {
    if (held) {
      try {
        await unlink(lockPath);
      } catch {
        // already gone — nothing to release
      }
    }
  }
}

const WIZARD_LOCK_FILENAME = 'wizard.pid';
const SCHEMA_LOCK_FILENAME = 'schema.pid';
/** How long ONE holder may keep the lock before we stop believing in it. PER HOLDER, not per
 * wait: the batch costs 330-900ms against the live tracker's ~1844 tasks (measured), so a flat
 * budget is really a cap on how many lanes may queue — at 20 racers a 5s flat budget expired for
 * the tail, which then ran unlocked and lost 3 of 20 to the very conflict this exists to prevent.
 * Re-arming it whenever the lock changes hands makes the wait track PROGRESS instead of arrival
 * order, so only a genuinely wedged holder trips the fallback. */
const SCHEMA_LOCK_HOLDER_MS = 5000;
/** …and a hard ceiling anyway, so no queue however long can make a single guide-cli call hang.
 * Past either bound we proceed WITHOUT the lock — the pre-lock behaviour, with `retryOnConflict`
 * still underneath. */
const SCHEMA_LOCK_MAX_WAIT_MS = 30000;
const SCHEMA_LOCK_POLL_MS = 15;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run the startup schema batch with the OTHER guide-cli processes on this project HELD OFF, so
 * that N lanes starting at the same moment queue instead of colliding.
 *
 * WHY A LOCK AND NOT JUST THE RETRY — measured, both against an isolated daemon and the live
 * tracker. `applySchema`'s repair half is table-wide writes over `task` (db/schema.ts), and it
 * used to run on EVERY connect, so every connect wrote the whole table before its page ran. The
 * bounded retry in db/conflict.ts makes ONE lost attempt survivable, but the conflicts are a
 * thundering herd whose cost grows with the table: 10 simultaneous `step {"help":"ops"}` processes
 * lost 1 of 10 against 200 seeded tasks and 5 of 10 against the live tracker's ~1844, each with
 * the bare `Transaction conflict: ... can be retried` and no page output at all. Retrying harder
 * only lengthens the herd; serialising removes it, and does so independently of how big the table
 * gets. (Task 4g2oqoz24wng44nwrlax has since put those passes behind a read-only probe, so a
 * CONVERGED tracker never reaches this lock at all — connectDb only takes it when
 * `schemaRepairsPending` says a row still needs migrating. This makes that remaining case safe
 * under concurrency; the probe is what makes the common case cheap.)
 *
 * ADVISORY, never fatal — three ways out, and none of them can stop a lane from working:
 *  · The holder crashed: its pid is gone, so the lock is stolen (same liveness check as the
 *    wizard lock below).
 *  · The holder is alive but wedged (or the queue is simply longer than SCHEMA_LOCK_MAX_WAIT_MS):
 *    we proceed WITHOUT the lock, which is exactly the pre-lock behaviour, and `retryOnConflict`
 *    still covers the collision.
 *  · The lock file cannot be written at all: the error is swallowed and we proceed.
 * It also only serialises THIS batch against itself. A conflict with some other lane's page write
 * is not a herd and is what the retry is for.
 */
async function withSchemaLock<T>(root: string, run: () => Promise<T>): Promise<T> {
  const lockPath = join(ensureGuideDir(root), SCHEMA_LOCK_FILENAME);
  const ceiling = Date.now() + SCHEMA_LOCK_MAX_WAIT_MS;
  let holderDeadline = Date.now() + SCHEMA_LOCK_HOLDER_MS;
  let seenOwner = 0;
  let held = false;
  while (!held && Date.now() < holderDeadline && Date.now() < ceiling) {
    try {
      // 'wx' fails if the file exists, so claiming is one atomic step — a read-then-write check
      // would hand the lock to two processes that both looked at the same instant.
      await writeFile(lockPath, String(process.pid), { flag: 'wx' });
      held = true;
    } catch {
      let owner = NaN;
      try {
        owner = Number((await readFile(lockPath, 'utf8')).trim());
      } catch {
        continue; // released between our failed claim and this read — try to claim it again
      }
      if (owner !== seenOwner) {
        // The lock changed hands, so the queue is MOVING — give the new holder its own budget
        // rather than punishing this lane for the ones ahead of it.
        seenOwner = owner;
        holderDeadline = Date.now() + SCHEMA_LOCK_HOLDER_MS;
      }
      if (!Number.isInteger(owner) || !isPidAlive(owner)) {
        try {
          await unlink(lockPath); // holder died mid-batch; the DB is fine, the file is litter
        } catch {
          // someone else reclaimed it first — fine, loop and wait for them instead
        }
        continue;
      }
      await new Promise(resolve => setTimeout(resolve, SCHEMA_LOCK_POLL_MS));
    }
  }
  try {
    return await run();
  } finally {
    if (held) {
      try {
        if ((await readFile(lockPath, 'utf8')).trim() === String(process.pid)) await unlink(lockPath);
      } catch {
        // already stolen or gone — nothing of ours to release
      }
    }
  }
}

/**
 * Guard against two interactive wizard processes attaching to the same stdin at once — a real,
 * reproduced failure mode where whichever process happens to read first non-deterministically
 * consumes each input line, scrambling prompts and producing misleading downstream errors (e.g.
 * `insertMessage: CREATE returned no row`) that look like DB bugs but aren't. Mirrors
 * `resolveProjectDaemon`'s check-before-start idiom, applied to the wizard process itself instead of the
 * SurrealDB daemon. Exits the process if another wizard already holds the lock for this root;
 * otherwise claims it and registers cleanup for every exit path.
 */
export function acquireWizardLock(root: string): void {
  const dbDir = ensureGuideDir(root);
  const lockPath = join(dbDir, WIZARD_LOCK_FILENAME);

  if (existsSync(lockPath)) {
    const pid = Number(readFileSync(lockPath, 'utf8').trim());
    if (Number.isInteger(pid) && isPidAlive(pid)) {
      console.error(
        `Another guide-cli wizard is already running for this project (pid ${pid}).\n` +
          'Running two interactive instances at once makes them race on shared stdin, ' +
          'scrambling prompts and corrupting state. Finish or stop that process first.',
      );
      process.exit(1);
    }
    // stale lock left behind by a crashed/killed process — reclaim it
  }

  writeFileSync(lockPath, String(process.pid));
  process.on('exit', () => {
    try {
      if (readFileSync(lockPath, 'utf8').trim() === String(process.pid)) unlinkSync(lockPath);
    } catch {
      // already gone / never claimed — nothing to clean up
    }
  });
}

/** Does the daemon on this port answer at all? A 1s HTTP probe, used only to word a failure. */
async function daemonAnswers(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${HOST}:${port}/health`, {
      signal: AbortSignal.timeout(1_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * What to tell someone whose RPC handshake did not land — which is NOT always "the daemon is bad".
 *
 * MEASURED 2026-09-17: the board showed this failure while the daemon on the port was healthy and
 * answering `/health` in 8ms and a fresh websocket connect+query in 21ms. The old text said, in
 * every case, to kill whatever is listening on the port — here that was the live tracker holding
 * the project's own store, so the advice would have destroyed the working half of the system to
 * fix a handshake that had already recovered.
 */
export function connectFailureMessage(port: number, daemonReachable: boolean): string {
  if (daemonReachable)
    return (
      `The tracker daemon on port ${port} IS RUNNING and answering — do NOT kill it. What failed ` +
      `is this process's websocket handshake, within ${RPC_TIMEOUT_MS + RPC_RETRY_TIMEOUT_MS}ms ` +
      'across two attempts, which is what a loaded machine looks like (a full test suite, many ' +
      'CLI lanes, or stray daemons from earlier runs competing for CPU). Nothing is wrong with ' +
      'the store. Retry; if it keeps happening, look at what else is running before touching ' +
      'this daemon.'
    );
  return (
    'SurrealDB connection failed. Recovery: ask any orphaned surreal process to shut down ' +
    'cleanly (SIGTERM — never `kill -9`, a SIGKILL mid-write corrupts the surrealkv store), ' +
    'wait for it to disappear, then try again.\n' +
    `  lsof -ti tcp:${port} -sTCP:LISTEN | xargs kill\n` +
    `  until ! lsof -ti tcp:${port} -sTCP:LISTEN; do sleep 0.5; done`
  );
}

/**
 * WHAT EACH ROOT'S CONNECTION ACTUALLY OPENED — root, port and namespace, recorded because a board
 * of zeros over a tracker full of work is ALWAYS one of those three being wrong, and nothing used to
 * say which. Read by the board's own diagnostics (`board-diagnostics.ts`), never by logic.
 * Keyed by root: one slot for the whole process made every folder's `BOARD` line name whichever
 * folder connected last (2026-09-30).
 */
const opened = new Map<string, { root: string; port: number; namespace: string }>();

/** Records what `connectDb` opened for `root`. */
export function noteOpenedConnection(root: string, port: number, namespace: string): void {
  opened.set(root, { root, port, namespace });
}

/**
 * A ROOT SESSION EXPIRES, AND AN EXPIRED SESSION READS AS AN EMPTY TRACKER.
 *
 * `signin` mints a token that lasts ONE HOUR. When it runs out the websocket stays up, the driver
 * reports `connected`, every query still succeeds — and returns NOTHING, because no table here
 * defines PERMISSIONS, so anything but root sees an empty set rather than an error. That is a board
 * of zeros with `error=none`, which is exactly the shape the user reported twice on 2026-09-19:
 * `WENT EMPTY … connected=yes … done=0`, 59 minutes after activation both times. Measured against
 * the live daemon: after `invalidate()`, the tally query answers `[[]]` and throws nothing.
 *
 * So the session is renewed from inside, well before the hour is out. The timer is unref'd (it must
 * never hold the process open) and stops itself once the client is no longer connected — the
 * reconnect path builds a fresh client, which signs in again on its own.
 */
const AUTH_REFRESH_MS = 20 * 60_000;

export function keepRootAuth(
  db: Pick<Surreal, 'signin' | 'status'>,
  everyMs = AUTH_REFRESH_MS,
): () => void {
  const timer = setInterval(() => {
    if (db.status !== 'connected') {
      clearInterval(timer);
      return;
    }
    void db.signin({ username: 'root', password: 'root' }).catch(() => undefined);
  }, everyMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
  };
}

/** The identity of the connection `root`'s board reads are answered by, or null before its first one. */
export function openedConnection(
  root: string,
): null | { root: string; port: number; namespace: string } {
  return opened.get(root) ?? null;
}

/**
 * IS THIS CONNECTION STILL ROOT? The question a blank board cannot answer from its own rows.
 *
 * A session whose token has lapsed answers every `SELECT` with an empty set and no error (see
 * `keepRootAuth` above), so "no tasks" and "no longer allowed to see the tasks" are the same
 * bytes. `INFO FOR DB` is the one statement that separates them: root gets the definitions, and
 * anything else gets `IAM error: Not enough permissions to perform this action`. MEASURED against
 * the live daemon on 27184 — unauthenticated, `SELECT count() FROM task GROUP ALL` answers
 * `result: [] status: OK`, while `INFO FOR DB` answers `status: ERR`.
 *
 * Only ever asked about a board that came back EMPTY, so a healthy tracker never pays for it.
 */
export async function sessionIsRoot(db: Pick<Surreal, 'query'>): Promise<boolean> {
  try {
    await db.query('INFO FOR DB');
    return true;
  } catch {
    return false;
  }
}

export async function connectDb(root: string): Promise<Surreal> {
  const { port, namespace } = await resolveProjectDaemon(root);

  // TWO attempts, the second with a longer budget. One 3s handshake is a coin toss on a machine
  // running a full test suite beside the board, and losing it took the whole board read down
  // (2026-09-17) even though the daemon was fine.
  let db: null | Surreal = null;
  for (const budget of [RPC_TIMEOUT_MS, RPC_RETRY_TIMEOUT_MS]) {
    const attempt = new Surreal();
    try {
      await Promise.race([
        attempt.connect(`ws://${HOST}:${port}/rpc`),
        new Promise((_, reject) => {
          setTimeout(() => {
            reject(new Error('timeout'));
          }, budget);
        }),
      ]);
      db = attempt;
      break;
    } catch {
      await attempt.close().catch(() => undefined);
    }
  }
  if (!db) throw new Error(connectFailureMessage(port, await daemonAnswers(port)));
  await db.signin({ username: 'root', password: 'root' });
  keepRootAuth(db);
  retryConflictingQueries(db);
  await db.use({ namespace, database: DB_NAME });
  readTagNames(db);
  noteOpenedConnection(root, port, namespace);
  // Retried because it can still write (definitions, when the store's recorded DDL hash is not
  // this build's — see `applySchema`), and its REPAIR half — the only part that
  // touches task ROWS — is additionally serialised, but ONLY when a read-only probe finds a row
  // that still needs it (`schemaRepairsPending`). On a converged tracker this connect opens no
  // write transaction over `task` at all, so there is nothing to conflict and nothing to queue:
  // the lock stays as the safety net for the tracker that genuinely needs migrating, where the
  // loser used to die with the engine's bare `Transaction conflict: ... can be retried` before
  // its page had run (even a read-only help page). db/conflict.ts covers what is left — a
  // collision with some other lane's page write — and explains why re-running is safe.
  // ONE retry layer, as before — it re-runs the DDL and the probe too, which is safe by the same
  // argument that lets the batch be re-applied at all.
  await retryOnConflict(() => applySchema(db, root, run => withSchemaLock(root, run)));
  // The counters that used to be loose files in `.guide/` are rows now (db/session-state.ts).
  // Nothing writes the files any more, so this is a one-way clean-up rather than a sync — but it
  // runs on every connect rather than once, because "once" would need a marker of its own and the
  // work is a single readdir of a folder that is, after the first pass, empty of them.
  await migrateLegacyStateFiles(db, root).catch(() => 0);
  // A moved project folder keeps its recipes (recipes/store.ts).
  await (await import('../recipes/store.ts')).rehomeRecipes(db, root);

  return db;
}
