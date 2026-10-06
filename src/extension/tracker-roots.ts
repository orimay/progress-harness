/**
 * WHICH FOLDER THE BOARD IS POINTED AT — enumerated, offered, and chosen by the user.
 *
 * The board used to have no notion of candidate roots at all: it took `workspaceFolders[0]` (or
 * `process.cwd()`) and connected there, and the connect path created `.guide/` on the way in. Open
 * the panel from a subdirectory once and you got a brand-new EMPTY tracker in that subdirectory —
 * which reads exactly like every task you ever filed having disappeared, while the real tracker
 * sat untouched one or more levels up. Eleven such empty folders accumulated in this monorepo.
 *
 * So the root is a CHOICE now, and this module is the half of it that has no opinions about
 * presentation: given the current folder and a way to look at the filesystem, it lists what can be
 * chosen and in which order. Three groups, in this order:
 *   1. the CURRENT folder — always offered, tracker or not (with none, the board is simply empty);
 *   2. PARENT folders that already hold a `.guide/`, nearest first — the group that fixes the
 *      "my tasks are gone" case, because the real tracker is normally one or two levels up;
 *   3. CHILD folders that already hold a `.guide/`, nearest first — a sibling package's tracker,
 *      and also where those eleven strays now show up honestly instead of being adopted silently.
 *
 * Nothing here creates anything: `hasTracker` is a read. Creating a tracker is a separate,
 * explicit act (see `createGuideDir` and the createTask path in `index.ts`).
 */
import { access, readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { TrackerRootKind, type TrackerRootOption } from '../shared/protocol.ts';

/**
 * How many levels below the current folder are scanned for trackers.
 *
 * THREE: a nested `.guide/` usually sits at depth 1 (`app`) or 2 (`packages/api`, `apps/web`),
 * and 3 leaves headroom for one more grouping level (`apps/x/packages/y`) without turning the
 * picker into a whole-tree crawl. A bound is not optional: an unbounded scan of a monorepo checkout walks
 * hundreds of thousands of directories on every snapshot.
 */
export const CHILD_SCAN_DEPTH = 3;

/**
 * Directories never descended into. `node_modules` is the one that matters — it is both the
 * largest subtree by far and the one guaranteed to hold nothing the user filed — but build outputs
 * and VCS stores are the same deal: cost with no candidates in them. Any dot-directory is skipped
 * too (that includes `.guide` itself, which has no business being recursed).
 */
export const SKIP_CHILD_DIRS: ReadonlySet<string> = new Set([
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
  'target',
  'tmp',
  'vendor',
]);

/** The filesystem reads this module needs, injected so the enumeration can be asserted directly. */
export interface RootScanIo {
  /** True when `dir` already holds a `.guide/` tracker. A read — never a create. */
  hasTracker: (dir: string) => boolean | Promise<boolean>;
  /** Immediate subdirectory NAMES of `dir`. Returns `[]` when the folder cannot be read. */
  subdirs: (dir: string) => Promise<string[]> | string[];
}

/** The real filesystem, read without blocking: the sync walk held the extension host 84–124 ms on
 *  every config read (harness.log, 2026-10-06). Unreadable folders (permissions, a race) count as
 *  empty, never as a throw: one denied directory must not cost the user the whole picker. */
export const fsScanIo = (guideDirPath: (dir: string) => string): RootScanIo => ({
  hasTracker: dir =>
    access(guideDirPath(dir)).then(
      () => true,
      () => false,
    ),
  subdirs: async dir => {
    try {
      return (await readdir(dir, { withFileTypes: true }))
        .filter(e => e.isDirectory())
        .map(e => e.name);
    } catch {
      return [];
    }
  },
});

/** Display fields for one candidate: the folder's own name, and where it sits relative to here. */
function describe(
  dir: string,
  current: string,
  kind: TrackerRootKind,
): { label: string; rel: string } {
  if (kind === TrackerRootKind.current) return { label: basename(dir) || dir, rel: '.' };
  const rel = kind === TrackerRootKind.parent ? relative(current, dir) : relative(current, dir);
  return { label: basename(dir) || dir, rel: rel === '' ? '.' : rel };
}

/**
 * Every folder the board can be pointed at from `current`, in the order the picker shows them:
 * the current folder, then ancestors holding a tracker nearest-first, then descendants holding one
 * nearest-first (alphabetical within one depth, so the list is stable between snapshots).
 */
export async function enumerateRoots(
  current: string,
  io: RootScanIo,
  opts?: { childDepth?: number },
): Promise<TrackerRootOption[]> {
  const out: TrackerRootOption[] = [
    {
      dir: current,
      kind: TrackerRootKind.current,
      distance: 0,
      hasTracker: await io.hasTracker(current),
      ...describe(current, current, TrackerRootKind.current),
    },
  ];

  // Parents: one hop at a time until `dirname` stops moving (the filesystem root).
  let distance = 0;
  for (let dir = dirname(current); dir !== current; dir = dirname(dir)) {
    distance += 1;
    const parent = dirname(dir);
    if (await io.hasTracker(dir))
      out.push({
        dir,
        kind: TrackerRootKind.parent,
        distance,
        hasTracker: true,
        ...describe(dir, current, TrackerRootKind.parent),
      });
    if (parent === dir) break;
  }

  // Children: breadth-first so the result is already nearest-first, bounded by depth, with the
  // expensive/pointless subtrees never entered at all.
  const depth = opts?.childDepth ?? CHILD_SCAN_DEPTH;
  let frontier = [current];
  for (let level = 1; level <= depth && frontier.length; level += 1) {
    const next: string[] = [];
    for (const dir of frontier) {
      for (const name of (await io.subdirs(dir)).sort()) {
        if (name.startsWith('.') || SKIP_CHILD_DIRS.has(name)) continue;
        const child = join(dir, name);
        next.push(child);
        if (await io.hasTracker(child))
          out.push({
            dir: child,
            kind: TrackerRootKind.child,
            distance: level,
            hasTracker: true,
            ...describe(child, current, TrackerRootKind.child),
          });
      }
    }
    frontier = next;
  }

  return out;
}

/**
 * The root the board should use: the user's stored pick when they made one, else the configured
 * setting, else the workspace folder, else the process cwd. The pick wins over the setting on
 * purpose — it is the more recent and more deliberate of the two, and it is what the user clicked.
 *
 * It is deliberately NOT validated against `enumerateRoots`: a chosen folder that has since been
 * renamed or unmounted must surface as a board error naming that folder, not be silently swapped
 * for another one (the silent swap is the whole defect this replaces).
 */
export function resolveRootChoice(sources: {
  chosen?: string;
  configured?: string;
  workspaceFolder?: string;
  cwd: string;
}): string {
  return (
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
    sources.chosen?.trim() ||
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
    sources.configured?.trim() ||
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
    sources.workspaceFolder?.trim() ||
    sources.cwd
  );
}

/** How far apart two folders are, for the log line a switch writes. `null` when unrelated. */
export function relationOf(current: string, other: string): null | TrackerRootKind {
  if (current === other) return TrackerRootKind.current;
  if (other.startsWith(current + sep)) return TrackerRootKind.child;
  if (current.startsWith(other + sep)) return TrackerRootKind.parent;
  return null;
}
