<script setup lang="ts">
  /** The Recipes tab: every learned operation with its commands, sources, trust and history, and
   *  the pin, revert and edit actions on it. */
  import { onMounted, ref } from 'vue';
  import type { RecipeOp, RecipesStore } from '../recipes-store.ts';

  const props = defineProps<{ store: RecipesStore }>();

  const ops = ref<RecipeOp[] | null>(null);
  const editing = ref<string | null>(null);
  const draft = ref('');

  const key = (o: RecipeOp) => `${o.scope}\u0000${o.op}`;
  const text = (b: unknown) => (typeof b === 'string' ? b : JSON.stringify(b, null, 2));

  /** Lines removed and added from the previous version to this one. */
  function diff(o: RecipeOp, i: number): string[] {
    if (i === 0) return [];
    const before = text(o.history[i - 1]!.body).split('\n');
    const after = text(o.history[i]!.body).split('\n');
    return [
      ...before.filter(l => !after.includes(l)).map(l => `- ${l}`),
      ...after.filter(l => !before.includes(l)).map(l => `+ ${l}`),
    ];
  }

  async function reload() {
    ops.value = await props.store.list();
  }
  const busy = ref(false);
  async function act(run: () => Promise<void>) {
    busy.value = true;
    try {
      await run();
      await reload();
    } finally {
      busy.value = false;
    }
  }
  function startEdit(o: RecipeOp) {
    editing.value = key(o);
    draft.value = text(o.history.at(-1)?.body ?? o.commands.join('\n'));
  }
  async function save(o: RecipeOp) {
    editing.value = null;
    await act(() => props.store.edit(o.op, o.scope, draft.value));
  }

  onMounted(reload);
</script>

<template>
  <p
    v-if="!ops"
    class="text-[13px] text-zinc-450"
  >
    Reading recipes…
  </p>
  <p
    v-else-if="!ops.length"
    class="text-[13px] text-zinc-450"
  >
    No recipes yet.
  </p>
  <section
    v-for="o in ops ?? []"
    :key="key(o)"
    :aria-label="`Recipe ${o.op}`"
    class="mb-3 rounded border border-zinc-700 p-2 text-[13px]"
  >
    <header class="flex items-center gap-2">
      <strong>{{ o.op }}</strong>
      <span class="text-zinc-450">{{ o.scope || 'machine' }}</span>
      <span>trust: {{ o.trust }}</span>
      <span>{{ o.lastVerified ? `last verified ${o.lastVerified}` : 'never verified' }}</span>
      <span class="ml-auto flex gap-1">
        <button
          type="button"
          :title="o.pinned ? 'Let the harness revise this recipe again' : 'Stop the harness revising this recipe on its own'"
          :disabled="busy"
          :aria-busy="busy"
          @click="act(() => store.pin(o.op, o.scope, !o.pinned))"
        >{{ o.pinned ? 'Unpin' : 'Pin' }}</button>
        <button
          type="button"
          title="Change the command; it runs through the trial before it lands"
          :disabled="busy"
          :aria-busy="busy"
          @click="startEdit(o)"
        >Edit</button>
      </span>
    </header>
    <form
      v-if="editing === key(o)"
      @submit.prevent="save(o)"
    >
      <textarea
        v-model="draft"
        aria-label="Command"
        class="w-full font-mono"
      />
      <button
        type="submit"
        title="Save the change and run it through the trial"
        :disabled="busy"
        :aria-busy="busy"
      >Save</button>
      <button
        type="button"
        title="Drop the edit"
        :disabled="busy"
        :aria-busy="busy"
        @click="editing = null"
      >Cancel</button>
    </form>
    <div>Commands: <code v-for="c in o.commands" :key="c" class="mr-2">{{ c }}</code></div>
    <div>Sources: {{ o.sources.join(', ') }}</div>
    <ol class="mt-1">
      <li
        v-for="(h, i) in [...o.history].reverse()"
        :key="h.version"
        :class="h.auto ? 'text-amber-400' : ''"
      >
        v{{ h.version }} · {{ h.at }} · {{ h.source }}{{ h.auto ? ' (auto)' : '' }} — {{ h.reason }}
        <button
          v-if="h.version !== o.history.at(-1)!.version"
          type="button"
          :title="`Make version ${h.version} the current recipe again`"
          :disabled="busy"
          :aria-busy="busy"
          @click="act(() => store.revert(o.op, o.scope, h.version))"
        >Revert to v{{ h.version }}</button>
        <pre
          v-for="l in diff(o, o.history.length - 1 - i)"
          :key="l"
          class="font-mono"
        >{{ l }}</pre>
      </li>
    </ol>
  </section>
</template>
