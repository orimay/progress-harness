import { describe, expect, it } from 'vitest';
import { FindingLedger } from './finding-ledger.ts';

/**
 * ONE SUPERVISOR FINDING PER TASK PER SESSION. MEASURED 2026-09-26 on task:aaajausn95c0kcauaa2e:
 * ~100 validate runs in a row, each judged, each judge wording the same complaint a little
 * differently — and the host parked every one, because it only remembered the last text and forgot
 * even that when the run ended. 62 of the 79 messages that day were `[supervisor]` findings, and
 * triage turned 36 of them into tasks.
 */
describe('FindingLedger', () => {
  it('files the first finding on a task', () => {
    expect(new FindingLedger().claim('validate', 'task:a', 'the host is stale')).toBe(true);
  });

  it('refuses a reworded finding on the same task', () => {
    const ledger = new FindingLedger();
    ledger.claim('validate', 'task:a', 'the host is stale');
    expect(ledger.claim('validate', 'task:a', 'Third run in a row died: the host is stale')).toBe(
      false,
    );
  });

  it('refuses it from another lane too — the task is the subject, not the lane', () => {
    const ledger = new FindingLedger();
    ledger.claim('validate', 'task:a', 'x');
    expect(ledger.claim('task', 'task:a', 'y')).toBe(false);
  });

  it('still files on a different task', () => {
    const ledger = new FindingLedger();
    ledger.claim('validate', 'task:a', 'x');
    expect(ledger.claim('validate', 'task:b', 'x')).toBe(true);
  });

  it('without a task, dedups by lane and text, ignoring case and spacing', () => {
    const ledger = new FindingLedger();
    expect(ledger.claim('triage', undefined, 'Messages  pile up')).toBe(true);
    expect(ledger.claim('triage', undefined, 'messages pile up ')).toBe(false);
    expect(ledger.claim('triage', undefined, 'something else')).toBe(true);
    expect(ledger.claim('task', undefined, 'messages pile up')).toBe(true);
  });
});
