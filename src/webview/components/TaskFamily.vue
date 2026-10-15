<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardTask } from '../../shared/protocol';
  import { STATUS_TEXT } from '../status-palette';
  import { branchTone, type TaskFamily as Family } from '../task-order';

  /**
   * ONE ROW AND ITS SUBTASKS, EACH LEVEL ON ITS OWN RAIL.
   *
   * USER REPORT, 2026-10-04: "subtask of a subtask is not under subtask's line. Each level must be
   * visible". The subtasks sit on a rail UNDER the row they belong to, and a subtask with subtasks
   * of its own draws its rail inside this one — so the eye can follow every level down. The row
   * itself is the caller's `row` slot, which keeps the TaskRow wiring in one place.
   *
   * USER REQUEST msg:sanpyhqka2a8umzrkhe9: "there must be a way to hide/show tree branches". A row
   * with subtasks carries a chevron that folds its rail; whether a branch is open is the caller's
   * (`isOpen`, `toggle`), since the default depends on the whole tree and the filter.
   */
  defineProps<{
    family: Family;
    isOpen: (f: Family) => boolean;
    toggle: (f: Family) => void;
  }>();
  defineSlots<{ row(props: { task: BoardTask }): unknown }>();

  const ui = tv({
    slots: {
      // 4px between a task and its subtasks: a family reads as one block without a border.
      family: 'space-y-1',
      head: 'flex items-start gap-1',
      // Same width with or without a button, so rows at one level line up.
      chevron: 'w-3 shrink-0 pt-1.5 text-[10px] text-center text-zinc-450',
      toggle: 'cursor-pointer hover:text-zinc-200',
      row: 'min-w-0 flex-1',
      // The rail is the relation drawn: indented under the parent it belongs to and joined by one
      // continuous line. Nested, it steps in with each level, so no depth cap is needed to tell
      // levels apart — and a 360px sidebar loses only 22px per level.
      rail: 'ml-3 pl-2.5 border-l-2 border-zinc-700 space-y-1',
    },
    variants: {
      // `branchTone`: green while a subtask runs, yellow while blocked ones wait inside, blue while
      // only open ones do.
      tone: {
        active: { chevron: `${STATUS_TEXT.active} font-bold` },
        blocked: { chevron: STATUS_TEXT.blocked },
        open: { chevron: STATUS_TEXT.open },
      },
    },
  })();

  const titleOf = (t: BoardTask): string => t.summary ?? t.ask;
</script>

<template>
  <!-- A row whose own parent is not painted still sits at its true level: one empty rail per
       missing step, so it never reads as a sibling of the rows beside it. -->
  <div
    v-if="family.depth > 1"
    :class="ui.rail()"
  >
    <TaskFamily
      :family="{ ...family, depth: family.depth - 1 }"
      :is-open="isOpen"
      :toggle="toggle"
    >
      <template #row="{ task }"><slot name="row" :task="task" /></template>
    </TaskFamily>
  </div>
  <div
    v-else
    :class="ui.family()"
  >
    <div :class="ui.head()">
      <button
        v-if="family.children.length > 0"
        type="button"
        :class="[ui.chevron({ tone: branchTone(family) }), ui.toggle()]"
        :aria-expanded="isOpen(family)"
        :aria-label="`${isOpen(family) ? 'Collapse' : 'Expand'} ${family.children.length} subtasks of ${titleOf(family.root)}`"
        :title="`${isOpen(family) ? 'Collapse' : 'Expand'} ${family.children.length} subtasks of ${titleOf(family.root)}`"
        @click="toggle(family)"
      >
        {{ isOpen(family) ? '▾' : '▸' }}
      </button>
      <span
        v-else
        :class="ui.chevron()"
        aria-hidden="true"
      />
      <div :class="ui.row()">
        <slot
          name="row"
          :task="family.root"
        />
      </div>
    </div>
    <div
      v-if="family.children.length > 0 && isOpen(family)"
      role="group"
      :aria-label="`Subtasks of ${titleOf(family.root)}`"
      :class="ui.rail()"
    >
      <TaskFamily
        v-for="c in family.children"
        :key="c.root.id"
        :family="c"
        :is-open="isOpen"
        :toggle="toggle"
      >
        <template #row="{ task }"><slot name="row" :task="task" /></template>
      </TaskFamily>
    </div>
  </div>
</template>
