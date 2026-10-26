import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clearServerErrors,
  countServerError,
  detectServerError,
  runServerError,
  SERVER_ERRORS_BEFORE_THE_PAUSE,
  serverErrorLine,
} from './server-error.ts';

/**
 * A RUN THAT DIED ON OPENCODE'S SERVER BEFORE IT GOT A TURN. Supervisor reports 2026-10-16/17
 * (refs err_43671622, err_72778b6f, err_48426a2e, err_b89a3650, err_3c2b74ff, err_c9d63f09,
 * err_ef550bb5, err_7d4228b5, err_2b49163f, err_2c1aa336): lane runs dead 1-3s in, no tracker call,
 * each handed to the judge as a worker that did nothing. The strings are the CLI's own.
 */

/** What `opencode run --format json` prints on stdout when its server fails the run. */
const STDOUT_EVENT =
  '{"type":"error","error":{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details."}}}';

/** opencode's own log line for the same failure, which names the ref. */
const LOG_LINE =
  'timestamp=2026-10-16T23:51:44.102Z level=ERROR run=8530b90e message=failed ref=err_43671622 error="Unexpected server error"';

describe('detectServerError', () => {
  it("reads the error event off the stdout tail, which is often all there is", () => {
    expect(detectServerError(`build · opencode/big-pickle\n${STDOUT_EVENT}\n`)).toEqual({
      ref: undefined,
    });
  });

  it('reads the ref when the log line is in the tail', () => {
    expect(detectServerError(`${LOG_LINE}\n${STDOUT_EVENT}`)?.ref).toBe('err_43671622');
    expect(detectServerError(LOG_LINE)?.ref).toBe('err_43671622');
  });

  it('reads the plain-text form opencode prints without --format json', () => {
    expect(detectServerError('Error: Unexpected server error (ref err_72778b6f)')?.ref).toBe(
      'err_72778b6f',
    );
  });

  it('is silent on an ORDINARY empty run, which must still reach the judge', () => {
    expect(detectServerError('')).toBeUndefined();
    expect(
      detectServerError('guide step {"page":"start"} ok\nnothing else to do, returning\n'),
    ).toBeUndefined();
    // A worker that got a turn and only TALKED about the error (reading a task about it, say) is
    // not a crashed run: the CLI's error line is what counts, not the words.
    expect(
      detectServerError("the supervisor saw opencode's 'Unexpected server error' (ref err_43671622)"),
    ).toBeUndefined();
    expect(detectServerError('level=INFO message=title text="Unexpected server error"')).toBeUndefined();
  });

  it('is silent on a ref with no server error beside it', () => {
    expect(detectServerError('level=ERROR message=failed ref=err_7cd39281 error="ProviderModelNotFoundError"')).toBeUndefined();
  });
});

describe('runServerError — the whole run, stdout and stderr', () => {
  it('reads the crash off stderr when stdout is empty (exit 1, ~1s, never reached guide step)', () => {
    expect(
      runServerError({
        stdoutTail: '',
        ended: 'exited with code 1; stderr ended with:\nError: Unexpected server error (ref err_2086ecf9)',
      }),
    ).toEqual({ ref: 'err_2086ecf9' });
  });

  // 2026-10-26: 15 tasks in one folder parked as "exited with code 1 twice" — every run died on
  // the provider's model outage before any tracker call, and each went to the judge.
  it('reads the model outage opencode prints as "Model is unavailable", log line or coloured Error: line', () => {
    const logLine =
      'timestamp=2026-10-26T13:09:49.101Z level=ERROR run=788701d3 message=process error="Upstream request failed: Model is unavailable."';
    const coloured = '\x1b[91m\x1b[1mError: \x1b[0mUpstream request failed: Model is unavailable.';
    for (const line of [logLine, coloured]) {
      expect(runServerError({ stdoutTail: '', ended: `exited with code 1; stderr ended with:\n${line}` })).toEqual({
        ref: undefined,
      });
    }
    expect(detectServerError('the run died on "Model is unavailable" upstream')).toBeUndefined();
  });

  it('still reads stdout, and is silent on an ordinary exit', () => {
    expect(runServerError({ stdoutTail: STDOUT_EVENT, ended: 'exited with code 0; nothing on stderr' })).toEqual({
      ref: undefined,
    });
    expect(runServerError({ stdoutTail: 'done', ended: 'exited with code 1; stderr ended with:\nboom' })).toBeUndefined();
    expect(runServerError({ stdoutTail: '' })).toBeUndefined();
  });
});

describe('the streak', () => {
  it('counts per lane and subject, and forgets on clear', () => {
    clearServerErrors('validate:a');
    clearServerErrors('task:a');
    expect(countServerError('validate:a')).toBe(1);
    expect(countServerError('validate:a')).toBe(2);
    expect(countServerError('task:a')).toBe(1);
    clearServerErrors('validate:a');
    expect(countServerError('validate:a')).toBe(1);
  });

  it('pauses only after more than one crash — a single crash is retried at once', () => {
    expect(SERVER_ERRORS_BEFORE_THE_PAUSE).toBeGreaterThan(1);
  });
});

describe('what the user is told', () => {
  it('names the ref, says the task is untouched and the judge was not asked', () => {
    const line = serverErrorLine({ lane: 'validate', subject: 'w61rl8eh', ref: 'err_7d4228b5', streak: 1 });
    expect(line).toContain('err_7d4228b5');
    expect(line).toContain('nothing is written on the task');
    expect(line).toContain('tries again shortly');
    expect(line).not.toContain('pause');
  });

  it('calls the streak at the limit an infrastructure failure and says the lane pauses', () => {
    const line = serverErrorLine({ lane: 'validate', streak: SERVER_ERRORS_BEFORE_THE_PAUSE });
    expect(line).toContain('INFRASTRUCTURE FAILURE');
    expect(line).toContain(`${SERVER_ERRORS_BEFORE_THE_PAUSE} in a row`);
    expect(line).toContain('pauses');
  });
});

describe('the lanes are wired to it', () => {
  const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');

  it('reads a server error BEFORE the judge is asked, in both lanes that have one', () => {
    for (const [lane, spawn] of [
      ['task', 'TaskSpawn'],
      ['validate', 'ValidateSpawn'],
    ] as const) {
      const at = host.search(new RegExp(`const crashed = reportServerError\\(s, \\{\\s*lane: '${lane}'`));
      expect(at).toBeGreaterThan(-1);
      expect(host.indexOf('const ruled = await ruleOnStalledExit', at)).toBeGreaterThan(at);
      // …and BEFORE the refusal read, whose `undefined` would otherwise clear nothing useful and
      // let the crash fall through to the judge.
      expect(host.indexOf(`reportModelRefusal(s, {\n      lane: '${lane}'`, at)).toBeGreaterThan(at);
      // A lone crash is retried after a short wait, a streak pauses the subject — neither is an
      // attempt and neither reaches the judge.
      expect(host).toContain(
        `if (crashed) return crashed.pause ? ${spawn}.serverDown : ${spawn}.crashed;`,
      );
    }
  });

  it('reports a crashed TRIAGE run too', () => {
    expect(host).toMatch(/reportServerError\(s, \{\s*lane: 'triage',\s*assignment: runnable,/);
  });

  it('claims nothing about the task: no exit streak, no tracker write, no judge', () => {
    const fn = host.slice(
      host.indexOf('function reportServerError'),
      host.indexOf('function reportModelRefusal'),
    );
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).not.toContain('bumpExitStreak');
    expect(fn).not.toContain('setTaskState');
    expect(fn).not.toContain('ruleOnStalledExit');
    expect(fn).not.toContain('runWorker');
  });

  it('reads stderr as well as stdout', () => {
    expect(host).toContain('const crash = runServerError(opts.result);');
  });

  it('forgets the streak when a run on that subject gets through', () => {
    const clear = host.slice(
      host.indexOf('function clearExitStreak'),
      host.indexOf('function clearExitStreak') + 300,
    );
    expect(clear).toContain('clearServerErrors(`${lane}:${subject}`)');
    expect(host).toContain('clearServerErrors(streakKey)');
  });

  it('puts the infrastructure failure in front of the user once the streak pauses the lane', () => {
    const fn = host.slice(
      host.indexOf('function reportServerError'),
      host.indexOf('function reportModelRefusal'),
    );
    expect(fn).toContain('showWarningMessage');
    expect(fn).toContain('s.laneReasons[opts.lane]');
  });
});
