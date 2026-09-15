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
    clarify: 3,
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
      empty: 'text-xs text-zinc-600 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.capture()">
    <textarea
      ref="textareaRef"
      v-model="newAsk"
      :class="ui.textarea()"
      placeholder="Capture a new task… (Enter to submit, Shift+Enter for new line)"
      rows="1"
      style="min-height: 38px; max-height: 200px;"
      @input="autoResize"
      @keydown="handleKeydown"
    />
    <button
      :class="ui.button()"
      @click="createTask"
    >
      Capture
    </button>
  </div>

  <div
    v-if="snapshot.tasks.length === 0"
    :class="ui.empty()"
  >
    No tasks yet.
  </div>

  <TaskRow
    v-for="t in sortedTasks"
    :key="t.id"
    :task="t"
  />
</template>
