<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { sendTyped } from '../board-store';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { selectionFlag } from '../editor-selection';
  import { focusedNoteId } from '../nav';
  import NoteCard from './NoteCard.vue';
  import SkeletonRows from './SkeletonRows.vue';

  /**
   * WHAT CLAUDE SAID BACK TO YOU — the one direction of the conversation the user is actually
   * waiting on, and it now has a tab of its own.
   *
   * USER, 2026-09-22: _"I was expecting to see (and acknowledge) YOUR ANSWERS TO MY QUESTIONS, not
   * the other way round. … Maybe even in a separate tab."_ These answers used to be a section
   * headed "Answers for you" on the Questions tab, below the open queue and below a longer list of
   * the user's OWN past answers waiting to be acknowledged — so the reply to a question they asked
   * was the third thing on a screen whose first two were things they had already dealt with. The
   * section was not unclear; it was buried, and the tab it was buried on is addressed to the other
   * direction entirely.
   *
   * A note is `{"page":"note"}` — a worker's answer to something the user asked it. It stays here
   * until acknowledged, which takes it off the board and deletes nothing.
   *
   * THREE THINGS CAN BE DONE WITH ONE, and the last two arrived together — USER, 2026-09-22
   * (msg:u0x00pgrrjj6g1wvtl6j): _"Harness 'Answers for you' has responses from LLM, but there's no
   * way for me to ask followup questions (or trigger a task from there, if LLM sees my response
   * leads to it)"_. Acknowledging was the whole of what a card offered, so the only reply to an
   * answer was to leave this tab and retype the context into the Tasks tab's capture box. Each card
   * now carries a box and two buttons (see `NoteCard.vue`): Ask sends a question back, Make a task
   * files the work the answer leads to. NEITHER acknowledges — asking something back, or making
   * work out of an answer, is not being done with it.
   */
  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const uiFn = tv({
    slots: {
      empty: 'text-xs text-zinc-450 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      list: 'space-y-3',
    },
  });

  const ui = uiFn();

  /** Oldest first, so a new answer appends at the bottom instead of shoving the list down — the
   *  same rule the open-question queue is read by. Optional-safe: an older host can push a
   *  snapshot that predates the field. */
  const sortedNotes = computed(() =>
    [...(props.snapshot.notes ?? [])].sort((a, b) => {
      const aMs = a.answeredAt ? new Date(a.answeredAt).getTime() : 0;
      const bMs = b.answeredAt ? new Date(b.answeredAt).getTime() : 0;
      if (aMs !== bMs) return aMs - bMs;
      return a.id.localeCompare(b.id);
    }),
  );

  /** "Open that answer" on a follow-up whose answer was acknowledged since: say so, not nothing. */
  const linkedGone = computed(
    () => !!focusedNoteId.value && !(props.snapshot.notes ?? []).some(n => n.id === focusedNoteId.value),
  );

  const onAcknowledge = (noteId: string) => props.send({ type: 'acknowledgeNote', noteId });

  /**
   * A follow-up goes through `sendTyped` and `parkAnswer` does not differ: the box empties on the
   * click, and a host that refuses the words gets them put BACK in that card's box rather than
   * losing a paragraph the user just wrote.
   */
  const onFollowUp = (payload: {
    noteId: string;
    ask: string;
    restore: (text: string) => void;
  }) =>
    sendTyped(
      { type: 'followUpNote', noteId: payload.noteId, ask: payload.ask, ...selectionFlag() },
      payload.ask,
      payload.restore,
    );

  /**
   * THE ANSWER LEADS TO WORK. The same door and the same restore-on-refusal as a follow-up — what
   * differs is the intent, and with it the words the host composes: this one says outright that it
   * is work to file, so triage writes a task instead of answering with another note.
   *
   * `ask` is allowed to be empty here (`NoteCard` does not guard it): the note is the subject, and
   * the press is the instruction.
   */
  const onMakeTask = (payload: {
    noteId: string;
    ask: string;
    restore: (text: string) => void;
  }) =>
    sendTyped(
      { type: 'createTaskFromNote', noteId: payload.noteId, ask: payload.ask, ...selectionFlag() },
      payload.ask,
      payload.restore,
    );
</script>

<template>
  <div
    v-if="boardReady && linkedGone"
    :class="[ui.empty(), 'mb-3']"
  >
    The answer you opened was already acknowledged, so it is no longer listed here. Its question and answer stay quoted in your follow-up.
  </div>
  <!-- Not-read-yet is not the same as nothing-to-read; see the same split on the Tasks tab. -->
  <template v-if="!boardReady">
    <div
      :class="ui.empty()"
      :title="NOT_READ_TITLE"
    >
      Reading this folder’s tracker…
    </div>
    <SkeletonRows
      :count="2"
      label="Reading the answers waiting for you"
    />
  </template>
  <div
    v-else-if="sortedNotes.length === 0"
    :class="ui.empty()"
    title="Nothing you asked Claude is waiting on you to read. When a worker answers something you asked it, the answer appears here until you acknowledge it."
  >
    No answers waiting for you.
  </div>
  <div
    v-else
    :class="ui.list()"
  >
    <NoteCard
      v-for="n in sortedNotes"
      :key="n.id"
      :note="n"
      @acknowledge="onAcknowledge"
      @follow-up="onFollowUp"
      @make-task="onMakeTask"
    />
  </div>
</template>
