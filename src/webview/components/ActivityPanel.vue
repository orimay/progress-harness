<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_PILL } from '../status-palette';
  import { computed, onMounted, ref } from 'vue';
  import { autoRevisionEvents, loadAutoRevisions } from '../auto-revisions';
  import SlowCheckRows from './SlowCheckRows.vue';
  import LiveRunRows from './LiveRunRows.vue';
  import type { ActivityEvent, ActivityKind, ActivityLane } from '../../shared/protocol.ts';
  import { boardReady } from '../boot';
  import { renderMarkdown } from '../md';
  import { openTask } from '../nav';
  import {
    ACTIVITY_KIND_COPY,
    activityTime,
    activityTimeTitle,
    EXTERNAL_TITLE,
    taskLinkTitle,
  } from '../useBoard';
  import IdChip from './IdChip.vue';
  import SkeletonRows from './SkeletonRows.vue';

  /**
   * WHAT THE WORKERS HAVE BEEN DOING — the running account, newest first.
   *
   * The board could say a lane was working and which worker held it, and nothing about what that
   * worker had actually done. This is that missing half: every line is stamped, says which lane and
   * which task it belongs to, and links into the task so "what is this about" is one click.
   *
   * The lines come from two places and the KIND pill is what distinguishes them: `progress`,
   * `finding` and `decision` are the workers' own words, read back out of the task's work log;
   * `worker`, `lane` and `harness` are the extension's own observations. Nobody has to know that to
   * read the feed — but the pill's hover text says it, because a sentence with no author is a
   * sentence a reader has to guess at.
   *
   * THE LIST ONLY. Its chrome, its scrolling and its walk into the past belong to
   * `ActivityDialog.vue`. It is painted in two places and is the same list in both: open at the
   * foot of the board (USER, 2026-09-24 — "always open on the board") and inside the dialog, which
   * is where the walk back past this window happens. It paints every line it is handed, because the
   * caller is what bounds how many that is; the old "show all 300" disclosure would have been a
   * second, contradictory answer to the same question.
   */
  const props = defineProps<{ events: ActivityEvent[] }>();

  /** The caller's lines plus automatic recipe revisions, newest first. */
  const allEvents = computed(() =>
    autoRevisionEvents.value.length
      ? [...props.events, ...autoRevisionEvents.value].sort((a, b) => b.at.localeCompare(a.at))
      : props.events,
  );
  onMounted(loadAutoRevisions);

  /** Kinds the reader has switched OFF. Everything is shown until one is pressed. */
  const muted = ref(new Set<ActivityKind>());
  const toggle = (kind: ActivityKind): void => {
    const next = new Set(muted.value);
    if (next.has(kind)) next.delete(kind);
    else next.add(kind);
    muted.value = next;
  };

  /**
   * WHICH LANE WROTE IT. USER, 2026-10-20: "not clear what lane the messages come from and no way
   * to filter them". A line with no lane is the extension's own (or older than lane marks).
   */
  type LaneKey = ActivityLane | 'harness';
  const LANE_ORDER: LaneKey[] = ['task', 'triage', 'validate', 'supervisor', 'harness'];
  const LANE_TITLE: Record<LaneKey, string> = {
    task: 'Written by, or about, the task lane — the worker that builds tasks.',
    triage: 'Written by, or about, the triage lane — the worker that files messages into tasks.',
    validate: 'Written by, or about, the validate lane — the worker that checks a finished task.',
    supervisor: 'The supervisor: the judge that rules on a worker gone quiet or exited.',
    harness:
      'No lane: the extension itself, the user, or a work-log line written before lines named their lane.',
  };
  const laneOf = (e: ActivityEvent): LaneKey => e.lane ?? 'harness';

  /** The one lane shown, or null for all. One at a time: the ask is "where did this come from". */
  const lane = ref<LaneKey | null>(null);
  const pickLane = (key: LaneKey): void => {
    lane.value = lane.value === key ? null : key;
  };

  const lanes = computed(() => {
    const counts = new Map<LaneKey, number>();
    for (const e of allEvents.value) counts.set(laneOf(e), (counts.get(laneOf(e)) ?? 0) + 1);
    return LANE_ORDER.filter(key => counts.has(key)).map(key => ({
      key,
      count: counts.get(key) ?? 0,
      on: lane.value === key,
    }));
  });

  const visible = computed(() =>
    allEvents.value.filter(e => !muted.value.has(e.kind) && (lane.value === null || laneOf(e) === lane.value)),
  );

  /** One filter chip per kind that is actually present, with how many lines it holds. */
  const kinds = computed(() => {
    const counts = new Map<ActivityKind, number>();
    for (const e of allEvents.value) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    return [...counts.entries()].map(([kind, count]) => ({
      kind,
      count,
      ...ACTIVITY_KIND_COPY[kind],
      on: !muted.value.has(kind),
    }));
  });

  const uiFn = tv({
    slots: {
      panel: 'space-y-3',
      filters: 'flex gap-1.5 flex-wrap',
      chip: 'rounded-full px-2 py-0.5 text-[11px] font-medium border transition-colors',
      laneChip: 'rounded-full px-2 py-0.5 text-[11px] font-medium border transition-colors',
      clear: 'text-[11px] text-sky-400 hover:text-sky-300 underline underline-offset-2',
      lanePill:
        'shrink-0 inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-mono border border-zinc-700 text-zinc-300 whitespace-nowrap',
      list: 'space-y-2',
      row: 'flex flex-col gap-1 min-w-0 rounded-lg px-2 py-1.5 hover:bg-zinc-950/50',
      loudRow: 'activity-loud border-l-2 border-amber-500 bg-amber-950/40',
      meta: 'flex items-center gap-2 min-w-0 flex-wrap',
      time: 'shrink-0 font-mono text-[11px] text-zinc-450 tabular-nums',
      pill: 'shrink-0 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium border whitespace-nowrap',
      text: 'md min-w-0 w-full text-[12px] leading-relaxed text-zinc-300',
      taskId: 'shrink-0 ml-auto font-mono text-[11px] text-zinc-400',
      link: 'shrink-0 text-[11px] text-sky-400 hover:text-sky-300 underline underline-offset-2',
      empty: 'text-[12px] text-zinc-450',
    },
    variants: {
      tone: {
        open: { pill: STATUS_PILL.open },
        active: { pill: STATUS_PILL.active },
        supervised: { pill: STATUS_PILL.supervised },
        blocked: { pill: STATUS_PILL.blocked },
        question: { pill: STATUS_PILL.question },
        done: { pill: STATUS_PILL.done },
        fault: { pill: STATUS_PILL.fault },
        disabled: { pill: STATUS_PILL.disabled },
        ok: { pill: STATUS_PILL.active },
        warn: { pill: STATUS_PILL.fault },
        neutral: { pill: STATUS_PILL.neutral },
      },
      on: {
        true: { chip: 'bg-zinc-700 text-zinc-100 border-zinc-600' },
        false: { chip: 'bg-transparent text-zinc-450 border-zinc-800 line-through' },
      },
      picked: {
        true: { laneChip: 'bg-sky-900/60 text-sky-100 border-sky-700' },
        false: { laneChip: 'bg-transparent text-zinc-300 border-zinc-700 hover:bg-zinc-800' },
      },
    },
    defaultVariants: { tone: 'neutral', on: true, picked: false },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.panel()">
    <div
      v-if="kinds.length"
      :class="ui.filters()"
      role="group"
      aria-label="Show or hide kinds of activity line"
    >
      <button
        v-for="k in kinds"
        :key="k.kind"
        type="button"
        :class="ui.chip({ on: k.on })"
        :title="`${k.title} — press to ${k.on ? 'hide' : 'show'} these ${k.count} line${k.count === 1 ? '' : 's'}.`"
        :aria-pressed="k.on"
        :aria-label="`${k.on ? 'Hide' : 'Show'} ${k.label} lines (${k.count})`"
        @click="toggle(k.kind)"
      >
        {{ k.label }} {{ k.count }}
      </button>
    </div>

    <div
      v-if="lanes.length"
      :class="ui.filters()"
      role="group"
      aria-label="Show only one lane's lines"
    >
      <button
        v-for="l in lanes"
        :key="l.key"
        type="button"
        :class="ui.laneChip({ picked: l.on })"
        :title="`${LANE_TITLE[l.key]} Press to ${l.on ? 'show every lane again' : `show only these ${l.count} line${l.count === 1 ? '' : 's'}`}.`"
        :aria-pressed="l.on"
        @click="pickLane(l.key)"
      >
        {{ l.key }} {{ l.count }}
      </button>
      <button
        v-if="lane"
        type="button"
        :class="ui.clear()"
        title="Show the lines of every lane again."
        aria-label="Clear lane filter"
        @click="lane = null"
      >
        clear
      </button>
    </div>

    <LiveRunRows />
    <SlowCheckRows />

    <!-- "Empty" is the normal state of a fresh window — but only once the board has actually read
         one. Before that it is unknown, like every other list. -->
    <SkeletonRows
      v-if="!boardReady"
      :count="2"
      label="Reading what has happened so far"
    />
    <div
      v-else-if="visible.length === 0"
      :class="ui.empty()"
      title="No worker has done anything yet that this tracker recorded. Lines appear here on their own as soon as a lane picks work up — there is nothing to press."
    >
      Nothing has been recorded yet.
    </div>

    <div
      v-else
      :class="ui.list()"
      role="list"
    >
      <div
        v-for="e in visible"
        :key="e.id"
        :class="[ui.row(), e.loud && ui.loudRow()]"
        role="listitem"
      >
        <!-- WHO AND WHEN, ON ITS OWN LINE. Stamp, lane and task id used to sit BESIDE the
             sentence, so the sentence was painted into whatever strip they left over — a column
             two words wide on a sidebar. They are a header for the line now, and what the worker
             actually wrote gets the full width underneath. USER, 2026-09-22. -->
        <div :class="ui.meta()">
          <span
            :class="ui.time()"
            :title="activityTimeTitle(e.at)"
            >{{ activityTime(e.at) }}</span
          >
          <span
            :class="ui.lanePill()"
            :title="LANE_TITLE[laneOf(e)]"
            :aria-label="`lane: ${laneOf(e)}`"
            >{{ laneOf(e) }}</span
          >
          <span
            :class="ui.pill({ tone: ACTIVITY_KIND_COPY[e.kind].tone })"
            :title="ACTIVITY_KIND_COPY[e.kind].title"
            >{{ ACTIVITY_KIND_COPY[e.kind].label }}</span
          >
          <!-- The tracker is shared. A line from a task no lane here has held was written by
               somebody else against the same data, and saying so is the difference between "the
               harness is on this" and "this moved, but not because of us". -->
          <span
            v-if="e.external"
            :class="ui.pill({ tone: 'neutral' })"
            :title="EXTERNAL_TITLE"
            >other session</span
          >
          <!-- The id copies the full `task:` id (user report, 2026-10-03), so opening the task is
               its own control beside it. -->
          <IdChip
            v-if="e.taskId"
            kind="task"
            :id="e.taskId"
            :label="e.taskId.slice(0, 6)"
            :class="ui.taskId()"
          />
          <button
            v-if="e.taskId"
            type="button"
            :class="ui.link()"
            :title="taskLinkTitle(e.taskId)"
            :aria-label="`Open task ${e.taskId}`"
            @click="openTask(e.taskId)"
          >
            open
          </button>
        </div>
        <!-- Workers write markdown (the brief requires it), so their lines are rendered as
             markdown rather than printed as raw asterisks and backticks. A `div`, because that
             markdown carries block elements — paragraphs, lists, fenced code — which a `span`
             cannot legally hold. -->
        <div
          :class="ui.text()"
          v-html="renderMarkdown(e.text)"
        />
      </div>
    </div>
  </div>
</template>
