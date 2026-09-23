import { beforeEach, describe, expect, it } from 'vitest';
import {
  classifyJudgeRefusal,
  clearAllJudgeAudit,
  judgeFailures,
  judgeRunError,
  JUDGE_MEMORY_MS,
  noteJudgeFailed,
  noteJudgeSucceeded,
  rememberedJudgeRefusals,
  type JudgeRefusalKind,
} from './judge-audit.ts';

/**
 * THE SENTENCE THAT COST A HEALTHY TASK A PARKED QUESTION, from `.guide/harness.log` on
 * 2026-09-23 (see the module header). Every other refusal here is the installed CLIs' own wording
 * or the provider error they print through. The point of this file is that the harness can name
 * WHICH class of account trouble a judge ran into, and remember it long enough to not re-pay it.
 */
const MEASURED = 'the judge exited 1 without answering: err_fae2fede';

beforeEach(() => clearAllJudgeAudit());

describe('classifyJudgeRefusal', () => {
  const cases: [string, JudgeRefusalKind][] = [
    [MEASURED, 'api'],
    ['the judge exited 1 without answering: {"type":"error","error":{"type":"rate_limit_error",' +
      '"code":429}}', 'api'],
    ['the judge exited 1 without answering: 401 Unauthorized', 'api'],
    ['the judge exited 1 without answering: oauth token expired — run claude /login', 'auth'],
    ['the judge exited 1 without answering: the API key is invalid', 'auth'],
    ['the judge exited 1 without answering: billing required for this model', 'auth'],
    ['the judge exited 1 without answering: monthly limit reached for this account', 'limits'],
    ['the judge exited 1 without answering: usage limit reached', 'limits'],
    ['the judge did not answer within 420s', 'timeout'],
    ['spawn claude ENOENT', 'spawn'],
    ['the judge exited 3 without answering: claude: command not found', 'spawn'],
    ['the judge exited 3:  some cryptic plugin output', 'unknown'],
  ];
  it.each(cases)('names "%s" as %s', (what, kind) => {
    expect(classifyJudgeRefusal(what)).toBe(kind);
  });
});

describe('the memory', () => {
  it('remembers a refused pair so a later ruling can walk past it', () => {
    noteJudgeFailed({
      profile: 'work',
      model: 'claude-opus-5',
      err: MEASURED,
      kind: 'api',
      exitCode: 1,
      durationMs: 4_000,
      lane: 'task',
      now: 1,
    });
    // The key a walk's `dead` set is keyed by.
    expect(rememberedJudgeRefusals(2)).toEqual(['work\u0000claude-opus-5']);
    const [failure] = judgeFailures(2);
    expect(failure).toMatchObject({
      profile: 'work',
      model: 'claude-opus-5',
      kind: 'api',
      exitCode: 1,
      durationMs: 4_000,
      lane: 'task',
      count: 1,
      since: 1,
    });
  });

  it('accumulates a spell inside the window and starts over after it', () => {
    noteJudgeFailed({ profile: 'work', model: 'm', err: 'one', kind: 'unknown', durationMs: 1, now: 1 });
    noteJudgeFailed({ profile: 'work', model: 'm', err: 'two', kind: 'unknown', durationMs: 1, now: 1_000 });
    expect(judgeFailures(1_000)[0]).toMatchObject({ count: 2, since: 1, err: 'two' });
    // A spell is per-pair: another pair starts its own count, and the first is untouched.
    noteJudgeFailed({ profile: 'home', model: 'm', err: 'x', kind: 'unknown', durationMs: 1, now: 1_500 });
    expect(judgeFailures(1_500)).toHaveLength(2);
    // A refusal after the window — measured from the NEWEST refusal of the pair — is a fresh spell.
    const after = 1_000 + JUDGE_MEMORY_MS + 1;
    noteJudgeFailed({ profile: 'work', model: 'm', err: 'three', kind: 'unknown', durationMs: 1, now: after });
    expect(judgeFailures(after)).toHaveLength(2);
    expect(judgeFailures(after)[0]).toMatchObject({ count: 1, since: after });
  });

  it('forgets a pair the moment it rules, and on expiry', () => {
    noteJudgeFailed({ profile: 'work', model: 'm', err: 'x', kind: 'unknown', durationMs: 1, now: 1 });
    noteJudgeSucceeded('work', 'm');
    expect(rememberedJudgeRefusals(2)).toEqual([]);
    // The same pair is recallable once it has refused again — that is the memory being useful.
    noteJudgeFailed({ profile: 'work', model: 'm', err: 'x', kind: 'unknown', durationMs: 1, now: 2 });
    const at = 2 + JUDGE_MEMORY_MS + 1;
    expect(rememberedJudgeRefusals(at)).toEqual([]);
    expect(judgeFailures(at)).toEqual([]);
  });

  it('lists failures newest first for the audit', () => {
    noteJudgeFailed({ profile: 'a', model: 'm', err: '1', kind: 'unknown', durationMs: 1, now: 10 });
    noteJudgeFailed({ profile: 'b', model: 'm', err: '2', kind: 'unknown', durationMs: 1, now: 99 });
    noteJudgeFailed({ profile: 'a', model: 'm', err: '3', kind: 'unknown', durationMs: 1, now: 200 });
    expect(judgeFailures(200).map(f => f.profile)).toEqual(['a', 'b']);
  });
});

describe('judgeRunError', () => {
  it('carries the refusal, the exit status and the runtime on the object, not just in the text', () => {
    const err = judgeRunError({ err: MEASURED, exitCode: 1, durationMs: 4_000 });
    expect(err.message).toBe(MEASURED);
    expect(err.exitCode).toBe(1);
    expect(err.durationMs).toBe(4_000);
  });
});