import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
/**
 * Isolation recipe: how a project gives each task lane its own working space. The project (or an
 * agent, through the tracker) keeps it at `RECIPE_PATH` as JSON, one shell command per step:
 *
 *   setup       make a space at $GUIDE_SPACE from the source at $GUIDE_SOURCE
 *   reuse       (optional) bring an existing space back in line with the source
 *   teardown    remove the space
 *   contribute  apply the space's change onto the source; non-zero exit = it could not
 *   conflict    print the paths that kept `contribute` from landing
 *   resolve     (optional) try to settle a conflict in the space; `contribute` is retried after
 *   origin      (optional) print descriptions of the source commits that introduced the code the space's change rewrites
 *
 * The harness knows no tool: it only runs these commands and reads exit code and output. Before
 * any lane beyond the first is allowed, the recipe must pass `selfTest` on a scratch source.
 */
import { spawnSync } from '../shared/low-priority.ts';
import { parallelStatus } from './parallel-guard.ts';

export const RECIPE_PATH = join('.guide', 'isolation-recipe.json');

export interface IsolationRecipe {
  setup: string;
  reuse?: string;
  teardown: string;
  contribute: string;
  conflict: string;
  resolve?: string;
  /** Reruns the change's affected checks in its space before hand-back; red = the change does not land. */
  rerun?: string;
  /** Prints the descriptions of the source commits that introduced the code the space's change rewrites; landed task ids in it = tasks a resolution involves. */
  origin?: string;
}

export interface LaneCapacity {
  lanes: number;
  /** Mean ms one `setup` took during self-test; absent when the self-test did not get that far. */
  setupCostMs?: number;
  /** Why lanes stay at 1. */
  failure?: string;
  /** The recipe self-test ran and failed: a broken recipe, not a setting. */
  selfTestFailed?: boolean;
}

const REQUIRED = ['setup', 'teardown', 'contribute', 'conflict'] as const;

export function loadRecipe(projectDir: string): IsolationRecipe | string {
  const file = join(projectDir, RECIPE_PATH);
  if (!existsSync(file)) return 'no recipe';
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return `recipe unreadable: ${(e as Error).message}`;
  }
  if (typeof raw !== 'object' || raw === null) return 'recipe is not an object';
  const rec = raw as Record<string, unknown>;
  const missing = REQUIRED.filter(k => typeof rec[k] !== 'string' || rec[k] === '');
  if (missing.length) return `recipe lacks step(s): ${missing.join(', ')}`;
  return rec as unknown as IsolationRecipe;
}

export function runStep(cmd: string, space: string, source: string): { ok: boolean; out: string } {
  const r = spawnSync('sh', ['-c', cmd], {
    env: { ...process.env, GUIDE_SPACE: space, GUIDE_SOURCE: source },
    encoding: 'utf8',
    timeout: 120_000,
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.status === 0 || out.trim()) return { ok: r.status === 0, out };
  // Silent failure: say how it ended, or the evidence reads "step failed." and nothing else.
  const how =
    (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
      ? 'timed out after 120s'
      : r.error
        ? `could not run: ${r.error.message}`
        : r.signal
          ? `killed by ${r.signal}`
          : `exited with code ${r.status}`;
  return { ok: false, out: `${how}, printed nothing` };
}

const read = (f: string): string | undefined =>
  existsSync(f) ? readFileSync(f, 'utf8') : undefined;

/**
 * Scratch source with one file; two spaces change that file differently. First contribute must
 * land, second must be refused and `conflict` must name the file. A plain folder copy lets the
 * second overwrite the first, so it fails here.
 */
export function selfTest(
  recipe: IsolationRecipe,
): { ok: true; setupCostMs: number } | { ok: false; failure: string; setupCostMs?: number } {
  const root = mkdtempSync(join(tmpdir(), 'guide-iso-selftest-'));
  const source = join(root, 'source');
  const a = join(root, 'space-a');
  const b = join(root, 'space-b');
  const file = 'probe.txt';
  try {
    runStep(`mkdir -p "$GUIDE_SOURCE"`, '', source);
    writeFileSync(join(source, file), 'base\n');
    const costs: number[] = [];
    for (const space of [a, b]) {
      const t0 = performance.now();
      const r = runStep(recipe.setup, space, source);
      costs.push(performance.now() - t0);
      if (!r.ok) return { ok: false, failure: `setup failed: ${r.out.trim()}` };
      if (read(join(space, file)) !== 'base\n')
        return { ok: false, failure: 'setup did not bring the source file into the space' };
    }
    const setupCostMs = costs.reduce((s, c) => s + c, 0) / costs.length;
    // A task may change nothing; handing back an untouched space must succeed and leave the source alone.
    const c0 = runStep(recipe.contribute, a, source);
    if (!c0.ok)
      return { ok: false, setupCostMs, failure: `contribute failed on a space with no change: ${c0.out.trim()}` };
    if (read(join(source, file)) !== 'base\n')
      return { ok: false, setupCostMs, failure: 'contribute of a space with no change altered the source' };
    writeFileSync(join(a, file), 'from a\n');
    writeFileSync(join(b, file), 'from b\n');
    const ca = runStep(recipe.contribute, a, source);
    if (!ca.ok)
      return {
        ok: false,
        setupCostMs,
        failure: `contribute failed on a clean change: ${ca.out.trim()}`,
      };
    if (read(join(source, file)) !== 'from a\n')
      return {
        ok: false,
        setupCostMs,
        failure: 'contribute exited 0 but the change is not in the source',
      };
    const cb = runStep(recipe.contribute, b, source);
    if (cb.ok)
      return {
        ok: false,
        setupCostMs,
        failure: 'conflict not detected: overlapping contribute exited 0',
      };
    if (read(join(source, file)) !== 'from a\n')
      return { ok: false, setupCostMs, failure: 'conflicting contribute changed the source' };
    const cf = runStep(recipe.conflict, b, source);
    if (!cf.out.includes(file))
      return {
        ok: false,
        setupCostMs,
        failure: `conflict step did not name ${file}: ${cf.out.trim()}`,
      };
    for (const space of [a, b]) {
      const t = runStep(recipe.teardown, space, source);
      if (!t.ok) return { ok: false, setupCostMs, failure: `teardown failed: ${t.out.trim()}` };
    }
    return { ok: true, setupCostMs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Lanes the project may run: `wanted` only with a recipe that passes self-test, else 1. */
export function laneCapacity(projectDir: string, wanted: number): LaneCapacity {
  const status = parallelStatus(projectDir);
  if (status.impossible !== undefined)
    return { lanes: 1, failure: `parallel judged impossible here: ${status.impossible}` };
  if (!status.parallel) return { lanes: 1, failure: 'parallel off after a hand-back failure' };
  const recipe = loadRecipe(projectDir);
  if (typeof recipe === 'string') return { lanes: 1, failure: recipe };
  if (status.setupCostMs === undefined)
    return {
      lanes: 1,
      failure: 'no passing self-test recorded: research or repair must pass it first',
    };
  const t = selfTest(recipe);
  if (!t.ok)
    return {
      lanes: 1,
      failure: t.failure,
      selfTestFailed: true,
      ...(t.setupCostMs !== undefined && { setupCostMs: t.setupCostMs }),
    };
  return { lanes: Math.max(1, wanted), setupCostMs: t.setupCostMs };
}
