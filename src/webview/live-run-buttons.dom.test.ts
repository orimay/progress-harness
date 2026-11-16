// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostMessage } from '../shared/protocol.ts';

const posted: unknown[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (m: unknown) => posted.push(m) }));
const { boardReady } = await import('./boot.ts');
const { acceptLiveRuns, liveRuns } = await import('./live-runs.ts');
const { default: ActivityPanel } = await import('./components/ActivityPanel.vue');

const frame = (pids: number[]): HostMessage => ({
  type: 'liveRuns', root: '/r', runs: pids.map(pid => ({ pid, cmd: `sh check-${pid}.sh`, cwd: '/r', startedAt: 1 })),
});
const rows = () => screen.queryAllByTestId('live-run-row');
const sent = (type: string) => posted.filter(m => JSON.stringify(m).includes(`"${type}"`)).map(m => JSON.stringify(m));

beforeEach(() => {
  boardReady.value = true;
  liveRuns.value = [];
  posted.length = 0;
});
afterEach(cleanup);

describe('board lists live check runs with Overrule and Stop', () => {
  it('asks the host on mount', () => {
    render(ActivityPanel, { props: { events: [] } });
    expect(sent('loadLiveRuns')).toHaveLength(1);
  });

  it('one row per run with pid and both buttons; none when empty', async () => {
    render(ActivityPanel, { props: { events: [] } });
    acceptLiveRuns(frame([]));
    await Promise.resolve();
    expect(rows()).toHaveLength(0);
    acceptLiveRuns(frame([4242, 5151]));
    await Promise.resolve();
    expect(rows()).toHaveLength(2);
    for (const [i, pid] of [4242, 5151].entries()) {
      const t = rows()[i]!.textContent ?? '';
      expect(t).toContain(String(pid));
      expect(t).toContain(`check-${pid}`);
      expect(rows()[i]!.querySelectorAll('button')).toHaveLength(2);
    }
  });

  it('Overrule and Stop send the word for that pid only', async () => {
    render(ActivityPanel, { props: { events: [] } });
    acceptLiveRuns(frame([4242, 5151]));
    await Promise.resolve();
    await fireEvent.click(screen.getAllByRole('button', { name: /overrule/i })[1]!);
    await fireEvent.click(screen.getAllByRole('button', { name: /stop/i })[0]!);
    const c = sent('controlLiveRun');
    expect(c).toHaveLength(2);
    expect(c[0]).toContain('"pid":5151');
    expect(c[0]).toContain('"word":"overrule"');
    expect(c[1]).toContain('"pid":4242');
    expect(c[1]).toContain('"word":"stop"');
  });

  it('other frames are ignored', () => {
    expect(acceptLiveRuns({ type: 'recipes', recipes: [], root: '/r' })).toBe(false);
  });
});
