<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardCounts } from '../../shared/protocol.ts';

  defineProps<{ counts: BoardCounts }>();

  const ITEMS: { key: keyof BoardCounts; label: string }[] = [
    { key: 'open', label: 'Open' },
    { key: 'active', label: 'Active' },
    { key: 'parked', label: 'Parked' },
    { key: 'questions', label: 'Questions' },
    { key: 'triaging', label: 'Triaging' },
    { key: 'unprocessed', label: 'Unprocessed' },
  ];

  const uiFn = tv({
    slots: {
      grid: 'grid grid-cols-3 lg:grid-cols-6 gap-2',
      card: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 px-3 py-2',
      value: 'text-xl font-semibold tabular-nums',
      label: 'text-[11px] text-zinc-500',
    },
  });

  const ui = uiFn();
</script>

<template>
  <section :class="ui.grid()">
    <div
      v-for="item in ITEMS"
      :key="item.key"
      :class="ui.card()"
    >
      <div :class="ui.value()">{{ counts[item.key] }}</div>
      <div :class="ui.label()">{{ item.label }}</div>
    </div>
  </section>
</template>
