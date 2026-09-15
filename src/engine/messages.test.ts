import { describe, expect, it } from 'vitest';
import type { GuideCounts } from './core.ts';
import {
  agentStatusLine,
  askGuardBlock,
  stepBlockFallback,
  workerAskGuardBlock,
  workerParentStepBlock,
} from './messages.ts';
import { useTestTimeout } from './test-timeout.ts';

// bun reads no config that carries a timeout — `vite.config.ts` is vitest's and this suite is
// not run by vitest — so the file sets its own. See shared/test-timeout.ts.
useTestTimeout();

/**
 * The bug this pins: the user compared `SELECT count() FROM task WHERE state NOT IN
 * ['archived','done'] GROUP ALL` (35) against the plugin's own status line, which read
 * "2 open" — no pool total anywhere — and asked "how come we have way more open than you
 * report". guide-cli's own surfaces already carry `remaining`/`parked` (jj `06fdf1af`); this
 * pins that the PLUGIN surfaces the user and every agent actually read now show the same
 * honest pool total beside `open`, and that an old guide-cli build (no `remaining`/`parked` in
 * its `counts --json`) still renders the old line, with no `NaN` anywhere.
 */
const done: GuideCounts = {
  open: 0,
  active: 0,
  blocked: 0,
  questions: 0,
  feedback: 0,
  unprocessed: 0,
};

// A pool of 35 not-done tasks, of which only 20 are dispatchable now (`open`) — the exact shape
// of the live complaint (35 not-done, "2 open" reported).
const pool35: GuideCounts = {
  ...done,
  open: 20,
  active: 1,
  blocked: 0,
  feedback: 3,
  remaining: 35,
  parked: 12,
};

describe('agentStatusLine surfaces the not-done pool total, not just open', () => {
  it('renders both the pool total (35) and open (20) when they differ', () => {
    const line = agentStatusLine({ counts: pool35 });
    expect(line).toContain('35');
    expect(line).toContain('20 open');
    expect(line).not.toContain('NaN');
  });

  it('renders the old line, with no pool text and no NaN, when remaining/parked are absent (pre-06fdf1af build)', () => {
    const preFix: GuideCounts = { ...done, open: 2 };
    const line = agentStatusLine({ counts: preFix });
    expect(line).toContain('2 open');
    expect(line).not.toContain('not-done');
    expect(line).not.toContain('NaN');
  });

  it('suppresses the pool breakdown when remaining equals open exactly', () => {
    const line = agentStatusLine({ counts: { ...done, open: 4, remaining: 4, parked: 0 } });
    expect(line).toContain('4 open');
    expect(line).not.toContain('not-done');
  });
});

describe('stepBlockFallback surfaces the not-done pool total', () => {
  const guideCmd = 'vpx bun packages/guide-cli/src/index.ts';

  it('renders both 35 and 20 for a pool that differs from open', () => {
    const text = stepBlockFallback({ guideCmd, counts: pool35 });
    expect(text).toContain('35');
    expect(text).toContain('20 open');
    expect(text).not.toContain('NaN');
  });

  it('renders the old line with no NaN when the fields are absent', () => {
    const text = stepBlockFallback({
      guideCmd,
      counts: { ...done, open: 2, active: 1, unprocessed: 0 },
    });
    expect(text).toContain('2 open, 1 in-progress, 0 unprocessed');
    expect(text).not.toContain('not-done');
    expect(text).not.toContain('NaN');
  });
});

describe('workerParentStepBlock actionable-work-remains line surfaces the not-done pool total', () => {
  const guideCmd = 'vpx bun packages/guide-cli/src/index.ts';

  it('renders both 35 and 20 for a pool that differs from open', () => {
    const text = workerParentStepBlock({ guideCmd, counts: pool35 });
    expect(text).toContain('35');
    expect(text).toContain('20 open');
    expect(text).not.toContain('NaN');
  });

  it('renders the old line with no NaN when the fields are absent', () => {
    const text = workerParentStepBlock({
      guideCmd,
      counts: { ...done, open: 2, active: 1, unprocessed: 0 },
    });
    expect(text).toContain('2 open, 1 in-progress, 0 unprocessed');
    expect(text).not.toContain('not-done');
    expect(text).not.toContain('NaN');
  });
});

// `workerAskGuardBlock` is only ever rendered while `isActionable` is still true (onAskGuard in
// core.ts), so its own reason text must name the SAME fields that decision reads — open/active/
// unprocessed — and never blocked/questions/parked, or the block would claim work is outstanding
// for reasons that do not actually gate it (a board can carry a large blocked/parked pool while
// genuinely drained of actionable work; see core.test.ts's onAskGuard "unlocks once every
// remaining task is blocked-by-children or parked on a question").
describe('workerAskGuardBlock reason text tracks only the actionable fields', () => {
  const guideCmd = 'vpx bun packages/guide-cli/src/index.ts';

  it('names open/active/unprocessed, not blocked/questions/parked, as the reason for blocking', () => {
    const text = workerAskGuardBlock({
      guideCmd,
      counts: {
        open: 3,
        active: 1,
        blocked: 2,
        questions: 13,
        feedback: 1,
        parked: 8,
        unprocessed: 0,
      },
    });
    expect(text).toContain('3 open');
    expect(text).toContain('1 in-progress');
    expect(text).toContain('0 unprocessed');
    expect(text).not.toMatch(/\d+ blocked/);
    expect(text).not.toMatch(/\d+ parked/);
  });
});

// ── Prose the SHELL suites grep for, pinned here so a rewording goes red in the fast lane ──
// Measured (jj xwnwmptnsmkr → nlskwnuqxwrs): condensing one sentence of `workerAskGuardBlock`
// left hooks/ask-guard.test.sh red for DAYS, and its failure line read "want block, got block"
// — a lost-behaviour-branch shape — costing two workers a full reader pass over engine.ts. The
// shell suites cannot import TS, so they assert these strings as `grep -qF` literals via their
// own `check()` helper; nothing tied the two ends together. This describe is that tie: it fails
// in the SAME second the prose moves, with a message that says "wording drift" and names the
// shell assertion to update alongside it.
describe('ask-guard block prose keeps the literals the shell suites grep for', () => {
  const guideCmd = 'vpx bun packages/guide-cli/src/index.ts';
  const counts: GuideCounts = { ...done, open: 1, active: 1 };
  const worker = workerAskGuardBlock({ guideCmd, counts });
  const inline = askGuardBlock({ guideCmd, counts });

  /** Fail with the drift named, not with a bare missing-substring diff. */
  const drift = (
    renderer: string,
    phrase: string,
    shellRef: string,
    how: 'greps for in' | 'asserts ABSENT from',
    what: string,
  ) =>
    new Error(
      `WORDING DRIFT (not a behaviour change): ${renderer}() in shared/messages.ts ${what} the ` +
        `literal ${JSON.stringify(phrase)}, which ${shellRef} ${how} that renderer's output ` +
        `with grep -qF. The guard's DECISION is probably still correct — only the prose moved, ` +
        `and the shell suite will name the missing literal without naming this file. Fix BOTH ` +
        `ends: restore the wording here, or reword it and update the assertion at ${shellRef}.`,
    );

  // Derived by reading every `check()` call in hooks/ask-guard.test.sh that inspects a rendered
  // ask-guard block (the 4th argument is want_msg, the 5th is dont_msg) — not guessed.
  const present: Array<[phrase: string, shellRef: string]> = [
    // case 5b: the stale-askmode path is identified by this WORKER-branch-only sentence.
    ['keep workers going', 'hooks/ask-guard.test.sh:166'],
    // case 8: what the block PROMISES must match what the guard does.
    ['does not unlock this guard', 'hooks/ask-guard.test.sh:213'],
    // cases 2 / 7c: the only marker distinguishing the worker block from the inline one.
    ['guide-worker', 'hooks/ask-guard.test.sh:134'],
    ['park it as an embedded question', 'hooks/ask-guard.test.sh:211'],
    // case 8c, via ASK_LAST_RESORT — shared with the inline block.
    ['check whether the codebase already answers it', 'hooks/ask-guard.test.sh:232'],
    ['only the user can make', 'hooks/ask-guard.test.sh:233'],
  ];

  for (const [phrase, shellRef] of present) {
    it(`worker block still says ${JSON.stringify(phrase)} (${shellRef} greps for it)`, () => {
      if (!worker.includes(phrase)) {
        throw drift('workerAskGuardBlock', phrase, shellRef, 'greps for in', 'no longer contains');
      }
    });
  }

  // The negative halves. A dont_msg only means anything while the phrase still EXISTS in the
  // other renderer: if `askGuardBlock`'s sentence is reworded, ask-guard.test.sh:166 keeps
  // passing but has stopped distinguishing the two branches at all — a silent loss of coverage,
  // which is the same class of failure as the drift above and invisible from the shell side.
  const absent: Array<[phrase: string, from: string, text: string, alsoIn: string, other: string]> =
    [
      [
        'Parking does NOT unlock this tool',
        'workerAskGuardBlock',
        worker,
        'askGuardBlock',
        'hooks/ask-guard.test.sh:166',
      ],
      [
        'guide-worker',
        'askGuardBlock',
        inline,
        'workerAskGuardBlock',
        'hooks/ask-guard.test.sh:218',
      ],
    ];

  for (const [phrase, from, text, alsoIn, shellRef] of absent) {
    it(`${from} still omits ${JSON.stringify(phrase)} (${shellRef} asserts its absence)`, () => {
      if (text.includes(phrase)) {
        throw drift(from, phrase, shellRef, 'asserts ABSENT from', 'has grown');
      }
      // …and the phrase must still be present in the renderer it belongs to, or the shell
      // suite's dont_msg has quietly become vacuous.
      const sibling = alsoIn === 'askGuardBlock' ? inline : worker;
      if (!sibling.includes(phrase)) {
        throw drift(
          alsoIn,
          phrase,
          shellRef,
          'greps for in',
          'no longer contains (making that suite’s dont_msg vacuous: it now excludes a phrase nothing emits, so it can never fail) —',
        );
      }
    });
  }
});
