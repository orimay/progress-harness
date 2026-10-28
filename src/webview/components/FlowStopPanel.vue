<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardAgent } from '../../shared/protocol.ts';
  import { type FlowNodeData, taskFacts } from '../flow-graph';
  import { HEADING, SURFACE } from '../hierarchy';
  import { openTab, openTask } from '../nav';
  import { STATUS_BORDER, STATUS_TEXT } from '../status-palette';

  /**
   * WHAT IS STANDING AT ONE STOP ON THE FLOW TAB, task by task.
   *
   * One panel, two places: floating beside the stop while the pointer is on it (`floating`), and
   * pinned beside the graph once the stop is clicked. Both are the same list so hovering and
   * pinning never disagree about what a stop holds.
   */
  const props = defineProps<{ data: FlowNodeData; agents: readonly BoardAgent[]; floating?: boolean }>();

  const uiFn = tv({
    slots: {
      // `space-y-0`: this list sets its own gaps per child, and the panel token's rhythm would
      // double them. The token is still what draws it, so the middle rung lives in ONE place.
      root: `${SURFACE.panel} space-y-0 overflow-y-auto`,
      head: 'flex items-baseline justify-between gap-2',
      title: HEADING.panel,
      count: 'text-sm font-semibold tabular-nums',
      hint: 'text-[11px] text-zinc-400 mt-1',
      list: 'mt-2 space-y-1.5',
      // The stop's accent down the left edge ties each row to the card it came from.
      item: 'border-l-2 pl-2 py-0.5',
      taskBtn:
        'w-full text-left text-[12px] font-medium text-zinc-200 hover:text-white hover:bg-zinc-800 rounded px-1 -mx-1 line-clamp-2',
      ask: 'text-[11px] text-zinc-450 line-clamp-2 mt-0.5',
      fact: 'text-[11px] text-zinc-400 leading-tight mt-0.5',
      doneWhen: 'text-[11px] text-zinc-450 line-clamp-2 mt-0.5',
      doneLabel: 'text-zinc-400',
      action:
        'mt-3 rounded-lg border border-zinc-800/70 bg-zinc-950/80 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800',
      foot: 'text-[10px] text-zinc-450 mt-2',
    },
    variants: {
      // A floating panel sits OVER the graph, so the wash the pinned one is drawn with would let the
      // arrows show through it: the same token, filled solid and lifted, and edged in its stop's hue.
      // Placed and capped in height by `.flow-hover-card` (`style.css`); it scrolls past the cap.
      floating: {
        true: { root: 'flow-hover-card bg-zinc-900 shadow-lg shadow-black/40 w-72' },
        false: { root: 'w-full lg:w-64 shrink-0 max-h-48 lg:max-h-none' },
      },
    },
  });
  const ui = uiFn();
  const tone = () => props.data.stop.tone;
</script>

<template>
  <aside
    :class="ui.root({ floating, class: floating ? STATUS_BORDER[tone()] : '' })"
    :aria-label="`${data.stop.label}: what is standing here`"
  >
    <!-- Floating, the card sits beside the stop that already shows its name and count. -->
    <div
      v-if="!floating"
      :class="ui.head()"
    >
      <h2 :class="ui.title()">{{ data.stop.label }}</h2>
      <span :class="[ui.count(), STATUS_TEXT[tone()]]">{{ data.count ?? '—' }}</span>
    </div>
    <p :class="ui.hint()">{{ data.stop.title }}</p>

    <!-- Messages never reach this side of the bridge, so a stop that holds them says so
         rather than showing an empty list, which would read as "there are none". -->
    <p
      v-if="data.stop.holds === 'messages'"
      :class="ui.hint()"
    >
      These are messages, not tasks — there is nothing to open until triage has filed them.
    </p>
    <template v-else>
      <p
        v-if="data.tasks.length === 0"
        :class="ui.hint()"
      >
        {{
          data.count === null
            ? 'Not read — the tracker did not answer for this snapshot.'
            : 'No tasks from this board are standing here.'
        }}
      </p>
      <ul
        v-else
        :class="ui.list()"
      >
        <li
          v-for="t in data.tasks"
          :key="t.id"
          :class="[ui.item(), STATUS_BORDER[tone()]]"
        >
          <button
            type="button"
            :class="ui.taskBtn()"
            :title="`Open ${t.id} on the Tasks tab`"
            @click="openTask(t.id)"
          >
            {{ t.summary || t.ask }}
          </button>
          <p
            v-if="t.summary"
            :class="ui.ask()"
          >
            {{ t.ask }}
          </p>
          <p
            v-for="f in taskFacts(t, agents)"
            :key="f"
            :class="ui.fact()"
          >
            {{ f }}
          </p>
          <p
            v-if="t.verify"
            :class="ui.doneWhen()"
          >
            <span :class="ui.doneLabel()">Done when:</span> {{ t.verify }}
          </p>
        </li>
      </ul>
    </template>

    <button
      v-if="data.stop.key === 'parked'"
      type="button"
      :class="ui.action()"
      title="Answer the questions holding these tasks still."
      @click="openTab('questions')"
    >
      Answer the questions →
    </button>
    <p
      v-if="floating"
      :class="ui.foot()"
    >
      Click the stop to keep this open.
    </p>
  </aside>
</template>
