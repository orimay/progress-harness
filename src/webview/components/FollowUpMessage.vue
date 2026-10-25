<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import { parseNoteFollowUp } from '../../shared/follow-up.ts';
  import type { BoardTaskAttachment } from '../../shared/protocol.ts';
  import { HEADING, PROSE_MEASURE } from '../hierarchy';
  import { openNote } from '../nav';
  import { renderMarkdown } from '../md';
  import AttachedFiles from './AttachedFiles.vue';

  /**
   * ONE USER MESSAGE, with the answer it replies to shown as such when it was sent from an answer
   * card (`parseNoteFollowUp`): a link to that answer, its question and answer quoted, then the follow-up
   * itself, then whether files came with it. Any other message renders as plain markdown.
   *
   * `files` are the files that came with the message. `filesListedElsewhere` = the caller already
   * lists them (a task card's own Attachments section), so only their count is said here.
   */
  const props = defineProps<{
    text: string;
    proseClass?: string;
    files?: BoardTaskAttachment[];
    filesListedElsewhere?: boolean;
  }>();

  const followUp = computed(() => parseNoteFollowUp(props.text));

  const heading = computed(() => {
    const f = followUp.value;
    if (!f) return '';
    return f.kind === 'followUp'
      ? 'Follow-up to an answer you already got'
      : 'Task asked for from an answer you already got';
  });

  const fileCount = computed(() => props.files?.length ?? 0);

  const ui = tv({
    slots: {
      wrap: 'space-y-1.5',
      head: 'flex flex-wrap items-baseline gap-x-2 text-[11px] font-medium text-sky-300',
      open: 'text-zinc-400 hover:text-zinc-100 underline underline-offset-2',
      quote: 'border-l-2 border-zinc-600 pl-2 space-y-1',
      label: `${HEADING.group} mb-0.5`,
      quoted: `md text-xs text-zinc-450 ${PROSE_MEASURE}`,
      files: 'text-[11px] text-zinc-450',
    },
  })();
</script>

<template>
  <section
    v-if="followUp"
    :class="ui.wrap()"
    :aria-label="heading"
  >
    <div :class="ui.head()">
      <span title="Sent from the Answers tab. The earlier question and answer are quoted below, then what you wrote about it.">
        {{ heading }}
      </span>
      <!-- USER, 2026-10-25 (msg:7x0bbfffo7qifrj26w0e): a bare note id told them nothing; a link does. -->
      <button
        type="button"
        :class="ui.open()"
        title="Show that answer on the Answers tab"
        @click="openNote(followUp.noteId)"
      >
        Open that answer
      </button>
    </div>
    <blockquote
      :class="ui.quote()"
      aria-label="The earlier question and answer"
    >
      <div :class="ui.label()">Your earlier question</div>
      <div
        :class="ui.quoted()"
        v-html="renderMarkdown(followUp.ask)"
      />
      <div :class="ui.label()">Claude’s answer</div>
      <div
        :class="ui.quoted()"
        v-html="renderMarkdown(followUp.answer)"
      />
    </blockquote>
    <div :class="ui.label()">{{ followUp.kind === 'followUp' ? 'Your follow-up' : 'What you asked for' }}</div>
    <div
      v-if="followUp.words"
      :class="proseClass"
      v-html="renderMarkdown(followUp.words)"
    />
    <div
      v-else
      :class="ui.files()"
    >
      Nothing typed — the button press was the request.
    </div>
    <AttachedFiles
      v-if="fileCount && !filesListedElsewhere"
      :files="files!"
    />
    <div
      v-else
      :class="ui.files()"
    >
      {{
        fileCount === 0
          ? 'No attachments'
          : `${fileCount} attachment${fileCount === 1 ? '' : 's'} — listed under Attachments below`
      }}
    </div>
  </section>
  <div
    v-else
    :class="proseClass"
    v-html="renderMarkdown(text)"
  />
</template>
