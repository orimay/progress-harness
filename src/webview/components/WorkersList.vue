<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardAgent } from '../../shared/protocol.ts';
  import { ROLE_TITLE } from '../useBoard.ts';

  defineProps<{ agents: BoardAgent[] }>();

  const uiFn = tv({
    slots: {
      empty: 'text-xs text-zinc-600 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      row: 'flex items-center gap-2 py-2 px-3 border border-zinc-800/70 rounded-xl bg-zinc-900/40 mb-1.5 min-w-0',
      name: 'text-xs font-mono shrink-0',
      brief: 'text-xs text-zinc-400 min-w-0 line-clamp-2',
      dot: 'w-2 h-2 rounded-full shrink-0',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
    },
    variants: {
      alive: {
        true: { dot: 'bg-emerald-400' },
        false: { dot: 'bg-zinc-600' },
      },
      tone: {
        question: { pill: 'bg-violet-500/10 text-violet-300 border-violet-500/30' },
        okay: { pill: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
        active: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
      },
    },
  });

  const ui = uiFn();
</script>

<template>
  <div
    v-if="agents.length === 0"
    :class="ui.empty()"
  >
    No workers active.
  </div>
  <div
    v-for="a in agents"
    :key="a.name"
    :class="ui.row()"
  >
    <span :class="ui.dot({ alive: a.alive })"></span>
    <span :class="ui.name()">{{ a.name }}</span>
    <span
      :class="
        ui.pill({ tone: a.role === 'triage' ? 'question' : a.role === 'validate' ? 'okay' : 'active' })
      "
      :title="ROLE_TITLE[a.role]"
      >{{ a.role }}</span
    >
    <span
      :class="ui.brief()"
      :title="a.briefed"
    >{{ a.briefed }}</span>
  </div>
</template>
