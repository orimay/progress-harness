<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref, watch } from 'vue';
  import { BTN, HEADING, SURFACE } from '../hierarchy';
  import type {
    BoardSnapshot,
    BoardTask,
    CaptureAttachment,
    WebviewIntent,
  } from '../../shared/protocol.ts';
  import { sendIntent } from '../board-store';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { reportIntentFailure } from '../bridge';
  import { createCaptureQueue } from '../capture-queue';
  import { selectionFlag } from '../editor-selection';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { finishedTasks, loadFinishedTasks } from '../finished-tasks';
  import { focusedTaskId, openQuestion, returnToQuestion } from '../nav';
  import { linkedTaskState, requestLinkedTask } from '../linked-task';
  import { renderMarkdown } from '../md';
  import { openImagePreview } from '../image-preview';
  import { IntentTimeout } from '../pending';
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
  import {
    describeFilter,
    filterIsActive,
    filterTaskGroups,
    tagsInTasks,
    type TaskFilter,
  } from '../task-filter';
  import {
    flattenTree,
    groupTasksForList,
    holdsInProgress,
    holdsTask,
    moveIntent,
    moveNeighbour,
    taskTree,
    withDoneSubtasks,
    type TaskFamily as Family,
  } from '../task-order';
  import { anyLaneCanSee } from '../useBoard';
  import { autoGrow, isSubmitChord, submitChordLabel } from '../textbox';
  import InboxMessageCard from './InboxMessageCard.vue';
  import SelectionToggle from './SelectionToggle.vue';
  import SkeletonRows from './SkeletonRows.vue';
  import TaskFamily from './TaskFamily.vue';
  import TaskRow from './TaskRow.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  // Untriaged messages — the user's and Claude's parked findings — editable until triage has them.
  const inbox = computed(() => props.snapshot.inbox ?? []);
  const onEditMessage = (messageId: string, text: string, release: boolean) =>
    props.send({ type: 'editMessage', messageId, text, ...(release ? { release } : {}) });
  const onTakeOverMessage = (messageId: string) => props.send({ type: 'takeOverMessage', messageId });
  const onReleaseMessage = (messageId: string) => props.send({ type: 'releaseMessage', messageId });
  const onMoveMessage = (messageId: string) => props.send({ type: 'moveMessageToFolder', messageId });
  const onDeleteMessage = (messageId: string) => props.send({ type: 'deleteMessage', messageId });

  const newAsk = ref('');
  const textareaRef = ref<HTMLTextAreaElement | null>(null);
  // Files pasted or picked into the box, shown under it until the task is filed — a thumbnail for
  // an image, a named chip for anything else. They travel WITH the capture and the host puts them
  // in the tracker database (user ruling q9ia45k), where a worker opens them with
  // `guide attachment open <sid> --out <path>`.
  const attachments = ref<CaptureAttachment[]>([]);
  const fileInputRef = ref<HTMLInputElement | null>(null);

  // THE DRAFT BELONGS TO ITS FOLDER (msg:95xa62n2xxgwvyureg29): "I started typing something to add
  // a task and switched to another folder. Then my task input is empty until I go back to that
  // folder." The tab is kept alive across folder switches, so the box on screen is the active
  // folder's draft and every other folder's is parked here until it is active again.
  type Draft = { ask: string; attachments: CaptureAttachment[] };
  const drafts = new Map<string, Draft>();
  const rootKey = () => props.snapshot.root ?? '';
  watch(rootKey, (next, prev) => {
    if (newAsk.value !== '' || attachments.value.length > 0)
      drafts.set(prev, { ask: newAsk.value, attachments: attachments.value });
    const back = drafts.get(next);
    drafts.delete(next);
    newAsk.value = back?.ask ?? '';
    attachments.value = back?.attachments ?? [];
    void nextTick(() => autoResize());
  });
  /** Change the draft of `root`: the box itself when that folder is active, its parked draft when
   *  not — so a file read or a refused capture that answers after a switch lands where it began. */
  const editDraft = (root: string, edit: (d: Draft) => Draft) => {
    if (root === rootKey()) {
      const d = edit({ ask: newAsk.value, attachments: attachments.value });
      newAsk.value = d.ask;
      attachments.value = d.attachments;
      void nextTick(() => autoResize());
      return;
    }
    drafts.set(root, edit(drafts.get(root) ?? { ask: '', attachments: [] }));
  };

  // ---------- Narrowing the list ----------
  /**
   * THE AD-HOC REFINE. The tab painted every task the tracker holds, always, and scrolling was the
   * only way to find one. Four dimensions, and only four: the board's `BoardTask` carries `ask`,
   * `summary`, `state`, `tags` and `origin`, so those are what can honestly be offered. The proto's
   * deadline, repeats and people filters have no field behind them here and are left out rather
   * than faked, and saved/pinned views are a separate thing from this.
   *
   * Session state, not persisted and not in `nav.ts`: it is what THIS reader is looking for right
   * now, and a filter still on after a reload is a board that silently hides work.
   */
  const searchQuery = ref('');
  const filterGroup = ref<null | number>(null);
  const filterTags = ref<string[]>([]);
  const filterOrigin = ref<TaskFilter['origin']>(null);

  const filter = computed<TaskFilter>(() => ({
    query: searchQuery.value,
    group: filterGroup.value,
    tags: filterTags.value,
    origin: filterOrigin.value,
  }));
  const filterActive = computed(() => filterIsActive(filter.value));

  // The list order, the headings and the arrows come from ONE module, so an arrow always names the
  // row the reader actually sees next to this one — see `task-order.ts`.
  const allGroups = computed(() => groupTasksForList(props.snapshot.tasks));

  // What is PAINTED: the same groups with the rows the filter hides taken out. Narrowing is applied
  // to the grouped list rather than to the tasks before grouping, so the headings, the order and
  // the group a task belongs to are still `task-order.ts`'s answer and cannot drift from it.
  const taskGroups = computed(() => filterTaskGroups(allGroups.value, filter.value));

  // ONE TREE over every painted row (msg:sanpyhqka2a8umzrkhe9): a blocked subtask stays under the
  // running task it holds up instead of leaving for a section of its own — see `taskTree`.
  const tree = computed(() => taskTree(taskGroups.value.flatMap(g => g.tasks)));

  // The flat list the arrows are computed against IS the painted tree read top to bottom: derived
  // from it rather than sorted a second time, so the two can never answer differently. Under a
  // filter that means the arrows anchor on the VISIBLE neighbour — which is the honest instruction,
  // since `moveIntent` sends "land before/after that task" and never a number.
  const sortedTasks = computed(() => flattenTree(tree.value));

  /**
   * WHICH BRANCHES ARE OPEN (msg:sanpyhqka2a8umzrkhe9): "keep them hidden by default, except the in
   * progress one". A branch also opens on its own when it holds the task a link sent the reader to,
   * or while a filter is on — a match folded away in a closed branch reads as no match. A press on
   * the chevron overrides the default for that branch until the tab is reloaded.
   */
  const opened = ref<Record<string, boolean>>({});
  const isOpen = (f: Family): boolean =>
    opened.value[f.root.id] ??
    (holdsInProgress(f) ||
      (!!focusedTaskId.value && holdsTask(f, focusedTaskId.value)) ||
      filterActive.value);
  const toggle = (f: Family) => {
    opened.value = { ...opened.value, [f.root.id]: !isOpen(f) };
  };

  /**
   * One chip per state group the tracker actually holds, carrying how many of its tasks survive
   * the OTHER halves of the filter. The count is taken with `group: null` so it answers "how many
   * matches are in here" — a chip that reported the whole group would promise rows the text box
   * has already hidden.
   */
  const stateChips = computed(() => {
    const matched = filterTaskGroups(allGroups.value, { ...filter.value, group: null });
    const byKey = new Map(matched.map(g => [g.key, g.tasks.length]));
    return allGroups.value.map(g => ({
      key: g.key,
      label: g.label,
      title: g.title,
      count: byKey.get(g.key) ?? 0,
    }));
  });
  const matchedAnyState = computed(() => stateChips.value.reduce((n, c) => n + c.count, 0));

  /** Absent, not empty, on a tracker whose tasks carry no tags — see `tagsInTasks`. */
  const tagChips = computed(() => tagsInTasks(props.snapshot.tasks));

  const shown = computed(() => sortedTasks.value.length);
  const groupLabel = computed(() => allGroups.value.find(g => g.key === filterGroup.value)?.label);
  const filterWords = computed(() => describeFilter(filter.value, groupLabel.value));

  const clearFilter = () => {
    searchQuery.value = '';
    filterGroup.value = null;
    filterTags.value = [];
    filterOrigin.value = null;
  };

  // Picking the chip already chosen puts the group back to "all" — the same press undoes itself,
  // so no state can be entered that needs a different control to leave.
  const pickGroup = (key: number) => {
    filterGroup.value = filterGroup.value === key ? null : key;
  };
  const pickOrigin = (origin: 'claude' | 'user') => {
    filterOrigin.value = filterOrigin.value === origin ? null : origin;
  };
  const originChips = [
    { key: 'user', label: 'You', title: 'Show only tasks filed from a message you typed.' },
    {
      key: 'claude',
      label: 'Harness',
      title: 'Show only tasks the harness’s workers filed themselves — findings they parked, work they split off.',
    },
  ] as const;
  const toggleTag = (tag: string) => {
    filterTags.value = filterTags.value.includes(tag)
      ? filterTags.value.filter(t => t !== tag)
      : [...filterTags.value, tag];
  };

  /** A task link on another tab sends the reader HERE (`nav.ts`). If the filter in force hides the
   *  task they asked for, the navigation lands on nothing and the board looks broken — so the
   *  filter gives way to the explicit ask. */
  watch(focusedTaskId, id => {
    if (!id || !filterActive.value) return;
    if (sortedTasks.value.some(t => t.id === id)) return;
    if (props.snapshot.tasks.some(t => t.id === id)) clearFilter();
  });

  /** A link to a task the snapshot does not carry — done or archived — fetches that one task and
   *  paints it above the list, so the navigation never lands on nothing. */
  const offListId = computed(() => {
    const id = focusedTaskId.value;
    return id && !props.snapshot.tasks.some(t => t.id === id) ? id : null;
  });
  watch(offListId, id => id && requestLinkedTask(id), { immediate: true });
  const offList = computed(() => (offListId.value ? linkedTaskState(offListId.value) : undefined));

  /**
   * DONE SUBTASKS, painted under their parent (`withDoneSubtasks`). The snapshot carries no done
   * task, so the done list is read as the All tasks tab reads it — again whenever the live set
   * changes, since a task leaving it has just finished. A done row is the lean list entry until it
   * is opened, which fetches the whole card once, like a link.
   */
  const liveIds = computed(() => props.snapshot.tasks.map(t => t.id).sort().join(' '));
  watch(
    [liveIds, boardReady, () => props.snapshot.root ?? null],
    ([, ready, root]) => {
      if (ready) loadFinishedTasks(root);
    },
    { immediate: true },
  );
  const doneSubtasks = computed(() => {
    const titles = new Map(
      [...props.snapshot.tasks, ...finishedTasks.value].map(t => [t.id, t.summary?.trim() || t.ask.trim()]),
    );
    return finishedTasks.value
      .filter(t => t.parent && !t.archived)
      .map<BoardTask>(t => {
        const linked = linkedTaskState(t.id);
        if (linked?.status === 'ready') return linked.task;
        const parent = t.parent!;
        return {
          id: t.id,
          ask: t.ask,
          summary: t.summary,
          state: 'done',
          stateRaw: 'done',
          origin: t.origin,
          createdAt: t.createdAt,
          parent: { id: parent, summary: titles.get(parent) ?? parent },
        };
      });
  });
  const isLive = (id: string) => props.snapshot.tasks.some(t => t.id === id);

  // Reordering is a write like any other, and one made against a list that has not been read is
  // made against `EMPTY_BOARD` — there is nothing to reorder and nowhere to file it.
  const canMove = (task: BoardTask, step: -1 | 1) =>
    boardReady.value && !!moveNeighbour(sortedTasks.value, task, step);

  const move = (task: BoardTask, step: -1 | 1, far = false) => {
    const intent = moveIntent(sortedTasks.value, task, step, far);
    if (intent) props.send(intent);
  };

  // The words are shown as a queued capture until triage has had a moment with them, and handed
  // back to the box if the host refuses the write — see `capture-queue.ts` for why this is not a
  // provisional TASK row.
  // A box that gets its words back must SAY so, beside it: without this line a refused capture looks
  // exactly like a send that never cleared the box (msg:0p4t2mhju44q1wivlmgz).
  const captureFailed = ref('');
  const captures = createCaptureQueue({
    send: sendIntent,
    onFailure: err => {
      const why = err instanceof Error ? err.message : String(err);
      captureFailed.value =
        `Capture failed: ${why}. What you wrote is back in the box — capture again to retry.` +
        (err instanceof IntentTimeout
          ? ' The board may still have filed it; check the list first.'
          : '');
      reportIntentFailure(err);
    },
  });
  // Only the active folder's captures: words typed in one folder are never shown under another.
  const captureEntries = computed(() => captures.entries.value.filter(c => c.root === rootKey()));

  // Files still in `FileReader`. A send pressed a moment after a paste or pick must carry them: read
  // later, they would land in a box that has just been emptied and sit there after the filing.
  const reads = new Set<Promise<void>>();

  const createTask = async () => {
    const ask = newAsk.value.trim();
    // A file with no words is still a task worth filing — the picture, or the log, IS the ask. Only
    // an empty box files nothing.
    if (!ask && attachments.value.length === 0 && reads.size === 0) return;
    captureFailed.value = '';
    // The folder is fixed at the press: the reads below may finish after a tab switch, and the
    // words still belong to the folder they were typed in.
    const root = rootKey();
    if (reads.size > 0) {
      newAsk.value = '';
      await Promise.all(reads);
    }
    let pasted: CaptureAttachment[] = [];
    editDraft(root, d => {
      pasted = d.attachments;
      return { ask: '', attachments: [] };
    });
    if (!ask && pasted.length === 0) return;
    captures.file(
      {
        type: 'createTask',
        ask: ask || (pasted.every(isImage) ? 'See the attached image.' : 'See the attached file.'),
        ...(root ? { root } : {}),
        ...(pasted.length > 0 ? { attachments: pasted } : {}),
        ...selectionFlag(),
      },
      // Refused: put back what the READER typed (not the stand-in sentence a wordless capture is
      // filed under) and the files with it, so nothing they wrote is lost to a failed write.
      () =>
        editDraft(root, d => ({
          ask: d.ask.trim() === '' ? ask : d.ask,
          attachments: [...pasted, ...d.attachments],
        })),
    );
  };

  /**
   * Paste with a FILE on the clipboard attaches it instead of dropping it. Pasted TEXT is left
   * alone — `attachableFilesFrom` answers empty for it and the browser's own paste proceeds, so
   * copying a paragraph in still works exactly as before. That check is made BEFORE the read, and
   * so is `preventDefault`: a default action cancelled after an `await` has already happened.
   */
  /** USER RULING, 2026-09-22: "if no visual capability, forbid attachments." Said here, in front of
   *  the person pasting, because the alternative is a file that lands and is never looked at.
   *
   *  IMAGES ONLY, since 2026-09-22 ("we must be able to attach files for LLM to look at"). A blind
   *  lane is blind to PICTURES; a log or a PDF is bytes any model reads once `attachment open` has
   *  put them on disk, and `vision-gate.ts` agrees — it holds a task for an undescribed `image/`
   *  and for nothing else. Refusing a `.log` because no model has eyes would refuse the exact
   *  attachment the user asked for. */
  const blind = computed(() => !anyLaneCanSee(props.snapshot.dev));
  const refused = ref('');

  /** Read files, keep what this board may keep, and say what it would not keep and why. */
  const addFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const root = rootKey();
    const read = (async () => {
      const found = await attachmentsFromFiles(files, attachments.value.length);
      const kept = blind.value ? found.filter(a => !isImage(a)) : found;
      editDraft(root, d => ({ ...d, attachments: [...d.attachments, ...kept] }));
      refused.value = refusalFor({
        asked: files.length,
        read: found.length,
        blindImages: found.length - kept.length,
      });
    })();
    reads.add(read);
    await read.finally(() => reads.delete(read));
  };

  const handlePaste = async (e: ClipboardEvent) => {
    const files = attachableFilesFrom(e.clipboardData);
    if (files.length === 0) return;
    // Only once a file is actually there: a text paste must reach the textarea untouched.
    e.preventDefault();
    await addFiles(files);
  };

  /** Files dragged onto the box: `handleDragOver` lets the drop land, `handleDrop` attaches them. */
  const handleDragOver = (e: DragEvent) => {
    if (!dragsFiles(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'copy';
  };

  const handleDrop = async (e: DragEvent) => {
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();
    await addFiles(files);
  };

  /**
   * THE PICKER. A paste only reaches what is on the clipboard, and the thing the user wants to hand
   * a worker — yesterday's log, the PDF of the spec — is a file on disk. USER, 2026-09-22: _"we
   * must be able to attach files for LLM to look at"_.
   */
  const pickFiles = () => fileInputRef.value?.click();

  const handlePicked = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    // Cleared before the read, so picking the SAME file twice in a row still fires `change`.
    input.value = '';
    await addFiles(files);
  };

  /**
   * THE THUMBNAIL IS A DOOR TOO. USER, 2026-09-22: _"attached images could live closer to input,
   * with preview on click"_. These are 48px squares, CROPPED (`object-cover`) so a row of them
   * stays a row — enough to tell two pastes apart and not enough to check that the right region of
   * the screen was captured before the task is filed. A click puts the same bytes up full size;
   * the `data:` URL is the one the thumbnail is already painting, so nothing is read again.
   *
   * IMAGES ONLY: a log or a PDF has nothing to show at full size either, so it is painted as a
   * named square instead and never becomes a door.
   */
  const showPasted = (a: CaptureAttachment, index: number) =>
    openImagePreview({
      name: a.name,
      src: previewUrl(a),
      alt: `Pasted image ${index + 1}: ${a.name}`,
    });

  const removeAttachment = (index: number) => {
    attachments.value = attachments.value.filter((_, i) => i !== index);
  };

  // TWICE THE BUTTON COLUMN (`ui.actions`, 108px): past it the box scrolls instead of filling the panel.
  const autoResize = () => autoGrow(textareaRef.value, false, 216);

  // Enter types a new line — it is a description box, not a chat prompt. The chord files it.
  const handleKeydown = (e: KeyboardEvent) => {
    if (!isSubmitChord(e)) return;
    e.preventDefault();
    void createTask();
  };

  const chord = submitChordLabel();

  // In the script rather than the template: the sentence carries an apostrophe AND the attribute is
  // double-quoted, which no inline expression can hold both of.
  const captureTitle = computed(() =>
    boardReady.value
      ? "File what you typed as a new task in this folder's tracker."
      : NOT_READ_TITLE,
  );

  /** One capture box, one key: a second press while the first filing is unanswered would file the
   *  same words twice (the box has already emptied, so there is nothing on screen to say it did). */
  const captureBusy = computed(() => isBusy(controlKey('createTask')));

  const uiFn = tv({
    slots: {
      /**
       * THE REFINE STRIP, at the head of the tab. `SURFACE.quiet` — no border, dim fill — because
       * it is a control over the list, not a section competing with it; the rows below stay the
       * thing the tab is for.
       *
       * NOT sticky, unlike the capture bar at the floor. The shell's header and tab strip are one
       * `sticky top-0 z-10` opaque bar (`App.vue`), so a second sticky element pinned to the top of
       * the scroller renders UNDERNEATH it and is simply invisible; pinning this would mean
       * tracking that bar's height, which changes on its own as the status pills wrap.
       */
      filterBar: `${SURFACE.quiet} mb-1`,
      filterRow: 'flex gap-2 items-center min-w-0',
      // Same `bg-zinc-900 border border-zinc-500` as the capture box: a field whose fill is close
      // to the surface is identified BY its border, which WCAG 1.4.11 asks to hold 3:1 (zinc-800
      // measures 1.79:1 against this page, zinc-500 measures 4.12:1).
      search:
        'flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-500 text-sm placeholder:text-zinc-450',
      chips: 'flex flex-wrap gap-1.5 items-center',
      // The label in front of a chip row, naming the axis it narrows on.
      chipsLabel: `${HEADING.group} mr-0.5`,
      chip: 'rounded-full border px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap transition-colors',
      // Deliberately dimmer than the label it follows, and monospaced so a column of chip counts
      // can be compared at a glance.
      chipCount: 'ml-1 font-mono tabular-nums opacity-70',
      /** THE MARK THAT THE LIST IS NOT THE WHOLE LIST — how many rows of how many, and the filter
       *  said in words, with the one control that undoes it on the same line. */
      mark: 'flex items-center gap-2 flex-wrap text-[11px] text-zinc-300',
      markCount: 'font-mono tabular-nums text-zinc-100',
      clear: `${BTN.secondary} rounded-md text-[11px] px-2 py-0.5 shrink-0`,
      /**
       * THE FLOOR OF THE PANEL. The box is the last thing in the tab, under the task list, and
       * PINNED there — `sticky bottom-0` rather than a plain reorder, because the list is as long
       * as the tracker and a box that merely sits after it is off screen from the moment there is
       * more than a screenful of work. Stuck, it is the bottom edge of the panel; scrolled to the
       * end, it rests in its own place with nothing below it.
       *
       * `-mx-4 px-4` cancels `main`'s side padding so the bar reaches both edges — a background
       * stopping 16px short would let rows slide through the gutters. `-mb-4` does the same for
       * the bottom, so the resting position and the stuck one look identical.
       *
       * `z-[5]`: over the rows (unpositioned, so z-auto) and UNDER the header/nav bar, which is
       * `z-10`. On a panel too short to hold both, the tabs win — they are the only way off this
       * tab.
       *
       * `mt-auto`: on a list too short to scroll, sticky has nothing to stick against and the box
       * would sit right under the last row. `main` is a flex column filling the panel on this tab
       * (`floor` in `App.vue`), so the auto margin takes the leftover height and the box rests on
       * the panel floor there too.
       */
      captureBar:
        'sticky bottom-0 z-[5] mt-auto -mx-4 -mb-4 px-4 pt-3 pb-4 space-y-4 bg-zinc-950/95 backdrop-blur border-t border-zinc-800/70',
      // `items-end`: the box grows with its text, and the bar is stuck to the panel FLOOR. Top-aligned,
      // the buttons rode the box's first line and scrolled off above the fold on a long ask.
      capture: 'flex gap-2 min-w-0 items-end',
      // ATTACH, SELECTION AND CAPTURE AS ONE COLUMN beside the box, the primary action LAST: at the
      // bottom, level with the box's lower edge where the text ends. Between the two secondaries it
      // split them and sat nowhere in particular. Every button in it is `h-8`
      // (primary and secondary differ by a 2px border, so their own padding would not line up), and
      // the column is 3 × 32px + 2 × 6px gap = 108px — the box's `min-h-[108px]`. Change one, change
      // the other. `sticky bottom-4`: a box taller than the panel would otherwise carry the column
      // below the fold with its last line; this holds it on the panel floor while the box scrolls.
      actions: 'sticky bottom-4 flex flex-col gap-1.5 shrink-0 w-32',
      // `overflow-hidden`, not just "no `overflow-y-auto`": a textarea's UA default overflow is
      // ALREADY `auto`, so dropping the class would have left the scrollbar exactly where it was.
      // The box grows with its text up to 216px (`autoResize`), and only past that does `autoGrow`
      // switch it to scrolling. (`scrollHeight` still reports the full content height under
      // `overflow: hidden`, so the measurement autoGrow relies on is unaffected.)
      textarea:
        'flex-1 min-w-0 min-h-[108px] px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-500 text-sm resize-none overflow-hidden disabled:opacity-50 disabled:cursor-not-allowed',
      // THE ONE PRIMARY ACTION ON THIS TAB, and now the only solid button on it. It was a grey
      // `bg-zinc-700` chip — quieter than every coloured state pill in the list under it — so the
      // thing the tab is for looked like the least important control on screen.
      button: `${BTN.primary} h-8 w-full py-0`,
      // The picker beside it, kept SECONDARY: attaching a file is a step on the way to filing the
      // task, never the thing the tab is for.
      attach: `${BTN.secondary} h-8 w-full py-0`,
      selection: 'h-8 w-full',
      captureHint: '-mt-2 text-[11px] text-zinc-400',
      refused: '-mt-2 text-[11px] text-amber-300',
      captureFailed: '-mt-2 text-[11px] text-rose-300',
      thumbs: 'flex flex-wrap gap-2 mt-2',
      thumb:
        'relative group rounded-lg border border-zinc-800 bg-zinc-900 p-1 flex items-center gap-2',
      /** A real `<button>` around the square: it has a name, a focus ring and the keyboard, and
       *  `cursor-zoom-in` says what the click does before it is made. */
      thumbOpen:
        'block p-0 border-0 bg-transparent cursor-zoom-in rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/70',
      thumbImg: 'h-12 w-12 object-cover rounded-md',
      /** The stand-in for a file with nothing to show: the same 48px square, carrying the extension
       *  so a row of three logs is still three distinguishable things. */
      thumbFile:
        'h-12 w-12 shrink-0 rounded-md bg-zinc-800 text-zinc-300 text-[10px] font-mono flex items-center justify-center',
      thumbMeta: 'text-[11px] text-zinc-400 pr-1 max-w-40 truncate',
      thumbDrop:
        'shrink-0 px-1.5 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-300',
      queued:
        'rounded-xl border border-dashed border-zinc-700 bg-zinc-900/40 p-3 text-xs text-zinc-400 flex items-start gap-2',
      queuedMark: 'shrink-0 text-zinc-400',
      queuedWords: 'min-w-0 flex-1 truncate',
      // One truncated line: every block the renderer emits flows inline.
      queuedText: 'md [&_*]:inline [&_li]:mr-2',
      empty: 'text-xs text-zinc-450 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      // THE ROWS OF ONE STATE, HELD TOGETHER BY PROXIMITY. 8px inside the group against the 16px
      // the tab's own `space-y-4` puts between groups: the heading is nearer the rows it names
      // than the next group is, which is what makes it read as their heading at all. The rows used
      // to sit at a flat 16px each, so no gap on the tab meant anything.
      group: 'space-y-2',
      groupHead: `${HEADING.panel} flex items-baseline gap-2 px-0.5`,
      // Pushed to the far edge, as the proto's bucket count is: a column of right-aligned numbers
      // can be read down in one pass, which is the whole point of printing them.
      groupCount: 'ml-auto font-mono text-zinc-450 tabular-nums',
      // THREE GAPS, EACH WIDER THAN THE ONE INSIDE IT: 4px between a task and its subtasks, 12px
      // between unrelated families, 16px between state groups — so the heading (8px) still sits
      // nearer its rows than anything else, and a family reads as one block without a border.
      families: 'space-y-3',
    },
    variants: {
      /**
       * A CHOSEN CHIP IS FILLED, not merely tinted: fill is the one difference that survives the
       * grayscale test, and which chips are on IS the reader's answer to "what is this list showing
       * me". `bg-zinc-700` is the same solid the shell paints the current TAB in (`App.vue`), so
       * the board has one vocabulary for "this is the one selected" rather than two.
       */
      on: {
        true: { chip: 'bg-zinc-700 border-zinc-600 text-zinc-100' },
        false: { chip: 'border-zinc-600 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200' },
      },
    },
    defaultVariants: { on: false },
  });

  const ui = uiFn();
</script>

<template>
  <!-- THE WAY BACK to the question whose task link brought the reader here. -->
  <button
    v-if="returnToQuestion"
    type="button"
    :class="[BTN.secondary, 'mb-2']"
    :aria-label="`Back to the question: ${returnToQuestion.ask}`"
    title="Return to the open question you followed this task from, on the Questions tab."
    @click="openQuestion(returnToQuestion.id)"
  >
    ← Back to the question
  </button>
  <!-- THREE STATES, NOT TWO. "No tasks yet" over a tracker nobody has read yet is the same lie the
       zero counts were: nothing is known at that point, including whether the list is empty. -->
  <template v-if="!boardReady">
    <div
      :class="ui.empty()"
      :title="NOT_READ_TITLE"
    >
      Reading this folder’s tracker…
    </div>
    <SkeletonRows
      :count="3"
      label="Reading the task list"
    />
  </template>
  <div
    v-else-if="snapshot.tasks.length === 0"
    :class="ui.empty()"
    title="This folder's tracker holds no tasks yet. Type one in the box at the bottom of the panel, or point the board at another folder on the Board tab."
  >
    No tasks yet.
  </div>

  <template v-else>
    <!-- NARROWING THE LIST, at the head of the tab. Four axes, each one a field the board's tasks
         actually carry: the words in a task, the state group it sits in, its tags, and who filed
         it. See `ui.filterBar` for why this strip is not pinned the way the capture box is. -->
    <div :class="ui.filterBar()">
      <div :class="ui.filterRow()">
        <!-- `type="search"`, not `text`: it is the element that means "narrow this list", and the
             browser's own clear affordance rides on it for free. -->
        <input
          v-model="searchQuery"
          type="search"
          :class="ui.search()"
          placeholder="Find a task…"
          aria-label="Find a task — filter the list by words in its summary or description"
          title="Type words from a task's summary or its description. The list narrows as you type; emptying the box brings all of it back."
        />
        <!-- ONE PRESS UNDOES THE WHOLE THING, whichever axes are set. Absent when nothing is set,
             because a control that would do nothing still costs a reader a decision. -->
        <button
          v-if="filterActive"
          type="button"
          :class="ui.clear()"
          title="Drop the text, the state, the tags and the creator in one press, and paint the whole list again."
          @click="clearFilter"
        >
          Clear filter
        </button>
      </div>

      <div :class="ui.chips()">
        <span :class="ui.chipsLabel()">State</span>
        <!-- "All" is a chip like the others rather than an absence, so the group axis always shows
             which of its values is in force — including the default one. -->
        <button
          type="button"
          :class="ui.chip({ on: filterGroup === null })"
          title="Every state group. The number is how many tasks match the rest of the filter."
          :aria-pressed="filterGroup === null"
          @click="filterGroup = null"
        >
          All
          <span
            :class="ui.chipCount()"
            aria-hidden="true"
            >{{ matchedAnyState }}</span
          >
        </button>
        <button
          v-for="c in stateChips"
          :key="c.key"
          type="button"
          :class="ui.chip({ on: filterGroup === c.key })"
          :title="c.title"
          :aria-pressed="filterGroup === c.key"
          :aria-label="`${c.label} — ${c.count} matching task${c.count === 1 ? '' : 's'}`"
          @click="pickGroup(c.key)"
        >
          {{ c.label }}
          <span
            :class="ui.chipCount()"
            aria-hidden="true"
            >{{ c.count }}</span
          >
        </button>
      </div>

      <!-- WHO FILED IT: the user, from a message they typed, or a harness worker. Picking the chosen one again
           puts the axis back to either. -->
      <div :class="ui.chips()">
        <span :class="ui.chipsLabel()">Made by</span>
        <button
          v-for="c in originChips"
          :key="c.key"
          type="button"
          :class="ui.chip({ on: filterOrigin === c.key })"
          :title="c.title"
          :aria-pressed="filterOrigin === c.key"
          @click="pickOrigin(c.key)"
        >
          {{ c.label }}
        </button>
      </div>

      <!-- Only when the tracker's tasks carry tags at all: an axis that can never narrow anything
           is noise, not a control. -->
      <div
        v-if="tagChips.length > 0"
        :class="ui.chips()"
      >
        <span :class="ui.chipsLabel()">Tags</span>
        <button
          v-for="tag in tagChips"
          :key="tag"
          type="button"
          :class="ui.chip({ on: filterTags.includes(tag) })"
          :title="`Show only tasks tagged ${tag}. Picking a second tag narrows further — a task must carry them all.`"
          :aria-pressed="filterTags.includes(tag)"
          @click="toggleTag(tag)"
        >
          {{ tag }}
        </button>
      </div>

      <!-- THE LIST IS NOT THE WHOLE LIST, said in numbers and in words. Without this a reader who
           left a filter on reads a short list as the whole tracker. -->
      <div
        v-if="filterActive"
        :class="ui.mark()"
        title="A filter is on, so tasks the tracker holds are not painted. Clear it to see all of them."
      >
        <span>
          Showing <span :class="ui.markCount()">{{ shown }}</span> of
          <span :class="ui.markCount()">{{ snapshot.tasks.length }}</span> tasks — {{ filterWords }}
        </span>
      </div>
    </div>

    <!-- A TASK A LINK OPENED THAT IS NOT IN THE LIVE LIST (done or archived), fetched on its own
         and painted above the list, expanded. -->
    <section
      v-if="offList"
      :class="ui.group()"
      aria-label="Opened from a link"
    >
      <h2
        :class="ui.groupHead()"
        title="This task is finished or archived, so it is not in the live list below. It is shown here because a link opened it."
      >
        Opened from a link — not in the live list
      </h2>
      <TaskRow
        v-if="offList.status === 'ready'"
        :task="offList.task"
        focused
        :send="props.send"
      />
      <p
        v-else-if="offList.status === 'loading'"
        :class="ui.empty()"
      >
        Loading task {{ offListId }}…
      </p>
      <p
        v-else
        :class="ui.empty()"
      >
        Could not open task {{ offListId }}: {{ offList.message }}
      </p>
    </section>

    <!-- NARROWED TO NOTHING IS NOT AN EMPTY TRACKER. The copy names the filter that hid everything
         and offers the press that brings the list back, rather than telling a reader with a full
         tracker that they have no tasks. -->
    <div
      v-if="taskGroups.length === 0"
      :class="ui.empty()"
      :title="`The tracker holds ${snapshot.tasks.length} task${snapshot.tasks.length === 1 ? '' : 's'} — none of them matches this filter.`"
    >
      No task matches {{ filterWords }}.
      <button
        type="button"
        :class="ui.clear()"
        title="Drop the text, the state, the tags and the creator in one press, and paint the whole list again."
        @click="clearFilter"
      >
        Clear filter
      </button>
    </div>

    <!-- ONE TREE, NOT ONE SECTION PER STATE (msg:sanpyhqka2a8umzrkhe9). Trees holding in-progress
         work come first, then open, blocked, parked, checking and done (`taskTree`); the filter chips
         carry the per-state counts. A blocked subtask sits under the running task it holds up, so
         the reader sees why that task is not moving.

         `focused` is the task a link on another tab sent the reader to: its branch opens, and the
         row opens expanded and scrolls itself into view, so following a worker's task never lands
         on a closed row halfway down a long list. -->
    <section
      v-if="sortedTasks.length > 0"
      :class="ui.group()"
      :aria-label="`Tasks — ${sortedTasks.length}`"
    >
      <!-- ONE BLOCK PER FAMILY: a task with its subtasks on a rail UNDER it, folded behind the
           chevron unless the branch holds work in progress. Families stand further apart than the
           rows inside one, so what belongs together reads as one thing before any chip is read. -->
      <div :class="ui.families()">
        <TaskFamily
          v-for="f in withDoneSubtasks(tree, doneSubtasks)"
          :key="f.root.id"
          :family="f"
          :is-open="isOpen"
          :toggle="toggle"
        >
          <template #row="{ task }">
            <TaskRow
              :task="task"
              :focused="task.id === focusedTaskId"
              :send="props.send"
              :can-move-up="canMove(task, -1)"
              :can-move-down="canMove(task, 1)"
              @move-up="move(task, -1)"
              @move-down="move(task, 1)"
              @move-top="move(task, -1, true)"
              @move-bottom="move(task, 1, true)"
              @expand="isLive(task.id) || requestLinkedTask(task.id)"
            />
          </template>
        </TaskFamily>
      </div>
    </section>
  </template>

  <!-- NOT YET TASKS: every message triage has not turned into work yet, the user's own and the
       findings Claude parked. Editable while they wait; read-only while a triage run holds one,
       with Take over to stop that run and get the words back. -->
  <section
    v-if="boardReady && inbox.length > 0"
    :class="ui.group()"
    :aria-label="`Messages waiting for triage — ${inbox.length}`"
  >
    <h2
      :class="ui.groupHead()"
      title="Messages not yet turned into tasks — yours and the findings Claude parked. Edit one before triage reads it; take one over to stop a triage run that already has it."
    >
      Messages waiting for triage
      <span
        :class="ui.groupCount()"
        aria-hidden="true"
        >{{ inbox.length }}</span
      >
    </h2>
    <InboxMessageCard
      v-for="m in inbox"
      :key="m.id"
      :message="m"
      @edit="onEditMessage"
      @take-over="onTakeOverMessage"
      @release="onReleaseMessage"
      @move="onMoveMessage"
      @delete="onDeleteMessage"
    />
  </section>

  <!-- Just captured: the words are queued for triage, which is what turns them into a task with
       an id and acceptance criteria. Said in those words rather than painted as a task row, because
       the task the tracker ends up with is not this text under a temporary id. They sit at the END
       of the list, directly over the box that just emptied, so the answer to a capture appears
       where the reader is already looking. -->
  <div
    v-for="c in captureEntries"
    :key="c.id"
    :class="ui.queued()"
    :title="
      c.filed
        ? 'Captured. A triage worker turns this into a task with acceptance criteria — it appears in the list then, and counts as unprocessed until it does.'
        : 'Filing this capture…'
    "
  >
    <span
      :class="ui.queuedMark()"
      aria-hidden="true"
      >{{ c.filed ? '✓' : '…' }}</span
    >
    <span :class="ui.queuedWords()">
      {{ c.filed ? 'Captured — waiting for triage:' : 'Filing:' }}
      <span
        :class="ui.queuedText()"
        v-html="renderMarkdown(c.words)"
      />
    </span>
  </div>

  <!-- THE FLOOR OF THE PANEL, and the last thing in the tab rather than the first. See
       `ui.captureBar` for why it is pinned there instead of simply moved under the list. -->
  <div :class="ui.captureBar()">
    <!-- The box starts as tall as the button column beside it and grows as it is typed into, so a
         placeholder carrying the keys would be CLIPPED mid-sentence. The keys are a caption under the box instead, where
         they stay readable while typing too. -->
    <div :class="ui.capture()">
      <textarea
        ref="textareaRef"
        v-model="newAsk"
        :class="ui.textarea()"
        :disabled="!boardReady"
        :placeholder="boardReady ? 'Describe a new task…' : 'Reading this folder\u2019s tracker…'"
        rows="1"
        aria-label="New task — describe the work in your own words"
        :title="
          boardReady
            ? `Type what you want done, in your own words. It is filed as a new task in the folder named on the Board tab; a triage worker turns it into a proper task with acceptance criteria. ${chord} files it, Enter starts a new line.`
            : NOT_READ_TITLE
        "
        @input="autoResize"
        @keydown="handleKeydown"
        @paste="handlePaste"
        @dragover="handleDragOver"
        @drop="handleDrop"
      />
      <!-- THE PICKER. A paste only reaches what is on the clipboard; the thing a worker usually
           needs — yesterday's log, the PDF of the spec — is a file on disk, and this is the only
           way to point at one. Hidden because a bare file input cannot be styled or named as well
           as the button that opens it. -->
      <input
        ref="fileInputRef"
        type="file"
        multiple
        class="hidden"
        aria-label="Files to attach to this task"
        @change="handlePicked"
      />
      <div :class="ui.actions()">
        <button
          type="button"
          :disabled="!boardReady"
          :class="ui.attach()"
          title="Attach files to this task — a log, a spec, a screenshot, anything a worker should read. They are stored with the task and opened from it, not copied into the text."
          aria-label="Attach files to this task"
          @click="pickFiles"
        >
          Attach
        </button>
        <SelectionToggle
          stacked
          :class="ui.selection()"
        />
        <!-- Disabled until the first snapshot: filing a task is the one intent that MAY CREATE a
             `.guide/` tracker (`createTrackerForWrite`), and before the board knows its root that
             folder would be whatever activation happened to resolve. -->
        <button
          type="button"
          :disabled="!boardReady || captureBusy"
          :aria-busy="captureBusy"
          :class="ui.button()"
          :title="captureBusy ? BUSY_TITLE : captureTitle"
          :aria-label="
            captureBusy
              ? 'Filing the task — waiting for the board'
              : 'Capture — file this text as a new task'
          "
          @click="createTask"
        >
          {{ captureBusy ? 'Filing…' : 'Capture' }}
        </button>
      </div>
    </div>

    <!-- The files on this capture, before it is filed: visible proof they landed, and a way to take
         one back off. They are sent with the capture and stored in the tracker's database. -->
    <div
      v-if="attachments.length > 0"
      :class="ui.thumbs()"
    >
      <div
        v-for="(a, i) in attachments"
        :key="`${a.name}-${i}`"
        :class="ui.thumb()"
        :title="`${a.name} — ${a.mime}, ${humanSize(a.data.length * 0.75)}. Stored with the task when you capture it.`"
      >
        <button
          v-if="isImage(a)"
          type="button"
          :class="ui.thumbOpen()"
          :title="`Click to see ${a.name} at full size. This square is cropped to keep the row short — the file itself is untouched and is stored whole with the task.`"
          :aria-label="`Open pasted image ${a.name} at full size`"
          @click="showPasted(a, i)"
        >
          <img
            :src="previewUrl(a)"
            :alt="`Pasted image ${i + 1}: ${a.name}`"
            :class="ui.thumbImg()"
          />
        </button>
        <!-- Not a button: there is nothing to open. A log shown at 48px would be unreadable, and
             the worker that needs its contents reads the file itself, not a preview. -->
        <span
          v-else
          :class="ui.thumbFile()"
          aria-hidden="true"
          >{{ fileBadge(a.name) }}</span
        >
        <span :class="ui.thumbMeta()">{{ a.name }}</span>
        <button
          :class="ui.thumbDrop()"
          :aria-label="`Remove ${a.name} from this task`"
          title="Take this file back off the task."
          @click="removeAttachment(i)"
        >
          ✕
        </button>
      </div>
    </div>

    <div
      v-if="refused"
      :class="ui.refused()"
      title="A file is refused for one of two reasons: it could not be read (or is over the 12 MB ceiling), or it is an image and no model in use can see one. Other files are unaffected by the second — any model reads a log once it is on disk."
    >
      {{ refused }}
    </div>

    <div
      v-if="captureFailed"
      role="alert"
      :class="ui.captureFailed()"
    >
      {{ captureFailed }}
    </div>

    <div
      :class="ui.captureHint()"
      :title="`${chord} files the task straight away; Enter adds a line, so a longer description can be typed out first and the box grows to fit it.`"
    >
      <b>{{ chord }}</b> files it · <b>Enter</b> starts a new line · <b>paste</b>, <b>drop</b> or <b>Attach</b> adds a file for the worker to read{{ blind ? ' (images aside — no model in use can read one)' : '' }}
    </div>
  </div>
</template>