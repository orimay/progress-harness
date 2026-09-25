<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import { attachingSelection, editorSelection, includeSelection } from '../editor-selection';

  // `stacked`: drawn as one of the capture box's column of buttons (`TasksTab.vue`), so it takes
  // their shape and height instead of the pill it is beside every other box.
  const props = defineProps<{ stacked?: boolean }>();

  // One switch for the whole window (see `editor-selection.ts`): every box that sends words paints
  // this same control, so the state it shows is the state every send will use.
  const title = computed(() => {
    if (!includeSelection.value)
      return 'Off: nothing from the editor is sent. Turn on to attach the lines selected in the editor (file, line range and text) to what you send from this window.';
    return editorSelection.value
      ? `On: ${editorSelection.value.label} is attached to what you send. Select other lines to change it; turn off to send only your words.`
      : 'On, but nothing is selected in the editor, so nothing is attached. Select lines in an editor to attach them.';
  });

  const ui = tv({
    base: 'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium max-w-full min-w-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70',
    variants: {
      on: {
        true: 'bg-zinc-700 border-zinc-600 text-zinc-100',
        false: 'border-zinc-600 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200',
      },
      stacked: {
        true: 'rounded-lg text-xs px-3 py-0 justify-center',
      },
    },
  });
</script>

<template>
  <button
    type="button"
    :class="ui({ on: includeSelection, stacked: props.stacked })"
    :aria-pressed="includeSelection"
    :title="title"
    @click="includeSelection = !includeSelection"
  >
    <span class="shrink-0">{{ props.stacked ? 'Selection' : 'Editor selection' }}</span>
    <span
      v-if="attachingSelection"
      class="truncate font-mono"
      >· {{ editorSelection?.label }}</span
    >
    <span
      v-else-if="includeSelection"
      :class="props.stacked ? 'truncate text-zinc-400' : 'shrink-0 text-zinc-400'"
      >· {{ props.stacked ? 'none' : 'none selected' }}</span
    >
  </button>
</template>
