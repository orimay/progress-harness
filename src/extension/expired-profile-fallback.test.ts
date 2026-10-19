import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';
import { AuthStatusCache } from './auth-status.ts';
import { clearAllSessionLimits, noteSessionLimit, pickFor } from './session-limit.ts';
import { lockedOutReply, ruleOnExit, type ExitFacts } from './supervisor.ts';

/**
 * AN EXPIRED TOKEN IS A FACT ABOUT AN ACCOUNT, NOT ABOUT A TASK — user message, 2026-09-22: "if
 * some task of harness dies due to profile token expiration, we may try to continue same session
 * with another profile, if fallback is valid."
 *
 * Until then a cap walked `progressHarness.fallbacks` and an expired token did not: the run died,
 * the judge (on the same dead account) answered `Not logged in · Please run /login`, and
 * `lockedOut` in `supervisor.ts` froze the task on a question — with a stand-in configured, enabled
 * and never consulted. Both halves are pinned here, on ONE scenario, because the whole point is
 * that they are the same situation with and without a rule:
 *
 *   1. WITH a valid, enabled fallback — the work is retried under the stand-in profile and no
 *      lockedOut verdict is produced at all, because the judge is never asked on the dead account.
 *   2. WITHOUT one (or with one that is itself unusable) — today's stop-and-ask is exactly
 *      unchanged, which is the right last resort: only a person can sign an account back in.
 */

/** What the installed Claude CLI (v2.1.275) prints from an account whose credentials have gone. */
const EXPIRED = 'Not logged in · Please run /login';

const claude = (name: string, models: string[] = ['claude-opus-5']): Profile => ({
  name,
  backend: 'claude',
  models,
});

const work = claude('claude:work');
const personal = claude('claude:personal', ['claude-sonnet-5']);
const spare = claude('claude:spare', ['claude-haiku-4-5-20251001']);
const profiles = [work, personal, spare];

const head: LaneStep = { profile: 'claude:work', model: 'claude-opus-5' };
const toPersonal: LaneStep = { profile: 'claude:personal', model: 'claude-sonnet-5' };
const toSpare: LaneStep = { profile: 'claude:spare', model: 'claude-haiku-4-5-20251001' };

/** The task lane's own call, with only the expired-account half varied. Step 0 is the dead account
 *  every case here starts from; `steps` is the rest of the lane's chain below it. */
const pick = (opts: { steps?: LaneStep[]; out: string[]; disabled?: string[] }) =>
  pickFor({
    role: 'task',
    steps: [head, ...(opts.steps ?? [])],
    profiles,
    disabledProfiles: opts.disabled ?? [],
    signedOut: p => opts.out.includes(p.name),
  });

const exitOf = (over: Partial<ExitFacts> = {}): ExitFacts => ({
  role: 'task',
  footprint: 'read',
  steps: [],
  stdoutTail: '',
  runningMs: 40_000,
  attempt: 1,
  backend: 'claude',
  cwd: '/repo',
  taskView: 'Work: task:a "the task"',
  ...over,
});

beforeEach(() => {
  clearAllSessionLimits();
});

describe('a profile whose credentials have expired, WITH a fallback configured', () => {
  it('runs the same work under the stand-in instead of stopping', () => {
    const choice = pick({
      steps: [toPersonal],
      out: ['claude:work'],
    });
    expect(choice.assignment?.profile.name).toBe('claude:personal');
    expect(choice.assignment?.model).toBe('claude-sonnet-5');
    expect(choice.assignment?.role).toBe('task');
    expect(choice.fellBackFrom).toBe('claude:work');
  });

  /** USER RULING, 2026-09-21: no silent fallback. The move names both ends and the reason. */
  it('says whose budget it is spending and why, rather than moving quietly', () => {
    const choice = pick({
      steps: [toPersonal],
      out: ['claude:work'],
    });
    expect(choice.why).toBe('signedOut');
    expect(choice.reason).toContain('claude:work');
    expect(choice.reason).toContain('signed out');
    expect(choice.reason).toContain('running claude:personal');
  });

  /** The same walk the cap takes: a step that cannot serve is stepped over, not treated as the end
   *  of the chain — so an expired account behind an expired account still lands somewhere. */
  it('walks past a step that is itself expired, disabled or capped', () => {
    const chain = [toPersonal, toSpare];
    expect(
      pick({ steps: chain, out: ['claude:work', 'claude:personal'] }).assignment?.profile.name,
    ).toBe('claude:spare');
    expect(
      pick({ steps: chain, out: ['claude:work'], disabled: ['claude:personal'] }).assignment
        ?.profile.name,
    ).toBe('claude:spare');
    noteSessionLimit({
      profile: 'claude:personal',
      limit: { kind: 'session', raw: "You've hit your session limit" },
    });
    expect(pick({ steps: chain, out: ['claude:work'] }).assignment?.profile.name).toBe(
      'claude:spare',
    );
  });

  /**
   * THE JUDGE MOVES WITH THE LANES. This is what keeps `lockedOut` out of the picture entirely in
   * case 1: `judgeFor` resolves through the same walk, so a judge bound to the expired account is
   * asked on the stand-in and returns a real ruling — never the refusal sentence that freezes the
   * task.
   */
  it('gives the judge a live account to answer from', async () => {
    const judge = pick({ steps: [toPersonal], out: ['claude:work'] }).assignment;
    expect(judge?.profile.name).toBe('claude:personal');
    const verdict = await ruleOnExit(exitOf(), {
      // The stand-in is signed in, so it rules on the run instead of answering EXPIRED.
      judge: async () =>
        JSON.stringify({ action: 'release', reason: 'it ran out of turn', note: 'start at the CLI' }),
    });
    expect(verdict.action).toBe('release');
    expect(verdict.question).toBeUndefined();
  });

  /** The dead run's own words are what put the account out of the chain in the first place: the
   *  CLI refused more directly than a probe can, and the next spawn must see it. */
  it('reads the expired account off the run that died on it', () => {
    expect(lockedOutReply(`some worker prose\n${EXPIRED}\n`)).toContain('/login');
    expect(lockedOutReply('credentials expired')).toBeDefined();
    expect(lockedOutReply('it finished the refactor')).toBeUndefined();
  });

  /** MEASURED 2026-10-19 (a workspace's `.guide/harness.log`): an expired OAuth session says this
   *  instead of `Not logged in`. Unread, the validator died twice, the judge's reply counted as no
   *  verdict, and the task was parked on "2 runs ended the same way". */
  it('reads the expired-OAuth sentence as signed out too', async () => {
    const oauth = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    expect(lockedOutReply(`{"type":"result","result":"${oauth}"}`)).toContain('OAuth');
    expect(lockedOutReply('it fixed the OAuth session refresh')).toBeUndefined();
    const verdict = await ruleOnExit(exitOf(), { judge: async () => oauth });
    expect(verdict.action).not.toBe('release');
    expect(verdict.question?.ask).not.toContain('ended the same way');
  });

  /** ...and lands in the auth cache as an ordinary answer, so it ages out and a sign-in the user
   *  does in the meantime is picked up without anything being pressed. */
  it('records it where the next spawn looks, without pinning the account as out', async () => {
    let probes = 0;
    let at = 1_700_000_000_000;
    const cache = new AuthStatusCache({
      exe: () => 'claude',
      now: () => at,
      probe: async () => {
        probes += 1;
        return { state: 'in', email: 'someone@example.com' };
      },
    });
    cache.note('/dir', { state: 'out' });
    expect((await cache.get('/dir')).state).toBe('out');
    expect(probes).toBe(0);
    at += 60_001;
    expect((await cache.get('/dir')).state).toBe('in');
    expect(probes).toBe(1);
  });
});

describe('the same expired profile with NO usable fallback', () => {
  it('names the account and both ways out, rather than blaming the work', () => {
    const choice = pick({ out: ['claude:work'] });
    expect(choice.assignment).toBeUndefined();
    expect(choice.why).toBe('signedOut');
    expect(choice.reason).toContain('claude:work');
    expect(choice.reason).toContain('no step below it');
    expect(choice.reason).toContain('sign it in');
  });

  it('refuses a chain whose every step is itself signed out', () => {
    const choice = pick({
      steps: [toPersonal, toSpare],
      out: ['claude:work', 'claude:personal', 'claude:spare'],
    });
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('claude:spare');
    expect(choice.reason).toContain('signed out as well');
  });

  it('refuses a step the user has switched off, and says which', () => {
    const choice = pick({
      steps: [toPersonal],
      out: ['claude:work'],
      disabled: ['claude:personal'],
    });
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toContain('switched off');
  });

  /**
   * AND THEN THE STOP-AND-ASK IS EXACTLY WHAT IT WAS. With nothing to stand in, the judge is asked
   * on the dead account, answers the CLI's refusal, and `lockedOut` freezes the task on a question
   * only a person can clear — asked ONCE, and never about the task.
   */
  it('keeps today’s lockedOut verdict, unchanged', async () => {
    let asked = 0;
    const verdict = await ruleOnExit(exitOf(), {
      judge: async () => {
        asked += 1;
        return EXPIRED;
      },
    });
    expect(asked).toBe(1);
    expect(verdict.action).toBe('stop');
    expect(verdict.reason).toContain('logged out');
    expect(verdict.question?.ask).toContain('/login');
    expect(verdict.question?.ask).not.toContain('too big');
  });
});

describe('the lanes and the judge actually walk it', () => {
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it('asks every spawn whether the account is signed out, through the one walk', () => {
    expect(host).toContain('signedOut: await signedOutSet(profiles)');
    for (const lane of ['task', 'triage', 'validate'])
      expect(host).toContain(`await runnableFor(s, '${lane}'`);
  });

  /** The flat refusal used to sit IN FRONT of the walk, so a lane with a configured stand-in
   *  stopped dead a line before it was consulted. Nothing may refuse a lane ahead of `pickFor`. */
  it('no longer refuses a lane before the chain has been walked', () => {
    for (const lane of ['task', 'triage', 'validate']) {
      const at = host.indexOf(`await runnableFor(s, '${lane}'`);
      expect(at).toBeGreaterThan(-1);
      const before = host.slice(Math.max(0, at - 1_200), at);
      expect(before).not.toContain('signedOutReason(');
    }
  });

  it('reads a run that died on an expired token before anything judges the task', () => {
    for (const lane of ['task', 'validate']) {
      const died = host.search(new RegExp(`reportSignedOut\\(s, \\{\\s*lane: '${lane}'`));
      const judged = host.indexOf('ruleOnStalledExit(s, {', died);
      expect(died).toBeGreaterThan(-1);
      expect(judged).toBeGreaterThan(died);
    }
  });

  it('gives the judge the same walk the lanes get', () => {
    const fn = host.slice(host.indexOf('function judgeFor('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('pickFor({');
    // Probed once per ask, then fed to every pass of the retry walk — the judge asks through the
    // same signed-out chain the lanes do.
    expect(body).toContain('await signedOutSet(profiles)');
    expect(body).toContain('signedOut,');
    // A capped account is walked past like any other, never answered with its cap sentence
    // unwalked — user message, 2026-09-25: the supervisor spawned "on the same model, that froze
    // too". See `token-exhaustion-failover.test.ts`.
    expect(body).not.toContain('if (hold) return hold.limit.raw;');
  });

  /** MEASURED 2026-09-23: the judge exited 1 with an API error, so the pre-spawn gate (probe,
   *  caps) could never see the account was dead — the clamp on the runway was the refused spawn
   *  itself. `judgeFor` must mark the pair it watched die and feed it back into the walk, so the
   *  ruling is retried on the configured stand-in rather than handed back unjudged. */
  it('feeds a judge that refused to run back into the walk as broken', () => {
    const fn = host.slice(host.indexOf('function judgeFor('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('broken: (profile, model) => dead.has(');
    expect(body).toContain('try {');
    expect(body).toContain('catch (err) {');
    // The retry may not out-walk the chain it follows.
    expect(body).toContain('} while (dead.size <= steps.length);');
  });

  /** The memory is the fix past the first spawn: a refusal is LEARNED, so the very next ruling —
   *  the validate lane on the task lane's heels — walks past the pair instead of paying the same
   *  dead spawn to learn it again. A pair that rules is forgotten, so a recovered account is the
   *  judge again. */
  it('starts the walk from what earlier rulings already learned, and forgets a pair that ruled', () => {
    const fn = host.slice(host.indexOf('function judgeFor('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('new Set<string>(rememberedJudgeRefusals())');
    expect(body).toContain('noteJudgeFailed({');
    expect(body).toContain('noteJudgeSucceeded(');
  });
});
