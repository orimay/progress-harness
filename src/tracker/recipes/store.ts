import { dirname } from 'node:path';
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
    if (found) return found;
  }
  return null;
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
         pinned: $cur.pinned ?? false, reason: $reason, source: $source
       };
       CREATE $vid CONTENT {
         op: $op, scope: $scope, version: $version, body: $body, uses: $uses,
         reason: $reason, source: $source, auto: $auto, at: time::now()
       };
       COMMIT TRANSACTION;`,
      {
        id,
        vid: new RecordId('recipe_version', [rev.scope, rev.op, version]),
        expect: rev.expect,
        auto: rev.auto ?? false,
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

export async function loadRecipes(db: Surreal, folder: string): Promise<Recipes> {
  if (safeMode()) return SEED;
  const out: Record<string, unknown> = { ...SEED };
  for (const op of Object.keys(SEED)) {
    const found = await resolveRecipe(db, op, folder);
    if (found) out[op] = found.body;
  }
  return out as unknown as Recipes;
}
