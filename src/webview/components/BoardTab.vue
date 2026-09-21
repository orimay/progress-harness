<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { isBlocked } from '../ownership';
  import { isReady } from '../useBoard';
  import ActivityPanel from './ActivityPanel.vue';
  import CountsGrid from './CountsGrid.vue';
  import RightNowPanel from './RightNowPanel.vue';
  import TrackerRootPicker from './TrackerRootPicker.vue';
  import WindowBlocked from './WindowBlocked.vue';

  /**
   * THE BOARD, in the order the questions actually get asked:
   *
   *   1. WHERE am I?        — which folder's tracker this is (every number below is read in it)
   *   2. HOW MUCH is there? — the tracker's counts, each one saying what it counts, starting with
   *                            the task split. It sits above the lanes because it is the state the
   *                            lanes are working ON: how big the pool is, and how much of it this
   *                            window has finished, is the question a glance at the board asks.
   *   3. WHAT is happening? — is a worker running, and the one control that starts or stops it
   *   4. WHAT has been done?— the activity feed: every worker start/return and the workers' own
   *                            progress, findings and decisions, stamped and newest first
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
   * 1 STAYS. The folder picker is not a control ON the blocked board — it is what names the folder
   * the block is ABOUT, and it is the only way this window can go and work a different folder
   * instead. Taking it away would leave a window whose only way out is to be closed, which is the
   * opposite of what a second window open on a busy folder is for.
   */
  defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const uiFn = tv({
    slots: {
      section: 'space-y-4',
      hint: 'rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-[13px] text-amber-200',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.section()">
    <!-- FIRST on the tab: every count below it is only meaningful once the folder it counts is
         named, and picking the folder is how the user moves between projects. -->
    <TrackerRootPicker
      :snapshot="snapshot"
      :send="send"
    />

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

      <CountsGrid :counts="snapshot.counts" />

      <RightNowPanel
        :lane="snapshot.lane"
        :agents="snapshot.agents"
        :tasks="snapshot.tasks"
        @set-paused="send({ type: 'setPaused', paused: $event })"
        @stop-workers="send({ type: 'stopWorkers' })"
        @stop-other-sessions="send({ type: 'stopOtherSessions' })"
        @look-again="send({ type: 'lookAgain', role: $event })"
      />

      <ActivityPanel :events="snapshot.activity ?? []" />
    </template>
  </div>
</template>
