import type { Surreal } from 'surrealdb';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { SEED } from '../recipes/seed.ts';
import { connectDb } from './daemon.ts';
import { ensureGuideDir } from './guide-dir.ts';
import { countUnprocessedMessages } from './messages.ts';
import { counts } from './tasks.ts';

/**
 * Folder-level takeover (spec conversation: /a and /a/b, one agent per folder).
 *
 * Tasks are scoped to the FOLDER that owns them (`TaskRecord.creator` = resolved project root),
 * never to a session id — sessions are ephemeral in both Claude and OpenCode. The takeover rule
 * is then purely a routing question:
 *
 *   · a task in /a/b is worked by the agent sitting in /a/b (most-specific owner);
 *   · if no agent is currently present in /a/b, an agent in /a may take it over — but only after
 *     it has finished all of /a's own work (the router only probes child folders on all-clear);
 *   · if the /a/b agent returns mid-takeover it must wait: the existing one-in_progress-per-
 *     tracker invariant + `started_at` liveness prevent it from starting a competing task.
 *
 * Presence is a per-folder heartbeat file (`<root>/.guide/presence.json`), stamped by every
 * guide-cli invocation (see `connectForCli`) — a plain file so ANY folder can read whether
 * another folder currently has an agent, without opening that folder's tracker (each project now
 * has its own isolated daemon, see `db/daemon.ts`'s `resolveProjectDaemon`, but a probe should
 * still stay cheap rather than spawning/connecting to a project it doesn't need to). "Present" =
 * a heartbeat within `PRESENCE_TTL_MS`.
 */

const PRESENCE_FILE = 'presence.json';
/** How long a folder's heartbeat stays "an agent is sitting here". 10 minutes of guide silence
 * means the agent is gone (crashed, token-exhausted, closed) — the folder becomes takeable. */
export const PRESENCE_TTL_MS = 10 * 60 * 1000;
/** Walk depth for child-project discovery — child roots nested deeper are still found, but a
 * directory tree is bounded so discovery never scans a whole OS filesystem. */
const MAX_DEPTH = 4;
/** Cap on takeover candidates surfaced in one prompt — probing each child flips the shared
 * daemon, so it must stay cheap. */
const MAX_TAKEOVERS = 3;

/** Directories never walked during child-root discovery. */
const SKIPPED_DIRS = new Set([
  ...SEED.repoMarkers,
  '.guide',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
  'spike',
]);

const ROOT_MARKERS = SEED.rootMarkers.flat();

function hasRootMarker(dir: string): boolean {
  return ROOT_MARKERS.some(m => existsSync(join(dir, m)));
}

export function presencePath(root: string): string {
  return join(root, '.guide', PRESENCE_FILE);
}

/** Stamp this folder as "an agent is here". Called on every guide-cli connect; advisory — never
 * lets a filesystem error break the CLI call. */
export function stampPresence(root: string): void {
  try {
    ensureGuideDir(root);
    writeFileSync(presencePath(root), JSON.stringify({ last_seen: Date.now(), pid: process.pid }));
  } catch {
    /* presence is advisory — ignore */
  }
}

/** Is an agent currently sitting in `root`? Missing/corrupt file or a stale heartbeat = no. */
export function isPresent(root: string, now: number = Date.now()): boolean {
  try {
    const raw = readFileSync(presencePath(root), 'utf8');
    const parsed = JSON.parse(raw) as { last_seen?: number };
    return typeof parsed.last_seen === 'number' && now - parsed.last_seen <= PRESENCE_TTL_MS;
  } catch {
    return false;
  }
}

/**
 * Direct child-project roots of `parentRoot`: subdirectories that are themselves project roots
 * (have a repo marker). Walks depth-first, stops recursing into a folder once a child root is
 * found (a child root's own children belong to THAT child, not to the parent). Sorted shallowest
 * first so the closest child is probed first.
 */
export function discoverChildRoots(parentRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    let names: string[] = [];
    try {
      names = readdirSync(dir, { withFileTypes: true })
        .filter(d => d.isDirectory() && !SKIPPED_DIRS.has(d.name) && !d.name.startsWith('.'))
        .map(d => d.name);
    } catch {
      return;
    }
    for (const name of names) {
      const child = join(dir, name);
      if (hasRootMarker(child)) out.push(child);
      else walk(child, depth + 1);
    }
  };
  walk(parentRoot, 1);
  return out.sort((a, b) => a.split(sep).length - b.split(sep).length || a.localeCompare(b));
}

/**
 * Child-tracker counts as seen by a takeover probe. Deliberately narrower than the honest
 * `TaskCounts.remaining` pool: this offer lists work an agent sitting in the PARENT could take
 * over right now, and a child's parked/feedback tasks are not takeable by anyone but that child's
 * own user — so `open`/`active`/`unprocessed_messages` is the right total for `takeableChildWork`
 * to gate on, and is left unwidened (same reasoning as `shared/delegate.ts`'s gates in the plugin
 * half of this fix). `remaining` is carried alongside purely for display, so
 * `printChildTakeovers` can still show the child's honest not-done pool next to the takeable
 * count instead of leaving it the last bare `open:` on a human-read surface.
 */
export interface ChildCounts {
  open: number;
  active: number;
  unprocessed_messages: number;
  /**
   * The child's honest not-done pool (`TaskCounts.remaining`) — display only, see above. Optional
   * so every existing test-built `ChildCounts` literal (this probe's real caller always sets it)
   * still type-checks; absent is treated as "no wider pool to report" by `printChildTakeovers`.
   */
  remaining?: number;
}

export interface ChildWork {
  root: string;
  counts: ChildCounts;
}

/**
 * The takeover decision, pure: which of `children` are takeable by an agent in the parent root.
 * A child is takeable iff no agent is present there (`present`) AND its tracker holds actionable
 * work (`countsOf`). Pure so the routing rule is unit-testable without a daemon; the live
 * bindings (`isPresent` / `probeChildCounts`) plug in via `idleChildWork`.
 *
 * `countsOf` may be async, and its result is AWAITED: `probeChildCounts` is async, so while this
 * signature was sync the live binding handed back a Promise, whose `.open + .active + …` was NaN,
 * so `NaN > 0` was false for every child and `idleChildWork` always returned [] in production.
 */
export async function takeableChildWork(
  children: string[],
  present: (root: string) => boolean,
  countsOf: (root: string) => ChildCounts | null | Promise<ChildCounts | null>,
  max: number = MAX_TAKEOVERS,
): Promise<ChildWork[]> {
  const out: ChildWork[] = [];
  for (const child of children) {
    if (present(child)) continue; // that folder has its own agent — it owns its tasks
    const counts = await countsOf(child);
    if (counts && counts.open + counts.active + counts.unprocessed_messages > 0) {
      out.push({ root: child, counts });
      if (out.length >= max) break;
    }
  }
  return out;
}

/**
 * Open another folder's tracker and read its counts, WITHOUT stamping presence there (a probe
 * is not an agent sitting there). Connects to the CHILD's own isolated daemon (`db/daemon.ts`'s
 * `resolveProjectDaemon`) — this no longer disturbs the caller's own connection, but callers
 * still only probe once they are done with their own work (the all-clear tail of `step`), since a
 * probe is not something the router needs mid-task.
 */
export async function probeChildCounts(childRoot: string): Promise<ChildCounts | null> {
  let db: null | Surreal = null;
  try {
    db = await connectDb(childRoot);
    const [c, unprocessed] = await Promise.all([counts(db), countUnprocessedMessages(db)]);
    return {
      open: c.open,
      active: c.active,
      unprocessed_messages: unprocessed,
      remaining: c.remaining,
    };
  } catch {
    return null;
  } finally {
    if (db) await db.close().catch(() => undefined);
  }
}

/**
 * Seam for the live bindings `idleChildWork` (and through it `printChildTakeovers`) otherwise
 * reaches for at module level. Every field is optional and defaults to the live binding, so no
 * caller changes; tests pass stubs instead of needing a real child tracker and a spawned daemon.
 */
export interface TakeoverBindings {
  discover?: (parentRoot: string) => string[];
  present?: (root: string) => boolean;
  countsOf?: (root: string) => ChildCounts | null | Promise<ChildCounts | null>;
}

/** Live takeover probe: discover child roots, skip the ones with an agent present, read counts. */
export async function idleChildWork(
  parentRoot: string,
  bindings: TakeoverBindings = {},
): Promise<ChildWork[]> {
  const {
    discover = discoverChildRoots,
    present = isPresent,
    countsOf = probeChildCounts,
  } = bindings;
  return takeableChildWork(discover(parentRoot), present, countsOf);
}

/**
 * The takeover prompt printed at the all-clear tail of `step`: lists child folders with open
 * work and how to take it over. Empty = nothing to print.
 */
export async function printChildTakeovers(
  parentRoot: string,
  bindings: TakeoverBindings = {},
): Promise<ChildWork[]> {
  const idle = await idleChildWork(parentRoot, bindings);
  if (idle.length === 0) return idle;
  console.log('');
  console.log('Open work in a child project (your work here is done, so you may take it over):');
  for (const { root, counts } of idle) {
    const bits = [
      counts.open > 0 ? `${counts.open} open` : '',
      counts.active > 0 ? `${counts.active} in-progress` : '',
      counts.unprocessed_messages > 0
        ? `${counts.unprocessed_messages} unprocessed message(s)`
        : '',
    ].filter(Boolean);
    // `bits` names what is takeable (the `takeableChildWork` gate, deliberately unwidened — see
    // `ChildCounts`'s doc comment). When the child's honest not-done pool is bigger than that —
    // parked/feedback tasks only its own user can unblock — say so too, so this line does not read
    // as the child's whole backlog the way the plugin's bare `open` used to.
    const takeable = counts.open + counts.active + counts.unprocessed_messages;
    const remaining = counts.remaining ?? 0;
    const notDone = remaining > takeable ? ` (${remaining} not done there in total)` : '';
    console.log(`  · ${root}: ${bits.join(', ')}${notDone}.`);
    console.log(
      `      cd ${root} && guide step '{}' — its agent is not currently present; if it returns it will wait for you to finish.`,
    );
  }
  return idle;
}
