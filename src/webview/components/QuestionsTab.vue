<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, ref } from 'vue';
  import type { BoardAnsweredQuestion, BoardSnapshot, CaptureAttachment, WebviewIntent } from '../../shared/protocol.ts';
  import { sendTyped } from '../board-store';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { selectionFlag } from '../editor-selection';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import { renderMarkdown } from '../md';
  import { answeredNewestFirst, pageOf } from '../useBoard';
  import AttachedFiles from './AttachedFiles.vue';
  import QuestionCard from './QuestionCard.vue';
  import SkeletonRows from './SkeletonRows.vue';

  /**
   * THE OPEN QUEUE FIRST, THEN THE USER'S OWN ANSWERED QUESTIONS.
   *
   * The queue is questions a worker parked FOR the user, still waiting on them — each one a worker
   * stopped on, so it leads. Under it, read-only, every question the user already answered, newest
   * answer first (user, 2026-10-05: _"questions section should have my answered questions in desc
   * datetime order"_), so they can find their own response. That reverses the 2026-09-22 removal of
   * the answered list only in part: what the user objected to then was having to ACKNOWLEDGE their
   * own answers, and there is still no acknowledge control here. Claude's replies to things the user
   * asked live on their own tab (`AnswersTab.vue`).
   */
  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const uiFn = tv({
    slots: {
      empty: 'text-xs text-zinc-450 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      list: 'space-y-3',
      heading: `${HEADING.panel} mt-5 mb-2`,
      answered: SURFACE.quiet,
      answeredHead: 'flex items-baseline gap-2 text-[11px] text-zinc-450',
      answeredTask: 'min-w-0 flex-1 truncate text-zinc-400',
      label: HEADING.group,
      prose: `md text-sm leading-relaxed text-zinc-200 ${PROSE_MEASURE}`,
      retracted: 'line-through opacity-60',
      pager: 'mt-3 flex items-center gap-2 text-[11px] text-zinc-450',
      pageBtn: BTN.secondary,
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

  const onAnswer = (payload: {
    questionId: string;
    taskId: string;
    answer: string;
    attachments: CaptureAttachment[];
    restore: (text: string) => void;
  }) =>
    sendTyped(
      {
        type: 'parkAnswer',
        taskId: payload.taskId,
        questionId: payload.questionId,
        answer: payload.answer,
        ...(payload.attachments.length > 0 ? { attachments: payload.attachments } : {}),
        // Fixed at the press: the host may handle it after a folder switch.
        ...(props.snapshot.root ? { root: props.snapshot.root } : {}),
        ...selectionFlag(),
      },
      payload.answer,
      payload.restore,
    );

  /**
   * THE TASK EACH QUESTION IS PARKED ON, so the card can name it instead of printing an id. Built
   * once for the list rather than searched per card, and read off the snapshot the tab is already
   * given: a task with an open question is live, so it is on the same snapshot as the question.
   */
  const taskById = computed(() => new Map(props.snapshot.tasks.map(t => [t.id, t])));

  const answered = computed(() => answeredNewestFirst(props.snapshot.answeredQuestions ?? []));

  /** Reader's page of the answered list. Clamped by `pageOf`, so a shrinking list never paints empty. */
  const answeredAt = ref(0);
  const answeredView = computed(() => pageOf(answered.value, answeredAt.value));
  const turnPage = (by: number) => {
    answeredAt.value = answeredView.value.page + by;
  };

  /** Date and minute, in the reader's locale: two answers on the same day still need an order. */
  const stampLabel = (at: string): string => {
    const d = new Date(at);
    return Number.isNaN(d.getTime())
      ? at
      : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  const answerLabel = (q: BoardAnsweredQuestion): string =>
    q.answerRetractedTo ? 'Your answer — retracted' : 'Your answer';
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
      :task="taskById.get(q.taskId)"
      :siblings="sortedQuestions.filter(o => o.taskId === q.taskId && o.id !== q.id)"
      @answer="onAnswer"
    />
  </div>

  <template v-if="boardReady && answered.length > 0">
    <h3
      :class="ui.heading()"
      title="Every question you answered, newest answer first. Read-only: a recorded answer is never rewritten."
    >
      Answered questions
    </h3>
    <ul :class="ui.list()">
      <li
        v-for="q in answeredView.items"
        :key="q.id"
        :class="ui.answered()"
      >
        <div :class="ui.answeredHead()">
          <span
            :class="ui.answeredTask()"
            :title="`Task ${q.taskId}`"
          >{{ q.taskTitle }}</span>
          <time
            v-if="q.answeredAt"
            :datetime="q.answeredAt"
          >{{ stampLabel(q.answeredAt) }}</time>
        </div>
        <div
          :class="ui.prose()"
          v-html="renderMarkdown(q.ask)"
        />
        <div :class="ui.label()">
          {{ answerLabel(q) }}
        </div>
        <div
          :class="[ui.prose(), q.answerRetractedTo ? ui.retracted() : '']"
          v-html="renderMarkdown(q.answer)"
        />
        <AttachedFiles
          v-if="q.attachments?.length"
          :files="q.attachments"
        />
      </li>
    </ul>
    <nav
      v-if="answeredView.pages > 1"
      :class="ui.pager()"
      aria-label="Pages of answered questions"
    >
      <button
        type="button"
        :class="ui.pageBtn()"
        :disabled="answeredView.page === 0"
        title="Show newer answered questions"
        @click="turnPage(-1)"
      >
        Newer
      </button>
      <span>Page {{ answeredView.page + 1 }} of {{ answeredView.pages }}</span>
      <button
        type="button"
        :class="ui.pageBtn()"
        :disabled="answeredView.page === answeredView.pages - 1"
        title="Show older answered questions"
        @click="turnPage(1)"
      >
        Older
      </button>
    </nav>
  </template>
</template>
