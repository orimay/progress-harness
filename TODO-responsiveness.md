# Board responsiveness — plan

Written 2026-09-18. Four asks: **optimistic updates**, **sane defaults**, **nothing interactive
while loading**, **stop reloading the world on every write**. Ordered so each phase is shippable on
its own; phase 1 is a prerequisite for phases 2 and 4.

Current shape, measured, so the rest of this is concrete:

- `send()` (`src/webview/bridge.ts`) is **fire-and-forget**. The webview posts an intent and hears
  nothing back — no ack, no failure, no correlation id. Every "did it work?" answer arrives only as
  a whole new snapshot.
- Every intent ends in `queueSnapshotPush()` → `buildSnapshot()` (`src/extension/index.ts:1568`),
  which re-reads **everything**: ~7 tracker queries (`getBoardData`), `discoverAccounts()`
  (synchronous `readdirSync` + JSON parses, `profiles.ts:508`), `loadProfiles()`, `loadRoles()`,
  `hasGuideDir()`, `trackerRoots()`, model rosters.
- A tracker LIVE SELECT fires the same full rebuild, debounced 120 ms (`LIVE_PUSH_DEBOUNCE_MS`,
  `index.ts:1828`) — so a running worker writing work-log lines repaints the entire board several
  times a second.
- Payload per push, measured against the live tracker today: **41 live tasks, ~51 KB of title+body
  text** before ACs, summaries, activity feed and worker rows. All of it re-serialized, re-posted
  and re-parsed each time, then assigned to one `snapshot` ref in `App.vue` → the whole component
  tree re-renders.
- There is **no Pinia** and no store at all: `App.vue` holds one `ref<BoardSnapshot>`, drilled into
  every tab as a prop.

---

## Phase 1 — an intent can answer back (prerequisite)

Optimistic UI needs a rollback signal, and disabled-while-pending needs a pending signal. Neither
exists today.

- [x] **1.1 Give every intent a correlation id.** `WebviewIntent` gets `id: string` (webview-minted,
      `crypto.randomUUID()`). Host echoes it.
- [x] **1.2 Add `HostMessage` acks:** `{ type: 'intentSettled'; id; ok: true }` and
      `{ type: 'intentFailed'; id; message }`.
  - [x] The host's intent switch currently returns `Promise<void>` and swallows outcomes into the
        output channel (`index.ts:553`). Wrap the dispatch once, at the call site, so **every**
        intent acks without touching 25 cases.
  - [x] A failure must still carry the human message the tracker page printed — `runGuide` already
        returns the page text; today it is discarded for most intents.
- [x] **1.3 Webview-side pending registry.** `bridge.ts` grows `sendTracked(intent): Promise<void>`
      keeping a `Map<id, {resolve, reject, startedAt}>`, with a timeout (the tracker's own step
      timeout is 30 s) so a lost ack cannot pin the UI in "saving…" forever.
- [x] **1.4 Spec:** an intent that fails in the host rejects the webview's promise with the
      tracker's message; a timeout rejects with a distinguishable error.

## Phase 2 — optimistic updates

Apply the user's change locally at once, reconcile when the snapshot lands, roll back on failure.

- [x] **2.1 Choose the state layer.** SETTLED: the plain reactive store,
      `src/webview/board-store.ts` (`server` + `ops[]`, the paint a `computed` fold). No new
      dependency; Colada still the right thing to adopt once 4.2 makes reads query-shaped. Original
      recommendation below.
  - Recommendation was: a **small Pinia store** (`useBoardStore`) holding `serverSnapshot` +
    `pendingOps[]`, with the rendered board a `computed` that folds the pending ops over the server
    state. Reasons: one place to hold both halves, devtools, and the tabs stop prop-drilling one
    giant object.
  - Pinia **Colada** is built for query-key caching over an async fetcher, and it earns its keep
    only once reads are split per domain (phase 4.2) _and_ intents are real request/response (phase
    1). It is worth adopting **after** those two, not before — its mutation API (`onMutate` →
    `onError` rollback) would then replace the hand-rolled `pendingOps` fold. Note it pulls in
    `@pinia/colada` + Pinia for a webview that currently ships neither.
  - Cheapest viable alternative if we want no dependency: the same fold in a plain `reactive()`
    module. Same design, ~100 lines, no devtools.
- [x] **2.2 Fold rule:** `pendingOps` are applied in order over the server snapshot; an op is
      dropped when its ack lands. The "and a newer snapshot has been painted" half turned out to be
      free: the host awaits `queueSnapshotPush()` and only then posts the ack (`handleIntent`), and
      `postMessage` preserves order — so the ack IS the signal that the real repaint already
      arrived. Both facts are commented at the two ends, because dropping on the ack is only correct
      while that ordering holds.
- [x] **2.3 Per-intent optimistic behaviour** (everything else stays pessimistic):
  - [x] `moveTask` — reorder the row immediately. Needs a **local rank guess**: place the moved task
        at the midpoint of its new neighbours' `rank`s, the same rule `prioritizeTask` uses, so the
        optimistic order equals the server's. Unranked neighbour → guess `neighbourRank ± 1`.
  - [x] `setPaused` — flip the lane pill and swap the button at once (it is host-local state, it
        cannot fail).
  - [x] `createTask` — **built, but not as a provisional TASK row.** A capture writes a _message_; a
        triage worker later makes the task, with its own id and title. A `pending-<uuid>` task row
        would have promised an id and a heading the tracker never produces, and the reader would
        watch "their" task be renamed and renumbered. What is painted instead: a queued-capture row
        ("Filing:" → "Captured — waiting for triage:", `capture-queue.ts`) that lingers ~6 s after
        the ack so the effect is not a row vanishing on the click, plus the one count the capture
        honestly moves, `unprocessed` +1 (left alone when it reads `null`). A refusal takes the row
        away and puts the reader's own words — and the pasted images — back in the box.
  - [x] `addTaskContext` / `parkAnswer` — clear the textarea at once, show the note as sent, restore
        the typed text verbatim on failure. **Never lose typed words** — restore into the box, not
        into an error toast.
  - [x] `acknowledgeNote` / `acknowledgeQuestion` — remove the row at once, re-insert on failure.
  - [x] `setRoleBinding`, `setActiveProfile`, `deleteProfile` — apply locally; these currently take
        a full rebuild to show.
  - [x] `stopWorker` / `stopWorkers` — **not optimistic**. A stop is a request the worker may not
        honour; the button already goes disabled/"stopping". Say so in a comment so nobody
        "improves" it later.
- [x] **2.4 Rollback is visible.** A failed op restores the prior state **and** surfaces the
      tracker's own message in the existing `ErrorBanner` — a silent snap-back reads as a bug.
- [x] **2.5 Specs:** fold-over-server ordering; ack-then-snapshot drop order (no flash-back);
      rollback restores exact prior state; `moveTask` optimistic order matches what the server
      returns for the same placement.

## Phase 3 — sane defaults and loading states

The pre-boot paint currently **lies**, and it is the first thing any window shows.

- [x] **3.1 Fix the `empty` snapshot in `App.vue:25`.** It claims `lane.paused: false` (so the board
      paints a **Pause** button before anything is known — the reported nonsense) and
      `counts: {open: 0, …}` — the exact zeros-over-a-full-tracker bug that was fixed in the host on
      2026-09-17 and then re-introduced here.
  - [x] `lane.paused: true` — every window opens stopped (`paused-default.ts` says so
        unconditionally), so "stopped" is the only honest pre-boot value.
  - [x] Counts → `null` (the tiles already print `—` for null, `CountsGrid.vue`).
  - [x] Better: made explicit rather than a hand-written object — one `EMPTY_BOARD` /
        `UNREAD_COUNTS` in `src/shared/empty-board.ts`, used by the webview AND by the host's
        `boundedSnapshot()` fallback (whose `emptyCounts()` was still sending zeros), so the two
        cannot drift. Readiness stayed OUT of the protocol: it is "have I received a snapshot",
        which the webview already knows — `boardReady` in `src/webview/boot.ts`.
- [x] **3.2 Nothing actionable before `ready`.**
  - [x] Primary lane control (Continue work / Pause / Stop) — **disabled**, with a title saying the
        board has not read the tracker yet.
  - [x] Capture box — disabled; a task filed against an unknown root can create `.guide/` in the
        wrong folder (`createTrackerForWrite`).
  - [x] Reorder arrows, answer boxes, acknowledge buttons, profile edits — disabled.
  - [x] Tracker-root picker stays **enabled**: it is the one control that fixes a board that cannot
        read anything.
- [x] **3.3 Show that it is loading, per area, not one global spinner.** Done 2026-09-18 (boxes
      ticked 2026-09-18 after the fact — the work landed with 3.4).
  - [x] Skeleton rows for the task list and activity feed (they are the slow parts):
        `SkeletonRows.vue`, used by `TasksTab`, `ActivityPanel` and `QuestionsTab`, announced
        `aria-busy` rather than as empty content.
  - [x] The counts tiles keep the `—` + "Not read" title; no spinner on top of it.
  - [x] No overlay was added: `SkeletonRows`' own docblock records why a global one is wrong here —
        it would take the tracker-root picker (the fix for a board that cannot read) away with it.
        The profile controls are DISABLED while `!boardReady` (3.2) rather than covered.
- [x] **3.4 Distinguish the three states that all paint as "nothing" today:** not-read-yet,
      read-and-empty, read-failed. The third already has `ErrorBanner`; the first two do not.
- [x] **3.5 Audit every `v-if` that keys off a count or an array length** — done 2026-09-18 (box
      ticked after the fact). Every such branch is now three-state: `!boardReady` paints "reading
      this folder's tracker…" plus skeletons, `length === 0` paints the empty line, and only then
      the list. Pinned by `unread-counts.test.ts` and `boot.test.ts`.
- [x] **3.6 Boot timeout stays honest.** `App.vue` flips `bootStalled` after 8 s while the host's
      own cold-open budget is 12 s (`boundedSnapshot`) — so the panel says "stalled" while the host
      is still inside its normal budget. Make the webview wait longer than the host's own timeout.
- [x] **3.7 Specs:** the pre-boot snapshot has `paused: true` and null counts; every listed control
      is disabled while `!ready`; the root picker is not.

## Phase 4 — stop reloading everything, and make a repaint atomic

**Answer to the question: no, it does not make sense.** Two separate problems are tangled in
`buildSnapshot`:

1. **It is not atomic.** The ~7 tracker reads run sequentially, each at its own instant, so one
   snapshot can hold counts from before a write and tasks from after it. The `SnapshotPusher`
   interlock only stops two _pushes_ interleaving — it does nothing about the reads _inside_ one.
2. **It reads things that did not change.** A work-log line rewrites the whole board, including
   `discoverAccounts()` doing synchronous directory reads on the extension host thread.

- [x] **4.1 Make one snapshot one instant.** Done 2026-09-18, in the FULL shape (user's ruling:
      "full atomicity, restructure nextLeaf too"). `readBoard` (`src/tracker/db/board-read.ts`) is
      ONE `BEGIN … COMMIT` query returning every row the board derives from — the tallies, the
      message counts, the live task rows, the in-progress rows, the blocker rows, the question rows,
      the notes, and the whole selection forest — and folds them in JS. Counts, list, questions,
      notes, `activeTask` and the next-leaf pick now all describe the same instant.
  - [x] The selection forest is a SINGLE reachability query: `{..+collect}.parent` walks the whole
        ancestor chain inside the database, replacing the level-at-a-time climb that took one round
        trip (and one different table state) per level. The recursive walk goes THROUGH archived
        rows, so `assembleSelectionForest` rebuilds the levels in JS and stops at them — which is
        what keeps `nextLeaf`'s pick identical to what it was.
  - [x] No second definition of anything: every field is folded by the same function the individual
        reader uses (`foldCounts`, `foldOpenQuestions`, `foldAnsweredUnacknowledged`,
        `foldNextLeaf`, `pickActiveTask`, `assembleSelectionForest`) over the same exported query
        text that reader runs. `counts`, `listActiveTasks`, `activeTask`, `listOpenQuestions`,
        `listAnsweredUnacknowledgedQuestions` and `nextLeaf` were split into query + fold and now
        call those same folds, so the board and the CLI cannot drift without a deliberate edit to a
        shared function.
  - [x] TRACKER CHANGE, LANDED IN BOTH TREES (`CLAUDE.md` rule 5): the split and the single-query
        forest are in `packages/guide-cli/src/db/{tasks,notes,messages}.ts` and the vendored
        `vscode-ext/progress-harness/src/tracker/db/…`. `plugins/progress-guide` has no counterpart
        file. `board-read.ts` itself is harness-only — guide-cli has no board — and is the one piece
        that does not exist in both.
- [x] **4.2 Split the snapshot by change source, and push only what moved.** Done 2026-09-18, by
      FIELD rather than by three named sections: `diffSnapshots` (`src/shared/board-delta.ts`)
      compares every top-level field and sends only the ones that moved, which is the same win
      without a second shape for the webview to learn. The _read_ side of the split is 4.5 (config)
      — the host-derived fields are in-memory and cost nothing to rebuild.
  - [x] `HostMessage` gained `patch` with a monotonic `version`, minted per webview
        (`board-frames.ts`: the panel and the activity-bar view are two readers at two points in the
        stream). A gap ⇒ the webview keeps painting what it has and asks for a full board
        (`resubscribe`), rather than folding onto a base it never had.
  - [x] **No frame at all when nothing moved** — not in the plan, and the biggest single win under a
        running worker: most live events repaint nothing.
- [~] **4.3 Route the LIVE subscription by table.** ASSESSED 2026-09-18, deliberately NOT built —
  4.5 took its stated reason away. The named symptom was "a work-log line re-reads accounts from
  disk"; the config cache means it no longer reads config or disk at all, and 4.2 means it posts
  nothing when the board did not move. What is left of a routed event is the TRACKER read, and the
  dominant writer by far is the `task` table itself, which every tracker-derived field depends on —
  routing it would skip nothing. The two tables it COULD skip work for (`claude_note`, `message`)
  are rare writers, and buying them a second snapshot-building path is exactly the drift this file
  warns about elsewhere. Worth revisiting only if a workload appears that writes
  `message`/`claude_note` at lane speed. (`watchTables` already reports the table and the action, so
  the routing is one argument away if it becomes worth it.)
- [x] **4.4 Do not re-send task bodies that did not change.** Done 2026-09-18 as part of the delta:
      `tasks.upsert` carries only rows whose content differs, and `tasks.order` carries every id, so
      removals and reorders need no bodies at all. Compared by content rather than by `updated_at` —
      the board's row is a PROJECTION of the tracker record, so "the row the reader is looking at
      changed" is the honest question, and it needs no new column.
- [x] **4.5 Cache the synchronous filesystem reads.** Done 2026-09-18: `config-cache.ts` +
      `readConfigSection()` in the host. Invalidated explicitly on every settings write the host
      performs, on the configuration event, on model discovery settling and when a tracker is
      created; keyed on the tracker root, so a root switch can never serve the previous folder's
      accounts; and with a 5 s TTL for the one change nobody reports — a `.guide/` folder created by
      another process, which still has to turn up in the picker without a reload.
- [x] **4.6 Keep the coalescing pump.** It survived untouched: one pump, and the split happens BELOW
      it (the frame sender decides what each webview is told). Per-section pumps were not needed
      once the diff moved to the frame boundary, and one pump keeps the ordering guarantee the
      optimistic store leans on (repaint before ack).
- [x] **4.7 Specs** for everything built: `config-cache.test.ts` (read once, not once per write;
      invalidate; TTL; never another root's answer), `board-delta.test.ts` (unchanged bodies left
      out, removal by order, reorder with no bodies, and the property that a folded delta EQUALS the
      host's snapshot), `board-frames.test.ts` (first frame whole, silence when nothing moved, patch
      folds back exactly, reset ⇒ whole board), `board-store.test.ts` (fold, gap ⇒ one resync
      request and the old board kept, no patch before a whole board), and — for 4.1 —
      `board-read.test.ts`, which is an EQUIVALENCE spec rather than a shape one: against a tracker
      seeded with an archived middle of the tree, a done node holding live children, a mark on a
      finished row, a blocker outside the live set, an open and a resolved question, notes and
      messages, the one-transaction read is asserted equal to `counts`, `countUnprocessedMessages`,
      `countTriagingMessages`, `listActiveTasks`, `listAnsweredUnacknowledgedNotes`, `activeTask`,
      `nextLeaf`, `listOpenQuestions` and `listAnsweredUnacknowledgedQuestions` called one at a time
      — so "atomic" may not quietly mean "different".

---

## Order of work

1. ~~Phase 1 (acks)~~ — done 2026-09-18.
2. ~~Phase 3~~ — done 2026-09-18 in full (3.1–3.7).
3. ~~Phase 2~~ — done 2026-09-18, in full (the `createTask` case settled as a queued-capture row;
   see 2.3). Phase 3 finished the same day, 3.3 and 3.5 included.
4. Phase 4 — done 2026-09-18 in full, with 4.3 assessed and deliberately dropped (see its entry).
   4.1 was written in the full shape the user chose: the selection forest became one reachability
   query so the next-task pick joins the board's transaction, rather than keeping a second instant
   of its own.

## Open decisions (mine to recommend, yours to settle)

- **Pinia + Colada, or a plain reactive store?** Recommendation above: plain store now, Colada only
  after phase 4.2 makes reads query-shaped. Say if you would rather adopt both up front and skip the
  interim.
- ~~**Provisional rows for `createTask`**~~ — settled 2026-09-18: no fake task row. The queued
  capture is painted as what it is (words waiting for triage), so nothing flashes and nothing is
  renamed under the reader.
- ~~**Patch frames vs. full snapshots with per-task diffing**~~ (4.2 vs 4.4) — settled 2026-09-18:
  **both**. 4.4 for the payload, 4.2 for the wasted reads.
