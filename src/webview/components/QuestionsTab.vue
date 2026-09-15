<script setup lang="ts">
  import { computed } from 'vue';
  import { tv } from 'tailwind-variants';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import QuestionCard from './QuestionCard.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const uiFn = tv({
    slots: {
      empty: 'text-xs text-zinc-600 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      list: 'space-y-2',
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

  const onAnswer = (payload: { questionId: string; taskId: string; answer: string }) =>
    props.send({
      type: 'parkAnswer',
      taskId: payload.taskId,
      questionId: payload.questionId,
      answer: payload.answer,
    });
</script>

<template>
  <div
    v-if="snapshot.questions.length === 0"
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
</template>
