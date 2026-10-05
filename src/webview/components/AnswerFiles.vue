<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, ref } from 'vue';
  import { BTN } from '../hierarchy';
  import type { CaptureAttachment } from '../../shared/protocol.ts';
  import { board } from '../board-store';
  import { openImagePreview } from '../image-preview';
  import {
    attachableFilesFrom,
    attachmentsFromFiles,
    dragsFiles,
    fileBadge,
    humanSize,
    isImage,
    previewUrl,
    refusalFor,
  } from '../paste-images';
  import { anyLaneCanSee } from '../useBoard';

  /**
   * THE FILES ON ONE ANSWER, before it is sent: the picker, the thumbnails and the refusal line of
   * the capture box (`TasksTab.vue`), for an answer box. The parent owns the list (`v-model`) so it
   * can send it with the answer and put it back on a refusal, and routes its textarea's paste and
   * file drops here through `paste`, `dragOver` and `drop`. The host hangs the files on the answered question (`attachToAnswer`),
   * or, under the task card's context box (`noun` "note"), on the task (`attachToTask`).
   */
  const files = defineModel<CaptureAttachment[]>({ required: true });
  const { noun = 'answer' } = defineProps<{ noun?: string }>();

  // Same gate as the capture box: an image no model in use can see is refused at the paste.
  const blind = computed(() => !anyLaneCanSee(board.value.dev));
  const refused = ref('');
  const inputRef = ref<HTMLInputElement | null>(null);

  const addFiles = async (picked: File[]) => {
    if (picked.length === 0) return;
    const found = await attachmentsFromFiles(picked, files.value.length);
    const kept = blind.value ? found.filter(a => !isImage(a)) : found;
    files.value = [...files.value, ...kept];
    refused.value = refusalFor({
      asked: picked.length,
      read: found.length,
      blindImages: found.length - kept.length,
    });
  };

  /** Text paste is left to the textarea; only a clipboard holding a file is taken. */
  const paste = async (e: ClipboardEvent) => {
    const picked = attachableFilesFrom(e.clipboardData);
    if (picked.length === 0) return;
    e.preventDefault();
    await addFiles(picked);
  };

  /** Files dragged onto the answer box: `dragOver` lets the drop land, `drop` attaches them. */
  const dragOver = (e: DragEvent) => {
    if (!dragsFiles(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'copy';
  };

  const drop = async (e: DragEvent) => {
    const picked = Array.from(e.dataTransfer?.files ?? []);
    if (picked.length === 0) return;
    e.preventDefault();
    await addFiles(picked);
  };

  const handlePicked = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const picked = Array.from(input.files ?? []);
    // Cleared before the read, so picking the SAME file twice in a row still fires `change`.
    input.value = '';
    await addFiles(picked);
  };

  const remove = (index: number) => {
    files.value = files.value.filter((_, i) => i !== index);
  };

  const show = (a: CaptureAttachment, index: number) =>
    openImagePreview({ name: a.name, src: previewUrl(a), alt: `Attached image ${index + 1}: ${a.name}` });

  defineExpose({ paste, dragOver, drop });

  const ui = tv({
    slots: {
      row: 'flex flex-wrap gap-2 mt-2 items-center',
      attach: `shrink-0 ${BTN.secondary}`,
      thumb: 'relative group rounded-lg border border-zinc-800 bg-zinc-900 p-1 flex items-center gap-2',
      thumbOpen:
        'block p-0 border-0 bg-transparent cursor-zoom-in rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70',
      thumbImg: 'h-12 w-12 object-cover rounded-md',
      thumbFile:
        'h-12 w-12 shrink-0 rounded-md bg-zinc-800 text-zinc-300 text-[10px] font-mono flex items-center justify-center',
      thumbMeta: 'text-[11px] text-zinc-400 pr-1 max-w-40 truncate',
      thumbDrop: 'shrink-0 px-1.5 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-300',
      refused: 'mt-1 text-[11px] text-amber-300',
    },
  })();
</script>

<template>
  <!-- Under the reply row: the picker, then the files already on this answer. -->
  <div :class="ui.row()">
    <input
      ref="inputRef"
      type="file"
      multiple
      class="hidden"
      :aria-label="`Files to attach to this ${noun}`"
      @change="handlePicked"
    />
    <button
      type="button"
      :class="ui.attach()"
      :title="`Attach files to this ${noun} — a screenshot, a log, anything the worker should read. They are stored with the ${noun}; pasting or dropping a file into the box attaches it too.`"
      :aria-label="`Attach files to this ${noun}`"
      @click="inputRef?.click()"
    >
      Attach
    </button>
    <div
      v-for="(a, i) in files"
      :key="`${a.name}-${i}`"
      :class="ui.thumb()"
      :title="`${a.name} — ${a.mime}, ${humanSize(a.data.length * 0.75)}. Stored with the ${noun} when you send it.`"
    >
      <button
        v-if="isImage(a)"
        type="button"
        :class="ui.thumbOpen()"
        :title="`Click to see ${a.name} at full size.`"
        :aria-label="`Open attached image ${a.name} at full size`"
        @click="show(a, i)"
      >
        <img
          :src="previewUrl(a)"
          :alt="`Attached image ${i + 1}: ${a.name}`"
          :class="ui.thumbImg()"
        />
      </button>
      <span
        v-else
        :class="ui.thumbFile()"
        aria-hidden="true"
        >{{ fileBadge(a.name) }}</span
      >
      <span :class="ui.thumbMeta()">{{ a.name }}</span>
      <button
        type="button"
        :class="ui.thumbDrop()"
        :aria-label="`Remove ${a.name} from this ${noun}`"
        :title="`Take this file back off the ${noun}.`"
        @click="remove(i)"
      >
        ✕
      </button>
    </div>
  </div>
  <div
    v-if="refused"
    :class="ui.refused()"
  >
    {{ refused }}
  </div>
</template>
