import { describe, expect, it } from 'vitest';
import { startFromPart } from './harness.ts';

/**
 * A worker brief never ends on an empty "Start from this page:". When the start page could not be
 * read (readNext timed out under load), a triage worker took bare `{}` and ran an hour of task work.
 */
describe('start page part of the brief', () => {
  it('keeps the page when it was read', () => {
    expect(startFromPart('PAGE', 'task', 't1')).toBe('Start from this page:\nPAGE');
  });

  it('task worker with unreadable page starts on its own task', () => {
    const part = startFromPart('', 'task', 'task:abc');
    expect(part).toContain('{"page":"start","task":"task:abc"}');
    expect(part).not.toMatch(/Start from this page:\s*$/);
  });

  it('triage worker with unreadable page starts on its own message', () => {
    const part = startFromPart('  \n', 'triage', undefined, 'msg:xyz');
    expect(part).toContain('{"page":"triage","message":"msg:xyz"}');
  });

  it('task worker with no page and no task: no brief, worker not spawned', () => {
    expect(startFromPart('', 'task')).toBeUndefined();
  });

  it('triage with no message id starts on the triage page, never bare {}', () => {
    expect(startFromPart('', 'triage')).toContain(`'{"page":"triage"}'`);
  });
});
