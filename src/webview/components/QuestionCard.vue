<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { nextTick, ref } from 'vue';
  import type { BoardQuestion } from '../../shared/protocol.ts';
  import { previewOf, renderMarkdown } from '../md';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';

  const props = defineProps<{ question: BoardQuestion }>();

  const emit = defineEmits<{ answer: [{ questionId: string; taskId: string; answer: string }] }>();

  const expanded = ref(false);
  const answer = ref('');
  const answerRef = ref<HTMLTextAreaElement | null>(null);

  const submit = () => {
    const text = answer.value.trim();
    if (!text) return;
    emit('answer', { questionId: props.question.id, taskId: props.question.taskId, answer: text });
    answer.value = '';
    nextTick(() => autoGrow(answerRef.value));
  };

  // An answer is prose, often several sentences: Enter opens a line, the chord sends it. Same
  // rule as the task capture box.
  const handleKeydown = (e: KeyboardEvent) => {
    if (!isSubmitChord(e)) return;
    e.preventDefault();
    submit();
  };

  const chord = submitChordLabel();

  const uiFn = tv({
    slots: {
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      card: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3',
      head: 'flex items-center gap-2 flex-wrap mb-1.5',
      meta: 'text-[11px] text-zinc-500 font-mono',
      stem: 'block w-full text-left text-[13px] leading-relaxed text-zinc-300',
      full: 'md text-[13px] leading-relaxed',
      readMore: 'text-sky-400',
      verifyLabel: 'text-[10px] font-semibold text-zinc-500 uppercase tracking-wide mb-1',
      verify: 'md text-xs',
      verifyBlock: 'mt-2 border-l-2 border-zinc-700 pl-2',
      reply: 'flex gap-2 mt-2 min-w-0 items-start',
      input:
        'flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm resize-none overflow-y-auto',
      replyHint: 'mt-1 text-[11px] text-zinc-500',
      button:
        'shrink-0 px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-xs font-medium',
    },
    variants: {
      tone: {
        question: { pill: 'bg-violet-500/10 text-violet-300 border-violet-500/30' },
      },
    },
    defaultVariants: { tone: 'question' },
  });

  const ui = uiFn();
</script>

<template>
  <article :class="ui.card()">
    <div :class="ui.head()">
      <span
        :class="ui.pill()"
        title="Embedded question awaiting an answer — task is paused until answered"
        >question</span
      >
      <span
        :class="ui.meta()"
        :title="`Parked on task ${question.taskId} as question ${question.id}. That task stays still until this is answered.`"
        >{{ question.taskId.slice(0, 8) }} · {{ question.id }}</span
      >
    </div>

    <button
      v-if="!expanded"
      :class="ui.stem()"
      title="Show the whole question. It is shortened here so several questions fit on screen at once."
      aria-label="Read the full question"
      @click="expanded = true"
    >
      {{ previewOf(question.ask, 240) }}
      <span :class="ui.readMore()">{{
        question.ask.length > previewOf(question.ask, 240).length ? 'Read full…' : ''
      }}</span>
    </button>
    <div
      v-else
      :class="ui.full()"
      v-html="renderMarkdown(question.ask)"
    ></div>

    <div
      v-if="question.verify"
      :class="ui.verifyBlock()"
    >
      <div
        :class="ui.verifyLabel()"
        title="What your answer has to settle for the worker to be able to continue."
      >
        Done when
      </div>
      <div
        :class="ui.verify()"
        v-html="renderMarkdown(question.verify)"
      />
    </div>

    <div :class="ui.reply()">
      <!-- A textarea, not a one-line input: answers here run to paragraphs, and a box that grows
           as it is typed into shows what was written before it is sent. -->
      <textarea
        ref="answerRef"
        v-model="answer"
        :class="ui.input()"
        placeholder="Answer…"
        rows="1"
        style="min-height: 34px; max-height: 200px"
        aria-label="Your answer to this question"
        :title="`Answer in your own words — a sentence is enough. It is recorded on the question and the task it holds becomes workable again. ${chord} sends it, Enter starts a new line.`"
        @input="autoGrow(answerRef)"
        @keydown="handleKeydown"
      />
      <button
        :class="ui.button()"
        title="Record this answer on the question and let the task it was parked on continue."
        aria-label="Answer — record this answer and unblock the task"
        @click="submit"
      >
        Answer
      </button>
    </div>

    <div
      :class="ui.replyHint()"
      :title="`${chord} records the answer; Enter adds a line, so a longer answer can be written out first.`"
    >
      <b>{{ chord }}</b> records it · <b>Enter</b> starts a new line
    </div>
  </article>
</template>
