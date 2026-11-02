<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_PILL } from '../status-palette';
  import { computed, nextTick, ref, watch } from 'vue';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import type { BoardQuestion, BoardTask, CaptureAttachment } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { localImagePaths, mediaState, requestMedia } from '../attachment-media';
  import { openInEditor } from '../open-in-editor';
  import { previewOf, renderMarkdown } from '../md';
  import { focusedQuestionId, openQuestion, openTaskFromQuestion } from '../nav';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';
  import { attachmentOpenTitle, taskLinkTitle, taskTitleOf } from '../useBoard';
  import AnswerFiles from './AnswerFiles.vue';
  import AttachedFiles from './AttachedFiles.vue';
  import IdChip from './IdChip.vue';
  import SelectionToggle from './SelectionToggle.vue';

  /**
   * `task` IS THE WORK THIS DECISION IS ABOUT, and the card cannot be read without it. Resolved by
   * the tab out of `snapshot.tasks` rather than carried on the question, because it is already
   * there: a task holding an open question is in state `questions`, which `TASK_STATE_KIND`
   * (`src/tracker/db/tasks.ts`) counts as LIVE, and the board reads the live tasks and the open
   * questions inside the SAME transaction (`readBoard`). So the row is on every snapshot that
   * carries the question, and a second copy of the title on the wire would only be a second thing
   * to keep in step.
   */
  const props = defineProps<{ question: BoardQuestion; task?: BoardTask; siblings?: BoardQuestion[] }>();

  /** Screenshots the ask names by path, painted here so the user compares them where they answer. */
  const imagePaths = computed(() => localImagePaths(props.question.ask));
  watch(imagePaths, paths => paths.forEach(path => requestMedia(`file:${path}`)), { immediate: true });
  const imageSrc = (path: string): string | undefined => {
    const state = mediaState(`file:${path}`);
    return state?.status === 'ready' ? state.src : undefined;
  };
  const imageFailed = (path: string): string | undefined => {
    const state = mediaState(`file:${path}`);
    return state?.status === 'failed' ? state.message : undefined;
  };

  // `restore` travels WITH the answer: the box empties on the click, and the tab that sends it puts
  // the words back here — in this card's own box — if the host refuses them.
  const emit = defineEmits<{
    answer: [
      {
        questionId: string;
        taskId: string;
        answer: string;
        attachments: CaptureAttachment[];
        restore: (text: string) => void;
      },
    ];
  }>();

  const expanded = ref(false);
  const answer = ref('');
  const answerRef = ref<HTMLTextAreaElement | null>(null);
  const files = ref<CaptureAttachment[]>([]);
  const filesRef = ref<InstanceType<typeof AnswerFiles> | null>(null);

  const submit = () => {
    const text = answer.value.trim();
    const sent = files.value;
    // Files alone are an answer too; the host names them as its words.
    if (!text && sent.length === 0) return;
    emit('answer', {
      questionId: props.question.id,
      taskId: props.question.taskId,
      answer: text,
      attachments: sent,
      restore: restored => {
        answer.value = restored;
        files.value = [...sent, ...files.value];
        nextTick(() => autoGrow(answerRef.value));
      },
    });
    answer.value = '';
    files.value = [];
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

  /**
   * THE READER IS BEING INTERRUPTED FOR A DECISION, so the card has to say what the decision is
   * about. Before this it said `efdqt9dq · qbyhb1i` and nothing else — the first 8 characters of
   * two ids — and the only way to find out what was being decided was to match the id against the
   * Tasks tab by eye.
   */
  const taskName = computed(() => (props.task ? taskTitleOf(props.task) : props.question.taskId));

  /**
   * THE CONTEXT THE QUESTION WAS ASKED IN (user, 2026-10-20: _"I can not recover the context where
   * I asked it … I need to be able to travel the context"_). Every link here goes through
   * `openTaskFromQuestion`, so the Tasks tab offers the way back to this card. A task missing from
   * the snapshot is still a link: the Tasks tab fetches a task it does not carry, and says so by id
   * when there is none.
   */
  const openOwnTask = () => openTaskFromQuestion(props.question.taskId, props.question);
  const openParent = () => props.task?.parent && openTaskFromQuestion(props.task.parent.id, props.question);
  const hasContext = computed(
    () => !!props.task || !!props.question.missingAttachments?.length || !!props.siblings?.length,
  );

  /** Sent here by a sibling's link or by the Tasks tab's way back: scroll in and take focus. */
  const cardRef = ref<HTMLElement | null>(null);
  const focused = computed(() => focusedQuestionId.value === props.question.id);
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

  /**
   * KEYED ON THIS QUESTION. The box empties on the click and the words are held for a refusal
   * (`sendTyped`), so while the host is answering there is nothing on screen saying the answer went
   * anywhere — this is what says it. Only this card's button goes quiet; a second question on the
   * same tab stays answerable.
   */
  const busy = computed(() => isBusy(controlKey('parkAnswer', props.question.id)));

  const uiFn = tv({
    slots: {
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      // A WORKER IS STOPPED UNTIL THIS IS ANSWERED — the lead rung, one per card, and the only
      // thing on the tab at this weight. The answered cards below sit on the quiet rung.
      card: `${SURFACE.lead} space-y-0 outline-none`,
      focusedCard: 'ring-2 ring-sky-500/60',
      head: 'flex items-center gap-2 flex-wrap mb-1.5',
      /**
       * WHAT THE DECISION IS ABOUT, in words, and the way into it. Second only to the question
       * itself: it is read before the stem, because the stem makes no sense without it. Underlined
       * in the quiet zinc the worker-row chip uses, so it reads as a link without competing with
       * the violet pill beside it.
       */
      taskLink:
        'min-w-0 flex-1 truncate text-left text-xs text-zinc-200 hover:text-sky-300 underline underline-offset-2 decoration-zinc-700',
      // The ids are how a question is traced back to its task. Tertiary: findable, never read first.
      meta: 'shrink-0 text-[11px] text-zinc-450 font-mono',
      // THE QUESTION ITSELF, which is the whole reason this screen exists and was set two tiers
      // down — 13px zinc-300, quieter than the violet chip above it and the same size as the
      // keyboard hint under the answer box.
      stem: `block w-full text-left text-sm leading-relaxed text-zinc-100 ${PROSE_MEASURE}`,
      full: `md text-sm leading-relaxed text-zinc-100 ${PROSE_MEASURE}`,
      readMore: 'text-sky-400',
      verifyLabel: `${HEADING.group} mb-1`,
      verify: 'md text-xs',
      verifyBlock: 'mt-2 border-l-2 border-zinc-700 pl-2',
      // WHERE THE QUESTION CAME FROM. Below the decision, quiet: read when the stem is not enough.
      context: 'mt-2 space-y-1.5 border-l-2 border-zinc-800 pl-2 text-xs text-zinc-400',
      contextLabel: HEADING.group,
      message: `md text-xs text-zinc-300 line-clamp-4 ${PROSE_MEASURE}`,
      contextLink: 'text-left text-zinc-300 hover:text-sky-300 underline underline-offset-2 decoration-zinc-700',
      missing: 'font-mono text-[11px] text-zinc-450',
      siblings: 'space-y-0.5',
      reply: 'flex gap-2 mt-2 min-w-0 items-start',
      input:
        'flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-500 text-sm resize-none overflow-y-auto',
      replyHint: 'mt-1 text-[11px] text-zinc-450',
      button: `shrink-0 ${BTN.primary} disabled:cursor-progress`,
    },
    variants: {
      tone: {
        question: { pill: STATUS_PILL.question },
      },
    },
    defaultVariants: { tone: 'question' },
  });

  const ui = uiFn();
</script>

<template>
  <article
    ref="cardRef"
    tabindex="-1"
    :aria-label="`Question: ${question.ask}`"
    :class="[ui.card(), focused ? ui.focusedCard() : '']"
  >
    <div :class="ui.head()">
      <span
        :class="ui.pill()"
        title="Embedded question awaiting an answer — task is paused until answered"
        >question</span
      >
      <!-- THE WORK THIS DECISION IS ABOUT. A question card used to identify its task by eight
           characters of hex and nothing else, so the reader was asked to decide something the card
           never named. It is a LINK to the task for the same reason a worker row's chip is: once
           the name raises a question of its own, reading the task is the next thing wanted. -->
      <button
        type="button"
        :class="ui.taskLink()"
        :title="taskLinkTitle(question.taskId, taskName)"
        :aria-label="`Open the task this question is about: ${taskName}`"
        @click="openOwnTask"
      >
        {{ taskName }}
      </button>
      <span
        :class="ui.meta()"
        :title="`Parked on task ${question.taskId} as question ${question.id}. That task stays still until this is answered.`"
        ><IdChip
          kind="task"
          :id="question.taskId"
          :label="question.taskId.slice(0, 8)"
        />
        · {{ question.id }}</span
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
      v-if="imagePaths.length"
      class="my-4 flex flex-col items-center gap-6"
    >
      <figure
        v-for="path in imagePaths"
        :key="path"
        class="m-0 max-w-full text-center"
      >
        <button
          v-if="imageSrc(path)"
          type="button"
          class="mx-auto block p-0 border-0 bg-transparent cursor-zoom-in"
          :title="attachmentOpenTitle(path)"
          :aria-label="`Open ${path} in the editor`"
          @click="openInEditor({ name: path, path })"
        >
          <img
            :src="imageSrc(path)"
            :alt="path"
            class="max-h-96 max-w-full rounded border border-zinc-700"
          />
        </button>
        <figcaption class="mt-2 text-xs text-zinc-400 break-all">{{ imageFailed(path) ?? path }}</figcaption>
      </figure>
    </div>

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

    <div
      v-if="hasContext"
      :class="ui.context()"
    >
      <template v-if="task?.messages?.length">
        <div
          :class="ui.contextLabel()"
          title="The message this question's task was filed from — what was said, verbatim."
        >
          Asked from
        </div>
        <div
          v-for="message in task.messages"
          :key="message.id"
        >
          <div
            :class="ui.message()"
            v-html="renderMarkdown(message.text)"
          />
          <span :class="ui.missing()">{{ message.id }}</span>
        </div>
      </template>
      <div v-else-if="task">
        Filed by Claude, from no message of yours.
        <template v-if="task.parent">
          Part of
          <button
            type="button"
            :class="ui.contextLink()"
            :title="taskLinkTitle(task.parent.id, task.parent.summary)"
            :aria-label="`Open the task it is part of: ${task.parent.summary}`"
            @click="openParent"
          >
            {{ task.parent.summary }}</button
          >.
        </template>
      </div>
      <AttachedFiles
        v-if="task?.attachments?.length"
        :files="task.attachments"
      />
      <ul v-if="question.missingAttachments?.length">
        <li
          v-for="id in question.missingAttachments"
          :key="id"
          :class="ui.missing()"
          title="The task points at this file, but it was deleted since."
        >
          {{ id }} — file no longer exists
        </li>
      </ul>
      <template v-if="siblings?.length">
        <div
          :class="ui.contextLabel()"
          title="Other questions parked on the same task, still waiting on you."
        >
          Other questions on this task
        </div>
        <ul :class="ui.siblings()">
          <li
            v-for="other in siblings"
            :key="other.id"
          >
            <button
              type="button"
              :class="ui.contextLink()"
              :aria-label="`Go to the other question on this task: ${other.ask}`"
              @click="openQuestion(other.id)"
            >
              {{ previewOf(other.ask, 120) }}
            </button>
          </li>
        </ul>
      </template>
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
        @paste="filesRef?.paste($event)"
        @dragover="filesRef?.dragOver($event)"
        @drop="filesRef?.drop($event)"
      />
      <button
        :class="ui.button()"
        :disabled="busy"
        :aria-busy="busy"
        :title="
          busy
            ? BUSY_TITLE
            : 'Record this answer on the question and let the task it was parked on continue.'
        "
        :aria-label="
          busy
            ? 'Recording your answer — waiting for the board'
            : 'Answer — record this answer and unblock the task'
        "
        @click="submit"
      >
        {{ busy ? 'Recording…' : 'Answer' }}
      </button>
    </div>

    <AnswerFiles
      ref="filesRef"
      v-model="files"
    />

    <div
      :class="ui.replyHint()"
      :title="`${chord} records the answer; Enter adds a line, so a longer answer can be written out first.`"
    >
      <b>{{ chord }}</b> records it · <b>Enter</b> starts a new line
      <SelectionToggle class="ml-1" />
    </div>
  </article>
</template>
