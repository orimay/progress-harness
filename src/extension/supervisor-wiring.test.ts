import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE WIRING, asserted on the source, because the host module cannot be imported without `vscode`.
 *
 * Each of these is a property the design depends on and that a refactor could quietly undo — the
 * kind of thing that would still look green while the board went back to killing workers on a
 * timer. Same approach as `done-tile.test.ts`.
 */
const read = (file: string) => readFileSync(join(__dirname, file), 'utf8');

describe('the silence timer no longer decides anything', () => {
  const runtime = read('agent-runtime.ts');

  it('never stops a worker without a ruling', () => {
    // The kill lives in exactly one place now: the branch of the ruling that asks for it.
    expect(runtime).toContain("if (ruling.action === 'stop')");
    // …and the no-handler default says the opposite in the same breath.
    expect(runtime).toContain('no supervisor is attached, so it is left to run');
  });

  it('ignores a ruling about a worker that has spoken since', () => {
    expect(runtime).toContain('lastBeat !== beatAt');
  });
});

describe('the host applies the powers in the only safe order', () => {
  const host = read('index.ts');
  const harness = read('harness.ts');

  it('passes a judge and a stop handler to every worker it spawns', () => {
    expect(host).toContain('onSilence: report =>');
    expect(host).toContain('onStopped: onSupervisorStop');
    expect(harness).toContain('onSilence: ctx.onSilence');
  });

  it('touches the task only AFTER the worker process is gone', () => {
    // Parking a question on an in-progress task evicts its holder (see `runQuestion` in the
    // tracker), so a freeze during the run would be the very bug this mechanism prevents.
    const rule = host.indexOf('async function ruleOnSilence');
    const stop = host.indexOf('async function onSupervisorStop');
    const park = host.indexOf("page: 'question'");
    expect(rule).toBeGreaterThan(-1);
    expect(park).toBeGreaterThan(stop);
    expect(stop).toBeGreaterThan(rule);
  });

  it('freezes a stopped task rather than handing it back to the pool', () => {
    expect(host).toContain('out of the pool until you answer');
    // A release is reachable only through the judge's own verdict.
    expect(host).toContain('the supervisor judged the silence a one-off');
  });

  it('paints supervision on the lane that holds the worker, not as a lane of its own', () => {
    expect(host).toContain('supervised.task');
    const panel = readFileSync(
      join(__dirname, '..', 'webview', 'components', 'RightNowPanel.vue'),
      'utf8',
    );
    expect(panel).toContain('under supervision');
    expect(panel).toContain('props.lane.supervised?.[role]');
  });

  it('decides the task itself — a split needs no user, and lands only after the worker is gone', () => {
    // The user, 2026-09-17: "it just thrown a question for user to decide to split that long task
    // or retry. should have decided itself!"
    expect(host).toContain('async function applySplit');
    expect(host).toContain("page: 'split'");
    // Same ordering rule as the freeze: the split hands the parent back to the pool, which would
    // evict a worker that were still holding it.
    expect(host.indexOf('async function applySplit')).toBeGreaterThan(
      host.indexOf('async function onSupervisorStop'),
    );
    expect(host).toContain('pendingSplit[stop.lane]');
  });

  it('throws away a ruling about a run that ended while it was being judged', () => {
    // The board showed "quiet 34m" over a worker 7 minutes old: the previous run's judge timed out
    // long after that run had finished, and wrote its numbers onto the live one (2026-09-17).
    expect(host).toContain('const ticket: LaneSupervision');
    expect(host).toContain('supervised[lane] = ticket');
    expect(host).toContain('if (supervised[lane] !== ticket)');
    // The check is ahead of every post-judge write: the board line, the note push and the stop.
    expect(host.indexOf('if (supervised[lane] !== ticket)')).toBeLessThan(
      host.indexOf('supervised[lane] = { since, quietMs: report.quietMs, note: verdict.reason'),
    );
    expect(host.indexOf('if (supervised[lane] !== ticket)')).toBeLessThan(
      host.indexOf('pendingSplit[lane] ='),
    );
  });

  it('never asks the user about a task without saying what the task is', () => {
    // "why no context? I have no idea what that task is. fix harness to always provide context."
    expect(host).toContain('async function readTaskView');
    expect(host).toContain("page: 'work'");
    expect(host).toContain('function taskHeadline');
    expect(host).toContain('defaultFreeze(stop.reason, view)');
  });

  it('does nothing to a task that moved on while the ruling was being made', () => {
    // The user, 2026-09-17: "if task changes its state before supervisor alters it, supervisor
    // shouldn't do anything. e.g. task could get done".
    expect(host).toContain('async function stillHeld');
    expect(host).toContain('await stillHeld(stop.taskId)');
    // …and the gate is ahead of every power: split, release and freeze all write to the task.
    expect(host.indexOf('await stillHeld(stop.taskId)')).toBeLessThan(
      host.indexOf('await applySplit'),
    );
    expect(host.indexOf('await stillHeld(stop.taskId)')).toBeLessThan(
      host.indexOf("page: 'question'"),
    );
  });

  it('keeps the step log out of the shim, where only shim callers reached it', () => {
    // MEASURED 2026-09-17: a worker ran `vpx bun packages/guide-cli/src/index.ts step …` for its
    // whole run, never touching the PATH shim, so no step log existed and the harness judged a
    // working run as silent. The tee now belongs to the CLI itself.
    const runtime = read('agent-runtime.ts');
    expect(runtime).not.toContain('# req %s');
    expect(runtime).toContain('GUIDE_STEP_LOG: stepLog');
    const cli = readFileSync(join(__dirname, '..', 'tracker', 'index.ts'), 'utf8');
    expect(cli).toContain('withStepLog(payload, () => runStep(');
  });

  it('hands the judge the transcript and the workspace to read it in', () => {
    expect(host).toContain('transcriptHints({');
    expect(host).toContain('{ cwd: projectRoot }');
  });

  it('tells workers what silence now costs — an investigation, not a stopwatch', () => {
    expect(harness).toContain('a SUPERVISOR starts looking into your run');
    expect(harness).toContain('YOUR OWN TRANSCRIPT');
    expect(harness).toContain('it may split it into subtasks');
    expect(harness).not.toContain('is treated as wedged and STOPPED');
  });
});

describe('every reactive surface is paired with the live subscription', () => {
  const host = read('index.ts');

  it('gives the validate lane its live half off the board watch', () => {
    // The validate lane holds no LIVE SELECT of its own — the board watch already subscribes to
    // `task` — so the one place its backlog SELECT is re-run on a tracker write is the live push.
    // Without this call the lane heard only about tasks THIS window finished (`enqueue`), and a
    // row another window moved to `validating` waited for a reload.
    const push = host.indexOf('function scheduleLivePush');
    expect(push).toBeGreaterThan(-1);
    const body = host.slice(push, host.indexOf('function stopBoardWatch'));
    expect(body).toContain('validateSupervisor?.wake()');
    expect(body).toContain('void queueSnapshotPush()');
  });

  it('reads the board AFTER attaching the live subscription, never before', () => {
    // The ordering is the property (see `board-pairing.test.ts`, which proves it against a real
    // store): a row written in the gap is covered by the read only when the read comes second.
    const guide = read('guide.ts');
    const attach = guide.indexOf('const watch = await watchTables(db, BOARD_TABLES, onChange)');
    const repaint = guide.indexOf('onChange();');
    expect(attach).toBeGreaterThan(-1);
    expect(repaint).toBeGreaterThan(attach);
  });
});

/**
 * A HELD LANE CAN BE UNLATCHED FROM THE BOARD, WITH SPAWNING LEFT ON.
 *
 * `maxAttemptsPerTask` is a latch by design — see `task-supervisor.ts`, and `task-supervisor.test.ts`
 * for `retry()` itself, which is already covered. What was NOT covered, and was missing, is the
 * path from the board to it: every `retry()` call site was off the board (the resume half of the
 * pause switch, the `progress-harness.run` palette command, a settings change, a tracker
 * reconnect), so a lane that had given up on a task while spawning was on could only be recovered
 * by reloading the window — the exact thing `retry()`'s doc comment says it exists to avoid.
 *
 * Asserted on the source for the same reason as everything above it: neither the host module nor
 * the VS Code webview can be imported here. The intent's two ends are proved separately —
 * `in-flight.test.ts` round-trips its control key, and the source walk in the same file proves the
 * button reports its own click.
 */
describe('a held lane has a way back that is not a window reload', () => {
  const host = read('index.ts');
  const panel = readFileSync(
    join(__dirname, '..', 'webview', 'components', 'RightNowPanel.vue'),
    'utf8',
  );
  const board = readFileSync(
    join(__dirname, '..', 'webview', 'components', 'BoardTab.vue'),
    'utf8',
  );
  const useBoard = readFileSync(join(__dirname, '..', 'webview', 'useBoard.ts'), 'utf8');
  const protocol = readFileSync(join(__dirname, '..', 'shared', 'protocol.ts'), 'utf8');

  it('carries a per-lane intent for it, so the press names the lane it is about', () => {
    expect(protocol).toContain("{ type: 'lookAgain'; role: WorkerRole }");
  });

  it('paints the button on the held lane row while spawning is ON', () => {
    // Both halves matter: rendered when held (a button for a lane that is running is noise), and
    // NOT while paused, where the Continue button above already retries every lane.
    expect(panel).toContain('l.phase === LanePhase.held && !props.lane.paused');
    expect(panel).toContain("$emit('lookAgain', l.role)");
  });

  it('sends that press to the host rather than repainting the board', () => {
    // The bug this replaces: the only visible control on a held lane was "Refresh board", which
    // re-posted the last snapshot and touched no supervisor at all.
    expect(board).toContain("send({ type: 'lookAgain', role: $event })");
  });

  it('reaches the named lane’s supervisor retry(), and only that lane’s', () => {
    const arm = host.slice(host.indexOf('async function lookAgain'));
    const body = arm.slice(0, arm.indexOf('"STOP WORKERS"'));
    expect(body).toContain('taskSupervisor');
    expect(body).toContain('triageSupervisor');
    expect(body).toContain('validateSupervisor');
    expect(body).toContain('supervisor.retry()');
    // One lane per press: a single `retry()` on the one that was named, never a fan-out.
    expect(body.match(/\.retry\(\)/g)).toHaveLength(1);
    expect(host).toContain("case 'lookAgain':");
  });

  it('stops telling the reader there is nothing to press', () => {
    // useBoard's held sentence used to end "there is nothing to press", which was advice that
    // could not clear the attempt cap.
    expect(useBoard).not.toContain('there is nothing to press');
    expect(useBoard).toContain('Look again');
  });
});
