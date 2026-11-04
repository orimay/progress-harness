# Slow checks, generic check isolation, learned setup guidance

Status: design, awaiting user review.

## 1. Slow checks

Completion today runs every criterion's check inline, capped at `CHECK_TIMEOUT_MS` (540s, `src/tracker/gate.ts:243`, ceiling 600s). A 15-minute Storybook audit can never pass.

**Proposal**

- A criterion carries `slow: true`. Set two ways (answers open question 1: both):
  - declared when the criterion is written (planner knows the audit is slow);
  - detected: a completion check that hits the cap is marked slow on the row, not failed. The worker is told it moved to the slow queue.
- Completion runs only fast checks. Passing them moves the task to `validating` with the slow checks pending.
- Slow checks run as a **harness-owned process, no agent** (answers open question 2). The command is fixed at planning; an agent adds nothing but cost and room to slack. The validator agent still judges non-mechanical criteria and reads the recorded exit code + output tail.
- Each slow run: pinned snapshot of the tree at completion (checkspace copy taken at that moment, kept until the run ends), hard cap (default 30 min, per-criterion override), one retry on failure — pass only if the retry passes.
- State on the task row: `slowChecks: [{ac, cmd, snapshot, attempt, pid, startedAt, status, exitCode, tail}]`. On daemon/window restart, rows with `status: running` and a dead pid are re-queued from the snapshot.
- Concurrency cap for slow runs (default 1, configurable), separate port range per run via `PORT`/env, to avoid the CPU-starvation flakes seen here.
- Failure: task reopens with command, exit code, output tail. Dependents may start but cannot complete while a blocker has pending slow checks; a failure flags them.

## 2. Generic copy strategy

`src/tracker/checkspace.ts` builds the copy from `git ls-files` + rsync. Replace with a probe chain, first that works wins:

1. APFS / reflink clone of the folder (`cp -c` on macOS, `cp --reflink` on Linux) minus ignored dirs — cheapest, VCS-agnostic.
2. VCS file list: git, jj (`jj file list`), hg (`hg files`), svn (`svn list -R`) → rsync.
3. Plain recursive copy excluding `node_modules`, build outputs listed in guidance.
4. None works → real tree + hold (today's fallback).

The chosen strategy is cached per folder and re-probed when it fails.

## 3. Held lane does read-only work

While a real-tree check holds the next spawn, the lane may start the next task in a **read-only mode**: survey, research children, plan logging. Edits and checks are refused until the hold lifts. Worth building only if holds are measured to cost real time; first step is logging hold duration.

## 4 + 5. Setup knowledge as guidance, not code

Remove `GENERATED = { '.nuxt': ['nuxt','prepare'] }` and the `REAL_TREE_MARKERS` regex list from code. Replace with guidance entries tagged `checkspace`:

- `setup`: commands to make a fresh copy work (`yarn install`, `nuxt prepare`, env var).
- `real-tree`: command patterns that must run in the real tree (docker, fixed port, DB, browser).

Checkspace setup reads `checkspace` guidance first. Any phase that discovers a working step files an entry if none matches; a step that fails or proves unneeded revises the entry (logged, never silently skipped). Today's two hard-coded items become seed entries.

## Guards kept

- Gaming: criterion's check text is frozen at planning; completion cannot edit it.
- Validator: mechanical criteria judged by recorded exit code only.
- Hang = failure at hard cap. Flake = one retry.

## Follow-up tasks (filed after review)

1. Slow criterion flag + timeout-to-slow detection at completion.
2. Harness-owned slow-check runner: snapshot, cap, retry, row state, restart resume, concurrency cap.
3. Dependents gated on pending slow checks; failure reopens and flags.
4. Generic copy probe chain (clone / jj / hg / svn / plain).
5. Move `GENERATED` and `REAL_TREE_MARKERS` into `checkspace` guidance with file/revise loop.
6. Measure hold duration; read-only lane mode only if it matters.
