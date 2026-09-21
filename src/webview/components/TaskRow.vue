<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref, watch } from 'vue';
  import type { BoardTask, WebviewIntent } from '../../shared/protocol.ts';
  import { sendTyped } from '../board-store';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { renderMarkdown } from '../md';
  import { humanSize } from '../paste-images';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';
  import {
    acLabel,
    acTitle,
    ATTACHMENT_UNDESCRIBED_TITLE,
    attachmentHandleTitle,
    attachmentKindTitle,
    ATTACHMENTS_TITLE,
    createdAtLabel,
    filesTitle,
    linkedTitle,
    NOTE_MEASURED_THEN_TITLE,
    noteHandleTitle,
    noteIndexTitle,
    noteRetiredTitle,
    NOTES_TITLE,
    priorityTitle,
    stateLabel,
    stateTitle,
    stateTone,
    tagTitle,
    TASK_ID_TITLE,
  } from '../useBoard';

  /**
   * ONE TASK, COLLAPSED AND EXPANDED.
   *
   * Expanded, it is ordered by what a reader needs first and NOT by what the tracker stores first:
   * the one-line summary, then what would make it done, then the acceptance criteria, then why it
   * exists — and only then the full body, behind a disclosure that says how long it is. Tracker
   * bodies routinely run to several thousand characters, so leading with them (which this view
   * used to do) pushed everything scannable far below the fold.
   *
   * NOTHING IS DROPPED by that reordering: body, summary, done-when, ACs, why, tags, priority,
   * linked and files counts, the created stamp and the full id are all still here, each behind a
   * label that names it.
   */
  const props = defineProps<{
    task: BoardTask;
    focused?: boolean;
    send: (i: WebviewIntent) => void;
    /** False at a group edge — there is nothing for this task to be placed next to that way. The
     *  arrow is still PAINTED, disabled, so the control does not shift as rows move past it. */
    canMoveUp?: boolean;
    canMoveDown?: boolean;
  }>();

  const emit = defineEmits<{ moveDown: []; moveUp: [] }>();

  const open = ref(!!props.focused);
  const toggle = () => (open.value = !open.value);

  /** The card itself, so a task the reader was SENT to can bring itself on screen. */
  const card = ref<HTMLElement | null>(null);

  // Following a link from a worker row or a feed line lands on this task: expand it and scroll it
  // into view. `immediate` covers the case where the Tasks tab is mounted by that same navigation.
  watch(
    () => props.focused,
    isFocused => {
      if (!isFocused) return;
      open.value = true;
      void nextTick(() => card.value?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    },
    { immediate: true },
  );

  /** The one-liner the summary/title ends up as the collapsed heading; falls back to the full ask. */
  const titleText = (props.task.summary?.trim() || props.task.ask).trim();
  /** Show the summary as a block only when it is genuinely different from the ask — the tracker
   *  derives `summary` from `title` (`state.ask`), so they are often the same text. */
  const hasDistinctSummary =
    !!props.task.summary?.trim() && props.task.summary.trim() !== props.task.ask.trim();

  /** How much text is behind the disclosure, said before it is opened. */
  const bodyLength = computed(() => props.task.ask.trim().length);
  const bodyLabel = computed(() =>
    bodyLength.value > 600
      ? `Full task text (${Math.round(bodyLength.value / 100) * 100}+ characters)`
      : 'Full task text',
  );

  /**
   * ADD CONTEXT — the user's own note on this task, at any point in its life.
   *
   * Here rather than on a tab of its own because context is about ONE task and this is the one
   * place a task is read in full. For a task nobody has started the note is simply waiting in the
   * dispatch brief; for one being executed right now the host's `fromUser` flag pushes it into the
   * running worker (see `addTaskContext` in the extension host).
   */
  const note = ref('');
  const noteBox = ref<HTMLTextAreaElement | null>(null);
  const sendNote = () => {
    const text = note.value.trim();
    if (!text) return;
    sendTyped({ type: 'addTaskContext', taskId: props.task.id, note: text }, text, restored => {
      note.value = restored;
      void nextTick(() => autoGrow(noteBox.value));
    });
    note.value = '';
    void nextTick(() => autoGrow(noteBox.value));
  };
  const onNoteKeydown = (e: KeyboardEvent) => {
    if (!isSubmitChord(e)) return;
    e.preventDefault();
    sendNote();
  };
  const chord = submitChordLabel();
  /** Said on the box, because WHERE the note goes depends on whether the task is being worked. */
  const noteTitle = computed(() =>
    (props.task.stateRaw ?? props.task.state) === 'in_progress'
      ? `Add context to this task. It is being worked right now, so the note is pushed to the agent executing it as well as recorded on the task. ${chord} sends it.`
      : `Add context to this task. It is recorded on the task and read by whichever agent picks it up. ${chord} sends it.`,
  );

  /**
   * PER ROW, not per board: the keys carry this task's id, so reordering one row leaves every other
   * row's arrows live. Both arrows share the `moveTask` key — they are two faces of one placement
   * and a second press while the first is unanswered would be made against a rank the board has
   * not been told about yet.
   */
  const moveBusy = computed(() => isBusy(controlKey('moveTask', props.task.id)));
  const noteBusy = computed(() => isBusy(controlKey('addTaskContext', props.task.id)));

  /**
   * DISCARD — work the reader does not want done, off the board.
   *
   * Down here with the id stamp and behind the disclosure rather than on the collapsed row: it is
   * the one control on this card that takes the task away, so it is reached by opening the task and
   * reading it, not by brushing past a list. The host asks again, modally, before anything happens.
   *
   * Refused on a task a worker is holding — archiving it under a running agent would leave the
   * agent working a task the board says is gone — and on one already archived. Both say so in the
   * title instead of hiding the button, the same way the queue arrows stay painted at a group edge.
   */
  const discardBusy = computed(() => isBusy(controlKey('discardTask', props.task.id)));
  const rawState = computed(() => props.task.stateRaw ?? props.task.state);
  const discardBlocked = computed(() =>
    rawState.value === 'in_progress'
      ? 'It is being worked right now. Stop its worker first, then discard it.'
      : rawState.value === 'archived'
        ? 'Already discarded — it is archived and no worker will be given it.'
        : '',
  );
  const discardTitle = computed(() =>
    discardBusy.value
      ? BUSY_TITLE
      : discardBlocked.value ||
        'Throw this task away: it is archived, so no worker is ever given it. Nothing is deleted — its history is kept and an agent can reopen it. You are asked to confirm first.',
  );
  const discard = () => props.send({ type: 'discardTask', taskId: props.task.id });

  const uiFn = tv({
    slots: {
      noteRow: 'flex gap-2 min-w-0 items-start',
      noteBox:
        'flex-1 min-w-0 px-2 py-1.5 rounded-lg bg-zinc-950/60 border border-zinc-800 text-[13px] resize-none overflow-y-auto',
      noteSend:
        'shrink-0 px-2.5 py-1.5 rounded-lg bg-zinc-700 hover:bg-zinc-600 text-[11px] font-medium disabled:opacity-40 disabled:cursor-progress',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      card: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 overflow-hidden scroll-mt-4',
      headerRow: 'flex items-center min-w-0',
      moveCol: 'flex flex-col shrink-0 pl-1.5 py-1',
      moveBtn:
        'leading-none text-[9px] px-1 py-px rounded text-zinc-500 hover:text-zinc-100 hover:bg-zinc-800 disabled:opacity-25 disabled:hover:bg-transparent disabled:hover:text-zinc-500 disabled:cursor-default',
      header:
        'flex w-full items-center gap-2 px-3 py-2 min-w-0 cursor-pointer select-none text-left',
      chevron: 'text-[10px] text-zinc-500 w-3 text-center shrink-0',
      title: 'flex-1 min-w-0 line-clamp-2 text-[13px] font-medium text-zinc-100',
      id: 'shrink-0 text-[10px] text-zinc-600 font-mono',
      inspector: 'px-3 pb-3 pt-1 space-y-3 border-t border-zinc-800/60',
      sectionLabel: 'text-[10px] font-semibold text-zinc-500 uppercase tracking-wide mb-1',
      prose: 'md text-[13px] leading-relaxed',
      acList: 'space-y-1.5',
      acItem: 'flex items-start gap-2 min-w-0',
      acIndex:
        'shrink-0 mt-px rounded px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-zinc-400 bg-zinc-800 border border-zinc-700',
      noteList: 'space-y-2',
      noteItem: 'min-w-0',
      noteHead: 'flex items-center gap-1.5 flex-wrap mb-0.5',
      noteIndex:
        'shrink-0 rounded px-1.5 py-px text-[10px] font-semibold text-zinc-400 bg-zinc-800 border border-zinc-700',
      noteId: 'shrink-0 text-[10px] text-zinc-500 font-mono',
      fileList: 'space-y-2',
      fileItem: 'min-w-0',
      fileHead: 'flex items-baseline gap-1.5 flex-wrap mb-0.5',
      fileName: 'min-w-0 break-all text-[12px] font-medium text-zinc-200',
      fileMeta: 'shrink-0 text-[10px] text-zinc-500',
      fileId: 'shrink-0 text-[10px] text-zinc-500 font-mono',
      meta: 'flex items-center gap-2 flex-wrap text-[11px] text-zinc-500',
      tag: 'px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-300',
      footer: 'flex items-center gap-2',
      stamp: 'text-[10px] text-zinc-600',
      discardBtn:
        'ml-auto shrink-0 px-2 py-1 rounded-lg border border-zinc-800 text-[11px] font-medium text-zinc-500 hover:text-rose-300 hover:border-rose-500/40 hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-default disabled:hover:text-zinc-500 disabled:hover:border-zinc-800 disabled:hover:bg-transparent',
      disclosure: 'rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-2 py-1.5',
      summary:
        'text-[10px] font-semibold text-zinc-400 uppercase tracking-wide cursor-pointer select-none',
    },
    variants: {
      // The row the reader was sent to is ringed, so it is findable again after the scroll settles.
      focused: {
        true: { card: 'border-sky-500/60 ring-1 ring-sky-500/30' },
        false: {},
      },
      /**
       * WAITING IS NOT DISAPPEARING. USER REPORT, 2026-09-19: after changing a task's priority the
       * arrows "temporarily vanish". They were swapped for a `·` for as long as the host had not
       * answered — both of them at once, since the two share one in-flight key — so the control the
       * reader had just aimed at blinked out from under the pointer, and a second nudge had to wait
       * for a target to come back. The arrow now STAYS an arrow and merely says it is working:
       * dimmed, pulsing, and with the cursor that means "in progress", which also keeps it apart
       * from the flat `disabled` of an arrow at the edge of its group.
       */
      moving: {
        true: { moveBtn: 'text-sky-400 disabled:opacity-70 cursor-progress animate-pulse' },
        false: {},
      },
      /**
       * A RETIRED NOTE IS NOT AN INSTRUCTION. It stays on the card — why a ruling was replaced is
       * part of the record — but it is dimmed and struck through, so the eye cannot mistake it for
       * the note that governs. The retirement is also said in words on its pill; colour alone is
       * never the carrier of a meaning.
       */
      retired: {
        true: { noteItem: 'opacity-60', prose: 'line-through decoration-zinc-600' },
        false: {},
      },
      tone: {
        open: { pill: 'bg-amber-500/10 text-amber-300 border-amber-500/30' },
        active: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
        done: {
          pill: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30',
        },
        blocked: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
        neutral: { pill: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30' },
      },
    },
    defaultVariants: { tone: 'neutral', focused: false, moving: false, retired: false },
  });

  const ui = uiFn();
</script>

<template>
  <article
    ref="card"
    :class="ui.card({ focused: !!props.focused })"
  >
    <div :class="ui.headerRow()">
      <!-- WHERE THIS TASK SITS IN THE QUEUE, changed one step at a time. Outside the header
           button, because a control nested in another button is not clickable by keyboard. What
           moves is the tracker's own precedence rank, so the change is what the LANE serves next,
           not a view setting. -->
      <div :class="ui.moveCol()">
        <button
          type="button"
          :class="ui.moveBtn({ moving: moveBusy })"
          :disabled="!props.canMoveUp || moveBusy"
          :aria-busy="moveBusy"
          aria-label="Move this task one place earlier in the queue"
          :title="
            moveBusy
              ? BUSY_TITLE
              : props.canMoveUp
                ? 'Move this task one place earlier — it is ranked just ahead of the task above it, and workers serve it sooner.'
                : 'Already first among tasks in this state — there is nothing above it to move ahead of.'
          "
          @click="emit('moveUp')"
        >
          ▲
        </button>
        <button
          type="button"
          :class="ui.moveBtn({ moving: moveBusy })"
          :disabled="!props.canMoveDown || moveBusy"
          :aria-busy="moveBusy"
          aria-label="Move this task one place later in the queue"
          :title="
            moveBusy
              ? BUSY_TITLE
              : props.canMoveDown
                ? 'Move this task one place later — it is ranked just behind the task below it, and workers serve that one first.'
                : 'Already last among tasks in this state — there is nothing below it to move behind.'
          "
          @click="emit('moveDown')"
        >
          ▼
        </button>
      </div>

      <!-- A real <button>, not a clickable div: it has a name, a pressed state and a keyboard. -->
      <button
        type="button"
        :class="ui.header()"
        :aria-expanded="open"
        :title="
          open
            ? `Collapse this task — hide its body, acceptance criteria and done-when. (${titleText})`
            : `Expand this task — read its summary, done-when, acceptance criteria and full body. (${titleText})`
        "
        :aria-label="`${open ? 'Collapse' : 'Expand'} task: ${titleText}`"
        @click="toggle"
      >
        <span
          :class="ui.chevron()"
          aria-hidden="true"
          >{{ open ? '▾' : '▸' }}</span
        >
        <span
          :class="
            ui.pill({
              tone: stateTone(props.task.stateRaw ?? props.task.state),
            })
          "
          :title="stateTitle(props.task.stateRaw ?? props.task.state)"
          >{{ stateLabel(props.task.stateRaw ?? props.task.state) }}</span
        >
        <span
          :class="ui.title()"
          :title="titleText"
          >{{ titleText }}</span
        >
        <span
          :class="ui.id()"
          :title="TASK_ID_TITLE"
          >{{ props.task.id?.slice(0, 6) }}</span
        >
      </button>
    </div>

    <div
      v-if="open"
      :class="ui.inspector()"
    >
      <template v-if="hasDistinctSummary">
        <div>
          <div
            :class="ui.sectionLabel()"
            title="The one-line version of this task — what it is, before any of the detail."
          >
            Summary
          </div>
          <div
            :class="ui.prose()"
            v-html="renderMarkdown(props.task.summary)"
          />
        </div>
      </template>

      <template v-if="props.task.verify">
        <div>
          <div
            :class="ui.sectionLabel()"
            title="What has to be true for this task to count as finished — the check a worker has to be able to show."
          >
            Done when
          </div>
          <div
            :class="ui.prose()"
            v-html="renderMarkdown(props.task.verify)"
          />
        </div>
      </template>

      <template v-if="props.task.acs?.length">
        <div>
          <div
            :class="ui.sectionLabel()"
            title="The separately-checked criteria this task is completed against. Each one is closed on its own, with its own evidence."
          >
            Acceptance criteria ({{ props.task.acsTotal ?? props.task.acs.length }})
          </div>
          <!-- NUMBERED, not ticked. This list used to paint a bare ☐ in front of every line: a
               checkbox nobody can click, and no word anywhere saying what an unticked one meant.
               The number is the real handle — it is how a worker closes one criterion. -->
          <ul :class="ui.acList()">
            <li
              v-for="(ac, i) in props.task.acs"
              :key="i"
              :class="ui.acItem()"
            >
              <span
                :class="ui.acIndex()"
                :title="acTitle(i, props.task.acsTotal ?? props.task.acs.length)"
                >{{ acLabel(i) }}</span
              >
              <span
                :class="ui.prose()"
                v-html="renderMarkdown(ac)"
              />
            </li>
          </ul>
        </div>
      </template>

      <template v-if="props.task.why">
        <div>
          <div
            :class="ui.sectionLabel()"
            title="Why this task exists — the reason it was filed, kept so the work can be judged against its purpose."
          >
            Why
          </div>
          <div
            :class="ui.prose()"
            v-html="renderMarkdown(props.task.why)"
          />
        </div>
      </template>

      <!-- THE CONTEXT ADDED SINCE THIS TASK WAS FILED, and it is here among the scannable
           sections rather than at the bottom on purpose: a note is the NEWEST thing on the card —
           a correction, a constraint, a finding — and it was the one part of a task the board
           showed nowhere at all (user report, 2026-09-21). Oldest first, numbered exactly as the
           tracker numbers them in a terminal, so a number means the same thing in both places. -->
      <template v-if="props.task.notes?.length">
        <div>
          <div
            :class="ui.sectionLabel()"
            :title="NOTES_TITLE"
          >
            Context added ({{ props.task.notes.length }})
          </div>
          <ol :class="ui.noteList()">
            <li
              v-for="(entry, i) in props.task.notes"
              :key="i"
              :class="ui.noteItem({ retired: !!entry.supersededBy })"
            >
              <div :class="ui.noteHead()">
                <span
                  :class="ui.noteIndex()"
                  :title="noteIndexTitle(i, props.task.notes.length)"
                  >{{ i + 1 }}</span
                >
                <span
                  :class="ui.noteId()"
                  :title="noteHandleTitle(entry.id)"
                  >{{ entry.id }}</span
                >
                <span
                  v-if="entry.supersededBy"
                  :class="ui.pill({ tone: 'blocked' })"
                  :title="noteRetiredTitle(entry.supersededBy)"
                  >retired — superseded by {{ entry.supersededBy }}</span
                >
                <span
                  v-else-if="entry.measuredThen"
                  :class="ui.pill({ tone: 'open' })"
                  :title="NOTE_MEASURED_THEN_TITLE"
                  >measured then</span
                >
              </div>
              <div
                :class="ui.prose({ retired: !!entry.supersededBy })"
                v-html="renderMarkdown(entry.text)"
              />
            </li>
          </ol>
        </div>
      </template>

      <!-- THE FILES THAT CAME WITH THE ASK. A screenshot pasted into the capture box is stored in
           the tracker and was, until now, visible only to somebody who ran `guide attachment list`
           in a terminal — so a task whose whole point was an image on screen read on the board as
           a task with no image at all (user report, 2026-09-21).

           What is painted is the DESCRIPTION an earlier reader recorded, not the file: the bytes
           stay in the database (a stored file runs to megabytes, and this snapshot is re-sent on
           every tracker change), and the id beside each name is what `guide attachment open` takes
           to write it somewhere openable. -->
      <template v-if="props.task.attachments?.length">
        <div>
          <div
            :class="ui.sectionLabel()"
            :title="ATTACHMENTS_TITLE"
          >
            Attachments ({{ props.task.attachments.length }})
          </div>
          <ul :class="ui.fileList()">
            <li
              v-for="file in props.task.attachments"
              :key="file.id"
              :class="ui.fileItem()"
            >
              <div :class="ui.fileHead()">
                <span :class="ui.fileName()">{{ file.name }}</span>
                <span
                  :class="ui.fileMeta()"
                  :title="attachmentKindTitle(file.mime, humanSize(file.size))"
                  >{{ humanSize(file.size) }}</span
                >
                <span
                  :class="ui.fileId()"
                  :title="attachmentHandleTitle(file.id)"
                  >att:{{ file.id }}</span
                >
                <!-- Said in WORDS, not left as a blank line: "no description" and "description
                     still loading" look identical otherwise, and the difference is whether there
                     is anything to wait for. -->
                <span
                  v-if="!file.description"
                  :class="ui.pill({ tone: 'open' })"
                  :title="ATTACHMENT_UNDESCRIBED_TITLE"
                  >not described yet</span
                >
              </div>
              <div
                v-if="file.description"
                :class="ui.prose()"
                v-html="renderMarkdown(file.description)"
              />
            </li>
          </ul>
        </div>
      </template>

      <!-- LAST, and folded: the full body. It is the longest thing here and the least scannable,
           so it is available without being in the way of everything above it. -->
      <details :class="ui.disclosure()">
        <summary
          :class="ui.summary()"
          title="The task's full text as it was filed, including every observation, trap and constraint a worker is briefed with. Folded because it is usually the longest thing on this card."
        >
          {{ bodyLabel }}
        </summary>
        <div
          :class="ui.prose()"
          v-html="renderMarkdown(props.task.ask)"
        />
      </details>

      <div
        v-if="
          props.task.tags?.length ||
          props.task.priority ||
          props.task.linked !== undefined ||
          props.task.files !== undefined
        "
        :class="ui.meta()"
      >
        <span
          v-for="tag in props.task.tags"
          :key="tag"
          :class="ui.tag()"
          :title="tagTitle(tag)"
          >{{ tag }}</span
        >
        <span
          v-if="props.task.priority"
          :class="ui.pill({ tone: 'open' })"
          :title="priorityTitle(props.task.priority)"
          >priority {{ props.task.priority }}</span
        >
        <span
          v-if="props.task.linked"
          :class="ui.pill({ tone: 'neutral' })"
          :title="linkedTitle(props.task.linked)"
          >{{ props.task.linked }} linked</span
        >
        <span
          v-if="props.task.files"
          :class="ui.pill({ tone: 'neutral' })"
          :title="filesTitle(props.task.files)"
          >{{ props.task.files }} files</span
        >
      </div>

      <div>
        <div
          :class="ui.sectionLabel()"
          title="Background, a correction, something you just learned — anything the agent working this task should know. It never changes the acceptance criteria."
        >
          Add context
        </div>
        <div :class="ui.noteRow()">
          <textarea
            ref="noteBox"
            v-model="note"
            :class="ui.noteBox()"
            placeholder="Tell the agent something about this task…"
            rows="1"
            style="min-height: 34px; max-height: 160px"
            aria-label="Add context to this task"
            :title="noteTitle"
            @input="autoGrow(noteBox)"
            @keydown="onNoteKeydown"
          />
          <button
            type="button"
            :class="ui.noteSend()"
            :disabled="noteBusy"
            :aria-busy="noteBusy"
            :title="noteBusy ? BUSY_TITLE : noteTitle"
            :aria-label="
              noteBusy
                ? 'Sending the context — waiting for the board'
                : 'Add this context to the task'
            "
            @click="sendNote"
          >
            {{ noteBusy ? 'Sending…' : 'Add' }}
          </button>
        </div>
      </div>

      <div :class="ui.footer()">
        <span
          :class="ui.stamp()"
          :title="`Filed ${createdAtLabel(props.task.createdAt) || 'at an unrecorded time'}. Full tracker id: ${props.task.id} — this is what a worker is briefed with.`"
          >{{ createdAtLabel(props.task.createdAt) }} · {{ props.task.id }}</span
        >
        <!-- THE WAY OUT. A board that can only file work accumulates it: everything else on this
             card changes a task, this is the one control that gets rid of one. -->
        <button
          type="button"
          :class="ui.discardBtn()"
          :disabled="discardBusy || !!discardBlocked"
          :aria-busy="discardBusy"
          :title="discardTitle"
          :aria-label="`Discard task: ${titleText}`"
          @click="discard"
        >
          {{ discardBusy ? 'Discarding…' : 'Discard' }}
        </button>
      </div>
    </div>
  </article>
</template>
