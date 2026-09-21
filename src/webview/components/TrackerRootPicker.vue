<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { HEADING, SURFACE } from '../hierarchy';
  import { computed } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { BUSY_TITLE, isAnyBusy } from '../in-flight';
  import { rootIntent, rootOptions, rootTitle, rootWhere } from '../useBoard';
  import HSelect from './HSelect.vue';

  /**
   * WHICH FOLDER'S TRACKER THIS BOARD IS SHOWING — stated, and switchable, above everything else
   * on the tab.
   *
   * It is first on the board because it is the frame every other number on the screen is read in:
   * "12 open" means nothing until you know which folder it counts. The control exists at all
   * because the board used to answer that question by itself and get it wrong — it took the
   * window's first workspace folder and created a fresh empty tracker there, which reads as every
   * task you ever filed having vanished while the real tracker sat one level up.
   *
   * Presentation only: the enumeration, the ordering and the switch all live in the host
   * (`tracker-roots.ts`) and in `useBoard` (`rootOptions`/`rootIntent`), so this markup can be
   * restyled wholesale without re-deriving any behaviour.
   */
  const props = defineProps<{
    snapshot: BoardSnapshot;
    send: (i: WebviewIntent) => void;
  }>();

  const options = computed(() => rootOptions(props.snapshot));
  const current = computed(() =>
    (props.snapshot.roots ?? []).find(r => r.dir === props.snapshot.root),
  );
  const hasTracker = computed(() => props.snapshot.rootHasTracker !== false);

  const parents = computed(() => (props.snapshot.roots ?? []).filter(r => r.kind === 'parent'));
  const children = computed(() => (props.snapshot.roots ?? []).filter(r => r.kind === 'child'));

  const pick = (dir: string) => {
    const intent = rootIntent(props.snapshot, dir);
    if (intent) props.send(intent);
  };

  /**
   * `isAnyBusy` rather than a key: the key carries the folder being switched TO, and this one
   * control can switch to any of them — it has nothing to name until the click has happened. The
   * whole board is about to be re-read against another tracker, so there is nothing here that a
   * second choice mid-switch could mean.
   */
  const switching = computed(() => isAnyBusy('setTrackerRoot'));

  const uiFn = tv({
    slots: {
      // WHICH FOLDER, not WHAT IS IN IT. This is context for every number below it and it is
      // touched about once a project, so it keeps its place at the top of the tab — a count is
      // meaningless until the folder it counts is named — and gives up its visual weight instead:
      // the quiet rung, with the group label to match. It used to be a full bordered panel,
      // indistinguishable from the counts and from Right now, which handed the top of the page to
      // the least important thing on it.
      panel: `${SURFACE.quiet} space-y-2`,
      head: 'flex items-baseline gap-2 flex-wrap',
      title: HEADING.group,
      row: 'flex items-center gap-2 min-w-0 flex-wrap',
      caption: 'text-[11px] font-medium text-zinc-400 shrink-0',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      path: 'text-[11px] text-zinc-400 break-all',
      note: 'text-[11px] text-zinc-400',
      warn: 'rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-200',
    },
    variants: {
      tone: {
        ok: { pill: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
        switching: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
        none: { pill: 'bg-amber-500/10 text-amber-300 border-amber-500/30' },
        neutral: { pill: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30' },
      },
    },
    defaultVariants: { tone: 'neutral' },
  });

  const ui = uiFn();
</script>

<template>
  <section
    :class="ui.panel()"
    aria-label="Tracker root — which folder's tasks this board shows"
  >
    <div :class="ui.head()">
      <span
        :class="ui.title()"
        title="The folder whose .guide/ tracker this board reads and writes. Every count, task and question on this board comes from the folder named here."
        >Tracker folder this board is showing</span
      >
      <span
        :class="ui.pill({ tone: hasTracker ? 'ok' : 'none' })"
        :title="
          hasTracker
            ? `This folder holds a tracker at ${snapshot.root}/.guide/ — the tasks below are its own.`
            : `This folder has no ${snapshot.root}/.guide/ yet, so the board is empty. Nothing has been created: a tracker appears here only when you add a task in this folder.`
        "
        >{{ hasTracker ? 'has a tracker' : 'no tracker yet' }}</span
      >
      <span
        v-if="current"
        :class="ui.pill()"
        :title="rootTitle(current)"
        >{{ rootWhere(current) }}</span
      >
      <!-- Switching root re-reads the whole board from another folder, which is the slowest thing
           this panel can ask for — and until the new snapshot lands every number on screen is still
           the OLD folder's. This says so while that is true. -->
      <span
        v-if="switching"
        :class="ui.pill({ tone: 'switching' })"
        :title="BUSY_TITLE"
        >switching folder…</span
      >
    </div>

    <div
      :class="ui.row()"
      :aria-busy="switching"
    >
      <span
        :class="ui.caption()"
        title="Pick which folder's tracker to work on: this folder, a folder above it that has a tracker (nearest first), or a folder inside it that has one (nearest first)."
        >Folder</span
      >
      <HSelect
        width="fluid"
        :value="snapshot.root ?? ''"
        :options="options"
        :placeholder="switching ? 'switching folder…' : 'no folder resolved yet…'"
        :disabled="switching"
        :aria-busy="switching"
        aria-label="Tracker folder this board is showing"
        :title="
          switching
            ? BUSY_TITLE
            : `Switch which folder's tracker this whole board reads: this folder, a folder above it that has one, or a folder inside it that has one. Every count, task and question on screen changes with it.`
        "
        @change="pick"
      />
      <span
        :class="ui.note()"
        :title="`This folder holds ${parents.length} ancestor folder(s) with a tracker above it and ${children.length} folder(s) with a tracker inside it. Ancestors are listed nearest-first, then folders inside, also nearest-first.`"
        >{{ parents.length }} above · {{ children.length }} inside</span
      >
    </div>

    <div
      v-if="snapshot.root"
      :class="ui.path()"
      title="The absolute path of the folder the board is pointed at right now."
    >
      {{ snapshot.root }}
    </div>

    <div
      v-if="!hasTracker"
      :class="ui.warn()"
      title="Opening a board never creates a tracker: that is what used to leave empty .guide/ folders behind and make a full backlog look lost. Adding a task here is what creates one, and it says so when it does."
    >
      This folder has no tracker, so the board is empty —
      <b>nothing was lost and nothing was created</b>. Pick a folder above or inside it that has
      one, or add a task here and a tracker will be created in this folder.
    </div>
  </section>
</template>
