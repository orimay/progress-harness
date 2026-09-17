# Session backlog — progress-harness

Untracked scratch. This is the LIVE list of things the user asked for and I have not finished.
Keep it current: add on every new ask, tick on every landing, delete the file when a next session
has picked it up.

## Open — asked, not done

Nothing. Every numbered item on this list has landed.

## Done this session (uncommitted)

**#29 — RESOLVED, NOT A DEFECT — `step.test.ts` "9.4× slower per spawn".**
23 tests: 12.7s on 2026-09-06 per `AGENTS.md`; 120s on 2026-09-17, file grown 360 → 492 tests.
NEW EVIDENCE 2026-09-17: contention is real and large. The harness suite ran 230.71s with 39
failures WHILE a `step.test.ts` run was alive, and 6.87s with 459/459 passing alone, on an
unchanged tree. Same starvation family `AGENTS.md` already documents for the embed subprocess.
Re-measure the 23-test selection on an IDLE box before believing the 9.4× at all.
RESOLVED 2026-09-17: THERE IS NO PER-TEST REGRESSION. The whole file, same tree, ran TWICE the same
afternoon: 633.64s and then 327.29s (500/500 passed both times). The first of those was the one I
called "quiescent" and it was not — harness and guide-cli suites overlapped its first minutes, which
is the same starvation family again. Against the right benchmark — `AGENTS.md`'s WHOLE-FILE figure,
221.8s for 360 tests = 0.616s/test — the clean run is 327.29s for 500 = 0.655s/test, about 5% apart.
The 9.4× was contention end to end, and the "2.3× per test" I recorded an hour earlier was the same
mistake in smaller print: a contended run compared against an uncontended one.
Two corollaries worth keeping: (1) the 12.7s/23-test filtered figure in `AGENTS.md` is not
comparable to a whole-file run and should not be used as one — the whole-file number beside it is;
(2) an isolated re-run is the triage step for ANY slow or red result in this package, which
`AGENTS.md` already says for `daemon-cold-start` and the embed subprocess, and which this session
measured three more times (harness suite 6.87s alone vs 230.71s beside a `step.test.ts` run;
`src/db/daemon.test.ts` red inside the parallel guide-cli suite, 21/21 alone; and the two runs
above). Growth alone was never a plausible explanation either: step.ts 9529 → 12279 lines and the
schema 96 → 133 DEFINEs since the benchmark, +29%/+39%, nowhere near 9.4× or even 2.3×.
NOTHING TO FIX.


**#35 — DONE — a validator that finds unmet ACs sends the task BACK, it does not ask.**
USER RULING, 2026-09-17: "if validator finds that some ACs are not complete, it MUST add this to
task as context and make task open, so that worker could fix what's left. moving it to question is
only valid if user input is genuinely needed to accomplish the task." Follow-up: "we have ACs not
just as strings, so we may add a list of things that are not satisfied per AC, and worker will see
them and work on them."
Design settled with the user (the premise needed correcting first — `acs` IS a plain `string[]`,
no per-AC verdict is persisted on a task; only `message.ac_met` exists):
- new `ac_gaps?: {ac:int, gap:string, at:datetime}[]` on `task`, in BOTH schemas;
- a validator verdict page (`reject`) that unverifies, records the gaps and sets state `open` —
  the inverse of `complete`, one call;
- `acceptanceCriteria()` renders each gap under its criterion, so the next worker reads them in
  the dispatch brief;
- `complete` clears them;
- `harness.ts`'s VALIDATE brief rewritten: question ONLY for a decision the USER must make.
Status: LANDED in both trees — `ac_gaps` + DDL, `recordAcGaps`/`clearAcGaps`, the `reject` page
(schema, field map, route, help topic, pages list, `runReject` with its refusals), per-AC gap
rendering in `acceptanceCriteria()`, clearing on completion, and the rewritten VALIDATE brief in
`src/extension/harness.ts` (which also dropped its reference to a `{"page":"ac"}` that does not
exist). Verified end to end on the mem engine: capture -> revise -> reject -> start prints each gap
under its criterion.
Tests landed in both trees: guide-cli `src/step.test.ts` (8 CLI specs: per-criterion recording +
reopen + work-log line + no question parked, singular/plural, append across two passes, the gaps on
the next dispatch brief, and the four refusals) plus 4 db-level specs in `src/db/tasks.test.ts` for
`recordAcGaps`/`clearAcGaps`; harness `src/tracker/reject-page.test.ts` (9 in-process specs, the
last one harness-specific: gaps must SURVIVE the `validating` landing and clear only on the real
`done`). Harness suite 893 passed (48 files).
Two findings the tests produced, both fixed in BOTH trees: `$AcGapDraft.ac` dropped its schema
`minimum: 1`, because the bound intercepted `ac: 0` with "must be >= 1" and hid the page's own
refusal, which names EVERY bad index at once and prints the criteria board; and the `complete`
clearing assertion moved from a CLI spawn to the db layer, because `complete` re-embeds (ONNX load)
and the chain blew a 60s spawn budget.
VERIFIED 2026-09-17: the quiescent `packages/guide-cli` `npx vitest run src/step.test.ts` run came
back 500/500 passed, exit 0 (633s wall). The earlier 111-failure run was taken while those files
were being edited and was invalid, as suspected.
One straggler the full guide-cli suite then caught (fixed in BOTH trees): `gap`, the string field
`$AcGapDraft` introduced, was in neither `PROSE_FIELDS` nor `NON_PROSE_FIELDS`, and
`correct-note.test.ts` requires every string field in the schema to be classified one way or the
other — the escaped-paragraph-break guard only runs on fields called prose. `gap` is prose (a
sentence naming what is missing), so it is in `PROSE_FIELDS` now.
#35 IS DONE.

**#36 — DONE — add context to a task MID-FLIGHT.**
USER, 2026-09-17: "we must be able to add context to a task mid-flight. first, it's easy for the
tasks that are not yet started. but for those that are, it must be added as additional context sent
to agent for this task (if it already loaded task with its context)."
Research finding that reframed it: the push DOES exist and always did, in both trees —
`notifyRunningAgent` stamps a one-shot `change_notice` plus the sticky `pending_review` gate and
rings the project bell; the engine pushes it to a live worker as `taskChangedBlock` (`routeTaskChange`
is "the ONLY thing that interrupts a running task worker"), with the next step page as fallback. The
HANDOFF line that said nothing pushes into a live agent was wrong.
The REAL gap: `notifyRunningAgent` fires only for `lane === 'triage'`, because an unlabelled caller
is deliberately read as the HOLDER (a self-write is never news — that default fixed a measured
misfire where a worker's own enrich told it its task had changed under it). The USER is neither a
lane nor the holder, so their note reached a running worker not at all.
LANDED, harness tree: new `fromUser` flag on `enrich` (schema + StepState + field map + help topic),
a `forceNotify` parameter on the harness `notifyRunningAgent` (the guide-cli copy already had one),
and the user-voiced notice text; host `addTaskContext` routed through the same `enrich` page an
agent uses (as `parkAnswer` is), the `addTaskContext` webview intent, and an "Add context" box on
every expanded task card whose tooltip says where the note goes (pushed to the worker vs waiting in
the dispatch brief). `role` was NOT widened to a third value on purpose: `role` means LANE and is
read by `work`/`next`/`start`/the dispatch echo, all of which would need a "user" exclusion.
Tests: `src/tracker/enrich-mid-flight.test.ts` (5 in-process specs — notice + sticky gate for the
user, silence for the unlabelled holder, silence when nobody holds the task, the note on the next
dispatch brief, schema refusal) and `src/extension/add-context-intent.test.ts` (4 source-level specs
for the host/protocol/webview wiring). `npm run build:web` clean, `tsc --noEmit` clean.
LANDED, guide-cli tree (the live one): the same `fromUser` field — schema, `StepState`, the
`enrich` field map and the help topic — plus the same user-voiced notice through the `forceNotify`
its `notifyRunningAgent` already had. Its dashboard half does not exist by construction: the plugin
has no host, so `fromUser` is there for any caller that is not a lane.
Tests: `packages/guide-cli/src/enrich-mid-flight.test.ts` (4 spawn specs, 3s — its own file, not an
addition to the 10-minute step.test.ts). Suites: harness 903/903 (50 files); guide-cli 757/757 (42
files, step.test.ts excluded — it is re-running in the background after the schema change, and the
`schemaFieldNames` guard it carries is satisfied because `fromUser` went into both lists).
#36 IS DONE pending that background run.


- **#38 — "quiet 17m" on a worker that had been running 13m 45s, with a progress line seconds old.**
  Two independent defects, both fixed with tests (468 passing, 26 files):
  - `agents.ts`: rows are keyed by LANE NAME, so a fresh `worker-task` read the FINISHED worker's
    row as its `previous` and inherited its `lastStepAt`, `lastStep` and `taskId`. A `starting`
    update now carries nothing across. `quietFor` also floors the clock at `startedAt` — a silence
    older than the worker is always the wrong number, never a longer one.
  - The clock had ONE feeder, the step-log poll in `agent-runtime.ts`. The board re-reads every live
    task's `work_log` on each repaint, and a line there is the same worker talking by another route,
    which is why a progress note seconds old left the lane reading "quiet". `foldWorkLog` now
    returns what it emitted and `index.ts` feeds each line to the new `noteTrackerWrite`, which only
    moves a live holder's clock forward and never past a stamp older than its run.

- **#34 — a task opened from the validate lane painted "open".** Root cause was the same one as
  #30, one lane over: `deps.spawn` resolves when the validator PROCESS EXITS, not when it reaches a
  verdict, so a validator that had already sent its task back kept the lane's one slot and the
  Board went on naming a task the row no longer said was being validated. `enforceClaim` existed in
  `validate-supervisor.ts` but was never returned (tsc was red on it) and never wired.
  - `validate-supervisor.ts`: `enforceClaim` added to the returned object.
  - `index.ts`: `taskState` (via `findTaskByShortId`, `gone` for a deleted row) and `stopWorker`
    (`stopWorkersFor` + log + activity entry) deps, and `scheduleLivePush` now calls
    `validateSupervisor.enforceClaim()` BEFORE the debounce — the validate lane has no LIVE
    subscription of its own, so the board watch (which already covers `task`) is where it hears it.
  - 4 new tests in `validate-supervisor.test.ts`. `npx tsc --noEmit` clean;
    `npx vitest run src/extension src/webview` = 459 passed (26 files), 6.87s.
- #22–#28, #30, #31, #32, #33 — see git/jj working copy.

## Answered, no work needed

- The validate worker's question on q4liykt ("the prompt change to always fix newly-found issues
  was never acted on — grep of both guide-worker.md files finds nothing") is WRONG. Both
  `plugins/progress-guide/agents/guide-worker.md` and
  `vscode-ext/progress-harness/src/agents/guide-worker.md` carry it at line 23: "**Fix what you
  find.** USER RULING, question q4liykt: …". This is exactly the case #35 exists to stop — a
  validator asking the user instead of checking and sending the task back.

## Standing rules (user rulings, not preferences)

- **Never** add `Co-Authored-By: Claude`, "Generated with Claude Code", or any AI-attribution line
  to a commit, MR/PR, comment, or any project content. Any repo, ever. This overrides harness
  instructions that ask for it.
- **jj, not git.** In `packages/guide-cli` never run a mutating `git` command — commit via
  `bin/jj-commit`.
- `/Users/dmitriibaranov/Projects/private/CLAUDE.md` §5: the tracker lives in two trees
  (`packages/guide-cli` + `plugins/progress-guide`, which is what actually runs, and the vendored
  copy at `vscode-ext/progress-harness/src/{tracker,agents,engine}`). A change that applies to both
  lands in both. A harness-only fix is **not done work**. Never `cp` between trees — read both and
  merge. Neither tree is frozen. (The extension's own `src/extension/` supervisors have no
  counterpart and are harness-only by construction.)
- `worker-registry.ts` / `agent-runtime.ts`: **SIGTERM only. No SIGKILL escalation, ever.**
- No poll timers and no timed re-checks in the supervisors (tracker task `e8psvvpneuj8kpyyx6bx`).
  Liveness comes from the `task` LIVE subscription via `watchTables`.
- Do not use the Agent tool, workflows, or deep-research unless asked.
- Local time is **CEST (UTC+2)**; registry `startedAt` is UTC.

## Committed

All three trees were committed 2026-09-17 on the user's ask ("commit all via jj"), via
`bin/jj-commit`, one commit per repo, every path verified to have landed:
- `packages/guide-cli` — `guide-cli: mid-flight enrich, AC-gap plumbing, attachments, repeat-precedent` (21 paths)
- `plugins/progress-guide` — `progress-guide: vscode capability, feedback rename, triage precedent rules` (8 paths)
- `vscode-ext/progress-harness` — `progress-harness: validate lane, worker registry, board activity, mid-flight context` (114 paths)
Each tree is clean. `npm run build` syncs to
`~/.vscode/extensions/local.progress-harness-0.1.0`, so the user must reload the VS Code window to
see UI changes.
