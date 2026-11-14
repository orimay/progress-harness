<script setup lang="ts">
  import { Background } from '@vue-flow/background';
  import { Handle, type NodeMouseEvent, Position, useVueFlow, VueFlow } from '@vue-flow/core';
  import '@vue-flow/core/dist/style.css';
  import { tv } from 'tailwind-variants';
  import { STATUS_BORDER, STATUS_TEXT } from '../status-palette';
  import { PROSE_MEASURE } from '../hierarchy';
  import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import {
    flowEdges,
    type FlowLayout,
    type FlowNodeData,
    flowNodes,
    flowRemaining,
    flowMessages,
    flowSummary,
    layoutFor,
  } from '../flow-graph';
  import { hoverIntent } from '../flow-hover';
  import FlowStopPanel from './FlowStopPanel.vue';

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
  //
  // `embedded`: mounted on the Board in place of the old count tiles (USER, 2026-10-02: "Flow
  // could move there and replace that section? Takes the same space"). There the graph shares the
  // tab with `Right now` and the feed, so it does not claim the rest of the window — it takes the
  // canvas the pipeline needs at a readable size and no more.
  const props = defineProps<{
    snapshot: BoardSnapshot;
    send?: (i: WebviewIntent) => void;
    embedded?: boolean;
  }>();

  /**
   * The shape the panel can hold READABLY — card width, how many columns, how much room the dashed
   * way back needs, and the smallest canvas that shape can be drawn in without shrinking the words
   * on the cards. Re-derived from the frame box below, so the graph is drawn to fit the space it is
   * in rather than zoomed down inside it. The default is a plausible editor panel, replaced by the
   * real measurement on the observer's first callback.
   */
  const layout = ref<FlowLayout>(layoutFor({ height: 700, width: 900 }));

  const nodes = computed(() => flowNodes(props.snapshot, layout.value));
  /**
   * PARALLEL LANES LIVE INSIDE "BEING WORKED ON" (USER, 2026-11-14): one chip per open lane (its
   * task, or idle) and the weaver chip they land through. Null when parallel is off.
   */
  const parallel = computed(() => {
    const p = props.snapshot.lane?.parallel;
    if (!p?.on) return null;
    // A worker taken over from the previous window is not in the supervisor's own `taskLanes`
    // (USER, 2026-11-14: "1 being worked on" over three idle chips), so live task workers count too.
    const busy = [...p.taskLanes];
    for (const a of props.snapshot.agents ?? []) {
      if (a.role === 'task' && a.alive && a.taskId && !busy.some(l => l.taskId === a.taskId)) {
        busy.push({ taskId: a.taskId, ...(a.taskSummary && { summary: a.taskSummary }) });
      }
    }
    const slots = Math.max(p.lanes ?? 0, busy.length, 1);
    return {
      busy: busy.length,
      lanes: Array.from({ length: slots }, (_, i) => ({ slot: i + 1, ...busy[i] })),
      weave: p.weave,
    };
  });
  const checking = computed(
    () => (props.snapshot.agents ?? []).filter(a => a.role === 'validate' && a.alive && a.taskId).length,
  );
  const edges = computed(() => flowEdges(props.snapshot, layout.value));
  const summary = computed(() => flowSummary({ ...props.snapshot.counts, remaining: remaining.value }));
  const messages = computed(() => flowMessages(props.snapshot.counts));
  const remaining = computed(() => flowRemaining(props.snapshot.counts, props.snapshot.tasks ?? []));

  /** The stop the reader is looking INTO. Null = the graph alone, which is the resting state. */
  const selected = ref<null | string>(null);
  const dataById = computed(() => new Map(nodes.value.map(n => [n.id, n.data])));
  const dataOf = (id: string) => dataById.value.get(id)!;
  const openStop = computed(() => nodes.value.find(n => n.id === selected.value)?.data ?? null);
  const onNodeClick = ({ node }: NodeMouseEvent) => {
    selected.value = selected.value === node.id ? null : node.id;
  };

  /**
   * THE STOP UNDER THE POINTER, and where its card floats. The card is the pinned panel's list
   * brought to the stop, so a reader who pauses on a stop sees what is standing there without
   * clicking — and it waits out the trip from the stop to itself (`hoverIntent`), so its task links
   * can be clicked.
   *
   * Teleported to `body`: the canvas clips its overflow, and a card inside it was cut off at the
   * edge exactly where the pipeline ends. CSS places it (`.flow-hover-card`), anchored to a fixed
   * box laid over the stop's on-screen rect — not to the stop itself, which sits inside Vue Flow's
   * scaled viewport, and measured in Chrome the card then missed the stop's visual box.
   */
  const hovered = ref<null | { id: string; rect: DOMRect }>(null);
  const hover = hoverIntent<{ id: string; rect: DOMRect }>(v => (hovered.value = v));
  // The pinned panel already shows the pinned stop; a second copy floating beside it says nothing.
  const hoverStop = computed(() => {
    const h = hovered.value;
    if (!h || h.id === selected.value) return null;
    const lane = laneHover(h.id);
    if (lane) return { data: lane, rect: h.rect };
    const data = nodes.value.find(n => n.id === h.id)?.data;
    return data ? { data, rect: h.rect } : null;
  });
  /** A lane chip's hover: the "Being worked on" panel narrowed to that lane's task(s). */
  const sameTask = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
  const laneHover = (id: string): FlowNodeData | null => {
    const m = /^lane:(\d+|weave)$/.exec(id);
    const p = parallel.value;
    const data = nodes.value.find(n => n.id === 'active')?.data;
    if (!m || !p || !data) return null;
    const ids =
      m[1] === 'weave'
        ? [p.weave.current?.taskId, ...p.weave.queue].filter((x): x is string => !!x)
        : [p.lanes[Number(m[1]) - 1]?.taskId].filter((x): x is string => !!x);
    const label = m[1] === 'weave' ? 'Weave lane' : `Task lane ${m[1]}`;
    return {
      ...data,
      stop: { ...data.stop, label },
      tasks: (props.snapshot.tasks ?? []).filter(t => ids.some(i => sameTask(t.id, i))),
    };
  };
  const onLaneEnter = (key: number | string, e: MouseEvent) => {
    e.stopPropagation();
    hover.enter({ id: `lane:${key}`, rect: (e.currentTarget as HTMLElement).getBoundingClientRect() });
  };
  // Back onto the card the chip sits in: its own hover, anchored to the card.
  const onLaneLeave = (id: string, e: MouseEvent) => {
    const card = (e.currentTarget as HTMLElement).closest('[data-stop-card]');
    if (card && card.matches(':hover')) hover.enter({ id, rect: card.getBoundingClientRect() });
    else hover.leave();
  };
  const onCardEnter = (id: string, e: MouseEvent) => {
    hover.enter({ id, rect: (e.currentTarget as HTMLElement).getBoundingClientRect() });
  };
  const anchorStyle = (r: DOMRect) => ({
    left: `${r.left}px`,
    top: `${r.top}px`,
    width: `${r.width}px`,
    height: `${r.height}px`,
  });
  // Placed in window coordinates, so anything that moves the stop out from under it closes it.
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && hover.close();
  onMounted(() => {
    window.addEventListener('scroll', hover.close, true);
    window.addEventListener('keydown', onKey);
  });
  onBeforeUnmount(() => {
    hover.dispose();
    window.removeEventListener('scroll', hover.close, true);
    window.removeEventListener('keydown', onKey);
  });

  // THE WHOLE PIPELINE STAYS IN VIEW, AT A SIZE THE READER CAN READ. Opening the panel beside the
  // graph takes a quarter of the room away, and a graph that was exactly fitted is then cut off
  // at the right — the END of the pipeline, which is the part a reader is most likely to be looking
  // for. The same happens when the window is resized, or when this webview is the narrow
  // activity-bar view. So both the SHAPE and the refit hang off the frame's own size rather than
  // off the click: one observer covers every cause.
  //
  // The FRAME is what is measured, not the canvas: the canvas is `layout.minCanvas*` big whenever
  // the frame cannot hold the graph at `READABLE_ZOOM`, so measuring it would feed the answer back
  // into the question. The frame is the room the panel actually has, which is the honest input.
  const { fitView } = useVueFlow();
  const frame = ref<HTMLElement | null>(null);
  let observer: null | ResizeObserver = null;
  onMounted(() => {
    if (!frame.value || typeof ResizeObserver === 'undefined') return;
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
    observer.observe(frame.value);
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
   *
   * A FLOOR, not a height: this is the LEAST room the graph gets, and the canvas inside takes more
   * when the panel is too small to hold the pipeline at a readable size (`layout.minCanvasHeight`).
   * The tab then scrolls, which is the trade this tab makes on purpose — a diagram you scroll is
   * usable and a diagram drawn at 4px text is not.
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
  onMounted(() => {
    void nextTick(measureBody);
    window.addEventListener('resize', measureBody);
  });
  // The shell keeps this tab alive while another is open, and a resize then measured it detached.
  onActivated(() => void nextTick(measureBody));
  onBeforeUnmount(() => window.removeEventListener('resize', measureBody));

  // With lanes on, "Being worked on" counts the tasks running in parallel, not the tracker's checkouts.
  const countText = (data: FlowNodeData) => {
    if (data.stop.key === 'active' && parallel.value) return String(Math.max(parallel.value.busy, data.count ?? 0));
    return data.count === null ? '—' : String(data.count);
  };
  const nodeTitle = (data: FlowNodeData) =>
    data.count === null ? NOT_READ_TITLE : data.stop.title;

  const uiFn = tv({
    slots: {
      wrap: 'flex flex-col gap-2',
      summaryRow: 'flex items-baseline justify-between gap-3 flex-wrap px-1',
      total: 'flex items-baseline gap-1.5',
      totalValue: 'text-xl font-semibold tabular-nums leading-none text-zinc-100',
      totalLabel: 'text-[12px] font-medium text-zinc-200',
      summary: 'text-[12px] text-zinc-400',
      // A measured height rather than `h-full`: the shell's <main> is a normal flowing column with
      // no height of its own, and a graph canvas with no height renders as nothing. Stacks on a
      // narrow panel — this same webview is also the activity-bar view.
      //
      // The floor under that height is an inline style, measured — see `measureBody`. It is a
      // `min-height`, so the frame inside can push this box taller than the window when the
      // pipeline needs more room than the panel has. Everything else is here.
      body: 'flex flex-col lg:flex-row gap-2',
      // THE ROOM THE PANEL HAS, which is not always the room the graph needs. A flex row so the
      // canvas inside is stretched to its full height, and `overflow-x-auto` so a side panel too
      // narrow for two readable columns scrolls THE DIAGRAM sideways rather than shrinking it —
      // and rather than dragging the sticky header off with it, which is what a page-level
      // sideways scroll would do. Height is not scrolled here: the frame grows to
      // `layout.minCanvasHeight` and the tab scrolls, so there is no scrollbar inside a scrollbar.
      frame: 'flex-1 min-w-0 flex overflow-x-auto',
      // Barely any padding on the CANVAS. The gutter the dashed way back needs is asked for in
      // `fitView`'s own per-side pixels (`FlowLayout.fitPadding`), where it is charged to the one
      // side that needs it; padding here is charged to all four and to the fit as well. What is
      // left is the hairline that keeps the background pattern off the rounded border.
      canvas:
        'flex-1 rounded-xl border border-zinc-800/70 bg-zinc-950/40 overflow-hidden relative p-px',
      card: 'rounded-lg border bg-zinc-900/80 px-3 py-2 overflow-hidden text-left cursor-pointer transition-colors',
      value: 'text-xl font-semibold tabular-nums leading-none',
      label: 'text-[12px] font-medium text-zinc-200 mt-1 leading-tight truncate',
      hint: 'text-[11px] text-zinc-400 leading-tight truncate',
      also: `text-[11px] ${STATUS_TEXT.question} mt-1 truncate`,
      workers: `text-[10px] ${STATUS_TEXT.active} mt-1 truncate`,
      legend: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
    },
    variants: {
      tone: {
        open: { card: STATUS_BORDER.open, value: STATUS_TEXT.open },
        active: { card: STATUS_BORDER.active, value: STATUS_TEXT.active },
        blocked: { card: STATUS_BORDER.blocked, value: STATUS_TEXT.blocked },
        question: { card: STATUS_BORDER.question, value: STATUS_TEXT.question },
        done: { card: STATUS_BORDER.done, value: STATUS_TEXT.done },
        neutral: { card: STATUS_BORDER.neutral, value: STATUS_TEXT.neutral },
      },
      /**
       * A zero is real information, but it must not shout as loudly as a number that needs acting
       * on.
       *
       * THE WHOLE STOP STEPS BACK, not just the digit. Dimming the number alone left an empty stop
       * carrying the same accent border, the same fill and the same white label as a stop holding
       * twelve tasks, so a seven-node graph had seven equal focal points and the eye had nothing to
       * land on. Emptied of its accent it recedes, and where the work actually IS stands out.
       * Declared after `tone` so it wins the border.
       */
      zero: {
        true: { value: 'text-zinc-450', card: 'border-zinc-800/60 bg-zinc-900/40', label: 'text-zinc-400' },
        false: {},
      },
      /**
       * A worker is running at this stop — the one place on the graph where something is happening
       * now. Lit whatever the count says: a triage worker adding your context to a task holds no
       * message, and the stop read 0 and stepped back while it ran (`FlowNodeData.live`).
       */
      live: {
        true: {
          // Green, the `active` hue: a worker at a stop is the same fact as an active task.
          card: 'border-emerald-400 bg-emerald-950/50 shadow-[0_0_0_1px_rgb(52_211_153/0.5),0_0_16px_rgb(52_211_153/0.35)]',
          label: 'text-emerald-100',
        },
        false: {},
      },
      picked: { true: { card: 'ring-1 ring-sky-400/70' }, false: {} },
    },
    defaultVariants: { tone: 'neutral', zero: false, live: false, picked: false },
  });
  const ui = uiFn();
</script>

<template>
  <div :class="ui.wrap()">
    <!-- Above the canvas, not floating on it: a hint pinned inside the graph sat on top of the
         stops the moment the panel was short enough, which is most of the time in the sidebar. -->
    <div :class="ui.summaryRow()">
      <p
        :class="ui.total()"
        :title="
          boardReady
            ? 'Every task in this folder that is neither done nor archived. The stops below are a breakdown of this one number.'
            : NOT_READ_TITLE
        "
      >
        <span :class="ui.totalValue()">{{ remaining === null ? '—' : remaining }}</span>
        <span :class="ui.totalLabel()">not finished</span>
        <span v-if="summary" :class="ui.summary()">· {{ summary }}</span>
      </p>
      <p
        :class="ui.legend()"
        title="Messages you sent whose tasks are filed but not all judged done, and the ones judged fulfilled since this window opened."
      >
        {{ messages }}
      </p>
      <p :class="ui.legend()">
        Hover a stop to see what is standing there, click to keep it open · dashed arrows are the
        ways back
      </p>
    </div>

    <div
      ref="body"
      :class="ui.body()"
      :style="embedded ? undefined : { minHeight: bodyHeight }"
    >
      <div
        ref="frame"
        :class="ui.frame()"
        :style="{ minHeight: `${layout.minCanvasHeight}px` }"
      >
        <div
          :class="ui.canvas()"
          :style="{ minWidth: `${layout.minCanvasWidth}px` }"
        >
          <VueFlow
            :nodes="nodes"
            :edges="edges"
            :nodes-draggable="false"
            :nodes-connectable="false"
            :edges-updatable="false"
            :zoom-on-scroll="false"
            :zoom-on-pinch="false"
            :zoom-on-double-click="false"
            :pan-on-drag="false"
            :min-zoom="0.2"
            :max-zoom="1.6"
            fit-view-on-init
            class="h-full w-full"
            @node-click="onNodeClick"
            @move-start="hover.close"
          >
            <!-- The card reads its data from `nodes` by id, not from the slot's `data`: Vue Flow
                 skips a `:nodes` change that lands while it is syncing its own store, and the
                 cards then kept the old counts until a reload (user, 2026-11-03). -->
            <template #node-stop="{ id }">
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
              <template
                v-for="data in [dataOf(id)]"
                :key="id"
              >
              <div
                :class="
                  ui.card({
                    tone: data.stop.tone,
                    zero: data.quiet,
                    live: data.live,
                    picked: selected === id,
                  })
                "
                :style="{ width: `${layout.width}px`, maxHeight: `${layout.height}px` }"
data-stop-card
                                @mouseenter="onCardEnter(id, $event)"
                @mouseleave="hover.leave"
                :title="nodeTitle(data)"
                :aria-label="
                  !boardReady
                    ? `${data.stop.label}: not read yet`
                    : `${data.stop.label}: ${data.count ?? 'not read'}${data.live ? ', a worker is running here' : ''} — ${nodeTitle(data)}`
                "
              >
                <div
                  :class="
                    ui.value({
                      tone: data.stop.tone,
                      zero: data.count === null || data.count === 0,
                    })
                  "
                >
                  {{ countText(data) }}
                </div>
                <div :class="ui.label({ zero: data.quiet, live: data.live })">
                  {{ data.stop.label }}
                </div>
                <template v-if="id === 'active' && parallel">
                  <div class="mt-1 flex gap-1">
                    <div
                      v-for="l in parallel.lanes"
                      :key="l.slot"
                      class="min-w-0 flex-1 truncate rounded border px-1 text-[10px] leading-4"
                      :class="l.taskId ? 'border-sky-600 text-zinc-200' : 'border-zinc-700 text-zinc-400'"
                      :aria-label="`Task lane ${l.slot}: ${l.taskId ?? 'idle'}`"
                      @mouseenter="onLaneEnter(l.slot, $event)"
                      @mouseleave="onLaneLeave(id, $event)"
                    >
                      {{ l.summary ?? l.taskId ?? 'idle' }}
                    </div>
                  </div>
                  <div
                    class="mt-1 truncate rounded border border-violet-600 px-1 text-[10px] leading-4 text-zinc-200"
                    :aria-label="`Weave lane: ${parallel.weave.current?.taskId ?? 'idle'}; queue ${parallel.weave.queue.length ? parallel.weave.queue.join(', ') : 'empty'}`"
                    @mouseenter="onLaneEnter('weave', $event)"
                    @mouseleave="onLaneLeave(id, $event)"
                  >
                    ⤵ weaver: {{ parallel.weave.current ? parallel.weave.current.taskId : 'idle' }}<span
                      v-if="parallel.weave.queue.length"
                      class="text-zinc-400"
                    > · {{ parallel.weave.queue.length }} queued</span>
                  </div>
                </template>
                <div
                  v-else
                  :class="ui.hint()"
                >
                  {{ data.stop.hint }}
                </div>
                <!-- ONE VALIDATOR, SEVERAL ROWS (USER, 2026-11-14): the count is every task waiting on a
                     check; only the ones a live validator holds are being checked right now. -->
                <div
                  v-if="id === 'validating' && (data.count ?? 0) > 0"
                  :class="ui.also()"
                  data-checking-split
                >
                  {{ checking }} checking now · {{ Math.max(0, (data.count ?? 0) - checking) }} waiting
                </div>
                <div
                  v-if="data.also"
                  :class="ui.also()"
                >
                  {{ data.also }}
                </div>
                <div
                  v-if="data.workers > 0 && !(id === 'active' && parallel)"
                  :class="ui.workers()"
                  title="Workers standing at this stop right now."
                >
                  ● {{ data.workers }} worker{{ data.workers === 1 ? '' : 's' }} here
                </div>
              </div>
              </template>
            </template>
            <Background
              :gap="22"
              pattern-color="#3f3f46"
            />
          </VueFlow>
        </div>
      </div>

      <FlowStopPanel
        v-if="openStop"
        :data="openStop"
        :agents="snapshot.agents ?? []"
      />
    </div>

    <Teleport to="body">
      <template v-if="hoverStop">
        <div
          class="flow-hover-anchor"
          :style="anchorStyle(hoverStop.rect)"
        />
        <FlowStopPanel
          :data="hoverStop.data"
          :agents="snapshot.agents ?? []"
          floating
          class="z-50"
          @mouseenter="hover.keep"
          @mouseleave="hover.leave"
        />
      </template>
    </Teleport>
  </div>
</template>
