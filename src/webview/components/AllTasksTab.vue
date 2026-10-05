<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
  import type { BoardSnapshot, BoardTask, WebviewIntent } from '../../shared/protocol.ts';
  import { HEADING, BTN, SURFACE } from '../hierarchy';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import {
    finishedTasks,
    finishedTasksFailure,
    finishedTasksStatus,
    includeArchived,
    loadFinishedTasks,
  } from '../finished-tasks';
  import { linkedTaskState, requestLinkedTask } from '../linked-task';
  import {
    filterListed,
    listFilterIsActive,
    listTasks,
    type ListedTask,
    type TaskListFilter,
  } from '../task-list';
  import SkeletonRows from './SkeletonRows.vue';
  import TaskRow from './TaskRow.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  // Session state, like the Tasks tab's filter: a filter still on after a reload hides work.
  const searchQuery = ref('');
  const origin = ref<TaskListFilter['origin']>(null);
  const parent = ref<TaskListFilter['parent']>(null);

  const filter = computed<TaskListFilter>(() => ({
    query: searchQuery.value,
    origin: origin.value,
    parent: parent.value,
  }));
  const filterActive = computed(() => listFilterIsActive(filter.value));
  // Outside the template, so the retry button inside `v-if="... === 'failed'"` can still ask it.
  const finishedLoading = computed(() => finishedTasksStatus.value === 'loading');

  // Done tasks are asked for when the tab opens, and again whenever the live set changes: a task
  // leaving it has finished (or been archived), a task joining it may have been reopened.
  // A folder switch asks again too: the rows held are the other folder's.
  const liveIds = computed(() => props.snapshot.tasks.map(t => t.id).sort().join(' '));
  const root = computed(() => props.snapshot.root ?? null);
  const load = () => loadFinishedTasks(root.value);
  onMounted(() => {
    if (boardReady.value) load();
  });
  watch([liveIds, boardReady, root], ([, ready]) => {
    if (ready) load();
  });

  const all = computed(() => listTasks(props.snapshot.tasks, finishedTasks.value));
  const shown = computed(() => filterListed(all.value, filter.value));

  /**
   * ONE BLOCK OF ROWS AT A TIME. A few thousand tasks as a few thousand `<li>` made the tab slow to
   * open, so only the first `limit` matches are rendered, and the list grows by a block each time
   * its end scrolls into view. The document is what scrolls here (the tab has no box of its own),
   * so the end is watched with an `IntersectionObserver` on the viewport, not a scroll handler.
   */
  const BLOCK = 100;
  const limit = ref(BLOCK);
  const visible = computed(() => shown.value.slice(0, limit.value));
  // A new filter is a new list: a tail appended under the old one would be stale.
  watch([filter, includeArchived], () => {
    limit.value = BLOCK;
  });

  const listEnd = ref<HTMLElement | null>(null);
  let observer: IntersectionObserver | null = null;
  const observe = (el: HTMLElement | null): void => {
    observer?.disconnect();
    if (el) observer?.observe(el);
  };
  onMounted(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting) || limit.value >= shown.value.length) return;
      limit.value += BLOCK;
      // An observer only reports changes: a block too short to push the end out of view would
      // leave it "still intersecting" with nothing to say. Observing afresh reports it again.
      observe(listEnd.value);
    });
    observe(listEnd.value);
  });
  watch(listEnd, observe);
  onBeforeUnmount(() => observer?.disconnect());

  const clearFilter = () => {
    searchQuery.value = '';
    origin.value = null;
    parent.value = null;
  };

  const ORIGIN_CHIPS = [
    { value: null, label: 'Anyone', title: 'Tasks started by you and tasks the harness filed.' },
    { value: 'user', label: 'You', title: 'Tasks filed from a message you typed, and their subtasks.' },
    {
      value: 'claude',
      label: 'Harness',
      title: 'Tasks the harness’s workers filed on their own: a finding they parked, or work they split off.',
    },
  ] as const;

  const PARENT_CHIPS = [
    { value: null, label: 'Any', title: 'Tasks with and without subtasks.' },
    { value: true, label: 'Has subtasks', title: 'Tasks that another task is part of.' },
    { value: false, label: 'No subtasks', title: 'Tasks nothing else is part of.' },
  ] as const;

  const ARCHIVED_CHIPS = [
    { value: false, label: 'Hidden', title: 'Archived tasks are left out of the list.' },
    {
      value: true,
      label: 'Included',
      title: 'Read the archived tasks too, and list them with the rest. Off again next time the panel opens.',
    },
  ] as const;

  const setArchived = (on: boolean) => {
    if (includeArchived.value === on) return;
    includeArchived.value = on;
    load();
  };

  /**
   * EVERY ROW IS THE TASKS TAB'S `TaskRow` (msg:420aucoakr2dqievv4hs), shut or open. A pressed row
   * opens where it stands (msg:g07zhkprjgdlzduwjwgu). A live task's card is the snapshot row; a done
   * one is not in the snapshot, so until it is fetched — once, like a link — the row is built from
   * the lean list entry, which carries everything the shut header shows.
   */
  const expanded = ref<string[]>([]);
  const expand = (id: string) => {
    expanded.value = [...expanded.value, id];
    if (!props.snapshot.tasks.some(t => t.id === id)) requestLinkedTask(id);
  };
  const collapse = (id: string) => (expanded.value = expanded.value.filter(e => e !== id));

  const titleById = computed(() => new Map(all.value.map(t => [t.id, t.summary?.trim() || t.ask.trim() || t.id])));
  const lean = (t: ListedTask): BoardTask => ({
    id: t.id,
    ask: t.ask,
    summary: t.summary,
    state: 'done',
    stateRaw: t.state === 'archived' ? 'archived' : 'done',
    origin: t.origin,
    parent: t.parent ? { id: t.parent, summary: titleById.value.get(t.parent) ?? t.parent } : undefined,
  });
  const card = (t: ListedTask): BoardTask => {
    const live = props.snapshot.tasks.find(s => s.id === t.id);
    if (live) return live;
    const linked = linkedTaskState(t.id);
    return linked?.status === 'ready' ? linked.task : lean(t);
  };

  /** Date and minute, in the reader's locale: a day alone cannot order two tasks filed the same day. */
  const stampLabel = (at: string): string => {
    const d = new Date(at);
    return Number.isNaN(d.getTime())
      ? at
      : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  /** Shown under an open done row while its full card is still on its way, or failed to come. */
  const fetchNote = (id: string) => {
    if (!expanded.value.includes(id) || props.snapshot.tasks.some(t => t.id === id)) return '';
    const linked = linkedTaskState(id);
    if (linked?.status === 'ready') return '';
    return linked?.status === 'failed' ? `Could not open this task: ${linked.message}` : 'Loading this task…';
  };

  const ui = tv({
    slots: {
      empty: 'text-xs text-zinc-450 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      filterBar: `${SURFACE.quiet} mb-1`,
      filterRow: 'flex gap-2 items-center min-w-0',
      search:
        'flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-500 text-sm placeholder:text-zinc-450',
      chips: 'flex flex-wrap gap-1.5 items-center',
      chipsLabel: `${HEADING.group} mr-0.5`,
      chip: 'rounded-full border px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap transition-colors',
      mark: 'text-[11px] text-zinc-300',
      markCount: 'font-mono tabular-nums text-zinc-100',
      clear: `${BTN.secondary} rounded-md text-[11px] px-2 py-0.5 shrink-0`,
      list: 'space-y-1',
      note: 'px-3 pt-1 text-[11px] text-zinc-400',
      times: 'px-3 pt-0.5 text-[11px] text-zinc-400 tabular-nums',
    },
    variants: {
      on: {
        true: { chip: 'bg-zinc-700 border-zinc-600 text-zinc-100' },
        false: { chip: 'border-zinc-600 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200' },
      },
    },
    defaultVariants: { on: false },
  })();
</script>

<template>
  <template v-if="!boardReady">
    <div
      :class="ui.empty()"
      :title="NOT_READ_TITLE"
    >
      Reading this folder’s tracker…
    </div>
    <SkeletonRows
      :count="3"
      label="Reading the task list"
    />
  </template>
  <div
    v-else-if="all.length === 0 && finishedTasksStatus === 'loaded'"
    :class="ui.empty()"
  >
    No tasks yet.
  </div>

  <template v-else>
    <div :class="ui.filterBar()">
      <div :class="ui.filterRow()">
        <input
          v-model="searchQuery"
          type="search"
          :class="ui.search()"
          placeholder="Find a task…"
          aria-label="Find a task — filter the list by words in its summary or description"
        />
        <button
          v-if="filterActive"
          type="button"
          :class="ui.clear()"
          title="Drop every filter and list all tasks again."
          @click="clearFilter"
        >
          Clear filter
        </button>
      </div>

      <div
        :class="ui.chips()"
        role="group"
        aria-label="Started by"
      >
        <span :class="ui.chipsLabel()">Started by</span>
        <button
          v-for="c in ORIGIN_CHIPS"
          :key="String(c.value)"
          type="button"
          :class="ui.chip({ on: origin === c.value })"
          :title="c.title"
          :aria-pressed="origin === c.value"
          @click="origin = c.value"
        >
          {{ c.label }}
        </button>
      </div>

      <div
        :class="ui.chips()"
        role="group"
        aria-label="Subtasks"
      >
        <span :class="ui.chipsLabel()">Subtasks</span>
        <button
          v-for="c in PARENT_CHIPS"
          :key="String(c.value)"
          type="button"
          :class="ui.chip({ on: parent === c.value })"
          :title="c.title"
          :aria-pressed="parent === c.value"
          @click="parent = c.value"
        >
          {{ c.label }}
        </button>
      </div>

      <div
        :class="ui.chips()"
        role="group"
        aria-label="Archived"
      >
        <span :class="ui.chipsLabel()">Archived</span>
        <button
          v-for="c in ARCHIVED_CHIPS"
          :key="String(c.value)"
          type="button"
          :class="ui.chip({ on: includeArchived === c.value })"
          :title="c.title"
          :aria-pressed="includeArchived === c.value"
          :disabled="finishedTasksStatus === 'loading'"
          :aria-busy="finishedTasksStatus === 'loading' && includeArchived === c.value"
          @click="setArchived(c.value)"
        >
          {{ c.label }}
        </button>
      </div>

      <div
        v-if="finishedTasksStatus === 'failed'"
        :class="ui.mark()"
        role="alert"
      >
        Finished tasks could not be read: {{ finishedTasksFailure }}
        <button
          type="button"
          :class="ui.clear()"
          title="Ask the tracker for the finished tasks again."
          :disabled="finishedLoading"
          :aria-busy="finishedLoading"
          @click="load()"
        >
          Try again
        </button>
      </div>
      <div
        v-else-if="finishedTasksStatus === 'idle' || finishedTasksStatus === 'loading'"
        :class="ui.mark()"
      >
        Reading {{ includeArchived ? 'finished and archived' : 'finished' }} tasks…
      </div>
      <div
        :class="ui.mark()"
        aria-live="polite"
      >
        Showing <span :class="ui.markCount()">{{ visible.length }}</span> of
        <span :class="ui.markCount()">{{ all.length }}</span> tasks — unfinished first, then by
        completion date, newest first.{{ includeArchived ? ' Archived tasks included.' : ' Archived tasks are not listed.' }}{{
          visible.length < shown.length ? ' Scroll down for more.' : ''
        }}
      </div>
    </div>

    <div
      v-if="shown.length === 0 && filterActive"
      :class="ui.empty()"
    >
      No task matches this filter.
      <button
        type="button"
        :class="ui.clear()"
        title="Drop every filter and list all tasks again."
        @click="clearFilter"
      >
        Clear filter
      </button>
    </div>

    <ul
      v-else-if="shown.length > 0"
      :class="ui.list()"
      aria-label="All tasks"
    >
      <li
        v-for="t in visible"
        :key="t.id"
        :data-task-id="t.id"
      >
        <TaskRow
          :task="card(t)"
          :expanded="expanded.includes(t.id)"
          :send="props.send"
          @expand="expand(t.id)"
          @collapse="collapse(t.id)"
        />
        <p
          v-if="t.createdAt || t.completedAt"
          :class="ui.times()"
        >
          <template v-if="t.createdAt">
            Logged <time :datetime="t.createdAt">{{ stampLabel(t.createdAt) }}</time>
          </template>
          <template v-if="t.createdAt && t.completedAt"> · </template>
          <template v-if="t.completedAt">
            Completed <time :datetime="t.completedAt">{{ stampLabel(t.completedAt) }}</time>
          </template>
        </p>
        <p
          v-if="fetchNote(t.id)"
          :class="ui.note()"
        >
          {{ fetchNote(t.id) }}
        </p>
      </li>
    </ul>
    <div
      v-if="visible.length < shown.length"
      ref="listEnd"
      aria-hidden="true"
    />
  </template>
</template>
