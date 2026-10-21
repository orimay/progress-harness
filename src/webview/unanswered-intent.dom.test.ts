// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostMessage } from '../shared/protocol.ts';

const posted: { type: string; id: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; id: string }) => posted.push(msg),
}));

const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { resetBoard } = await import('./board-store');
const { send } = await import('./bridge');
const { default: App } = await import('./App.vue');

/**
 * USER REPORT, 2026-10-01: "Keep seeing 'Something went wrong / the board did not answer within 35s
 * … Workers resume once the tracker is healthy.' even if everything is fine". A slow answer inside
 * the window is no error at all; a missing one says what happened and does not blame the tracker,
 * which nobody checked.
 */
const host = async (msg: HostMessage) => {
  window.dispatchEvent(new MessageEvent('message', { data: msg }));
  await vi.advanceTimersByTimeAsync(0);
};
const ackAll = async () => {
  for (const { id } of posted.splice(0)) await host({ type: 'intentSettled', id });
};
const banner = () => screen.queryByRole('button', { name: /^Retry/ });

beforeEach(async () => {
  vi.useFakeTimers();
  resetBoard();
  render(App);
  await host({ type: 'snapshot', payload: { ...EMPTY_BOARD, connected: true }, version: 1 });
  await ackAll(); // the boot intent
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  posted.length = 0;
});

describe('an intent the host is slow to answer', () => {
  it('shows no banner when the ack lands late but inside the window', async () => {
    send({ type: 'setPaused', paused: true } as never);
    await vi.advanceTimersByTimeAsync(30_000);
    await ackAll();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(banner()).toBeNull();
    expect(screen.queryByText('Something went wrong')).toBeNull();
  });

  it('says it got no answer, and not that the tracker is unhealthy, when none comes', async () => {
    send({ type: 'setPaused', paused: true } as never);
    await vi.advanceTimersByTimeAsync(36_000);
    expect(banner()).not.toBeNull();
    expect(screen.getByText('No answer yet')).toBeTruthy();
    expect(screen.getByText('no answer from the extension host within 35s')).toBeTruthy();
    expect(screen.queryByText(/tracker is healthy/)).toBeNull();
    expect(screen.queryByText('Something went wrong')).toBeNull();
  });

  /** USER REPORT, 2026-10-21: the banner stayed up although the write had landed. */
  it('removes the banner when the late ack lands after the window', async () => {
    send({ type: 'setPaused', paused: true } as never);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(screen.getByText('No answer yet')).toBeTruthy();
    await ackAll();
    expect(screen.queryByText('No answer yet')).toBeNull();
    expect(banner()).toBeNull();
  });

  it('keeps the banner while a second timed-out intent is still unanswered', async () => {
    send({ type: 'setPaused', paused: true } as never);
    send({ type: 'setPaused', paused: false } as never);
    await vi.advanceTimersByTimeAsync(35_000);
    const [first, second] = posted.splice(0);
    await host({ type: 'intentSettled', id: first!.id });
    expect(screen.getByText('No answer yet')).toBeTruthy();
    await host({ type: 'intentSettled', id: second!.id });
    expect(screen.queryByText('No answer yet')).toBeNull();
  });

  it('turns the banner into the refusal when the late answer is a refusal', async () => {
    send({ type: 'setPaused', paused: true } as never);
    await vi.advanceTimersByTimeAsync(35_000);
    const [{ id }] = posted.splice(0);
    await host({ type: 'intentFailed', id: id!, message: 'task is locked' });
    expect(screen.queryByText('No answer yet')).toBeNull();
    expect(screen.getByText('task is locked')).toBeTruthy();
  });

  /** USER NOTE, 2026-10-21: "I still see this error message, even though the harness is working". */
  it('shows no banner while the host has the intent and is still working it', async () => {
    send({ type: 'setPaused', paused: true } as never);
    const [{ id }] = posted.splice(0);
    await host({ type: 'intentReceived', id: id! });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(banner()).toBeNull();
    await host({ type: 'intentSettled', id: id! });
    expect(banner()).toBeNull();
  });

  it('ignores an ack for an id it never sent', async () => {
    send({ type: 'setPaused', paused: true } as never);
    await vi.advanceTimersByTimeAsync(35_000);
    await host({ type: 'intentSettled', id: 'never-sent' });
    expect(screen.getByText('No answer yet')).toBeTruthy();
  });

  it('still names the tracker when the host reports the tracker itself failing', async () => {
    await host({ type: 'error', message: 'snapshot failed: connection refused' });
    expect(screen.getByText('snapshot failed: connection refused')).toBeTruthy();
    expect(screen.getByText('Workers resume once the tracker is healthy.')).toBeTruthy();
  });
});
