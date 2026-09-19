<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, ref } from 'vue';
  import type { ActivityEvent, ActivityKind } from '../../shared/protocol.ts';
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
  import SkeletonRows from './SkeletonRows.vue';

  /**
   * WHAT THE WORKERS HAVE BEEN DOING — the running account of the session, newest first.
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
   * Session-scoped by design: it starts empty each time the window opens. The durable record is the
   * work log on each task, which is exactly what the `progress`/`finding`/`decision` lines are read
   * from — nothing shown here is lost when the feed is.
   */
  const props = defineProps<{ events: ActivityEvent[] }>();

  /** Kinds the reader has switched OFF. Everything is shown until one is pressed. */
  const muted = ref(new Set<ActivityKind>());
  const toggle = (kind: ActivityKind): void => {
    const next = new Set(muted.value);
    if (next.has(kind)) next.delete(kind);
    else next.add(kind);
    muted.value = next;
  };

  /** How many lines are painted before the "show everything" disclosure. A feed is for glancing at. */
  const HEAD = 40;
  const expanded = ref(false);

  const shown = computed(() => props.events.filter(e => !muted.value.has(e.kind)));
  const visible = computed(() => (expanded.value ? shown.value : shown.value.slice(0, HEAD)));

  /** One filter chip per kind that is actually present, with how many lines it holds. */
  const kinds = computed(() => {
    const counts = new Map<ActivityKind, number>();
    for (const e of props.events) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    return [...counts.entries()].map(([kind, count]) => ({
      kind,
      count,
      ...ACTIVITY_KIND_COPY[kind],
      on: !muted.value.has(kind),
    }));
  });

  const uiFn = tv({
    slots: {
      panel: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-3',
      head: 'flex items-baseline gap-2 flex-wrap',
      title: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
      hint: 'text-[11px] text-zinc-500',
      filters: 'flex gap-1.5 flex-wrap',
      chip: 'rounded-full px-2 py-0.5 text-[11px] font-medium border transition-colors',
      list: 'space-y-1',
      row: 'flex items-start gap-2 min-w-0 rounded-lg px-2 py-1 hover:bg-zinc-950/50',
      time: 'shrink-0 font-mono text-[11px] text-zinc-600 tabular-nums pt-px',
      pill: 'shrink-0 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium border whitespace-nowrap',
      text: 'md min-w-0 flex-1 text-[12px] leading-relaxed text-zinc-300',
      link: 'shrink-0 font-mono text-[11px] text-sky-400 hover:text-sky-300 underline underline-offset-2',
      more: 'text-[11px] text-sky-400 hover:text-sky-300',
      empty: 'text-[12px] text-zinc-600',
    },
    variants: {
      tone: {
        open: { pill: 'bg-amber-500/10 text-amber-300 border-amber-500/30' },
        active: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
        done: { pill: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
        blocked: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
        question: { pill: 'bg-violet-500/10 text-violet-300 border-violet-500/30' },
        ok: { pill: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
        warn: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
        neutral: { pill: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30' },
      },
      on: {
        true: { chip: 'bg-zinc-700 text-zinc-100 border-zinc-600' },
        false: { chip: 'bg-transparent text-zinc-600 border-zinc-800 line-through' },
      },
    },
    defaultVariants: { tone: 'neutral', on: true },
  });

  const ui = uiFn();
</script>

<template>
  <section
    :class="ui.panel()"
    aria-label="Activity — what the workers have done this session, newest first"
  >
    <div :class="ui.head()">
      <h2
        :class="ui.title()"
        title="Every worker start and return, every lane change, and the workers' own progress, findings and decisions — stamped, newest first."
      >
        Activity
      </h2>
      <span
        :class="ui.hint()"
        title="The feed starts empty every time this window opens. Nothing is lost: the progress, finding and decision lines are read back out of each task's own work log, which is permanent."
      >
        this session · newest first
      </span>
    </div>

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

    <!-- The feed is session-scoped, so "empty" is the normal state of a fresh window — but only
         once the board has actually read one. Before that it is unknown, like every other list. -->
    <SkeletonRows
      v-if="!boardReady"
      :count="2"
      label="Reading what has happened so far"
    />
    <div
      v-else-if="visible.length === 0"
      :class="ui.empty()"
      title="No worker has done anything yet in this window. Lines appear here on their own as soon as a lane picks work up — there is nothing to press."
    >
      Nothing has happened yet in this window.
    </div>

    <div
      v-else
      :class="ui.list()"
    >
      <div
        v-for="e in visible"
        :key="e.id"
        :class="ui.row()"
      >
        <span
          :class="ui.time()"
          :title="activityTimeTitle(e.at)"
          >{{ activityTime(e.at) }}</span
        >
        <span
          :class="ui.pill({ tone: ACTIVITY_KIND_COPY[e.kind].tone })"
          :title="ACTIVITY_KIND_COPY[e.kind].title"
          >{{ e.lane ?? ACTIVITY_KIND_COPY[e.kind].label }}</span
        >
        <!-- The tracker is shared. A line from a task no lane here has held was written by somebody
             else against the same data, and saying so is the difference between "the harness is on
             this" and "this moved, but not because of us". -->
        <span
          v-if="e.external"
          :class="ui.pill({ tone: 'neutral' })"
          :title="EXTERNAL_TITLE"
          >other session</span
        >
        <!-- Workers write markdown (the brief requires it), so their lines are rendered as
             markdown rather than printed as raw asterisks and backticks. -->
        <span
          :class="ui.text()"
          v-html="renderMarkdown(e.text)"
        />
        <button
          v-if="e.taskId"
          type="button"
          :class="ui.link()"
          :title="taskLinkTitle(e.taskId)"
          :aria-label="`Open task ${e.taskId}`"
          @click="openTask(e.taskId)"
        >
          {{ e.taskId.slice(0, 6) }}
        </button>
      </div>
    </div>

    <button
      v-if="shown.length > HEAD"
      type="button"
      :class="ui.more()"
      :title="`The feed keeps the most recent lines of this session. ${expanded ? 'Show only the newest 40 again.' : `Show all ${shown.length} instead of the newest ${HEAD}.`}`"
      @click="expanded = !expanded"
    >
      {{ expanded ? 'Show fewer' : `Show all ${shown.length} lines` }}
    </button>
  </section>
</template>
