<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref } from 'vue';
  import type {
    BoardSnapshot,
    BoardTask,
    CaptureAttachment,
    WebviewIntent,
  } from '../../shared/protocol.ts';
  import { sendIntent } from '../board-store';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { reportIntentFailure } from '../bridge';
  import { createCaptureQueue } from '../capture-queue';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { focusedTaskId } from '../nav';
  import { attachmentsFromPaste, humanSize, previewUrl } from '../paste-images';
  import { moveIntent, moveNeighbour, sortTasksForList } from '../task-order';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';
  import SkeletonRows from './SkeletonRows.vue';
  import TaskRow from './TaskRow.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const newAsk = ref('');
  const textareaRef = ref<HTMLTextAreaElement | null>(null);
  // Images pasted into the box, shown as thumbnails under it until the task is filed. They travel
  // WITH the capture and the host puts them in the tracker database (user ruling q9ia45k).
  const attachments = ref<CaptureAttachment[]>([]);

  // The list order and the arrows come from ONE module, so an arrow always names the row the
  // reader actually sees next to this one — see `task-order.ts`.
  const sortedTasks = computed(() => sortTasksForList(props.snapshot.tasks));

  // Reordering is a write like any other, and one made against a list that has not been read is
  // made against `EMPTY_BOARD` — there is nothing to reorder and nowhere to file it.
  const canMove = (task: BoardTask, step: -1 | 1) =>
    boardReady.value && !!moveNeighbour(sortedTasks.value, task, step);

  const move = (task: BoardTask, step: -1 | 1) => {
    const intent = moveIntent(sortedTasks.value, task, step);
    if (intent) props.send(intent);
  };

  // The words are shown as a queued capture until triage has had a moment with them, and handed
  // back to the box if the host refuses the write — see `capture-queue.ts` for why this is not a
  // provisional TASK row.
  const captures = createCaptureQueue({ send: sendIntent, onFailure: reportIntentFailure });
  const captureEntries = captures.entries;

  const createTask = () => {
    const ask = newAsk.value.trim();
    // An image with no words is still a task worth filing — the picture IS the ask. Only an empty
    // box files nothing.
    if (!ask && attachments.value.length === 0) return;
    const pasted = attachments.value;
    captures.file(
      {
        type: 'createTask',
        ask: ask || 'See the attached image.',
        ...(pasted.length > 0 ? { attachments: pasted } : {}),
      },
      // Refused: put back what the READER typed (not the stand-in sentence an image-only capture
      // is filed under) and the images with it, so nothing they wrote is lost to a failed write.
      () => {
        newAsk.value = newAsk.value.trim() === '' ? ask : newAsk.value;
        attachments.value = [...pasted, ...attachments.value];
        void nextTick(() => autoResize());
      },
    );
    newAsk.value = '';
    attachments.value = [];
    nextTick(() => autoResize());
  };

  /**
   * Paste with an image on the clipboard attaches it instead of dropping it. Pasted TEXT is left
   * alone — `attachmentsFromPaste` answers empty for it and the browser's own paste proceeds, so
   * copying a paragraph in still works exactly as before.
   */
  const handlePaste = async (e: ClipboardEvent) => {
    const found = await attachmentsFromPaste(e.clipboardData, attachments.value.length);
    if (found.length === 0) return;
    e.preventDefault();
    attachments.value = [...attachments.value, ...found];
  };

  const removeAttachment = (index: number) => {
    attachments.value = attachments.value.filter((_, i) => i !== index);
  };

  const autoResize = () => autoGrow(textareaRef.value);

  // Enter types a new line — it is a description box, not a chat prompt. The chord files it.
  const handleKeydown = (e: KeyboardEvent) => {
    if (!isSubmitChord(e)) return;
    e.preventDefault();
    createTask();
  };

  const chord = submitChordLabel();

  // In the script rather than the template: the sentence carries an apostrophe AND the attribute is
  // double-quoted, which no inline expression can hold both of.
  const captureTitle = computed(() =>
    boardReady.value
      ? "File what you typed as a new task in this folder's tracker."
      : NOT_READ_TITLE,
  );

  /** One capture box, one key: a second press while the first filing is unanswered would file the
   *  same words twice (the box has already emptied, so there is nothing on screen to say it did). */
  const captureBusy = computed(() => isBusy(controlKey('createTask')));

  const uiFn = tv({
    slots: {
      capture: 'flex gap-2 min-w-0 items-start',
      textarea:
        'flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm resize-none overflow-y-auto disabled:opacity-50 disabled:cursor-not-allowed',
      button:
        'shrink-0 px-3 py-1.5 rounded-lg bg-zinc-700 hover:bg-zinc-600 text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed',
      captureHint: '-mt-2 text-[11px] text-zinc-500',
      thumbs: 'flex flex-wrap gap-2 mt-2',
      thumb:
        'relative group rounded-lg border border-zinc-800 bg-zinc-900 p-1 flex items-center gap-2',
      thumbImg: 'h-12 w-12 object-cover rounded-md',
      thumbMeta: 'text-[11px] text-zinc-400 pr-1 max-w-40 truncate',
      thumbDrop:
        'shrink-0 px-1.5 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-300',
      queued:
        'rounded-xl border border-dashed border-zinc-700 bg-zinc-900/40 p-3 text-xs text-zinc-400 flex items-start gap-2',
      queuedMark: 'shrink-0 text-zinc-500',
      queuedWords: 'min-w-0 flex-1 truncate',
      empty: 'text-xs text-zinc-600 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
    },
  });

  const ui = uiFn();
</script>

<template>
  <!-- The box starts one line tall and grows as it is typed into, so a placeholder carrying the
       keys would be CLIPPED mid-sentence. The keys are a caption under the box instead, where
       they stay readable while typing too. -->
  <div :class="ui.capture()">
    <textarea
      ref="textareaRef"
      v-model="newAsk"
      :class="ui.textarea()"
      :disabled="!boardReady"
      :placeholder="boardReady ? 'Describe a new task…' : 'Reading this folder\u2019s tracker…'"
      rows="1"
      style="min-height: 38px; max-height: 200px"
      aria-label="New task — describe the work in your own words"
      :title="
        boardReady
          ? `Type what you want done, in your own words. It is filed as a new task in the folder named on the Board tab; a triage worker turns it into a proper task with acceptance criteria. ${chord} files it, Enter starts a new line.`
          : NOT_READ_TITLE
      "
      @input="autoResize"
      @keydown="handleKeydown"
      @paste="handlePaste"
    />
    <!-- Disabled until the first snapshot: filing a task is the one intent that MAY CREATE a
         `.guide/` tracker (`createTrackerForWrite`), and before the board knows its root that
         folder would be whatever activation happened to resolve. -->
    <button
      type="button"
      :disabled="!boardReady || captureBusy"
      :aria-busy="captureBusy"
      :class="ui.button()"
      :title="captureBusy ? BUSY_TITLE : captureTitle"
      :aria-label="
        captureBusy
          ? 'Filing the task — waiting for the board'
          : 'Capture — file this text as a new task'
      "
      @click="createTask"
    >
      {{ captureBusy ? 'Filing…' : 'Capture' }}
    </button>
  </div>

  <!-- Pasted images, before the task is filed: visible proof the paste landed, and a way to take
       one back off. They are sent with the capture and stored in the tracker's database. -->
  <div
    v-if="attachments.length > 0"
    :class="ui.thumbs()"
  >
    <div
      v-for="(a, i) in attachments"
      :key="`${a.name}-${i}`"
      :class="ui.thumb()"
      :title="`${a.name} — ${a.mime}, ${humanSize(a.data.length * 0.75)}. Stored with the task when you capture it.`"
    >
      <img
        :src="previewUrl(a)"
        :alt="`Pasted image ${i + 1}: ${a.name}`"
        :class="ui.thumbImg()"
      />
      <span :class="ui.thumbMeta()">{{ a.name }}</span>
      <button
        :class="ui.thumbDrop()"
        :aria-label="`Remove pasted image ${a.name}`"
        title="Take this image back off the task."
        @click="removeAttachment(i)"
      >
        ✕
      </button>
    </div>
  </div>

  <div
    :class="ui.captureHint()"
    :title="`${chord} files the task straight away; Enter adds a line, so a longer description can be typed out first and the box grows to fit it.`"
  >
    <b>{{ chord }}</b> files it · <b>Enter</b> starts a new line · <b>paste</b> attaches an image
  </div>

  <!-- Just captured: the words are queued for triage, which is what turns them into a task with
       an id and acceptance criteria. Said in those words rather than painted as a task row, because
       the task the tracker ends up with is not this text under a temporary id. -->
  <div
    v-for="c in captureEntries"
    :key="c.id"
    :class="ui.queued()"
    :title="
      c.filed
        ? 'Captured. A triage worker turns this into a task with acceptance criteria — it appears in the list then, and counts as unprocessed until it does.'
        : 'Filing this capture…'
    "
  >
    <span
      :class="ui.queuedMark()"
      aria-hidden="true"
      >{{ c.filed ? '✓' : '…' }}</span
    >
    <span :class="ui.queuedWords()">
      {{ c.filed ? 'Captured — waiting for triage:' : 'Filing:' }} {{ c.words }}
    </span>
  </div>

  <!-- THREE STATES, NOT TWO. "No tasks yet" over a tracker nobody has read yet is the same lie the
       zero counts were: nothing is known at that point, including whether the list is empty. -->
  <template v-if="!boardReady">
    <div
      :class="ui.empty()"
      :title="NOT_READ_TITLE"
    >
      Reading this folder’s tracker…
    </div>
    <SkeletonRows
      :count="3"
      label="Reading the task list"
    />
  </template>
  <div
    v-else-if="snapshot.tasks.length === 0"
    :class="ui.empty()"
    title="This folder's tracker holds no tasks yet. Type one above, or point the board at another folder on the Board tab."
  >
    No tasks yet.
  </div>

  <!-- `focused` is the task a link on another tab sent the reader to: it opens expanded and
       scrolls itself into view, so following a worker's task never lands on a closed row halfway
       down a long list. -->
  <TaskRow
    v-for="t in sortedTasks"
    :key="t.id"
    :task="t"
    :focused="t.id === focusedTaskId"
    :send="props.send"
    :can-move-up="canMove(t, -1)"
    :can-move-down="canMove(t, 1)"
    @move-up="move(t, -1)"
    @move-down="move(t, 1)"
  />
</template>
