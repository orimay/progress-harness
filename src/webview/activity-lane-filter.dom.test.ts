// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityEvent } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { boardReady } = await import('./boot.ts');
const { default: ActivityPanel } = await import('./components/ActivityPanel.vue');

/**
 * USER, 2026-10-20: "In progress log it is not clear what lane the messages come from and no way
 * to filter them". Every line names its lane, and one lane can be picked and cleared.
 */

const at = '2026-10-20T08:00:00.000Z';
const events: ActivityEvent[] = [
  { id: 'a', at, kind: 'progress', lane: 'task', text: 'built the panel' },
  { id: 'b', at, kind: 'finding', lane: 'validate', text: 're-ran the suite' },
  { id: 'c', at, kind: 'system', lane: 'supervisor', text: 'judged the run' },
  { id: 'd', at, kind: 'worker', lane: 'triage', text: 'filed a message' },
  { id: 'e', at, kind: 'system', text: 'board switched folder' },
];

const rows = (): string[] => screen.queryAllByRole('listitem').map(r => r.textContent ?? '');
const laneOf = (text: string): string => {
  const row = screen.getAllByRole('listitem').find(r => r.textContent?.includes(text));
  if (!row) throw new Error(`no row for ${text}`);
  return within(row).getByLabelText(/^lane:/).textContent?.trim() ?? '';
};
const lanes = (): HTMLElement => screen.getByRole('group', { name: /lane/i });

beforeEach(() => {
  boardReady.value = true;
});
afterEach(cleanup);

describe('the progress log names and filters lanes', () => {
  it('labels every line with its lane, and a line with none as the harness', () => {
    render(ActivityPanel, { props: { events } });
    expect(laneOf('built the panel')).toBe('task');
    expect(laneOf('re-ran the suite')).toBe('validate');
    expect(laneOf('judged the run')).toBe('supervisor');
    expect(laneOf('filed a message')).toBe('triage');
    expect(laneOf('board switched folder')).toBe('harness');
  });

  it('keeps the kind visible beside the lane', () => {
    render(ActivityPanel, { props: { events } });
    const row = screen.getAllByRole('listitem').find(r => r.textContent?.includes('re-ran the suite'));
    expect(row?.textContent).toMatch(/finding/i);
  });

  it('shows only the picked lane, and all lines again once cleared', async () => {
    render(ActivityPanel, { props: { events } });
    expect(screen.queryByRole('button', { name: /clear lane filter/i })).toBeNull();
    await fireEvent.click(within(lanes()).getByRole('button', { name: /^validate/i }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain('re-ran the suite');

    // Picking another lane replaces the first; it does not add to it.
    await fireEvent.click(within(lanes()).getByRole('button', { name: /^harness/i }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain('board switched folder');

    await fireEvent.click(screen.getByRole('button', { name: /clear lane filter/i }));
    expect(rows()).toHaveLength(5);
    expect(screen.queryByRole('button', { name: /clear lane filter/i })).toBeNull();
  });

  it('pressing the picked lane again clears it', async () => {
    render(ActivityPanel, { props: { events } });
    const task = (): HTMLElement => within(lanes()).getByRole('button', { name: /^task/i });
    await fireEvent.click(task());
    expect(rows()).toHaveLength(1);
    await fireEvent.click(task());
    expect(rows()).toHaveLength(5);
  });

  it('offers only lanes that have lines', () => {
    render(ActivityPanel, { props: { events: events.filter(e => e.lane === 'task') } });
    expect(within(lanes()).queryByRole('button', { name: /^validate/i })).toBeNull();
    expect(within(lanes()).getByRole('button', { name: /^task/i })).toBeTruthy();
  });
});
