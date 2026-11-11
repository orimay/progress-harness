import type { Surreal } from 'surrealdb';
import type { BoardAutoRevision, BoardRecipe } from '../shared/protocol.ts';
import {
  listRecipes,
  pinRecipe,
  recentAutoRevisions,
  recipeHistory,
  resolveRecipe,
  reviseRecipe,
  TRUSTED_SOURCES,
} from '../tracker/recipes/store.ts';
import { trialRecipe } from '../tracker/recipes/trial.ts';

const iso = (d: unknown): string => (d instanceof Date ? d : new Date(String(d))).toISOString();

/** Every stored recipe `folder` sees, shaped for the webview (dates as ISO). */
export async function readRecipes(db: Surreal, folder: string): Promise<BoardRecipe[]> {
  return (await listRecipes(db, folder)).map(r => ({
    op: r.op,
    scope: r.scope,
    version: r.version,
    body: r.body,
    pinned: r.pinned,
    reason: r.reason,
    source: r.source,
    trust: r.trust,
    lastVerified: r.lastVerified ? iso(r.lastVerified) : null,
    history: r.history.map(h => ({
      version: h.version, body: h.body, reason: h.reason, source: h.source, auto: h.auto, at: iso(h.at),
    })),
  }));
}

/** Latest automatic revisions across all ops, newest first, shaped for the activity feed. */
export async function readAutoRevisions(db: Surreal): Promise<BoardAutoRevision[]> {
  return (await recentAutoRevisions(db)).map(r => ({
    op: r.op, scope: r.scope, version: r.version, reason: r.reason, source: r.source, failed: r.failed, at: iso(r.at),
  }));
}

async function current(db: Surreal, op: string, scope: string) {
  const [found] = (await listRecipes(db, scope)).filter(r => r.op === op && r.scope === scope);
  if (!found) throw new Error(`no recipe "${op}" at ${scope === '' ? 'machine level' : scope}`);
  return found;
}

export async function setRecipePin(db: Surreal, op: string, scope: string, pinned: boolean): Promise<void> {
  if (!(await pinRecipe(db, op, scope, pinned))) throw new Error(`no recipe "${op}" to ${pinned ? 'pin' : 'unpin'}`);
}

/** The body of `version` written back as a new version, by the user. */
export async function revertRecipeTo(db: Surreal, op: string, scope: string, version: number): Promise<void> {
  const old = (await recipeHistory(db, op, scope)).find(h => h.version === version);
  if (!old) throw new Error(`"${op}" has no version ${version}`);
  const now = await resolveRecipe(db, op, scope);
  const w = await reviseRecipe(db, {
    op, scope, body: old.body, uses: old.uses, expect: now?.scope === scope ? now.version : 0,
    reason: `reverted to v${version}`, source: 'user',
  });
  if ('refused' in w) throw new Error(w.refused);
  if ('conflict' in w) throw new Error(`"${op}" changed meanwhile (now v${w.conflict.current}); reload and retry`);
}

/** A user edit: adopted only when `probe` passes in a copy of `folder`. */
export async function editRecipeByTrial(
  db: Surreal, folder: string, op: string, scope: string, body: unknown, probe: string[],
): Promise<void> {
  const head = await current(db, op, scope);
  const r = await trialRecipe(db, {
    rev: { op, scope, body, uses: head.uses, expect: head.version, reason: 'edited by user', source: 'user' },
    folder, probe, trusted: TRUSTED_SOURCES.has('user'),
  });
  if (r.adopted) return;
  throw new Error(r.blocked ?? r.refused ?? `trial failed (exit ${r.exitCode}): ${r.output.slice(-500)}`);
}

export { RECIPE_MARKDOWN_RULE, recipeChangeRequest } from '../shared/recipe-change.ts';
