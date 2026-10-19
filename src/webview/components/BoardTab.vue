<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { ref } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { BTN } from '../hierarchy';
  import { isBlocked } from '../ownership';
  import { isReady } from '../useBoard';
  import ActivityDialog from './ActivityDialog.vue';
  import ActivityPanel from './ActivityPanel.vue';
  import FlowTab from './FlowTab.vue';
  import RightNowPanel from './RightNowPanel.vue';
  import WindowBlocked from './WindowBlocked.vue';

  /**
   * THE BOARD, in the order the questions actually get asked:
   *
   *   1. WHERE am I?        — the active folder tab (`FolderTabStrip`, above every section in
   *                            `App.vue`); every number below is read in it
   *   2. HOW MUCH is there? — the Flow graph: every task count standing at its stop along the
   *                            pipeline. USER, 2026-10-02: Flow "does all 'Tasks in this folder'
   *                            does, but better", so it took that tile group's place; USER,
   *                            2026-10-02, also took the message and question tiles under it,
   *                            which only repeated its own stops. It sits above
   *                            the lanes because it is the state the lanes are working ON.
   *   3. WHAT is happening? — is a worker running, and the one control that starts or stops it
   *   4. WHAT has been done?— THE FEED, open, at the foot of the tab. USER, 2026-09-24: it belongs
   *                            "always open on the board". This reverses the 2026-09-22 reading of
   *                            _"who needs this wall shown by default?"_, which put it behind a
   *                            dialog: the wall the question was about is the one nobody could
   *                            escape, not the log itself, and a board that says a worker is
   *                            running and nothing about what it has done answers half a question.
   *                            The dialog stays as the door to the PAST — it walks back past this
   *                            window's own feed into the tracker's work log as the reader scrolls,
   *                            which a panel fed by the snapshot cannot do.
   *
   * There is no "model for the next worker" block any more: model and effort are chosen per lane on
   * the Profiles tab, and a second set of pickers here was the same setting painted twice.
   *
   * The old order put the six bare counts second and split "what is happening" across a `Lane`
   * row near the top and a `Workers` list at the very bottom, so the answer to the first thing
   * anyone wants to know was in two places with unrelated content between them.
   *
   * WHEN ANOTHER WINDOW IS WORKING THIS FOLDER, 2-4 are replaced by `WindowBlocked` and its one
   * control. Not disabled in place: a greyed-out Continue next to live counts reads as a board that
   * is broken, rather than one that belongs to somebody else.
   *
   * 1 STAYS. The folder tabs are not a control ON the blocked board — it is what names the folder
   * the block is ABOUT, and it is the only way this window can go and work a different folder
   * instead. Taking it away would leave a window whose only way out is to be closed, which is the
   * opposite of what a second window open on a busy folder is for.
   */
  defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  /** Whether the activity log is open. Owned here because the button that opens it lives here;
   *  the dialog element's own `close` (the button, `Esc`, the backdrop) puts it back. */
  const activityOpen = ref(false);

  const uiFn = tv({
    slots: {
      section: 'space-y-4',
      hint: 'rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-[13px] text-amber-200',
      activity: BTN.secondary,
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.section()">
    <WindowBlocked
      v-if="isBlocked(snapshot.ownership)"
      :ownership="snapshot.ownership!"
      @take-over="send({ type: 'takeOverFolder' })"
    />

    <template v-else>
      <section
        v-if="!isReady(snapshot.dev)"
        :class="ui.hint()"
        title="Workers run through an account on a CLI installed on this machine, on a model you pick. Until the triage and task lanes have both, this board can show work but cannot start any."
      >
        The triage and task lanes are not ready to run. Open the <b>Profiles</b> tab, add a Claude
        Code / opencode account, and give each of those lanes an account <b>and a model</b>.
      </section>

      <FlowTab
        :snapshot="snapshot"
        embedded
      />

      <RightNowPanel
        :lane="snapshot.lane"
        :agents="snapshot.agents"
        :tasks="snapshot.tasks"
        :counts="snapshot.counts"
        @set-paused="send({ type: 'setPaused', paused: $event })"
        @stop-workers="send({ type: 'stopWorkers' })"
        @stop-other-sessions="send({ type: 'stopOtherSessions' })"
        @open-root="send({ type: 'setTrackerRoot', dir: $event, preview: true })"
        @look-again="send({ type: 'lookAgain', role: $event })"
        @retry-model="send({ type: 'retryModel', profile: $event.profile, ...($event.model ? { model: $event.model } : {}) })"
      />

      <!-- THIS WINDOW'S FEED, open. The button beside it is not a second copy: it opens the same
           list walked backwards into the tracker's work log, which is older than this window. -->
      <ActivityPanel :events="snapshot.activity ?? []" />

      <button
        type="button"
        :class="ui.activity()"
        title="Walk further back than this window: the same log, loading older entries out of the tracker's work log as you scroll."
        @click="activityOpen = true"
      >
        Earlier activity ({{ snapshot.activity?.length ?? 0 }} in this window so far)
      </button>

      <ActivityDialog
        :open="activityOpen"
        :events="snapshot.activity ?? []"
        @close="activityOpen = false"
      />
    </template>
  </div>
</template>
