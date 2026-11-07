import { describe, expect, it } from 'vitest';
import { type CheckSpawn, runCheck } from './gate.ts';

// A check stops only on a stuck verdict or a user stop — never on a fixed clock.
describe('check has no fixed time cap', () => {
  it('a check running past the old 540s completes with its real exit code', () => {
    let deadline: unknown = 'unset';
    // Fake slow tool: reports 600s of wall clock unless a deadline below that was handed to it.
    const slow: CheckSpawn = (_cmd, opts) => {
      deadline = opts.timeout;
      const cut = typeof opts.timeout === 'number' && opts.timeout < 600_000;
      return {
        pid: 1, output: [], stdout: cut ? '' : 'ran 600s, all green', stderr: '',
        status: cut ? null : 0, signal: cut ? 'SIGTERM' : null,
        error: cut ? Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) : undefined,
      };
    };
    const r = runCheck('slow-tool', '/', undefined, slow);
    expect(deadline).toBeUndefined();
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('all green');
  });

  it('a failing slow check still fails', () => {
    const slow: CheckSpawn = () => ({ pid: 1, output: [], stdout: 'boom', stderr: '', status: 2, signal: null });
    const r = runCheck('slow-tool', '/', undefined, slow);
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(2);
  });
});
