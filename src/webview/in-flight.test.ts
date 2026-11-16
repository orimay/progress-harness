import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot, WebviewIntentBody } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

/**
 * A CLICK HAS TO SHOW SOMETHING BEFORE THE HOST ANSWERS.
 *
 * Two things, in fact, and this file proves both against the same click:
 *   1. the control that was pressed goes busy — disabled, `aria-busy`, and a face that says it is
 *      waiting — and nothing else on the board does;
 *   2. where the outcome is predictable the value is ALREADY on screen, before any snapshot, and
 *      goes back to what the host says when the host refuses.
 *
 * The board webview is not mounted here: this tree has no component renderer under the test runner (see
 * the test config), so the behaviour half drives the real modules a click handler calls, and the
 * painted half is a SOURCE walk over every `.vue` template — the same division `board-controls.test.ts`
 * uses, and for the same reason. The walk is what makes this about EVERY control rather than the
 * ones that happened to be wired today: a control added later with no busy binding fails it.
 */

const posted: (WebviewIntentBody & { id: string })[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: WebviewIntentBody & { id: string }) => posted.push(msg),
}));

const { acceptHostMessage } = await import('./bridge.ts');
const { applySnapshot, board, resetBoard, send, sendIntent } = await import('./board-store.ts');
const { busySubject, controlKey, controlKeyFor, isAnyBusy, isBusy, resetInFlight } =
  await import('./in-flight.ts');

const lastId = () => posted[posted.length - 1].id;
const paused = (on: boolean): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  lane: { ...EMPTY_BOARD.lane, paused: on },
});

beforeEach(() => {
  posted.length = 0;
  resetBoard();
  resetInFlight();
});

describe('the control that was clicked, while its write is in flight', () => {
  it('is busy from the click, and only it', () => {
    applySnapshot(paused(true));
    // Exactly what the template's handler runs: `@click="$emit('setPaused', false)"`, which
    // `BoardTab` turns into this intent.
    const done = sendIntent({ type: 'setPaused', paused: false });

    // SYNCHRONOUSLY — not after an await. A handler that returns with the button still live is a
    // handler the user can press twice.
    expect(isBusy(controlKey('setPaused'))).toBe(true);
    // The button beside it is untouched: one global "saving…" would grey out the whole board.
    expect(isBusy(controlKey('stopWorkers'))).toBe(false);

    acceptHostMessage({ type: 'intentSettled', id: lastId() });
    return done.then(() => {
      expect(isBusy(controlKey('setPaused'))).toBe(false);
    });
  });

  it('comes back when the host refuses, not only when it succeeds', async () => {
    const done = sendIntent({ type: 'refreshAccounts' });
    expect(isBusy(controlKey('refreshAccounts'))).toBe(true);
    acceptHostMessage({ type: 'intentFailed', id: lastId(), message: 'no CLI found' });
    await expect(done).rejects.toThrow('no CLI found');
    expect(isBusy(controlKey('refreshAccounts'))).toBe(false);
  });

  it('keys a row by its own subject, so one row waiting leaves the others live', () => {
    void sendIntent({ type: 'acknowledgeNote', noteId: 'note-a' });
    expect(isBusy(controlKey('acknowledgeNote', 'note-a'))).toBe(true);
    expect(isBusy(controlKey('acknowledgeNote', 'note-b'))).toBe(false);
  });

  it('keys the two controls on one note apart, so asking back leaves Acknowledge live', () => {
    // A follow-up and an acknowledgement are different writes and neither implies the other: a
    // card whose Acknowledge went dead while a question was being sent would be telling the reader
    // the answer is no longer theirs to clear.
    void sendIntent({ type: 'followUpNote', noteId: 'note-a', ask: 'and the second one?' });
    expect(isBusy(controlKey('followUpNote', 'note-a'))).toBe(true);
    expect(isBusy(controlKey('acknowledgeNote', 'note-a'))).toBe(false);
  });

  it('keys the third control on one note apart too, so filing work leaves Ask live', () => {
    // Make-a-task and Ask share the card's one box but are different writes: a reader who has just
    // filed work can still ask about the same answer while that write is in flight.
    void sendIntent({ type: 'createTaskFromNote', noteId: 'note-a', ask: '' });
    expect(isBusy(controlKey('createTaskFromNote', 'note-a'))).toBe(true);
    expect(isBusy(controlKey('followUpNote', 'note-a'))).toBe(false);
    expect(isBusy(controlKey('acknowledgeNote', 'note-a'))).toBe(false);
  });

  it('stays busy until the LAST press of the same control has answered', async () => {
    const first = sendIntent({ type: 'moveTask', taskId: 't1', before: 't0' });
    const second = sendIntent({ type: 'moveTask', taskId: 't1', before: 't0' });
    expect(isBusy(controlKey('moveTask', 't1'))).toBe(true);

    acceptHostMessage({ type: 'intentSettled', id: posted[0].id });
    await first;
    // A count, not a boolean: the first answer must not un-stick a write still in flight.
    expect(isBusy(controlKey('moveTask', 't1'))).toBe(true);
    acceptHostMessage({ type: 'intentSettled', id: posted[1].id });
    await second;
    expect(isBusy(controlKey('moveTask', 't1'))).toBe(false);
  });

  it('answers for the one control whose subject the click chooses', () => {
    // The tracker-root picker cannot name its key before the click — the folder IS the key.
    expect(isAnyBusy('setTrackerRoot')).toBe(false);
    void sendIntent({ type: 'setTrackerRoot', dir: '/repo/packages/x' });
    expect(isAnyBusy('setTrackerRoot')).toBe(true);
    expect(isBusy(controlKey('setTrackerRoot', '/repo/packages/x'))).toBe(true);
  });

  it('names the folder clicked last while its switch is unanswered', async () => {
    expect(busySubject('setTrackerRoot')).toBeNull();
    void sendIntent({ type: 'setTrackerRoot', dir: '/repo/a' });
    void sendIntent({ type: 'setTrackerRoot', dir: '/repo/b' });
    expect(busySubject('setTrackerRoot')).toBe('/repo/b');
    for (const p of posted) acceptHostMessage({ type: 'intentSettled', id: p.id });
    await Promise.resolve();
    expect(busySubject('setTrackerRoot')).toBeNull();
  });
});

describe('the value the click promised', () => {
  it('is on screen before any snapshot arrives, and survives a stale one', () => {
    applySnapshot(paused(true));
    void sendIntent({ type: 'setPaused', paused: false });

    // No host frame has been accepted at all at this point.
    expect(posted.filter(p => p.type === 'setPaused')).toHaveLength(1);
    expect(board.value.lane.paused).toBe(false);
    expect(isBusy(controlKey('setPaused'))).toBe(true);
  });

  it('goes back to what the host says when an error frame follows, and the control comes back', async () => {
    applySnapshot(paused(true));
    const done = sendIntent({ type: 'setPaused', paused: false });
    expect(board.value.lane.paused).toBe(false);

    acceptHostMessage({ type: 'intentFailed', id: lastId(), message: 'the lane refused to start' });
    await expect(done).rejects.toThrow('the lane refused to start');

    expect(board.value).toEqual(paused(true));
    expect(isBusy(controlKey('setPaused'))).toBe(false);
  });

  it('is shown for a control with no optimistic version too — as busy, with nothing invented', () => {
    // `stopWorkers` is deliberately pessimistic (`optimistic.ts`): a stop is a request. The click
    // still has to show something, and busy is the whole of what it can honestly show.
    send({ type: 'stopWorkers' });
    expect(isBusy(controlKey('stopWorkers'))).toBe(true);
    expect(board.value.lane.workersAlive ?? 0).toBe(EMPTY_BOARD.lane.workersAlive ?? 0);
  });
});

describe('the key a component builds and the key the store builds', () => {
  // The two are minted in different places — a component knows what it is ABOUT to send, the store
  // knows the intent — so they can only agree by construction. Each case below is the pair.
  const cases: { built: string; intent: WebviewIntentBody }[] = [
    { built: controlKey('setPaused'), intent: { type: 'setPaused', paused: true } },
    { built: controlKey('stopWorkers'), intent: { type: 'stopWorkers' } },
    { built: controlKey('stopOtherSessions'), intent: { type: 'stopOtherSessions' } },
    { built: controlKey('createTask'), intent: { type: 'createTask', ask: 'anything' } },
    { built: controlKey('refreshAccounts'), intent: { type: 'refreshAccounts' } },
    {
      built: controlKey('pickBin', 'opencode'),
      intent: { type: 'pickBin', backend: 'opencode' },
    },
    { built: controlKey('resubscribe'), intent: { type: 'resubscribe' } },
    { built: controlKey('addFolderTab'), intent: { type: 'addFolderTab' } },
    {
      built: controlKey('setTrackerRoot', '/w'),
      intent: { type: 'setTrackerRoot', dir: '/w' },
    },
    {
      built: controlKey('closeFolderTab', '/w'),
      intent: { type: 'closeFolderTab', root: '/w' },
    },
    {
      built: controlKey('renameFolderTab', '/w'),
      intent: { type: 'renameFolderTab', root: '/w', name: 'n' },
    },
    {
      built: controlKey('moveTask', 't1'),
      intent: { type: 'moveTask', taskId: 't1', after: 't2' },
    },
    {
      built: controlKey('addTaskContext', 't1'),
      intent: { type: 'addTaskContext', taskId: 't1', note: 'n' },
    },
    // The three state moves are keyed like every other per-row control: on the task, so one row
    // being finished leaves every other row's controls live.
    { built: controlKey('finishTask', 't1'), intent: { type: 'finishTask', taskId: 't1' } },
    { built: controlKey('parkTask', 't1'), intent: { type: 'parkTask', taskId: 't1' } },
    { built: controlKey('reopenTask', 't1'), intent: { type: 'reopenTask', taskId: 't1' } },
    {
      built: controlKey('acknowledgeNote', 'n1'),
      intent: { type: 'acknowledgeNote', noteId: 'n1' },
    },
    {
      built: controlKey('followUpNote', 'n1'),
      intent: { type: 'followUpNote', noteId: 'n1', ask: 'and what about the other one?' },
    },
    {
      built: controlKey('createTaskFromNote', 'n1'),
      intent: { type: 'createTaskFromNote', noteId: 'n1', ask: '' },
    },
    // Keyed on the finding, so deciding one card leaves every other card live.
    {
      built: controlKey('approveFinding', 'f1'),
      intent: { type: 'approveFinding', findingId: 'f1' },
    },
    {
      built: controlKey('dismissFinding', 'f1'),
      intent: { type: 'dismissFinding', findingId: 'f1' },
    },
    // Keyed on the message, so saving one card leaves every other card live.
    {
      built: controlKey('editMessage', 'm1'),
      intent: { type: 'editMessage', messageId: 'm1', text: 'new words' },
    },
    {
      built: controlKey('takeOverMessage', 'm1'),
      intent: { type: 'takeOverMessage', messageId: 'm1' },
    },
    {
      built: controlKey('releaseMessage', 'm1'),
      intent: { type: 'releaseMessage', messageId: 'm1' },
    },
    // One switch and one box: keyed on the control, never on the value being sent.
    {
      built: controlKey('setFindingAutoaccept'),
      intent: { type: 'setFindingAutoaccept', on: true },
    },
    {
      built: controlKey('setFindingPolicy'),
      intent: { type: 'setFindingPolicy', policy: 'fix bugs' },
    },
    {
      built: controlKey('parkAnswer', 'q1'),
      intent: { type: 'parkAnswer', questionId: 'q1', taskId: 't1', answer: 'yes' },
    },
    { built: controlKey('useAccount', 'a1'), intent: { type: 'useAccount', accountId: 'a1' } },
    {
      built: controlKey('signInAccount', 'a1'),
      intent: { type: 'signInAccount', accountId: 'a1' },
    },
    {
      built: controlKey('setActiveProfile', 'p1'),
      intent: { type: 'setActiveProfile', name: 'p1' },
    },
    { built: controlKey('deleteProfile', 'p1'), intent: { type: 'deleteProfile', name: 'p1' } },
    // Keyed on LANE AND POSITION: the three controls of one row write the same step and wait as
    // one, while the rows above and below stay live.
    {
      built: controlKey('setLaneStep', 'task:1'),
      intent: { type: 'setLaneStep', role: 'task', index: 1, profile: 'p1', model: 'm' },
    },
    {
      built: controlKey('removeLaneStep', 'task:1'),
      intent: { type: 'removeLaneStep', role: 'task', index: 1 },
    },
    {
      built: controlKey('moveLaneStep', 'task:1'),
      intent: { type: 'moveLaneStep', role: 'task', from: 1, to: 0 },
    },
    { built: controlKey('setTrackerRoot', '/r'), intent: { type: 'setTrackerRoot', dir: '/r' } },
    // Keyed on the LANE, not on a value: one held lane being told to look again must not grey out
    // the same button on another held lane.
    { built: controlKey('lookAgain', 'task'), intent: { type: 'lookAgain', role: 'task' } },
    // Keyed on the account AND model: retrying one off model leaves the others' buttons live.
    {
      built: controlKey('retryModel', 'p1:m'),
      intent: { type: 'retryModel', profile: 'p1', model: 'm' },
    },
    { built: controlKey('retryModel', 'p1:'), intent: { type: 'retryModel', profile: 'p1' } },
  ];

  for (const c of cases) {
    it(`${c.intent.type} agrees`, () => {
      expect(controlKeyFor(c.intent)).toBe(c.built);
    });
  }

  it('keys a swapping control on its identity, never on the value it is sending', () => {
    // Continue and Pause are ONE button that changes face. Keyed on `paused`, the pressed button
    // would stay live and a button that is not even on screen would be marked busy.
    expect(controlKeyFor({ type: 'setPaused', paused: true })).toBe(
      controlKeyFor({ type: 'setPaused', paused: false }),
    );
    // Same for a chain row: the account being chosen is the VALUE, the row is the control — and a
    // row is a lane and a position, so the row below it is a different control.
    expect(
      controlKeyFor({ type: 'setLaneStep', role: 'task', index: 0, profile: 'a', model: 'm' }),
    ).toBe(
      controlKeyFor({ type: 'setLaneStep', role: 'task', index: 0, profile: 'b', model: 'm' }),
    );
    expect(
      controlKeyFor({ type: 'setLaneStep', role: 'task', index: 0, profile: 'a', model: 'm' }),
    ).not.toBe(
      controlKeyFor({ type: 'setLaneStep', role: 'task', index: 1, profile: 'a', model: 'm' }),
    );
    expect(
      controlKeyFor({ type: 'setLaneStep', role: 'task', index: 0, profile: 'a', model: 'm' }),
    ).not.toBe(
      controlKeyFor({ type: 'setLaneStep', role: 'triage', index: 0, profile: 'a', model: 'm' }),
    );
  });
});

// ---------------------------------------------------------------------------
// SOURCE-SHAPE WALK — "every control", kept honest between browser runs
// ---------------------------------------------------------------------------

const webviewDir = import.meta.dirname;
const componentsDir = resolve(webviewDir, 'components');
const files = [
  { name: 'App.vue', path: resolve(webviewDir, 'App.vue') },
  ...readdirSync(componentsDir)
    .filter(f => f.endsWith('.vue'))
    .map(f => ({ name: f, path: resolve(componentsDir, f) })),
]
  // HSelect is the PRIMITIVE the dropdowns are built from: its own `@click` opens its list, and the
  // busy state belongs to whoever uses it (it forwards `$attrs` onto its trigger, which is how
  // `:aria-busy` from a caller reaches the real button).
  .filter(f => f.name !== 'HSelect.vue');

const templateOf = (src: string): string => {
  const at = src.indexOf('<template>');
  return at === -1 ? '' : src.slice(at).replace(/<!--[\s\S]*?-->/g, '');
};

/** Every opening tag in a template, as its raw text — enough to read its attributes off. */
const openingTags = (template: string): string[] => {
  const out: string[] = [];
  const open = /<[A-Za-z][\w-]*(\s|>)/g;
  let m: null | RegExpExecArray;
  while ((m = open.exec(template))) {
    let i = m.index;
    let quote = '';
    for (; i < template.length; i++) {
      const c = template[i];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>' && i > m.index) break;
    }
    out.push(template.slice(m.index, i + 1));
  }
  return out;
};

/** The handler expression of the first `@click`/`@change` on this tag, normalised to one line. */
const handlerOf = (tag: string): string | undefined => {
  const m = /@(?:click|change)(?:\.\w+)*="([^"]*)"/.exec(tag);
  return m ? m[1].replace(/\s+/g, ' ').trim() : undefined;
};

/**
 * Handlers that change only what is ALREADY on screen — a disclosure, a tab, an image taken back
 * off a capture that has not been filed yet. They cross nothing and answer instantly, so there is
 * no window for them to report. Listed one at a time, with the file they are in, so a NEW handler
 * cannot join this list by looking vaguely like one of them.
 */
const LOCAL_HANDLERS: Record<string, string[]> = {
  'ActivityPanel.vue': ['toggle(k.kind)', 'openTask(e.taskId)', 'pickLane(l.key)', 'lane = null'],
  // Opening an attachment at full size paints bytes already fetched, as on TaskRow.
  'AttachedFiles.vue': ['showFile(file)'],
  // Copying an id writes the system clipboard, not the tracker: nothing crosses to the host.
  'IdChip.vue': ['copy'],
  // The All tasks list writes NOTHING: its filters are a `computed` over the snapshot on screen,
  // and a row only expands that task in place.
  'AllTasksTab.vue': ['clearFilter', 'origin = c.value', 'parent = c.value'],
  // Opening and closing the activity log, and asking the failed read to start over. None of them
  // WRITES anything: the dialog's own footer is where the reader watches the read it started, and
  // a busy spinner on the button that opened a modal would be reporting a wait that is already on
  // screen behind it.
  'ActivityDialog.vue': ["emit('close')", 'openActivityHistory()'],
  'BoardTab.vue': ['activityOpen = true', 'formOpen = true', 'closeForm'],
  // `handleTaskRefClick` is the one delegated listener behind every `task:<id>` the markdown
  // renderer paints. It is not a control at all — it sits on the page wrapper, and all it does
  // is move the view to the Tasks tab (see `task-refs.ts`).
  'App.vue': ['openTab(t.name)', 'handleTaskRefClick'],
  'ErrorBanner.vue': ["emit('dismiss')"],
  // Opening the row at the bottom of a lane's chain writes NOTHING: the draft lives in the card
  // until it names both an account and a model, and it is the model picker inside that row which
  // reaches the host (user ruling, 2026-09-24: "Must be no preselected model on account, user must
  // always pick manually, then it is saved").
  'LaneChainCard.vue': ['adding = true'],
  // The flow board writes NOTHING: a stop is selected, a task is opened on the Tasks tab, and the
  // parked stop hands the reader to the Questions tab. All three only move the view. The last two
  // live in the stop's panel, which both the hover card and the pinned panel render.
  'FlowStopPanel.vue': ['openTask(t.id)', "openTab('questions')"],
  // "Open that answer" only moves the view to the answer card on the Answers tab.
  'FollowUpMessage.vue': ['openNote(followUp.noteId)'],
  // The source-task link only moves the view to that task on the Tasks tab. Edit text, Add note
  // and Cancel only open or close the card's edit form; its Save is the write, and reports it.
  'FindingCard.vue': [
    'openTask(finding.taskId)',
    "openEditor('text')",
    "openEditor('note')",
    'editing = false',
  ],
  // The disclosure, and the link to the task the question is parked on: the second only moves the
  // view to that task on the Tasks tab (`nav.ts`), exactly like the chip on a worker row.
  // A click on a named image opens it in the editor area: it writes nothing to the tracker.
  'QuestionCard.vue': ['expanded = true', 'openOwnTask', 'openParent', 'openQuestion(other.id)', 'openInEditor({ name: path, path })'],
  'RightNowPanel.vue': ['openTask(a.taskId)', 'openTask(t.id)'],
  // The window's editor-selection switch: a ref in `editor-selection.ts`, never persisted. It only
  // decides whether the NEXT send carries `withSelection`; that send is the write, and reports it.
  'SelectionToggle.vue': ['includeSelection = !includeSelection'],
  // The disclosure, and opening an attachment at full size — the second opens the bytes the card
  // has already fetched in the editor area, and writes nothing to the tracker.
  // Closing a context note's edit box writes nothing; Edit, Save and Remove report their writes.
  // Opening a parent, subtask or linked task only moves the view to that task on the Tasks tab
  // (`nav.ts`).
  // Folding a branch is view state kept in the tab: nothing crosses to the host.
  'TaskFamily.vue': ['toggle(family)'],
  'TaskRow.vue': ['toggle', 'showFile(file)', 'cancelEdit', 'openTask(rel.id)', 'openTask(link.id)', 'openTask(heldLine.link.id)'],
  // Folding a section of an open task card: a view setting, nothing is sent.
  'CollapsibleSection.vue': ['open = !open'],
  // Opening and closing an untriaged message's words for editing. Save is the write, and reports
  // it. Opening an attachment at full size paints bytes already fetched, as on TaskRow.
  'InboxMessageCard.vue': ['editing = true', 'cancelEdit', 'showFile(file)'],
  // Asking once more before a guidance entry is removed, and backing out of it; opening and closing
  // an entry's edit mode, and a tag's rename and add-rule forms; the `Show` filter, a local ref over
  // the list already on screen; *Collapse all* folds the groups on screen. `remove(e.id)`, Save, Regenerate, Rename and Add rule are the
  // writes, and report them.
  'GuidanceTab.vue': [
    'filter = f.value',
    'confirming = `${g.tag} ${e.id}`',
    'confirming = null',
    'startEdit(`${g.tag} ${e.id}`, e)',
    'stopEdit',
    "openTagAction(g.tag, 'rename')",
    "openTagAction(g.tag, 'add')",
    'closeTagAction',
    'toggleAll',
  ],
  // Taking a pasted image back off a capture that has not been filed, and the four controls of the
  // refine strip at the head of the list. The refine reaches nothing: it is a `computed` over the
  // snapshot already on screen, so there is no write to report and no window in which a second
  // press could do harm — a chip that went disabled while it "waited" would be reporting a wait
  // that does not exist.
  // `pickFiles` opens the OS file dialog and `handlePicked` reads what came back with a
  // `FileReader` — both stay inside the webview, and the files only reach the host when the
  // capture itself is filed (which is the button that does report).
  'TasksTab.vue': [
    'openQuestion(returnToQuestion.id)',
    'removeAttachment(i)',
    'showPasted(a, i)',
    'pickFiles',
    'handlePicked',
    'clearFilter',
    'filterGroup = null',
    'pickGroup(c.key)',
    'toggleTag(tag)',
    'pickOrigin(c.key)',
  ],
  // Picking, previewing and removing files on an answer that has not been sent: all webview-local,
  // the files reach the host only with the answer, whose button reports.
  'AnswerFiles.vue': ['handlePicked', 'inputRef?.click()', 'show(a, i)', 'remove(i)'],
  // Paging the answered questions: a local ref over the list already on screen, nothing is sent.
  'QuestionsTab.vue': ['turnPage(-1)', 'turnPage(1)'],
  // Opening the edit form: local, the edit reaches the host only from its submit button.
  // Dismissing the signed-out alert: local, nothing is sent.
  'SignedOutAlert.vue': ['dismissed.add(a.id)'],
  'RecipesTab.vue': ['startEdit(r)', 'cancelEdit(r)', "asking[key(r)] = ''", 'cancelAsk(r)', 'openTask((pending(r) as { taskId: string }).taskId)'],
};

/**
 * Handlers that DO reach the host, and report it with `aria-busy`, but stay pressable while they
 * wait because a second press asks for exactly what the first one did. Exempt from the `:disabled`
 * check only.
 */
const IDEMPOTENT_HANDLERS: Record<string, string[]> = {
  // Switching to a folder tab. The host's activate is a no-op for the folder already switched to,
  // and a disabled tab would swallow the double-click that opens its rename box — the first click
  // of that double-click is what put the switch in flight.
  'FolderTabStrip.vue': ['activate(tab)'],
};

describe('every control that writes something reports it on the click', () => {
  for (const file of files) {
    const tags = openingTags(templateOf(readFileSync(file.path, 'utf8')));
    const local = LOCAL_HANDLERS[file.name] ?? [];
    const idempotent = IDEMPOTENT_HANDLERS[file.name] ?? [];

    it(`${file.name}: every click that reaches the host is disabled and aria-busy while it does`, () => {
      const unreported = tags
        .filter(tag => {
          const handler = handlerOf(tag);
          return handler !== undefined && !local.includes(handler);
        })
        .filter(tag => !/(^|\s):aria-busy=/.test(tag))
        .map(tag => handlerOf(tag));
      expect(
        unreported,
        `${file.name}: ${unreported.length} control(s) with no :aria-busy — ${unreported.join(' | ')}`,
      ).toEqual([]);
    });

    it(`${file.name}: and cannot be pressed a second time while it waits`, () => {
      const pressable = tags
        .filter(tag => {
          const handler = handlerOf(tag);
          return handler !== undefined && !local.includes(handler) && !idempotent.includes(handler);
        })
        .filter(tag => !/(^|\s):disabled=/.test(tag))
        .map(tag => handlerOf(tag));
      expect(
        pressable,
        `${file.name}: ${pressable.length} control(s) with no :disabled — ${pressable.join(' | ')}`,
      ).toEqual([]);
    });

    it(`${file.name}: nothing is exempted that is no longer there`, () => {
      // A stale exemption is how this guard would quietly stop covering a control: the handler is
      // renamed, the entry keeps matching nothing, and the renamed control is never checked.
      const handlers = tags.map(handlerOf).filter((h): h is string => h !== undefined);
      for (const entry of [...local, ...idempotent])
        expect(handlers, `${file.name}: "${entry}"`).toContain(entry);
    });
  }

  it('actually reaches this tree', () => {
    const all = files.flatMap(f =>
      openingTags(templateOf(readFileSync(f.path, 'utf8'))).map(handlerOf),
    );
    expect(all.filter(h => h !== undefined).length).toBeGreaterThan(15);
  });
});
