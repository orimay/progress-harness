<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_TEXT } from '../status-palette';
  import { computed, ref, watch } from 'vue';
  import { BTN, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import type { BoardInboxMessage, BoardTaskAttachment } from '../../shared/protocol.ts';
  import { mediaState, previewKind, requestMedia } from '../attachment-media';
  import { openInEditor } from '../open-in-editor';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import FollowUpMessage from './FollowUpMessage.vue';
  import { humanSize } from '../paste-images';
  import { autoGrow } from '../textbox';
  import {
    ATTACHMENT_LOADING_TITLE,
    attachmentAltText,
    attachmentKindTitle,
    attachmentOpenTitle,
    attachmentPreviewFailedTitle,
    attachmentPreviewTitle,
    FINDING_KIND_LABEL,
  } from '../useBoard';

  /**
   * ONE UNTRIAGED MESSAGE, editable until triage picks it up.
   *
   * `waiting`: the words are the user's to change. `triaging`: a triage run is reading them — Save,
   * Move and Delete still work in one click (the page takes the message off that run itself), and Take
   * over holds it for the user. `held`: taken over — editable, and triage leaves it alone until it
   * is sent back.
   *
   * The draft is local and survives a flip to `triaging`: words typed a moment before triage
   * claimed the row are still in the box, and still savable.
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

  /** The files that came with the message, fetched as soon as the card shows: an inbox holds a
   *  handful of messages, and the picture is often half of what was said. */
  watch(
    () => props.message.attachments ?? [],
    files => {
      for (const file of files) if (previewKind(file.mime)) requestMedia(file.id);
    },
    { immediate: true },
  );
  const mediaReady = (id: string): boolean => mediaState(id)?.status === 'ready';
  const mediaSrc = (id: string): string => {
    const state = mediaState(id);
    return state?.status === 'ready' ? state.src : '';
  };
  const mediaFailure = (id: string): string | undefined => {
    const state = mediaState(id);
    return state?.status === 'failed' ? state.message : undefined;
  };
  const showFile = (file: BoardTaskAttachment): void => {
    openInEditor({
      name: file.name,
      src: mediaSrc(file.id),
      alt: attachmentAltText(file.name, file.description),
    });
  };

  const save = () => {
    const text = draft.value.trim();
    if (text === '' || !dirty.value) return;
    emit('edit', props.message.id, text, held.value);
    editing.value = false;
  };
  /** Drop the draft back to the saved words and close the box — the way out of an Edit with no change. */
  const cancelEdit = () => {
    draft.value = props.message.text;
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
      files: 'space-y-2',
      file: 'min-w-0',
      fileHead: 'flex items-baseline gap-1.5 flex-wrap mb-0.5',
      fileName: 'min-w-0 break-all text-[12px] font-medium text-zinc-200',
      fileMeta: 'shrink-0 text-[10px] text-zinc-400',
      imageOpen:
        'block p-0 border-0 bg-transparent cursor-zoom-in rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70',
      fileImage:
        'block max-h-64 max-w-full rounded border border-zinc-700 bg-zinc-900 object-contain',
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
    <FollowUpMessage
      v-if="!boxOpen"
      :text="message.text"
      :prose-class="ui.prose()"
      :files="message.attachments"
      files-listed-elsewhere
    />
    <textarea
      v-else
      ref="box"
      v-model="draft"
      :class="ui.box()"
      rows="1"
      aria-label="Message — edit the words before triage reads them"
      title="Change the words before triage turns them into a task."
      @input="autoGrow(box)"
    />
    <ul
      v-if="message.attachments?.length"
      :class="ui.files()"
      :aria-label="`Attachments (${message.attachments.length})`"
    >
      <li
        v-for="file in message.attachments"
        :key="file.id"
        :class="ui.file()"
      >
        <div :class="ui.fileHead()">
          <span :class="ui.fileName()">{{ file.name }}</span>
          <span
            :class="ui.fileMeta()"
            :title="attachmentKindTitle(file.mime, humanSize(file.size))"
            >{{ humanSize(file.size) }}</span
          >
        </div>
        <template v-if="previewKind(file.mime)">
          <button
            v-if="previewKind(file.mime) === 'image' && mediaReady(file.id)"
            type="button"
            :class="ui.imageOpen()"
            :title="attachmentOpenTitle(file.name)"
            :aria-label="`Open ${file.name} at full size`"
            @click="showFile(file)"
          >
            <img
              :class="ui.fileImage()"
              :src="mediaSrc(file.id)"
              :alt="attachmentAltText(file.name, file.description)"
            />
          </button>
          <div v-else-if="previewKind(file.mime) === 'video' && mediaReady(file.id)">
            <video
              :class="ui.fileImage()"
              :src="mediaSrc(file.id)"
              controls
              preload="metadata"
              :title="attachmentPreviewTitle(file.name, 'video')"
            ></video>
            <button
              type="button"
              class="text-[11px] text-sky-400 hover:underline"
              :title="attachmentOpenTitle(file.name)"
              @click="showFile(file)"
            >
              Open in editor
            </button>
          </div>
          <span
            v-else-if="mediaFailure(file.id) !== undefined"
            :class="ui.fileMeta()"
            :title="attachmentPreviewFailedTitle(mediaFailure(file.id) ?? '')"
            >cannot be shown — {{ mediaFailure(file.id) }}</span
          >
          <span
            v-else
            :class="ui.fileMeta()"
            :title="ATTACHMENT_LOADING_TITLE"
            >loading the {{ previewKind(file.mime) }}…</span
          >
        </template>
      </li>
    </ul>
    <div :class="ui.actions()">
      <button
        v-if="triaging"
        type="button"
        :class="ui.secondary()"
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
        v-if="boxOpen"
        type="button"
        :class="ui.secondary()"
        :disabled="busy"
        title="Keep the words as they are saved."
        @click="cancelEdit"
      >
        Cancel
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
    </div>
  </article>
</template>
