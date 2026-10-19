// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LimitView, WebviewIntent } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { boardReady } from './boot';
import { now } from './clock';
import ProfilesTab from './components/ProfilesTab.vue';
import RightNowPanel from './components/RightNowPanel.vue';

/**
 * RETRY ON EVERY OFF MODEL — user message, 2026-10-19: "We need a button to retry model (e.g. if I
 * get more tokens)." The board's out-of-budget list and the Profiles tab carry the same button.
 */

const at = 1_790_811_000_000;

const limits: LimitView[] = [
  {
    profile: 'OC',
    kind: 'usage',
    raw: 'Rate limit exceeded',
    until: at + 30 * 60_000,
    lanes: ['task'],
    stopped: ['task'],
    models: [
      { model: 'opencode/big-pickle', until: at + 30 * 60_000 },
      { model: 'opencode/muse-spark', until: at + 10 * 60_000 },
    ],
  },
  { profile: 'claude:work', kind: 'session', raw: 'session limit', until: at + 60 * 60_000, lanes: [], stopped: [], models: [] },
];

const lane = (l: LimitView[] = limits) => ({ ...EMPTY_BOARD.lane, limits: l });

beforeEach(() => {
  now.value = at;
  boardReady.value = true;
});
afterEach(cleanup);

const retryButtons = (c: Element) =>
  [...c.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent?.trim() === 'Retry');

describe('the board outline of off models', () => {
  const panel = (l = lane()) =>
    render(RightNowPanel, { props: { lane: l, agents: [], tasks: [], counts: EMPTY_BOARD.counts } });

  it('puts one Retry button on each off model, account-wide caps included', () => {
    const { container } = panel();
    const rows = [...container.querySelectorAll('ul > li')].filter(li => /back in/.test(li.textContent ?? ''));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(retryButtons(row)).toHaveLength(1);
  });

  it('names the account and full model id the press is about', async () => {
    const { container, emitted } = panel();
    const [pickle, , work] = retryButtons(container);
    await fireEvent.click(pickle);
    await fireEvent.click(work);
    expect(emitted().retryModel).toEqual([
      [{ profile: 'OC', model: 'opencode/big-pickle' }],
      [{ profile: 'claude:work', model: '' }],
    ]);
  });

  it('shows no Retry button when nothing is off', () => {
    const { container } = panel(lane([]));
    expect(retryButtons(container)).toHaveLength(0);
  });
});

describe('the Profiles tab', () => {
  const tab = (l = lane()) => {
    const send = vi.fn<(i: WebviewIntent) => void>();
    const r = render(ProfilesTab, { props: { snapshot: { ...EMPTY_BOARD, lane: l }, send } });
    return { ...r, send };
  };

  it('lists each off model with its return time and a Retry button', () => {
    const { getByRole } = tab();
    const section = getByRole('region', { name: 'Models out of tokens' });
    const rows = [...section.querySelectorAll('li')].map(li => li.textContent?.replace(/\s+/g, ' ').trim());
    expect(rows).toEqual([
      expect.stringMatching(/^OC · big-pickle · back in 30m \(\d\d:\d\d\)\s*Retry$/),
      expect.stringMatching(/^OC · muse-spark · back in 10m \(\d\d:\d\d\)\s*Retry$/),
      expect.stringMatching(/^claude:work · every model · back in 1h \(\d\d:\d\d\)\s*Retry$/),
    ]);
  });

  it('sends the same retryModel intent the board does', async () => {
    const { container, send } = tab();
    const [, spark, work] = retryButtons(container);
    await fireEvent.click(spark);
    await fireEvent.click(work);
    expect(send.mock.calls).toEqual([
      [{ type: 'retryModel', profile: 'OC', model: 'opencode/muse-spark' }],
      [{ type: 'retryModel', profile: 'claude:work' }],
    ]);
  });

  it('has no out-of-tokens section when nothing is off', () => {
    const { queryByRole, container } = tab(lane([]));
    expect(queryByRole('region', { name: 'Models out of tokens' })).toBeNull();
    expect(retryButtons(container)).toHaveLength(0);
  });
});
