import { ref } from 'vue';
import type { BoardRecipe, BoardSnapshot, HostMessage, WebviewIntentBody } from '../shared/protocol.ts';
import { recipeChangeMarker } from '../shared/recipe-change.ts';
import { sendTracked } from './bridge.ts';

/**
 * THE RECIPES, as the Recipes tab reads them: an intent out, a `recipes` frame back.
 * Same shape as `guidance.ts`: a frame for a folder the board has left is dropped.
 */
export type RecipesStatus = 'failed' | 'idle' | 'loaded' | 'loading';

export const recipeList = ref<BoardRecipe[]>([]);
export const recipesStatus = ref<RecipesStatus>('idle');
/** The host's own sentence when an intent failed (a refused trial, a load error). */
export const recipesFailure = ref<null | string>(null);

/** `scope` + NUL + `op` of the recipe whose write is in flight, else null. */
export const recipeBusy = ref<null | string>(null);
export const recipeKey = (r: { op: string; scope: string }): string => `${r.scope}\u0000${r.op}`;

let heldRoot: null | string = null;

function sendRecipe(intent: WebviewIntentBody): void {
  recipesFailure.value = null;
  const busy = 'op' in intent && 'scope' in intent ? recipeKey(intent as { op: string; scope: string }) : null;
  if (busy) recipeBusy.value = busy;
  void sendTracked(intent)
    .catch((err: unknown) => {
      if (intent.type === 'loadRecipes') recipesStatus.value = 'failed';
      recipesFailure.value = err instanceof Error ? err.message : String(err);
    })
    .finally(() => {
      if (busy && recipeBusy.value === busy) recipeBusy.value = null;
    });
}

export function loadRecipes(root: null | string): void {
  if (root !== heldRoot) recipeList.value = [];
  heldRoot = root;
  recipesStatus.value = 'loading';
  sendRecipe({ type: 'loadRecipes' });
}

export function pinRecipe(r: BoardRecipe, pinned: boolean): void {
  sendRecipe({ type: 'pinRecipe', op: r.op, scope: r.scope, pinned });
}

export function revertRecipe(r: BoardRecipe, version: number): void {
  sendRecipe({ type: 'revertRecipe', op: r.op, scope: r.scope, version });
}

/** Parse the edit form. null = not sendable (bad JSON or no trial command). */
export function editIntent(r: BoardRecipe, bodyText: string, probeText: string): null | WebviewIntentBody {
  const probe = probeText.split(/\s+/).filter(Boolean);
  if (probe.length === 0) return null;
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return null;
  }
  return { type: 'editRecipe', op: r.op, scope: r.scope, body, probe };
}

/** Ask an agent to change the recipe in plain words. false = nothing to send. */
export function askRecipeChange(r: BoardRecipe, words: string): boolean {
  const w = words.trim();
  if (!w) return false;
  sendRecipe({ type: 'askRecipeChange', op: r.op, scope: r.scope, words: w });
  return true;
}

export function editRecipe(r: BoardRecipe, bodyText: string, probeText: string): boolean {
  const intent = editIntent(r, bodyText, probeText);
  if (!intent) return false;
  sendRecipe(intent);
  return true;
}

/** Feed every host frame here. Only a `recipes` frame is taken. */
export function acceptRecipes(frame: HostMessage): boolean {
  if (frame.type !== 'recipes') return false;
  if (frame.root !== heldRoot) return true;
  recipeList.value = frame.recipes;
  recipesStatus.value = 'loaded';
  return true;
}

/** Test seam. */
export function resetRecipes(): void {
  recipeList.value = [];
  recipesStatus.value = 'idle';
  recipesFailure.value = null;
  recipeBusy.value = null;
  heldRoot = null;
}

/**
 * A recipe body as fields a person reads and edits, not JSON. An object splits into one field per
 * key; anything else is one field named "Body". `json` is the fallback for shapes with no control.
 */
export type RecipeField =
  | { key: string; label: string; kind: 'text'; value: string }
  | { key: string; label: string; kind: 'list'; value: string[] }
  | { key: string; label: string; kind: 'flag'; value: boolean }
  | { key: string; label: string; kind: 'json'; value: unknown };

const BODY = '';
const labelOf = (key: string) => {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

function fieldOf(key: string, value: unknown): RecipeField {
  const label = key === BODY ? 'Body' : labelOf(key);
  if (typeof value === 'string') return { key, label, kind: 'text', value };
  if (typeof value === 'boolean') return { key, label, kind: 'flag', value };
  if (Array.isArray(value) && value.every(v => typeof v === 'string')) return { key, label, kind: 'list', value };
  return { key, label, kind: 'json', value };
}

export function recipeFields(body: unknown): RecipeField[] {
  if (body && typeof body === 'object' && !Array.isArray(body))
    return Object.entries(body).map(([k, v]) => fieldOf(k, v));
  return [fieldOf(BODY, body)];
}

/** Text as Markdown: inline "1) … 2) …" steps (how agents write them) become a real list. */
export function markdownOf(text: string): string {
  const parts = text.split(/(?:^|\s)\d+\)\s+/);
  if (parts.length < 3) return text;
  const lead = parts[0]!.trim();
  const list = parts.slice(1).map((p, i) => `${i + 1}. ${p.trim()}`).join('\n');
  return lead ? `${lead}\n\n${list}` : list;
}

/** Editable drafts: text and JSON as strings, a list one item per line. */
export type FieldDraft = { field: RecipeField; text: string; flag: boolean };

export const draftsOf = (body: unknown): FieldDraft[] =>
  recipeFields(body).map(field => ({
    field,
    flag: field.kind === 'flag' && field.value,
    text:
      field.kind === 'text' ? markdownOf(field.value)
      : field.kind === 'list' ? field.value.join('\n')
      : field.kind === 'json' ? JSON.stringify(field.value, null, 2)
      : '',
  }));

/** The body the drafts describe, as JSON text for `editIntent`; null when a JSON field does not parse. */
export function bodyText(drafts: FieldDraft[]): null | string {
  const valueOf = (d: FieldDraft): unknown => {
    switch (d.field.kind) {
      case 'text': return d.text;
      case 'flag': return d.flag;
      case 'list': return d.text.split('\n').map(s => s.trim()).filter(Boolean);
      case 'json': return JSON.parse(d.text);
    }
  };
  try {
    if (drafts.length === 1 && drafts[0]!.field.key === BODY) return JSON.stringify(valueOf(drafts[0]!));
    return JSON.stringify(Object.fromEntries(drafts.map(d => [d.field.key, valueOf(d)])));
  } catch {
    return null;
  }
}

export type RecipeChangeStage =
  | { stage: 'triage' }
  | { stage: 'blocked' | 'checking' | 'queued' | 'working'; taskId: string };

const TASK_STAGE = { open: 'queued', in_progress: 'working', validating: 'checking', blocked: 'blocked' } as const;

/** Where a change asked in words has got to, read off the board so it survives a reload. Null = none pending. */
export function recipeChangeStage(snapshot: BoardSnapshot, op: string): null | RecipeChangeStage {
  const mine = (text: string) => text.startsWith(recipeChangeMarker(op));
  if (snapshot.inbox?.some(m => mine(m.text))) return { stage: 'triage' };
  for (const t of snapshot.tasks) {
    if (t.state === 'done' || !t.messages?.some(m => mine(m.text))) continue;
    return { stage: TASK_STAGE[t.state], taskId: t.id };
  }
  return null;
}
