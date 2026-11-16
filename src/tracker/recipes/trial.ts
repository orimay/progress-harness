import { spawn } from '../../shared/low-priority.ts';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { MACHINE, markRecipeVerified, projectFingerprint, type RecipeRevision, recipesElsewhere, resolveRecipe, reviseRecipe } from './store.ts';

/**
 * RECIPE TRIALS — no new or changed recipe is adopted until it passed a trial.
 *
 *   - The probe runs in a throwaway copy of the folder, never in the folder itself. Pass = exit 0;
 *     then the revision is written. Fail = nothing written, the prior version stays active.
 *   - A revision from an untrusted source runs only with the user's consent.
 *   - Secrets are redacted from the output tail and the recipe body before either is stored.
 *   - The copy is removed after the trial; `reapTrials` removes copies whose run died.
 *
 * Copies are named `<pid>-<random>` under the trial root, so a reaper can tell a dead run's.
 */

export const TRIAL_ROOT = join(tmpdir(), 'guide-recipe-trials');
const TAIL = 4000;

export interface TrialInput {
  rev: RecipeRevision;
  /** The folder copied for the trial. */
  folder: string;
  /** argv run with the copy as working directory. */
  probe: string[];
  /** Source is trusted (seed, user, harness). */
  trusted: boolean;
  /** User agreed to run an untrusted recipe. */
  consent?: boolean;
  /** Source fingerprint the trial ran against; stamped on adoption. */
  fingerprint?: string;
  trialRoot?: string;
  /** false = run the trial, write nothing (proposal awaiting user approval). Default true. */
  adopt?: boolean;

}

export interface TrialResult {
  adopted: boolean;
  version?: number;
  /** Why the trial did not run. */
  blocked?: string;
  /** Why a passing trial was still not written (conflict, pin, cycle). */
  refused?: string;
  exitCode?: null | number;
  /** Redacted output tail. */
  output: string;
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b([A-Za-z0-9_-]*(?:secret|token|passw(?:or)?d|api[_-]?key|credential)[A-Za-z0-9_-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
];

/** Text with every recognised secret replaced by `[REDACTED]`. */
export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS)
    out = out.replace(re, (...m: string[]) =>
      m[3] !== undefined && typeof m[2] === 'string' && /[=:]/.test(m[2]) ? `${m[1]}${m[2]}[REDACTED]` : '[REDACTED]',
    );
  return out;
}

/** A value with every string in it redacted. */
export function redactValue<T>(v: T): T {
  if (typeof v === 'string') return redact(v) as T;
  if (Array.isArray(v)) return v.map(redactValue) as T;
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactValue(x)])) as T;
  return v;
}

function runIn(cwd: string, argv: string[]): Promise<{ code: null | number; output: string }> {
  return new Promise(resolve => {
    let output = '';
    const keep = (b: Buffer) => {
      output = (output + b.toString()).slice(-TAIL * 2);
    };
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', err => resolve({ code: null, output: output + String(err) }));
    child.on('close', code => resolve({ code, output }));
  });
}

/** Run the trial; adopt the revision only when it passes. */
export async function trialRecipe(db: Surreal, t: TrialInput): Promise<TrialResult> {
  if (!t.trusted && !t.consent)
    return { adopted: false, output: '', blocked: `recipe from "${t.rev.source}" is untrusted: needs user consent` };
  const root = t.trialRoot ?? TRIAL_ROOT;
  mkdirSync(root, { recursive: true });
  const copy = mkdtempSync(join(root, `${process.pid}-`));
  let run: { code: null | number; output: string };
  try {
    cpSync(t.folder, copy, { recursive: true, verbatimSymlinks: true });
    run = await runIn(copy, t.probe);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  const output = redact(run.output.split(copy).join('<trial>')).slice(-TAIL);
  const body = redactValue(t.rev.body);
  const passed = run.code === 0;
  const result: TrialResult = { adopted: false, exitCode: run.code, output };
  if (passed && t.adopt !== false) {
    const w = await reviseRecipe(db, { ...t.rev, body });
    if ("version" in w) {
      Object.assign(result, { adopted: true, version: w.version });
      await markRecipeVerified(db, t.rev.op, t.rev.scope, t.fingerprint ?? projectFingerprint(t.folder));
    }
    else result.refused = 'refused' in w ? w.refused : `version conflict: now ${w.conflict.current}`;
  }
  await db.query('CREATE recipe_trial CONTENT $row', {
    row: {
      op: t.rev.op, scope: t.rev.scope, body, source: t.rev.source, passed,
      adopted: result.adopted, exitCode: run.code, output, at: new Date(),
    },
  });
  return result;
}

/** Stored trials of one op, oldest first. */
export async function recipeTrials(db: Surreal, op: string): Promise<Record<string, unknown>[]> {
  await db.query('DEFINE TABLE IF NOT EXISTS recipe_trial SCHEMALESS');
  const [rows] = await db.query<[Record<string, unknown>[]]>(
    'SELECT * OMIT id FROM recipe_trial WHERE op = $op ORDER BY at',
    { op },
  );
  return rows;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Remove trial copies whose owning run is dead. Returns how many went. */
export function reapTrials(root = TRIAL_ROOT): number {
  let reaped = 0;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of names) {
    const pid = Number(name.split('-')[0]);
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) continue;
    rmSync(join(root, name), { recursive: true, force: true });
    reaped++;
  }
  return reaped;
}

/**
 * Offer an op learned in another project to `folder`: trial it in a copy of `folder` and, on
 * pass, adopt it at machine level. A folder-level recipe still overrides it (nearest first).
 */
export async function reuseRecipe(
  db: Surreal,
  r: { op: string; folder: string; probe: string[]; from?: string; trialRoot?: string },
): Promise<TrialResult> {
  const found = (await recipesElsewhere(db, r.op, r.folder)).find(h => r.from === undefined || h.scope === r.from);
  if (!found) return { adopted: false, output: '', blocked: `no recipe "${r.op}" in another project to reuse` };
  const machine = await resolveRecipe(db, r.op, MACHINE);
  return trialRecipe(db, {
    rev: {
      op: r.op, scope: MACHINE, body: found.body, uses: found.uses, expect: machine?.version ?? 0,
      reason: `reused from ${found.scope} v${found.version}`, source: 'harness',
    },
    folder: r.folder, probe: r.probe, trusted: true, trialRoot: r.trialRoot,
  });
}
