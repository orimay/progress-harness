/**
 * Parallel guard: what happens after a hand-back (`contribute`) breaks for a reason that is not a
 * conflict. Parallel goes off and one repair task is filed with the evidence. Repair either passes
 * the recipe self-test (parallel back on) or ends in an impossible-verdict, which is shown and not
 * retried until the recipe or the project (`projectKey`) changes. Recipe edits must pass self-test;
 * an applied one keeps its reason in history. State lives at `STATE_PATH`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type IsolationRecipe, RECIPE_PATH, recipeKey, selfTest } from './isolation-recipe.ts';

export const STATE_PATH = join('.guide', 'parallel-state.json');

export interface ParallelState {
  parallel: boolean;
  repairTask?: string;
  /** Research task the router filed to decide whether parallel can work here. */
  researchTask?: string;
  /** Last router check for the research task: when, and what it decided. */
  researchCheck?: { at: string; outcome: string };
  evidence?: string;
  impossible?: { reason: string; recipe: string; projectKey: string };
  history: { at: string; reason: string; recipe: IsolationRecipe }[];
  /** Per-space setup cost from the last passing self-test. */
  setupCostMs?: number;
  setupCostAt?: string;
  /** `recipeKey` of the recipe that passed that self-test; same key = no need to rerun it. */
  setupCostRecipe?: string;
}

const recipeText = (dir: string): string => {
  const f = join(dir, RECIPE_PATH);
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
};

/**
 * Fingerprint of the project a verdict was judged on: top-level entry names plus top-level file
 * contents (manifests, configs). Dot entries are skipped, so tracker state never moves it.
 */
export function projectKey(dir: string): string {
  const h = createHash('sha256');
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.')) continue;
    h.update(`${e.name}\0`);
    if (e.isFile()) h.update(readFileSync(join(dir, e.name)));
    h.update('\0');
  }
  return h.digest('hex');
}

function load(dir: string): ParallelState {
  const f = join(dir, STATE_PATH);
  if (!existsSync(f)) return { parallel: true, history: [] };
  return { history: [], ...JSON.parse(readFileSync(f, 'utf8')) };
}

function save(dir: string, s: ParallelState): void {
  const f = join(dir, STATE_PATH);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(s, null, 2));
}

/** Verdict still holds only while recipe and project are what it was judged on. */
function liveImpossible(dir: string, s: ParallelState): string | undefined {
  const v = s.impossible;
  if (!v || v.recipe !== recipeText(dir) || v.projectKey !== projectKey(dir)) return undefined;
  return v.reason;
}

export function parallelStatus(
  dir: string,
): Omit<ParallelState, 'impossible'> & { impossible?: string } {
  const s = load(dir);
  const { impossible: _, ...rest } = s;
  const v = liveImpossible(dir, s);
  return v === undefined ? rest : { ...rest, impossible: v };
}

/** Records per-space setup cost measured by a passing self-test; `recipe` = key of the recipe it passed on. */
export function recordSetupCost(dir: string, ms: number, recipe?: string): void {
  save(dir, {
    ...load(dir),
    setupCostMs: ms,
    setupCostAt: new Date().toISOString(),
    ...(recipe !== undefined && { setupCostRecipe: recipe }),
  });
}

/** Parallel off; files one repair task (none while one is open). */
export function reportHandBackFailure(
  dir: string,
  evidence: string,
  fileTask?: (t: { summary: string; ask: string }) => string | Promise<string>,
): void {
  const s = load(dir);
  const repairOpen = s.repairTask !== undefined && !s.parallel;
  s.parallel = false;
  s.evidence = evidence;
  const filed =
    !repairOpen && fileTask
      ? fileTask({
          summary: 'Repair isolation recipe: hand-back failed, parallel is off',
          ask: `A lane's hand-back failed without naming a conflict, so parallel lanes were switched off.\n\nEvidence:\n\n${evidence}\n\nMake the recipe self-test pass to switch parallel back on, or record why it cannot work here: see {"help":"parallel"}.`,
        })
      : undefined;
  if (typeof filed === 'string') s.repairTask = filed;
  save(dir, s);
  // The tracker files tasks asynchronously; its id lands in state once the write returns.
  if (filed instanceof Promise)
    void filed.then(
      id => save(dir, { ...load(dir), repairTask: id }),
      () => {},
    );
}

/** Runs self-test unless a live impossible-verdict holds. */
export function tryRepair(
  dir: string,
): { parallel: boolean; retried: boolean; impossible?: string; failure?: string } {
  const s = load(dir);
  const held = liveImpossible(dir, s);
  if (held !== undefined) return { parallel: s.parallel, retried: false, impossible: held };
  let recipe: IsolationRecipe;
  try {
    recipe = JSON.parse(recipeText(dir));
  } catch {
    return { parallel: s.parallel, retried: true, failure: 'no readable recipe' };
  }
  const t = selfTest(recipe);
  if (!t.ok) return { parallel: s.parallel, retried: true, failure: t.failure };
  // Evidence and repairTask stay: they tell why parallel last went off.
  save(dir, {
    history: s.history,
    researchTask: s.researchTask,
    evidence: s.evidence,
    repairTask: s.repairTask,
    parallel: true,
    setupCostMs: t.setupCostMs,
    setupCostAt: new Date().toISOString(),
    setupCostRecipe: recipeKey(recipeText(dir)),
  });
  return { parallel: true, retried: true };
}

/** Records what the last research check decided. */
export function recordResearchCheck(dir: string, outcome: string): void {
  save(dir, { ...load(dir), researchCheck: { at: new Date().toISOString(), outcome } });
}

/** Keeps the id of the research task the router filed. */
export function recordResearchTask(dir: string, id: string): void {
  save(dir, { ...load(dir), researchTask: id });
}

/** `tried`: the recipe the verdict was judged on, kept as-is (no self-test). */
export function recordImpossible(
  dir: string,
  reason: string,
  tried?: IsolationRecipe,
): void {
  if (tried !== undefined) {
    const f = join(dir, RECIPE_PATH);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(tried));
  }
  const s = load(dir);
  if (tried !== undefined)
    s.history.push({
      at: new Date().toISOString(),
      reason: `impossible: ${reason}`,
      recipe: tried,
    });
  s.impossible = { reason, recipe: recipeText(dir), projectKey: projectKey(dir) };
  save(dir, s);
}

/** Applies `recipe` only when its self-test passes; the reason goes into history. */
export function editRecipe(
  dir: string,
  recipe: IsolationRecipe,
  reason: string,
): { ok: boolean; failure?: string } {
  const t = selfTest(recipe);
  if (!t.ok) return { ok: false, failure: t.failure };
  const f = join(dir, RECIPE_PATH);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(recipe));
  const s = load(dir);
  const at = new Date().toISOString();
  s.history.push({ at, reason, recipe });
  save(dir, { ...s, setupCostMs: t.setupCostMs, setupCostAt: at, setupCostRecipe: recipeKey(recipeText(dir)) });
  return { ok: true };
}
