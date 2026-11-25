import type { Surreal } from 'surrealdb';
/**
 * Runs a queue of task workers on up to N lanes. More than one lane only when the project's
 * isolation recipe passes self-test (`laneCapacity`); then each worker runs in its own space made
 * by the recipe's `setup`, and its change goes back through `contribute` before `teardown`.
 * Without a passing recipe: one lane, in the real tree — exactly the old behaviour.
 *
 * Two tasks touching the same area never run at once. Area = the task's tags; an untagged task
 * counts as touching everything.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from '../shared/low-priority.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addLaneQuestion } from '../tracker/db/lane-questions.ts';
import { laneCapacity, loadRecipe, runStep } from './isolation-recipe.ts';
import { reportHandBackFailure } from './parallel-guard.ts';
import {
  type AcRef,
  type ReviewPlan,
  blockedGaps,
  involvedFromOrigin,
  parentAcsOf,
  planReview,
} from './resolution-review.ts';

export interface LaneTask {
  id: string;
  tags: string[];
  /** The task's acceptance criteria; a resolution review is judged against these. */
  acs?: string[];
  /** Parent task id; with `covers`, the parent ACs this task's work covers. */
  parent?: string;
  covers?: { ac: number; text: string }[];
  /** Recorded proof per AC (1-based): the check that proved it and the paths of the code it covers. */
  proofs?: { ac: number; check?: string; files: string[] }[];
}

/** What the weaver is handed: every task whose change meets in the conflict, and the space to resolve in. */
export interface WeaveRequest {
  tasks: LaneTask[];
  space: string;
  /** Paths `conflict` printed. */
  paths: string;
  /** Gaps the last review found; absent on the first try. */
  gaps?: string[];
}

export interface ResolutionVerdict {
  accept: boolean;
  gaps?: string[];
  /** Id of a task whose own approved change cannot coexist as specified: only it reopens. */
  incompatible?: string;
  /** A call only the user can make: one question goes out, linked to every involved task, and holds them. */
  ask?: string;
}

export interface LaneResult {
  id: string;
  cwd: string;
  /** Present when a space's change could not land on the source: the paths `conflict` printed. */
  conflict?: string;
  /** Times the task was put back on the queue after its change could not land. */
  requeued?: number;
  /** Validate lane's verdict; absent when no validate hook was given. */
  approved?: boolean;
  /** Times the validate lane judged this task (a clean landing adds none). */
  validations?: number;
  /** Set when a weaver resolved this task's conflict: who was involved and how many reviews it took. */
  resolution?: { involved: string[]; reviews: number };
  /** The resolution review found this task's approved change cannot coexist: it goes back to work. */
  reopened?: boolean;
  /** Linked to an open user question: waits on the answer; other lanes keep landing. */
  held?: boolean;
  /** Hand-back broke without naming a conflict: parallel went off and a repair task was filed. */
  handBackFailed?: boolean;
  /** Parent ACs that lost coverage because the resolution review reopened the child covering them. */
  uncovered?: AcRef[];
}

/** Order of lanes: task -> validate -> weave. Weave exists only with a passing recipe. */
export type LaneName = 'task' | 'validate' | 'weave';
export interface LaneEvent {
  lane: LaneName;
  id: string;
  phase: 'start' | 'end';
}

export interface RunLanesOptions {
  projectDir: string;
  wanted: number;
  tasks: LaneTask[];
  /** More than one lane wanted but self-test gave one: called with the reason before running in the real tree. */
  onFallback?: (reason: string) => void;
  spawn: (task: LaneTask, cwd: string) => Promise<void>;
  /** Runs per task before a conflict is given up on and reported (default 2). */
  maxAttempts?: number;
  /** Validate lane: judges a finished change in its space. Rejected changes never land. */
  validate?: (task: LaneTask, cwd: string) => Promise<boolean | undefined>;
  onEvent?: (e: LaneEvent) => void;
  /**
   * Weaver: resolves a refused landing in the space. With it (and `reviewResolution`) a conflict no
   * longer requeues the task; the resolution alone is reviewed once against every involved task.
   */
  weave?: (req: WeaveRequest) => Promise<void>;
  /** Validate lane for a resolution: one review, judged against the ACs of all `tasks`. Never the weaver. */
  reviewResolution?: (req: {
    tasks: LaneTask[];
    space: string;
    plan: ReviewPlan;
  }) => Promise<ResolutionVerdict>;
  /** Told when a reopened child leaves parent ACs it covered without coverage: the parent waits on it again. */
  onCoverageLost?: (lost: { parent: string; child: string; acs: AcRef[] }) => void;
  /** Tracker a verdict's `ask` is filed in (lane_question table), linked to every involved task. */
  questions?: Surreal;
  /** Files the repair task after a hand-back failure; returns its id. */
  fileRepairTask?: (t: { summary: string; ask: string }) => string | Promise<string>;
  /** Shared landing queue and landed list; default: one private to this call. */
  weaveLane?: WeaveLane;
  /** Told when a resolution review reopens a task (only the one it marked incompatible). */
  onReopen?: (id: string) => void;
  /** Test seam for a killed lane: owner pid written to the space (default this process). */
  ownerPid?: number;
  /** Test seam for a killed lane: a worker that throws leaves its space behind, as a kill would. */
  keepSpaceOnError?: boolean;
}

/**
 * The weave lane one supervisor shares across its lanes: the single landing queue, and the tasks
 * landed through it in order. Without it each `runLanes` call has its own, which only serializes
 * the landings of that call.
 */
export class WeaveLane {
  tail: Promise<unknown> = Promise.resolve();
  readonly landed: LaneTask[] = [];
  /** Tasks waiting for their landing turn, oldest first — what the board shows as the queue. */
  readonly queue: string[] = [];
  /** Task the weave lane is on now: a clean landing, or a conflict being resolved. */
  current?: { taskId: string; kind: 'landing' | 'resolution' };
  /** Tasks held on a user question, and that question. */
  readonly held: string[] = [];
  question?: { ask: string; tasks: string[] };
}

const LANE_PREFIX = 'guide-lane-';

/** Written in the source for the length of one hand-back; left behind = the weave died mid-hand-back. */
export const LANDING_PATH = join('.guide', 'weave-landing.json');

const markLanding = (projectDir: string, task: string): void => {
  mkdirSync(join(projectDir, '.guide'), { recursive: true });
  writeFileSync(join(projectDir, LANDING_PATH), JSON.stringify({ task, pid: process.pid }));
};
const clearLanding = (projectDir: string): void =>
  rmSync(join(projectDir, LANDING_PATH), { force: true });

/**
 * A landing marker whose owner is gone: the weave died while handing a change back, so the source
 * may hold half of it. Parallel goes off and a repair task is filed. True when that happened.
 */
export function checkDeadWeave(
  projectDir: string,
  fileRepairTask?: (t: { summary: string; ask: string }) => string | Promise<string>,
): boolean {
  const f = join(projectDir, LANDING_PATH);
  if (!existsSync(f)) return false;
  let owner: { task?: string; pid?: number } = {};
  try {
    owner = JSON.parse(readFileSync(f, 'utf8'));
  } catch {
    // Unreadable marker: written by a weave that died mid-write — same verdict.
  }
  if (typeof owner.pid === 'number' && alive(owner.pid)) return false;
  reportHandBackFailure(
    projectDir,
    `Weave lane died mid-hand-back of ${owner.task ?? 'an unknown task'}: the source may hold part of that change.`,
    fileRepairTask,
  );
  rmSync(f, { force: true });
  return true;
}

interface SpaceOwner {
  project?: string;
  pid?: number;
  task?: string;
  /** The validator rejected this space's change: kept for its task's next run, never torn down by it. */
  rejected?: boolean;
}

/**
 * Real paths every live process has as its cwd, or null when they cannot be read. The owner pid
 * is the extension host; a worker outlives a host reload, so a dead owner alone does not make a
 * space dead.
 */
function liveCwds(): string[] | null {
  try {
    const out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return out
      .split('\n')
      .filter(l => l.startsWith('n'))
      .map(l => l.slice(1));
  } catch (e) {
    // lsof exits 1 when some processes are unreadable but still prints the rest.
    const out = (e as { stdout?: string }).stdout;
    if (!out) return null;
    return out
      .split('\n')
      .filter(l => l.startsWith('n'))
      .map(l => l.slice(1));
  }
}

/** Lane spaces of `projectDir` whose owning process is gone and that no live process works in. */
function deadSpaces(projectDir: string): { root: string; owner: SpaceOwner }[] {
  const out: { root: string; owner: SpaceOwner }[] = [];
  const cwds = liveCwds();
  if (!cwds) return out;
  const inUse = (root: string): boolean => {
    let real: string;
    try {
      real = realpathSync(root);
    } catch {
      return false;
    }
    return cwds.some(c => c === real || c.startsWith(`${real}/`));
  };
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(LANE_PREFIX)) continue;
    const root = join(tmpdir(), name);
    let owner: SpaceOwner;
    try {
      owner = JSON.parse(readFileSync(join(root, 'owner.json'), 'utf8'));
    } catch {
      continue;
    }
    if (owner.project === projectDir && (owner.rejected || (typeof owner.pid === "number" && !alive(owner.pid))) && !inUse(root))
      out.push({ root, owner });
  }
  return out;
}

/** The rejected space kept for `task`, if one exists and no live process works in it. */
function keptRejected(projectDir: string, task: string): { root: string; owner: SpaceOwner } | undefined {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(LANE_PREFIX)) continue;
    const root = join(tmpdir(), name);
    try {
      const owner: SpaceOwner = JSON.parse(readFileSync(join(root, 'owner.json'), 'utf8'));
      if (owner.project === projectDir && owner.task === task && owner.rejected) return { root, owner };
    } catch {}
  }
  return undefined;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Removes a lane dir; a transient failure (ENOTEMPTY while something still writes in it) is
 * retried, then the dir is moved aside and removed later. Never throws: a leftover temp dir must
 * not fail the lane.
 */
export function removeLaneDir(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    return;
  } catch {}
  try {
    const aside = `${root}.trash-${process.pid}-${Date.now()}`;
    renameSync(root, aside);
    try {
      rmSync(aside, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  } catch {}
}

/**
 * Tears down and removes every lane space of `projectDir` whose owning process is gone — a lane
 * killed mid-run. Spaces of a live process are its running lanes and are left alone.
 */
export function cleanOrphanSpaces(projectDir: string, keep?: (task: string) => boolean): string[] {
  const recipe = loadRecipe(projectDir);
  const cleaned: string[] = [];
  for (const { root, owner } of deadSpaces(projectDir)) {
    // A rejected change waits in its space for its task's next run while that task is live.
    if (owner.rejected && owner.task && keep?.(owner.task)) continue;
    // A recipe that can bring a space back in line keeps it for its task's resume.
    if (typeof recipe === 'object' && recipe.reuse && owner.task && keep?.(owner.task)) continue;
    if (typeof recipe === 'object') runStep(recipe.teardown, join(root, 'space'), projectDir);
    removeLaneDir(root);
    cleaned.push(root);
  }
  return cleaned;
}

/**
 * Same-area tasks wait for each other; an UNTAGGED task overlaps nothing. USER, 2026-11-14: the old
 * "untagged touches every area" held a large tracker at one lane, since 628 of its 637 open tasks
 * carry no tags. A real collision still surfaces at hand-back as a named conflict for the weaver.
 */
export function overlaps(a: LaneTask, b: LaneTask): boolean {
  if (a.tags.length === 0 || b.tags.length === 0) return false;
  return a.tags.some(t => b.tags.includes(t));
}

export async function runLanes(opts: RunLanesOptions): Promise<LaneResult[]> {
  // A weave that died mid-hand-back (any process, any time) is caught before this batch lands.
  checkDeadWeave(opts.projectDir, opts.fileRepairTask);
  // A self-test still running in the background is awaited here: async, so the host thread stays free.
  const capNow = laneCapacity(opts.projectDir, opts.wanted);
  const { lanes, failure, selfTestFailed } = capNow.pending ? await capNow.pending : capNow;
  // Recipe broke since its last pass: every later task would silently lose isolation otherwise.
  if (selfTestFailed)
    reportHandBackFailure(
      opts.projectDir,
      `recipe self-test failed before a lane started:\n\n${failure}`,
      opts.fileRepairTask,
    );
  if (opts.wanted > 1 && lanes <= 1) opts.onFallback?.(failure ?? 'lane capacity is 1');
  const recipe = lanes > 1 ? loadRecipe(opts.projectDir) : undefined;
  const isolated = typeof recipe === 'object' ? recipe : undefined;
  const queue = [...opts.tasks];
  const running = new Map<string, { task: LaneTask; done: Promise<void> }>();
  const results: LaneResult[] = [];
  const maxAttempts = opts.maxAttempts ?? 2;
  const attempts = new Map<string, number>();
  const emit = (lane: LaneName, id: string, phase: 'start' | 'end') =>
    opts.onEvent?.({ lane, id, phase });
  /** Output of a recipe step that only reports (conflict, origin); a failing one switches parallel off. */
  const listed = (name: 'conflict' | 'origin', cmd: string, space: string): string => {
    const r = runStep(cmd, space, opts.projectDir);
    if (!r.ok)
      reportHandBackFailure(
        opts.projectDir,
        `recipe ${name} step failed:\n\n${r.out.trim()}`,
        opts.fileRepairTask,
      );
    return r.out;
  };
  const validations = new Map<string, number>();
  const judge = async (task: LaneTask, cwd: string): Promise<boolean | undefined> => {
    if (!opts.validate) return undefined;
    emit('validate', task.id, 'start');
    validations.set(task.id, (validations.get(task.id) ?? 0) + 1);
    const ok = await opts.validate(task, cwd);
    emit('validate', task.id, 'end');
    return ok;
  };
  const verdict = (r: LaneResult, approved: boolean | undefined): LaneResult =>
    approved === undefined ? r : { ...r, approved, validations: validations.get(r.id) };
  // Weave lane: one landing at a time; it only writes the source, never another lane's space.
  const lane = opts.weaveLane ?? new WeaveLane();
  const serial = <T>(id: string, fn: () => T): Promise<Awaited<T>> => {
    lane.queue.push(id);
    const next = lane.tail.then(async (): Promise<Awaited<T>> => {
      lane.queue.splice(lane.queue.indexOf(id), 1);
      lane.current = { taskId: id, kind: 'landing' };
      try {
        return await fn();
      } finally {
        lane.current = undefined;
      }
    });
    lane.tail = next.catch(() => undefined);
    return next;
  };

  // Tasks landed since a space was made are the only possible other side of its conflict: the
  // recipe names no changed paths, and anything older is already in the space's base.
  const landed = lane.landed;
  /** Runs inside the weave lane: weaver resolves, ONE review per try against every involved task. */
  const weaveConflict = async (task: LaneTask, space: string, since: number) => {
    const src = opts.projectDir;
    const candidates = [...landed.slice(since), task];
    const paths = listed('conflict', isolated!.conflict, space).trim();
    lane.current = { taskId: task.id, kind: 'resolution' };
    let gaps: string[] | undefined;
    for (let reviews = 1; ; reviews++) {
      await opts.weave!({ tasks: candidates, space, paths, ...(gaps ? { gaps } : {}) });
      // Involved = tasks whose landed code the resolution rewrites (recipe `origin`), not a guess.
      const tasks = isolated!.origin
        ? involvedFromOrigin(listed('origin', isolated!.origin, space), landed, task)
        : candidates;
      // Touched = paths the resolved space still changes against the source.
      const changed = listed('conflict', isolated!.conflict, space)
        .split('\n')
        .map(p => p.trim())
        .filter(Boolean);
      const plan = planReview(
        tasks,
        task,
        changed,
        check => runStep(`cd "$GUIDE_SPACE" && ${check}`, space, src).ok,
      );
      emit('validate', task.id, 'start');
      const v = await opts.reviewResolution!({ tasks, space, plan });
      emit('validate', task.id, 'end');
      const resolution = { involved: tasks.map(t => t.id), reviews };
      // A touched AC no test covers blocks acceptance: the resolution goes back to the weaver.
      const blocked = blockedGaps(plan);
      if (v.accept && blocked.length)
        ((v.accept = false), (v.gaps = [...(v.gaps ?? []), ...blocked]));
      if (v.accept) {
        const r = runStep(isolated!.contribute, space, src);
        if (r.ok || reviews >= maxAttempts) return { ...r, resolution, reopened: false };
        gaps = [`resolution did not land: ${listed('conflict', isolated!.conflict, space).trim()}`];
        continue;
      }
      if (v.ask) {
        const ids = tasks.map(t => t.id);
        if (opts.questions) await addLaneQuestion(opts.questions, { ask: v.ask, tasks: ids });
        lane.held.push(...ids.filter(id => !lane.held.includes(id)));
        lane.question = { ask: v.ask, tasks: ids };
        for (const peer of results) if (ids.includes(peer.id)) peer.held = true;
        return { ok: false, out: '', resolution, reopened: false, held: true };
      }
      if (v.incompatible) {
        if (v.incompatible !== task.id) {
          const peer = results.find(x => x.id === v.incompatible);
          if (peer) peer.reopened = true;
        }
        opts.onReopen?.(v.incompatible);
        // The reopened task's parent ACs lose the coverage it gave them: the parent waits on it again.
        const broken = tasks.find(t => t.id === v.incompatible);
        const uncovered = broken ? parentAcsOf(broken) : [];
        if (broken?.parent && uncovered.length)
          opts.onCoverageLost?.({ parent: broken.parent, child: broken.id, acs: uncovered });
        return { ok: false, out: '', resolution, reopened: v.incompatible === task.id, uncovered };
      }
      if (reviews >= maxAttempts) return { ok: false, out: '', resolution, reopened: false };
      gaps = v.gaps ?? [];
    }
  };

  const runOne = async (task: LaneTask): Promise<void> => {
    // Running again means its question was answered: it is no longer held.
    const at = lane.held.indexOf(task.id);
    if (at >= 0) lane.held.splice(at, 1);
    if (lane.question && !lane.question.tasks.some(t => lane.held.includes(t)))
      lane.question = undefined;
    if (!isolated) {
      emit('task', task.id, 'start');
      await opts.spawn(task, opts.projectDir);
      emit('task', task.id, 'end');
      results.push(
        verdict({ id: task.id, cwd: opts.projectDir }, await judge(task, opts.projectDir)),
      );
      return;
    }
    // A space a killed lane left for this task is taken back and brought in line (recipe `reuse`).
    // A space whose change the validator rejected is resumed as is: the work in it is not redone.
    const rejected = keptRejected(opts.projectDir, task.id);
    const left =
      rejected ??
      (isolated.reuse
        ? deadSpaces(opts.projectDir).find(d => d.owner.task === task.id)
        : undefined);
    const root = left?.root ?? mkdtempSync(join(tmpdir(), LANE_PREFIX));
    // Owner record: a lane killed with its process leaves this behind for `cleanOrphanSpaces`.
    writeFileSync(
      join(root, 'owner.json'),
      JSON.stringify({
        project: opts.projectDir,
        pid: opts.ownerPid ?? process.pid,
        task: task.id,
      }),
    );
    const space = join(root, 'space');
    const since = landed.length;
    // Any recipe step failing is a switch-off trigger, like a broken hand-back.
    const must = (name: string, cmd: string) => {
      let r = runStep(cmd, space, opts.projectDir);
      if (r.ok) return;
      // Setup and reuse fail transiently under load: clear the half-made space, try once more.
      let first = '';
      if (name === 'setup' || name === 'reuse') {
        first = r.out.trim();
        if (name === 'setup') removeLaneDir(space);
        r = runStep(cmd, space, opts.projectDir);
        if (r.ok) return;
      }
      const out = first && first !== r.out.trim() ? `${first}\n\nRetry:\n\n${r.out.trim()}` : r.out.trim();
      reportHandBackFailure(
        opts.projectDir,
        `Task ${task.id}: recipe ${name} step failed${first ? ' twice' : ''}.\n\n${out}`,
        opts.fileRepairTask,
      );
      throw new Error(`lane ${name} failed for ${task.id}: ${out}`);
    };
    // Teardown failing still switches off, but the change already landed: no throw.
    const teardown = () => {
      try {
        must('teardown', isolated.teardown);
      } catch {}
    };
    let keep = false;
    try {
      if (left && isolated.reuse) must('reuse', isolated.reuse);
      else if (!left) must('setup', isolated.setup);
      emit('task', task.id, 'start');
      try {
        await opts.spawn(task, space);
      } catch (e) {
        keep = !!opts.keepSpaceOnError;
        throw e;
      }
      emit('task', task.id, 'end');
      // Safe point: the space catches up with the source before its own check, never mid-edit.
      if (isolated.reuse) must('reuse', isolated.reuse);
      const approved = await judge(task, space);
      if (approved === false) {
        results.push(verdict({ id: task.id, cwd: space }, false));
        // Keep the rejected change: the task's next run resumes this space instead of redoing it.
        writeFileSync(
          join(root, 'owner.json'),
          JSON.stringify({ project: opts.projectDir, task: task.id, rejected: true }),
        );
        keep = true;
        return;
      }
      // A refused land leaves the source as it was; the task reruns from the source as it is now.
      const c = await serial(task.id, () => {
        emit('weave', task.id, 'start');
        // Clean landing: affected checks rerun in the space first; red = the change does not land.
        // No `rerun` step: the task's own recorded proof checks are its affected checks.
        const checks = isolated.rerun
          ? [isolated.rerun]
          : (task.proofs ?? []).flatMap(p => (p.check ? [`cd "$GUIDE_SPACE" && ${p.check}`] : []));
        for (const cmd of checks) {
          const g = runStep(cmd, space, opts.projectDir);
          if (!g.ok) {
            emit('weave', task.id, 'end');
            return Promise.resolve({
              ...g,
              resolution: undefined,
              reopened: undefined,
              held: undefined,
              red: true,
            });
          }
        }
        markLanding(opts.projectDir, task.id);
        let r = runStep(isolated.contribute, space, opts.projectDir);
        if (!r.ok && isolated.resolve && runStep(isolated.resolve, space, opts.projectDir).ok)
          r = runStep(isolated.contribute, space, opts.projectDir);
        if (!r.ok && listed('conflict', isolated!.conflict, space).trim() === '') {
          clearLanding(opts.projectDir);
          reportHandBackFailure(
            opts.projectDir,
            `Task ${task.id}: hand-back exited non-zero and no conflicting path was named.\n\n${r.out.trim()}`,
            opts.fileRepairTask,
          );
          emit('weave', task.id, 'end');
          return Promise.resolve({
            ...r,
            resolution: undefined,
            reopened: undefined,
            held: undefined,
            broken: true,
          });
        }
        clearLanding(opts.projectDir);
        // No task landed since this space was made: the other side is an edit made outside the harness.
        if (!r.ok && landed.length === since) {
          emit('weave', task.id, 'end');
          return (async () => {
            const paths = listed('conflict', isolated!.conflict, space).trim();
            const ask = `Task ${task.id} changes ${paths.split('\n').join(', ')}, which was also edited outside the harness. Keep the outside edit and reopen the task, or let the task's change replace it?`;
            const ids = [task.id];
            if (opts.questions) await addLaneQuestion(opts.questions, { ask, tasks: ids });
            if (!lane.held.includes(task.id)) lane.held.push(task.id);
            lane.question = { ask, tasks: ids };
            return {
              ok: false,
              out: r.out,
              resolution: undefined,
              reopened: undefined,
              held: true,
              outside: true,
            };
          })();
        }
        const woven =
          !r.ok && opts.weave && opts.reviewResolution
            ? weaveConflict(task, space, since)
            : undefined;
        emit('weave', task.id, 'end');
        return (
          woven ??
          Promise.resolve({ ...r, resolution: undefined, reopened: undefined, held: undefined })
        );
      });
      if ('red' in c) {
        // Its checks went red on the synced space: the approval no longer holds, the task reopens.
        results.push({ ...verdict({ id: task.id, cwd: space }, approved), reopened: true });
        opts.onReopen?.(task.id);
        teardown();
        return;
      }
      if ('broken' in c) {
        results.push({ ...verdict({ id: task.id, cwd: space }, approved), handBackFailed: true });
        teardown();
        return;
      }
      if ('outside' in c) {
        results.push({ ...verdict({ id: task.id, cwd: space }, approved), held: true });
        teardown();
        return;
      }
      if (c.resolution) {
        const result = verdict({ id: task.id, cwd: space }, approved);
        result.resolution = c.resolution;
        const uncovered = (c as { uncovered?: AcRef[] }).uncovered;
        if (uncovered?.length) result.uncovered = uncovered;
        if (c.held) result.held = true;
        else if (c.reopened) result.reopened = true;
        else if (!c.ok) result.conflict = listed('conflict', isolated!.conflict, space).trim();
        else landed.push(task);
        results.push(result);
        teardown();
        return;
      }
      const n = (attempts.get(task.id) ?? 0) + 1;
      attempts.set(task.id, n);
      if (c.ok) landed.push(task);
      if (!c.ok && n < maxAttempts) queue.unshift(task);
      else {
        const result = verdict({ id: task.id, cwd: space }, approved);
        if (n > 1) result.requeued = n - 1;
        if (!c.ok) result.conflict = listed('conflict', isolated!.conflict, space).trim();
        results.push(result);
      }
      teardown();
    } finally {
      if (!keep) removeLaneDir(root);
    }
  };

  while (queue.length || running.size) {
    while (running.size < lanes) {
      const busy = [...running.values()].map(r => r.task);
      const i = queue.findIndex(t => !busy.some(b => overlaps(t, b)));
      if (i < 0) break;
      const [task] = queue.splice(i, 1);
      running.set(task.id, { task, done: runOne(task).finally(() => running.delete(task.id)) });
    }
    if (running.size) await Promise.race([...running.values()].map(r => r.done));
  }
  return results;
}
