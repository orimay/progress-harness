<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { STATUS_TEXT } from '../status-palette';
  import { HEADING, SURFACE } from '../hierarchy';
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

  /** The task split (`work`) is painted by the Flow graph above this on the Board, so only the
   *  queues that are not tasks are tiles here. */
  const groups = COUNT_GROUPS.filter(g => g.key !== 'work');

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
      panel: `${SURFACE.panel} space-y-5`,
      // 20px between the two groups against 8px inside one: a group has to read as a group
      // before its tiles can be read against each other (proximity).
      group: 'space-y-2',
      groupTitle: HEADING.group,
      grid: 'grid grid-cols-2 lg:grid-cols-4 gap-2',
      card: 'rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-3 py-2 min-w-0',
      value: 'text-xl font-semibold tabular-nums leading-none',
      // Where the number will be, while this folder is still being read (first load, or a folder
      // switch the host has not painted yet): no number at all, so no wrong one.
      loading: 'h-5 w-8 rounded bg-zinc-800 animate-pulse motion-reduce:animate-none',
      label: 'text-[12px] font-medium text-zinc-200 mt-1',
      hint: 'text-[11px] text-zinc-400',
    },
    variants: {
      tone: {
        open: { value: STATUS_TEXT.open },
        active: { value: STATUS_TEXT.active },
        blocked: { value: STATUS_TEXT.blocked },
        question: { value: STATUS_TEXT.question },
        done: { value: STATUS_TEXT.done },
        neutral: { value: STATUS_TEXT.neutral },
      },
      zero: {
        // A zero is real information ("nothing is waiting"), but it must not shout as loudly as a
        // number that needs acting on — and the TILE steps back with its number, or a grid where
        // three of seven counts are zero still reads as seven things demanding attention.
        true: { value: 'text-zinc-450', card: 'border-zinc-800/40 bg-zinc-950/20', label: 'text-zinc-400' },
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
    :aria-busy="!boardReady"
  >
    <div
      v-for="group in groups"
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
          :class="ui.card({ zero: counts[item.key] === null || counts[item.key] === 0 })"
          :title="!boardReady ? NOT_READ_TITLE : counts[item.key] === null ? UNREAD_TITLE : item.title"
          :aria-label="
            !boardReady
              ? `${item.label}: not read yet`
              : `${item.label}: ${counts[item.key] ?? 'not read'} — ${counts[item.key] === null ? UNREAD_TITLE : item.title}`
          "
        >
          <div
            v-if="!boardReady"
            :class="ui.loading()"
            aria-hidden="true"
          />
          <div
            v-else
            :class="
              ui.value({
                tone: item.tone,
                zero: counts[item.key] === null || counts[item.key] === 0,
              })
            "
          >
            {{ counts[item.key] ?? '—' }}
          </div>
          <div :class="ui.label({ zero: counts[item.key] === null || counts[item.key] === 0 })">
            {{ item.label }}
          </div>
          <div :class="ui.hint()">{{ item.hint }}</div>
        </div>
      </div>
    </div>
  </section>
</template>
