<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, onMounted, ref, watch } from 'vue';
  import { WEBVIEW_BOOT_STALL_MS } from '../shared/boot-budget.ts';
  import { EMPTY_BOARD } from '../shared/empty-board.ts';
  import type { BoardSnapshot, HostMessage } from '../shared/protocol.ts';
  import { acceptActivityHistory } from './activity-history';
  import { acceptMedia } from './attachment-media';
  import { applyFrame, board, folderSnapshot, rememberFolder, send } from './board-store';
  import { boardReady, NOT_READ_TITLE, settingsReady } from './boot';
  import { acceptHostMessage, onIntentFailure, onLateSettle } from './bridge';
  import AllTasksTab from './components/AllTasksTab.vue';
  import AnswersTab from './components/AnswersTab.vue';
  import BoardTab from './components/BoardTab.vue';
  import ErrorBanner from './components/ErrorBanner.vue';
  import FindingsTab from './components/FindingsTab.vue';
  import FolderTabStrip from './components/FolderTabStrip.vue';
  import GuidanceTab from './components/GuidanceTab.vue';
  import ProfilesTab from './components/ProfilesTab.vue';
  import QuestionsTab from './components/QuestionsTab.vue';
  import RecipesTab from './components/RecipesTab.vue';
  import SkillsTab from './components/SkillsTab.vue';
  import TasksTab from './components/TasksTab.vue';
  import { acceptEditorSelection } from './editor-selection';
  import { acceptFinishedTasks } from './finished-tasks';
  import { acceptGuidance } from './guidance';
  import { acceptRecipes } from './recipes';
  import { acceptAutoRevisions } from './auto-revisions';
  import { acceptSlowChecks } from './slow-checks';
  import { acceptLiveRuns } from './live-runs';
  import { busySubject } from './in-flight';
  import { acceptLinkedTask } from './linked-task';
  import { activeTab, focusedTaskId, openTab, showFolder, type TabName } from './nav';
  import { STATUS_PILL, STATUS_TEXT } from './status-palette';
  import SignedOutAlert from './components/SignedOutAlert.vue';
  import { handleTaskRefClick } from './task-refs';
  import { HEADER_PILL_TITLE, isReady, NAV_TABS, tabBadge, type Tone } from './useBoard';

  /** The tabs as they are PAINTED: sentence-case label plus the sentence that says what is on the
   *  tab. They used to render as bare lowercase keys (`board`, `tasks`) with no hover text at all. */
  const tabs = NAV_TABS as { name: TabName; label: string; title: string; badgeTitle: string }[];

  const TAB_COMPONENTS: Record<TabName, unknown> = {
    board: BoardTab,
    tasks: TasksTab,
    all: AllTasksTab,
    questions: QuestionsTab,
    answers: AnswersTab,
    findings: FindingsTab,
    guidance: GuidanceTab,
    recipes: RecipesTab,
    skills: SkillsTab,
    profiles: ProfilesTab,
  };


  /**
   * The folder being switched to, named, while the host has not painted it yet — the click shows at
   * once as a loader over the folder being left, which stays dimmed and inert under it.
   */
  const openingRoot = computed(() => {
    const dir = busySubject('setTrackerRoot');
    const tabs = board.value.tabs ?? [];
    if (!dir || tabs.find(t => t.active)?.root === dir) return null;
    return dir;
  });
  const opening = computed(() => {
    const dir = openingRoot.value;
    if (!dir) return null;
    // A folder already read paints at once, so nothing is left to wait for on screen.
    if (folderSnapshot(dir)) return null;
    return board.value.tabs?.find(t => t.root === dir)?.name ?? dir.split('/').pop() ?? dir;
  });

  /**
   * What is PAINTED: the host's last snapshot with the user's unanswered changes folded over it —
   * except while a folder is opening. That snapshot is the folder being left, and its numbers under
   * the new tab are wrong numbers (msg:857dddz2bxa46rn2ujo8), so until the host paints the clicked
   * folder the board shows a blank one still reading: settings, tabs and roots only.
   */
  const snapshot = computed<BoardSnapshot>(() => {
    const b = board.value;
    const dir = openingRoot.value;
    if (!dir) return b;
    // Clicked folder read before: its own latest read, under the tabs as they stand now
    // (msg:jmwqqf6hm7q5jheai7pb), until the host paints it.
    const cached = folderSnapshot(dir);
    if (cached)
      return { ...cached, tabs: (b.tabs ?? []).map(t => ({ ...t, active: t.root === dir })) };
    return {
      ...EMPTY_BOARD,
      trackerPending: true,
      projectDir: b.projectDir,
      roots: b.roots,
      tabs: b.tabs,
      dev: b.dev,
    };
  });

  // ---------- Boot & diagnostics state ----------
  const receivedSnapshot = ref(false);
  const bootStalled = ref(false);
  const liveError = ref<null | string>(null);
  // Why something the user pressed did not happen. Kept apart from `liveError` because a frame
  // does not answer it: a board with workers running patches every few seconds, and clearing it
  // there wiped the refusal before it could be read (msg:calmjzn912vgocu7q5aw — a refused
  // "Move to folder" looked like a press that did nothing). Only dismissing it, or a newer
  // refusal, takes it down.
  const refusal = ref<null | string>(null);
  // The refusal is really a missing answer: the banner must not blame the tracker for it.
  const refusalUnanswered = ref(false);
  /** The timed-out intents behind "No answer yet"; their late acks retire it. */
  const unansweredIds = new Set<string>();
  const displayError = computed(() => snapshot.value.error ?? liveError.value ?? refusal.value);
  const dismissError = () => {
    liveError.value = null;
    refusal.value = null;
    refusalUnanswered.value = false;
    unansweredIds.clear();
  };

  onMounted(() => {
    // A refusal that no caller is awaiting still has to be seen: the host answers a tracked intent
    // with `intentFailed` instead of the old `error` frame, so the banner is fed from here.
    onIntentFailure((message, unanswered, id) => {
      if (!unanswered) unansweredIds.clear();
      if (id) unansweredIds.add(id);
      refusal.value = message;
      refusalUnanswered.value = unanswered;
    });
    // "No answer yet" was wrong once the answer comes: retire it when every write behind it landed.
    onLateSettle(id => {
      if (unansweredIds.delete(id) && unansweredIds.size === 0 && refusalUnanswered.value)
        dismissError();
    });
    window.addEventListener('message', (ev: MessageEvent<HostMessage>) => {
      acceptHostMessage(ev.data);
      // One attachment's bytes, answering a card that asked to show it. Its own door because it is
      // neither a board frame nor an ack: nothing about the board changed, one file arrived.
      acceptMedia(ev.data);
      // One page of activity from BEFORE this window opened, answering a dialog that scrolled for
      // it. Its own door for the same reason: nothing about the board changed, a page arrived.
      acceptActivityHistory(ev.data);
      // What the editor has selected, for the selection toggle beside every box that sends words.
      acceptEditorSelection(ev.data);
      // Every done task, answering the All tasks tab's request.
      acceptFinishedTasks(ev.data);
      // The guidance index, answering the Guidance tab's request or a removal.
      acceptGuidance(ev.data);
      // The recipes, answering any Recipes tab intent.
      acceptRecipes(ev.data);
      // Automatic recipe revisions, for the activity feed.
      acceptAutoRevisions(ev.data);
      // Queued slow checks, one live board row each.
      acceptSlowChecks(ev.data);
      acceptLiveRuns(ev.data);
      // One task a link opened that the snapshot does not carry (done or archived).
      acceptLinkedTask(ev.data);
      // A folder not open, read behind, so switching to it paints at once.
      rememberFolder(ev.data);
      // Both board frames go through one door: a whole snapshot, or a patch on top of the last one
      // (see `applyFrame` — a patch that cannot be trusted asks for a whole board instead of being
      // folded, and the board stays as it was until that arrives).
      if (ev.data.type === 'snapshot' || ev.data.type === 'patch') {
        if (!applyFrame(ev.data)) return;
        settingsReady.value = true;
        // The settings-only first frame paints what needs no tracker; everything else waits. A
        // folder switched to that this window has not read yet sends one too, so `boardReady`
        // goes back to false on it rather than staying true from the folder before.
        if (board.value.trackerPending) {
          boardReady.value = false;
          return;
        }
        receivedSnapshot.value = true;
        // A late frame of the folder being left does not make the board ready while one is opening.
        if (!opening.value) boardReady.value = true;
        bootStalled.value = false;
        if (!snapshot.value.error) liveError.value = null;
      } else if (ev.data.type === 'error') {
        liveError.value = ev.data.message;
      }
    });
    send({ type: 'boot' });
    // LONGER THAN THE HOST'S OWN BUDGET (`boot-budget.ts`): the host gives a cold start that long
    // before it gives up and sends a snapshot carrying the reason; a webview that cried "stalled"
    // sooner was calling a normal cold start a failure, every time.
    window.setTimeout(() => {
      if (!receivedSnapshot.value) bootStalled.value = true;
    }, WEBVIEW_BOOT_STALL_MS);
  });

  // A switch makes the board unread until the clicked folder paints; a switch the host refused
  // leaves the folder that was already read on screen, ready again.
  watch(opening, now => {
    if (now) boardReady.value = false;
    else if (receivedSnapshot.value && !board.value.trackerPending) boardReady.value = true;
  });

  // Each folder keeps its own view tab and the task a link opened in it: a switch opens the ones it
  // was last on, and a change is sent to the host so a reload reopens there.
  const shownFolder = computed(() => board.value.tabs?.find(t => t.active));
  watch(
    () => shownFolder.value?.root,
    root => {
      if (root) showFolder(root, shownFolder.value);
    },
    { immediate: true },
  );
  watch([activeTab, focusedTaskId], ([view, task]) => {
    const folder = shownFolder.value;
    if (folder && (folder.view !== view || (folder.task ?? null) !== task))
      send({ type: 'setFolderView', root: folder.root, view, ...(task ? { task } : {}) });
  });

  // NO PROFILES, NO WORKERS: a load that finds none opens on the Profiles tab, where the first one
  // is made (msg:xmy6fihujj8pzrwx0vi4). Once per load, and only over the default Board — a tab the
  // user or their folder chose is left alone.
  const stopProfilesDefault = watch(
    () => board.value.dev,
    dev => {
      if (!dev) return;
      stopProfilesDefault();
      if (!dev.profiles.length && activeTab.value === 'board') openTab('profiles');
    },
  );

  const retryBoot = () => {
    bootStalled.value = false;
    send({ type: 'resubscribe' });
  };

  // ---------- Header status ----------
  const dev = computed(() => snapshot.value.dev);
  const profiles = computed(() => dev.value?.profiles ?? []);
  const ready = computed(() => isReady(dev.value));

  const headerPills = computed(() => {
    const out: { key: string; text: string; tone: Tone; title: string }[] = [];
    if (!boardReady.value)
      out.push({ key: 'reading', text: 'reading', tone: 'disabled', title: NOT_READ_TITLE });
    else if (snapshot.value.connected)
      out.push({ key: 'tracker', text: 'tracker', tone: 'ok', title: HEADER_PILL_TITLE.tracker });
    else
      out.push({ key: 'offline', text: 'offline', tone: 'warn', title: HEADER_PILL_TITLE.offline });
    out.push({
      key: 'profiles',
      text: profiles.value.length
        ? `${profiles.value.length} profile${profiles.value.length > 1 ? 's' : ''}`
        : 'no profiles',
      tone: profiles.value.length ? 'ok' : 'warn',
      title: profiles.value.length
        ? `${profiles.value.length} worker profile${profiles.value.length > 1 ? 's' : ''} configured — each profile sets which model does which kind of work`
        : 'No profiles configured — create one in the Profiles tab to start running workers',
    });
    out.push({
      key: 'ready',
      text: ready.value ? 'ready' : 'setup',
      tone: ready.value ? 'ok' : 'warn',
      title: ready.value
        ? 'Triage and task lanes both bound to runnable profiles — workers can spawn automatically'
        : 'Bind triage and task lanes to profiles in the Profiles tab before workers can start',
    });
    if (snapshot.value.lane.paused)
      out.push({
        key: 'paused',
        text: snapshot.value.lane.finishing ? 'paused · finishing' : 'paused',
        tone: 'disabled',
        title: snapshot.value.lane.finishing
          ? 'No new worker will start; the one already running is finishing first.'
          : 'Nothing is running. No worker starts until you press the Continue work button on the board tab. The pause stays on across window reloads until you press Continue work or run `guide resume`.',
      });
    if (dev.value?.validateEnabled)
      out.push({
        key: 'validate',
        text: 'validate',
        tone: 'question',
        title: HEADER_PILL_TITLE.validate,
      });
    if (dev.value?.watchEnabled)
      out.push({ key: 'watch', text: 'watch', tone: 'active', title: HEADER_PILL_TITLE.watch });
    return out;
  });

  const badge = (t: TabName) => tabBadge(t, snapshot.value);
  /** The tabs whose badge counts tracker rows: unread, each shows a placeholder, not a number. */
  const TRACKER_BADGES: TabName[] = ['tasks', 'questions', 'answers', 'findings'];
  const badgeUnread = (t: TabName) => !boardReady.value && TRACKER_BADGES.includes(t);

  const uiFn = tv({
    slots: {
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      tab: 'px-3 py-1.5 rounded-lg text-[13px] font-medium capitalize transition-colors shrink-0',
      tabBadgeClass: 'ml-1 text-[10px]',
      // A badge-sized bar where the count will be: says "not read yet" without claiming a number.
      badgeLoading:
        'ml-1 inline-block h-2 w-3 rounded-sm bg-zinc-700 align-middle animate-pulse motion-reduce:animate-none',
      // A flex column so `main` can take whatever height the bar leaves — see `floor` below.
      page: 'min-h-screen flex flex-col bg-zinc-950 text-zinc-100 font-sans',
      /**
       * THE TABS ARE ALWAYS REACHABLE. Header and nav are pinned TOGETHER — the header alone used
       * to be `sticky` and the nav scrolled away under it, so on any tab long enough to scroll
       * (Tasks, Activity) the only way back to another tab was to scroll all the way up. The bar is
       * one sticky element rather than two so the nav never has to know the header's height, which
       * changes on its own as the status pills wrap.
       */
      bar: 'sticky top-0 z-10 bg-zinc-950/95 backdrop-blur',
      header: 'border-b border-zinc-800/70 px-4 py-3',
      headerRow: 'flex items-center justify-between gap-2 flex-wrap',
      brand: 'flex items-center gap-2 min-w-0',
      subtitle: 'text-xs text-zinc-400 truncate min-w-0 hidden sm:inline',
      pills: 'flex items-center gap-2 flex-wrap',
      // `flex-wrap`: this same shell also renders in the activity-bar view, too narrow for one row
      // of tabs — there they wrap onto more lines, so every tab stays in sight (no sideways scroll).
      nav: 'flex flex-wrap gap-1 px-4 py-3 border-b border-zinc-800/70',
      main: 'flex-1 px-4 py-4 space-y-4',
      // Floats over the dimmed folder being left, so nothing below moves when it comes and goes.
      opening:
        'fixed left-1/2 top-1/3 z-20 -translate-x-1/2 flex items-center gap-2 rounded-md border ' +
        'border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 shadow-lg',
      spinner: 'size-4 animate-spin text-sky-300',
      leaving: 'opacity-40 pointer-events-none transition-opacity',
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
      active: {
        true: { tab: 'bg-zinc-700 text-white' },
        false: { tab: 'text-zinc-400 hover:bg-zinc-800' },
      },
      kind: {
        prompt: { tabBadgeClass: STATUS_TEXT.question },
        count: { tabBadgeClass: 'text-zinc-300' },
      },
      /**
       * THE TAB HAS SOMETHING AT ITS FLOOR — the Tasks tab's capture box. `sticky bottom-0` only
       * pins it once the list overflows; on a short list it sat straight under the last row. A
       * flex column filling the panel lets the box take `mt-auto` and rest on the panel's bottom
       * edge either way. Tasks only: every other tab keeps plain block flow.
       */
      floor: {
        true: { main: 'flex flex-col' },
        false: {},
      },
    },
    defaultVariants: { tone: 'neutral', active: false, kind: 'count', floor: false },
  });

  const ui = uiFn();
</script>

<template>
  <!-- ONE delegated click for every `task:<id>` the markdown renderer paints: that markup is
       raw `v-html` and cannot carry a listener of its own (see `task-refs.ts`). -->
  <div
    :class="ui.page()"
    @click="handleTaskRefClick"
  >
    <div :class="ui.bar()">
      <!-- FIRST, above the header: the open folder frames every section below it. Absent until the
           host has restored the tabs. -->
      <FolderTabStrip
        v-if="snapshot.tabs?.length"
        :tabs="snapshot.tabs"
        :roots="snapshot.roots"
        :send="send"
      />
      <header :class="ui.header()">
        <div :class="ui.headerRow()">
          <div :class="ui.brand()">
            <span
              :class="ui.subtitle()"
              :title="snapshot.projectDir ?? ''"
              >{{ snapshot.projectDir }}</span
            >
          </div>
          <div :class="ui.pills()">
            <span
              v-for="p in headerPills"
              :key="p.key"
              :class="ui.pill({ tone: p.tone })"
              :title="p.title"
            >
              {{ p.text }}
            </span>
          </div>
        </div>
      </header>
      <SignedOutAlert
        :dev="snapshot.dev"
        :send="send"
      />

      <nav
        :class="ui.nav()"
        aria-label="Sections of the Progress panel"
      >
        <button
          v-for="t in tabs"
          :key="t.name"
          :class="ui.tab({ active: activeTab === t.name })"
          :title="t.title"
          :aria-label="
            badgeUnread(t.name)
              ? `${t.label} — not read yet`
              : badge(t.name).show
                ? `${t.label} — ${badge(t.name).count}: ${t.badgeTitle}`
                : t.label
          "
          :aria-current="activeTab === t.name ? 'page' : undefined"
          @click="openTab(t.name)"
        >
          {{ t.label }}
          <span
            v-if="badgeUnread(t.name)"
            :class="ui.badgeLoading()"
            :title="NOT_READ_TITLE"
          />
          <span
            v-else-if="badge(t.name).show"
            :class="ui.tabBadgeClass({ kind: badge(t.name).tone })"
            :title="t.badgeTitle"
            >{{ badge(t.name).count }}</span
          >
        </button>
      </nav>
    </div>

    <main
      :class="[ui.main({ floor: activeTab === 'tasks' }), opening && ui.leaving()]"
      :inert="!!opening"
    >
      <ErrorBanner
        v-if="displayError"
        :message="displayError"
        :sticky="!!snapshot.error"
        :unanswered="!snapshot.error && !liveError && refusalUnanswered"
        @retry="retryBoot"
        @dismiss="dismissError"
      />
      <ErrorBanner
        v-else-if="bootStalled"
        stall
        @retry="retryBoot"
      />

      <!-- KEPT ALIVE so a tab you leave keeps what you typed into it: the user asked that switching
           tabs never lose their inputs, and every box on every tab holds its words in its own
           component state, which an unmount throws away. -->
      <KeepAlive>
        <component
          :is="TAB_COMPONENTS[activeTab]"
          :snapshot="snapshot"
          :send="send"
        />
      </KeepAlive>
    </main>

    <div
      v-if="opening"
      role="status"
      :class="ui.opening()"
    >
      <svg
        :class="ui.spinner()"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <circle
          class="opacity-25"
          cx="12"
          cy="12"
          r="10"
          stroke="currentColor"
          stroke-width="4"
        />
        <path
          class="opacity-75"
          fill="currentColor"
          d="M4 12a8 8 0 0 1 8-8V0C5.373 0 0 5.373 0 12h4z"
        />
      </svg>
      Opening {{ opening }}…
    </div>

    <!-- ONE full-size image view for the whole panel, opened by whichever surface was clicked (a
         task card's attachments, a held question's file, a thumbnail under the capture box). It
         lives here rather than on the cards because only one image is ever up at a time and a
         `<dialog>` per row would be one more element in the DOM for every task on the board. -->
  </div>
</template>
