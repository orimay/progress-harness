// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityEvent, HostMessage } from '../shared/protocol.ts';

const posted: unknown[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (m: unknown) => posted.push(m) }));
const { boardReady } = await import('./boot.ts');
const { acceptAutoRevisions, autoRevisions } = await import('./auto-revisions.ts');
const { default: ActivityPanel } = await import('./components/ActivityPanel.vue');

const events: ActivityEvent[] = [{ id: 'a', at: '2026-11-07T08:00:00.000Z', kind: 'progress', text: 'built it' }];
const frame = (failed: boolean[]): HostMessage => ({
  type: 'autoRevisions',
  root: '/r',
  revisions: failed.map((f, i) => ({
    op: `op${i}`, scope: '', version: i + 2, reason: `reason ${i}`, source: 'learn', failed: f,
    at: `2026-11-07T09:0${i}:00.000Z`,
  })),
});
const row = (text: string): HTMLElement => {
  const r = screen.getAllByRole('listitem').find(x => x.textContent?.includes(text));
  if (!r) throw new Error(`no row ${text}`);
  return r;
};

beforeEach(() => {
  boardReady.value = true;
  autoRevisions.value = [];
  posted.length = 0;
});
afterEach(cleanup);

describe('activity feed shows automatic recipe revisions', () => {
  it('asks the host for them on mount', () => {
    render(ActivityPanel, { props: { events } });
    expect(JSON.stringify(posted)).toContain('loadAutoRevisions');
  });

  it('shows op, version and reason beside the other lines', async () => {
    render(ActivityPanel, { props: { events } });
    acceptAutoRevisions(frame([false]));
    await Promise.resolve();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(row('reason 0').textContent).toMatch(/op0.*v2/);
    expect(row('built it').textContent).not.toContain('reason');
  });

  it('paints failure-driven ones louder, and only those', async () => {
    render(ActivityPanel, { props: { events } });
    acceptAutoRevisions(frame([true, false]));
    await Promise.resolve();
    expect(row('reason 0').className).toContain('activity-loud');
    expect(row('reason 1').className).not.toContain('activity-loud');
    expect(row('built it').className).not.toContain('activity-loud');
  });

  it('ignores other frames and an empty list adds nothing', async () => {
    expect(acceptAutoRevisions({ type: 'recipes', recipes: [], root: '/r' })).toBe(false);
    render(ActivityPanel, { props: { events } });
    acceptAutoRevisions(frame([]));
    await Promise.resolve();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });
});
