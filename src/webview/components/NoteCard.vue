<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref, watch } from 'vue';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import type { BoardNote } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { renderMarkdown } from '../md';
  import { focusedNoteId } from '../nav';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';
  import { parseNoteFollowUp } from '../../shared/follow-up.ts';
  import AttachedFiles from './AttachedFiles.vue';
  import FollowUpMessage from './FollowUpMessage.vue';
  import SelectionToggle from './SelectionToggle.vue';

  /**
   * ONE ANSWER CLAUDE GAVE THE USER, and the three things they can do with it: ask something back,
   * make work out of it, or be done with it.
   *
   * A CARD RATHER THAN MARKUP INSIDE `AnswersTab.vue`, which is where this lived until the follow-up
   * box arrived. The box needs its own text and its own textarea element PER NOTE, and a `v-for`
   * cannot hold per-row state in a `ref` — it would need a map keyed by note id, re-derived on every
   * render, to say what one component says by existing. `QuestionsTab`/`QuestionCard` split for
   * exactly this reason and this is the same split on the other direction of the conversation.
   *
   * The INTENTS stay in the tab (`@acknowledge` / `@follow-up` / `@make-task`), like
   * `QuestionCard`'s `@answer`:
   * one place on the tab sends, and `restore` travels with the words so a refusal puts them back in
   * THIS card's box rather than into a banner the user would have to retype from.
   */
  const props = defineProps<{ note: BoardNote }>();

  /** Sent here by a follow-up's "Open that answer": scroll in and take focus. */
  const cardRef = ref<HTMLElement | null>(null);
  const focused = computed(() => focusedNoteId.value === props.note.id);
  watch(
    focused,
    on => {
      if (!on) return;
      void nextTick(() => {
        cardRef.value?.scrollIntoView?.({ block: 'center' });
        cardRef.value?.focus();
      });
    },
    { immediate: true },
  );

  const emit = defineEmits<{
    acknowledge: [noteId: string];
    followUp: [{ noteId: string; ask: string; restore: (text: string) => void }];
    makeTask: [{ noteId: string; ask: string; restore: (text: string) => void }];
  }>();

  /** A follow-up sent from another answer card: its own component says the files, so the list
   *  below would say them twice. */
  const isFollowUp = computed(() =>
    (props.note.messages ?? []).some(m => parseNoteFollowUp(m.text) !== null),
  );

  const ask = ref('');
  const askRef = ref<HTMLTextAreaElement | null>(null);

  /**
   * ONE BOX, TWO THINGS TO SEND. Both take whatever is in it and empty it, and both put it back
   * where the reader left it if the host refuses — so the only difference between them is which
   * intent the words go out as, and that is exactly the choice the two buttons offer.
   *
   * ASKING NEEDS WORDS and MAKING A TASK DOES NOT: a question with nothing in front of it is not a
   * question, but the answer above is already the subject of the work, so an empty box is a reader
   * saying "this one" and nothing more. Hence the guard on one and not the other.
   */
  const send = (what: 'followUp' | 'makeTask') => {
    const text = ask.value.trim();
    if (what === 'followUp' && !text) return;
    const payload = {
      noteId: props.note.id,
      ask: text,
      restore: (restored: string) => {
        ask.value = restored;
        nextTick(() => autoGrow(askRef.value));
      },
    };
    if (what === 'followUp') emit('followUp', payload);
    else emit('makeTask', payload);
    ask.value = '';
    nextTick(() => autoGrow(askRef.value));
  };

  // A follow-up is prose, like an answer: Enter opens a line, the chord sends it (see `textbox.ts`).
  // The chord asks — the box's own placeholder leads with the question, and filing work is the
  // deliberate press of the two.
  const handleKeydown = (e: KeyboardEvent) => {
    if (!isSubmitChord(e)) return;
    e.preventDefault();
    send('followUp');
  };

  const chord = submitChordLabel();

  /**
   * KEYED BY THE ROW, and one key per control. Acknowledging removes the row optimistically, so the
   * only moment that state shows is a host slow to answer — and then exactly one row says it is
   * waiting. The follow-up and the task are SEPARATE keys on the same row: sending one must not
   * grey out the two beside it, because all three are different writes and none implies another.
   */
  const ackBusy = computed(() => isBusy(controlKey('acknowledgeNote', props.note.id)));
  const askBusy = computed(() => isBusy(controlKey('followUpNote', props.note.id)));
  const taskBusy = computed(() => isBusy(controlKey('createTaskFromNote', props.note.id)));

  const uiFn = tv({
    slots: {
      // THE LEAD RUNG, one per card: this screen exists for these.
      note: `${SURFACE.lead} space-y-2 outline-none`,
      focusedNote: 'ring-2 ring-sky-500/60',
      askLabel: `${HEADING.group} mb-0.5`,
      ask: `md text-xs text-zinc-400 ${PROSE_MEASURE}`,
      answerLabel: `${HEADING.group} mb-0.5`,
      answer: `md text-sm leading-relaxed text-zinc-100 ${PROSE_MEASURE}`,
      // WRAPS, and the basis is what makes it: with two buttons beside the box, a 300px sidebar
      // left the box 78px wide — a paragraph typed three characters at a time. `basis-40` is the
      // width below which the buttons drop to their own line instead (measured: box 78px -> 234px
      // at that width), while a wide editor tab still has room for all three on one line and keeps
      // the row it has always had. `min-w-0` stays, so the box can still shrink under its basis
      // when it is alone on a line and the panel is narrower still.
      reply: 'flex flex-wrap gap-2 min-w-0 items-start',
      input:
        'flex-1 basis-40 min-w-0 px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-500 text-sm resize-none overflow-y-auto',
      send: `shrink-0 ${BTN.primary} disabled:cursor-progress`,
      // Beside Ask rather than down in the foot with Acknowledge: it reads the same box, and a
      // control that silently consumes what you typed has to sit where you typed it. Secondary,
      // because asking is the commoner move on an answer you have just read.
      makeTask: `shrink-0 ${BTN.secondary} disabled:cursor-progress`,
      // The keyboard hint and Acknowledge share a line: both are things to do with the card, and
      // the hint belongs beside the box it describes rather than above the button.
      foot: 'flex items-baseline justify-between gap-3 text-[11px] text-zinc-450',
      ack: 'shrink-0 text-[11px] text-zinc-400 hover:text-zinc-100 underline underline-offset-2 disabled:opacity-40 disabled:no-underline disabled:cursor-progress',
    },
  });

  const ui = uiFn();
</script>

<template>
  <article
    ref="cardRef"
    tabindex="-1"
    :aria-label="`Claude’s answer to: ${note.ask}`"
    :class="[ui.note(), focused ? ui.focusedNote() : '']"
  >
    <div>
      <div
        :class="ui.askLabel()"
        title="What you asked — your own words, as they were recorded."
      >
        You asked
      </div>
      <!-- The user's own message(s) when the note's task was filed from them; else the recorded ask. -->
      <template v-if="note.messages?.length">
        <FollowUpMessage
          v-for="message in note.messages"
          :key="message.id"
          :text="message.text"
          :prose-class="ui.ask()"
          :files="note.attachments"
        />
      </template>
      <div
        v-else
        :class="ui.ask()"
        v-html="renderMarkdown(note.ask)"
      />
      <AttachedFiles
        v-if="note.attachments?.length && !isFollowUp"
        class="mt-1.5"
        :files="note.attachments"
      />
    </div>
    <div>
      <div
        :class="ui.answerLabel()"
        title="Claude’s answer to it. This is the reply you are being shown — nothing here is something you wrote."
      >
        Claude answered
      </div>
      <div
        :class="ui.answer()"
        v-html="renderMarkdown(note.answer)"
      />
    </div>

    <!-- ASK SOMETHING BACK, OR MAKE WORK OF IT. The answer is rarely the end of it, and until this
         box existed the only way to reply was the Tasks tab's capture box, where nothing said which
         answer it was about. Both buttons send what is in the box and carry this note with it, so
         either can be read on its own; only the second one files work. -->
    <div :class="ui.reply()">
      <textarea
        ref="askRef"
        v-model="ask"
        :class="ui.input()"
        placeholder="Ask, or describe work…"
        rows="1"
        style="min-height: 34px; max-height: 200px"
        aria-label="Your follow-up question about this answer, or what a task made from it should do"
        :title="`Write about this answer in your own words — a question to Ask, or what the work is for Make a task. Either way it is queued with the question and answer above it. ${chord} asks, Enter starts a new line; Make a task works with this box empty too.`"
        @input="autoGrow(askRef)"
        @keydown="handleKeydown"
      />
      <button
        :class="ui.send()"
        :disabled="askBusy"
        :aria-busy="askBusy"
        :title="
          askBusy
            ? BUSY_TITLE
            : 'Send this follow-up. It is queued with this answer for context — Claude reads it and either answers it or files it as work.'
        "
        :aria-label="
          askBusy
            ? 'Sending your follow-up — waiting for the board'
            : 'Ask — send this follow-up about this answer'
        "
        @click="send('followUp')"
      >
        {{ askBusy ? 'Sending…' : 'Ask' }}
      </button>
      <button
        :class="ui.makeTask()"
        :disabled="taskBusy"
        :aria-busy="taskBusy"
        :title="
          taskBusy
            ? BUSY_TITLE
            : 'Turn this answer into work. The question and the answer above go with it, so the task is grounded in them — add a line first if you want to say which part of it to do. It stays on this list until you acknowledge it.'
        "
        :aria-label="
          taskBusy
            ? 'Filing a task from this answer — waiting for the board'
            : 'Make a task — file work grounded in this answer'
        "
        @click="send('makeTask')"
      >
        {{ taskBusy ? 'Filing…' : 'Make a task' }}
      </button>
    </div>

    <div :class="ui.foot()">
      <span
        :title="`${chord} sends the follow-up; Enter adds a line, so a longer one can be written out first. Filing a task is the button, so it is never one keystroke away.`"
      >
        <b>{{ chord }}</b> asks · <b>Enter</b> starts a new line
        <SelectionToggle class="ml-1" />
      </span>
      <button
        type="button"
        :class="ui.ack()"
        :disabled="ackBusy"
        :aria-busy="ackBusy"
        :title="
          ackBusy
            ? BUSY_TITLE
            : 'Take this off the board. The answer is not deleted — it stays readable in the tracker.'
        "
        :aria-label="
          ackBusy ? 'Taking this answer off the board — waiting for the board' : 'Acknowledge'
        "
        @click="emit('acknowledge', note.id)"
      >
        {{ ackBusy ? 'Acknowledging…' : 'Acknowledge' }}
      </button>
    </div>
  </article>
</template>
