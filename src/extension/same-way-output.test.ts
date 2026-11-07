import { describe, expect, it } from 'vitest';
import { endedHow } from './agent-runtime.ts';
import { endedWay, sameWayQuestion } from './same-way-exits.ts';

const BILLING = "Claude Code can't use your Claude subscription, usually because a payment is past due.";

describe('the parked question quotes what the run printed', () => {
  it('an exit-1 run with an empty stderr quotes its stdout', () => {
    const ended = endedHow({ code: 1, signal: null, stderrTail: '', stdoutTail: `${BILLING}\n` });
    expect(endedWay(ended)).toBe('exited with code 1');
    expect(ended).toContain(BILLING);
  });

  it('the question carries the output, not only the exit code', () => {
    const ended = endedHow({ code: 1, signal: null, stderrTail: '', stdoutTail: BILLING });
    const q = sameWayQuestion({ way: endedWay(ended), ended, count: 2, reason: 'r' });
    expect(q.ask).toContain(BILLING);
    expect(q.summary).toContain('exited with code 1');
  });

  it('a run that printed nothing still says so, and no output line is added', () => {
    const ended = endedHow({ code: 1, signal: null, stderrTail: '', stdoutTail: '  ' });
    expect(ended).toContain('nothing on stderr and nothing on stdout');
    const q = sameWayQuestion({ way: endedWay(ended), ended, count: 2, reason: 'r' });
    expect(q.ask).not.toContain('printed');
  });
});
