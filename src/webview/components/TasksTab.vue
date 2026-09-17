<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref } from 'vue';
  import type { BoardSnapshot, CaptureAttachment, WebviewIntent } from '../../shared/protocol.ts';
  import { focusedTaskId } from '../nav';
  import { attachmentsFromPaste, humanSize, previewUrl } from '../paste-images';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';
  import TaskRow from './TaskRow.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const newAsk = ref('');
  const textareaRef = ref<HTMLTextAreaElement | null>(null);
  // Images pasted into the box, shown as thumbnails under it until the task is filed. They travel
  // WITH the capture and the host puts them in the tracker database (user ruling q9ia45k).
  const attachments = ref<CaptureAttachment[]>([]);

  const STATE_ORDER: Record<string, number> = {
    in_progress: 0,
    validating: 1,
    open: 2,
    blocked: 3,
    questions: 4,
    feedback: 4,
    done: 5,
    archived: 5,
  };
  const sortedTasks = computed(() =>
    [...props.snapshot.tasks].sort(
      (a, b) =>
        (STATE_ORDER[a.stateRaw ?? a.state] ?? 6) - (STATE_ORDER[b.stateRaw ?? b.state] ?? 6) ||
        (b.createdAt ? Date.parse(b.createdAt) : 0) - (a.createdAt ? Date.parse(a.createdAt) : 0),
    ),
  );

  const createTask = () => {
    const ask = newAsk.value.trim();
    // An image with no words is still a task worth filing — the picture IS the ask. Only an empty
    // box files nothing.
    if (!ask && attachments.value.length === 0) return;
    props.send({
      type: 'createTask',
      ask: ask || 'See the attached image.',
      ...(attachments.value.length > 0 ? { attachments: attachments.value } : {}),
    });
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

  const uiFn = tv({
    slots: {
      capture: 'flex gap-2 min-w-0 items-start',
      textarea:
        'flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm resize-none overflow-y-auto',
      button: 'shrink-0 px-3 py-1.5 rounded-lg bg-zinc-700 hover:bg-zinc-600 text-xs font-medium',
      captureHint: '-mt-2 text-[11px] text-zinc-500',
      thumbs: 'flex flex-wrap gap-2 mt-2',
      thumb:
        'relative group rounded-lg border border-zinc-800 bg-zinc-900 p-1 flex items-center gap-2',
      thumbImg: 'h-12 w-12 object-cover rounded-md',
      thumbMeta: 'text-[11px] text-zinc-400 pr-1 max-w-40 truncate',
      thumbDrop:
        'shrink-0 px-1.5 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-300',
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
      placeholder="Describe a new task…"
      rows="1"
      style="min-height: 38px; max-height: 200px"
      aria-label="New task — describe the work in your own words"
      :title="`Type what you want done, in your own words. It is filed as a new task in the folder named on the Board tab; a triage worker turns it into a proper task with acceptance criteria. ${chord} files it, Enter starts a new line.`"
      @input="autoResize"
      @keydown="handleKeydown"
      @paste="handlePaste"
    />
    <button
      :class="ui.button()"
      title="File what you typed as a new task in this folder's tracker."
      aria-label="Capture — file this text as a new task"
      @click="createTask"
    >
      Capture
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

  <div
    v-if="snapshot.tasks.length === 0"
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
  />
</template>
