import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { LaneChain, LaneStep, Profile } from '../shared/protocol.ts';
import type { WorkerAssignment } from './harness.ts';
import {
  clearAllSessionLimits,
  chainTrace,
  clearSessionLimit,
  detectSessionLimit,
  GONE_WAIT_MS,
  liftGoneHolds,
  LIMIT_WAIT_FLOOR_MS,
  LIMIT_WAIT_UNKNOWN_MS,
  limitHold,
  limitHolds,
  limitWakeNews,
  limitInLog,
  limitInStdout,
  limitViews,
  limitWaitMs,
  nextSwitchBackOn,
  noteSessionLimit,
  persistSessionLimits,
  pickFor,
  retrySessionLimit,
  RESET_MARGIN_MS,
  sessionLimitAdvice,
  sessionLimitLine,
  switchedOffAt,
  untilInWords,
} from './session-limit.ts';

/**
 * THE SENTENCE THAT COST SIX TASKS A PARKED QUESTION, verbatim from `.guide/harness.log` on
 * 2026-09-21 at 22:24 (see the module header). Every other string here is from the installed
 * Claude CLI (v2.1.275) or is the provider error opencode prints through. The point of this file is
 * that the harness keeps recognising what the CLIs ACTUALLY print.
 */
const MEASURED = "You've hit your session limit · resets 1:20am (Europe/Amsterdam)";

const claude = (name: string, models: string[] = ['claude-opus-5']): Profile => ({
  name,
  backend: 'claude',
  models,
});
const opencode = (name: string, models: string[] = ['gpt-5-codex']): Profile => ({
  name,
  backend: 'opencode',
  models,
});
const asg = (profile: Profile, model = profile.models[0]): WorkerAssignment => ({
  role: 'task',
  profile,
  model,
});

beforeEach(() => {
  clearAllSessionLimits();
});

describe('detectSessionLimit', () => {
  it('reads the measured sentence and quotes the CLI back', () => {
    const limit = detectSessionLimit(`some worker prose\n${MEASURED}\n`);
    expect(limit?.kind).toBe('session');
    expect(limit?.raw).toContain('hit your session limit');
    expect(limit?.resetLabel).toBe('1:20am (Europe/Amsterdam)');
    expect(limit?.resetsAt).toBeTypeOf('number');
  });

  it('reads the other budgets the CLI names, each as its own kind', () => {
    expect(detectSessionLimit("You've hit your weekly limit")?.kind).toBe('weekly');
    expect(detectSessionLimit('Claude usage limit reached')?.kind).toBe('usage');
    expect(detectSessionLimit('5-hour limit reached, resets at 3pm')?.kind).toBe('usage');
    // MEASURED 2026-10-29, a workspace `.guide/harness.log`: the cap line the CLI printed.
    const fiveHour = detectSessionLimit("prose\nYou've hit your 5-hour limit · resets 7pm (Europe/Amsterdam)\n");
    expect(fiveHour?.kind).toBe('session');
    expect(fiveHour?.resetLabel).toBe('7pm (Europe/Amsterdam)');
    expect(detectSessionLimit("the docs say you've hit your 5-hour limit")).toBeUndefined();
  });

  it('reads the API-level error, which is what opencode prints through', () => {
    expect(detectSessionLimit('{"type":"rate_limit_error"}')?.kind).toBe('rate');
    expect(detectSessionLimit('HTTP 429 Too Many Requests')?.kind).toBe('rate');
  });

  it('does NOT fire on a worker discussing limits in the code it is fixing', () => {
    expect(
      detectSessionLimit('Added a rate limiter; the session limit for the API is configurable.'),
    ).toBeUndefined();
    expect(detectSessionLimit('')).toBeUndefined();
  });

  describe('the reset instant', () => {
    it('takes a named wall-clock time in the ACCOUNT zone, not this machine', () => {
      // 2026-09-21T20:24Z is 22:24 in Amsterdam, so 1:20am there is 2h56m away — wherever this runs.
      const now = Date.parse('2026-09-21T20:24:00Z');
      const limit = detectSessionLimit(MEASURED, now);
      expect(limit?.resetsAt).toBe(now + (2 * 60 + 56) * 60_000);
    });

    it('rolls over to tomorrow when the stated hour is already past', () => {
      const now = Date.parse('2026-09-21T20:24:00Z'); // 22:24 Amsterdam
      const limit = detectSessionLimit(
        'resets 9pm (Europe/Amsterdam) · session limit reached',
        now,
      );
      expect(limit?.resetsAt).toBe(now + (22 * 60 + 36) * 60_000); // next 21:00 there
    });

    it('holds a weekly cap until its stated date, not the 15-minute fallback', () => {
      // Verbatim from `.guide/harness.log`, 2026-10-07T18:35Z. 12am Oct 10 Amsterdam (CEST) = 22:00Z Oct 9.
      const weekly = "You've hit your weekly limit · resets Oct 10 at 12am (Europe/Amsterdam)";
      const now = Date.parse('2026-10-07T18:35:01Z');
      const limit = detectSessionLimit(weekly, now);
      expect(limit?.kind).toBe('weekly');
      expect(limit?.resetsAt).toBe(Date.parse('2026-10-09T22:00:00Z'));
      expect(limit?.resetLabel).toBe('Oct 10 at 12am (Europe/Amsterdam)');
      expect(limitWaitMs(limit!, now)).toBe(
        Date.parse('2026-10-09T22:00:00Z') + RESET_MARGIN_MS - now,
      );
      expect(limitWaitMs(limit!, now)).not.toBe(LIMIT_WAIT_UNKNOWN_MS);
    });

    it('reads a dated reset across a DST switch and a year end', () => {
      // 1:30pm Nov 2 Amsterdam is CET (+1), though the cap is read in CEST.
      const autumn = detectSessionLimit(
        "You've hit your weekly limit · resets Nov 2, 1:30pm (Europe/Amsterdam)",
        Date.parse('2026-10-20T10:00:00Z'),
      );
      expect(autumn?.resetsAt).toBe(Date.parse('2026-11-02T12:30:00Z'));
      const newYear = detectSessionLimit(
        "You've hit your weekly limit · resets Jan 2 at 9am (Europe/Amsterdam)",
        Date.parse('2026-12-30T10:00:00Z'),
      );
      expect(newYear?.resetsAt).toBe(Date.parse('2027-01-02T08:00:00Z'));
    });

    it('takes an epoch from the API error, in seconds or ms', () => {
      const secs = detectSessionLimit('rate_limit_error resets_at: 1790000000');
      expect(secs?.resetsAt).toBe(1_790_000_000_000);
      const ms = detectSessionLimit('rate_limit_error "resets_at":"1790000000000"');
      expect(ms?.resetsAt).toBe(1_790_000_000_000);
    });

    it('takes a relative reset as stated', () => {
      const now = 1_700_000_000_000;
      expect(detectSessionLimit('usage limit reached, resets in 42 minutes', now)?.resetsAt).toBe(
        now + 42 * 60_000,
      );
    });

    it('keeps a vague reset as words with no instant invented for it', () => {
      const limit = detectSessionLimit("You've hit your monthly limit · resets next month");
      expect(limit?.resetsAt).toBeUndefined();
      expect(limit?.resetLabel).toBe('next month');
    });

    it('falls back to local time for a zone the runtime does not know', () => {
      const limit = detectSessionLimit('session limit reached, resets at 3pm (Mars/Olympus)');
      expect(limit?.resetsAt).toBeTypeOf('number');
    });
  });
});

/** The window the user was shown on 2026-10-01: a task's own text, cut mid-word by `quoteAround`. */
const GARBLED_WINDOW =
  'y that only quotes a limit phrase like `Rate limit exceeded` no longer holds the account or model in `noteLimit`, while a real limit signal still does. - **Test coverage:** a test covers both the quot';

describe('a limit phrase in a code span is quoted, not said', () => {
  it('the garbled task text from the report raises no cap', () => {
    expect(detectSessionLimit(GARBLED_WINDOW)).toBeUndefined();
    expect(limitInStdout(GARBLED_WINDOW, { backend: 'claude', code: 1 })).toBeUndefined();
    expect(limitInLog(GARBLED_WINDOW)).toBeUndefined();
  });

  it('a real cap still reads, whatever is backticked around it', () => {
    expect(detectSessionLimit('AI_APICallError: Rate limit exceeded. Please try again later.')?.kind).toBe(
      'rate',
    );
    expect(detectSessionLimit(`ran \`npm test\`\n${MEASURED}`)?.kind).toBe('session');
  });

  /** As `noteLimit` in `startMcpHub` (index.ts) does: read the text, hold only on a cap. */
  it('the garbled text holds nothing; a real cap holds the account and model', () => {
    clearAllSessionLimits();
    const noteLimit = (profile: string, model: string, text: string) => {
      const limit = detectSessionLimit(text);
      return limit ? noteSessionLimit({ profile, model, limit }).until : undefined;
    };
    expect(noteLimit('claude:personal', 'claude-sonnet-5', GARBLED_WINDOW)).toBeUndefined();
    expect(limitHold('claude:personal', 'claude-sonnet-5')).toBeUndefined();
    expect(noteLimit('claude:personal', 'claude-sonnet-5', 'AI_APICallError: Rate limit exceeded')).toBeDefined();
    expect(limitHold('claude:personal', 'claude-sonnet-5')).toBeDefined();
    clearAllSessionLimits();
  });
});

describe('a cap sentence quoted inside echoed brief text is not said', () => {
  // The triage brief opencode echoed on 2026-10-08/10 (a workspace `.guide/harness.log`):
  // an attachment whose description quotes the weekly cap, indented under its `att:` line.
  const WEEKLY = "You've hit your weekly limit · resets Oct 10 at 12am (Europe/Amsterdam)";
  const ECHOED = [
    'Attachments (1) — DESCRIPTION FIRST: re-open the file only when the description',
    '  does not answer what you need (that is the point of storing it).',
    '  att:b1h7  clipboard-1.png (image/png, 24 KB)',
    `    ${WEEKLY}`,
    '    described — do NOT open or Read file; work from description above.',
    'Linked tasks so far:',
  ].join('\n');
  const now = Date.parse('2026-10-08T08:22:46Z');

  it('raises no cap, from stderr or stdout', () => {
    expect(detectSessionLimit(ECHOED, now)).toBeUndefined();
    expect(limitInLog(ECHOED, now)).toBeUndefined();
    expect(limitInLog(`level=INFO message=prompt\n${ECHOED}`, now)).toBeUndefined();
    expect(limitInStdout(ECHOED, { backend: 'opencode', code: 0 }, now)).toBeUndefined();
  });

  it('raises no cap when prose quotes the sentence mid-line', () => {
    expect(detectSessionLimit(`the CLI said ${WEEKLY} on that run`, now)).toBeUndefined();
  });

  it('the genuine sentence on its own line still holds until its date', () => {
    expect(detectSessionLimit(`${ECHOED}\n${WEEKLY}`, now)?.resetsAt).toBe(
      Date.parse('2026-10-09T22:00:00Z'),
    );
    expect(limitInLog(WEEKLY, now)?.kind).toBe('weekly');
  });
});

describe('limitInStdout', () => {
  // The answer that held `claude:work` / `claude-sonnet-5-5` on 2026-09-30, quoted raw.
  const ANSWER =
    'Fixed the lane freeze.\n\nThe case was a harness-spawned `opencode run` that hits `Rate limit exceeded` and then goes silent.';

  it('reads no cap in a claude answer that quotes one, on a clean exit', () => {
    expect(limitInStdout(ANSWER, { backend: 'claude', code: 0 })).toBeUndefined();
  });

  it('still reads the claude CLI cap sentence, which is the whole output', () => {
    expect(limitInStdout(`${MEASURED}\n`, { backend: 'claude', code: 0 })?.kind).toBe('session');
    expect(limitInStdout(`some prose\n${MEASURED}`, { backend: 'claude', code: 1 })?.kind).toBe(
      'session',
    );
  });

  // THE "LAUNCHER EXITS CODE 1 AFTER ~2s" REPORT WAS THIS. MEASURED 2026-10-29 16:20:41 and
  // 16:20:52 (`.guide/harness.log.1`): two task runs on 6efkid76v1kc2qcnh3r9 exited 1 within
  // seconds, no `guide step` call, stderr holding only claude's settings warning — and every claude
  // call that minute answered `You've hit your 5-hour limit`. Not a launcher fault and not
  // opencode's server error: the account was capped, and the 5-hour form was not read as a cap, so
  // the runs went to the judge as "exited with code 1" and the task was parked.
  it('reads a capped claude worker that exits code 1 with the 5-hour sentence as its output', () => {
    const limit = limitInStdout("You've hit your 5-hour limit · resets 7pm (Europe/Amsterdam)\n", {
      backend: 'claude',
      code: 1,
    });
    expect(limit?.kind).toBe('session');
    expect(limit?.resetLabel).toBe('7pm (Europe/Amsterdam)');
  });

  it('still reads opencode output whole', () => {
    expect(
      limitInStdout('starting\nAI_APICallError: Rate limit exceeded', { backend: 'opencode', code: 0 })
        ?.kind,
    ).toBe('rate');
    expect(
      limitInStdout('starting\nAI_APICallError: Rate limit exceeded', { backend: 'opencode', code: 1 })
        ?.kind,
    ).toBe('rate');
  });

  it("never reads Claude's own cap sentence as an opencode model's cap", () => {
    const quoted = "You've hit your weekly limit · resets Oct 30 at 11pm (Europe/Amsterdam)";
    expect(limitInStdout(`done\n${quoted}\n`, { backend: 'opencode', code: 0 })).toBeUndefined();
    expect(limitInStdout(`${quoted}`, { backend: 'opencode', code: 1 })).toBeUndefined();
    expect(
      limitInLog(`timestamp=2026-10-26T14:31:15Z level=ERROR msg=${quoted}`, undefined, 'opencode'),
    ).toBeUndefined();
    expect(limitInStdout(quoted, { backend: 'claude', code: 1 })?.kind).toBe('weekly');
  });
});

describe('limitWaitMs', () => {
  const now = 1_700_000_000_000;

  it('waits to the stated instant plus the margin', () => {
    expect(limitWaitMs({ kind: 'session', raw: '', resetsAt: now + 600_000 }, now)).toBe(
      600_000 + RESET_MARGIN_MS,
    );
  });

  it('never waits less than the floor, even for a reset already behind us', () => {
    expect(limitWaitMs({ kind: 'session', raw: '', resetsAt: now - 60_000 }, now)).toBe(
      LIMIT_WAIT_FLOOR_MS,
    );
  });

  // User ruling, 2026-09-26: a capped model is not attempted until it is back. The 2h clamp re-asked
  // a stated reset every two hours, and every re-ask was a worker spawned into the same wall.
  it('waits to a far reset as stated, rather than re-asking before it', () => {
    expect(limitWaitMs({ kind: 'monthly', raw: '', resetsAt: now + 19 * 864e5 }, now)).toBe(
      19 * 864e5 + RESET_MARGIN_MS,
    );
  });

  it('uses the unknown interval when the cap named no time', () => {
    expect(limitWaitMs({ kind: 'usage', raw: '' }, now)).toBe(LIMIT_WAIT_UNKNOWN_MS);
  });
});

describe('the holds', () => {
  const now = 1_700_000_000_000;

  // MEASURED 2026-09-26: the gateway timed OC (opencode/big-pickle) to 14:51; a later run read the
  // same cap with no time in it and the hold dropped to 15 minutes.
  it('is not shortened by a reading that names no reset', () => {
    clearAllSessionLimits();
    noteSessionLimit({
      profile: 'OC',
      model: 'opencode/big-pickle',
      limit: { kind: 'rate', raw: 'Rate limit exceeded', resetsAt: now + 2 * 3_600_000 },
      now,
    });
    const hold = noteSessionLimit({
      profile: 'OC',
      model: 'opencode/big-pickle',
      limit: { kind: 'rate', raw: 'Rate limit exceeded' },
      now: now + 60_000,
    });
    expect(hold.until).toBe(now + 2 * 3_600_000 + RESET_MARGIN_MS);
  });

  it('takes a newer stated reset, earlier or later', () => {
    clearAllSessionLimits();
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-opus-5',
      limit: { kind: 'session', raw: 'x', resetsAt: now + 3_600_000 },
      now,
    });
    const hold = noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-opus-5',
      limit: { kind: 'session', raw: 'x', resetsAt: now + 1_800_000 },
      now,
    });
    expect(hold.until).toBe(now + 1_800_000 + RESET_MARGIN_MS);
  });
  const limit = { kind: 'session' as const, raw: MEASURED, resetsAt: now + 600_000 };

  it('holds the ACCOUNT, so any lane asking gets the same answer', () => {
    noteSessionLimit({ profile: 'claude:work', model: 'claude-opus-5', limit, now });
    expect(limitHold('claude:work', 'claude-opus-5', now)?.until).toBe(
      now + 600_000 + RESET_MARGIN_MS,
    );
    expect(limitHold('claude:personal', 'claude-opus-5', now)).toBeUndefined();
  });

  it('re-dates rather than stacking, and keeps the first sighting', () => {
    noteSessionLimit({ profile: 'p', limit, now });
    const again = noteSessionLimit({
      profile: 'p',
      limit: { ...limit, resetsAt: now + 1_200_000 },
      now: now + 30_000,
    });
    expect(again.since).toBe(now);
    // The reset instant is absolute, so a re-reading holds to the NEW instant, not 30s past it.
    expect(again.until).toBe(now + 1_200_000 + RESET_MARGIN_MS);
    expect(limitHolds(now + 30_000)).toHaveLength(1);
  });

  it('drops an elapsed hold as it is read — expired and never held are one answer', () => {
    noteSessionLimit({ profile: 'p', limit, now });
    expect(limitHold('p', undefined, now + 3_600_000)).toBeUndefined();
    expect(limitHolds(now + 3_600_000)).toHaveLength(0);
  });

  it('lists holds soonest first, and lets a run that got through clear one', () => {
    noteSessionLimit({ profile: 'late', limit: { ...limit, resetsAt: now + 3_600_000 }, now });
    noteSessionLimit({ profile: 'soon', limit, now });
    expect(limitHolds(now).map(h => h.profile)).toEqual(['soon', 'late']);
    clearSessionLimit('soon');
    expect(limitHolds(now).map(h => h.profile)).toEqual(['late']);
  });

  it('survives a window reload with the same reset time, and drops what ran out meanwhile', () => {
    const kept = new Map<string, unknown>();
    const store = {
      get: <T>(key: string) => structuredClone(kept.get(key)) as T | undefined,
      update: async (key: string, value: unknown) => void kept.set(key, value),
    };
    persistSessionLimits(store, now);
    const held = noteSessionLimit({ profile: 'p', model: 'claude-opus-5', limit, now });
    noteSessionLimit({ profile: 'gone', limit: { ...limit, resetsAt: now + 60_000 }, now });
    // A reload is a fresh host: the live holds are empty and the stored list is all there is.
    persistSessionLimits(store, now + 300_000);
    expect(limitHold('p', 'claude-opus-5', now + 300_000)).toEqual(held);
    expect(limitHolds(now + 300_000).map(h => h.profile)).toEqual(['p']);
  });

  it('keeps the feed quiet on rechecks, and posts one line when a real reset brings an account back', () => {
    // User report, 2026-10-13: three accounts capped with no stated reset, two of them ~10s apart.
    const unknown = { kind: 'session' as const, raw: "You've hit your limit" };
    noteSessionLimit({ profile: 'a', limit: unknown, now });
    noteSessionLimit({ profile: 'b', limit: unknown, now: now + 10_000 });
    noteSessionLimit({ profile: 'c', limit: unknown, now });
    noteSessionLimit({ profile: 'r', limit, now });
    // Two wakes in a row at the recheck instants: the lanes look again, the feed gains nothing.
    let t = now + LIMIT_WAIT_UNKNOWN_MS + 1_000;
    let armed = limitHolds(t - 2_000);
    expect(limitWakeNews(armed, limitHolds(t))).toBeUndefined();
    noteSessionLimit({ profile: 'a', limit: unknown, now: t });
    noteSessionLimit({ profile: 'c', limit: unknown, now: t });
    t += 10_000;
    armed = limitHolds(t - 2_000);
    expect(limitWakeNews(armed, limitHolds(t))).toBeUndefined();
    noteSessionLimit({ profile: 'b', limit: unknown, now: t });
    // `r`'s stated reset passes: one line, naming it, with the count the board shows then.
    t = now + 600_000 + RESET_MARGIN_MS + 1_000;
    clearAllSessionLimits();
    noteSessionLimit({ profile: 'a', limit: unknown, now });
    noteSessionLimit({ profile: 'b', limit: unknown, now });
    noteSessionLimit({ profile: 'r', limit, now });
    armed = limitHolds(t - 2_000);
    const still = limitHolds(t);
    expect(still).toHaveLength(2);
    expect(limitWakeNews(armed, still)).toBe(
      'the session limit on r has reset — the lanes are looking again; 2 accounts are still capped',
    );
  });
});

/**
 * THE WALK IS A LIST NOW — user ruling, 2026-09-24: "each lane should have its own set of
 * profile/model fallbacks … Then we don't need complex fallback editor." Step 0 is what the lane
 * wants to run and every step below it is what it falls to, in the order the user put them in, so
 * each case here is a chain read top to bottom rather than a graph resolved by lookup.
 */
describe('pickFor', () => {
  const now = 1_700_000_000_000;
  const work = claude('claude:work');
  const personal = claude('claude:personal', ['claude-sonnet-5']);
  const oc = opencode('opencode');
  const profiles = [work, personal, oc];
  const limit = { kind: 'session' as const, raw: MEASURED, resetsAt: now + 600_000 };
  const head: LaneStep = { profile: 'claude:work', model: 'claude-opus-5' };
  const toPersonal: LaneStep = { profile: 'claude:personal', model: 'claude-sonnet-5' };
  const toOc: LaneStep = { profile: 'opencode', model: 'gpt-5-codex' };
  const pick = (steps: LaneStep[], disabledProfiles: string[] = []) =>
    pickFor({
      role: 'task',
      steps,
      profiles,
      disabledProfiles,
      now,
    });

  it('returns the first step untouched when nothing is capped, and says nothing', () => {
    const choice = pick([head, toPersonal]);
    expect(choice.assignment?.profile.name).toBe('claude:work');
    expect(choice.assignment?.model).toBe('claude-opus-5');
    expect(choice.hold).toBeUndefined();
    expect(choice.reason).toBeUndefined();
  });

  /** A lane with no chain runs nothing and says nothing — there is no obstacle to announce. */
  it('says nothing at all about a lane with no steps', () => {
    expect(pick([])).toEqual({});
  });

  it('runs the next permitted step and announces it', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pick([head, toPersonal]);
    expect(choice.assignment?.profile.name).toBe('claude:personal');
    expect(choice.assignment?.model).toBe('claude-sonnet-5');
    expect(choice.fellBackFrom).toBe('claude:work');
    expect(choice.reason).toContain('running claude:personal');
  });

  /** The order IS the answer: the same two accounts the other way round run the other one. */
  it('takes the steps in the order they are listed, not by any rule of its own', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    expect(pick([head, toOc, toPersonal]).assignment?.profile.name).toBe('opencode');
    expect(pick([head, toPersonal, toOc]).assignment?.profile.name).toBe('claude:personal');
  });

  it('waits, naming the lane with nothing below, when the capped step is the only one', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pick([head]);
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('the task lane has no step below');
  });

  /**
   * SUPERSEDES the 2026-09-21 two-sided consent, by the user's 2026-09-22 ruling: "we don't care
   * which profile it switches to […] we don't need a confirmation, as we sort of give it when we
   * set up the fallbacks." Writing the step is the whole permission.
   */
  it('needs no second permission — the step alone runs the stand-in', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    expect(pick([head, toPersonal]).assignment?.profile.name).toBe('claude:personal');
  });

  /** "we need to be able to switch off the whole profile […] then it is just skipped to a further
   *  fallback" — a disabled profile does not STOP the chain, the walk steps over it. */
  it('steps over a switched-off profile and keeps walking the chain', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pick([head, toPersonal, toOc], ['claude:personal']);
    expect(choice.assignment?.profile.name).toBe('opencode');
  });

  /** The second off switch, the per-row one: the step stays in the chain, in its place, and the
   *  lane steps over it — user ruling, 2026-09-24: "we can disable profiles or these rows
   *  individually, just causing them to fallback rather than disappear." */
  it('steps over a row the user switched off, leaving the rest of the order alone', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pick([head, { ...toPersonal, off: true }, toOc]);
    expect(choice.assignment?.profile.name).toBe('opencode');
  });

  it('runs nothing when the lane switched its own first step off and has nothing below', () => {
    const choice = pick([{ ...head, off: true }]);
    expect(choice.why).toBe('switchedOff');
    expect(choice.assignment).toBeUndefined();
  });

  it('names a first step pointing at an account that is no longer in use', () => {
    const choice = pick([{ profile: 'gone', model: 'claude-opus-5' }, toPersonal]);
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('not an account in use');
  });

  it('steps over a later step pointing at an account that is no longer in use', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pick([head, { profile: 'gone', model: 'x' }, toPersonal]);
    expect(choice.assignment?.profile.name).toBe('claude:personal');
  });

  it('follows the chain past a step that is itself capped', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    noteSessionLimit({ profile: 'claude:personal', limit, now });
    const choice = pick([head, toPersonal, toOc]);
    expect(choice.assignment?.profile.name).toBe('opencode');
    expect(choice.assignment?.model).toBe('gpt-5-codex');
  });

  it('waits when every step in the chain is capped', () => {
    for (const p of ['claude:work', 'claude:personal', 'opencode'])
      noteSessionLimit({ profile: p, limit, now });
    const choice = pick([head, toPersonal, toOc]);
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('capped as well');
  });

  /**
   * THE PROMOTION — user ruling, 2026-09-24: the pair must register the delay until it is back, and
   * the lane switches through the SMALLEST wait first. A chain of two capped accounts says exactly
   * when it comes home: `resumeAt` is the earliest instant ANY of them lifts, `resumeTo` the pair to
   * step to then. The global re-pick is one timer across all holds (`scheduleLimitWake`); these
   * tests pin the facts that timer and the board paint from.
   */
  it('schedules the home-coming through the smallest wait first (work 1245s, personal 123s)', () => {
    noteSessionLimit({
      profile: 'claude:work',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 1_245_000 },
      now,
    });
    noteSessionLimit({
      profile: 'claude:personal',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 123_000 },
      now,
    });
    const choice = (at: number) =>
      pickFor({
        role: 'task',
        steps: [head, toPersonal, toOc],
        profiles,
        now: at,
      });

    // Right now only opencode can serve, and the FIRST home is personal (123s + margin), not work.
    const now_ = choice(now);
    expect(now_.assignment?.profile.name).toBe('opencode');
    expect(now_.resumeAt).toBe(now + 123_000 + RESET_MARGIN_MS);
    expect(now_.resumeTo).toEqual({ profile: 'claude:personal', model: 'claude-sonnet-5' });

    // When personal lifts, the lane hops to it even though work is still held — and the clock moves
    // to work's reset.
    const then = choice(now + 123_000 + RESET_MARGIN_MS + 1);
    expect(then.assignment?.profile.name).toBe('claude:personal');
    expect(then.resumeAt).toBe(now + 1_245_000 + RESET_MARGIN_MS);
    expect(then.resumeTo).toEqual({ profile: 'claude:work', model: 'claude-opus-5' });

    // At work's reset the first step is fine again, and there is no schedule left to talk about.
    const home = choice(now + 1_245_000 + RESET_MARGIN_MS + 1);
    expect(home.assignment?.profile.name).toBe('claude:work');
    expect(home.why).toBeUndefined();
    expect(home.resumeAt).toBeUndefined();
  });

  /** The first step itself is the smallest wait: work's own 90s beats personal's longer hold, so
   *  the schedule names work — which is the lane the whole chain is trying to get back to anyway. */
  it('names the first step when its own cap lifts first (work 90s, personal 600s)', () => {
    noteSessionLimit({
      profile: 'claude:work',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 90_000 },
      now,
    });
    noteSessionLimit({
      profile: 'claude:personal',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 600_000 },
      now,
    });
    const now_ = pick([head, toPersonal, toOc]);
    expect(now_.assignment?.profile.name).toBe('opencode');
    expect(now_.resumeAt).toBe(now + 90_000 + RESET_MARGIN_MS);
    expect(now_.resumeTo).toEqual({ profile: 'claude:work', model: 'claude-opus-5' });

    const home = pickFor({
      role: 'task',
      steps: [head, toPersonal, toOc],
      profiles,
      now: now + 90_000 + RESET_MARGIN_MS + 1,
    });
    expect(home.assignment?.profile.name).toBe('claude:work');
    expect(home.why).toBeUndefined();
  });

  /** A refusal still carries its own reset as the schedule — the first step's hold is a cap, and
   *  its until is the one place the lane can wait out the chain honestly. */
  it('carries the first step’s reset when it is the whole chain', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pick([head]);
    expect(choice.assignment).toBeUndefined();
    expect(choice.resumeAt).toBe(now + 600_000 + RESET_MARGIN_MS);
    expect(choice.resumeTo).toEqual({ profile: 'claude:work', model: 'claude-opus-5' });
  });

  /** A blind-model (non-cap) move has no clock — nothing on the chain lifts, so nothing may be
   *  planned. */
  it('has no schedule when the move was not a cap', () => {
    const choice = pickFor({
      role: 'task',
      steps: [toOc],
      profiles,
      need: 'vision',
      capable: () => false,
      now,
    });
    expect(choice.assignment).toBeUndefined();
    expect(choice.resumeAt).toBeUndefined();
  });

  /** User ruling, 2026-09-22: "Fable has a limit that Opus doesn't have." A cap on one model must
   *  leave the other models on that account running. */
  it('holds only the model that hit the cap, not the whole account', () => {
    noteSessionLimit({ profile: 'claude:work', model: 'claude-fable-5', limit, now });
    expect(pick([head]).assignment?.profile.name).toBe('claude:work');
    noteSessionLimit({ profile: 'claude:work', model: 'claude-opus-5', limit, now });
    expect(pick([head]).assignment).toBeUndefined();
  });

  it('holds every model when the cap named none', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    expect(pick([head]).assignment).toBeUndefined();
  });

  /**
   * THE CASE THIS WHOLE CHANGE IS FOR. `opencode/big-pickle` cannot read images and
   * `opencode-go/kimi-k3` on the SAME account can — a step the old graph refused as a loop, because
   * `seen` was keyed by profile rather than by profile+model. A list has no such question to ask.
   */
  it('falls back to a sighted model on the same account when the work needs eyes', () => {
    const blind = 'opencode/big-pickle';
    const sighted = 'opencode-go/kimi-k3';
    const eyes = opencode('opencode', [blind, sighted]);
    const choice = pickFor({
      role: 'task',
      steps: [
        { profile: 'opencode', model: blind },
        { profile: 'opencode', model: sighted },
      ],
      profiles: [work, personal, eyes],
      need: 'vision',
      capable: (_p, m) => m === sighted,
      now,
    });
    expect(choice.why).toBe('capability');
    expect(choice.assignment?.profile.name).toBe('opencode');
    expect(choice.assignment?.model).toBe(sighted);
    expect(choice.reason).toContain('cannot read images');
  });

  it('says nothing at all when the first step can already see', () => {
    const choice = pickFor({
      role: 'task',
      steps: [toOc],
      profiles,
      need: 'vision',
      capable: () => true,
      now,
    });
    expect(choice.why).toBeUndefined();
    expect(choice.assignment?.profile.name).toBe('opencode');
    expect(choice.reason).toBeUndefined();
  });

  it('walks past a blind step to the first one that can see', () => {
    const eyes = opencode('opencode', ['opencode/big-pickle', 'blind-2', 'sees']);
    const choice = pickFor({
      role: 'task',
      steps: [
        { profile: 'opencode', model: 'opencode/big-pickle' },
        { profile: 'opencode', model: 'blind-2' },
        { profile: 'opencode', model: 'sees' },
      ],
      profiles: [work, personal, eyes],
      need: 'vision',
      capable: (_p, m) => m === 'sees',
      now,
    });
    expect(choice.assignment?.model).toBe('sees');
  });

  /** "If only non-capable models are set up, give a warning" — the sentence the panel prints. */
  it('names the gap when nothing in the chain can see', () => {
    const eyes = opencode('opencode', ['opencode/big-pickle']);
    const choice = pickFor({
      role: 'task',
      steps: [{ profile: 'opencode', model: 'opencode/big-pickle' }],
      profiles: [work, personal, eyes],
      need: 'vision',
      capable: () => false,
      now,
    });
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('cannot read images');
    expect(choice.reason).toContain('no step below');
  });

  /**
   * BOTH OBSTACLES IN ONE WALK, which is the thing the two reasons being one mechanism is FOR: the
   * first step is out of tokens, the second can see but is capped too, the third is free but blind,
   * the fourth is switched off, and only the fifth has both. Each earlier test moves a chain for one
   * reason at a time; a walk that mixed them could skip for the wrong one and still look green in
   * all of them.
   */
  it('advances past every step that is capped, blind or off, to the first with sight and tokens', () => {
    const chain = opencode('opencode', ['bound', 'capped', 'blind', 'both']);
    noteSessionLimit({ profile: 'opencode', model: 'bound', limit, now });
    noteSessionLimit({ profile: 'opencode', model: 'capped', limit, now });
    const off = opencode('opencode-off', ['off-model']);
    const choice = pickFor({
      role: 'task',
      steps: [
        { profile: 'opencode', model: 'bound' },
        { profile: 'opencode', model: 'capped' },
        { profile: 'opencode', model: 'blind' },
        { profile: 'opencode-off', model: 'off-model' },
        { profile: 'opencode', model: 'both' },
      ],
      profiles: [chain, off],
      disabledProfiles: ['opencode-off'],
      need: 'vision',
      capable: (_p, m) => m !== 'blind',
      now,
    });
    expect(choice.assignment?.model).toBe('both');
    // The cap on the FIRST step is what set it off, so that is what the sentence leads with.
    expect(choice.why).toBe('cap');
    expect(choice.hold?.model).toBe('bound');
  });

  /** The mirror: the first step can see but is capped, and the only free step is blind. Nothing
   *  runs — a stand-in that cannot do the work is not a stand-in. */
  it('refuses a free but blind step when the work needs eyes', () => {
    const chain = opencode('opencode', ['bound', 'blind']);
    noteSessionLimit({ profile: 'opencode', model: 'bound', limit, now });
    const choice = pickFor({
      role: 'task',
      steps: [
        { profile: 'opencode', model: 'bound' },
        { profile: 'opencode', model: 'blind' },
      ],
      profiles: [chain],
      need: 'vision',
      capable: (_p, m) => m !== 'blind',
      now,
    });
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('cannot read images either');
  });

  /** A profile the user switched off is a third reason the FIRST step cannot serve, and it has to
   *  say so: `why` is what the host branches on to announce the move (`runnableFor`). */
  it('marks the move when the first step’s profile is switched off', () => {
    const choice = pick([head, toPersonal], ['claude:work']);
    // USER RULING, 2026-09-24: "i should be able to select disabled profile. It will just cause
    // fallbacks." The switch is its OWN reason, not a capability verdict — the account can run
    // perfectly well, the user simply said not to right now, and the sentence has to read that way
    // or the row advises fixing a model that was never the problem.
    expect(choice.why).toBe('switchedOff');
    expect(choice.assignment?.profile.name).toBe('claude:personal');
    expect(choice.hold).toBeUndefined();
    expect(choice.reason).toContain('is switched off on the Profiles tab');
    expect(choice.reason).not.toContain('cannot');
  });

  it('tells a lane whose only step is switched off what to do about it', () => {
    const choice = pick([head], ['claude:work']);
    expect(choice.assignment).toBeUndefined();
    expect(choice.why).toBe('switchedOff');
    expect(choice.reason).toContain('switch it back on');
    expect(choice.reason).toContain("add a step below it in the task lane's chain");
  });

  it('leads with the cap when a switched-off account is ALSO capped', () => {
    // The clock is the fact the user did not choose and cannot undo by flipping the switch back.
    noteSessionLimit({ profile: 'claude:work', limit, now });
    expect(pick([head, toPersonal], ['claude:work']).why).toBe('cap');
  });

  it('carries the step’s effort over to the stand-in', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pick([head, { ...toPersonal, effort: 'high' }]);
    expect(choice.assignment?.effort).toBe('high');
  });

  /** THE DEAD SPAWN IS AN ACCOUNT FACT, discovered where no probe can see it (measured 2026-09-23:
   *  the judge exited 1 with an API error — nothing on stdout, a "ref" on stderr). `broken` steps a
   *  pair the walk would otherwise hand straight back, so the next step is consulted — this is how
   *  the judge's runtime fallback works. */
  it('moves a first step that was asked and refused to run, saying which and why', () => {
    const choice = pickFor({
      role: 'task',
      steps: [head, toPersonal],
      profiles,
      now,
      broken: p => p.name === 'claude:work',
    });
    expect(choice.why).toBe('runFailed');
    expect(choice.assignment?.profile.name).toBe('claude:personal');
    expect(choice.fellBackFrom).toBe('claude:work');
    expect(choice.reason).toContain('could not be run');
    expect(choice.reason).toContain('running claude:personal');
  });

  it('names the dead account rather than blaming the work when nothing stands in', () => {
    const choice = pickFor({
      role: 'task',
      steps: [head],
      profiles,
      now,
      broken: p => p.name === 'claude:work',
    });
    expect(choice.why).toBe('runFailed');
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('could not be run');
    expect(choice.reason).toContain('no step below');
  });

  it('walks past a stand-in that itself could not be run', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pickFor({
      role: 'task',
      steps: [head, toPersonal, toOc],
      profiles,
      now,
      broken: p => p.name === 'claude:personal',
    });
    expect(choice.assignment?.profile.name).toBe('opencode');
    expect(choice.assignment?.model).toBe('gpt-5-codex');
  });

  it('ends with the dead step named when every step could not run', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const choice = pickFor({
      role: 'task',
      steps: [head, toPersonal, toOc],
      profiles,
      now,
      broken: p => p.name === 'claude:personal' || p.name === 'opencode',
    });
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('could not be run');
  });
});

describe('limitViews', () => {
  const now = 1_700_000_000_000;
  const work = claude('claude:work');
  const personal = claude('claude:personal', ['claude-sonnet-5']);
  const taskChain = (...steps: LaneStep[]): LaneChain[] => [{ role: 'task', steps }];
  const head: LaneStep = { profile: 'claude:work', model: 'claude-opus-5' };
  const toPersonal: LaneStep = { profile: 'claude:personal', model: 'claude-sonnet-5' };
  const toOc: LaneStep = { profile: 'opencode', model: 'gpt-5-codex' };

  it('names every lane the cap stops, and what runs instead', () => {
    noteSessionLimit({
      profile: 'claude:work',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 600_000, resetLabel: '1:20am' },
      now,
    });
    const [view] = limitViews({
      assignments: { task: asg(work), triage: asg(work), validate: asg(personal) },
      profiles: [work, personal],
      chains: taskChain(head, toPersonal),
      now,
    });
    expect(view.lanes.sort()).toEqual(['task', 'triage']);
    expect(view.kind).toBe('session');
    // One clock, the hold's: the CLI's phrase is not a second answer to "when is it back".
    expect(view).not.toHaveProperty('resetLabel');
    expect(view.until).toBe(now + 600_000 + RESET_MARGIN_MS);
    expect(view.fallbackTo).toBe('claude:personal (claude-sonnet-5)');
    expect(view.fallbackBlocked).toBeUndefined();
  });

  it('re-reads the chain every frame, so a hold with nothing below it says why', () => {
    noteSessionLimit({ profile: 'claude:work', limit: { kind: 'usage', raw: 'x' }, now });
    const [view] = limitViews({
      assignments: { task: asg(work) },
      profiles: [work, personal],
      chains: taskChain(head),
      now,
    });
    expect(view.fallbackTo).toBeUndefined();
    expect(view.fallbackBlocked).toContain('no step below');
  });

  /** The promotion lands on the capped account's card, pointed at the step that lifts FIRST — work
   *  capped for 1245s while personal lifts in 123s, so the work card says "then personal in 2m". */
  it('paints the first cap to lift when the chain is capped deeper than its first step', () => {
    noteSessionLimit({
      profile: 'claude:work',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 1_245_000 },
      now,
    });
    noteSessionLimit({
      profile: 'claude:personal',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 123_000 },
      now,
    });
    const oc = opencode('opencode');
    const views = limitViews({
      assignments: { task: asg(work) },
      profiles: [work, personal, oc],
      chains: taskChain(head, toPersonal, toOc),
      now,
    });
    // Personal's cap lifts first, so its card (sorted first) is a plain hold; the WORK card carries
    // the promotion to it.
    const workView = views.find(v => v.profile === 'claude:work')!;
    const personalView = views.find(v => v.profile === 'claude:personal')!;
    expect(workView.fallbackTo).toBe('opencode (gpt-5-codex)');
    expect(workView.resumeAt).toBe(now + 123_000 + RESET_MARGIN_MS);
    expect(workView.nextUp).toBe('claude:personal (claude-sonnet-5)');
    // The personal card is a mere hold with no lane of its own — the promotion is a fact about the
    // work card, not something two cards both shout.
    expect(personalView.resumeAt).toBeUndefined();
    expect(personalView.nextUp).toBeUndefined();
  });

  /** When the capped account's own reset is the smallest wait, its countdown already says the whole
   *  story — no "then …" line is invented on top of it. */
  it('paints no promotion when the capped account lifts before any step below it', () => {
    noteSessionLimit({ profile: 'claude:work', limit: { kind: 'usage', raw: 'x' }, now });
    const [view] = limitViews({
      assignments: { task: asg(work) },
      profiles: [work, personal],
      chains: taskChain(head, toPersonal),
      now,
    });
    expect(view.fallbackTo).toBe('claude:personal (claude-sonnet-5)');
    expect(view.nextUp).toBeUndefined();
  });

  /**
   * MEASURED 2026-09-24, 21:43 (`.guide/harness.log`): `claude:personal` hit its session limit, the
   * task lane stepped to the row below and RAN it — "falling back to OC (opencode/big-pickle), as
   * configured" — and the board's card for that same cap read "no lane is bound to it · no fallback
   * configured for it — add one in the Profiles tab". The fallback doing its job is what removed the
   * capped account from every assignment, and the view read assignments only.
   */
  it('finds the stand-in from the chain when the lane has moved off the capped account', () => {
    noteSessionLimit({ profile: 'claude:personal', limit: { kind: 'session', raw: MEASURED }, now });
    const oc = opencode('opencode');
    const [view] = limitViews({
      // What the lane is running NOW: the stand-in, not the capped account.
      assignments: { task: { ...asg(oc), model: 'gpt-5-codex' } },
      profiles: [work, personal, oc],
      chains: taskChain(toPersonal, toOc),
      now,
    });
    expect(view.fallbackTo).toBe('opencode (gpt-5-codex)');
    expect(view.fallbackBlocked).toBeUndefined();
    expect(view.lanes).toEqual(['task']);
    // ...and that lane is NOT held up: it is working, on the row below. The two lists differ, which
    // is the only thing that keeps the row from saying "waiting on it" about a working lane.
    expect(view.stopped).toEqual([]);
  });

  it('keeps the lanes it actually stops apart from the lanes that merely list it', () => {
    noteSessionLimit({ profile: 'claude:work', limit: { kind: 'usage', raw: 'x' }, now });
    const [view] = limitViews({
      assignments: { triage: { ...asg(work), role: 'triage' } },
      profiles: [work, personal],
      chains: [
        { role: 'triage', steps: [head] },
        { role: 'task', steps: [head, toPersonal] },
      ],
      now,
    });
    expect(view.stopped).toEqual(['triage']);
    expect(view.lanes).toEqual(['triage', 'task']);
  });

  /**
   * MEASURED 2026-09-25: one session limit on `claude:personal`, drawn as two cards — "in 1h 58m ·
   * no lane is bound to it · no fallback configured for it" above "in 1h 59m · triage, task,
   * validate lanes have it further down their chains · running OC (opencode/big-pickle) instead".
   * Two holds (the worker's model and the judge's), one account, and a reader left asking whether
   * the harness had started running two of something.
   */
  it('draws one card per account, however many of its models are held', () => {
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-opus-5',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 600_000 },
      now,
    });
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-fable-5',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 660_000 },
      now,
    });
    const views = limitViews({
      assignments: { task: asg(work) },
      profiles: [claude('claude:work', ['claude-opus-5', 'claude-fable-5']), personal],
      chains: taskChain(head, toPersonal),
      now,
    });
    expect(views).toHaveLength(1);
    // Each model with its OWN reset: the card is per account, the clock is per model.
    expect(views[0]?.models).toEqual([
      { model: 'claude-fable-5', until: now + 660_000 + RESET_MARGIN_MS },
      { model: 'claude-opus-5', until: now + 600_000 + RESET_MARGIN_MS },
    ]);
    // The countdown runs to the LAST one to lift: the account is not wholly back before that.
    expect(views[0]?.until).toBe(now + 660_000 + RESET_MARGIN_MS);
    expect(views[0]?.stopped).toEqual(['task']);
    expect(views[0]?.fallbackTo).toBe('claude:personal (claude-sonnet-5)');
  });

  /** A cap the CLI pinned to no model holds the account, so naming models beside it would say less
   *  than the truth. */
  it('says nothing about models when the whole account is held', () => {
    noteSessionLimit({ profile: 'claude:work', limit: { kind: 'usage', raw: 'x' }, now });
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-opus-5',
      limit: { kind: 'usage', raw: 'x' },
      now,
    });
    const views = limitViews({
      assignments: { task: asg(work) },
      profiles: [work, personal],
      chains: taskChain(head, toPersonal),
      now,
    });
    expect(views).toHaveLength(1);
    expect(views[0]?.models).toEqual([]);
  });

  /** Two lanes on one capped account may stand in differently, because the order is per lane. */
  it('answers per lane, not per account', () => {
    noteSessionLimit({ profile: 'claude:work', limit: { kind: 'usage', raw: 'x' }, now });
    const oc = opencode('opencode');
    const [view] = limitViews({
      assignments: { triage: { ...asg(work), role: 'triage' } },
      profiles: [work, personal, oc],
      chains: [
        { role: 'task', steps: [head, toPersonal] },
        { role: 'triage', steps: [head, toOc] },
      ],
      now,
    });
    expect(view.fallbackTo).toBe('opencode (gpt-5-codex)');
  });

  /** User message, 2026-10-26: "I removed the no-longer provided model from profiles, but it still
   *  is listed in out of budget list, though no profile refers to it anymore". */
  it('drops a held model once no profile or lane names it', () => {
    // The real clock: a hold dated by the suite's fixed `now` reads as lapsed to anything that
    // checks it against `Date.now()`, and would vanish between the two frames for that reason.
    const now = Date.now();
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-opus-5',
      limit: { kind: 'gone', raw: 'gone' },
      now,
    });
    const before = limitViews({
      assignments: { task: asg(work) },
      profiles: [work],
      chains: taskChain(head),
      now,
    });
    expect(before.map(v => v.models?.map(m => m.model))).toEqual([['claude-opus-5']]);
    const after = limitViews({
      assignments: { task: asg(personal) },
      profiles: [claude('claude:work', []), personal],
      chains: taskChain(toPersonal),
      now,
    });
    expect(after).toEqual([]);
  });

  it('keeps a held model that only a profile or only a lane still names', () => {
    for (const [profiles, chains] of [
      [[work], taskChain(toPersonal)],
      [[claude('claude:work', [])], taskChain(toPersonal, { ...head, off: true })],
      [[claude('claude:work', [])], [{ role: 'judge', steps: [head] }]],
    ] as [Profile[], LaneChain[]][]) {
      clearAllSessionLimits();
      noteSessionLimit({ profile: 'claude:work', model: 'claude-opus-5', limit: { kind: 'usage', raw: 'x' }, now });
      const views = limitViews({ assignments: {}, profiles, chains, now });
      expect(views.map(v => v.models?.map(m => m.model))).toEqual([['claude-opus-5']]);
    }
  });

  it('drops only the unnamed model when one account holds several', () => {
    noteSessionLimit({ profile: 'claude:work', model: 'claude-opus-5', limit: { kind: 'usage', raw: 'x' }, now });
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-old-1',
      limit: { kind: 'gone', raw: 'gone' },
      now: now + 1,
    });
    const views = limitViews({ assignments: {}, profiles: [work], chains: taskChain(head), now });
    expect(views.map(v => v.models?.map(m => m.model))).toEqual([['claude-opus-5']]);
    // A same-named model on ANOTHER account is not a reference to this one.
    const other = limitViews({
      assignments: {},
      profiles: [claude('claude:work', []), claude('claude:personal', ['claude-opus-5'])],
      chains: taskChain({ profile: 'claude:personal', model: 'claude-opus-5' }),
      now,
    });
    expect(other).toEqual([]);
  });

  it('still shows an account-wide hold with no model named', () => {
    noteSessionLimit({ profile: 'claude:work', limit: { kind: 'usage', raw: 'x' }, now });
    const views = limitViews({ assignments: {}, profiles: [claude('claude:work', [])], chains: [], now });
    expect(views.map(v => v.profile)).toEqual(['claude:work']);
  });
});
describe('what the person is told', () => {
  const now = 1_700_000_000_000;
  const hold = noteSessionLimit.bind(null);

  it('says what the harness is doing in its own words, never quoting the CLI or diagnosing the task', () => {
    const h = hold({
      profile: 'claude:work',
      limit: { kind: 'session', raw: MEASURED, resetsAt: now + 600_000, resetLabel: '1:20am' },
      now,
    });
    const line = sessionLimitLine({
      lane: 'task',
      profile: 'claude:work',
      model: 'claude-opus-5',
      hold: h,
      subject: 'df7orkyk',
    });
    expect(line).toContain('out of budget');
    expect(line).not.toContain(MEASURED);
    expect(line).toContain('nothing about the task is in question');
    expect(line).not.toMatch(/too big|blocked on|keep trying/);
  });

  it('the notice names the account, the reset and the way out, and quotes no worker output', () => {
    const now = Date.now();
    const h = hold({
      profile: 'claude:personal',
      model: 'claude-sonnet-5',
      limit: { kind: 'rate', raw: GARBLED_WINDOW, resetsAt: now + 15 * 60_000 },
      now,
    });
    const text = sessionLimitAdvice(h);
    // Run in the last quarter hour before midnight, the reset lands tomorrow and carries its day.
    expect(text).toMatch(
      /^claude:personal \(claude-sonnet-5\) is out of budget until (\w{3} )?\d{2}:\d{2} \(in 1[56]m\)\. Its lanes resume by themselves then\. To keep working until then, add a step below it in the lane's chain naming another account and model\.$/,
    );
    expect(text).not.toContain('only quotes');
    expect(text).not.toContain('"');
  });

  it('says a stand-in is running when one is, and how to get one when not', () => {
    const h = hold({ profile: 'p', limit: { kind: 'usage', raw: 'x' }, now });
    expect(sessionLimitAdvice(h, 'q (m)')).toContain('they run q (m), the fallback you configured');
    expect(sessionLimitAdvice(h)).toContain("add a step below it in the lane's chain");
  });

  it('phrases the wait the way a person reads a clock', () => {
    expect(untilInWords(now + 42 * 60_000, now)).toBe('in 42m');
    expect(untilInWords(now + 185 * 60_000, now)).toBe('in 3h 5m');
    expect(untilInWords(now + 120 * 60_000, now)).toBe('in 2h');
    expect(untilInWords(now - 1, now)).toBe('now');
  });
});

/**
 * THE WIRING, asserted on the source. Detection and the hold are worth nothing if a lane does not
 * consult them before spawning, and that is exactly the failure that produced six parked questions
 * — so the departures this module documents are checked where they have to hold.
 */
describe('the lanes actually consult the holds', () => {
  const read = (f: string) => readFileSync(join(import.meta.dirname, f), 'utf8');

  it('every lane resolves a runnable assignment before it spawns', () => {
    const src = read('index.ts');
    for (const lane of ['task', 'triage', 'validate'])
      expect(src).toContain(`runnableFor(s, '${lane}'`);
    expect(src).toContain('reportSessionLimit(');
  });

  it('the judge is told the account is capped instead of being asked to rule', () => {
    expect(read('supervisor.ts')).toContain('detectSessionLimit');
    expect(read('index.ts')).toContain('verdict.limited');
  });

  it('a capped lane says so, rather than blaming an unbound profile', () => {
    for (const f of ['task-supervisor.ts', 'triage-supervisor.ts', 'validate-supervisor.ts'])
      expect(read(f)).toContain('skipReason');
  });
});

/**
 * OPENCODE'S OWN WORDING. USER, 2026-09-24: _"It shows that it starts BigPickle. But I know for
 * sure it is out of limits, so it must stop"_ — and, on what the CLI actually says: _"In OpenCode
 * app it says 'Free usage exceeded, subscribe to Go / retrying in 16387s - attempt #1'"_.
 *
 * The strings are read out of the installed binary (opencode 1.18.30), not guessed:
 * `GO_UPSELL_MESSAGE = "Free usage exceeded, subscribe to Go"`, the free-tier dialog's "Free limit
 * reached", and the retry line `retrying in {{seconds}}s - attempt #{{attempt}}`, whose seconds
 * come from the server's `retry-after` header (opencode's own backoff is capped at 30s, so a
 * four-hour figure is the provider's intent, not a guess of its own).
 *
 * Until these were here such a run exited 1 with an `err_...` ref, which the walk read as a DEAD
 * PAIR and stepped over: no hold, no wait for the reset, and the same capped account spawned again
 * on the very next dispatch.
 */
describe('an opencode account that is out of budget', () => {
  it('is read as a cap, in its own words', () => {
    const limit = detectSessionLimit('Free usage exceeded, subscribe to Go');
    expect(limit?.kind).toBe('usage');
    expect(limit?.raw).toContain('Free usage exceeded');
  });

  it('reads the free-tier dialog too', () => {
    expect(detectSessionLimit('Free limit reached')?.kind).toBe('usage');
  });

  it("reads the CLI's own cap line, which is where this actually arrives", () => {
    // MEASURED 2026-09-24 by running `opencode run --model opencode/big-pickle` while that model
    // was capped: `AI_APICallError: Rate limit exceeded. Please try again later.` The free-tier
    // wording above is the app's; this is what the CLI the harness spawns says.
    expect(detectSessionLimit('AI_APICallError: Rate limit exceeded. Please try again later.')?.kind).toBe(
      'rate',
    );
    expect(
      detectSessionLimit('AI_RetryError: Failed after 3 attempts. Last error: Rate limit exceeded.')
        ?.kind,
    ).toBe('rate');
  });

  it('holds for the unknown-reset interval, because the CLI names no instant', () => {
    const limit = detectSessionLimit('AI_APICallError: Rate limit exceeded. Please try again later.')!;
    expect(limit.resetsAt).toBeUndefined();
    expect(limitWaitMs(limit, Date.now())).toBe(LIMIT_WAIT_UNKNOWN_MS);
  });

  it('says nothing about a worker that merely mentions the words', () => {
    expect(detectSessionLimit('the free tier usage of this endpoint is documented above')).toBeUndefined();
  });
});

/**
 * A MODEL THE CLI NO LONGER HAS — measured 2026-10-17 (a workspace `.guide/harness.log`, 35 parked
 * questions). `opencode/muse-spark-1.3-contributor-free` left opencode's roster; every run
 * on it died in ~1s with only `Unexpected server error` on its last lines, so each looked like a
 * worker crash, two in a row parked the task, and the next stand-in was never tried. The cause is
 * in opencode's own log line, verbatim below.
 */
/**
 * AN UPSTREAM THAT REJECTS THE CREDENTIAL — measured 2026-10-28: `opencode run --print-logs --model
 * opencode-go/beam-free 'say ok'` logs this at ERROR and keeps retrying; killed at 40s.
 */
describe('an opencode model whose upstream rejects the credential', () => {
  const CRED_LINE =
    'timestamp=2026-10-28T21:04:12.001Z level=ERROR service=llm providerID=opencode-go modelID=beam-free error="AI_APICallError: Upstream request failed: Invalid credential"';
  const now = 1_700_000_000_000;

  it.each(['opencode-go/beam-free', 'opencode-go/iceman-contributor-free'])(
    '%s: the live stderr read stops the run with the credential reason',
    model => {
      const limit = limitInLog(`build · ${model}\n${CRED_LINE}\n`, now, 'opencode');
      expect(limit?.kind).toBe('unavailable');
      expect(limit?.raw).toContain('Invalid credential');
    },
  );

  it('is not read off an INFO line or prose quoting it', () => {
    expect(
      limitInLog('timestamp=x level=INFO message=title text="Upstream request failed: Invalid credential"', now, 'opencode'),
    ).toBeUndefined();
    expect(limitInLog('the task says Invalid credential', now, 'opencode')).toBeUndefined();
  });
});

describe('an opencode model that no longer exists', () => {
  const GONE_LINE =
    'timestamp=2026-10-17T08:34:58.544Z level=ERROR run=2ddc3bd0 message=failed ref=err_7cd39281 error="ProviderModelNotFoundError: Model not found: opencode/muse-spark-1.3-contributor-free. Did you mean: beam-free, deepseek-v4.1-flash-free, glm-5.3-flash-free?"';
  const now = 1_700_000_000_000;

  it("is read off opencode's error line as a hold of its own kind", () => {
    const limit = limitInLog(`build · opencode/muse-spark-1.3-contributor-free\n${GONE_LINE}\n`, now);
    expect(limit?.kind).toBe('gone');
    expect(limit?.raw).toContain('Model not found: opencode/muse-spark-1.3-contributor-free');
  });

  it('is not read off an INFO line or a code span that only quotes it', () => {
    expect(
      limitInLog('level=INFO message=title text="fix ProviderModelNotFoundError: Model not found: x"', now),
    ).toBeUndefined();
    expect(detectSessionLimit('the fix: catch `ProviderModelNotFoundError: Model not found: x`')).toBeUndefined();
  });

  it('is not read off the bare server error, which says nothing about the model', () => {
    expect(
      limitInLog('Error: {"name":"UnknownError","data":{"message":"Unexpected server error."}}', now),
    ).toBeUndefined();
  });

  it('moves the lane to the next step, and holds only that model on the account', () => {
    const oc = opencode('opencode', ['opencode/muse-spark-1.3-contributor-free', 'opencode/big-pickle']);
    const personal = claude('claude:personal', ['claude-sonnet-5']);
    noteSessionLimit({
      profile: 'opencode',
      model: 'opencode/muse-spark-1.3-contributor-free',
      limit: limitInLog(GONE_LINE, now)!,
      now,
    });
    const choice = pickFor({
      role: 'validate',
      steps: [
        { profile: 'opencode', model: 'opencode/muse-spark-1.3-contributor-free' },
        { profile: 'claude:personal', model: 'claude-sonnet-5' },
      ],
      profiles: [oc, personal],
      now,
    });
    expect(choice.assignment?.profile.name).toBe('claude:personal');
    expect(limitHold('opencode', 'opencode/big-pickle', now)).toBeUndefined();
  });

  /** User report, 2026-10-17: a model that was not available was re-tried every 15 minutes. No
   *  provider names a reset for a model it does not have, so the timer only re-proved "not found". */
  it('is not re-tried on the 15-minute timer, and lifts when discovery lists the model again', () => {
    const model = 'opencode/muse-spark-1.3-contributor-free';
    const hold = noteSessionLimit({ profile: 'opencode', model, limit: limitInLog(GONE_LINE, now)!, now });
    expect(hold.until - now).toBe(GONE_WAIT_MS);
    expect(limitHold('opencode', model, now + LIMIT_WAIT_UNKNOWN_MS + 1)).toBeDefined();
    expect(liftGoneHolds(['opencode/big-pickle'])).toBe(false);
    expect(limitHold('opencode', model, now)).toBeDefined();
    expect(liftGoneHolds([model, 'opencode/big-pickle'])).toBe(true);
    expect(limitHold('opencode', model, now)).toBeUndefined();
  });

  it('leaves a timed cap alone when discovery lists its model', () => {
    noteSessionLimit({
      profile: 'opencode',
      model: 'opencode/big-pickle',
      limit: { kind: 'rate', raw: 'Rate limit exceeded', resetsAt: now + 53_240_000 },
      now,
    });
    expect(liftGoneHolds(['opencode/big-pickle'])).toBe(false);
    expect(limitHold('opencode', 'opencode/big-pickle', now)).toBeDefined();
  });

  it('tells the board and the user why, with no countdown to a reset', () => {
    const model = 'opencode/muse-spark-1.3-contributor-free';
    const oc = opencode('opencode', [model, 'opencode/big-pickle']);
    const hold = noteSessionLimit({ profile: 'opencode', model, limit: limitInLog(GONE_LINE, now)!, now });
    noteSessionLimit({
      profile: 'opencode',
      model: 'opencode/big-pickle',
      limit: { kind: 'rate', raw: 'Rate limit exceeded', resetsAt: now + 600_000 },
      now,
    });
    const [view] = limitViews({ assignments: { task: asg(oc, model) }, profiles: [oc], chains: [], now });
    expect(view.models).toEqual([
      { model: 'opencode/big-pickle', until: now + 600_000 + RESET_MARGIN_MS },
      {
        model,
        until: now + GONE_WAIT_MS,
        gone: expect.stringContaining('Model not found: opencode/muse-spark-1.3-contributor-free'),
      },
    ]);
    const line = sessionLimitLine({ lane: 'task', profile: 'opencode', model, hold });
    expect(line).toContain('no longer has that model');
    expect(line).not.toContain('out of budget');
    expect(sessionLimitAdvice(hold)).toContain('the CLI no longer offers this model');
  });
});

describe('a claude model the CLI does not have', () => {
  // MEASURED 2026-10-17: `claude -p --model claude-nonexistent-9 hi` exits 1 with this as stdout.
  const GONE_LINE =
    "There's an issue with the selected model (claude-nonexistent-9). It may not exist or you may not have access to it. Run --model to pick a different model.";
  const now = 1_700_000_000_000;

  it("is read off the failed run's stdout as a hold of its own kind", () => {
    const limit = limitInStdout(`${GONE_LINE}\n`, { backend: 'claude', code: 1 }, now);
    expect(limit?.kind).toBe('gone');
    expect(limit?.raw).toContain('claude-nonexistent-9');
  });

  it('is not read off an answer that quotes it mid-line', () => {
    expect(
      limitInStdout(`The CLI said: ${GONE_LINE}\nSo I fixed it.`, { backend: 'claude', code: 1 }, now),
    ).toBeUndefined();
  });

  it("holds only that model, though the account's caps span models", () => {
    const personal = claude('claude:personal', ['claude-nonexistent-9', 'claude-sonnet-5']);
    noteSessionLimit({
      profile: 'claude:personal',
      model: 'claude-nonexistent-9',
      limit: limitInStdout(GONE_LINE, { backend: 'claude', code: 1 }, now)!,
      capsSpanModels: true,
      now,
    });
    expect(limitHold('claude:personal', 'claude-nonexistent-9', now)?.limit.kind).toBe('gone');
    expect(limitHold('claude:personal', 'claude-sonnet-5', now)).toBeUndefined();
    const choice = pickFor({
      role: 'validate',
      steps: [
        { profile: 'claude:personal', model: 'claude-nonexistent-9' },
        { profile: 'claude:personal', model: 'claude-sonnet-5' },
      ],
      profiles: [personal],
      now,
    });
    expect(choice.assignment?.model).toBe('claude-sonnet-5');
  });
});

/**
 * WHAT THE BOARD PAINTS ON A LANE — user ruling, 2026-09-25: "each lane should show personal
 * fallback chain (up to active model), showing in colors disabled, timeout (with time) and active".
 *
 * `chainTrace` is the same walk `pickFor` makes, stopping where it stops, so the colours on the
 * board and the account the next spawn actually uses cannot disagree — both read the obstacle
 * through `obstacleIn`. What is pinned here is the stopping: the steps BELOW the running one were
 * never consulted, so they are not in the trace at all.
 */
describe('chainTrace', () => {
  const now = 1_700_000_000_000;
  const work = claude('claude:work');
  const personal = claude('claude:personal', ['claude-sonnet-5']);
  const oc = opencode('opencode');
  const profiles = [work, personal, oc];
  const limit = { kind: 'session' as const, raw: MEASURED, resetsAt: now + 600_000 };
  const head: LaneStep = { profile: 'claude:work', model: 'claude-opus-5' };
  const toPersonal: LaneStep = { profile: 'claude:personal', model: 'claude-sonnet-5' };
  const toOc: LaneStep = { profile: 'opencode', model: 'gpt-5-codex' };
  const trace = (steps: LaneStep[], disabledProfiles: string[] = []) =>
    chainTrace({
      role: 'task',
      steps,
      profiles,
      disabledProfiles,
      now,
    });

  it('stops at the step that runs, leaving what was never consulted unpainted', () => {
    expect(trace([head, toPersonal, toOc])).toEqual([
      { profile: 'claude:work', model: 'claude-opus-5', state: 'running' },
    ]);
  });

  it('paints the steps it stepped over, in order, before the one that runs', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const steps = trace([head, toPersonal, toOc], ['claude:personal']);
    expect(steps.map(s => [s.profile, s.state])).toEqual([
      ['claude:work', 'cap'],
      ['claude:personal', 'switchedOff'],
      ['opencode', 'running'],
    ]);
  });

  /** The clock is the point of the amber step: a cap comes back by itself, and the board says when. */
  it('carries the reset time, and only that, on a capped step', () => {
    noteSessionLimit({
      profile: 'claude:work',
      limit: { ...limit, resetLabel: '1:20am (Europe/Amsterdam)' },
      now,
    });
    const [first] = trace([head, toOc]);
    expect(first?.until).toBe(now + 600_000 + RESET_MARGIN_MS);
    expect(first).not.toHaveProperty('resetLabel');
  });

  it('names a step whose account is no longer in use rather than dropping it', () => {
    const steps = trace([{ profile: 'claude:gone', model: 'claude-opus-5' }, toOc]);
    expect(steps.map(s => [s.profile, s.state])).toEqual([
      ['claude:gone', 'missing'],
      ['opencode', 'running'],
    ]);
  });

  it('paints nothing for a lane with no chain', () => {
    expect(trace([])).toEqual([]);
  });

  /** Every step blocked: the trace is the whole chain, and no step is painted as running. */
  it('paints the whole chain when nothing in it can run', () => {
    noteSessionLimit({ profile: 'claude:work', limit, now });
    const steps = trace([head, toPersonal], ['claude:personal']);
    expect(steps).toHaveLength(2);
    expect(steps.some(s => s.state === 'running')).toBe(false);
  });
});

/**
 * A TIME-BOXED OFF SWITCH — user message, 2026-09-25: "we still don't keep track of the models that
 * are off for a known interval of time. Those must be treated as disabled, and later enabled as
 * soon as interval is over." `switchedOffAt` is what `loadDisabledProfiles` hands every walk, so
 * each case runs its answer through `pickFor` — the walk that actually picks the pair.
 */
describe('time-boxed off switch', () => {
  const now = 1_700_000_000_000;
  const work = claude('claude:work', ['claude-sonnet-5']);
  const oc = opencode('opencode', ['big-pickle']);
  const steps: LaneStep[] = [
    { profile: 'claude:work', model: 'claude-sonnet-5' },
    { profile: 'opencode', model: 'big-pickle' },
  ];
  const pick = (disabledProfiles: string[]) =>
    pickFor({
      role: 'triage',
      steps,
      profiles: [work, oc],
      disabledProfiles,
      now,
    });

  beforeEach(() => clearAllSessionLimits());

  it('switches the account back on once its end time has passed', () => {
    const off = switchedOffAt(['claude:work'], { 'claude:work': now - 1 }, now);
    expect(off).toEqual([]);
    const choice = pick(off);
    expect(choice.assignment?.profile.name).toBe('claude:work');
    expect(choice.why).toBeUndefined();
    expect(choice.fellBackFrom).toBeUndefined();
  });

  it('treats an account whose end time is still ahead exactly like a plain switched-off one', () => {
    const off = switchedOffAt(['claude:work'], { 'claude:work': now + 60_000 }, now);
    expect(off).toEqual(['claude:work']);
    const timed = pick(off);
    expect(timed.assignment?.profile.name).toBe('opencode');
    expect(timed.why).toBe('switchedOff');
    expect(timed).toEqual(pick(['claude:work']));
  });

  it('leaves a switch with no end time off, as before', () => {
    expect(switchedOffAt(['claude:work'], {}, now)).toEqual(['claude:work']);
    expect(switchedOffAt(['claude:work'], { opencode: now - 1 }, now)).toEqual(['claude:work']);
    expect(pick(switchedOffAt(['claude:work'], {}, now)).why).toBe('switchedOff');
  });

  it('names the soonest end still ahead as the moment to look again', () => {
    const until = { 'claude:work': now + 90_000, opencode: now + 30_000, gone: now - 1 };
    expect(nextSwitchBackOn(['claude:work', 'opencode', 'gone'], until, now)).toBe(now + 30_000);
    expect(nextSwitchBackOn(['claude:work'], {}, now)).toBeUndefined();
    expect(nextSwitchBackOn(['gone'], until, now)).toBeUndefined();
  });
});

/** User message, 2026-10-19: "We need a button to retry model (e.g. if I get more tokens)." */
describe('retrying a model that is out of tokens', () => {
  const now = Date.now();
  const work = claude('claude:work', ['claude-opus-5', 'claude-sonnet-5']);
  const opus: LaneStep = { profile: 'claude:work', model: 'claude-opus-5' };
  const sonnet: LaneStep = { profile: 'claude:work', model: 'claude-sonnet-5' };
  const capped = { kind: 'session' as const, raw: MEASURED, resetsAt: now + 3_600_000 };
  const pick = (steps: LaneStep[], at = now) =>
    pickFor({ role: 'task', steps, profiles: [work], now: at });

  it('makes a token-exhausted model usable again at once', () => {
    noteSessionLimit({ profile: 'claude:work', model: 'claude-opus-5', limit: capped, now });
    expect(pick([opus]).assignment).toBeUndefined();
    retrySessionLimit('claude:work', 'claude-opus-5');
    expect(limitHold('claude:work', 'claude-opus-5', now)).toBeUndefined();
    expect(pick([opus]).assignment?.model).toBe('claude-opus-5');
  });

  it('leaves the other models on the account held', () => {
    noteSessionLimit({ profile: 'claude:work', model: 'claude-opus-5', limit: capped, now });
    noteSessionLimit({ profile: 'claude:work', model: 'claude-sonnet-5', limit: capped, now });
    retrySessionLimit('claude:work', 'claude-opus-5');
    expect(pick([sonnet]).assignment).toBeUndefined();
    expect(limitHolds(now).map(h => h.model)).toEqual(['claude-sonnet-5']);
  });

  it('lifts a hold that stops it from a sibling model, when the caps span models', () => {
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-sonnet-5',
      limit: capped,
      capsSpanModels: true,
      now,
    });
    expect(pick([opus]).assignment).toBeUndefined();
    retrySessionLimit('claude:work', 'claude-opus-5');
    expect(pick([opus]).assignment?.model).toBe('claude-opus-5');
  });

  it('lifts an account-wide hold when retried with no model', () => {
    noteSessionLimit({ profile: 'claude:work', limit: capped, now });
    retrySessionLimit('claude:work');
    expect(pick([opus]).assignment?.model).toBe('claude-opus-5');
    expect(pick([sonnet]).assignment?.model).toBe('claude-sonnet-5');
  });

  it('marks it off again with a fresh return time when it is still out of tokens', () => {
    const first = noteSessionLimit({ profile: 'claude:work', model: 'claude-opus-5', limit: capped, now });
    retrySessionLimit('claude:work', 'claude-opus-5');
    const later = now + 10 * 60_000;
    const again = noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-opus-5',
      limit: { ...capped, resetsAt: later + 3_600_000 },
      now: later,
    });
    expect(again.until).toBeGreaterThan(first.until);
    expect(pick([opus], later).assignment).toBeUndefined();
  });

  it('is a no-op on a model that was never off', () => {
    retrySessionLimit('claude:work', 'claude-opus-5');
    expect(limitHolds(now)).toEqual([]);
    expect(pick([opus]).assignment?.model).toBe('claude-opus-5');
  });
});

/**
 * OPENCODE'S FREE-TIER CAP AS IT IS PRINTED NOW — measured 2026-10-28 21:04 (`opencode run
 * --print-logs`, 40s timeout) on deepseek-v4.1-flash-free, glm-5.3-flash-free, mimo-v2.6-flash-free
 * and nemotron-3.5-super-vl-free. The run never exits: it logs these two lines and waits. The
 * wording is "Free usage limit reached", which neither older free-tier phrase matched.
 */
describe('an opencode free model out of quota', () => {
  const CAP_LINES = [
    'timestamp=2026-10-28T21:04:45.308Z level=ERROR run=2a4f3c87 message="stream error" providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_e7babd92bffecQkzkAJ6qEA0KA small=false agent=build mode=primary error.error="AI_APICallError: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go"',
    'timestamp=2026-10-28T21:04:49.984Z level=ERROR run=2a4f3c87 message="stream error" providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_e7babd92bffecQkzkAJ6qEA0KA small=true agent=title mode=primary error.error="AI_RetryError: Failed after 3 attempts. Last error: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go"',
  ];
  const now = 1_700_000_000_000;
  beforeEach(() => clearAllSessionLimits());

  it.each(CAP_LINES)('is read off the live stderr line as a cap: %#', line => {
    expect(limitInLog(`${line}\n`, now, 'opencode')).toBeDefined();
  });

  it('holds the model, and the model is free again once the hold runs out', () => {
    const limit = limitInLog(CAP_LINES.join('\n'), now, 'opencode')!;
    noteSessionLimit({ profile: 'oc', model: 'opencode/deepseek-v4.1-flash-free', limit, now });
    expect(limitHold('oc', 'opencode/deepseek-v4.1-flash-free', now + 60_000)).toBeDefined();
    expect(limitHold('oc', 'opencode/deepseek-v4.1-flash-free', now + LIMIT_WAIT_UNKNOWN_MS + 1)).toBeUndefined();
  });

  it('is not read off an INFO line that only quotes it', () => {
    expect(
      limitInLog('timestamp=2026-10-28T21:04:45Z level=INFO message=title text="Free usage limit reached"', now, 'opencode'),
    ).toBeUndefined();
  });
});
