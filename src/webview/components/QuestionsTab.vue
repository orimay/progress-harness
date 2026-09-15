<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import QuestionCard from './QuestionCard.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const uiFn = tv({
    slots: {
      empty: 'text-xs text-zinc-600 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      list: 'space-y-2',
      heading: 'text-[11px] uppercase tracking-wide text-zinc-500 mt-4 mb-2',
      note: 'text-xs bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3 space-y-1',
      noteAsk: 'text-zinc-400',
      noteAnswer: 'text-zinc-200 whitespace-pre-wrap',
      ack: 'text-[11px] text-zinc-400 hover:text-zinc-100 underline underline-offset-2',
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

  const onAnswer = (payload: { questionId: string; taskId: string; answer: string }) =>
    props.send({
      type: 'parkAnswer',
      taskId: payload.taskId,
      questionId: payload.questionId,
      answer: payload.answer,
    });

  const onAcknowledge = (noteId: string) => props.send({ type: 'acknowledgeNote', noteId });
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
          title="Take this off the board. The answer is not deleted — it stays readable in the tracker."
          @click="onAcknowledge(n.id)"
        >
          Acknowledge
        </button>
      </div>
    </div>
  </template>
</template>
