import { describe, expect, it } from 'vitest';
import { GuideError } from './guide.ts';
import { intentFailureMessage } from './intent-failure.ts';

describe('intentFailureMessage', () => {
  it("prefers the page's printed refusal over the exit-code message", () => {
    const err = new GuideError('guide-cli exited 2', 2, 'before task "zzz" not found\n');
    expect(intentFailureMessage(err)).toBe('before task "zzz" not found');
  });

  it('keeps only the leading lines — a banner is not a terminal', () => {
    const err = new GuideError(
      'guide-cli exited 2',
      2,
      ['both before and after given', 'pick one anchor', '', 'usage:', '  --before <id>'].join(
        '\n',
      ),
    );
    expect(intentFailureMessage(err)).toBe('both before and after given pick one anchor usage:');
  });

  it('skips the STEP echo so the refusal and its fix fit in the banner', () => {
    const err = new GuideError(
      'guide-cli exited 1',
      1,
      [
        'STEP {"page":"move-folder","task":"abc","folder":"/x"}',
        '',
        '⚠ 1 task(s) in this move are being worked right now:',
        '  w0l [validating]  "Fix exit judge"',
        '  Fix: stop that worker, or wait for it to finish, then move again. Nothing moved.',
      ].join('\n'),
    );
    expect(intentFailureMessage(err)).toBe(
      '⚠ 1 task(s) in this move are being worked right now: w0l [validating]  "Fix exit judge" ' +
        'Fix: stop that worker, or wait for it to finish, then move again. Nothing moved.',
    );
  });

  it('falls back to the message when the page printed nothing', () => {
    expect(intentFailureMessage(new GuideError('guide timed out after 30s', 1, '   '))).toBe(
      'guide timed out after 30s',
    );
  });

  it('handles a plain error and a non-error throw', () => {
    expect(intentFailureMessage(new Error('spawn ENOENT'))).toBe('spawn ENOENT');
    expect(intentFailureMessage('nope')).toBe('nope');
  });
});
