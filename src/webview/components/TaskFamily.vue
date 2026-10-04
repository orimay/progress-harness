<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardTask } from '../../shared/protocol';
  import type { TaskFamily as Family } from '../task-order';

  /**
   * ONE ROW AND ITS SUBTASKS, EACH LEVEL ON ITS OWN RAIL.
   *
   * USER REPORT, 2026-10-04: "subtask of a subtask is not under subtask's line. Each level must be
   * visible". The subtasks sit on a rail ABOVE the row they lead into (the router serves children
   * first), and a subtask with subtasks of its own draws its rail inside this one — so the eye can
   * follow every level down to the row that closes it. The row itself is the caller's `row` slot,
   * which keeps the TaskRow wiring in one place.
   */
  defineProps<{ family: Family }>();
  defineSlots<{ row(props: { task: BoardTask }): unknown }>();

  const ui = tv({
    slots: {
      // 4px between a task and its subtasks: a family reads as one block without a border.
      family: 'space-y-1',
      // The rail is the relation drawn: indented above the parent it leads into and joined by one
      // continuous line. Nested, it steps in with each level, so no depth cap is needed to tell
      // levels apart — and a 360px sidebar loses only 22px per level.
      rail: 'ml-3 pl-2.5 border-l-2 border-zinc-700 space-y-1',
    },
  })();
</script>

<template>
  <!-- A row whose own parent was served apart from it still sits at its true level: one empty rail
       per missing step, so it never reads as a sibling of the rows beside it. -->
  <div
    v-if="family.depth > 1"
    :class="ui.rail()"
  >
    <TaskFamily :family="{ ...family, depth: family.depth - 1 }">
      <template #row="{ task }"><slot name="row" :task="task" /></template>
    </TaskFamily>
  </div>
  <div
    v-else
    :class="ui.family()"
  >
    <div
      v-if="family.children.length > 0"
      role="group"
      :aria-label="`Subtasks of ${family.root.summary ?? family.root.ask}`"
      :class="ui.rail()"
    >
      <TaskFamily
        v-for="c in family.children"
        :key="c.root.id"
        :family="c"
      >
        <template #row="{ task }"><slot name="row" :task="task" /></template>
      </TaskFamily>
    </div>
    <slot
      name="row"
      :task="family.root"
    />
  </div>
</template>
