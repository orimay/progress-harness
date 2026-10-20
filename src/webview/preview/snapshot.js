// A realistic BoardSnapshot posted the way the host posts it.
//   ?paused=0  -> the running board (lanes not paused)
//   ?running=1 -> a task worker is alive in the task lane (exercises the runtime-switch wording)
//   ?noroot=1  -> the board is pointed at a nested folder that has NO tracker (empty counts, and
//                 the root picker offering the ancestors/descendants that do have one)
//   ?elsewhere=1 -> a worker is still running in another folder (the board offers to open it)
//   ?long=1    -> the next task has a very long summary (the Continue work button's worst case at
//                 sidebar width — it must stay inside the panel)
(function () {
  const q = new URLSearchParams(location.search);
  const paused = q.get('paused') !== '0';
  const running = q.get('running') === '1';
  const longSummary = q.get('long') === '1';
  const elsewhere = q.get('elsewhere') === '1';
  // The root picker's list, in the order the host enumerates it: the current folder, then parents
  // that hold a .guide (nearest first), then children that hold one (nearest first).
  const noroot = q.get('noroot') === '1';
  const repo = '/work/project';
  const here = noroot ? `${repo}/tools/board/src` : repo;
  const roots = noroot
    ? [
        { dir: here, kind: 'current', distance: 0, hasTracker: false, label: 'src', rel: '.' },
        {
          dir: `${repo}/tools/board`,
          kind: 'parent',
          distance: 1,
          hasTracker: true,
          label: 'board',
          rel: '..',
        },
        {
          dir: repo,
          kind: 'parent',
          distance: 3,
          hasTracker: true,
          label: 'project',
          rel: '../../..',
        },
        {
          dir: `${here}/tracker`,
          kind: 'child',
          distance: 1,
          hasTracker: true,
          label: 'tracker',
          rel: 'tracker',
        },
      ]
    : [
        { dir: repo, kind: 'current', distance: 0, hasTracker: true, label: 'project', rel: '.' },
        {
          dir: `${repo}/apps/mobile`,
          kind: 'child',
          distance: 2,
          hasTracker: true,
          label: 'mobile',
          rel: 'apps/mobile',
        },
        {
          dir: `${repo}/packages/core`,
          kind: 'child',
          distance: 2,
          hasTracker: true,
          label: 'core',
          rel: 'packages/core',
        },
        {
          dir: `${repo}/packages/api`,
          kind: 'child',
          distance: 2,
          hasTracker: true,
          label: 'api',
          rel: 'packages/api',
        },
      ];
  const claudeModels = [
    {
      id: 'claude-sonnet-4-5',
      label: 'Claude Sonnet 4.5',
      provider: 'anthropic',
      capabilities: ['tool use', 'vision', 'extended thinking'],
      contextWindow: 200000,
      maxOutput: 64000,
      pricing: { input: 3, output: 15 },
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-opus-5',
      label: 'Claude Opus 5',
      provider: 'anthropic',
      capabilities: ['tool use', 'vision', 'extended thinking', 'computer use'],
      contextWindow: 200000,
      maxOutput: 64000,
      pricing: { input: 15, output: 75 },
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-haiku-4-5',
      label: 'Claude Haiku 4.5',
      provider: 'anthropic',
      capabilities: ['tool use'],
      contextWindow: 200000,
      maxOutput: 32000,
      pricing: { input: 1, output: 5 },
    },
    {
      id: 'claude-fable-5',
      label: 'Fable 5.1',
      provider: 'anthropic',
      available: false,
      note: 'Update to 2.1.255+ to use Fable 5.1',
      contextWindow: 1000000,
      pricing: { input: 6, output: 30 },
      effortLevels: ['low', 'high', 'max'],
    },
  ];
  const payload = {
    connected: !noroot,
    projectDir: repo,
    root: here,
    rootHasTracker: !noroot,
    roots,
    // The open folder tabs: the active one, one renamed with an agent working, one with questions.
    tabs: [
      { root: here, name: here.split('/').pop(), renamed: false, preview: false, active: true, working: running, questions: 2 },
      {
        root: `${repo}/apps/web`,
        name: 'Client App',
        renamed: true,
        preview: false,
        active: false,
        working: true,
        questions: null,
      },
      { root: `${repo}/packages/core`, name: 'core', renamed: false, preview: true, active: false, working: false, questions: 1 },
    ],
    error: null,
    counts: noroot
      ? {
          open: 0,
          active: 0,
          validating: 0,
          blocked: 0,
          remaining: 0,
          parked: 0,
          questions: 0,
          doneSession: 0,
          triaging: 0,
          unprocessed: 0,
        }
      : {
          open: 12,
          active: running ? 1 : 0,
          // `validating` and `blocked` are real tiles the fixture used to leave out, so they painted
          // "—" ("not read") in the preview and the Flow tab's summary sentence had no total to say.
          validating: 1,
          blocked: 2,
          // The breakdown's own total: everything neither done nor archived.
          remaining: 12 + (running ? 1 : 0) + 1 + 2 + 3,
          parked: 3,
          questions: 3,
          doneSession: 4,
          triaging: 0,
          unprocessed: 2,
        },
    tasks: noroot
      ? []
      : [
          {
            id: 'wgsyhjqw4cnguul50x51',
            // A REAL tracker body: several paragraphs of context before anything scannable. The
            // preview needs one of these or a task view can be judged on a one-line fixture that
            // never exercises the problem.
            ask:
              'The board must let the model and the effort level be chosen for the work about to be done, ' +
              'without opening another tab first.\n\n' +
              'OBSERVED: a worker is a subprocess whose model is fixed on its command line when it starts, so a ' +
              'change made mid-run cannot reach the worker already running. Without saying so on screen, a change ' +
              'made while a worker is alive reads as a control that did nothing.\n\n' +
              'TRAP — PRESENCE IS NOT EXECUTION: a value in the settings file is not proof that a worker was ' +
              'started with it. Prove it from a spawned command line.',
            state: running ? 'in_progress' : 'open',
            stateRaw: running ? 'in_progress' : 'open',
            summary: 'Model and effort must be one-click and switchable while workers run',
            verify:
              'A model picked on the board is the model on the next spawned worker command line, shown in a ' +
              'real spawn log.',
            why: 'Changing model per lane is the most frequent adjustment, and today it costs a tab switch.',
            acs: [
              'Model and effort are readable and changeable from the board itself',
              'The running worker is never stopped or retargeted by the change',
              'The wording on screen says which worker the change reaches',
            ],
            acsTotal: 3,
            // A MIX, on purpose: two criteria closed with the evidence that closed them, one still
            // open. A fixture where every criterion is in the same state cannot show whether the
            // checklist marks them apart at all — which is exactly how the list stayed a numbered
            // paragraph list unnoticed.
            acChecks: [
              {
                ac: 1,
                checked: 'Opened the board with a worker alive and used both pickers',
                result: 'model and effort both change from the board, no tab switch',
              },
              {
                ac: 3,
                checked: 'Read the picker subtitle at sidebar width',
                result: '"reaches the NEXT worker" — names which worker the change reaches',
              },
            ],
            tags: ['ui', 'workers'],
            priority: '-1.10',
            linked: 2,
            files: 4,
            // CONTEXT, the half of a task that arrives after it is filed. One plain note, one that
            // states a measurement and says no way to re-take it, and one that has been retired —
            // the three shapes the task card has to paint differently.
            notes: [
              {
                id: 'dx45af07',
                text:
                  'The model picker has to cover the validate lane too — it was left out of the first ' +
                  'sketch because validation used to run inside the task lane.',
                measuredThen: false,
              },
              {
                id: 'dx620e7e',
                text:
                  'Ran the suite against the picker as it stands: 3 tests fail on the effort ' +
                  'level, none on the model.',
                measuredThen: true,
              },
              {
                id: 'dx6faff4',
                text: 'Use a native <select> for the model list.',
                supersededBy: 'dx45af07',
                measuredThen: false,
              },
            ],
            // WHAT THE WORKERS LOGGED on it — one of each kind, and one line with no stamp.
            workLog: [
              {
                at: '2026-09-24T09:12:40.000Z',
                kind: 'finding',
                text:
                  'The effort control already lives in `LaneHeader.vue`; the model list comes from ' +
                  'the account roster, not from settings.',
              },
              {
                at: '2026-09-24T09:20:05.000Z',
                kind: 'decision',
                text: 'Greyed while a worker runs instead of hidden, so the choice stays readable.',
              },
              {
                at: '2026-09-24T09:41:57.000Z',
                kind: 'progress',
                text: 'Built the picker, wired it to `setModel`, ran the suite: 3 failed, 212 passed.',
              },
              { kind: 'progress', text: 'Handed back for validation.' },
            ],
            // WHAT WAS ACTUALLY SAID to cause this task. Both lifecycle states, because the card
            // paints them differently and neither may be assumed of the other: linking IS triage in
            // the usual case, but AC-first triage links with `markProcessed: false` and leaves the
            // message at the head of the queue. The first is also long enough to fold, so the
            // browser run exercises the <details> path as well as the plain one.
            messages: [
              {
                id: 'u8d03e4z4wbbsw89cwwf',
                text:
                  'The lane header needs a model picker. Right now every worker runs on whatever ' +
                  'the extension was started with, and the only way to change it is to edit ' +
                  'settings.json and reload the window — which kills whatever was running. Put the ' +
                  'choice on the header beside the effort control, greyed while a worker is ' +
                  'running, and make it cover the validate lane too. I do not want to guess which ' +
                  'model reviewed something after the fact. And while you are in there: the ' +
                  'validate lane has been running on whatever the task lane was last set to, ' +
                  'which is how a cheap model ended up reviewing its own work twice last week. ' +
                  'The two lanes need their own settings and the header needs to say which is ' +
                  'which, out loud, not by position.',
                createdAt: '2026-09-12T09:12:00.000Z',
                triaged: true,
                contextCount: 2,
              },
              {
                id: 'r5ke19towq2m4xbz7chp',
                text: 'Also the picker should remember the last model per lane, not globally.',
                createdAt: '2026-09-12T09:13:40.000Z',
                triaged: false,
              },
            ],
            // THE FILES THAT CAME WITH THE ASK: one an agent has already opened and written up,
            // one nobody has looked at yet. Both shapes, because the card paints them differently
            // and the second is the one that has to say so instead of showing a blank line.
            //
            // THE THIRD IS A VIDEO, and it is here because an inline preview is two different
            // elements (`<img>` and `<video>`) reached by two different branches: a fixture with
            // only images proves half of it. `sample-media.js` answers all three ids with real
            // encoded bytes, so a browser run either decodes them or shows an empty box.
            attachments: [
              {
                id: 'q1x8wd2m0kbe7t5rn9av',
                name: 'board-model-picker.png',
                mime: 'image/png',
                size: 284_517,
                description:
                  'Screenshot of the board with the lane header expanded. The model dropdown sits ' +
                  'beside the effort control and both are greyed while a worker runs.',
              },
              {
                id: '4zpk60s1uhmf3y8qwdla',
                name: 'clipboard-2.png',
                mime: 'image/png',
                size: 1_648_902,
              },
              {
                id: '7mv3b91qxc4te0dshzpn',
                name: 'board-freeze.mp4',
                mime: 'video/mp4',
                size: 3_204_118,
                description:
                  'Screen recording of the board freezing: the lane rows stop updating while the ' +
                  'worker keeps printing, and the panel only repaints after a reload.',
              },
            ],
            createdAt: '2026-09-12T09:14:00.000Z',
            // AN UMBRELLA: the two rows below are filed under this one, and neither has landed. A
            // parent used to show no sign of that at all — it read as a task somebody could just
            // pick up, when in fact two others stand between it and done. One more already landed.
            children: 2,
            subtasksTotal: 3,
          },
          {
            id: 'av16v05lkh9s53os690h',
            ask:
              'The expanded task view opens with a wall of body text before anything scannable. ' +
              'Same complaint as task:1pqhc8zwiaocwgdbujw4, and it was first written up on ' +
              'task:e4i700l5r32dsx0mwort, which is finished and no longer on this list.',
            state: 'blocked',
            stateRaw: 'questions',
            summary: 'Task view leads with the long description; rework the layout',
            verify: 'The first thing in an expanded task is the short summary, not the body.',
            tags: ['ui'],
            priority: '-0.40',
            linked: 1,
            // THE DECISIONS THIS TASK TURNED ON, one of every shape the card paints: still waiting
            // on the user (which is what `stateRaw: 'questions'` above means), answered in their
            // own words, answered and then RETRACTED as wrong, and settled by a worker on recorded
            // evidence. The last two are the ones worth looking at in a browser — neither may read
            // as the user's current word.
            questions: [
              {
                id: 'qm4t0rb',
                ask: 'Should the summary lead the expanded task, or the done-when?',
                verify: 'The user names one of the two, and the card is ordered that way.',
                askedAt: '2026-09-17T08:15:00.000Z',
              },
              {
                id: 'qh82vce',
                ask: 'Should the full body stay on the card at all once the summary leads it?',
                answer:
                  'Keep it, but folded. I still read it — I just should not have to scroll past it every time.',
                answeredAt: '2026-09-16T14:30:00.000Z',
              },
              {
                id: 'qp05wxa',
                ask: 'Which tab should the context notes live on?',
                answer: 'Give them their own tab beside Questions.',
                answeredAt: '2026-09-15T17:02:00.000Z',
                answerRetractedTo:
                  'The notes are on the task card itself — one task is read in one place.',
                answerRetractedBy:
                  'The user, later the same day: "no, not another tab — put it on the task".',
              },
              {
                id: 'qz93kfd',
                ask: 'Does the board already receive each task’s notes, or does the host have to send them?',
                settled:
                  'It receives them — the host folds `dx_notes` onto the snapshot with the tracker’s own parser.',
                settledBy: '`notesOf` in src/extension/guide.ts',
              },
            ],
            createdAt: '2026-09-09T11:02:00.000Z',
            // A CHILD: this is one piece of the task above, and the row says so without being
            // opened. Filed under it, so it is also one of that task's two unfinished subtasks.
            parent: {
              id: 'wgsyhjqw4cnguul50x51',
              summary: 'Model and effort must be one-click and switchable while workers run',
            },
          },
          {
            id: '1pqhc8zwiaocwgdbujw4',
            ask: 'The Lane section on the board is unreadable; make it say something.',
            // STILL `open`, and that is the point: the tracker DERIVES blockedness from the
            // `blocked_by` edge rather than storing a state for it, so this row wears the same
            // amber `open` pill as a task nobody has picked up. The relation chip is the only
            // thing that says it is stalled.
            state: 'open',
            stateRaw: 'open',
            summary: 'Lane section is unreadable',
            tags: ['ui'],
            linked: 1,
            createdAt: '2026-09-10T08:30:00.000Z',
            parent: {
              id: 'wgsyhjqw4cnguul50x51',
              summary: 'Model and effort must be one-click and switchable while workers run',
            },
            blockedBy: [
              {
                id: 'av16v05lkh9s53os690h',
                summary: 'Task view leads with the long description; rework the layout',
              },
            ],
          },
          // THE TASKS THE OPEN QUESTIONS BELOW ARE PARKED ON. They have to be here: a task holding
          // an open question is in state `questions`, which is LIVE, so the host reads it into
          // `tasks` in the same transaction that builds `questions` — and a fixture whose question
          // points at a task the list does not contain paints a board that cannot happen, which is
          // exactly why the preview could not catch a question card that never named its task.
          {
            id: 'efdqt9dqt65l5vsxd9ot',
            ask:
              'The Progress UI needs a rethink — the board, the tabs and the way work is ' +
              'read off it. Which way that rethink goes is the open question below.',
            state: 'blocked',
            stateRaw: 'questions',
            summary: 'Rethink the Progress UI',
            verify: 'The chosen approach is agreed and the redesign follows it.',
            tags: ['ui'],
            createdAt: '2026-09-15T09:30:00.000Z',
            questions: [
              {
                id: 'qbyhb1i',
                ask:
                  'You asked for a rethink of the Progress UI. Two ways to do it: (a) redesign the board ' +
                  'wholesale — new layout, new information hierarchy; or (b) fix the current layout in place, ' +
                  'control by control. Which do you want? It decides task:wgsyhjqw4cnguul50x51 too.',
                verify: 'The user names (a) or (b), and the redesign follows it.',
                askedAt: '2026-09-15T09:40:00.000Z',
              },
            ],
          },
          {
            id: '49izvw2ae79j5s64wg6t',
            ask: 'A workspace that was running when it was closed should say so when it is opened again.',
            state: 'blocked',
            stateRaw: 'questions',
            summary: 'Workspace remembers whether its lanes were running',
            createdAt: '2026-09-15T10:00:00.000Z',
            questions: [
              {
                id: 'qn5ddje',
                ask: 'Should a workspace where you pressed Continue work resume running the next time you open it?',
                askedAt: '2026-09-15T10:05:00.000Z',
              },
              // Already settled, and still on the task — the other end of the same list.
              {
                id: 'qk31vba',
                ask: 'Does the tracker already store the answers the user gave to embedded questions?',
                settled: 'It does — every answer lives on its own question, on the task it is about.',
                settledBy: 'TaskQuestion.answer in src/tracker/db/schema.ts',
              },
            ],
          },
          {
            id: '8rm49o5jc37i33k66ovq',
            ask: 'The board must name which folder it is showing, and let it be switched.',
            state: 'done',
            stateRaw: 'done',
            summary: 'Board names the tracker folder and can switch it',
            createdAt: '2026-09-14T16:45:00.000Z',
          },
        ],
    // EVERY OPEN QUESTION THE TASKS ABOVE CARRY, flattened — which is exactly what the host does
    // (`foldOpenQuestions` over the tasks in state `questions`). Three of them, which is the
    // `questions: 3` the counts tile reports.
    questions: noroot
      ? []
      : [
          {
            id: 'qbyhb1i',
            taskId: 'efdqt9dqt65l5vsxd9ot',
            ask:
              'You asked for a rethink of the Progress UI. Two ways to do it: (a) redesign the board ' +
              'wholesale — new layout, new information hierarchy; or (b) fix the current layout in place, ' +
              'control by control. Which do you want? It decides task:wgsyhjqw4cnguul50x51 too.',
            verify: 'The user names (a) or (b), and the redesign follows it.',
            askedAt: '2026-09-15T09:40:00.000Z',
          },
          {
            id: 'qn5ddje',
            taskId: '49izvw2ae79j5s64wg6t',
            ask: 'Should a workspace where you pressed Continue work resume running the next time you open it?',
            askedAt: '2026-09-15T10:05:00.000Z',
          },
          {
            id: 'qm4t0rb',
            taskId: 'av16v05lkh9s53os690h',
            ask: 'Should the summary lead the expanded task, or the done-when?',
            verify: 'The user names one of the two, and the card is ordered that way.',
            askedAt: '2026-09-17T08:15:00.000Z',
          },
        ],
    // THE ANSWERS TAB'S OWN CONTENT: things the USER asked Claude, already answered and not yet
    // acknowledged (`claude_note`). This is the direction the user said they were waiting on
    // (2026-09-22), so the preview has to be able to paint it — one long answer and one short,
    // because the card's reading measure is only testable against prose that overruns it.
    // The user's own answered questions, under the open queue on the Questions tab. Listed OLDEST
    // first here on purpose: the tab orders newest first itself, so the browser run shows that.
    answeredQuestions: noroot
      ? []
      : [
          {
            id: 'qp05wxa',
            taskId: 'av16v05lkh9s53os690h',
            taskTitle: 'Task view leads with the long description; rework the layout',
            ask: 'Which tab should the context notes live on?',
            answer: 'Give them their own tab beside Questions.',
            answeredAt: '2026-09-15T17:02:00.000Z',
            answerRetractedTo: 'The notes are on the task card itself — one task is read in one place.',
          },
          {
            id: 'qh82vce',
            taskId: 'av16v05lkh9s53os690h',
            taskTitle: 'Task view leads with the long description; rework the layout',
            ask: 'Should the full body stay on the card at all once the summary leads it?',
            answer: 'Keep it, but folded. I still read it — I just should not have to scroll past it every time.',
            answeredAt: '2026-09-16T14:30:00.000Z',
          },
        ],
    notes: noroot
      ? []
      : [
          {
            id: 'n4k2p9',
            ask: 'Why does the board re-read the whole tracker on every write instead of patching?',
            answer:
              'It does patch — `applyFrame` folds a delta onto the last snapshot and only asks for a ' +
              'whole board when the patch cannot be trusted. The full read still happens on boot and ' +
              'after a root switch, because those are the two moments the board has nothing to fold onto.',
            answeredAt: '2026-09-16T10:12:00.000Z',
          },
          {
            id: 'n8w1cq',
            ask: 'Did the validator ever reject a task twice for the same criterion?',
            answer: 'Once — task:av16v05l, AC2, on 2026-09-19. The second rejection named the same line.',
            answeredAt: '2026-09-17T14:40:00.000Z',
          },
        ],
    // Two worker rows, because there are two cases to look at: a worker on a task the Tasks tab
    // holds (its chip is a link), and a worker whose task has left that list — finished, or from
    // another tracker altogether (its chip is printed, not linked). The fixture used to carry
    // neither: the row had no `taskId` at all, so the link was never drawn in the preview.
    // The feed, which is ALSO where a task's work log is painted: the `progress`, `finding` and
    // `decision` lines are the workers' own work-log entries read back out of the tracker. The
    // fixture quotes tasks the way workers actually do, by short id, so the link is exercised here.
    activity: noroot
      ? []
      : [
          {
            id: 'ev1',
            at: '2026-09-16T12:41:00.000Z',
            kind: 'progress',
            lane: 'task',
            taskId: 'wgsyhjqw4cnguul50x51',
            text: 'Wired the picker; the same control is needed on task:1pqhc8zwiaocwgdbujw4.',
          },
          {
            id: 'ev2',
            at: '2026-09-16T12:44:00.000Z',
            kind: 'finding',
            lane: 'task',
            taskId: 'wgsyhjqw4cnguul50x51',
            text: 'A worker spawned before the change keeps its model — same trap as `task:e4i700l5r32dsx0mwort`, which has left this board.',
          },
          {
            id: 'ev3',
            at: '2026-09-16T12:47:00.000Z',
            kind: 'worker',
            lane: 'validate',
            text: 'worker validate finished (69s)',
          },
        ],
    agents: running
      ? [
          {
            name: 'worker-task',
            role: 'task',
            alive: true,
            taskId: 'wgsyhjqw4cnguul50x51',
            briefed: 'reading the task',
            startedAt: new Date(Date.now() - 619_000).toISOString(),
          },
          {
            name: 'worker-validate',
            role: 'validate',
            alive: false,
            taskId: 'e4i700l5r32dsx0mwort',
            briefed: 'worker validate done (69s)',
            // The finished row the "is not ticking the time" report was about. `briefed` carries the
            // run's final duration and never moves; `endedAt` is what the row's live "done … ago"
            // counter ticks against, so the preview has to carry it or the one row that exercises
            // the counter paints without it.
            endedAt: new Date(Date.now() - 134_000).toISOString(),
          },
        ]
      : [],
    lane: {
      paused,
      finishing: false,
      task: running ? 'working' : paused ? 'paused' : 'idle',
      triage: paused ? 'paused' : 'idle',
      validate: paused ? 'paused' : 'idle',
      validatePending: 0,
      waitingAgent: running ? 'guide-worker' : null,
      elsewhere: elsewhere ? [{ dir: `${repo}/apps/admin`, workers: 1 }] : [],
      // A root with no tracker has nothing to continue: the board must not offer a task it
      // cannot have read.
      nextUp: noroot
        ? { taskId: null, taskSummary: null, messages: 0 }
        : {
            taskId: 'wgsyhjqw4cnguul50x51',
            taskSummary: longSummary
              ? 'Model and effort must be one-click and switchable while workers run, without restarting the extension host or losing the lane that is already holding a task'
              : 'Model and effort must be one-click and switchable while workers run',
            messages: 2,
          },
    },
    dev: {
      guideCmd: 'in-process tracker',
      // A profile from the tool-first era: a typed slot name, no account of its own, adopted by the
      // host onto the account it was already running as (the current claude sign-in).
      profiles: [
        {
          name: 'default',
          backend: 'claude',
          configDir: '',
          models: [],
          account: 'personal@example.com',
        },
      ],
      roles: [
        { role: 'triage', profile: 'default', model: 'claude-haiku-4-5' },
        { role: 'task', profile: 'default', model: 'claude-sonnet-4-5', effort: 'high' },
      ],
      activeProfile: 'default',
      // TWO claude accounts plus opencode — the real shape this machine can have, and the only
      // fixture that can tell an account-first list from the old tool-first one (with one CLI and
      // one account, both render exactly one row).
      accounts: [
        {
          backend: 'claude',
          id: 'claude:default',
          label: 'personal@example.com',
          detail: 'the account Claude Code is signed in as right now',
          configDir: '',
        },
        {
          backend: 'claude',
          id: 'claude:work',
          label: 'work@example-team.com',
          detail:
            'a second Claude account, signed in under its own config directory ~/.claude-accounts/work — workers run as it with CLAUDE_CONFIG_DIR set to that directory',
          configDir: '/Users/you/.claude-accounts/work',
        },
        {
          backend: 'opencode',
          id: 'opencode',
          label: 'opencode CLI sign-in',
          detail:
            'opencode reports no user account, only the providers it is signed in to: opencode-go',
        },
      ],
      modelChoices: [
        {
          backend: 'claude',
          source: 'cli',
          sourceNote: 'read from the installed claude CLI',
          models: claudeModels,
        },
      ],
      modelsLoading: false,
      backends: [
        { id: 'claude', label: 'Claude Code', path: '/usr/local/bin/claude', addsAccounts: true },
        { id: 'opencode', label: 'opencode', path: '/opt/homebrew/bin/opencode', addsAccounts: false },
      ],
      validateEnabled: false,
      watchEnabled: true,
      notifications: { allTasksDone: true, responses: true, questions: false },
    },
  };
  // The folder the preview's done-list answers are read for (`preview.html`).
  window.previewRoot = payload.root;
  window.postMessage({ type: 'snapshot', payload }, '*');
})();
