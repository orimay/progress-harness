<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { SURFACE } from '../hierarchy';

  /**
   * PLACEHOLDER ROWS FOR A LIST THAT IS STILL BEING READ.
   *
   * Used where "nothing to show" and "not read yet" would otherwise paint identically — the task
   * list and the activity feed, the two slow parts. It is deliberately NOT a spinner over the whole
   * panel: the rest of the board is usable while these fill in, and one global overlay would take
   * the tracker-root picker (the fix for a board that cannot read) away with it.
   *
   * Announced as busy rather than as content: a screen reader is told the region is loading and is
   * not made to walk empty boxes, and the bars carry no text to read out.
   */
  withDefaults(defineProps<{ count?: number; label?: string }>(), {
    count: 3,
    label: 'Loading',
  });

  const uiFn = tv({
    slots: {
      wrap: 'space-y-2',
      // A row standing in for content that has not arrived: the ordinary rung, tighter inside.
      row: `${SURFACE.panel} space-y-2`,
      // `motion-reduce`: a pulse is a nicety, and for a reader who asked for less motion it is not
      // worth the cost — the shape alone already says "not yet".
      bar: 'h-2.5 rounded bg-zinc-800 animate-pulse motion-reduce:animate-none',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div
    :class="ui.wrap()"
    role="status"
    aria-busy="true"
    :aria-label="label"
  >
    <div
      v-for="i in count"
      :key="i"
      :class="ui.row()"
      aria-hidden="true"
    >
      <div
        :class="ui.bar()"
        style="width: 60%"
      />
      <div
        :class="ui.bar()"
        style="width: 90%"
      />
    </div>
  </div>
</template>
