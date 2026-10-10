// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { resetInFlight } = await import('./in-flight');
const { default: LaneStepRow } = await import('./components/LaneStepRow.vue');

/**
 * A ROW THAT SAYS IT IS OFF CAN BE SWITCHED BACK ON (msg:xwq7t2fr7bzyx3ki081u): "Says switched off,
 * and off button is active, while on button is not." The pair keyed off the row's own flag while
 * the pill also reads off for a switched-off account, so the two disagreed.
 */
const profile = { name: 'work', backend: 'claude' } as Profile;

const mount = (step: LaneStep, switchedOff: string[]) =>
  render(LaneStepRow, {
    props: {
      dev: undefined,
      role: 'task',
      lane: 'task worker',
      index: 0,
      step,
      draftProfile: '',
      profiles: [profile],
      models: [],
      switchedOff,
      running: undefined,
      count: 1,
      offline: false,
    },
  });

const offButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /chain off$/ });
const onButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /chain back on/ });

afterEach(() => {
  cleanup();
  resetInFlight();
});

describe('the on/off pair of a switched-off lane row', () => {
  it('lets a row switched off be switched back on, with Off marking the state', async () => {
    const view = mount({ profile: 'work', model: 'opus', off: true }, []);

    expect(screen.getByText('switched off')).toBeTruthy();
    expect(onButton().disabled).toBe(false);
    expect(onButton().getAttribute('aria-pressed')).toBe('false');
    expect(offButton().disabled).toBe(true);
    expect(offButton().getAttribute('aria-pressed')).toBe('true');

    await fireEvent.click(onButton());
    expect(view.emitted('off')).toEqual([[false]]);
  });

  it('lets a row on a switched-off account be switched back on, by switching the account on', async () => {
    const view = mount({ profile: 'work', model: 'opus' }, ['work']);

    expect(screen.getByText('account switched off')).toBeTruthy();
    expect(onButton().disabled).toBe(false);
    expect(onButton().getAttribute('aria-pressed')).toBe('false');
    expect(offButton().disabled).toBe(true);
    expect(offButton().getAttribute('aria-pressed')).toBe('true');

    await fireEvent.click(onButton());
    expect(view.emitted('account')).toEqual([['work']]);
    expect(view.emitted('off')).toBeUndefined();
  });

  it('marks On as the state of a row that runs', () => {
    mount({ profile: 'work', model: 'opus' }, []);

    expect(onButton().disabled).toBe(true);
    expect(onButton().getAttribute('aria-pressed')).toBe('true');
    expect(offButton().disabled).toBe(false);
    expect(offButton().getAttribute('aria-pressed')).toBe('false');
  });
});
