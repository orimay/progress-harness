import { spawn, spawnSync } from '../shared/low-priority.ts';
import { PROBE, probeArg, probedSpawnSync } from './stuck-probe.ts';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, join, relative } from 'node:path';
import { stampGuideIgnore } from './db/guide-dir.ts';
import { setConditionCleared } from './db/tasks.ts';
import { holdExclusive } from './exclusive.ts';
import { type CheckResult, type CheckSpawn, runCheck, unreportedTestRun } from './gate.ts';
import { type Marker, type Recipes, SEED } from './recipes/seed.ts';
import { safeMode } from './recipes/store.ts';

/**
 * WHERE A CHECK RUNS — a COPY of the tree, or the tree itself.
 *
 * The problem this exists for: one worker is editing the files while something else wants to run
 * the tests over them. A suite run against a tree mid-edit fails for a reason that has nothing to
 * do with the work, and a red that means nothing is worse than no red at all — it is evidence the
 * gate will happily stamp in. The fix is not a lock (nothing can lock the user's own editor):
 * it is to stop reading the moving tree. The check runs in a COPY, which nobody is editing.
 *
 * But a copy is not always the right place. A check that reaches OUTSIDE the tree — a container,
 * a port, a database socket, a browser — is bound to the real paths and to the one port the machine
 * has; in a copy it either fails to start or fights the real run. Those run in the tree itself,
 * and the isolation is bought differently: the harness holds the next spawn and runs them in the
 * window it made. That half lives in the extension; this module answers WHERE, prepares the copy,
 * and runs the command there.
 *
 * Three rules hold the design together:
 *   - a misjudged place is never a failed check. If the copy turns out to have been wrong (the
 *     command wanted a container and said so), the run is thrown away, the command is REMEMBERED as
 *     one that needs the real tree, and it is re-run there. The worker sees one verdict.
 *   - degradation costs throughput, never correctness: no file list, no sync tool, no free copy —
 *     every one of those falls back to the real tree, which is exactly what happens today.
 *   - folders the recipe marks `linked` are ALWAYS symlinks, never copies. Copying a package
 *     manager's symlink farm breaks module resolution (measured 2026-09-19); linking it ran 21/21.
 *
 * Every tool, library and command name lives in the recipe data (`recipes/seed.ts`); this file
 * knows only the operations and their contracts.
 */

const compile = (ms: Marker[]): { re: RegExp; why: string }[] =>
  ms.map(m => ({ re: new RegExp(m.re, m.flags), why: m.why }));
let R: Recipes = SEED;
let REAL_TREE = compile(R.realTree);
let MISFIRE = compile(R.misfire);
let GENERATED = new Map(R.generated.map(g => [g.folder, g]));

/** How the copy runs its own tools (sync, generator). Swappable so a test can stand in a slow one. */
export type ToolSpawn = (
  cmd: string,
  args: string[],
  opts: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;
let toolSpawn: ToolSpawn = probedSpawnSync;
export function useToolSpawn(next: ToolSpawn | undefined): void {
  toolSpawn = next ?? probedSpawnSync;
}

/**
 * Swap the recipe set every operation below reads. The caller resolves it through the store
 * (`recipes/store.ts` `loadRecipes`) for the folder the check runs in; until then, the seed.
 */
export function useRecipes(next: Recipes): void {
  R = next;
  REAL_TREE = compile(R.realTree);
  MISFIRE = compile(R.misfire);
  GENERATED = new Map(R.generated.map(g => [g.folder, g]));
  NEVER_COPIED = R.neverCopied;
}

/** The recipe set in force. */
export function activeRecipes(): Recipes {
  return R;
}

/**
 * The reason this command must run in the real tree, or null when a copy will do.
 *
 * Deliberately a word-match rather than anything clever: getting it wrong in this direction costs
 * one wasted run (see `isolationMisfire`), and getting it wrong in the other costs nothing at all —
 * the real tree is where every check runs today.
 */
export function needsRealTree(cmd: string): null | string {
  for (const m of REAL_TREE) if (m.re.test(cmd)) return m.why;
  return null;
}

/**
 * Why this output says the copy was the wrong place, or null when the failure is about the code.
 *
 * This is the self-correction: the word-match above cannot know every command, so the FIRST run
 * that fails this way re-classifies the command for good. One wasted run, once per command, and
 * never a false red — that is the whole trade.
 */
export function isolationMisfire(output: string): null | string {
  for (const m of MISFIRE) if (m.re.test(output)) return m.why;
  return null;
}

/** Everything the copy machinery keeps, under the tracker's own folder so cleanup is one path. */
function spaceRoot(root: string): string {
  return join(root, '.guide', 'checkspace');
}

/**
 * Make the copy folder, and leave `.guide/` ignored whether or not it already existed.
 *
 * `recursive: true` will happily bring `.guide/` into being on the way to `checkspace/`, and this
 * is the one place where that folder appearing unignored is expensive: the next `syncCopy` puts a
 * copy of every tracked file inside it, so the repo is offered the whole tree as new files at once
 * (task yr6lagahaxf3ejmzinq4). `stampGuideIgnore` is the cheap `existsSync` that prevents it.
 */
function makeSpaceRoot(root: string): void {
  mkdirSync(spaceRoot(root), { recursive: true });
  stampGuideIgnore(root);
}

/** Commands learnt to need the real tree, one per line — the memory `isolationMisfire` writes. */
function learntFile(root: string): string {
  return join(spaceRoot(root), 'real-tree.txt');
}

/** Has this exact command already proved it cannot run in a copy? */
export function learntRealTree(root: string, cmd: string): boolean {
  try {
    return readFileSync(learntFile(root), 'utf8').split('\n').includes(cmd.trim());
  } catch {
    return false;
  }
}

/** Remember that it cannot, so the wasted run happens once and never again. */
export function learnRealTree(root: string, cmd: string): void {
  try {
    makeSpaceRoot(root);
    const held = (() => {
      try {
        return readFileSync(learntFile(root), 'utf8');
      } catch {
        return '';
      }
    })();
    if (held.split('\n').includes(cmd.trim())) return;
    writeFileSync(
      learntFile(root),
      `${held}${held.endsWith('\n') || held === '' ? '' : '\n'}${cmd.trim()}\n`,
    );
  } catch {
    // A memory that cannot be written costs one repeated run, not a wrong verdict.
  }
}

/** Run a command for its stdout, or null when it is not installed / fails. */
function ask(cmd: string, args: string[], cwd: string): null | string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/**
 * THE FILE LIST THE COPY IS MADE OF — the tree as its VCS understands it, which is the only
 * definition of "the tree" that excludes build output and caches without a hand-written list.
 * The recipe's `fileList` operation: tracked files plus untracked ones the VCS does not ignore,
 * since a file a worker just wrote is part of what it checks. null when it does not answer, and
 * null is not a failure — see `fileListFallback`, which is what a folder under no VCS copies by.
 *
 * Only paths that are there: a VCS may still list a tracked file deleted from the working tree and
 * a tracked symlink whose target is gone, and a sync tool may give up the whole copy at the first
 * listed path it cannot stat. One dangling link kept an app's copies empty for weeks, every
 * check falling back to the real tree (task q9pv03xv6u1rnkoccwqs).
 */
export function trackedFiles(root: string): null | string[] {
  const [cmd, ...args] = R.fileList;
  if (!cmd) return null;
  const out = ask(cmd, args, root);
  if (out === null) return null;
  const files = out
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '' && !l.startsWith('.guide/') && existsSync(join(root, l)));
  return files.length > 0 ? files : null;
}

/** What a tree with no VCS never copies. Without a VCS nothing else defines "the tree". */
export let NEVER_COPIED = R.neverCopied;

/** Sync arguments for a tree with no file list: everything but the fixed ignore set. */
export function fileListFallback(): string[] {
  return NEVER_COPIED.flatMap(name => [R.sync.exclude, name]);
}

/**
 * NO CLOCK ON THE COPY. A first sync of a big tree is slow (53s for 133M on this monorepo) and
 * every later one is incremental. Neither is capped: a sync stops only on a stuck verdict or a
 * user stop. A sync that fails hands the copy to a background warmer and the check runs in the
 * real tree this time.
 */

/** The copy is warm once a full sync has finished for it. Kept BESIDE the copy, never inside it:
 *  the sync deletes anything in the destination that the file list does not name. */
function warmMarker(dir: string): string {
  return `${dir}.warm`;
}

/** The recipe's sync argv and stdin for this tree — one definition for the foreground sync and the
 *  background warmer alike. `listFrom` is where the file list is read: `-` = stdin. */
function syncCommand(
  root: string,
  dir: string,
  listFrom = '-',
): { argv: string[]; files: null | string[]; input?: string } {
  const files = trackedFiles(root);
  const argv = [
    ...R.sync.cmd,
    ...(files ? [`${R.sync.fileListFlag}${listFrom}`] : fileListFallback()),
    `${root}/`,
    `${dir}/`,
  ];
  return { argv, files, input: files ? `${files.join('\n')}\n` : undefined };
}

/**
 * Bring `dir` up to date with `root`. NOT a fresh copy: the copy is kept between
 * runs and only what moved is moved. Returns what the walk found, for `generateFolders`; null when
 * the sync refused — that means "run in the real tree this time", and it loses nothing already
 * copied.
 */
function syncCopy(root: string, dir: string): null | TreeWalk {
  mkdirSync(dir, { recursive: true });
  const { argv, files, input } = syncCommand(root, dir);
  const [cmd, ...args] = argv;
  const r = toolSpawn(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    input,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  if (files) pruneUnlisted(dir, files);
  const found = walkTree(root);
  linkModules(root, dir, found);
  linkUnowned(dir, found);
  stampTreeBoundary(dir);
  return found;
}

/**
 * A FILE DELETED FROM THE TREE IS DELETED FROM THE COPY.
 *
 * The sync cannot do it on the file-list path: given a list it does not recurse, and it only
 * deletes inside directories it recurses into. So the copy kept every file ever removed from the
 * tree, and a check ran a test file that no longer existed and failed on it (`stale-host.test.ts`,
 * task 6f619b8uls737k5l0q0t). Anything the file list does not name goes, except the boundary
 * stamps and the linked folders, which are the copy's own and are made after this, and the
 * generated folders, which cost a generator run to make again.
 */
function pruneUnlisted(dir: string, files: string[]): void {
  const listed = new Set(files);
  const dirs = new Set<string>();
  for (const file of files)
    for (let at = file.lastIndexOf('/'); at > 0; at = file.lastIndexOf('/', at - 1))
      dirs.add(file.slice(0, at));
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (listed.has(path)) continue;
      if (R.boundary.includes(path)) continue;
      if (R.linked.includes(entry.name) && entry.isSymbolicLink()) continue;
      if (GENERATED.has(entry.name) && entry.isDirectory()) continue;
      if (entry.isDirectory() && dirs.has(path)) walk(path);
      else rmSync(join(dir, path), { recursive: true, force: true });
    }
  };
  walk('');
}

/**
 * THE COPY IS A TREE OF ITS OWN, AND HAS TO SAY SO.
 *
 * Every tool that walks files while respecting VCS ignore files — style scanners, linters, search
 * tools — collects the ignore files of its ANCESTORS as well as its own, and stops climbing at the
 * first directory holding a repo marker. The copy lives under `.guide/`, whose own ignore file
 * says `*` (`stampGuideIgnore`, so the tracker's state never shows up as thousands of new files).
 * Nothing in the copy is ignored BY the copy — but from inside it, every file in it is ignored by
 * a rule two directories up, and a scanner that believes that finds an empty tree.
 *
 * It is not a hypothetical: a client app's browser-mode test projects passed in the real tree and
 * failed in the copy because the style scanner found no source files there, emitted no utilities,
 * and a spec measuring what `grow` does measured a layout with no `grow` in it — a green-looking
 * suite with one wrong number in it, which is the worst shape a false red can take (task
 * 8478l00j0c2c7snz7xxh; measured 2026-09-23: 14/14 in the tree, 13/14 in the copy, and 14/14 in
 * the copy again with the ignore file moved aside for the length of the run).
 *
 * An empty marker folder (the recipe's `boundary`) is the whole fix: it is what those walkers look
 * for, and the VCS itself treats it as no repo at all. It is in `neverCopied`, so the sync neither
 * copies over it nor deletes it.
 */
function stampTreeBoundary(dir: string): void {
  for (const name of R.boundary) {
    try {
      mkdirSync(join(dir, name), { recursive: true });
    } catch {
      // Unstamped, the copy still runs every check that does not walk files by ignore rules.
    }
  }
}

/**
 * Finish the copy out of band, and mark it warm when it is done. One warmer per copy: the lock is
 * the same `O_EXCL` claim the pool uses, so a stream of checks arriving while the first copy is
 * still being made starts exactly one. The warmer is this same runtime with a few lines of script:
 * run the sync, mark warm on success, drop the lock either way.
 */
export function warmInBackground(root: string, dir: string): void {
  const lock = `${dir}.warming`;
  try {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age < STALE_WARM_MS) return;
    rmSync(lock, { force: true });
  } catch {
    // No warmer running — this call starts one.
  }
  try {
    closeSync(openSync(lock, 'wx'));
  } catch {
    return;
  }
  try {
    const listFile = `${dir}.files`;
    const { argv, input } = syncCommand(root, dir, listFile);
    if (input) writeFileSync(listFile, input);
    const script = [
      "const { spawnSync } = require('node:child_process');",
      "const fs = require('node:fs');",
      'const [marker, lock, cmd, ...args] = process.argv.slice(1);',
      "const r = spawnSync(cmd, args, { stdio: 'ignore' });",
      "if (!r.error && r.status === 0) fs.writeFileSync(marker, '');",
      'fs.rmSync(lock, { force: true });',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', script, warmMarker(dir), lock, ...argv], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
    rmSync(lock, { force: true });
  }
}

/** A warmer older than this died without cleaning up — a full copy of a huge tree, generously. */
const STALE_WARM_MS = 10 * 60_000;

/**
 * EVERY LINKED FOLDER IN THE TREE, LINKED RATHER THAN COPIED — including the nested ones, because
 * a workspace puts one in every package and a package whose own is missing resolves nothing.
 * The sync removes a link whose target went away, so this runs after every sync.
 */
function linkModules(root: string, dir: string, found: TreeWalk): void {
  for (const rel of found.modules) {
    const link = join(dir, rel);
    if (existsSync(link)) continue;
    // Only where the package itself was copied. A linked folder under something the copy does not
    // have — build output, an ignored folder — would conjure that folder back into being as a
    // shell holding one symlink, and nothing in the copy would ever resolve through it.
    if (!existsSync(join(link, '..'))) continue;
    try {
      symlinkSync(join(root, rel), link);
    } catch {
      // A package whose modules could not be linked fails loudly in the run itself, which is
      // caught as a misfire and re-run in the real tree. Nothing is silently half-copied.
    }
  }
}

/**
 * PACKAGES THE TREE'S VCS DOES NOT OWN, LINKED LIKE THE LINKED FOLDERS.
 *
 * A workspace can name packages its VCS ignores: a symlink to a package that lives outside the
 * tree, or a nested repo with its own marker. The file list names neither, so the copy had
 * neither, and a tsconfig reference to one failed with ENOENT before a single test ran (task
 * jjvuba4wvd6gzwl09c9g). They are not the tree's work, so they are linked, never copied. Unlike
 * the linked folders, their parent folder may itself be ignored, so it is made.
 */
function linkUnowned(dir: string, found: TreeWalk): void {
  for (const [rel, target] of found.unowned) {
    const link = join(dir, rel);
    try {
      lstatSync(link);
      continue;
    } catch {
      // Not in the copy — the file list did not name it, which is why it is linked here.
    }
    try {
      mkdirSync(join(link, '..'), { recursive: true });
      symlinkSync(target, link);
    } catch {
      // Unlinked, the check fails loudly on the missing package; nothing is half-copied.
    }
  }
}

/**
 * FOLDERS A FRAMEWORK GENERATES, AND THE COMMAND THAT GENERATES THEM (the recipe's `generated`).
 *
 * Ignored, yet read as source: an app's tsconfig can extend a generated config and its test setup
 * read generated type files. Copying the real one does not work — the generator may write import
 * paths relative to it that climb out of the tree, so from inside the deeper copy they land in the
 * wrong folder. The copy runs the generator itself, from the app's own bin folder.
 */
/** Kept in the copy's generated folder: when the real one last moved, as of the copy's run. */
const GENERATED_FROM = '.checkspace-source';

/** The newest mtime among a folder's entries — moves whenever its generator rewrites it. */
function newestEntry(folder: string): number {
  return Math.max(0, ...readdirSync(folder).map(name => statSync(join(folder, name)).mtimeMs));
}

/**
 * Generate every generated folder the real tree has, in the copy, for the copy. Re-run only
 * when the real one moved since: the copy follows the real tree, which is what a check run there
 * would have read. The failing folder when a generator failed — the check then runs in the real
 * tree; null when all are ready.
 */
function generateFolders(root: string, dir: string, found: TreeWalk): null | string {
  for (const rel of found.generated) {
    const recipe = GENERATED.get(basename(rel));
    const pkg = join(dir, rel, '..');
    if (!recipe || !existsSync(pkg)) continue;
    const source = String(newestEntry(join(root, rel)));
    const stamp = join(dir, rel, GENERATED_FROM);
    if (existsSync(stamp) && readFileSync(stamp, 'utf8') === source) continue;
    const bins: string[] = [];
    for (let at = pkg; at.startsWith(dir); at = join(at, '..')) bins.push(join(at, recipe.binDir));
    const [cmd, ...args] = recipe.cmd;
    const r = toolSpawn(cmd, args, {
      cwd: pkg,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: [...bins, process.env.PATH].join(delimiter),
      },
    });
    if (r.error || r.status !== 0) return rel;
    writeFileSync(stamp, source);
  }
  return null;
}

/** What one walk of the real tree found for the copy to link or generate, as tree-relative paths. */
interface TreeWalk {
  /** Generated folders. */
  generated: string[];
  /** Linked folders. */
  modules: string[];
  /** Ignored-by-VCS packages, each with the real path its link points at. */
  unowned: [string, string][];
}

/**
 * ONE WALK OF THE TREE for everything the copy links or generates.
 *
 * EVERY linked folder means every: no depth limit. The search used to stop at depth 4, which in
 * one monorepo found 14 of the 19 and missed a client app's — the package whose test suites this
 * whole module exists to run — because it sits five directories down (task 8478l00j0c2c7snz7xxh).
 * A depth is the wrong knob anyway: how deep a workspace nests its packages is its own business.
 *
 * What keeps it cheap instead is pruning. Every found linked folder is pruned, so the farm inside
 * it is never walked, and so is everything in `neverCopied` — which matters most for `.guide`,
 * since the copies live there and walking them would mean walking a copy of the tree per copy.
 * Symlinks are reported, never followed. A repo marker below the root marks a nested repo;
 * whatever the walk found inside one belongs to that repo, and is dropped, so nothing is ever
 * linked or made through its link.
 */
function walkTree(root: string): TreeWalk {
  const repoMarkers = R.repoMarkers;
  const pruned = new Set(
    NEVER_COPIED.filter(name => !R.linked.includes(name) && !repoMarkers.includes(name)),
  );
  const paths: string[] = [];
  const visit = (rel: string): void => {
    let entries;
    try {
      entries = readdirSync(rel === '' ? root : join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (repoMarkers.includes(entry.name)) paths.push(path);
      else if (GENERATED.has(entry.name) && entry.isDirectory()) paths.push(path);
      else if (pruned.has(entry.name)) continue;
      else if (entry.isDirectory()) {
        if (R.linked.includes(entry.name)) paths.push(path);
        else visit(path);
      } else if (entry.isSymbolicLink()) paths.push(path);
    }
  };
  visit('');
  const repos = paths
    .filter(rel => repoMarkers.includes(basename(rel)))
    .map(rel => relative('.', join(rel, '..')))
    .filter(rel => rel !== '');
  const inRepo = (rel: string): boolean => repos.some(repo => rel.startsWith(`${repo}/`));
  const unowned: [string, string][] = repos
    .filter(repo => !inRepo(repo))
    .map(repo => [repo, join(root, repo)]);
  const generated: string[] = [];
  const modules: string[] = [];
  for (const rel of paths) {
    if (inRepo(rel) || repoMarkers.includes(basename(rel))) continue;
    if (GENERATED.has(basename(rel))) generated.push(rel);
    else if (R.linked.includes(basename(rel))) modules.push(rel);
    else {
      // A symlink: unowned only when it leads out of the tree. One pointing inside is the tree's
      // own, and the file list names it if it is tracked.
      try {
        const target = realpathSync(join(root, rel));
        if (!target.startsWith(`${root}/`)) unowned.push([rel, target]);
      } catch {
        // Dangling — nothing to link.
      }
    }
  }
  return { generated, modules, unowned };
}

/** How many copies the pool holds. Two: one lane completing while another validates is the whole
 *  concurrency this harness has, and a third would buy nothing but disk. */
const POOL = ['a', 'b'];
/** A lock is held while the pid written in it lives. Checks have no time cap, so age says nothing;
 *  an unreadable or pid-less lock is litter from a crash. */
function lockOwnerAlive(lock: string): boolean {
  const text = readFileSync(lock, 'utf8').trim();
  // Claimed but pid not yet written: the claimer is between `open` and `write`.
  if (text === '') return Date.now() - statSync(lock).mtimeMs < 5_000;
  const pid = Number(text);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Take one copy out of the pool, or null when both are busy. `O_EXCL` is the whole mutual
 *  exclusion: creating the lock file IS the claim, and it cannot half-succeed. */
function claimCopy(root: string): null | { dir: string; lock: string } {
  for (const name of POOL) {
    const dir = join(spaceRoot(root), name);
    const lock = `${dir}.lock`;
    try {
      if (!lockOwnerAlive(lock)) rmSync(lock, { force: true });
    } catch {
      // No lock file at all — the copy is free, which is what the claim below finds out.
    }
    try {
      makeSpaceRoot(root);
      const fd = openSync(lock, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return { dir, lock };
    } catch {
      continue;
    }
  }
  return null;
}

export interface CheckRun extends CheckResult {
  /** Where the command really ran — the worker is told, because an app-relative check depends on it. */
  cwd: string;
  /** `copy` = a private copy of the tree; `real` = the tree itself. */
  place: 'copy' | 'real';
  /** One line saying why it ran there, for the refusal text and for the completion stamp. */
  why: string;
  /** The run's own duration, when known (a queued slow check records it). */
  ms?: number;
}

/**
 * RUN THE CHECK IN THE RIGHT PLACE, AND SAY WHICH IT WAS.
 *
 * The order is the design: a command known to reach outside runs in the tree; anything else runs
 * in a copy when one can be had; and a copy run that fails BECAUSE it was a copy is discarded,
 * remembered, and re-run in the tree. Every fallback lands on the real tree, which is where every
 * check ran before this module existed — so the worst case is today's behaviour, never a wrong red.
 */
export function runCheckSomewhere(
  cmd: string,
  given: string,
  spawn?: CheckSpawn,
  slotWaitMs?: number,
): CheckRun {
  // THE PATH AS THE SHELL WILL SEE IT. On macOS a tmpdir root arrives as `/var/folders/…` while
  // the process that runs there reports `/private/var/folders/…`, so the `cwd:` a failing check
  // echoes named a directory the worker's own `pwd` then disagreed with — the same directory under
  // two spellings, which reads as "the check ran somewhere else". Resolved once, here, so the echo,
  // the copy's path and the place the command actually runs are one string.
  const root = (() => {
    try {
      return realpathSync(given);
    } catch {
      return given;
    }
  })();
  const real = (why: string): CheckRun => {
    // THE WINDOW. A check running in the tree itself is the one case nothing can isolate, so the
    // note goes down for as long as it runs and the harness holds its next spawn — see
    // tracker/exclusive.ts. Released in `finally`: a lost note stops the lane, a missed spawn
    // costs one check its clean window.
    const release = holdExclusive(root, cmd);
    try {
      return {
        ...runCheck(cmd, root, spawn, slotWaitMs),
        cwd: root,
        place: 'real',
        why,
      };
    } finally {
      release();
    }
  };

  // A check that NAMES the tree by absolute path has already chosen its place: a copy would sync
  // the files and the command would read straight past it, back into the tree being edited. Better
  // to run it where it says than to pretend it was isolated.
  // Either spelling counts: a check written against the root the caller handed us names the tree
  // just as surely as one written against its resolved path.
  if (safeMode()) return real('in project root — safe mode is on (GUIDE_SAFE_MODE)');
  if (cmd.includes(root) || cmd.includes(given))
    return real('in project root — check names it by absolute path');

  const outside = needsRealTree(cmd);
  if (outside) return real(`in project root, because ${outside}`);
  if (learntRealTree(root, cmd)) return real('in project root — this check has needed it before');

  const claimed = claimCopy(root);
  if (!claimed) return real('in project root — both copies of tree were busy');
  try {
    const warm = existsSync(warmMarker(claimed.dir));
    const found = syncCopy(root, claimed.dir);
    if (!found) {
      if (!warm) {
        warmInBackground(root, claimed.dir);
        return real('in project root — its private copy is still being made');
      }
      return real('in project root — copy of tree could not be made');
    }
    if (!warm) writeFileSync(warmMarker(claimed.dir), '');
    const failed = generateFolders(root, claimed.dir, found);
    if (failed)
      return real(`in project root — copy could not generate its framework folder (\`${failed}\`)`);
    const result = runCheck(cmd, claimed.dir, spawn, slotWaitMs);
    const misfire = result.ok ? null : isolationMisfire(result.output);
    if (misfire) {
      // NOT a failed check — a check run in the wrong place. Thrown away, learnt from, re-run.
      learnRealTree(root, cmd);
      return real(`in project root, because ${misfire}`);
    }
    return {
      ...result,
      cwd: claimed.dir,
      place: 'copy',
      why: 'in private copy of tree, so nobody editing real one could affect it',
    };
  } finally {
    rmSync(claimed.lock, { force: true });
  }
}

/** Drop the pool. Called when the window closes or the tracker root changes — never during a run,
 *  and never outside the folder this module made. */
export function clearCheckspace(root: string): void {
  rmSync(spaceRoot(root), { recursive: true, force: true });
}

/**
 * SLOW CHECKS — LEARNT FROM HISTORY, RUN OFF THE LANE.
 *
 * Every check's last duration is kept per command. One whose last run took at least the slow
 * threshold is not run inline again: `complete` pins a fresh file-for-file copy of the tree as it
 * stands, runs the check there in a detached process, and defers the task until the result lands —
 * so the lane serves another task meanwhile. The copy is pinned (its own folder, never synced
 * again), so edits made by whoever takes the lane next cannot reach the run. The result is keyed by
 * command AND tree footprint: a re-sent `complete` reuses it only for the very tree it judged.
 */
const DEFAULT_SLOW_CHECK_MS = 120_000;
export function slowCheckMs(): number {
  const env = Number(process.env.GUIDE_SLOW_CHECK_MS);
  return Number.isFinite(env) && env > 0 ? env : DEFAULT_SLOW_CHECK_MS;
}

function durationsFile(root: string): string {
  return join(spaceRoot(root), 'durations.json');
}

function readDurations(root: string): Record<string, number> {
  try {
    return JSON.parse(readFileSync(durationsFile(root), 'utf8')) as Record<string, number>;
  } catch {
    return {};
  }
}

/** Remember how long this command took. Lost memory costs one inline run, never a verdict. */
export function recordCheckDuration(root: string, cmd: string, ms: number): void {
  try {
    makeSpaceRoot(root);
    writeFileSync(durationsFile(root), JSON.stringify({ ...readDurations(root), [cmd.trim()]: ms }));
  } catch {
    // See above.
  }
}

/** Last recorded duration of this command, 0 when never run. */
export function checkDuration(root: string, cmd: string): number {
  return readDurations(root)[cmd.trim()] ?? 0;
}

/** Did this command's last run take the slow threshold or longer? */
export function isSlowCheck(root: string, cmd: string): boolean {
  return (readDurations(root)[cmd.trim()] ?? 0) >= slowCheckMs();
}

/** The deferral condition a queued check holds its task on. */
export const SLOW_CHECK_CONDITION = 'check:';
// The wait clears only on a final failed verdict (the judge writes it); a pass completes the task.
setConditionCleared(on => on.startsWith(SLOW_CHECK_CONDITION) && existsSync(`${on.slice(SLOW_CHECK_CONDITION.length)}.verdict`));

function pinnedDir(root: string, cmd: string, footprint: string): string {
  const key = createHash('sha256').update(`${cmd.trim()}\0${footprint}`).digest('hex').slice(0, 16);
  return join(spaceRoot(root), 'pinned', key);
}

/** The finished run for this command on this exact tree, or null when none has landed. */
export function pinnedResult(root: string, cmd: string, footprint: string): CheckRun | null {
  return readRun(root, cmd, pinnedDir(root, cmd, footprint));
}

/**
 * The passing run this task's own queued check already landed for this command, on whatever tree
 * it pinned. The tree moving on afterwards (another lane's commit) must not throw the pass away and
 * queue the check again: the pass is what the deferral promised would complete the task.
 */
export function passedRunForTask(root: string, task: string, cmd: string): CheckRun | null {
  for (const { dir, job } of readJobs(root)) {
    if (job.task !== task || job.cmd.trim() !== cmd.trim()) continue;
    const run = readRun(root, cmd, dir);
    if (run?.ok) return run;
  }
  return null;
}

function readRun(root: string, cmd: string, dir: string): CheckRun | null {
  try {
    const r = JSON.parse(readFileSync(`${dir}.result.json`, 'utf8')) as { exitCode: number; ms: number; output: string };
    recordCheckDuration(root, cmd, r.ms);
    const output = r.output.trim();
    const unreported = r.exitCode === 0 ? unreportedTestRun(cmd, output) : undefined;
    return {
      ok: r.exitCode === 0 && unreported === undefined,
      exitCode: r.exitCode,
      output,
      timedOut: false,
      unreported,
      cwd: dir,
      place: 'copy',
      why: 'in pinned snapshot of tree, queued as slow check',
      ms: r.ms,
    };
  } catch {
    return null;
  }
}

/** A queued check, persisted beside its pinned copy so it outlives the process that queued it. */
export interface SlowCheckJob {
  task: string;
  payload: string;
  cmd: string;
  attempts: number;
  /** What the board row shows: where it stands and the one-line reason of the last decision. */
  state: SlowCheckState;
  reason: string;
  /** ISO: when it was queued, and when the last decision was taken. */
  queuedAt: string;
  at: string;
  /** How long the run itself took, once settled; queue-to-verdict also counts waiting and sleep. */
  runMs?: number;
}

export type SlowCheckState = 'passed' | 'reopened' | 'retrying' | 'running';

/** One queued check as the board shows it. */
export type SlowCheckRow = Pick<SlowCheckJob, 'at' | 'cmd' | 'queuedAt' | 'reason' | 'runMs' | 'state' | 'task'>;

/** A settled row stays on the board this long, so its verdict is seen. */
const SETTLED_ROW_MS = 3_600_000;

const secs = (ms: number): string => `${Math.round(ms / 100) / 10}s`;

function decide(dir: string, job: SlowCheckJob, state: SlowCheckState, reason: string): SlowCheckJob {
  const next = { ...job, state, reason, at: new Date().toISOString() };
  writeFileSync(`${dir}.job.json`, JSON.stringify(next));
  return next;
}

/** What a queued check is doing now, as the judge sees it. */
export interface PendingSlowCheck {
  job: SlowCheckJob;
  dir: string;
  status: 'failed' | 'lost' | 'passed' | 'running';
  run: CheckRun | null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function launch(dir: string, cmd: string): void {
  const result = `${dir}.result.json`;
  const script = [
    "const { spawnSync } = require('node:child_process');",
    "const fs = require('node:fs');",
    'const [dir, result, cmd, probe, arg] = process.argv.slice(1);',
    'const t = Date.now();',
    "const r = spawnSync(process.execPath, ['-e', probe, arg], { cwd: dir, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });",
    "const out = { exitCode: r.status ?? 1, ms: Date.now() - t, output: (r.stdout ?? '') + (r.stderr ?? '') };",
    "fs.writeFileSync(result + '.tmp', JSON.stringify(out));",
    "fs.renameSync(result + '.tmp', result);",
    "fs.rmSync(dir + '.running', { force: true });",
    // Judge now, not on whichever tracker call comes next: a verdict used to wait 40+ minutes.
    "const [guide, root] = process.argv.slice(6);",
    "if (guide) spawnSync(process.execPath, [guide, 'step', '{\"help\":\"ops\"}'], { cwd: root, env: { ...process.env, GUIDE_PROJECT_ROOT: root }, stdio: 'ignore', timeout: 600000 });",
  ].join('\n');
  // Only a real guide CLI process re-enters itself; a test runner's argv[1] is not one.
  const guide = /guide-cli\.c?js$/.test(process.argv[1] ?? '') ? process.argv[1] : '';
  const root = join(dir, '..', '..', '..', '..');
  const child = spawn(process.execPath, ['-e', script, dir, result, cmd, PROBE, probeArg(cmd, [], dir, true), guide, root], {
    cwd: dir,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  writeFileSync(`${dir}.running`, String(child.pid ?? ''));
  // The harness ends every process a run started; this one is the task's own wait, so it is kept.
  const keep = process.env.GUIDE_KEEP_FILE;
  if (keep && child.pid) {
    try {
      appendFileSync(keep, `${child.pid}\n`);
    } catch {
      // Killed at run end: the judge sees it lost and starts it again.
    }
  }
}

/**
 * Pin a copy of the tree and start the check there, detached. Returns the result file the task
 * waits on, or null when no copy could be made — the caller then runs the check inline. With a
 * job, the queue entry is persisted so the judge can finish the task without the worker.
 */
export function queueSlowCheck(
  root: string,
  cmd: string,
  footprint: string,
  job?: { task: string; payload: string },
): null | string {
  if (safeMode()) return null;
  const dir = pinnedDir(root, cmd, footprint);
  const result = `${dir}.result.json`;
  if (existsSync(`${dir}.running`)) return result;
  makeSpaceRoot(root);
  const found = syncCopy(root, dir);
  if (!found || generateFolders(root, dir, found)) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  rmSync(`${dir}.verdict`, { force: true });
  if (job) {
    const now = new Date().toISOString();
    const last = readDurations(root)[cmd.trim()] ?? 0;
    writeFileSync(
      `${dir}.job.json`,
      JSON.stringify({
        ...job,
        cmd,
        attempts: 1,
        state: 'running',
        reason: `marked slow (last run ${secs(last)} ≥ ${secs(slowCheckMs())}), queued on pinned snapshot`,
        queuedAt: now,
        at: now,
      } satisfies SlowCheckJob),
    );
  }
  launch(dir, cmd);
  return result;
}

function readJobs(root: string): { dir: string; job: SlowCheckJob }[] {
  const base = join(spaceRoot(root), 'pinned');
  let names: string[];
  try {
    names = readdirSync(base).filter(n => n.endsWith('.job.json'));
  } catch {
    return [];
  }
  const out: { dir: string; job: SlowCheckJob }[] = [];
  for (const name of names) {
    const dir = join(base, name.slice(0, -'.job.json'.length));
    try {
      out.push({ dir, job: JSON.parse(readFileSync(`${dir}.job.json`, 'utf8')) as SlowCheckJob });
    } catch {
      // Half-written or foreign: not a row.
    }
  }
  return out;
}

/** Every queued check the board shows: live ones, and settled ones for an hour after. */
export function slowCheckRows(root: string): SlowCheckRow[] {
  const cutoff = Date.now() - SETTLED_ROW_MS;
  return readJobs(root)
    .filter(({ dir, job }) => {
      if (job.state !== 'passed' && job.state !== 'reopened') return true;
      if (Date.parse(job.at) >= cutoff) return true;
      rmSync(`${dir}.job.json`, { force: true });
      return false;
    })
    .map(({ job }) => ({ task: job.task, cmd: job.cmd, state: job.state, reason: job.reason, queuedAt: job.queuedAt, at: job.at, runMs: job.runMs }))
    .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
}

/** Every persisted queued check under this root still awaiting a verdict, with where it stands. */
export function pendingSlowChecks(root: string): PendingSlowCheck[] {
  const out: PendingSlowCheck[] = [];
  for (const { dir, job } of readJobs(root)) {
    if (job.state === 'passed' || job.state === 'reopened') continue;
    const raw = existsSync(`${dir}.result.json`);
    if (!raw) {
      let pid = NaN;
      try {
        pid = Number(readFileSync(`${dir}.running`, 'utf8'));
      } catch {
        // No marker: nothing runs it.
      }
      out.push({ job, dir, status: pid > 0 && alive(pid) ? 'running' : 'lost', run: null });
      continue;
    }
    const run = readRun(root, job.cmd, dir);
    out.push({ job, dir, status: run?.ok ? 'passed' : 'failed', run });
  }
  return out;
}

/** Start a queued check again in its own pinned copy; `retry` counts it as a new attempt. */
export function relaunchSlowCheck(p: PendingSlowCheck, retry: boolean): void {
  rmSync(`${p.dir}.result.json`, { force: true });
  if (retry)
    decide(p.dir, { ...p.job, attempts: p.job.attempts + 1 }, 'retrying', `failed (exit ${p.run?.exitCode ?? '?'}), retrying once`);
  else decide(p.dir, p.job, 'running', 'run was lost (process gone), started again');
  launch(p.dir, p.job.cmd);
}

/**
 * The judge is done with a queued check: drop its copy, keep its entry as a settled board row
 * with the verdict's reason; a failure releases the wait.
 */
export function settleSlowCheck(p: PendingSlowCheck, failed: boolean): void {
  if (failed)
    decide(p.dir, { ...p.job, runMs: p.run?.ms }, 'reopened', p.run ? `failed twice (exit ${p.run.exitCode}), task reopened with output` : 'task is gone, check dropped');
  else decide(p.dir, { ...p.job, runMs: p.run?.ms }, 'passed', `passed in pinned snapshot, run took ${secs(p.run?.ms ?? 0)}`);
  rmSync(p.dir, { recursive: true, force: true });
  if (failed) writeFileSync(`${p.dir}.verdict`, 'failed');
}

