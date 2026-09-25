<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref } from 'vue';
  import { BTN, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import type { BoardFinding, BoardResolvedFinding, FindingMove } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { renderMarkdown } from '../md';
  import { openTask } from '../nav';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';
  import { FINDING_KIND_LABEL } from '../useBoard';

  /**
   * ONE FINDING A WORKER PARKED, and the user's moves on it. Waiting: approve it into triage, hold
   * it, or drop it. Held: the same, with release in place of hold. Decided (it carries `state`): it
   * paints quiet with its decision, plus Disapprove while an approval can still be taken back.
   *
   * Every move goes up as `@act` with the intent it sends; the tab sends it, like `NoteCard`'s.
   *
   * An undecided finding can also be EDITED: Edit text and Add context open one form holding the
   * worker's words and the user's own context, saved together as `@edit`. The context stays apart
   * from the worker's words, on the card and for triage. The decision buttons hide while the form
   * is open, so the old words are never approved by a click meant for the new ones.
   */
  const props = defineProps<{ finding: BoardFinding | BoardResolvedFinding }>();

  const emit = defineEmits<{
    act: [move: FindingMove, findingId: string];
    edit: [findingId: string, text: string, note: string];
  }>();

  const kindLabel = computed(() =>
    props.finding.kind ? (FINDING_KIND_LABEL[props.finding.kind] ?? props.finding.kind) : 'Finding',
  );

  const decided = computed(() => ('state' in props.finding ? props.finding : undefined));
  const decidedAt = computed(() =>
    decided.value
      ? new Date(decided.value.resolvedAt).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })
      : '',
  );

  interface Action {
    move: FindingMove;
    label: string;
    busyLabel: string;
    title: string;
    tone: 'primary' | 'secondary' | 'destructive';
  }

  const APPROVE: Action = {
    move: 'approveFinding',
    label: 'Approve',
    busyLabel: 'Approving…',
    title:
      'Send this to triage. It is judged like one of your own messages, against your capture policy, and becomes a task unless the policy says to ignore it.',
    tone: 'primary',
  };
  const HOLD: Action = {
    move: 'holdFinding',
    label: 'Hold',
    busyLabel: 'Holding…',
    title:
      'Not now. It moves to On hold: not sent to triage, not dropped, and no longer counted as waiting on you. Decide on it whenever you like.',
    tone: 'secondary',
  };
  const RELEASE: Action = {
    move: 'unholdFinding',
    label: 'Release',
    busyLabel: 'Releasing…',
    title: 'Take it off hold. It goes back to the findings waiting for your decision.',
    tone: 'secondary',
  };
  const DISMISS: Action = {
    move: 'dismissFinding',
    label: 'Dismiss',
    busyLabel: 'Dismissing…',
    title:
      'Drop this finding. No task is made from it; it stays in the tracker, marked as dismissed by you.',
    tone: 'destructive',
  };
  const DISAPPROVE: Action = {
    move: 'disapproveFinding',
    label: 'Disapprove',
    busyLabel: 'Disapproving…',
    title:
      'Take the approval back. Triage has not picked it up yet, so it leaves the triage queue and waits for your decision again.',
    tone: 'secondary',
  };

  const actions = computed<Action[]>(() => {
    if (decided.value) return decided.value.reversible ? [DISAPPROVE] : [];
    return props.finding.held ? [APPROVE, RELEASE, DISMISS] : [APPROVE, HOLD, DISMISS];
  });

  const busyMove = computed(() =>
    actions.value.find(a => isBusy(controlKey(a.move, props.finding.id)))?.move,
  );

  const editing = ref(false);
  const textDraft = ref('');
  const noteDraft = ref('');
  const textBox = ref<HTMLTextAreaElement | null>(null);
  const noteBox = ref<HTMLTextAreaElement | null>(null);
  const editBusy = computed(() => isBusy(controlKey('editFinding', props.finding.id)));
  const editDirty = computed(
    () =>
      textDraft.value.trim() !== props.finding.text.trim() ||
      noteDraft.value.trim() !== (props.finding.note ?? ''),
  );

  const openEditor = async (focus: 'text' | 'note') => {
    textDraft.value = props.finding.text;
    noteDraft.value = props.finding.note ?? '';
    editing.value = true;
    await nextTick();
    autoGrow(textBox.value);
    autoGrow(noteBox.value);
    (focus === 'text' ? textBox : noteBox).value?.focus();
  };

  const saveEdit = () => {
    if (!editDirty.value || textDraft.value.trim() === '') return;
    emit('edit', props.finding.id, textDraft.value.trim(), noteDraft.value.trim());
    editing.value = false;
  };

  const onEditorKey = (e: KeyboardEvent) => {
    if (isSubmitChord(e)) {
      e.preventDefault();
      saveEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      editing.value = false;
    }
  };

  const card = tv({
    slots: {
      card: 'space-y-2',
      head: 'flex items-baseline justify-between gap-3 flex-wrap',
      kind: 'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium border bg-amber-500/10 text-amber-300 border-amber-500/30',
      held: 'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium border border-zinc-600 text-zinc-300',
      source: 'text-[11px] text-zinc-450 min-w-0',
      sourceLink: 'text-zinc-400 hover:text-zinc-100 underline underline-offset-2',
      text: `md text-sm leading-relaxed text-zinc-100 ${PROSE_MEASURE}`,
      note: `${PROSE_MEASURE} border-l-2 border-sky-500/50 pl-3 space-y-0.5`,
      noteLabel: 'text-[11px] font-medium text-zinc-400',
      noteText: 'md text-sm leading-relaxed text-zinc-200',
      form: 'space-y-2',
      field: 'block space-y-1',
      fieldLabel: 'block text-[11px] font-medium text-zinc-300',
      input: `w-full ${PROSE_MEASURE} px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-500 text-sm text-zinc-100 resize-none overflow-y-auto`,
      hint: 'text-[11px] text-zinc-450',
      actions: 'flex flex-wrap gap-2',
      primary: `${BTN.primary} disabled:cursor-progress`,
      secondary: `${BTN.secondary} disabled:cursor-progress`,
      destructive: `${BTN.destructive} disabled:cursor-progress`,
      verdict: 'text-[12px] text-zinc-400',
      state: 'font-medium',
    },
    variants: {
      decided: {
        false: { card: SURFACE.lead },
        true: { card: SURFACE.quiet, text: 'text-zinc-300' },
      },
      held: {
        true: { card: SURFACE.panel },
      },
      state: {
        approved: { state: 'text-emerald-300' },
        dismissed: { state: 'text-zinc-300' },
      },
    },
  });
  const ui = computed(() =>
    card({
      decided: !!decided.value,
      held: !decided.value && !!props.finding.held,
      state: decided.value?.state,
    }),
  );
</script>

<template>
  <article :class="ui.card()">
    <div :class="ui.head()">
      <span
        :class="ui.kind()"
        title="What the worker says this is."
        >{{ kindLabel }}</span
      >
      <span
        v-if="!decided && finding.held"
        :class="ui.held()"
        title="You put this on hold: it is not sent to triage and not dropped until you decide."
        >On hold</span
      >
      <span :class="ui.source()">
        <template v-if="finding.taskId">
          found while working on
          <button
            type="button"
            :class="ui.sourceLink()"
            :title="`Open task ${finding.taskId} on the Tasks tab`"
            @click="openTask(finding.taskId)"
          >
            {{ finding.taskSummary ?? finding.taskId }}
          </button>
        </template>
        <template v-else>found outside any task</template>
      </span>
    </div>
    <form
      v-if="editing"
      :class="ui.form()"
      aria-label="Edit this finding"
      @submit.prevent="saveEdit"
      @keydown="onEditorKey"
    >
      <label :class="ui.field()">
        <span :class="ui.fieldLabel()">Finding</span>
        <textarea
          ref="textBox"
          v-model="textDraft"
          :class="ui.input()"
          rows="2"
          style="max-height: 320px"
          title="The finding as triage will read it. Change the worker's words here."
          @input="autoGrow(textBox)"
        />
      </label>
      <label :class="ui.field()">
        <span :class="ui.fieldLabel()">Your context</span>
        <textarea
          ref="noteBox"
          v-model="noteDraft"
          :class="ui.input()"
          rows="1"
          style="max-height: 240px"
          placeholder="Anything the worker missed — triage reads it with the finding"
          title="Your own note on this finding, kept apart from the worker's words. Triage reads it as yours. Leave empty for none."
          @input="autoGrow(noteBox)"
        />
      </label>
      <div :class="ui.actions()">
        <button
          type="submit"
          :class="ui.primary()"
          :disabled="!editDirty || textDraft.trim() === ''"
          :title="
            textDraft.trim() === ''
              ? 'A finding cannot be empty'
              : editDirty
                ? `Save the changes (${submitChordLabel()})`
                : 'Nothing changed yet'
          "
        >
          Save
        </button>
        <button
          type="button"
          :class="ui.secondary()"
          title="Close without saving (Esc)"
          @click="editing = false"
        >
          Cancel
        </button>
      </div>
    </form>
    <template v-else>
      <div
        :class="ui.text()"
        v-html="renderMarkdown(finding.text)"
      />
      <div
        v-if="finding.note"
        :class="ui.note()"
      >
        <p :class="ui.noteLabel()">Your context</p>
        <div
          :class="ui.noteText()"
          v-html="renderMarkdown(finding.note)"
        />
      </div>
    </template>
    <p
      v-if="decided"
      :class="ui.verdict()"
    >
      <span :class="ui.state()">{{
        decided.state === 'approved' ? 'Approved — sent to triage' : 'Dismissed'
      }}</span>
      at {{ decidedAt }}<template v-if="decided.reason"> — {{ decided.reason }}</template>
    </p>
    <div
      v-if="actions.length > 0 && !editing"
      :class="ui.actions()"
    >
      <button
        v-for="a in actions"
        :key="a.move"
        type="button"
        :class="ui[a.tone]()"
        :disabled="busyMove !== undefined || editBusy"
        :aria-busy="busyMove === a.move"
        :title="busyMove === a.move ? BUSY_TITLE : a.title"
        @click="emit('act', a.move, finding.id)"
      >
        {{ busyMove === a.move ? a.busyLabel : a.label }}
      </button>
      <template v-if="!decided">
        <button
          type="button"
          :class="ui.secondary()"
          :disabled="busyMove !== undefined || editBusy"
          :aria-busy="editBusy"
          :title="editBusy ? BUSY_TITLE : 'Change the worker\'s words before you decide on this finding.'"
          @click="openEditor('text')"
        >
          {{ editBusy ? 'Saving…' : 'Edit text' }}
        </button>
        <button
          type="button"
          :class="ui.secondary()"
          :disabled="busyMove !== undefined || editBusy"
          :title="
            editBusy
              ? BUSY_TITLE
              : 'Add your own note to this finding. It stays apart from the worker\'s words, and triage reads it as yours.'
          "
          @click="openEditor('note')"
        >
          {{ finding.note ? 'Edit context' : 'Add context' }}
        </button>
      </template>
    </div>
  </article>
</template>
