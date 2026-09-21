<script setup lang="ts">
  import { Background } from '@vue-flow/background';
  import { Handle, type NodeMouseEvent, Position, useVueFlow, VueFlow } from '@vue-flow/core';
  import '@vue-flow/core/dist/style.css';
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import {
    flowEdges,
    type FlowLayout,
    type FlowNodeData,
    flowNodes,
    flowSummary,
    layoutFor,
  } from '../flow-graph';
  import { openTab, openTask } from '../nav';

  /**
   * THE SAME BOARD, READ AS A PATH INSTEAD OF A PILE.
   *
   * The Board tab answers "how many of each?"; this one answers "where is the work stuck, and what
   * moves it on?" — the question a grid of tiles structurally cannot, because the arrows between
   * those numbers are the part it throws away. Every stop here is one of the counts the Board
   * already shows, sitting in its place along the pipeline, and every arrow says what carries work
   * across it.
   *
   * Laid out top to bottom: this same webview is also the activity-bar side panel, which is narrow
   * and full height, and a pipeline drawn across it had to be zoomed down to nothing to fit.
   *
   * Presentation only: the stops, the arrows, their positions and every sentence live in
   * `flow-graph.ts`, where they can be asserted without mounting anything.
   */
  // `send` is passed to every tab by the shell; this one writes nothing, and naming the prop is
  // how it stays off the root element as a stray DOM attribute.
  const props = defineProps<{ snapshot: BoardSnapshot; send?: (i: WebviewIntent) => void }>();

  /**
   * The shape the canvas can hold — card width, how many columns, how much room the dashed way back
   * needs. Re-derived from the canvas box below, so the graph is drawn to fit the space it is in
   * rather than zoomed down inside it. The default is a plausible editor panel, replaced by the
   * real measurement on the observer's first callback.
   */
  const layout = ref<FlowLayout>(layoutFor({ height: 700, width: 900 }));

  const nodes = computed(() => flowNodes(props.snapshot, layout.value));
  const edges = computed(() => flowEdges(props.snapshot, layout.value));
  const summary = computed(() => flowSummary(props.snapshot.counts));

  /** The stop the reader is looking INTO. Null = the graph alone, which is the resting state. */
  const selected = ref<null | string>(null);
  const openStop = computed(() => nodes.value.find(n => n.id === selected.value)?.data ?? null);
  const onNodeClick = ({ node }: NodeMouseEvent) => {
    selected.value = selected.value === node.id ? null : node.id;
  };

  // THE WHOLE PIPELINE STAYS IN VIEW, AT THE SIZE THE CANVAS CAN HOLD. Opening the panel beside the
  // graph takes a quarter of the canvas away, and a graph that was exactly fitted is then cut off
  // at the right — the END of the pipeline, which is the part a reader is most likely to be looking
  // for. The same happens when the window is resized, or when this webview is the narrow
  // activity-bar view. So both the SHAPE and the refit hang off the canvas's own size rather than
  // off the click: one observer covers every cause.
  const { fitView } = useVueFlow();
  const canvas = ref<HTMLElement | null>(null);
  let observer: null | ResizeObserver = null;
  onMounted(() => {
    if (!canvas.value || typeof ResizeObserver === 'undefined') return;
    observer = new ResizeObserver(([entry]) => {
      // `contentRect`, not the element's own box: it is the space INSIDE the frame's padding, which
      // is what Vue Flow actually gets to draw in.
      const box = entry?.contentRect;
      if (!box || box.width < 1 || box.height < 1) return;
      layout.value = layoutFor(box);
      // Refit with that shape's own gutter: `fitView` fits the NODES, and the dashed way back is
      // the one thing drawn outside them. Per-side PIXELS rather than one fraction, so the ~60px
      // the way back's label needs on the left is not also charged to the other three sides.
      //
      // A FRAME LATER, not just a tick. `nextTick` gets the new card width into the DOM, but Vue
      // Flow measures every node with a ResizeObserver of its own and fits the box it last
      // MEASURED — so fitting inside the tick fits the previous width, picks a zoom too big for
      // the real graph, and pushes the right-hand column off the edge of the canvas. Measured: the
      // "Waiting on you" card was cut in half by exactly that.
      void nextTick(() =>
        requestAnimationFrame(() => fitView({ duration: 200, padding: layout.value.fitPadding })),
      );
    });
    observer.observe(canvas.value);
  });
  onBeforeUnmount(() => observer?.disconnect());

  /**
   * THE GRAPH TAKES THE REST OF THE WINDOW — measured, not `100vh` minus a constant.
   *
   * The fit is limited by the HEIGHT on any canvas wide enough to read, so every pixel here is a
   * bigger, more legible graph, and the only honest source for "the rest" is where this element
   * actually starts. A constant cannot be right: the shell above is a sticky bar whose height
   * changes on its own as the status pills and the tab strip wrap, which is most of the time in the
   * activity-bar view — measured at 360px wide it is 243px tall, not the 170px an editor panel
   * shows, and the difference hung the canvas below the fold with a scrollbar to reach it.
   *
   * `offsetTop` is a LAYOUT position, so it does not move when the page scrolls and this cannot
   * chase its own tail. Only the width the bar wraps at changes it, which is a window resize.
   */
  const SHELL_FOOT = 16;
  const MIN_BODY = 380;
  const body = ref<HTMLElement | null>(null);
  const bodyHeight = ref('60vh');
  const measureBody = () => {
    const el = body.value;
    if (el) {
      bodyHeight.value = `${Math.max(window.innerHeight - el.offsetTop - SHELL_FOOT, MIN_BODY)}px`;
    }
  };
  onMounted(() => void nextTick(measureBody));
  onMounted(() => window.addEventListener('resize', measureBody));
  onBeforeUnmount(() => window.removeEventListener('resize', measureBody));

  const countText = (data: FlowNodeData) => (data.count === null ? '—' : String(data.count));
  const nodeTitle = (data: FlowNodeData) =>
    data.count === null ? NOT_READ_TITLE : data.stop.title;

  const uiFn = tv({
    slots: {
      wrap: 'flex flex-col gap-2',
      summaryRow: 'flex items-baseline justify-between gap-3 flex-wrap px-1',
      summary: 'text-[12px] text-zinc-400',
      // A height in viewport units rather than `h-full`: the shell's <main> is a normal flowing
      // column with no height of its own, and a graph canvas with no height renders as nothing.
      // Stacks on a narrow panel — this same webview is also the activity-bar view.
      //
      // The HEIGHT is an inline style, measured — see `measureBody`. Everything else is here.
      body: 'flex flex-col lg:flex-row gap-2',
      // Barely any padding on the FRAME. The gutter the dashed way back needs is asked for in
      // `fitView`'s own per-side pixels (`FlowLayout.fitPadding`), where it is charged to the one
      // side that needs it; padding here is charged to all four and to the fit as well. What is
      // left is the hairline that keeps the background pattern off the rounded border.
      canvas:
        'flex-1 min-w-0 rounded-xl border border-zinc-800/70 bg-zinc-950/40 overflow-hidden relative p-px',
      card: 'rounded-lg border bg-zinc-900/80 px-3 py-2 text-left cursor-pointer transition-colors',
      value: 'text-xl font-semibold tabular-nums leading-none',
      label: 'text-[12px] font-medium text-zinc-200 mt-1 leading-tight',
      hint: 'text-[11px] text-zinc-500 leading-tight',
      also: 'text-[11px] text-violet-300 mt-1',
      workers: 'text-[10px] text-sky-300 mt-1',
      side: 'w-full lg:w-64 shrink-0 rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 overflow-y-auto max-h-48 lg:max-h-none',
      sideTitle: 'text-xs font-semibold text-zinc-300',
      sideHint: 'text-[11px] text-zinc-500 mt-1',
      taskBtn:
        'w-full text-left text-[12px] text-zinc-300 hover:text-white hover:bg-zinc-800 rounded px-2 py-1 line-clamp-2',
      legend: 'text-[11px] text-zinc-600',
      fit: 'rounded-lg border border-zinc-800/70 bg-zinc-950/80 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800',
    },
    variants: {
      tone: {
        open: { card: 'border-amber-500/40', value: 'text-amber-300' },
        active: { card: 'border-sky-500/40', value: 'text-sky-300' },
        done: { card: 'border-emerald-500/40', value: 'text-emerald-300' },
        question: { card: 'border-violet-500/40', value: 'text-violet-300' },
        neutral: { card: 'border-zinc-700/60', value: 'text-zinc-300' },
      },
      // A zero is real information, but it must not shout as loudly as a number that needs acting
      // on — the same rule the counts grid follows, so the two surfaces read alike.
      zero: { true: { value: 'text-zinc-600' }, false: {} },
      picked: { true: { card: 'ring-1 ring-sky-400/70' }, false: {} },
    },
    defaultVariants: { tone: 'neutral', zero: false, picked: false },
  });
  const ui = uiFn();
</script>

<template>
  <div :class="ui.wrap()">
    <!-- Above the canvas, not floating on it: a hint pinned inside the graph sat on top of the
         stops the moment the panel was short enough, which is most of the time in the sidebar. -->
    <div :class="ui.summaryRow()">
      <p
        :class="ui.summary()"
        :title="
          boardReady
            ? 'Every unfinished task in this folder, and where it is standing.'
            : NOT_READ_TITLE
        "
      >
        {{ summary }}
      </p>
      <p :class="ui.legend()">
        Click a stop to see what is standing there · dashed arrows are the ways back
      </p>
    </div>

    <div
      ref="body"
      :class="ui.body()"
      :style="{ height: bodyHeight }"
    >
      <div
        ref="canvas"
        :class="ui.canvas()"
      >
        <VueFlow
          :nodes="nodes"
          :edges="edges"
          :nodes-draggable="false"
          :nodes-connectable="false"
          :edges-updatable="false"
          :min-zoom="0.2"
          :max-zoom="1.6"
          fit-view-on-init
          class="h-full w-full"
          @node-click="onNodeClick"
        >
          <template #node-stop="{ id, data }">
            <!-- Invisible, one pair per side: an arrow takes the short way round (see
                 `linkHandles`), and a Vue Flow handle is a source or a target, never both. -->
            <Handle
              v-for="h in [
                { id: 'l-t', type: 'target', position: Position.Left },
                { id: 'l-s', type: 'source', position: Position.Left },
                { id: 'r-s', type: 'source', position: Position.Right },
                { id: 'r-t', type: 'target', position: Position.Right },
                { id: 't-s', type: 'source', position: Position.Top },
                { id: 't-t', type: 'target', position: Position.Top },
                { id: 'b-s', type: 'source', position: Position.Bottom },
                { id: 'b-t', type: 'target', position: Position.Bottom },
              ]"
              :key="h.id"
              :id="h.id"
              :type="h.type as 'source' | 'target'"
              :position="h.position"
              :style="{ opacity: 0, pointerEvents: 'none' }"
            />
            <div
              :class="
                ui.card({
                  tone: data.stop.tone,
                  picked: selected === id,
                })
              "
              :style="{ width: `${layout.width}px` }"
              :title="nodeTitle(data)"
              :aria-label="`${data.stop.label}: ${data.count ?? 'not read'} — ${nodeTitle(data)}`"
            >
              <div
                :class="
                  ui.value({ tone: data.stop.tone, zero: data.count === null || data.count === 0 })
                "
              >
                {{ countText(data) }}
              </div>
              <div :class="ui.label()">{{ data.stop.label }}</div>
              <div :class="ui.hint()">{{ data.stop.hint }}</div>
              <div
                v-if="data.also"
                :class="ui.also()"
              >
                {{ data.also }}
              </div>
              <div
                v-if="data.workers > 0"
                :class="ui.workers()"
                title="Workers standing at this stop right now."
              >
                ● {{ data.workers }} worker{{ data.workers === 1 ? '' : 's' }} here
              </div>
            </div>
          </template>

          <Background
            :gap="22"
            pattern-color="#3f3f46"
          />
        </VueFlow>
      </div>

      <aside
        v-if="openStop"
        :class="ui.side()"
      >
        <h2 :class="ui.sideTitle()">{{ openStop.stop.label }}</h2>
        <p :class="ui.sideHint()">{{ openStop.stop.title }}</p>

        <!-- Messages never reach this side of the bridge, so a stop that holds them says so
             rather than showing an empty list, which would read as "there are none". -->
        <p
          v-if="openStop.stop.holds === 'messages'"
          :class="ui.sideHint()"
        >
          These are messages, not tasks — there is nothing to open until triage has filed them.
        </p>
        <template v-else>
          <p
            v-if="openStop.tasks.length === 0"
            :class="ui.sideHint()"
          >
            {{
              openStop.count === null
                ? 'Not read — the tracker did not answer for this snapshot.'
                : 'No tasks from this board are standing here.'
            }}
          </p>
          <div
            v-else
            class="mt-2 space-y-0.5"
          >
            <button
              v-for="t in openStop.tasks"
              :key="t.id"
              type="button"
              :class="ui.taskBtn()"
              :title="`Open ${t.id} on the Tasks tab`"
              @click="openTask(t.id)"
            >
              {{ t.summary || t.ask }}
            </button>
          </div>
        </template>

        <button
          v-if="openStop.stop.key === 'parked'"
          type="button"
          :class="[ui.fit(), 'mt-3']"
          title="Answer the questions holding these tasks still."
          @click="openTab('questions')"
        >
          Answer the questions →
        </button>
      </aside>
    </div>
  </div>
</template>
