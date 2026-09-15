<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import TaskRow from './TaskRow.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const newAsk = ref('');
  const textareaRef = ref<HTMLTextAreaElement | null>(null);

  const STATE_ORDER: Record<string, number> = {
    in_progress: 0,
    open: 1,
    blocked: 2,
    questions: 3,
    feedback: 3,
    done: 4,
    archived: 4,
  };
  const sortedTasks = computed(() =>
    [...props.snapshot.tasks].sort(
      (a, b) =>
        (STATE_ORDER[a.stateRaw ?? a.state] ?? 5) - (STATE_ORDER[b.stateRaw ?? b.state] ?? 5) ||
        (b.createdAt ? Date.parse(b.createdAt) : 0) - (a.createdAt ? Date.parse(a.createdAt) : 0),
    ),
  );

  const createTask = () => {
    const ask = newAsk.value.trim();
    if (!ask) return;
    props.send({ type: 'createTask', ask });
    newAsk.value = '';
    nextTick(() => autoResize());
  };

  const autoResize = () => {
    const textarea = textareaRef.value;
    if (!textarea) return;
    // Reset height to auto to get the correct scrollHeight
    textarea.style.height = 'auto';
    // Set height to scrollHeight, capped at max-height (handled by CSS)
    textarea.style.height = `${textarea.scrollHeight}px`;
  };

  const handleKeydown = (e: KeyboardEvent) => {
    // Enter submits, Shift+Enter creates newline
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      createTask();
    }
  };

  const uiFn = tv({
    slots: {
      capture: 'flex gap-2 min-w-0 items-start',
      textarea:
        'flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm resize-none overflow-y-auto',
      button: 'shrink-0 px-3 py-1.5 rounded-lg bg-zinc-700 hover:bg-zinc-600 text-xs font-medium',
      captureHint: '-mt-2 text-[11px] text-zinc-500',
      empty: 'text-xs text-zinc-600 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
    },
  });

  const ui = uiFn();
</script>

<template>
  <!-- The box is one line tall, so a placeholder carrying the keys was CLIPPED mid-sentence
       ("Shift+Enter for new line" was painted off the bottom edge). The keys are a caption under
       the box now, where they stay readable while typing too. -->
  <div :class="ui.capture()">
    <textarea
      ref="textareaRef"
      v-model="newAsk"
      :class="ui.textarea()"
      placeholder="Describe a new task…"
      rows="1"
      style="min-height: 38px; max-height: 200px"
      aria-label="New task — describe the work in your own words"
      title="Type what you want done, in your own words. It is filed as a new task in the folder named on the Board tab; a triage worker turns it into a proper task with acceptance criteria. Enter files it, Shift+Enter starts a new line."
      @input="autoResize"
      @keydown="handleKeydown"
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

  <div
    :class="ui.captureHint()"
    title="Enter files the task straight away; Shift+Enter adds a line so a longer description can be typed first."
  >
    <b>Enter</b> files it · <b>Shift+Enter</b> starts a new line
  </div>

  <div
    v-if="snapshot.tasks.length === 0"
    :class="ui.empty()"
    title="This folder's tracker holds no tasks yet. Type one above, or point the board at another folder on the Board tab."
  >
    No tasks yet.
  </div>

  <TaskRow
    v-for="t in sortedTasks"
    :key="t.id"
    :task="t"
  />
</template>
