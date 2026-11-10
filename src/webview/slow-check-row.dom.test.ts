// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSlowCheck, HostMessage } from '../shared/protocol.ts';

const posted: unknown[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (m: unknown) => posted.push(m) }));
const { boardReady } = await import('./boot.ts');
const { acceptSlowChecks, slowChecks } = await import('./slow-checks.ts');
const { default: ActivityPanel } = await import('./components/ActivityPanel.vue');

const QUEUED = '2026-11-07T09:00:00.000Z';
const check = (state: BoardSlowCheck['state'], reason: string, at = QUEUED): BoardSlowCheck => ({
  task: 'task:abc123', cmd: 'sh slowtool.sh', state, reason, queuedAt: QUEUED, at,
});
const frame = (checks: BoardSlowCheck[]): HostMessage => ({ type: 'slowChecks', checks, root: '/r' });
const rows = () => screen.queryAllByTestId('slow-check-row');

beforeEach(() => {
  boardReady.value = true;
  slowChecks.value = [];
  posted.length = 0;
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-11-07T09:02:05.000Z'));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('board shows a live row per queued slow check', () => {
  it('asks the host on mount and keeps asking while shown', () => {
    render(ActivityPanel, { props: { events: [] } });
    const asks = () => posted.filter(m => JSON.stringify(m).includes('loadSlowChecks')).length;
    expect(asks()).toBe(1);
    vi.advanceTimersByTime(3000);
    expect(asks()).toBe(2);
  });

  it('renders state, elapsed, task, command and reason, and the reason follows each decision', async () => {
    render(ActivityPanel, { props: { events: [] } });
    const steps: [BoardSlowCheck['state'], string][] = [
      ['running', 'marked slow (last run 130s ≥ 120s), queued on pinned snapshot'],
      ['retrying', 'failed (exit 1), retrying once'],
      ['running', 'run was lost (process gone), started again'],
      ['reopened', 'failed twice (exit 1), task reopened with output'],
    ];
    for (const [state, reason] of steps) {
      acceptSlowChecks(frame([check(state, reason)]));
      await Promise.resolve();
      const r = rows();
      expect(r).toHaveLength(1);
      const text = r[0]!.textContent ?? '';
      expect(text).toContain(state);
      expect(text).toContain(reason);
      expect(text).toContain('abc123');
      expect(text).toContain('sh slowtool.sh');
      for (const [, other] of steps) if (other !== reason) expect(text).not.toContain(other);
    }
  });

  it('elapsed ticks for a running check and freezes at the verdict', async () => {
    render(ActivityPanel, { props: { events: [] } });
    acceptSlowChecks(frame([check('running', 'queued')]));
    await Promise.resolve();
    expect(rows()[0]!.textContent).toContain('2m 5s');
    vi.advanceTimersByTime(3000);
    await Promise.resolve();
    expect(rows()[0]!.textContent).toContain('2m 8s');
    acceptSlowChecks(frame([check('passed', 'passed in pinned snapshot after 61s', '2026-11-07T09:01:01.000Z')]));
    await Promise.resolve();
    vi.advanceTimersByTime(3000);
    await Promise.resolve();
    expect(rows()[0]!.textContent).toContain('1m 1s');
  });

  it('a settled row shows the run time, not the wait for its verdict', async () => {
    render(ActivityPanel, { props: { events: [] } });
    // Queued 09:00, run took 13m, judged 1h 52m later (laptop asleep meanwhile).
    acceptSlowChecks(frame([{ ...check('passed', 'passed in pinned snapshot, run took 773.8s', '2026-11-07T10:52:00.000Z'), runMs: 773_793 }]));
    await Promise.resolve();
    expect(rows()[0]!.textContent).toContain('12m 53s');
    expect(rows()[0]!.textContent).not.toContain('1h 52m');
  });

  it('no checks, no rows; other frames ignored', async () => {
    expect(acceptSlowChecks({ type: 'recipes', recipes: [], root: '/r' })).toBe(false);
    render(ActivityPanel, { props: { events: [] } });
    acceptSlowChecks(frame([]));
    await Promise.resolve();
    expect(rows()).toHaveLength(0);
    acceptSlowChecks(frame([check('running', 'a'), { ...check('running', 'b'), task: 'task:zzz999' }]));
    await Promise.resolve();
    expect(rows()).toHaveLength(2);
  });
});
