<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardCounts } from '../../shared/protocol.ts';
  import { COUNT_GROUPS } from '../useBoard';

  /**
   * WHAT IS IN THE TRACKER RIGHT NOW, in words.
   *
   * It replaces a six-cell grid of bare numbers under one-word labels (`Parked`, `Triaging`,
   * `Unprocessed`) that carried no explanation at all — the single worst offender in the audit of
   * the old board, because every one of those words is this tool's jargon and none of them says
   * what it counts. The numbers are unchanged; what changed is that each one now says what it is
   * on the face of the card, and the whole sentence on hover.
   *
   * `doneSession` is shown for the first time here: the field existed all along as `doneToday`, but
   * nothing painted it and the host only ever sent the literal 0 it was hard-coded to.
   *
   * Presentation only — the labels, hints and hover sentences all live in `useBoard.COUNT_GROUPS`
   * so a test can walk them one by one.
   */
  defineProps<{ counts: BoardCounts }>();

  /**
   * A tile with no number. USER REPORT, 2026-09-17: the board read 0 ready / 0 being worked /
   * 0 questions over a tracker holding 46 open tasks, because a failed read arrived as zeros and
   * zero is a claim. An unread count prints an em dash and says why instead.
   */
  const UNREAD_TITLE =
    'Not read — the tracker in this folder did not answer for this snapshot, so this number is ' +
    'unknown. It is NOT zero. The header pill shows the connection, and the board fills in again ' +
    'on the next read.';

  const uiFn = tv({
    slots: {
      panel: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-3',
      group: 'space-y-2',
      groupTitle: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
      grid: 'grid grid-cols-2 lg:grid-cols-4 gap-2',
      card: 'rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-3 py-2 min-w-0',
      value: 'text-xl font-semibold tabular-nums leading-none',
      label: 'text-[12px] font-medium text-zinc-200 mt-1',
      hint: 'text-[11px] text-zinc-500',
    },
    variants: {
      tone: {
        open: { value: 'text-amber-300' },
        active: { value: 'text-sky-300' },
        done: { value: 'text-emerald-300' },
        question: { value: 'text-violet-300' },
        neutral: { value: 'text-zinc-300' },
      },
      zero: {
        // A zero is real information ("nothing is waiting"), but it must not shout as loudly as a
        // number that needs acting on.
        true: { value: 'text-zinc-600' },
        false: {},
      },
    },
    defaultVariants: { tone: 'neutral', zero: false },
  });

  const ui = uiFn();
</script>

<template>
  <section
    :class="ui.panel()"
    aria-label="What is in this folder's tracker right now"
  >
    <div
      v-for="group in COUNT_GROUPS"
      :key="group.key"
      :class="ui.group()"
    >
      <h2
        :class="ui.groupTitle()"
        :title="group.title"
      >
        {{ group.label }}
      </h2>
      <div :class="ui.grid()">
        <div
          v-for="item in group.items"
          :key="item.key"
          :class="ui.card()"
          :title="counts[item.key] === null ? UNREAD_TITLE : item.title"
          :aria-label="`${item.label}: ${counts[item.key] ?? 'not read'} — ${counts[item.key] === null ? UNREAD_TITLE : item.title}`"
        >
          <div
            :class="
              ui.value({
                tone: item.tone,
                zero: counts[item.key] === null || counts[item.key] === 0,
              })
            "
          >
            {{ counts[item.key] ?? '—' }}
          </div>
          <div :class="ui.label()">{{ item.label }}</div>
          <div :class="ui.hint()">{{ item.hint }}</div>
        </div>
      </div>
    </div>
  </section>
</template>
