import { ref } from 'vue';
import type { BoardRecipe, HostMessage, WebviewIntentBody } from '../shared/protocol.ts';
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
