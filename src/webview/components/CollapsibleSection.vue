<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { ref } from 'vue';
  import { HEADING } from '../hierarchy';

  /**
   * ONE SECTION OF AN OPEN TASK CARD THAT CAN BE FOLDED AWAY — its heading is the button.
   *
   * A real button with `aria-expanded`, not a `<details>`: the heading carries the section's count
   * and title the way the plain labels beside it do, and folding is a view setting, so nothing is
   * sent anywhere. Folded when the card opens (user message msg:meucaia5glp8h11v15xz).
   */
  const props = defineProps<{ label: string; title: string }>();

  const open = ref(false);

  const ui = tv({
    slots: {
      toggle: `${HEADING.group} mb-1.5 flex items-center gap-1 cursor-pointer select-none text-left hover:text-zinc-200`,
      chevron: 'text-[10px] w-3 text-center shrink-0',
    },
  })();
</script>

<template>
  <section>
    <button
      type="button"
      :class="ui.toggle()"
      :aria-expanded="open"
      :title="`${open ? 'Fold' : 'Show'} this section. ${props.title}`"
      @click="open = !open"
    >
      <span
        :class="ui.chevron()"
        aria-hidden="true"
        >{{ open ? '▾' : '▸' }}</span
      >
      {{ props.label }}
    </button>
    <div v-if="open">
      <slot />
    </div>
  </section>
</template>
