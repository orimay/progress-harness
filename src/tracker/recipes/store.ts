import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RecordId, type Surreal } from 'surrealdb';
import { type Recipes, SEED } from './seed.ts';

/**
 * RECIPE STORE — the operations `../checkspace.ts` runs, kept in SurrealDB so they can be learnt
 * and revised. Its own tables, apart from guidance.
 *
 *   - Scope: `MACHINE` (""), or an absolute folder. A lookup walks from the asking folder up to
 *     `/`, nearest folder first, then machine level. Nothing stored = the seed.
 *   - Versions: every write names the version it read (`expect`, 0 = none yet). A stale one is a
 *     conflict carrying the current version; the loser re-reads and decides again.
 *   - History: every version is kept in `recipe_version` with why it changed and who changed it.
 *   - Pin: a pinned operation refuses `auto` writes; a person can still revise it.
 *   - Composition: `uses` names other operations; a write closing a cycle is refused with the path.
 */

export const MACHINE = '';

export interface RecipeHead {
  op: string;
  scope: string;
  version: number;
  body: unknown;
  uses: string[];
  pinned: boolean;
  reason: string;
  source: string;
  /** Source fingerprint at last verification, null when none was given. */
  fingerprint?: null | string;
  /** Retired: hidden from every read; history stays, a later write starts after it. */
  retired?: boolean;
}

export interface RecipeRevision {
  op: string;
  scope: string;
  body: unknown;
  uses?: string[];
  /** The version this writer read; 0 when the op had none at this scope. */
  expect: number;
  /** Why this version exists. */
  reason: string;
  /** Who made it: "seed", "user", "harness", a task id… */
  source: string;
  /** Written by the harness on its own, not by a person — pinned ops refuse it. */
  auto?: boolean;
  /** A failed check drove this revision. */
  failed?: boolean;
}

export type ReviseResult =
  | { conflict: { current: number } }
  | { refused: string }
  | { version: number };

const DDL = `
  DEFINE TABLE IF NOT EXISTS recipe SCHEMALESS;
  DEFINE TABLE IF NOT EXISTS recipe_version SCHEMALESS;
`;
const ready = new WeakSet<Surreal>();
async function ensureTables(db: Surreal): Promise<void> {
  if (ready.has(db)) return;
  await db.query(DDL);
  ready.add(db);
}

/** Scopes a folder sees, nearest first, machine level last. */
function scopesOf(folder: string): string[] {
  const out: string[] = [];
  for (let at = folder; ; at = dirname(at)) {
    out.push(at);
    if (dirname(at) === at) break;
  }
  return [...out, MACHINE];
}

async function head(db: Surreal, op: string, scope: string): Promise<null | RecipeHead> {
  const [rows] = await db.query<[RecipeHead[]]>('SELECT * OMIT id FROM $id', {
    id: new RecordId('recipe', [scope, op]),
  });
  return rows[0] ?? null;
}

/** The op as seen from `folder` (MACHINE = machine level only). */
export async function resolveRecipe(
  db: Surreal,
  op: string,
  folder: string,
): Promise<null | RecipeHead> {
  await ensureTables(db);
  for (const scope of folder === MACHINE ? [MACHINE] : scopesOf(folder)) {
    const found = await head(db, op, scope);
    if (found && !found.retired) return found;
  }
  return null;
}

/** Version of the op stored at `scope`, retired or not; 0 when none. A write expects this. */
export async function storedVersion(db: Surreal, op: string, scope: string): Promise<number> {
  await ensureTables(db);
  return (await head(db, op, scope))?.version ?? 0;
}

/** Retire the op at one scope: hidden from reads, history kept, compare-and-set on `expect`. */
export async function retireRecipe(
  db: Surreal,
  r: { op: string; scope: string; expect: number; reason: string; source: string },
): Promise<ReviseResult> {
  await ensureTables(db);
  const now = await head(db, r.op, r.scope);
  if (!now || now.retired || now.version !== r.expect) return { conflict: { current: now?.version ?? 0 } };
  const version = r.expect + 1;
  await db.query(
    `BEGIN TRANSACTION;
     UPDATE $id SET retired = true, version = $version, reason = $reason, source = $source;
     CREATE $vid CONTENT { op: $op, scope: $scope, version: $version, body: NONE, uses: [], reason: $reason, source: $source, auto: false, failed: false, retired: true, at: time::now() };
     COMMIT TRANSACTION;`,
    { id: new RecordId('recipe', [r.scope, r.op]), vid: new RecordId('recipe_version', [r.scope, r.op, version]), version, op: r.op, scope: r.scope, reason: r.reason, source: r.source },
  );
  return { version };
}

/** First cycle `op` closes when it uses `uses`, as a path, or null. */
async function cycleThrough(
  db: Surreal,
  op: string,
  uses: string[],
  scope: string,
): Promise<null | string[]> {
  const seen = new Set<string>();
  const walk = async (path: string[], next: string[]): Promise<null | string[]> => {
    for (const used of next) {
      if (used === op) return [...path, used];
      if (seen.has(used)) continue;
      seen.add(used);
      const found = await resolveRecipe(db, used, scope);
      const hit = await walk([...path, used], found?.uses ?? []);
      if (hit) return hit;
    }
    return null;
  };
  return walk([op], uses);
}

/** Write a new version of one op at one scope, compare-and-set on `expect`. */
export async function reviseRecipe(db: Surreal, rev: RecipeRevision): Promise<ReviseResult> {
  await ensureTables(db);
  const uses = rev.uses ?? [];
  const cycle = await cycleThrough(db, rev.op, uses, rev.scope);
  if (cycle) return { refused: `composition cycle: ${cycle.join(' → ')}` };
  const id = new RecordId('recipe', [rev.scope, rev.op]);
  const version = rev.expect + 1;
  try {
    await db.query(
      `BEGIN TRANSACTION;
       LET $cur = (SELECT version, pinned FROM ONLY $id);
       IF ($cur.version ?? 0) != $expect { THROW "recipe-version-conflict" };
       IF $auto AND $cur.pinned = true { THROW "recipe-pinned" };
       UPSERT $id CONTENT {
         op: $op, scope: $scope, version: $version, body: $body, uses: $uses,
         pinned: $cur.pinned ?? false, reason: $reason, source: $source, lastVerified: $cur.lastVerified ?? NONE, fingerprint: $cur.fingerprint ?? NONE
       };
       CREATE $vid CONTENT {
         op: $op, scope: $scope, version: $version, body: $body, uses: $uses,
         reason: $reason, source: $source, auto: $auto, failed: $failed, at: time::now()
       };
       COMMIT TRANSACTION;`,
      {
        id,
        vid: new RecordId('recipe_version', [rev.scope, rev.op, version]),
        expect: rev.expect,
        auto: rev.auto ?? false,
        failed: rev.failed ?? false,
        op: rev.op,
        scope: rev.scope,
        version,
        body: rev.body,
        uses,
        reason: rev.reason,
        source: rev.source,
      },
    );
  } catch (err) {
    // The driver reports a THROW inside a transaction only as "failed transaction", so the
    // reason is re-read from the row the guards looked at.
    const now = await head(db, rev.op, rev.scope);
    const current = now?.version ?? 0;
    if (current !== rev.expect) return { conflict: { current } };
    if (rev.auto && now?.pinned)
      return { refused: `"${rev.op}" is pinned: automatic revision refused` };
    throw err;
  }
  return { version };
}

/** Pin or unpin an op at one scope. Not a new version: the body does not change. */
export async function pinRecipe(
  db: Surreal,
  op: string,
  scope: string,
  pinned: boolean,
): Promise<boolean> {
  await ensureTables(db);
  const [rows] = await db.query<[unknown[]]>('UPDATE $id SET pinned = $pinned', {
    id: new RecordId('recipe', [scope, op]),
    pinned,
  });
  return rows.length > 0;
}

export interface RecipeVersion {
  version: number;
  body: unknown;
  uses: string[];
  reason: string;
  source: string;
  auto: boolean;
  at: Date;
}

/** Every version of one op at one scope, oldest first. */
export async function recipeHistory(
  db: Surreal,
  op: string,
  scope: string,
): Promise<RecipeVersion[]> {
  await ensureTables(db);
  const [rows] = await db.query<[RecipeVersion[]]>(
    'SELECT * OMIT id FROM recipe_version WHERE op = $op AND scope = $scope ORDER BY version',
    { op, scope },
  );
  return rows;
}

/** The whole recipe set as `folder` sees it: each op from the store, else from the seed. */
/** SAFE MODE: `GUIDE_SAFE_MODE=1` turns off every learned recipe; checks run in the real tree. */
export function safeMode(): boolean {
  const v = process.env.GUIDE_SAFE_MODE?.trim();
  return !!v && v !== '0';
}

export async function loadRecipes(db: Surreal, folder: string, fingerprint?: string): Promise<Recipes> {
  if (safeMode()) return SEED;
  const out: Record<string, unknown> = { ...SEED };
  for (const op of Object.keys(SEED)) {
    const found = await resolveRecipe(db, op, folder);
    // A stale op is skipped: the seed runs until a re-trial stamps the new fingerprint.
    if (found && !isStale(found, fingerprint)) out[op] = found.body;
  }
  return out as unknown as Recipes;
}

/** Sources whose recipes run without a trial vouching for them. */
export const TRUSTED_SOURCES = new Set(['seed', 'user', 'harness']);

/** trusted = trusted source; trialled = a passed trial adopted it; untrusted = neither. */
export type RecipeTrust = 'trusted' | 'trialled' | 'untrusted';

export interface RecipeListing extends RecipeHead {
  trust: RecipeTrust;
  /** Last passed trial or check run, null when never verified. */
  lastVerified: Date | null;
  history: RecipeVersion[];
}

/**
 * Stamp an op at one scope as verified now (a passed trial or check run), against `fingerprint`
 * — the source facts it was verified on (see `sourceFingerprint`).
 */
export async function markRecipeVerified(
  db: Surreal,
  op: string,
  scope: string,
  fingerprint?: string,
): Promise<boolean> {
  await ensureTables(db);
  const [rows] = await db.query<[unknown[]]>(
    'UPDATE $id SET lastVerified = time::now(), fingerprint = $fingerprint',
    { id: new RecordId('recipe', [scope, op]), fingerprint: fingerprint ?? null },
  );
  return rows.length > 0;
}

/** Hash of the facts a recipe rests on: named files under `folder` (missing = empty) and extra strings such as tool versions. */
export function sourceFingerprint(folder: string, files: string[], extra: string[] = []): string {
  const h = createHash('sha256');
  for (const f of files) {
    let body = '';
    try {
      body = readFileSync(join(folder, f), 'utf8');
    } catch {}
    h.update(`${f}\0${body}\0`);
  }
  for (const e of extra) h.update(`${e}\0`);
  return h.digest('hex');
}

function isStale(h: { fingerprint?: null | string }, fingerprint: string | undefined): boolean {
  return !!fingerprint && !!h.fingerprint && h.fingerprint !== fingerprint;
}

/** The op was verified against other source facts than `fingerprint`: re-trial before use. */
export async function recipeStale(db: Surreal, op: string, scope: string, fingerprint: string): Promise<boolean> {
  const found = await head(db, op, scope);
  return !!found && isStale(found, fingerprint);
}

/** Every op stored at the scopes `folder` sees, nearest scope first, ops by name. */
export async function listRecipes(db: Surreal, folder: string): Promise<RecipeListing[]> {
  await ensureTables(db);
  await db.query('DEFINE TABLE IF NOT EXISTS recipe_trial SCHEMALESS');
  const scopes = folder === MACHINE ? [MACHINE] : scopesOf(folder);
  const [heads] = await db.query<[(RecipeHead & { lastVerified?: unknown })[]]>(
    'SELECT * OMIT id FROM recipe WHERE scope IN $scopes AND retired != true ORDER BY op',
    { scopes },
  );
  heads.sort((a, b) => scopes.indexOf(a.scope) - scopes.indexOf(b.scope));
  const out: RecipeListing[] = [];
  for (const h of heads) {
    const [trials] = await db.query<[unknown[]]>(
      'SELECT at FROM recipe_trial WHERE op = $op AND scope = $scope AND adopted = true LIMIT 1',
      { op: h.op, scope: h.scope },
    );
    const trust: RecipeTrust = TRUSTED_SOURCES.has(h.source)
      ? 'trusted'
      : trials.length
        ? 'trialled'
        : 'untrusted';
    out.push({
      ...h,
      trust,
      lastVerified: h.lastVerified ? new Date(String(h.lastVerified)) : null,
      history: await recipeHistory(db, h.op, h.scope),
    });
  }
  return out;
}

export interface AutoRevision extends RecipeVersion {
  op: string;
  scope: string;
  failed: boolean;
}

/** Latest automatic revisions across all ops, newest first. */
export async function recentAutoRevisions(db: Surreal, limit = 20): Promise<AutoRevision[]> {
  await ensureTables(db);
  const [rows] = await db.query<[AutoRevision[]]>(
    'SELECT * OMIT id FROM recipe_version WHERE auto = true ORDER BY at DESC, version DESC LIMIT $limit',
    { limit },
  );
  return rows.map(r => ({ ...r, failed: r.failed ?? false }));
}

/** The op as stored in other projects (folders `folder` does not see), most recently verified first. */
export async function recipesElsewhere(db: Surreal, op: string, folder: string): Promise<RecipeHead[]> {
  await ensureTables(db);
  const [rows] = await db.query<[RecipeHead[]]>(
    'SELECT * OMIT id FROM recipe WHERE op = $op AND retired != true AND scope NOT IN $seen ORDER BY lastVerified DESC',
    { op, seen: scopesOf(folder) },
  );
  return rows;
}

/**
 * Scopes are absolute folders, so a moved project would lose its recipes. The store remembers the
 * folder it was opened from; when that changes, every scope at or under the old folder is
 * rewritten to the new one. Runs on every connect: one row read when nothing moved.
 */
export async function rehomeRecipes(db: Surreal, root: string): Promise<void> {
  await ensureTables(db);
  await db.query('DEFINE TABLE IF NOT EXISTS recipe_root SCHEMALESS; DEFINE TABLE IF NOT EXISTS recipe_trial SCHEMALESS; DEFINE TABLE IF NOT EXISTS recipe_proposal SCHEMALESS');
  const id = new RecordId('recipe_root', 'current');
  const [[seen]] = await db.query<[{ path: string }[]]>('SELECT path FROM $id', { id });
  if (seen?.path === root) return;
  if (seen) {
    const old = seen.path;
    const moved = (s: string) => root + s.slice(old.length);
    const under = 'string::starts_with(scope, $prefix) OR scope = $old';
    const args = { old, prefix: `${old}/` };
    for (const table of ['recipe', 'recipe_version'] as const) {
      const [rows] = await db.query<[Record<string, unknown>[]]>(`SELECT * FROM type::table($table) WHERE ${under}`, { ...args, table });
      for (const { id: was, ...row } of rows) {
        const scope = moved(row.scope as string);
        const key = [scope, ...((was as RecordId).id as unknown[]).slice(1)];
        await db.query('BEGIN; CREATE $to CONTENT $row; DELETE $was; COMMIT;', {
          to: new RecordId(table, key), row: { ...row, scope }, was,
        });
      }
    }
    for (const table of ['recipe_trial', 'recipe_proposal'])
      await db.query(`UPDATE type::table($table) SET scope = $root + string::slice(scope, string::len($old)) WHERE ${under}`, { ...args, table, root });
  }
  await db.query('UPSERT $id SET path = $root', { id, root });
}

/** Fingerprint of a project folder: every top-level file except prose (*.md) — where config, lockfiles and version pins live. */
export function projectFingerprint(folder: string): string {
  let files: string[] = [];
  try {
    files = readdirSync(folder, { withFileTypes: true })
      .filter(e => e.isFile() && !e.name.endsWith('.md'))
      .map(e => e.name)
      .sort();
  } catch {}
  return sourceFingerprint(folder, files);
}
