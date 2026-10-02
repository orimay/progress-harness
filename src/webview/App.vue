<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_PILL, STATUS_TEXT } from './status-palette';
  import { computed, onMounted, ref } from 'vue';
  import type { HostMessage } from '../shared/protocol.ts';
  import { acceptActivityHistory } from './activity-history';
  import { acceptMedia } from './attachment-media';
  import { acceptLinkedTask } from './linked-task';
  import { acceptEditorSelection } from './editor-selection';
  import { acceptFinishedTasks } from './finished-tasks';
  import { applyFrame, board, send } from './board-store';
  import { boardReady, NOT_READ_TITLE, settingsReady } from './boot';
  import { acceptHostMessage, onIntentFailure } from './bridge';
  import AllTasksTab from './components/AllTasksTab.vue';
  import AnswersTab from './components/AnswersTab.vue';
  import BoardTab from './components/BoardTab.vue';
  import ErrorBanner from './components/ErrorBanner.vue';
  import FindingsTab from './components/FindingsTab.vue';
  import FolderTabStrip from './components/FolderTabStrip.vue';
  import ImagePreviewDialog from './components/ImagePreviewDialog.vue';
  import ProfilesTab from './components/ProfilesTab.vue';
  import QuestionsTab from './components/QuestionsTab.vue';
  import SkillsTab from './components/SkillsTab.vue';
  import TasksTab from './components/TasksTab.vue';
  import GuidanceTab from './components/GuidanceTab.vue';
  import { acceptGuidance } from './guidance';
  import { activeTab, openTab, type TabName } from './nav';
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
    skills: SkillsTab,
    profiles: ProfilesTab,
  };

  // What is PAINTED: the host's last snapshot with the user's unanswered changes folded over it.
  const snapshot = board;

  /** See the comment at its use: the host's cold-open budget is 12s, so this must exceed it. */
  const BOOT_STALL_MS = 15_000;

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
  const displayError = computed(() => snapshot.value.error ?? liveError.value ?? refusal.value);
  const dismissError = () => {
    liveError.value = null;
    refusal.value = null;
  };

  onMounted(() => {
    // A refusal that no caller is awaiting still has to be seen: the host answers a tracked intent
    // with `intentFailed` instead of the old `error` frame, so the banner is fed from here.
    onIntentFailure(message => {
      refusal.value = message;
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
      // One task a link opened that the snapshot does not carry (done or archived).
      acceptLinkedTask(ev.data);
      // Both board frames go through one door: a whole snapshot, or a patch on top of the last one
      // (see `applyFrame` — a patch that cannot be trusted asks for a whole board instead of being
      // folded, and the board stays as it was until that arrives).
      if (ev.data.type === 'snapshot' || ev.data.type === 'patch') {
        if (!applyFrame(ev.data)) return;
        settingsReady.value = true;
        // The settings-only first frame paints what needs no tracker; everything else waits.
        if (snapshot.value.trackerPending) return;
        receivedSnapshot.value = true;
        boardReady.value = true;
        bootStalled.value = false;
        if (!snapshot.value.error) liveError.value = null;
      } else if (ev.data.type === 'error') {
        liveError.value = ev.data.message;
      }
    });
    send({ type: 'boot' });
    // LONGER THAN THE HOST'S OWN BUDGET. `boundedSnapshot()` gives a cold daemon open 12s before it
    // gives up and sends a snapshot carrying the reason; a webview that cried "stalled" at 8s was
    // calling a normal cold start a failure, every time.
    window.setTimeout(() => {
      if (!receivedSnapshot.value) bootStalled.value = true;
    }, BOOT_STALL_MS);
  });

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
    if (snapshot.value.trackerPending)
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

  const uiFn = tv({
    slots: {
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      tab: 'px-3 py-1.5 rounded-lg text-[13px] font-medium capitalize transition-colors shrink-0',
      tabBadgeClass: 'ml-1 text-[10px]',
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
      title: 'text-base font-bold tracking-tight whitespace-nowrap',
      subtitle: 'text-xs text-zinc-400 truncate min-w-0 hidden sm:inline',
      pills: 'flex items-center gap-2 flex-wrap',
      // `overflow-x-auto`: this same shell also renders in the activity-bar view, which is narrow
      // enough that the four tabs do not fit — there they scroll sideways instead of disappearing.
      nav: 'flex gap-1 px-4 py-3 overflow-x-auto border-b border-zinc-800/70',
      main: 'flex-1 px-4 py-4 space-y-4',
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
            <h1
              :class="ui.title()"
              title="Progress Harness — runs agent workers against the task tracker of one folder on this machine, and shows what they are doing."
            >
              Progress Harness
            </h1>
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

      <nav
        :class="ui.nav()"
        aria-label="Sections of the Progress Harness panel"
      >
        <button
          v-for="t in tabs"
          :key="t.name"
          :class="ui.tab({ active: activeTab === t.name })"
          :title="t.title"
          :aria-label="
            badge(t.name).show ? `${t.label} — ${badge(t.name).count}: ${t.badgeTitle}` : t.label
          "
          :aria-current="activeTab === t.name ? 'page' : undefined"
          @click="openTab(t.name)"
        >
          {{ t.label }}
          <span
            v-if="badge(t.name).show"
            :class="ui.tabBadgeClass({ kind: badge(t.name).tone })"
            :title="t.badgeTitle"
            >{{ badge(t.name).count }}</span
          >
        </button>
      </nav>
    </div>

    <main :class="ui.main({ floor: activeTab === 'tasks' })">
      <ErrorBanner
        v-if="displayError"
        :message="displayError"
        :sticky="!!snapshot.error"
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

    <!-- ONE full-size image view for the whole panel, opened by whichever surface was clicked (a
         task card's attachments, a held question's file, a thumbnail under the capture box). It
         lives here rather than on the cards because only one image is ever up at a time and a
         `<dialog>` per row would be one more element in the DOM for every task on the board. -->
    <ImagePreviewDialog />
  </div>
</template>
