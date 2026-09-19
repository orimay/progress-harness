<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { sendTyped } from '../board-store';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import QuestionCard from './QuestionCard.vue';
  import SkeletonRows from './SkeletonRows.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const uiFn = tv({
    slots: {
      empty: 'text-xs text-zinc-600 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      list: 'space-y-2',
      heading: 'text-[11px] uppercase tracking-wide text-zinc-500 mt-4 mb-2',
      note: 'text-xs bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3 space-y-1',
      noteAsk: 'text-zinc-400',
      noteAnswer: 'text-zinc-200 whitespace-pre-wrap',
      ack: 'text-[11px] text-zinc-400 hover:text-zinc-100 underline underline-offset-2 disabled:opacity-40 disabled:no-underline disabled:cursor-progress',
      answered: 'text-xs bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3 space-y-1',
      answeredWho: 'text-[11px] uppercase tracking-wide text-zinc-600',
      more: 'text-[11px] text-zinc-600 mt-2',
    },
  });

  const ui = uiFn();

  /** Questions sorted oldest-first, so new arrivals append at the bottom instead of shoving the
   * list down. Defense-in-depth: the backend already sorts this way, but re-sorting client-side
   * ensures ordering holds even if a snapshot were built from multiple sources. Questions without
   * `askedAt` (legacy, or from a backend that doesn't stamp them) sort first. */
  const sortedQuestions = computed(() =>
    [...props.snapshot.questions].sort((a, b) => {
      const aMs = a.askedAt ? new Date(a.askedAt).getTime() : 0;
      const bMs = b.askedAt ? new Date(b.askedAt).getTime() : 0;
      if (aMs !== bMs) return aMs - bMs;
      return a.id.localeCompare(b.id); // tie-break by question id for determinism
    }),
  );

  /** The OTHER direction: things the user asked Claude, already answered, still on the board until
   * the user acknowledges them. `notes` is optional-safe because an older host can push a snapshot
   * that predates the field. */
  const sortedNotes = computed(() =>
    [...(props.snapshot.notes ?? [])].sort((a, b) => {
      const aMs = a.answeredAt ? new Date(a.answeredAt).getTime() : 0;
      const bMs = b.answeredAt ? new Date(b.answeredAt).getTime() : 0;
      if (aMs !== bMs) return aMs - bMs;
      return a.id.localeCompare(b.id);
    }),
  );

  const onAnswer = (payload: {
    questionId: string;
    taskId: string;
    answer: string;
    restore: (text: string) => void;
  }) =>
    sendTyped(
      {
        type: 'parkAnswer',
        taskId: payload.taskId,
        questionId: payload.questionId,
        answer: payload.answer,
      },
      payload.answer,
      payload.restore,
    );

  /** THE OTHER END OF A QUESTION'S LIFE: resolved, unacknowledged, newest first. `questions`
   * above is a queue the user works from the front of; this is a feed of decisions already made,
   * so the most recent one reads first. Optional-safe for an older host, like `notes`. */
  const answeredQuestions = computed(() =>
    [...(props.snapshot.answeredQuestions ?? [])].sort((a, b) => {
      const aMs = a.resolvedAt ? new Date(a.resolvedAt).getTime() : 0;
      const bMs = b.resolvedAt ? new Date(b.resolvedAt).getTime() : 0;
      if (aMs !== bMs) return bMs - aMs;
      return a.id.localeCompare(b.id);
    }),
  );

  const onAcknowledge = (noteId: string) => props.send({ type: 'acknowledgeNote', noteId });

  /**
   * KEYED BY THE ROW, not by the list. Acknowledging removes the row optimistically, so the only
   * moment this state is visible is a host slow to answer — and then exactly one row has to say it
   * is waiting, not every Acknowledge button on the tab.
   */
  const noteBusy = (noteId: string) => isBusy(controlKey('acknowledgeNote', noteId));
  const questionBusy = (questionId: string) =>
    isBusy(controlKey('acknowledgeQuestion', questionId));

  const onAcknowledgeQuestion = (payload: { questionId: string; taskId: string }) =>
    props.send({ type: 'acknowledgeQuestion', ...payload });
</script>

<template>
  <!-- Not-read-yet is not the same as nothing-to-answer; see the same split on the Tasks tab. -->
  <template v-if="!boardReady">
    <div
      :class="ui.empty()"
      :title="NOT_READ_TITLE"
    >
      Reading this folder’s tracker…
    </div>
    <SkeletonRows
      :count="2"
      label="Reading the questions waiting on you"
    />
  </template>
  <div
    v-else-if="snapshot.questions.length === 0"
    :class="ui.empty()"
    title="No worker is waiting on a decision from you right now. When one parks a question, it appears here and its task stops until you answer."
  >
    No open questions.
  </div>
  <div
    v-else
    :class="ui.list()"
  >
    <QuestionCard
      v-for="q in sortedQuestions"
      :key="q.id"
      :question="q"
      @answer="onAnswer"
    />
  </div>

  <template v-if="sortedNotes.length > 0">
    <div
      :class="ui.heading()"
      title="Things YOU asked Claude, already answered. Acknowledging one takes it off this board — the answer stays readable in the tracker."
    >
      Answers for you
    </div>
    <div :class="ui.list()">
      <div
        v-for="n in sortedNotes"
        :key="n.id"
        :class="ui.note()"
      >
        <div :class="ui.noteAsk()">{{ n.ask }}</div>
        <div :class="ui.noteAnswer()">{{ n.answer }}</div>
        <button
          type="button"
          :class="ui.ack()"
          :disabled="noteBusy(n.id)"
          :aria-busy="noteBusy(n.id)"
          :title="
            noteBusy(n.id)
              ? BUSY_TITLE
              : 'Take this off the board. The answer is not deleted — it stays readable in the tracker.'
          "
          :aria-label="
            noteBusy(n.id)
              ? 'Taking this answer off the board — waiting for the board'
              : 'Acknowledge'
          "
          @click="onAcknowledge(n.id)"
        >
          {{ noteBusy(n.id) ? 'Acknowledging…' : 'Acknowledge' }}
        </button>
      </div>
    </div>
  </template>

  <template v-if="answeredQuestions.length > 0">
    <div
      :class="ui.heading()"
      title="Decisions already made — your own answers, and resolutions a worker settled on recorded evidence. Acknowledging one takes it off this board; the question and its answer stay readable in the tracker."
    >
      Answered questions
    </div>
    <div :class="ui.list()">
      <div
        v-for="q in answeredQuestions"
        :key="q.id"
        :class="ui.answered()"
      >
        <div :class="ui.noteAsk()">{{ q.ask }}</div>
        <div
          v-if="q.answer"
          :class="ui.noteAnswer()"
        >
          {{ q.answer }}
        </div>
        <template v-if="q.settled">
          <div :class="ui.answeredWho()">settled on evidence — not your words</div>
          <div :class="ui.noteAnswer()">{{ q.settled }}</div>
        </template>
        <button
          type="button"
          :class="ui.ack()"
          :disabled="questionBusy(q.id)"
          :aria-busy="questionBusy(q.id)"
          :title="
            questionBusy(q.id)
              ? BUSY_TITLE
              : 'Take this off the board. Nothing is deleted — the question and its answer stay on their task.'
          "
          :aria-label="
            questionBusy(q.id)
              ? 'Taking this question off the board — waiting for the board'
              : 'Acknowledge'
          "
          @click="onAcknowledgeQuestion({ questionId: q.id, taskId: q.taskId })"
        >
          {{ questionBusy(q.id) ? 'Acknowledging…' : 'Acknowledge' }}
        </button>
      </div>
    </div>
    <div
      v-if="(snapshot.answeredQuestionsMore ?? 0) > 0"
      :class="ui.more()"
    >
      {{ snapshot.answeredQuestionsMore }} older answered question(s) not shown — acknowledge these
      to see the next ones.
    </div>
  </template>
</template>
