<script setup lang="ts">
  import { computed, onActivated, onMounted, reactive, watch } from 'vue';
  import type { BoardRecipe, BoardSnapshot, WebviewIntent } from '../../shared/protocol';
  import {
    editIntent,
    editRecipe,
    loadRecipes,
    pinRecipe,
    recipeBusy,
    recipeKey,
    recipeList,
    recipesFailure,
    recipesStatus,
    revertRecipe,
  } from '../recipes';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();
  const root = computed(() => props.snapshot.root ?? null);
  const load = () => loadRecipes(root.value);
  onMounted(load);
  onActivated(load);
  watch(root, load);

  const key = recipeKey;
  const busy = (r: BoardRecipe) => recipeBusy.value === key(r);
  const editing = reactive<Record<string, { body: string; probe: string; bad: boolean }>>({});
  const startEdit = (r: BoardRecipe) => {
    editing[key(r)] = { body: JSON.stringify(r.body, null, 2), probe: '', bad: false };
  };
  const save = (r: BoardRecipe) => {
    const form = editing[key(r)];
    if (!form) return;
    form.bad = !editIntent(r, form.body, form.probe);
    if (editRecipe(r, form.body, form.probe)) delete editing[key(r)];
  };
  const scopeName = (scope: string) => (scope === '' ? 'machine' : scope);
  const verified = (at: null | string) => (at ? `verified ${at.slice(0, 16).replace('T', ' ')}` : 'never verified');
</script>

<template>
  <section class="recipes-tab">
    <p v-if="recipesFailure" role="alert">{{ recipesFailure }}</p>
    <p v-if="recipesStatus === 'loading' && recipeList.length === 0">Loading recipes…</p>
    <p v-else-if="recipesStatus === 'loaded' && recipeList.length === 0">
      No learned recipes yet: checks run the built-in ones.
    </p>
    <ul aria-label="Recipes">
      <li v-for="r in recipeList" :key="key(r)" :data-recipe="r.op">
        <header>
          <strong>{{ r.op }}</strong>
          <span> · {{ scopeName(r.scope) }} · v{{ r.version }} · </span>
          <span :data-trust="r.trust">{{ r.trust }}</span>
          <span> · {{ verified(r.lastVerified) }}</span>
          <span v-if="r.pinned"> · pinned</span>
        </header>
        <p>{{ r.reason }} ({{ r.source }})</p>
        <button
          type="button"
          :disabled="busy(r)"
          :aria-busy="busy(r)"
          :aria-label="`${r.pinned ? 'Unpin' : 'Pin'} ${r.op}`" @click="pinRecipe(r, !r.pinned)">
          {{ r.pinned ? 'Unpin' : 'Pin' }}
        </button>
        <button type="button" :aria-label="`Edit ${r.op}`" @click="startEdit(r)">Edit</button>
        <form v-if="editing[key(r)]" @submit.prevent="save(r)">
          <label>
            Body
            <textarea v-model="editing[key(r)]!.body" :aria-label="`Body of ${r.op}`" />
          </label>
          <label>
            Trial command
            <input v-model="editing[key(r)]!.probe" :aria-label="`Trial command for ${r.op}`" />
          </label>
          <p v-if="editing[key(r)]!.bad" role="alert">Body must be JSON and the trial command must not be empty.</p>
          <button type="submit" :disabled="busy(r)" :aria-busy="busy(r)" :aria-label="`Trial and save ${r.op}`">Trial and save</button>
        </form>
        <details>
          <summary>History ({{ r.history.length }})</summary>
          <ol>
            <li v-for="h in r.history" :key="h.version" :data-version="h.version">
              v{{ h.version }} · {{ h.at.slice(0, 10) }} · {{ h.source }}{{ h.auto ? ' (auto)' : '' }} — {{ h.reason }}
              <button
                v-if="h.version !== r.version"
                type="button"
                :disabled="busy(r)"
                :aria-busy="busy(r)"
                :aria-label="`Revert ${r.op} to v${h.version}`"
                @click="revertRecipe(r, h.version)"
              >
                Revert
              </button>
            </li>
          </ol>
        </details>
      </li>
    </ul>
  </section>
</template>
