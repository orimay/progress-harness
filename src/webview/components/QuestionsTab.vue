<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { sendTyped } from '../board-store';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { selectionFlag } from '../editor-selection';
  import QuestionCard from './QuestionCard.vue';
  import SkeletonRows from './SkeletonRows.vue';

  /**
   * ONE DIRECTION ONLY: questions a worker parked FOR the user, still waiting on them.
   *
   * USER, 2026-09-22: _"I don't need to see what I answered here, and don't need to acknowledge
   * that."_ This tab used to carry two more lists under the queue: Claude's replies to things the
   * user had asked, and — under a heading of its own — every resolution of Claude's own questions
   * the user had not acknowledged, each with an Acknowledge button. The second was the complaint: a
   * decision the user had already made was handed back as a fresh item to clear, beside decisions
   * that actually needed making, and it outnumbered them. It is gone from the board entirely — the
   * questions and the answers are still on their tasks, where `TaskRow.vue` shows every one of them
   * in the state the terminal prints. The first list moved to its own tab (`AnswersTab.vue`).
   *
   * So everything on this tab is now a thing a worker is stopped on. There is no second rung left
   * to compete with it, which is why the queue no longer needs one.
   */
  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const uiFn = tv({
    slots: {
      empty: 'text-xs text-zinc-450 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      list: 'space-y-3',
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
    restore: (text: string) => void;
  }) =>
    sendTyped(
      {
        type: 'parkAnswer',
        taskId: payload.taskId,
        questionId: payload.questionId,
        answer: payload.answer,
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
      @answer="onAnswer"
    />
  </div>
</template>
