<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { watch } from 'vue';
  import type { BoardTaskAttachment } from '../../shared/protocol.ts';
  import { mediaState, previewKind, requestMedia } from '../attachment-media';
  import { openInEditor } from '../open-in-editor';
  import { humanSize } from '../paste-images';
  import {
    ATTACHMENT_LOADING_TITLE,
    attachmentAltText,
    attachmentKindTitle,
    attachmentOpenTitle,
    attachmentPreviewFailedTitle,
    attachmentPreviewTitle,
  } from '../useBoard';

  /**
   * FILES THE USER SENT, read-only: name, size, and the picture or video itself when it has one.
   * The same list `InboxMessageCard` shows under a message, for the question behind an answer.
   */
  const props = defineProps<{ files: BoardTaskAttachment[] }>();

  // Fetched as soon as the list shows: the picture is often half of what was asked.
  watch(
    () => props.files,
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

  const ui = tv({
    slots: {
      files: 'space-y-2',
      file: 'min-w-0',
      fileHead: 'flex items-baseline gap-1.5 flex-wrap mb-0.5',
      fileName: 'min-w-0 break-all text-[12px] font-medium text-zinc-200',
      fileMeta: 'shrink-0 text-[10px] text-zinc-400',
      imageOpen:
        'block p-0 border-0 bg-transparent cursor-zoom-in rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70',
      fileImage:
        'block max-h-64 max-w-full rounded border border-zinc-700 bg-zinc-900 object-contain',
    },
  })();
</script>

<template>
  <ul
    :class="ui.files()"
    :aria-label="`Attachments (${files.length})`"
  >
    <li
      v-for="file in files"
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
</template>
