<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_TEXT } from '../status-palette';
  import { computed, ref, watch } from 'vue';
  import { BTN, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import type { BoardInboxMessage } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { renderMarkdown } from '../md';
  import { autoGrow } from '../textbox';
  import { FINDING_KIND_LABEL } from '../useBoard';

  /**
   * ONE UNTRIAGED MESSAGE, editable until triage picks it up.
   *
   * `waiting`: the words are the user's to change. `triaging`: a triage run is reading them, so the
   * box is read-only and the one move is Take over, which stops that run. `held`: taken over —
   * editable, and triage leaves it alone until it is sent back.
   *
   * The draft is local and survives a flip to `triaging`: words typed a moment before triage
   * claimed the row are still in the box when the user takes it over.
   *
   * The words read as rendered markdown; `Edit` opens the box. The box stays open while the draft
   * differs from the saved text, so an unsaved draft is never hidden behind the rendered view.
   */
  const props = defineProps<{ message: BoardInboxMessage }>();

  const emit = defineEmits<{
    edit: [messageId: string, text: string, release: boolean];
    takeOver: [messageId: string];
    release: [messageId: string];
    move: [messageId: string];
    delete: [messageId: string];
  }>();

  const draft = ref(props.message.text);
  const box = ref<HTMLTextAreaElement | null>(null);
  const dirty = computed(() => draft.value.trim() !== props.message.text.trim());
  // A new text from the tracker replaces the draft only when the user has not started changing it.
  watch(
    () => props.message.text,
    (next, prev) => {
      if (draft.value.trim() === prev.trim()) draft.value = next;
    },
  );
  watch(box, el => autoGrow(el));
  const editing = ref(false);
  const boxOpen = computed(() => editing.value || dirty.value);

  const triaging = computed(() => props.message.state === 'triaging');
  const held = computed(() => props.message.state === 'held');

  const saveBusy = computed(() => isBusy(controlKey('editMessage', props.message.id)));
  const takeOverBusy = computed(() => isBusy(controlKey('takeOverMessage', props.message.id)));
  const releaseBusy = computed(() => isBusy(controlKey('releaseMessage', props.message.id)));
  const moveBusy = computed(() => isBusy(controlKey('moveMessageToFolder', props.message.id)));
  const deleteBusy = computed(() => isBusy(controlKey('deleteMessage', props.message.id)));
  const busy = computed(
    () =>
      saveBusy.value || takeOverBusy.value || releaseBusy.value || moveBusy.value || deleteBusy.value,
  );

  const who = computed(() => {
    if (props.message.author === 'user') return 'You';
    const kind = props.message.kind ? (FINDING_KIND_LABEL[props.message.kind] ?? props.message.kind) : 'Finding';
    return `Claude · ${kind}`;
  });
  const status = computed(() => {
    if (triaging.value) return 'Being triaged';
    if (held.value) return 'Taken over — triage waits for you';
    if (props.message.awaitingApproval) return 'Waiting for your approval on the Findings tab';
    return 'Waiting for triage';
  });

  const save = () => {
    const text = draft.value.trim();
    if (text === '' || !dirty.value) return;
    emit('edit', props.message.id, text, held.value);
    editing.value = false;
  };

  const ui = tv({
    slots: {
      card: `${SURFACE.panel} space-y-2`,
      head: 'flex items-baseline justify-between gap-3 flex-wrap text-[11px]',
      who: 'font-medium text-zinc-300',
      status: 'text-zinc-450',
      prose: `md text-sm leading-relaxed text-zinc-100 ${PROSE_MEASURE}`,
      box: `w-full ${PROSE_MEASURE} px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-600 text-sm text-zinc-100 resize-none overflow-hidden read-only:opacity-60 read-only:cursor-not-allowed`,
      actions: 'flex flex-wrap gap-2',
      primary: `${BTN.primary} disabled:opacity-50 disabled:cursor-not-allowed`,
      secondary: `${BTN.secondary} disabled:opacity-50 disabled:cursor-not-allowed`,
    },
    variants: {
      triaging: { true: { status: STATUS_TEXT.active } },
    },
  })();
</script>

<template>
  <article
    :class="ui.card()"
    :aria-label="`${who} — ${status}`"
    :data-state="message.state"
  >
    <div :class="ui.head()">
      <span :class="ui.who()">{{ who }}</span>
      <span :class="ui.status({ triaging })">{{ status }}</span>
    </div>
    <div
      v-if="!boxOpen"
      :class="ui.prose()"
      v-html="renderMarkdown(message.text)"
    />
    <textarea
      v-else
      ref="box"
      v-model="draft"
      :class="ui.box()"
      :readonly="triaging"
      :aria-readonly="triaging"
      rows="1"
      :aria-label="triaging ? 'Message — read-only while it is being triaged' : 'Message — edit the words before triage reads them'"
      :title="
        triaging
          ? 'A triage run is reading this message. Take it over to edit it.'
          : 'Change the words before triage turns them into a task.'
      "
      @input="autoGrow(box)"
    />
    <div :class="ui.actions()">
      <button
        v-if="triaging"
        type="button"
        :class="ui.primary()"
        :disabled="busy"
        :aria-busy="takeOverBusy"
        :title="
          takeOverBusy
            ? BUSY_TITLE
            : 'Stop the triage run on this message and hold it for you to edit. Triage leaves it alone until you send it back.'
        "
        @click="emit('takeOver', message.id)"
      >
        {{ takeOverBusy ? 'Taking over…' : 'Take over' }}
      </button>
      <template v-else>
        <button
          v-if="!boxOpen"
          type="button"
          :class="ui.secondary()"
          :disabled="busy"
          title="Change the words before triage turns them into a task."
          @click="editing = true"
        >
          Edit
        </button>
        <button
          v-else
          type="button"
          :class="ui.primary()"
          :disabled="busy || !dirty || draft.trim() === ''"
          :aria-busy="saveBusy"
          :title="
            saveBusy
              ? BUSY_TITLE
              : held
                ? 'Save the new words and hand the message back to triage.'
                : 'Save the new words. Triage reads them when it picks this message up.'
          "
          @click="save"
        >
          {{ saveBusy ? 'Saving…' : held ? 'Save and send back' : 'Save' }}
        </button>
        <button
          v-if="held"
          type="button"
          :class="ui.secondary()"
          :disabled="busy"
          :aria-busy="releaseBusy"
          :title="releaseBusy ? BUSY_TITLE : 'Hand the message back to triage as it is now saved.'"
          @click="emit('release', message.id)"
        >
          {{ releaseBusy ? 'Sending back…' : 'Send back unchanged' }}
        </button>
        <!-- Refused while triaging (the v-else above): a triage run is reading it in THIS folder. -->
        <button
          type="button"
          :class="ui.secondary()"
          :disabled="busy"
          :aria-busy="moveBusy"
          :title="
            moveBusy
              ? BUSY_TITLE
              : 'Move this message to another folder. Any task filed from it moves too. You pick the folder and confirm first.'
          "
          @click="emit('move', message.id)"
        >
          {{ moveBusy ? 'Moving…' : 'Move to folder…' }}
        </button>
        <!-- Refused while triaging too: the page will not delete a message triage is reading. -->
        <button
          type="button"
          :class="ui.secondary()"
          :disabled="busy"
          :aria-busy="deleteBusy"
          :title="
            deleteBusy
              ? BUSY_TITLE
              : 'Remove this message from the triage queue for good. Any task linking it loses the link. You confirm first.'
          "
          @click="emit('delete', message.id)"
        >
          {{ deleteBusy ? 'Deleting…' : 'Delete…' }}
        </button>
      </template>
    </div>
  </article>
</template>
