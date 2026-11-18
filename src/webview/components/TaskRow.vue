<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_PILL, STATUS_TEXT } from '../status-palette';
  import { computed, nextTick, ref, watch } from 'vue';
  import { HEADING, PROSE_MEASURE } from '../hierarchy';
  import {
    VISION_HOLD_SUMMARY,
    type BoardTask,
    type BoardTaskAttachment,
    type BoardTaskQuestion,
    type CaptureAttachment,
    type WebviewIntent,
  } from '../../shared/protocol.ts';
  import { parseNoteFollowUp } from '../../shared/follow-up.ts';
  import { mediaState, previewKind, requestMedia } from '../attachment-media';
  import { openInEditor } from '../open-in-editor';
  import { board, send, sendTyped } from '../board-store';
  import { selectionFlag } from '../editor-selection';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { renderMarkdown } from '../md';
  import { humanSize } from '../paste-images';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';
  import {
    ACTIVITY_KIND_COPY,
    activityTimeTitle,
    AC_JUDGEMENT_LABEL,
    acJudgementTitle,
    acSubtaskLabel,
    acSubtaskTitle,
    acLabel,
    acOpenTitle,
    acProgressTitle,
    ACS_TITLE,
    acsHeading,
    acStateLabel,
    acTitle,
    acVerifiedTitle,
    ATTACHMENT_LOADING_TITLE,
    ATTACHMENT_UNDESCRIBED_TITLE,
    attachmentAltText,
    attachmentHandleTitle,
    attachmentKindTitle,
    attachmentOpenTitle,
    attachmentPreviewFailedTitle,
    attachmentPreviewTitle,
    attachmentsCountTitle,
    ATTACHMENTS_TITLE,
    blockedByLabel,
    blockedByTitle,
    childrenLabel,
    childrenSpoken,
    childrenTitle,
    createdAtLabel,
    filesTitle,
    linkedTitle,
    MESSAGE_TRIAGED_TITLE,
    MESSAGE_UNPROCESSED_TITLE,
    messageContextTitle,
    messageHandleTitle,
    messageSaidAtTitle,
    NOTE_MEASURED_THEN_TITLE,
    noteHandleTitle,
    noteIndexTitle,
    noteRetiredTitle,
    NOTES_TITLE,
    FOCUSED_TITLE,
    notesCountTitle,
    originTitle,
    parentTitle,
    QUESTION_PREVIEW_TITLE,
    priorityTitle,
    QUESTION_ANSWERED_TITLE,
    QUESTION_OPEN_TITLE,
    QUESTION_SETTLED_TITLE,
    questionHandleTitle,
    questionRetractedByTitle,
    questionRetractedTitle,
    questionSettledByTitle,
    stateLabel,
    stateTitle,
    stateTone,
    tagTitle,
    TASK_ID_TITLE,
    WORK_LOG_TITLE,
    workLogCountTitle,
    workLogLabel,
    logEntryParts,
    routineLogLabel,
    ROUTINE_LOG_TITLE,
    taskMessagesCountTitle,
    TASK_MESSAGES_TITLE,
    TASK_QUESTIONS_TITLE,
    taskTitleOf,
  } from '../useBoard';
  import { openTask } from '../nav';
  import { now } from '../clock';
  import { orderedSubtasks, subtaskStatus } from '../task-order';
  import AnswerFiles from './AnswerFiles.vue';
  import CollapsibleSection from './CollapsibleSection.vue';
  import FollowUpMessage from './FollowUpMessage.vue';
  import IdChip from './IdChip.vue';
  import SelectionToggle from './SelectionToggle.vue';

  /**
   * ONE TASK, COLLAPSED AND EXPANDED.
   *
   * Expanded, it leads with the description — the body as filed — then what the task is part of
   * and what is under it, each a link to that task, then what would make it done and the acceptance
   * criteria. Every list section folds from its heading (`CollapsibleSection`).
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
    /** Opens expanded where it stands — no scroll, unlike `focused`. A list that expands a row in
     *  place (All tasks) passes it, and drops the card again on `collapse`. */
    expanded?: boolean;
  }>();

  const emit = defineEmits<{
    collapse: [];
    expand: [];
    moveBottom: [];
    moveDown: [];
    moveTop: [];
    moveUp: [];
  }>();

  const open = ref(!!props.focused || !!props.expanded);
  const toggle = () => {
    open.value = !open.value;
    if (open.value) emit('expand');
    else emit('collapse');
  };

  /** The card itself, so a task the reader was SENT to can bring itself on screen. */
  const card = ref<HTMLElement | null>(null);

  // Following a link from a worker row or a feed line lands on this task: expand it and scroll it
  // to the top of the list. `immediate` covers the case where the Tasks tab is mounted by that
  // same navigation.
  watch(
    () => props.focused,
    isFocused => {
      if (!isFocused) return;
      open.value = true;
      void nextTick(() => card.value?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    },
    { immediate: true },
  );

  /**
   * FETCH THE PICTURES FOR A CARD SOMEBODY OPENED, and only then.
   *
   * Attachments are painted inside the expanded half of the card, so this is what the reader can
   * actually see. A board can hold dozens of tasks carrying screenshots of a megabyte each, and
   * fetching them all on mount would pull that through the port for cards nobody looked at —
   * `requestMedia` also asks at most once per file, so re-expanding costs nothing.
   */
  watch(
    () => (open.value ? (props.task.attachments ?? []) : []),
    files => {
      for (const file of files) if (previewKind(file.mime)) requestMedia(file.id);
    },
    { immediate: true },
  );

  /** The bytes for one file, in the three shapes the template asks about. Read through `mediaState`
   *  every time so the card repaints when the answer lands. */
  const mediaReady = (id: string): boolean => mediaState(id)?.status === 'ready';
  const mediaFailed = (id: string): boolean => mediaState(id)?.status === 'failed';
  const mediaSrc = (id: string): string => {
    const state = mediaState(id);
    return state?.status === 'ready' ? state.src : '';
  };
  const mediaMessage = (id: string): string => {
    const state = mediaState(id);
    return state?.status === 'failed' ? state.message : '';
  };

  /**
   * THE SMALL COPY IS A DOOR. Every image on this card is painted capped (`fileImage` is
   * `max-h-64`, so a screenshot cannot push the task off the screen it was filed to explain), and
   * at that size the text inside a screenshot cannot be read. Clicking one puts the SAME bytes up
   * full size over the panel — nothing is fetched, `mediaSrc` is what the card is already showing.
   *
   * Images only. A video is its own control: a click on it is a play, not a magnifier.
   */
  const showFile = (file: BoardTaskAttachment): void => {
    openInEditor({
      name: file.name,
      src: mediaSrc(file.id),
      alt: attachmentAltText(file.name, file.description),
    });
  };

  /**
   * FINISHED WITH. A done or archived task stays in the list — the record is the point — but it
   * is not work any more, so it stops competing with the tasks that are. The row steps back a
   * tier rather than disappearing, and the state pill still says which of the two it is in words.
   */
  const settled = computed(() => {
    const raw = props.task.stateRaw ?? props.task.state;
    return raw === 'done' || raw === 'archived';
  });

  /** The one-liner the summary/title ends up as the collapsed heading; falls back to the full ask.
   *  The rule lives in `useBoard` so a question card naming this task names it the same way. */
  const titleText = taskTitleOf(props.task);
  /**
   * THERE IS NO "SUMMARY" BLOCK in the expanded view, and the removed one was never showing
   * anything new: the collapsed heading IS `summary || ask`, and the block was rendered exactly
   * when `summary` differed from `ask` — i.e. exactly when the heading was already the summary. So
   * the first line of every open task was its own title printed twice, under a label, in the slot
   * where the reader looks first. The ask itself is not lost: it is the "Full task text" disclosure
   * below, which says how long it is before it is opened.
   */

  /**
   * Past this many characters a block of prose is FOLDED rather than printed where it sits — it is
   * then longer than everything around it put together, and leaving it open buries the scannable
   * sections under it. Below it, folding would only hide a sentence behind a click.
   */
  const LONG_PROSE = 600;

  /** How much text is behind a disclosure, said before it is opened — a reader deciding whether to
   *  open one is owed the size of what is behind it. Rounded down to the hundred: the exact count
   *  reads as a precision that means nothing. */
  const proseLabel = (what: string, text: string): string => {
    const length = text.trim().length;
    return length > LONG_PROSE ? `${what} (${Math.round(length / 100) * 100}+ characters)` : what;
  };

  /** Date and clock time: a task's log spans days, so the time alone would not place a line. */
  const logTimeLabel = (at: string): string => {
    const d = new Date(at);
    return Number.isNaN(d.getTime())
      ? at
      : d.toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
  };

  const usefulWorkLog = computed(() => (props.task.workLog ?? []).filter(e => !e.routine));
  const routineWorkLog = computed(() => (props.task.workLog ?? []).filter(e => e.routine));
  const bodyLabel = computed(() => proseLabel('Description', props.task.ask));

  /** The parent and the unfinished subtasks, in one list — each opens that task on the Tasks tab. */
  const family = computed(() => [
    ...(props.task.parent
      ? [
          {
            ...props.task.parent,
            role: 'Part of',
            title: parentTitle(props.task.parent.summary, props.task.parent.id),
          },
        ]
      : []),
    // Running, open, blocked — the order the tree paints them in — each in its status colour
    // (msg:77h76wqxptx82fzdj9g0).
    ...orderedSubtasks(props.task.id, props.task.subtasks ?? [], board.value.tasks).map(({ ref: rel, family: f }) => ({
      ...rel,
      role: 'Subtask',
      status: f && subtaskStatus(f),
      title: `Open subtask ${rel.id}: ${rel.summary}`,
    })),
  ]);
  const familyLabel = computed(() => {
    const n = props.task.subtasks?.length ?? 0;
    return props.task.parent
      ? n ? `Parent and ${n} subtask${n === 1 ? '' : 's'}` : 'Parent'
      : `Subtasks (${n})`;
  });

  /** Every task the `N linked` pill counts, named by how it is linked — each opens that task. */
  const links = computed(() =>
    (props.task.links ?? []).map(link => {
      const role =
        link.kind === 'related' ? (link.done ? 'Related, done' : 'Related') : link.done ? 'Waited on, done' : 'Waits on';
      return { ...link, role, title: `Open ${role.toLowerCase()} task ${link.id}: ${link.summary}` };
    }),
  );

  /** An originating message long enough to bury the card is folded on the SAME threshold the body
   *  uses, so "long" means one thing on this card. A short ask is printed where it sits: hiding a
   *  sentence behind a click is the reason it was unreadable in the first place. */
  const isLongMessage = (text: string): boolean => text.trim().length > LONG_PROSE;

  /** Singular when there is one. This is the section a reader comes to for a HUMAN sentence, and
   *  "Originating messages (1)" is the heading of a machine counting rows. */
  const messagesLabel = computed(() => {
    const count = props.task.messages?.length ?? 0;
    return `Originating message${count === 1 ? '' : 's'} (${count})`;
  });

  /**
   * WHICH OF THE FOUR WAYS A QUESTION READS — the tracker's own four, in the tracker's own order of
   * precedence (`questionsBlock` in `tracker/display.ts`). It is written once, here, rather than as
   * a chain of `v-if`s down the template, because the ORDER is the load-bearing part: a settled
   * question and a retracted one both have text that looks like an answer, and either read as "the
   * user said this" would hand the reader a wrong instruction.
   */
  type QuestionState = 'answered' | 'open' | 'retracted' | 'settled';
  const questionState = (q: BoardTaskQuestion): QuestionState =>
    q.settled ? 'settled' : q.answerRetractedTo ? 'retracted' : q.answer ? 'answered' : 'open';

  /**
   * THE FILES A HELD QUESTION IS ASKING ABOUT — empty for every other question.
   *
   * The task is blocked because no model in reach can read them (`VISION_HOLD_SUMMARY`, written by
   * the host), so the person answering is the only reader left, and they are shown the picture
   * rather than its filename. Only while the question is open: once it is answered the description
   * is on the file itself and the attachments surface below paints it there.
   */
  const questionFiles = (q: BoardTaskQuestion) =>
    q.summary === VISION_HOLD_SUMMARY && questionState(q) === 'open'
      ? (props.task.attachments ?? []).filter(
          f => previewKind(f.mime) === 'image' && !f.description,
        )
      : [];

  /** Label and tone per state — said in WORDS on a pill, never carried by colour alone. */
  const QUESTION_COPY: Record<
    QuestionState,
    { label: string; title: string; tone: 'active' | 'done' | 'fault' | 'question' }
  > = {
    open: { label: 'waiting on you', title: QUESTION_OPEN_TITLE, tone: 'question' },
    answered: { label: 'answered', title: QUESTION_ANSWERED_TITLE, tone: 'done' },
    retracted: {
      label: 'answer retracted',
      title:
        'The recorded answer was found to be wrong and must not be acted on — what stands instead is named below it.',
      tone: 'fault',
    },
    settled: { label: 'settled on evidence', title: QUESTION_SETTLED_TITLE, tone: 'active' },
  };

  /**
   * ANSWER IT WHERE YOU ARE READING IT.
   *
   * USER, 2026-09-22: _"I should still be able to see/adjust my responses on tasks (per task)."_
   * The Questions tab is a flat queue across every task and is the right place to work through a
   * backlog; it is the wrong place to settle a decision you only understood by reading the task
   * around it. So an open question is answerable here too, through the SAME `parkAnswer` intent the
   * queue sends — one route into the tracker, one set of refusals, one busy key per question.
   *
   * ONLY WHILE IT IS OPEN. An answer already recorded is not editable, here or anywhere: the
   * tracker refuses a second answer on purpose (`{"page":"answer"}` — "already answered") because
   * the user's recorded words are never rewritten under a reader who has already acted on them.
   * Changing one is `retractAnswer`, which demands a replacement and the evidence that the first
   * answer was wrong. The given answer stays below, verbatim and labelled as theirs.
   */
  const answerDrafts = ref<Record<string, string>>({});
  const answerBoxes = ref<Record<string, HTMLTextAreaElement | null>>({});
  const setAnswerBox = (questionId: string, el: unknown) => {
    answerBoxes.value[questionId] = (el as HTMLTextAreaElement | null) ?? null;
  };
  const answerFiles = ref<Record<string, CaptureAttachment[]>>({});
  const answerFileBoxes: Record<string, InstanceType<typeof AnswerFiles> | null> = {};
  const setAnswerFiles = (questionId: string, el: unknown) => {
    answerFileBoxes[questionId] = (el as InstanceType<typeof AnswerFiles> | null) ?? null;
  };
  const answerBusy = (questionId: string) => isBusy(controlKey('parkAnswer', questionId));
  const sendAnswer = (questionId: string) => {
    const text = (answerDrafts.value[questionId] ?? '').trim();
    const files = answerFiles.value[questionId] ?? [];
    // Files alone are an answer too; the host names them as its words.
    if (!text && files.length === 0) return;
    // `restore` puts the words back in THIS box if the host refuses them — the same contract the
    // question card on the queue has, so a refusal never costs the user what they typed.
    sendTyped(
      {
        type: 'parkAnswer',
        taskId: props.task.id,
        questionId,
        answer: text,
        ...(files.length > 0 ? { attachments: files } : {}),
        // Fixed at the press: the host may handle it after a folder switch.
        ...(board.value.root ? { root: board.value.root } : {}),
        ...selectionFlag(),
      },
      text,
      restored => {
        answerDrafts.value[questionId] = restored;
        answerFiles.value[questionId] = [...files, ...(answerFiles.value[questionId] ?? [])];
        void nextTick(() => autoGrow(answerBoxes.value[questionId]));
      },
    );
    answerDrafts.value[questionId] = '';
    answerFiles.value[questionId] = [];
    void nextTick(() => autoGrow(answerBoxes.value[questionId]));
  };
  const onAnswerKeydown = (e: KeyboardEvent, questionId: string) => {
    if (!isSubmitChord(e)) return;
    e.preventDefault();
    sendAnswer(questionId);
  };

  /** How many of this task's questions are still holding it — the one number that explains a
   *  `blocked` pill on the header, said on the section heading rather than left to be counted. */
  const openQuestions = computed(
    () => (props.task.questions ?? []).filter(q => questionState(q) === 'open').length,
  );
  const questionsLabel = computed(() => {
    const total = props.task.questions?.length ?? 0;
    return openQuestions.value > 0
      ? `Questions (${total}, ${openQuestions.value} waiting on you)`
      : `Questions (${total})`;
  });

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
  const noteFiles = ref<CaptureAttachment[]>([]);
  const noteFileBox = ref<InstanceType<typeof AnswerFiles> | null>(null);
  const sendNote = () => {
    const text = note.value.trim();
    const files = noteFiles.value;
    // Files alone are context too; the host names them as its words.
    if (!text && files.length === 0) return;
    sendTyped(
      {
        type: 'addTaskContext',
        taskId: props.task.id,
        note: text,
        ...(files.length > 0 ? { attachments: files } : {}),
        ...selectionFlag(),
      },
      text,
      restored => {
        note.value = restored;
        noteFiles.value = [...files, ...noteFiles.value];
        void nextTick(() => autoGrow(noteBox.value, true));
      },
    );
    note.value = '';
    noteFiles.value = [];
    void nextTick(() => autoGrow(noteBox.value, true));
  };
  // The placeholder wraps with the box's width, so the box is fitted again whenever that changes —
  // on first layout, on a panel resize, and when the button beside it swaps "Add" ↔ "Sending…".
  // Height changes are skipped: they are this fit's own writes.
  watch(noteBox, (el, _, onCleanup) => {
    if (!el) return;
    let width = -1;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      autoGrow(el, true);
    });
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  });
  const onNoteKeydown = (e: KeyboardEvent) => {
    if (!isSubmitChord(e)) return;
    e.preventDefault();
    sendNote();
  };
  const chord = submitChordLabel();

  /**
   * EDIT / REMOVE ONE CONTEXT NOTE, addressed by its `dx……` handle — the tracker's `correct-note`
   * and `delete-note` pages. One note is open for editing at a time; a refused save reopens it
   * with the typed words, and a remove is confirmed by the host before anything is deleted.
   */
  const editingNote = ref<string | null>(null);
  const editText = ref('');
  const editBox = ref<HTMLTextAreaElement[]>([]);
  const growEditBox = () => void nextTick(() => autoGrow(editBox.value[0] ?? null));
  const startEdit = (id: string, text: string) => {
    editingNote.value = id;
    editText.value = text;
    void nextTick(() => {
      growEditBox();
      editBox.value[0]?.focus();
    });
  };
  const cancelEdit = () => {
    editingNote.value = null;
  };
  const saveEdit = (id: string, original: string) => {
    const text = editText.value.trim();
    if (!text || text === original) return cancelEdit();
    sendTyped({ type: 'correctTaskNote', taskId: props.task.id, noteId: id, text }, text, restored =>
      startEdit(id, restored),
    );
    cancelEdit();
  };
  const onEditKeydown = (e: KeyboardEvent, id: string, original: string) => {
    if (e.key === 'Escape') return cancelEdit();
    if (!isSubmitChord(e)) return;
    e.preventDefault();
    saveEdit(id, original);
  };
  const removeNote = (id: string) =>
    send({ type: 'deleteTaskNote', taskId: props.task.id, noteId: id });
  const noteEditBusy = (id: string) => isBusy(controlKey('correctTaskNote', id));
  const noteRemoveBusy = (id: string) => isBusy(controlKey('deleteTaskNote', id));
  /** Said on the box, because WHERE the note goes depends on whether the task is being worked. */
  const noteTitle = computed(() =>
    (props.task.stateRaw ?? props.task.state) === 'in_progress'
      ? `Add a note to this task. It is being worked right now, so the note is pushed to the agent executing it as well as recorded on the task. ${chord} sends it.`
      : `Add a note to this task. It is recorded on the task and read by whichever agent picks it up. ${chord} sends it.`,
  );

  /**
   * PER ROW, not per board: the keys carry this task's id, so one row pulsing leaves every other
   * row still. It only PAINTS — the arrows stay live while a move is in flight, because a second
   * press is computed against the optimistic order (`optimistic.ts`), the host runs moves in the
   * order they were sent (`moveTask`), and the user moving a task up twice means two places.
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
   * A task a worker is holding is discarded in the same press: once it leaves `in_progress` the
   * lane's `enforceClaim` stops that worker. Refused only on one already archived, which says so in
   * the title instead of hiding the button, the same way the queue arrows stay painted at a group edge.
   */
  const discardBusy = computed(() => isBusy(controlKey('discardTask', props.task.id)));
  const rawState = computed(() => props.task.stateRaw ?? props.task.state);
  const discardBlocked = computed(() =>
    rawState.value === 'archived' ? 'Already discarded — it is archived and no worker will be given it.' : '',
  );
  const discardTitle = computed(() =>
    discardBusy.value
      ? BUSY_TITLE
      : discardBlocked.value ||
        'Throw this task away: it is archived, so no worker is ever given it. Nothing is deleted — its history is kept and an agent can reopen it. You are asked to confirm first.',
  );
  const discard = () => props.send({ type: 'discardTask', taskId: props.task.id });

  /**
   * MOVE TO ANOTHER FOLDER — beside discard. A task being worked moves too: its row leaves this
   * folder, so the lane here stops the worker, and the lanes there carry it on. The messages it was
   * filed from, its subtree and its notes go with it; the host asks which folder and shows the list
   * before moving.
   */
  const folderMoveBusy = computed(() => isBusy(controlKey('moveTaskToFolder', props.task.id)));
  const folderMoveTitle = computed(() =>
    folderMoveBusy.value
      ? BUSY_TITLE
      : 'Move this task to another folder, with the messages it was filed from, its subtasks and notes. You pick the folder and confirm first.',
  );
  const moveToFolderPress = () => props.send({ type: 'moveTaskToFolder', taskId: props.task.id });

  /**
   * FINISH, PARK, REOPEN — the three state moves, beside the queue arrows on the collapsed row.
   *
   * ON THE ROW, not behind the disclosure where `discard` sits, and the two placements say what the
   * difference is. The proto makes exactly these the primary per-row gesture — every row carries
   * `Done` and `Postpone`, and its list teaches "swipe a task right to finish, left to postpone" —
   * so they are reached by looking at the list, which is the whole point of them. Discard stays
   * behind the fold because it is the one control that takes the task away.
   *
   * EVERY ONE CONFIRMS FIRST now, like `discard` — USER RULING 2026-09-24: a mis-click on a task
   * button costs too much to leave one-press, and the damage (a task nobody checked stamped done, a
   * finished task handed to a worker again) is not anything the row's own Reopen pays for. Each
   * title says so, the way discard's does, so the modal is never a surprise.
   *
   * SWAPPED, not disabled. The board's habit is to keep a control painted and say why it is dead
   * (the queue arrows at a group edge, discard on a running task), and that is right for a
   * condition that CHANGES — move the row and the arrow comes back. "This task is not finished, so
   * there is nothing to reopen" never changes while the row is where it is, and a permanently dead
   * third button on every open row is noise on the one line a reader scans. So a live row offers
   * Finish and Park, a closed or parked one offers Reopen, and the transient blocks below are what
   * is still said rather than hidden.
   */
  const finishBusy = computed(() => isBusy(controlKey('finishTask', props.task.id)));
  const parkBusy = computed(() => isBusy(controlKey('parkTask', props.task.id)));
  const reopenBusy = computed(() => isBusy(controlKey('reopenTask', props.task.id)));

  /** Parked or finished — the states with a way BACK rather than a way on. `questions` is not one
   *  of them: see `reopenBlocked`. */
  const canReopen = computed(
    () =>
      rawState.value === 'done' ||
      rawState.value === 'archived' ||
      rawState.value === 'feedback' ||
      rawState.value === 'questions',
  );

  /**
   * THE ONE ROW THAT CANNOT BE REOPENED FROM HERE, and it has to say so rather than fail silently.
   *
   * A question-held task's state is not written by the `state` page at all — the tracker's
   * `task_questions_state` event derives it from the unanswered count, so setting it to `open`
   * would be reverted within the same write and the press would look like it did nothing. The way
   * back from there is answering the question, which is what the title points at.
   */
  const reopenBlocked = computed(() =>
    rawState.value === 'questions'
      ? 'It is held by a question, not by its state — answering the question on the Questions tab is what reopens it.'
      : '',
  );
  const reopenTitle = computed(() =>
    reopenBusy.value
      ? BUSY_TITLE
      : reopenBlocked.value ||
        (settled.value
          ? 'Reopen this task: it goes back to the open queue and a worker can pick it up again. Its per-criterion verification is cleared and a note records that the old completion evidence is stale. You are asked to confirm first.'
          : 'Bring this task back into the open queue, where a worker can pick it up again. You are asked to confirm first.'),
  );
  const reopen = () => props.send({ type: 'reopenTask', taskId: props.task.id });

  /** Only the validate lane holds a state move back — said on the control, never hidden. A row a
   *  worker holds is not refused: leaving `in_progress` stops its worker (`enforceClaim`). */
  const validatingBlocked = computed(() =>
    rawState.value === 'validating'
      ? 'Its own worker called it finished and the validate lane is checking it — let that finish.'
      : '',
  );
  /** Finish does NOT wait for the worker (user message eilx7yzoamo39sj8d801: "I must be able to
   *  mark task done even if it's being worked on"). The row lands on `done`, the lane stops its
   *  worker the moment the row leaves `in_progress` (`enforceClaim`), and the tracker refuses that
   *  worker any `start`/`state` that would move a user-closed task back (`userClosedRefusal`). */
  const finishTitle = computed(() =>
    finishBusy.value
      ? BUSY_TITLE
      : validatingBlocked.value ||
        (rawState.value === 'in_progress'
          ? 'Mark this task finished while its worker is still on it — the worker is stopped, and your ruling stands: no check is run and no criterion is verified. Reopen brings it back. You are asked to confirm first.'
          : '') ||
        'Mark this task finished — your own ruling, so no check is run and no criterion is verified. The task records that, and Reopen brings it back. You are asked to confirm first.',
  );
  const parkTitle = computed(() =>
    parkBusy.value
      ? BUSY_TITLE
      : validatingBlocked.value ||
        (rawState.value === 'in_progress'
          ? 'Set this task aside while its worker is still on it — the worker is stopped, the task stays on the board under Parked with its history, and no worker is given it until you reopen it. You are asked to confirm first.'
          : '') ||
        'Set this task aside: it stays on the board under Parked and keeps its history, but no worker is given it until you reopen it. You are asked to confirm first.',
  );
  const finish = () => props.send({ type: 'finishTask', taskId: props.task.id });
  const park = () => props.send({ type: 'parkTask', taskId: props.task.id });
  const stopBusy = computed(() => isBusy(controlKey('stopTask', props.task.id)));
  const stopTitle = computed(() =>
    stopBusy.value
      ? BUSY_TITLE
      : 'Stop working this task: its worker is stopped, the task is parked with its history, and the lane moves on. You are asked to confirm first.',
  );
  const stop = () => props.send({ type: 'stopTask', taskId: props.task.id });

  /**
   * WORK NOW — the user has something more urgent than what is running. Only on an `open` row:
   * a running task is already being worked, and a parked or question-held one has to come back
   * first. The host asks first and names the task it will pause.
   */
  const takeOverBusy = computed(() => isBusy(controlKey('takeOverTask', props.task.id)));
  const takeOverTitle = computed(() =>
    takeOverBusy.value
      ? BUSY_TITLE
      : 'Work this task now: whatever is running is stopped and goes back to the open queue with its work log kept, and this task is worked next. You are asked to confirm first.',
  );
  const takeOver = () => props.send({ type: 'takeOverTask', taskId: props.task.id });

  /**
   * WAKE — a deferred row back in the queue now, without waiting for its time or condition
   * (msg:pcww9u62vrxxuplok68u). One press, no confirm: it only drops a wait, and a worker that
   * finds the wait still needed defers again.
   */
  const wakeBusy = computed(() => isBusy(controlKey('wakeTask', props.task.id)));
  const wakeTitle = computed(() =>
    wakeBusy.value
      ? BUSY_TITLE
      : 'Wake this task now: its deferral is dropped and it goes back to the queue, where a worker picks it up.',
  );
  const wake = () => props.send({ type: 'wakeTask', taskId: props.task.id });

  /**
   * THE PER-CRITERION STATE, BY CRITERION NUMBER — what turns the AC list from a numbered list into
   * a checklist. Keyed by the 1-based `AC N` the list already paints, which is the number the
   * tracker records a check against, so no index arithmetic happens twice.
   */
  const acChecks = computed(() => new Map((props.task.acChecks ?? []).map(c => [c.ac, c])));
  const acVerified = (index: number): boolean => acChecks.value.has(index + 1);
  const acStateTitle = (index: number): string => {
    const check = acChecks.value.get(index + 1);
    return check ? acVerifiedTitle(index, check) : acOpenTitle(index);
  };

  /**
   * WHAT A ROW NOBODY HAS OPENED SAYS ABOUT ITS TASK.
   *
   * A collapsed row used to be a state pill, a title and a six-character id — so finding which work
   * was nearly done, which was tagged what, or which carried context nobody had read meant opening
   * every row in the list one at a time. Every one of these numbers is already on `BoardTask` and
   * already painted further down this same card; the gap was that none of it was painted until the
   * card was opened.
   *
   * ONLY WHILE COLLAPSED (see the template). Expanded, each of these is printed by the section it
   * belongs to — `acsHeading` counts the criteria, the notes/messages/attachments headings carry
   * their own counts, and the meta footer carries the tags with `linked` and `files` beside them —
   * so painting the strip as well would print every one of these facts twice on one open card.
   *
   * PRIORITY IS DELIBERATELY NOT HERE, though it is on `BoardTask` too: the list is already sorted
   * by that rank and the row carries the two arrows that change it, so the number would only
   * restate the row's own position in the list it is sitting in.
   */
  const acsTotal = computed(() => props.task.acsTotal ?? props.task.acs?.length ?? 0);
  const acsVerified = computed(() => acChecks.value.size);

  /** A research row's state in words; an answered one nobody read back says so. */
  const researchState = (r: { state: string; unread?: boolean }): string =>
    r.state === 'timed-out' ? 'timed out' : r.state === 'answered' && r.unread ? 'answered, unread' : r.state;
  /** How long ago the run was spawned: `3m`, `1h`, `2d`; empty when the time is unreadable. */
  const researchAge = (iso: string): string => {
    const ms = now.value - new Date(iso).getTime();
    if (Number.isNaN(ms)) return '';
    const m = Math.max(0, Math.floor(ms / 60_000));
    return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
  };

  /** The counts, in one list, so the template does not repeat a `v-if` per number. Each is dropped
   *  at zero rather than painted as `0 notes`: a row saying a task has none of something spends the
   *  reader's attention to tell them nothing. */
  const counts = computed(() =>
    [
      { key: 'linked', label: 'linked', n: props.task.linked ?? 0, title: linkedTitle },
      { key: 'files', label: 'files', n: props.task.files ?? 0, title: filesTitle },
      {
        key: 'notes',
        label: 'notes',
        n: props.task.notes?.length ?? 0,
        title: notesCountTitle,
      },
      {
        key: 'log',
        label: 'log entries',
        n: usefulWorkLog.value.length,
        title: workLogCountTitle,
      },
      {
        key: 'messages',
        label: 'messages',
        n: props.task.messages?.length ?? 0,
        title: taskMessagesCountTitle,
      },
      {
        key: 'attachments',
        label: 'attachments',
        n: props.task.attachments?.length ?? 0,
        title: attachmentsCountTitle,
      },
    ].filter(c => c.n > 0),
  );

  /** Nothing to say means no strip at all — a freshly-captured task with no tags, no criteria and
   *  no context must not grow an empty second line under its title. */
  const hasFacets = computed(
    () => acsTotal.value > 0 || !!props.task.tags?.length || counts.value.length > 0,
  );

  /**
   * WHERE THIS TASK SITS AMONG THE OTHERS — what it is part of, what is left under it, what it is
   * waiting on. The list is flat, so nothing else on the row can carry any of it: a subtask read as
   * free-standing work, a parent showed no sign that four children stood between it and done, and a
   * task held by a `depends` edge looked exactly like one nobody had picked up.
   *
   * PAINTED IN BOTH STATES, unlike the counts above. Those are collapsed-only because the open card
   * re-prints every one of them under its own heading; a relation has no such section, so hiding it
   * on expand would mean OPENING a row loses the one thing that says what it belongs to.
   *
   * Each chip carries the other task's one-liner rather than its id — `part of av16v0` says a
   * parent exists and nothing about what it is — and each says in words what its colour says, so a
   * reader who cannot tell rose from grey loses nothing.
   */
  const relations = computed(() => {
    // Only the two tones this card's `relation` slot defines — a chip is either a shape (grey) or
    // a stall (rose), and nothing here needs the rest of the board's palette.
    const out: {
      key: string;
      label: string;
      spoken: string;
      title: string;
      tone: 'blocked' | 'neutral';
    }[] = [];
    const parent = props.task.parent;
    if (parent)
      out.push({
        key: 'parent',
        tone: 'neutral',
        label: `part of ${parent.summary}`,
        spoken: `part of ${parent.summary}`,
        title: parentTitle(parent.summary, parent.id),
      });
    // A set that has all landed still shows (`3/3`): it says the subtasks no longer hold this up.
    const total = props.task.subtasksTotal ?? 0;
    const done = total - (props.task.children ?? 0);
    if (total)
      out.push({
        key: 'children',
        tone: 'neutral',
        label: childrenLabel(done, total),
        spoken: childrenSpoken(done, total),
        title: childrenTitle(done, total),
      });
    const blockers = props.task.blockedBy ?? [];
    if (blockers.length)
      out.push({
        key: 'blockedBy',
        // The one relation that is a STALL rather than a shape: this task cannot be served at all
        // until the other end lands, which is the same thing the blocked state pill means.
        tone: 'blocked',
        label: blockedByLabel(blockers),
        spoken: `waiting on ${blockers.map(b => b.summary).join(', ')}`,
        title: blockedByTitle(blockers),
      });
    const deferred = props.task.deferred;
    if (deferred) {
      // A time alone reads as today: a deferral to 09:00 two days out looked overdue at 10:52.
      const at = deferred.until ? new Date(deferred.until) : undefined;
      const until = at?.toLocaleString([], {
        ...(at.toDateString() === new Date().toDateString() ? {} : { month: 'short', day: 'numeric' }),
        hour: '2-digit',
        minute: '2-digit',
        // 24-hour: en-US printed 19:00 as "07:00 PM", which read as a morning deferral long overdue.
        hourCycle: 'h23',
      });
      const when = [until ? `until ${until}` : '', deferred.on ? `on ${deferred.on}` : '']
        .filter(Boolean)
        .join(' and ');
      out.push({
        key: 'deferred',
        // Not served until then, like a blocker: the same stall colour.
        tone: 'blocked',
        label: `deferred ${when}`,
        spoken: `deferred ${when}${deferred.reason ? `: ${deferred.reason}` : ''}`,
        title: deferred.reason ? `Deferred: ${deferred.reason}` : 'Deferred',
      });
    }
    return out;
  });

  /**
   * THE SAME STRIP, SPOKEN. The header is a button carrying an `aria-label`, and a label REPLACES
   * the element's content for a screen reader — so painting the facets inside it would hand a
   * sighted reader the whole strip and a screen-reader user nothing at all. Said here in sentences
   * rather than as the row's shorthand: "2/3" read aloud is two numbers with no noun.
   */
  const facetsSpoken = computed(() => {
    const said: string[] = [];
    if (acsTotal.value)
      said.push(`${acsVerified.value} of ${acsTotal.value} acceptance criteria verified`);
    if (props.task.tags?.length) said.push(`tagged ${props.task.tags.join(', ')}`);
    for (const count of counts.value) said.push(`${count.n} ${count.label}`);
    return said.join(', ');
  });

  /**
   * THE HEADER BUTTON'S WHOLE SPOKEN NAME, in one place.
   *
   * An `aria-label` REPLACES the element's content for a screen reader, so anything painted inside
   * this button that is not said here reaches nobody. The relations are said in BOTH states (they
   * are painted in both); the facet counts only while the row is shut, which is the only time they
   * are painted.
   */
  /** A held row reads `blocked`, not the `open` it is stored as: it is not among the work to serve. */
  const pillState = computed(() => {
    const raw = props.task.stateRaw ?? props.task.state;
    return props.task.held && raw === 'open' ? 'blocked' : raw;
  });

  /** What holds a `held` row and why. Another task's hold paints as a link to that task, its title
   *  clamped (msg:z7k2dnn10yh11sanx4ds): the full title in running text ran for lines. The id and
   *  the why move into the link's tooltip; the spoken line keeps all of it. */
  const heldLine = computed(() => {
    const by = props.task.held ? props.task.heldBy : undefined;
    if (!by) return undefined;
    if (by.via === 'self') return { lead: `Blocked: ${by.why}`, spoken: `Blocked: ${by.why}` };
    const what = by.via === 'ancestor' ? 'parent' : by.via;
    const paused = by.via === 'ancestor' && by.why === 'paused by you';
    return {
      lead: paused ? 'Paused with parent' : `Blocked on ${what}`,
      spoken: `Blocked on ${what} ${by.id} ${by.summary} — ${by.why}`,
      link: { id: by.id, summary: by.summary, title: `${by.summary} (${by.id}) — ${by.why}. Press to open it.` },
    };
  });

  const headerLabel = computed(() => {
    const said = [`${open.value ? 'Collapse' : 'Expand'} task: ${titleText}`];
    if (props.focused) said.push('Opened from a link');
    if (props.task.origin)
      said.push(
        props.task.origin === 'user' ? 'From your message' : 'From Harness',
      );
    for (const relation of relations.value) said.push(relation.spoken);
    if (heldLine.value) said.push(heldLine.value.spoken);
    if (!open.value && facetsSpoken.value) said.push(facetsSpoken.value);
    return said.join('. ');
  });

  const uiFn = tv({
    slots: {
      noteRow: 'flex gap-2 min-w-0 items-start',
      noteBox:
        'flex-1 min-w-0 px-2 py-1.5 rounded-lg bg-zinc-950/60 border border-zinc-500 text-[13px] resize-none overflow-y-auto',
      noteSend:
        'shrink-0 px-2.5 py-1.5 rounded-lg bg-zinc-700 hover:bg-zinc-600 text-[11px] font-medium disabled:opacity-40 disabled:cursor-progress',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      // `isolate`: the card is its own stacking context, so the `z-10` control columns below rank
      // only against the rest of this card. Without it they ranked against the whole tab and
      // painted over the sticky capture bar (`z-[5]`, TasksTab.vue) as the list scrolled under it.
      card: 'isolate rounded-xl border border-zinc-800/70 bg-zinc-900/40 overflow-hidden scroll-mt-4',
      // `relative` anchors the header button's stretched `::after`, so a click on the title line
      // under the row expands the task just as a click on the pill does.
      headerBlock: 'relative',
      headerRow: 'flex items-center min-w-0',
      // `relative z-10` on both control columns: above the header button's stretched `::after`.
      // Two columns: to-the-end beside one-place, top row up, bottom row down.
      moveCol: 'relative z-10 grid grid-cols-2 shrink-0 pl-1.5 py-1',
      moveBtn:
        'leading-none text-[9px] px-1 py-px rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 disabled:opacity-25 disabled:hover:bg-transparent disabled:hover:text-zinc-400 disabled:cursor-default',
      header:
        "flex w-full items-center gap-2 px-3 py-2 min-w-0 cursor-pointer select-none text-left after:absolute after:inset-0 after:content-['']",
      chevron: 'text-[10px] text-zinc-400 w-3 text-center shrink-0',
      // The header's own column, so the metadata strip can sit UNDER the pill rather than after
      // it: at 360px anything appended to that line would be pushed off the panel instead of
      // wrapping where it can be read.
      headerBody: 'flex-1 min-w-0 flex flex-col gap-1',
      headerTop: 'flex items-center gap-2 min-w-0',
      // The state moves, mirroring `moveCol` on the other side of the header button. Outside that
      // button for the same reason the arrows are: a control nested in another button has no
      // keyboard of its own.
      stateCol: 'relative z-10 flex shrink-0 items-center gap-0.5 pr-1.5',
      // Bigger than a queue arrow and tinted by what it does, because these are the row's PRIMARY
      // gestures and the arrows are an adjustment. Still glyph-sized: at 360px the title needs
      // every pixel it can keep, and each one carries its whole sentence in `title`/`aria-label`.
      stateBtn:
        'leading-none text-[12px] px-1.5 py-1 rounded-lg text-zinc-400 hover:bg-zinc-800 disabled:opacity-30 disabled:cursor-default disabled:hover:bg-transparent',
      // WRAPS, because this is a sidebar first: eight facets on a 360px column is three lines, and
      // three readable lines beat one line with five of them clipped off the right edge.
      // `relative z-[1]`, here and on `relations`: above the stretched `::after`, so each chip's
      // tooltip still shows; a click on one still bubbles to the header button.
      facets: 'relative z-[1] flex items-center gap-x-2 gap-y-1 flex-wrap min-w-0',
      // `2/3` — the one facet that is a MEASUREMENT rather than a label, so it is the one that is
      // allowed to be loud. `tabular-nums` so a column of rows lines its numbers up.
      acProgress:
        'shrink-0 rounded px-1.5 py-px text-[10px] font-semibold tabular-nums text-zinc-300 bg-zinc-800 border border-zinc-700',
      // Everything counted is PLAIN TEXT, not a chip. Five more bordered pills beside the tags
      // turned the row into a wall of boxes with no shape to it; muted text behind a chipped tag
      // keeps the tags findable, which is what the eye is actually scanning this line for.
      facetCount: 'shrink-0 text-[11px] text-zinc-400 whitespace-nowrap',
      // WHAT THIS TASK IS PART OF / WAITING ON — its own line under the title, above the counts.
      // A chip here carries a whole task TITLE, so unlike `pill` it is allowed to shrink and clip:
      // `min-w-0` + `truncate` keep the longest parent summary inside a 360px sidebar instead of
      // pushing the row's own id off the right edge. The tooltip prints it in full.
      relations: 'relative z-[1] flex items-center gap-x-2 gap-y-1 flex-wrap min-w-0',
      // NOT `inline-flex` like `pill`: `truncate` puts its ellipsis on the element whose own text
      // overflows, and a flex container's text sits in an anonymous child instead — so an
      // inline-flex chip clips at the card edge with no ellipsis and no sign it was cut. As a
      // plain block flex item it shrinks (`min-w-0`) and ends in `…`.
      relation:
        'block min-w-0 max-w-full rounded-full px-2 py-0.5 text-[11px] font-medium border truncate',
      facetTag: 'shrink-0 px-1.5 py-px rounded-full bg-zinc-800 text-[10px] text-zinc-300',
      // WHAT THE TASK IS, and now plainly the loudest thing in the row. At 13px/500 it was
      // barely above the id beside it and quieter than the filled state pill in front of it, so a
      // list of tasks scanned as a column of coloured chips with grey text after them.
      // Clamped to two lines while the row is collapsed (msg:e4l0pqzzdwcaycmkpogi), in full once
      // it is open — see the `open` variant. Never `truncate`: one line hid what the task was.
      // `mb-2`, not `pb-2`: the clamp clips at the padding edge, so bottom padding showed the
      // top half of a third line (msg:us2mik8n6n16vlt76bu6).
      title: 'px-3 mb-2 -mt-1 break-words text-sm font-semibold text-zinc-100',
      held: `flex items-baseline gap-1 px-3 mb-2 -mt-1 break-words text-xs ${STATUS_TEXT.blocked}`,
      heldLead: 'shrink-0 whitespace-nowrap',
      // `relative z-[1]`: above the header button's stretched `::after`, or a click opens the row.
      heldLink: 'relative z-[1] min-w-0 line-clamp-2 text-left text-sky-300 hover:underline cursor-pointer',
      id: 'shrink-0 text-[10px] text-zinc-450 font-mono',
      origin: 'shrink-0 text-[9px] leading-none',
      // 16px BETWEEN SECTIONS against 6px from a label to the text it names. The two used to be
      // 12px and 4px — close enough that seven labelled blocks read as one undifferentiated wall,
      // which is the ambiguous-spacing failure: a label has to belong visibly to its own body
      // before the sections can be told apart at all.
      inspector: 'px-3 pb-3 pt-2 space-y-4 border-t border-zinc-800/60',
      sectionLabel: `${HEADING.group} mb-1.5`,
      // A reading measure. Expanded in the editor-wide tab a done-when ran the full panel width.
      prose: `md text-[13px] leading-relaxed ${PROSE_MEASURE}`,
      acList: 'space-y-1.5',
      acItem: 'flex items-start gap-2 min-w-0',
      acMark: 'shrink-0 w-3 text-center text-[11px] leading-[18px] select-none',
      acJudgement:
        'shrink-0 mt-px rounded px-1.5 py-px text-[10px] font-medium text-amber-300 bg-amber-950/40 border border-amber-800/60',
      acIndex:
        'shrink-0 mt-px rounded px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-zinc-400 bg-zinc-800 border border-zinc-700',
      noteList: 'space-y-2',
      noteItem: 'min-w-0',
      noteHead: 'flex items-center gap-1.5 flex-wrap mb-0.5',
      noteIndex:
        'shrink-0 rounded px-1.5 py-px text-[10px] font-semibold text-zinc-400 bg-zinc-800 border border-zinc-700',
      noteId: 'shrink-0 text-[10px] text-zinc-400 font-mono',
      noteActions: 'ml-auto flex gap-1',
      noteAction:
        'shrink-0 px-1.5 py-0.5 rounded border border-zinc-800 text-[10px] font-medium text-zinc-400 hover:text-zinc-200 hover:border-zinc-600 hover:bg-zinc-800/60 disabled:opacity-40 disabled:cursor-progress',
      noteRemove:
        'shrink-0 px-1.5 py-0.5 rounded border border-zinc-800 text-[10px] font-medium text-zinc-400 hover:text-rose-300 hover:border-rose-500/40 hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-progress',
      questionList: 'space-y-2.5',
      questionItem: 'min-w-0',
      questionHead: 'flex items-center gap-1.5 flex-wrap mb-0.5',
      questionId: 'shrink-0 text-[10px] text-zinc-400 font-mono',
      questionBlock: 'mt-1 border-l-2 border-zinc-700 pl-2',
      questionLabel: `${HEADING.group} mb-0.5`,
      questionEvidence: 'mt-0.5 text-[11px] text-zinc-400',
      settledPair: 'grid grid-cols-2 gap-3',
      // The answer box for an OPEN question, styled as the card's other input (`noteRow`) rather
      // than as the queue's: it sits inside a question list inside a task card, and a box at the
      // queue's weight there would outrank the task's own controls.
      answerRow: 'flex gap-2 min-w-0 items-start mt-1',
      answerBox:
        'flex-1 min-w-0 px-2 py-1.5 rounded-lg bg-zinc-950/60 border border-zinc-500 text-[13px] resize-none overflow-y-auto',
      answerSend:
        'shrink-0 px-2.5 py-1.5 rounded-lg bg-emerald-800 hover:bg-emerald-700 text-[11px] font-medium disabled:opacity-40 disabled:cursor-progress',
      answerHint: `mt-1 text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      messageList: 'space-y-2',
      messageItem: 'min-w-0 border-l-2 border-zinc-700 pl-2',
      messageHead: 'flex items-baseline gap-1.5 flex-wrap mb-0.5',
      messageId: 'shrink-0 text-[10px] text-zinc-400 font-mono',
      messageMeta: 'shrink-0 text-[10px] text-zinc-400',
      logList: 'mt-2 space-y-2',
      logItem: 'min-w-0 border-l-2 border-zinc-700 pl-2',
      logHead: 'flex items-baseline gap-1.5 flex-wrap mb-0.5',
      fileList: 'space-y-2',
      fileItem: 'min-w-0',
      fileHead: 'flex items-baseline gap-1.5 flex-wrap mb-0.5',
      fileName: 'min-w-0 break-all text-[12px] font-medium text-zinc-200',
      fileMeta: 'shrink-0 text-[10px] text-zinc-400',
      fileId: 'shrink-0 text-[10px] text-zinc-400 font-mono',
      // Capped, never scaled to the card: a screenshot is usually far wider than a sidebar and a
      // preview that fills the column pushes everything else off the screen it was meant to
      // explain. `object-contain` so nothing is cropped — a cropped screenshot is a wrong one.
      filePreview: 'mb-1',
      /** The image is inside a real `<button>`, so it has a name, a focus ring and the keyboard.
       *  `block`/`p-0`: a button's own box would otherwise sit the picture on a baseline with a
       *  few pixels of button under it. `cursor-zoom-in` says what the click does before it is
       *  made — the one hint a picture cannot carry in words. */
      imageOpen:
        'block p-0 border-0 bg-transparent cursor-zoom-in rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70',
      fileImage:
        'block max-h-64 max-w-full rounded border border-zinc-700 bg-zinc-900 object-contain',
      // A floor as well as a ceiling, and only for the video: a player narrower than its own
      // controls cannot be played, and a screen recording of a phone is exactly that shape.
      fileVideo:
        'block max-h-64 min-w-64 max-w-full rounded border border-zinc-700 bg-zinc-900 object-contain',
      filePending: 'text-[10px] text-zinc-400',
      meta: 'flex items-center gap-2 flex-wrap text-[11px] text-zinc-400',
      tag: 'px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-300',
      footer: 'flex items-center gap-2',
      stamp: 'text-[10px] text-zinc-450',
      folderBtn:
        'ml-auto shrink-0 px-2 py-1 rounded-lg border border-zinc-800 text-[11px] font-medium text-zinc-400 hover:text-zinc-200 hover:border-zinc-600 hover:bg-zinc-800/60 disabled:opacity-40 disabled:cursor-default disabled:hover:text-zinc-400 disabled:hover:border-zinc-800 disabled:hover:bg-transparent',
      discardBtn:
        'shrink-0 px-2 py-1 rounded-lg border border-zinc-800 text-[11px] font-medium text-zinc-400 hover:text-rose-300 hover:border-rose-500/40 hover:bg-rose-500/10 disabled:opacity-40 disabled:cursor-default disabled:hover:text-zinc-400 disabled:hover:border-zinc-800 disabled:hover:bg-transparent',
      familyList: 'space-y-1',
      familyItem: 'flex items-baseline gap-2 min-w-0',
      familyRole: 'shrink-0 text-[11px] text-zinc-400 w-14',
      familyLink: 'min-w-0 truncate text-left text-[13px] text-sky-300 hover:underline cursor-pointer',
      disclosure: 'rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-2 py-1.5',
      summary: `${HEADING.group} cursor-pointer select-none`,
    },
    variants: {
      // A listed subtask's state, by `subtaskStatus`; any other link keeps the link blue.
      status: {
        active: { familyLink: STATUS_TEXT.active },
        blocked: { familyLink: STATUS_TEXT.blocked },
        open: { familyLink: STATUS_TEXT.open },
      },
      origin: {
        user: { origin: 'text-sky-400/70' },
        claude: { origin: 'text-amber-400/70' },
      },
      // A COLLAPSED ROW IS A PREVIEW (msg:e4l0pqzzdwcaycmkpogi): its title stops at two lines,
      // ending in `…`; opening the row shows every word.
      open: {
        true: {},
        false: { title: 'line-clamp-2' },
      },
      /** See `settled` above. Declared FIRST so `focused` still wins the border it sets. */
      settled: {
        true: { card: 'border-zinc-800/40 bg-zinc-900/15', title: 'font-medium text-zinc-400' },
        false: {},
      },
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
      /** A state move that has been sent says so the way the arrows do — it stays where it is,
       *  dimmed and pulsing, rather than swapping for a spinner the pointer then sits beside. */
      settling: {
        true: { stateBtn: 'text-sky-400 disabled:opacity-70 cursor-progress animate-pulse' },
        false: {},
      },
      /**
       * A RETIRED NOTE IS NOT AN INSTRUCTION. It stays on the card — why a ruling was replaced is
       * part of the record — but it is struck through and its prose steps back a shade, so the eye
       * cannot mistake it for the note that governs. The retirement is also said in words on its
       * pill; colour alone is never the carrier of a meaning.
       *
       * The step back is a COLOUR, not an `opacity-60` on the whole item as it used to be: that
       * faded the note's own muted meta (its handle, its index chip) along with the prose and took
       * them under WCAG AA — 3.3:1 and 2.9:1 measured — while the prose it was aimed at had
       * contrast to spare. `text-zinc-400` de-emphasises exactly the line that is too loud and
       * leaves every child that sets its own colour alone.
       */
      retired: {
        true: { prose: 'line-through decoration-zinc-450 text-zinc-400' },
        false: {},
      },
      /**
       * A CLOSED CRITERION AND AN OPEN ONE DO NOT LOOK ALIKE. The closed one is ticked, its number
       * goes green and its text steps back — the eye lands on what is still outstanding, which is
       * what a checklist is for. The open one keeps a mark of its own in the same column (a ring,
       * never a box: nothing here is clickable) so the two align and neither reads as "unknown".
       *
       * Colour is never the only carrier: the glyphs differ, the marks name their state for a
       * screen reader, each tooltip says it in a sentence, and the heading counts them in words.
       */
      verified: {
        true: {
          acMark: 'text-emerald-400',
          acIndex: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/40',
          prose: 'text-zinc-400',
          // `3/3` on a collapsed row, in the same green the ticks use — the row that needs no more
          // work reads as finished from the list. The number carries it on its own; the colour
          // only agrees with what `3/3` already says.
          acProgress: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/40',
        },
        false: { acMark: 'text-zinc-450' },
      },
      tone: {
        open: { pill: STATUS_PILL.open },
        active: { pill: STATUS_PILL.active },
        done: { pill: STATUS_PILL.done },
        question: { pill: STATUS_PILL.question },
        // The blocked tone is shared with the state pill on purpose: "waiting on X" and the
        // `blocked` pill in front of it are the same fact said at two lengths, and a reader who
        // has learned one yellow chip has learned the other.
        blocked: { pill: STATUS_PILL.blocked, relation: STATUS_PILL.blocked },
        /** Something that failed — a preview that cannot load, a retracted answer, a retired note. */
        fault: { pill: STATUS_PILL.fault },
        neutral: {
          pill: STATUS_PILL.neutral,
          relation: 'bg-zinc-500/10 text-zinc-300 border-zinc-500/30',
        },
      },
    },
    defaultVariants: {
      tone: 'neutral',
      settled: false,
      focused: false,
      moving: false,
      settling: false,
      retired: false,
      verified: false,
    },
  });

  const ui = uiFn();
</script>

<template>
  <article
    ref="card"
    :class="ui.card({ focused: !!props.focused, settled: settled })"
  >
    <div :class="ui.headerBlock()">
      <div :class="ui.headerRow()">
        <!-- WHERE THIS TASK SITS IN THE QUEUE, changed one step at a time or all the way to the
             top or bottom of its siblings. Outside the header button, because a control nested in
             another button is not clickable by keyboard. What moves is the tracker's own precedence
             rank, so the change is what the LANE serves next, not a view setting. -->
        <div :class="ui.moveCol()">
          <button
            type="button"
            :class="ui.moveBtn({ moving: moveBusy })"
            :disabled="!props.canMoveUp"
            :aria-busy="moveBusy"
            aria-label="Move this task to the top of its siblings in the queue"
            :title="
              props.canMoveUp
                ? 'Move this task to the top — it is ranked ahead of every sibling in this state, and workers serve it first.'
                : 'Already first among tasks in this state — there is nothing above it to move ahead of.'
            "
            @click="emit('moveTop')"
          >
            ⤒
          </button>
          <button
            type="button"
            :class="ui.moveBtn({ moving: moveBusy })"
            :disabled="!props.canMoveUp"
            :aria-busy="moveBusy"
            aria-label="Move this task one place earlier in the queue"
            :title="
              props.canMoveUp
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
            :disabled="!props.canMoveDown"
            :aria-busy="moveBusy"
            aria-label="Move this task to the bottom of its siblings in the queue"
            :title="
              props.canMoveDown
                ? 'Move this task to the bottom — it is ranked behind every sibling in this state, and workers serve them all first.'
                : 'Already last among tasks in this state — there is nothing below it to move behind.'
            "
            @click="emit('moveBottom')"
          >
            ⤓
          </button>
          <button
            type="button"
            :class="ui.moveBtn({ moving: moveBusy })"
            :disabled="!props.canMoveDown"
            :aria-busy="moveBusy"
            aria-label="Move this task one place later in the queue"
            :title="
              props.canMoveDown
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
          :aria-label="headerLabel"
          @click="toggle"
        >
          <span
            :class="ui.chevron()"
            aria-hidden="true"
            >{{ open ? '▾' : '▸' }}</span
          >
          <span :class="ui.headerBody()">
            <span :class="ui.headerTop()">
              <span
                :class="
                  ui.pill({
                    tone: stateTone(pillState),
                  })
                "
                :title="stateTitle(pillState)"
                >{{ stateLabel(pillState) }}</span
              >
              <!-- THE BLUE RING SAYS WHY (msg:y70wdv12v1cyc8l8vkrh): it is kept across reloads, so
                   the reader may not remember following the link that set it. -->
              <span
                v-if="props.focused"
                :class="ui.pill({ tone: 'open' })"
                :title="FOCUSED_TITLE"
                >from link</span
              >
              <!-- WHO THIS CAME FROM: a quiet glyph, not a pill — it must never compete with the state
                   pill or the title. Its words are in the header's aria-label. -->
              <span
                v-if="props.task.origin"
                :class="ui.origin({ origin: props.task.origin })"
                :title="originTitle(props.task.origin)"
                aria-hidden="true"
                >{{ props.task.origin === 'user' ? '●' : '✦' }}</span
              >
              <IdChip
                v-if="props.task.id"
                kind="task"
                :id="props.task.id"
                :label="props.task.id.slice(0, 6)"
                :hint="TASK_ID_TITLE"
                :class="ui.id()"
              />
            </span>

            <!-- WHAT THIS TASK IS, WITHOUT OPENING IT — see `hasFacets` above for why it is here and
                 why it is collapsed-only. How far the criteria got first (the one number that says
                 whether the work is nearly done), then the tags it is grouped by, then what it
                 carries that is worth opening it for. -->
            <span
              v-if="!open && hasFacets"
              :class="ui.facets()"
            >
              <span
                v-if="acsTotal"
                :class="ui.acProgress({ verified: acsVerified === acsTotal })"
                :title="acProgressTitle(acsVerified, acsTotal)"
                >{{ acsVerified }}/{{ acsTotal }}</span
              >
              <span
                v-for="tag in props.task.tags"
                :key="tag"
                :class="ui.facetTag()"
                :title="tagTitle(tag)"
                >{{ tag }}</span
              >
              <span
                v-for="count in counts"
                :key="count.key"
                :class="ui.facetCount()"
                :title="count.title(count.n)"
                >{{ count.n }} {{ count.label }}</span
              >
            </span>

            <!-- WHERE THIS TASK SITS AMONG THE OTHERS — see `relations` above for why this line is
                 painted whether the card is open or shut, while the counts above it are not. -->
            <span
              v-if="relations.length"
              :class="ui.relations()"
            >
              <span
                v-for="relation in relations"
                :key="relation.key"
                :class="ui.relation({ tone: relation.tone })"
                :title="relation.title"
                >{{ relation.label }}</span
              >
            </span>
          </span>
        </button>

        <!-- THE TWO GESTURES THE PROTO PUTS ON EVERY ROW — finish it, or set it aside — and the way
             back for a row that is already one of those. Outside the header button (a button inside
             a button has no keyboard), and on the collapsed row rather than behind the disclosure:
             these are what a reader DOES to a list they are scanning. See the block above for why
             the set swaps instead of painting a permanently dead third control. -->
        <div :class="ui.stateCol()">
          <template v-if="canReopen">
            <button
              type="button"
              :class="ui.stateBtn({ settling: reopenBusy })"
              :disabled="reopenBusy || !!reopenBlocked"
              :aria-busy="reopenBusy"
              :title="reopenTitle"
              :aria-label="`Reopen task: ${titleText}`"
              @click="reopen"
            >
              ↩
            </button>
          </template>
          <template v-else>
            <button
              v-if="task.deferred"
              type="button"
              :class="ui.stateBtn({ settling: wakeBusy })"
              :disabled="wakeBusy"
              :aria-busy="wakeBusy"
              :title="wakeTitle"
              :aria-label="`Wake deferred task now: ${titleText}`"
              @click="wake"
            >
              ⏰
            </button>
            <button
              v-if="rawState === 'open'"
              type="button"
              :class="ui.stateBtn({ settling: takeOverBusy })"
              :disabled="takeOverBusy"
              :aria-busy="takeOverBusy"
              :title="takeOverTitle"
              :aria-label="`Work this task now: ${titleText}`"
              @click="takeOver"
            >
              ▶
            </button>
            <button
              v-if="rawState === 'in_progress'"
              type="button"
              :class="ui.stateBtn({ settling: stopBusy })"
              :disabled="stopBusy"
              :aria-busy="stopBusy"
              :title="stopTitle"
              :aria-label="`Stop working this task: ${titleText}`"
              @click="stop"
            >
              ■
            </button>
            <button
              type="button"
              :class="ui.stateBtn({ settling: finishBusy })"
              :disabled="finishBusy || !!validatingBlocked"
              :aria-busy="finishBusy"
              :title="finishTitle"
              :aria-label="`Mark this task finished: ${titleText}`"
              @click="finish"
            >
              ✓
            </button>
            <button
              type="button"
              :class="ui.stateBtn({ settling: parkBusy })"
              :disabled="parkBusy || !!validatingBlocked"
              :aria-busy="parkBusy"
              :title="parkTitle"
              :aria-label="`Park this task for later: ${titleText}`"
              @click="park"
            >
              ⏸
            </button>
          </template>
        </div>
      </div>

      <!-- THE TITLE ON ITS OWN LINE, UNDER EVERY PILL, BADGE AND CONTROL (user message
           msg:dpm0m5y338yheyvgtoh4): beside them a long title was squeezed into a column a few
           characters wide. Outside the header button so it can span the card; the button's
           stretched `::after` still makes it the toggle. -->
      <!-- A RUNNING TASK IS NEVER CLAMPED (msg:us2mik8n6n16vlt76bu6): it is the one being
           watched, so its title shows in full even while the row is collapsed. -->
      <div :class="ui.title({ settled: settled, open: open || task.state === 'in_progress' })">{{ titleText }}</div>
      <!-- WHO HOLDS THIS ONE AND WHY (msg:5zhpkgzhpmcqww6wro8h): under Blocked a parent waiting on
           a held subtask, or a child under a deferred parent, carried no chip at all. Never clamped. -->
      <div
        v-if="heldLine"
        :class="ui.held()"
        ><span :class="heldLine.link ? ui.heldLead() : undefined">{{ heldLine.lead }}</span><button
          v-if="heldLine.link"
          type="button"
          :class="ui.heldLink()"
          :title="heldLine.link.title"
          :aria-label="`Open blocking task: ${heldLine.link.summary}`"
          @click="openTask(heldLine.link.id)"
        >{{ heldLine.link.summary }}</button></div
      >
    </div>

    <div
      v-if="open"
      :class="ui.inspector()"
    >
      <!-- WHAT THE TASK IS, FIRST — the body as it was filed, right under the title (user report,
           2026-10-01: at the bottom of the card it was the last thing anybody read). -->
      <CollapsibleSection
        :label="bodyLabel"
        title="The task's full text as it was filed, including every observation, trap and constraint a worker is briefed with."
      >
        <div
          :class="ui.prose()"
          v-html="renderMarkdown(props.task.ask)"
        />
      </CollapsibleSection>

      <!-- WHAT IT IS PART OF AND WHAT IS UNDER IT, each a link that opens that task here. -->
      <CollapsibleSection
        v-if="family.length"
        :label="familyLabel"
        title="The task this one is part of, and its subtasks that are still unfinished. Press one to open it."
      >
        <ul :class="ui.familyList()">
          <li
            v-for="rel in family"
            :key="rel.id"
            :class="ui.familyItem()"
          >
            <span :class="ui.familyRole()">{{ rel.role }}</span>
            <button
              type="button"
              :class="ui.familyLink({ status: 'status' in rel ? rel.status : undefined })"
              :title="rel.title"
              :aria-label="`Open ${rel.role.toLowerCase()} task: ${rel.summary}`"
              @click="openTask(rel.id)"
            >
              {{ rel.summary }}
            </button>
          </li>
        </ul>
      </CollapsibleSection>

      <!-- EVERY TASK THE `N linked` PILL COUNTS — blockers, finished ones included, and related tasks —
           each a link that opens that task. The pill alone named none of them (user report,
           2026-10-02). -->
      <CollapsibleSection
        v-if="links.length"
        :label="`Linked tasks (${links.length})`"
        title="The tasks this one waits on or waited on, and the tasks it is related to. Press one to open it."
      >
        <ul :class="ui.familyList()">
          <li
            v-for="link in links"
            :key="`${link.kind}:${link.id}`"
            :class="ui.familyItem()"
          >
            <span :class="ui.familyRole()">{{ link.role }}</span>
            <button
              type="button"
              :class="ui.familyLink()"
              :title="link.title"
              :aria-label="`Open ${link.role.toLowerCase()} task: ${link.summary}`"
              @click="openTask(link.id)"
            >
              {{ link.summary }}
            </button>
          </li>
        </ul>
      </CollapsibleSection>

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

      <!-- WHAT THE USER ACTUALLY SAID. The title, the done-when and the criteria are an AGENT's
           restatement of these sentences, and the only way to tell a
           faithful restatement from a drifted one is to read the sentence it was made from. The
           tracker has always carried it (`task.messages`) and always printed it at the top of a
           worker's brief (`linkedMessages` in tracker/display.ts); the board showed it nowhere
           (user report, 2026-09-21).

           Above the criteria, so the sentence is read before its restatement (user message
           msg:meucaia5glp8h11v15xz).

           Each message carries its OWN lifecycle line, in words, exactly as the terminal says it:
           linking IS triage in the usual case, but AC-first triage links with `markProcessed:
           false` and leaves the message at the head of the queue, so neither state may be assumed
           of the other. This block is provenance and never the triage queue — nothing here is for
           the reader to process. -->
      <template v-if="props.task.messages?.length">
        <CollapsibleSection
          :label="messagesLabel"
          :title="TASK_MESSAGES_TITLE"
        >
          <ol :class="ui.messageList()">
            <li
              v-for="m in props.task.messages"
              :key="m.id"
              :class="ui.messageItem()"
            >
              <div :class="ui.messageHead()">
                <IdChip
                  kind="message"
                  :id="m.id"
                  :label="`msg:${m.id}`"
                  :hint="messageHandleTitle(m.id)"
                  :class="ui.messageId()"
                />
                <span
                  v-if="m.createdAt"
                  :class="ui.messageMeta()"
                  :title="messageSaidAtTitle(m.createdAt)"
                  >{{ createdAtLabel(m.createdAt) }}</span
                >
                <!-- Both states said out loud. A reader who sees no pill cannot tell "already
                     turned into work" from "still waiting to be", and the second means more work
                     may yet come out of this same sentence. -->
                <span
                  v-if="m.triaged"
                  :class="ui.pill({ tone: 'neutral' })"
                  :title="MESSAGE_TRIAGED_TITLE"
                  >already triaged — context only</span
                >
                <span
                  v-else
                  :class="ui.pill({ tone: 'open' })"
                  :title="MESSAGE_UNPROCESSED_TITLE"
                  >still unprocessed</span
                >
                <span
                  v-if="m.contextCount"
                  :class="ui.pill({ tone: 'neutral' })"
                  :title="messageContextTitle(m.contextCount)"
                  >{{ m.contextCount }} shared context</span
                >
              </div>
              <!-- Never clipped, either way: a task is judged against the ask, and half an ask is
                   what somebody acts on the wrong half of. A long one is folded — same threshold
                   as the body below — with its size on the summary. A follow-up to an answer is
                   not folded: which answer it replies to is the first thing a reader needs. -->
              <details
                v-if="isLongMessage(m.text) && !parseNoteFollowUp(m.text)"
                :class="ui.disclosure()"
              >
                <summary
                  :class="ui.summary()"
                  title="The message in full, exactly as it was said. Folded because it is longer than the rest of this card; nothing is cut, opening it shows every word."
                >
                  {{ proseLabel('What was said', m.text) }}
                </summary>
                <FollowUpMessage
                  :text="m.text"
                  :prose-class="ui.prose()"
                  :files="props.task.attachments"
                  files-listed-elsewhere
                />
              </details>
              <FollowUpMessage
                v-else
                :text="m.text"
                :prose-class="ui.prose()"
                :files="props.task.attachments"
                files-listed-elsewhere
              />
            </li>
          </ol>
        </CollapsibleSection>
      </template>

      <template v-if="props.task.acs?.length">
        <CollapsibleSection
          :label="acsHeading(props.task.acsTotal ?? props.task.acs.length, acChecks.size)"
          :title="ACS_TITLE"
        >
          <!-- NUMBERED **AND** MARKED. This list used to paint a bare ☐ in front of every line — a
               checkbox nobody can click, with no word anywhere saying what an unticked one meant —
               and dropping it left a numbered paragraph list that could not show which criteria
               were already satisfied. The number is still the handle a worker closes a criterion
               by; the mark beside it is that criterion's own state, read off the tracker's durable
               per-AC record, with the evidence behind it in the tooltip. -->
          <ul :class="ui.acList()">
            <li
              v-for="(ac, i) in props.task.acs"
              :key="i"
              :class="ui.acItem()"
            >
              <span
                :class="ui.acMark({ verified: acVerified(i) })"
                :title="acStateTitle(i)"
              >
                <span aria-hidden="true">{{ acVerified(i) ? '✓' : '○' }}</span>
                <span class="sr-only">{{ acStateLabel(acVerified(i)) }}</span>
              </span>
              <span
                :class="ui.acIndex({ verified: acVerified(i) })"
                :title="acTitle(i, props.task.acsTotal ?? props.task.acs.length)"
                >{{ acLabel(i) }}</span
              >
              <span
                :class="ui.prose({ verified: acVerified(i) })"
                v-html="renderMarkdown(ac)"
              />
              <span
                v-if="acChecks.get(i + 1)?.judgement"
                :class="ui.acJudgement()"
                :title="acJudgementTitle(i, acChecks.get(i + 1)!.judgement!)"
                >{{ AC_JUDGEMENT_LABEL }}</span
              >
              <span
                v-if="acChecks.get(i + 1)?.subtask"
                :class="ui.acIndex()"
                :title="acSubtaskTitle(i, acChecks.get(i + 1)!.subtask!)"
                >{{ acSubtaskLabel(acChecks.get(i + 1)!.subtask!) }}</span
              >
            </li>
          </ul>
        </CollapsibleSection>
      </template>

      <template v-if="props.task.research?.length">
        <CollapsibleSection
          :label="`Research (${props.task.research.length})`"
          title="Read-only questions this task handed to research runs beside it: each run's question, state and age."
        >
          <ul :class="ui.acList()">
            <li
              v-for="r in props.task.research"
              :key="r.id"
              :class="ui.acItem()"
            >
              <span
                :class="ui.acIndex()"
                :title="`Research run ${r.id}: ${researchState(r)}.`"
                >{{ researchState(r) }}</span
              >
              <span :class="ui.prose()">{{ r.question }}</span>
              <span
                v-if="researchAge(r.createdAt)"
                :class="ui.acIndex()"
                :title="`Spawned ${r.createdAt}`"
                >{{ researchAge(r.createdAt) }}</span
              >
            </li>
          </ul>
        </CollapsibleSection>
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

      <!-- THE DECISIONS THIS TASK TURNED ON. A question LIVES ON its task, and every one of them —
           open, answered, settled or retracted — is here, in the order they were asked, exactly as
           `guide show` prints them in a terminal.

           The Questions tab is not this list: it is the OPEN queue across every task, so a
           question answered there leaves it — and the decision is precisely what somebody reading
           this task afterwards needs (user report, 2026-09-21). It used to carry a second, capped
           feed of resolutions the user had not acknowledged; that list is gone (user ruling,
           2026-09-22 — their own past answers are not something to hand back for acknowledging),
           which makes this the ONE place a resolved question is readable on the board.

           It sits ABOVE the context and the files because an open question is why a task is not
           moving: it is the answer to the first question the state pill provokes. -->
      <template v-if="props.task.questions?.length">
        <CollapsibleSection
          :label="questionsLabel"
          :title="TASK_QUESTIONS_TITLE"
        >
          <ol :class="ui.questionList()">
            <li
              v-for="q in props.task.questions"
              :key="q.id"
              :class="ui.questionItem()"
            >
              <div :class="ui.questionHead()">
                <span
                  :class="ui.questionId()"
                  :title="questionHandleTitle(q.id)"
                  >{{ q.id }}</span
                >
                <span
                  :class="ui.pill({ tone: QUESTION_COPY[questionState(q)].tone })"
                  :title="QUESTION_COPY[questionState(q)].title"
                  >{{ QUESTION_COPY[questionState(q)].label }}</span
                >
              </div>
              <div
                :class="ui.prose()"
                v-html="renderMarkdown(q.ask)"
              />

              <!-- THE FILE THE QUESTION IS ABOUT, not its name. Nothing in the fallback chain can
                   read it, so the person answering is the only reader it will ever have — and a
                   description typed from memory of a filename is worth nothing to the lanes that
                   read it afterwards. Same bytes and same frame as the attachments surface below
                   (`loadAttachment` → `attachment`), already fetched because this card is open. -->
              <div
                v-for="file in questionFiles(q)"
                :key="file.id"
                :class="ui.filePreview()"
              >
                <button
                  v-if="mediaReady(file.id)"
                  type="button"
                  :class="ui.imageOpen()"
                  :title="QUESTION_PREVIEW_TITLE"
                  :aria-label="`Open ${file.name} at full size`"
                  @click="showFile(file)"
                >
                  <img
                    :class="ui.fileImage()"
                    :src="mediaSrc(file.id)"
                    :alt="attachmentAltText(file.name, file.description)"
                  />
                </button>
                <span
                  v-else-if="mediaFailed(file.id)"
                  :class="ui.pill({ tone: 'fault' })"
                  :title="attachmentPreviewFailedTitle(mediaMessage(file.id))"
                  >{{ file.name }} cannot be shown — {{ mediaMessage(file.id) }}</span
                >
                <span
                  v-else
                  :class="ui.filePending()"
                  :title="ATTACHMENT_LOADING_TITLE"
                  >loading {{ file.name }}…</span
                >
              </div>

              <!-- Only while it is open: once something has resolved the question, what the answer
                   had to settle is history and the resolution itself is what a reader acts on. -->
              <div
                v-if="questionState(q) === 'open' && q.verify"
                :class="ui.questionBlock()"
              >
                <div
                  :class="ui.questionLabel()"
                  title="What an answer to this has to settle for the work to continue."
                >
                  Done when
                </div>
                <div
                  :class="ui.prose()"
                  v-html="renderMarkdown(q.verify)"
                />
              </div>

              <!-- ANSWER IT HERE. Only while the question is open — see `sendAnswer`: a recorded
                   answer is never rewritten, so what follows this block is read-only. Same intent,
                   same refusals and same busy key as the card on the Questions tab, so answering
                   from either place is one action and not two. -->
              <div v-if="questionState(q) === 'open'">
                <div :class="ui.answerRow()">
                  <textarea
                    :ref="el => setAnswerBox(q.id, el)"
                    v-model="answerDrafts[q.id]"
                    :class="ui.answerBox()"
                    placeholder="Answer…"
                    rows="1"
                    style="min-height: 34px; max-height: 200px"
                    :aria-label="`Your answer to question ${q.id} on this task`"
                    :title="`Answer in your own words — a sentence is enough. It is recorded on this question and the task becomes workable again. ${chord} sends it, Enter starts a new line.`"
                    @input="autoGrow(answerBoxes[q.id])"
                    @keydown="e => onAnswerKeydown(e, q.id)"
                    @paste="e => answerFileBoxes[q.id]?.paste(e)"
                    @dragover="e => answerFileBoxes[q.id]?.dragOver(e)"
                    @drop="e => answerFileBoxes[q.id]?.drop(e)"
                  />
                  <button
                    type="button"
                    :class="ui.answerSend()"
                    :disabled="answerBusy(q.id)"
                    :aria-busy="answerBusy(q.id)"
                    :title="
                      answerBusy(q.id)
                        ? BUSY_TITLE
                        : 'Record this answer on the question and let this task continue.'
                    "
                    :aria-label="
                      answerBusy(q.id)
                        ? 'Recording your answer — waiting for the board'
                        : 'Answer — record this answer and unblock the task'
                    "
                    @click="sendAnswer(q.id)"
                  >
                    {{ answerBusy(q.id) ? 'Recording…' : 'Answer' }}
                  </button>
                </div>
                <AnswerFiles
                  :ref="el => setAnswerFiles(q.id, el)"
                  :model-value="answerFiles[q.id] ?? []"
                  @update:model-value="v => (answerFiles[q.id] = v)"
                />
                <div
                  :class="ui.answerHint()"
                  :title="`${chord} records the answer; Enter adds a line, so a longer answer can be written out first.`"
                >
                  <b>{{ chord }}</b> records it · <b>Enter</b> starts a new line
                  <SelectionToggle class="ml-1" />
                </div>
              </div>

              <!-- THE USER'S OWN WORDS, and labelled as theirs. Struck through and dimmed when the
                   answer has been retracted — it is still shown, because an answer the user gave is
                   never rewritten, but a reader must not be able to mistake it for the word that
                   stands. Colour does none of that work on its own: the pill above says
                   "answer retracted" and the replacement is named right below. -->
              <div
                v-if="q.answer && !(q.settled && !q.answerRetractedTo)"
                :class="ui.questionBlock()"
              >
                <div
                  :class="ui.questionLabel()"
                  :title="
                    questionState(q) === 'retracted'
                      ? questionRetractedTitle(q.answerRetractedTo ?? '')
                      : QUESTION_ANSWERED_TITLE
                  "
                >
                  {{ questionState(q) === 'retracted' ? 'Your answer — retracted' : 'Your answer' }}
                </div>
                <div
                  :class="ui.prose({ retired: questionState(q) === 'retracted' })"
                  v-html="renderMarkdown(q.answer)"
                />
                <template v-if="questionState(q) === 'retracted'">
                  <div
                    :class="ui.questionEvidence()"
                    :title="questionRetractedTitle(q.answerRetractedTo ?? '')"
                  >
                    Replaced by: {{ q.answerRetractedTo }}
                  </div>
                  <div
                    v-if="q.answerRetractedBy"
                    :class="ui.questionEvidence()"
                    :title="questionRetractedByTitle(q.answerRetractedBy)"
                  >
                    Retracted on: {{ q.answerRetractedBy }}
                  </div>
                </template>
              </div>

              <!-- NOT THE USER'S WORDS, and the label says so before the text is read. A worker
                   wrote this from recorded evidence, and what determined it is named underneath so
                   a reader who doubts it knows where to go and look. -->
              <div
                v-if="q.settled"
                :class="ui.questionBlock()"
              >
                <div :class="ui.settledPair()">
                  <div>
                    <div
                      :class="ui.questionLabel()"
                      :title="QUESTION_SETTLED_TITLE"
                    >
                      Settled on evidence — not your words
                    </div>
                    <div
                      :class="ui.prose()"
                      v-html="renderMarkdown(q.settled)"
                    />
                    <div
                      :class="ui.questionEvidence()"
                      :title="questionSettledByTitle(q.settledBy ?? '')"
                    >
                      Determined by: {{ q.settledBy || '(unrecorded)' }}
                    </div>
                  </div>
                  <!-- Beside the settlement, so the user finds their own words without hunting
                       (user report, 2026-10-05). A retracted answer keeps its own block above. -->
                  <div>
                    <div
                      :class="ui.questionLabel()"
                      :title="QUESTION_ANSWERED_TITLE"
                    >
                      Your answer
                    </div>
                    <div
                      v-if="q.answer && !q.answerRetractedTo"
                      :class="ui.prose()"
                      v-html="renderMarkdown(q.answer)"
                    />
                    <div
                      v-else
                      :class="ui.questionEvidence()"
                    >
                      {{ q.answerRetractedTo ? 'Retracted — shown above' : 'None given' }}
                    </div>
                  </div>
                </div>
              </div>
            </li>
          </ol>
        </CollapsibleSection>
      </template>

      <!-- WHAT THE WORKERS LOGGED — every progress, finding and decision line, whole, oldest
           first: the log a resuming worker and the validator read. Folded because it grows with
           every run (user report, 2026-09-25: none of it was visible on the card). -->
      <CollapsibleSection
        v-if="usefulWorkLog.length || routineWorkLog.length"
        :label="workLogLabel(usefulWorkLog)"
        :title="WORK_LOG_TITLE"
      >
        <ol :class="ui.logList()">
          <li
            v-for="(entry, i) in usefulWorkLog"
            :key="i"
            :class="ui.logItem()"
          >
            <div :class="ui.logHead()">
              <span
                :class="ui.pill({ tone: ACTIVITY_KIND_COPY[entry.kind].tone })"
                :title="ACTIVITY_KIND_COPY[entry.kind].title"
                >{{ ACTIVITY_KIND_COPY[entry.kind].label }}</span
              >
              <span
                v-if="entry.at"
                :class="ui.messageMeta()"
                :title="activityTimeTitle(entry.at)"
                >{{ logTimeLabel(entry.at) }}</span
              >
            </div>
            <div
              :class="ui.prose()"
              v-html="renderMarkdown(logEntryParts(entry.text).head)"
            />
            <details v-if="logEntryParts(entry.text).rest">
              <summary>more</summary>
              <div
                :class="ui.prose()"
                v-html="renderMarkdown(logEntryParts(entry.text).rest)"
              />
            </details>
          </li>
        </ol>
        <CollapsibleSection
          v-if="routineWorkLog.length"
          :label="routineLogLabel(routineWorkLog.length)"
          :title="ROUTINE_LOG_TITLE"
        >
          <ol :class="ui.logList()">
            <li
              v-for="(entry, i) in routineWorkLog"
              :key="i"
              :class="ui.logItem()"
            >
              <span
                v-if="entry.at"
                :class="ui.messageMeta()"
                :title="activityTimeTitle(entry.at)"
                >{{ logTimeLabel(entry.at) }}</span
              >
              <div
                :class="ui.prose()"
                v-html="renderMarkdown(entry.text)"
              />
            </li>
          </ol>
        </CollapsibleSection>
      </CollapsibleSection>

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

      <!-- THE FILES THAT CAME WITH THE ASK, DIRECTLY ABOVE THE BOX YOU WRITE IN.

           A screenshot pasted into the capture box is stored in the tracker and was, until now,
           visible only to somebody who ran `guide attachment list` in a terminal — so a task whose
           whole point was an image on screen read on the board as a task with no image at all
           (user report, 2026-09-21).

           USER, 2026-09-22: _"attached images could live closer to input"_. This section used to
           sit above the folded body and the tag row, so on a card of any size the picture and the
           "Add note" box below were never on screen together — and describing an image into a
           box you cannot see beside it is exactly the thing that made the files unusable. It is
           the LAST section of the card now, against the input, which is also what the held-question
           preview above does for the answer box it belongs to. Its old neighbour, the originating
           message, keeps the provenance pairing in the reading order — message, then everything the
           message brought with it — it is simply no longer adjacent.

           Each name still carries the id `guide attachment open` takes to write the file somewhere
           openable, and the description an earlier reader recorded; the picture itself arrives on
           its own frame (the bytes stay in the database — a stored file runs to megabytes and this
           snapshot is re-sent on every tracker change). -->
      <template v-if="props.task.attachments?.length">
        <CollapsibleSection
          :label="`Attachments (${props.task.attachments.length})`"
          :title="ATTACHMENTS_TITLE"
        >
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
              <!-- THE FILE ITSELF, not a sentence about it. An image or a video is shown where it
                   was attached; anything else keeps the chip above and nothing more, because there
                   is nothing this panel could paint for it.

                   The bytes arrive on their own frame (`loadAttachment` → `attachment`), fetched
                   when this card was expanded — they are deliberately absent from the board
                   snapshot, which is re-sent on every tracker change and would otherwise carry up
                   to 12 MB per file with it. Both waiting and failing are said in WORDS for the
                   same reason the description is: a blank space where a screenshot should be tells
                   the reader nothing about which of the two happened. -->
              <div
                v-if="previewKind(file.mime)"
                :class="ui.filePreview()"
              >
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
                    :class="ui.fileVideo()"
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
                  v-else-if="mediaFailed(file.id)"
                  :class="ui.pill({ tone: 'fault' })"
                  :title="attachmentPreviewFailedTitle(mediaMessage(file.id))"
                  >cannot be shown — {{ mediaMessage(file.id) }}</span
                >
                <span
                  v-else
                  :class="ui.filePending()"
                  :title="ATTACHMENT_LOADING_TITLE"
                  >loading the {{ previewKind(file.mime) }}…</span
                >
              </div>
              <div
                v-if="file.description"
                :class="ui.prose()"
                v-html="renderMarkdown(file.description)"
              />
            </li>
          </ul>
        </CollapsibleSection>
      </template>

      <div>
        <div
          :class="ui.sectionLabel()"
          title="Background, a correction, something you just learned — anything the agent working this task should know. It never changes the acceptance criteria."
        >
          Add note
        </div>
        <div :class="ui.noteRow()">
          <textarea
            ref="noteBox"
            v-model="note"
            :class="ui.noteBox()"
            placeholder="Tell the agent something about this task…"
            rows="1"
            style="min-height: 34px; max-height: 160px"
            aria-label="Add a note to this task"
            :title="noteTitle"
            @input="autoGrow(noteBox, true)"
            @keydown="onNoteKeydown"
            @paste="noteFileBox?.paste($event)"
            @dragover="noteFileBox?.dragOver($event)"
            @drop="noteFileBox?.drop($event)"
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
        <AnswerFiles
          ref="noteFileBox"
          v-model="noteFiles"
          noun="note"
        />
        <SelectionToggle class="mt-1" />
      </div>

      <!-- THE CONTEXT ADDED SINCE THIS TASK WAS FILED, DIRECTLY BELOW THE BOX THAT ADDS IT.
           A note is the NEWEST thing on the card — a correction, a constraint, a finding — and it
           was the one part of a task the board showed nowhere at all (user report, 2026-09-21).
           USER, 2026-10-03: _"context added and add context must live together"_ — a note sent
           shows up right beside the box that sent it, and the attachments keep their place
           directly above the box. Oldest first, numbered exactly as the tracker numbers them in a
           terminal, so a number means the same thing in both places. -->
      <template v-if="props.task.notes?.length">
        <CollapsibleSection
          :label="`Notes added (${props.task.notes.length})`"
          :title="NOTES_TITLE"
        >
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
                  :class="ui.pill({ tone: 'fault' })"
                  :title="noteRetiredTitle(entry.supersededBy)"
                  >retired — superseded by {{ entry.supersededBy }}</span
                >
                <span
                  v-else-if="entry.measuredThen"
                  :class="ui.pill({ tone: 'open' })"
                  :title="NOTE_MEASURED_THEN_TITLE"
                  >measured then</span
                >
                <span
                  v-if="editingNote !== entry.id"
                  :class="ui.noteActions()"
                >
                  <button
                    type="button"
                    :class="ui.noteAction()"
                    :disabled="noteEditBusy(entry.id)"
                    :aria-busy="noteEditBusy(entry.id)"
                    :title="noteEditBusy(entry.id) ? BUSY_TITLE : 'Rewrite this note'"
                    :aria-label="`Edit note ${i + 1}`"
                    @click="startEdit(entry.id, entry.text)"
                  >
                    {{ noteEditBusy(entry.id) ? 'Saving…' : 'Edit' }}
                  </button>
                  <button
                    type="button"
                    :class="ui.noteRemove()"
                    :disabled="noteRemoveBusy(entry.id)"
                    :aria-busy="noteRemoveBusy(entry.id)"
                    :title="
                      noteRemoveBusy(entry.id)
                        ? BUSY_TITLE
                        : 'Remove this note from the task — you are asked to confirm first'
                    "
                    :aria-label="`Remove context note ${i + 1}`"
                    @click="removeNote(entry.id)"
                  >
                    {{ noteRemoveBusy(entry.id) ? 'Removing…' : 'Remove' }}
                  </button>
                </span>
              </div>
              <div
                v-if="editingNote === entry.id"
                :class="ui.noteRow()"
              >
                <textarea
                  ref="editBox"
                  v-model="editText"
                  :class="ui.noteBox()"
                  rows="1"
                  style="min-height: 34px; max-height: 160px"
                  :aria-label="`Edit note ${i + 1}`"
                  :title="`${chord} saves, Escape cancels.`"
                  @input="growEditBox"
                  @keydown="onEditKeydown($event, entry.id, entry.text)"
                />
                <button
                  type="button"
                  :class="ui.noteSend()"
                  :disabled="noteEditBusy(entry.id)"
                  :aria-busy="noteEditBusy(entry.id)"
                  :title="noteEditBusy(entry.id) ? BUSY_TITLE : `Save the rewritten note. ${chord} saves too.`"
                  :aria-label="`Save context note ${i + 1}`"
                  @click="saveEdit(entry.id, entry.text)"
                >
                  Save
                </button>
                <button
                  type="button"
                  :class="ui.noteAction()"
                  title="Keep the note as it was. Escape cancels too."
                  :aria-label="`Cancel editing context note ${i + 1}`"
                  @click="cancelEdit"
                >
                  Cancel
                </button>
              </div>
              <div
                v-else
                :class="ui.prose({ retired: !!entry.supersededBy })"
                v-html="renderMarkdown(entry.text)"
              />
            </li>
          </ol>
        </CollapsibleSection>
      </template>

      <div :class="ui.footer()">
        <span
          :class="ui.stamp()"
          :title="`Filed ${createdAtLabel(props.task.createdAt) || 'at an unrecorded time'}. Full tracker id: ${props.task.id} — this is what a worker is briefed with.`"
          >{{ createdAtLabel(props.task.createdAt) }} ·
          <IdChip
            v-if="props.task.id"
            kind="task"
            :id="props.task.id"
          /></span
        >
        <!-- THE WAY OUT. A board that can only file work accumulates it: everything else on this
             card changes a task, this is the one control that gets rid of one. -->
        <button
          type="button"
          :class="ui.folderBtn()"
          :disabled="folderMoveBusy"
          :aria-busy="folderMoveBusy"
          :title="folderMoveTitle"
          :aria-label="`Move task to another folder: ${titleText}`"
          @click="moveToFolderPress"
        >
          {{ folderMoveBusy ? 'Moving…' : 'Move to folder…' }}
        </button>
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
