<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref, watch } from 'vue';
  import type { ActivityEvent } from '../../shared/protocol.ts';
  import {
    activityHistory,
    activityHistoryFailure,
    activityHistoryStatus,
    loadOlderActivity,
    mergeActivity,
    oldestStamp,
    openActivityHistory,
  } from '../activity-history';
  import { BTN, HEADING } from '../hierarchy';
  import ActivityPanel from './ActivityPanel.vue';

  /**
   * THE ACTIVITY LOG, ON DEMAND, WALKING BACKWARDS.
   *
   * USER, 2026-09-22: _"who needs this wall shown by default? a dialog may reveal with scroll
   * loader the log, now to past"_. Two things in one sentence, and both are here:
   *
   *   1. IT IS NOT ON THE BOARD ANY MORE. The feed used to sit open under the lanes — a few hundred
   *      lines of other people's sentences between the reader and everything else on the tab. It is
   *      behind this dialog now, and the board carries one button that says how many lines are in
   *      it.
   *   2. IT REACHES THE PAST. What the snapshot carries is THIS WINDOW's feed: it starts empty when
   *      the window opens and holds 300 lines (`extension/activity.ts`). Scrolling to the bottom
   *      here asks the host for the page BELOW the oldest line on screen, read out of the tracker's
   *      own `work_log` — the durable record those same lines were written to — so the walk keeps
   *      going past the moment this window opened rather than stopping at it.
   *
   * A NATIVE `<dialog>`, opened with `showModal()`: the focus trap, the `Esc` key and the backdrop
   * are the platform's, not three more things to get wrong. `@close` fires for every way it can be
   * dismissed (the button, `Esc`, a form submit), so the parent's open flag follows the element
   * rather than the other way round.
   */
  const props = defineProps<{ open: boolean; events: ActivityEvent[] }>();
  const emit = defineEmits<{ close: [] }>();

  const el = ref<HTMLDialogElement | null>(null);
  const scroller = ref<HTMLElement | null>(null);

  /** This window's feed and the pages read back from the tracker, as one ordered list. */
  const lines = computed(() => mergeActivity(props.events, activityHistory.value));

  /**
   * How close to the bottom counts as "the reader is asking for more". Generous on purpose: a page
   * that only starts loading once the last line is flush with the edge arrives after the scroll has
   * already stopped, which reads as the log ending.
   */
  const NEAR_BOTTOM_PX = 160;

  const askForOlder = (): void => {
    loadOlderActivity(oldestStamp(lines.value));
  };

  const onScroll = (): void => {
    const box = scroller.value;
    if (!box) return;
    if (box.scrollHeight - box.scrollTop - box.clientHeight > NEAR_BOTTOM_PX) return;
    askForOlder();
  };

  /**
   * A LIST TOO SHORT TO SCROLL STILL HAS TO LOAD. Nothing fires a scroll event in a box whose
   * content fits, so the first page — and any page that lands without filling the viewport — would
   * leave the reader looking at four lines and no way to ask for more. `loadOlderActivity` is the
   * one that decides when to stop, so this cannot run away: it returns immediately while a page is
   * in flight and once the host has said there is no more.
   *
   * MEASURED IN A BROWSER, 2026-09-22: a CLOSED `<dialog>` is `display: none`, so this box reports
   * `scrollHeight === clientHeight === 0` and "does it fit?" answers YES for a list of any length.
   * The watcher below fires the moment the first snapshot lands, so the board pulled the WHOLE
   * history at boot with nobody having opened anything — the exact thing this task exists to stop.
   * Hence both guards: not while closed, and never off a box that has not been laid out.
   */
  const fillViewport = (): void => {
    if (!props.open) return;
    const box = scroller.value;
    if (!box || box.clientHeight === 0 || box.scrollHeight > box.clientHeight) return;
    if (lines.value.length > 0) askForOlder();
  };

  watch(
    () => props.open,
    async open => {
      const dialog = el.value;
      if (!dialog) return;
      if (open) {
        dialog.showModal();
        // Every opening is a fresh read: a window left open for a day must not page through a
        // history frozen at the moment it was first looked at.
        openActivityHistory();
      } else if (dialog.open) {
        dialog.close();
      }
      await nextTick();
      if (open) fillViewport();
    },
  );

  watch(lines, async () => {
    if (!props.open) return;
    await nextTick();
    fillViewport();
  });

  const uiFn = tv({
    slots: {
      /** `m-auto` is not decoration: a modal `<dialog>` centres itself through `margin: auto`, and
       *  Tailwind's preflight resets every margin to 0 — measured in Chromium, the dialog opened
       *  pinned to the top-left corner of the window with the board showing beside it. */
      dialog:
        'm-auto w-[min(860px,92vw)] h-[min(720px,86vh)] p-0 rounded-xl border border-zinc-700 bg-zinc-900 text-zinc-100 backdrop:bg-black/60',
      frame: 'flex flex-col h-full',
      head: 'flex items-baseline gap-2 flex-wrap border-b border-zinc-800 px-4 py-3',
      title: HEADING.lead,
      hint: 'text-[11px] text-zinc-400 flex-1',
      close: `${BTN.secondary} shrink-0`,
      body: 'flex-1 overflow-y-auto px-4 py-3',
      foot: 'pt-3 text-[11px] text-zinc-450',
      failed: 'pt-3 text-[11px] text-rose-300',
      retry: `${BTN.secondary} ml-2`,
    },
  });

  const ui = uiFn();
</script>

<template>
  <dialog
    ref="el"
    :class="ui.dialog()"
    aria-label="Activity log — what the workers have done, newest first, loading further into the past as you scroll"
    @close="emit('close')"
  >
    <!-- NOTHING IS RENDERED WHILE IT IS SHUT. A `<dialog>` stays in the document either way, so a
         body that is always built is a few hundred rows of other people's sentences sitting in the
         board's DOM — invisible, and still the wall this task took off the board. -->
    <div
      v-if="open"
      :class="ui.frame()"
    >
      <div :class="ui.head()">
        <h2
          :class="ui.title()"
          title="Every worker start and return, every lane change, and the workers' own progress, findings and decisions — stamped, newest first."
        >
          Activity log
        </h2>
        <span
          :class="ui.hint()"
          title="The newest lines are this window's own feed. Everything below them is read back out of each task's work log, which is permanent — scroll down and the log keeps going into the past."
        >
          newest first · scroll for older
        </span>
        <button
          type="button"
          :class="ui.close()"
          title="Close the activity log and go back to the board. Nothing is lost: the lines are read from each task's own work log and will be here again."
          @click="emit('close')"
        >
          Close
        </button>
      </div>

      <div
        ref="scroller"
        :class="ui.body()"
        @scroll="onScroll"
      >
        <ActivityPanel :events="lines" />

        <p
          v-if="activityHistoryStatus === 'loading'"
          :class="ui.foot()"
          title="Reading the next page of work-log entries from the tracker."
        >
          Loading earlier activity…
        </p>
        <p
          v-else-if="activityHistoryStatus === 'reachedEnd'"
          :class="ui.foot()"
          title="Every work-log entry this tracker holds for the tasks it was asked about is on screen. There is nothing older to load."
        >
          That is the whole log.
        </p>
        <p
          v-else-if="activityHistoryStatus === 'failed'"
          :class="ui.failed()"
        >
          Could not read earlier activity — {{ activityHistoryFailure }}
          <button
            type="button"
            :class="ui.retry()"
            title="Ask the tracker for the next page of earlier activity again."
            @click="openActivityHistory()"
          >
            Try again
          </button>
        </p>
      </div>
    </div>
  </dialog>
</template>
