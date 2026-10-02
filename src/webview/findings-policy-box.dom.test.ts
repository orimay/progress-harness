// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { default: FindingsTab } = await import('./components/FindingsTab.vue');

/**
 * THE CAPTURE POLICY BOX FITS ITS SAVED TEXT ON LOAD. happy-dom lays nothing out, so a textarea's
 * `scrollHeight` is stubbed to what a browser would report: 20px per line of its value. The box is
 * sized to its content when its inline height equals that.
 */
const LINE = 20;
const contentHeight = (text: string) => `${text.split('\n').length * LINE}px`;

beforeAll(() => {
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return this.value.split('\n').length * LINE;
    },
  });
  boardReady.value = true;
});
afterAll(() => {
  delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
  boardReady.value = false;
});
afterEach(cleanup);

const LONG = ['fix bugs', 'ignore improvements', 'keep failing tests', 'drop leftovers', 'ask about the rest', 'nothing else'].join('\n');
const board = (policy: string): BoardSnapshot => ({ ...EMPTY_BOARD, findingSettings: { autoaccept: false, policy } });
const box = () => screen.getByLabelText<HTMLTextAreaElement>('Capture policy');

describe('the capture policy box', () => {
  it('is as tall as a long saved policy the moment the tab mounts', async () => {
    render(FindingsTab, { props: { snapshot: board(LONG), send: () => undefined } });
    await nextTick();
    expect(box().value).toBe(LONG);
    expect(box().style.height).toBe(contentHeight(LONG));
  });

  it('grows to a saved policy that arrives after mount', async () => {
    const view = render(FindingsTab, { props: { snapshot: board(''), send: () => undefined } });
    await nextTick();
    await view.rerender({ snapshot: board(LONG), send: () => undefined });
    await nextTick();
    expect(box().style.height).toBe(contentHeight(LONG));
  });

  it('still resizes as the user types', async () => {
    render(FindingsTab, { props: { snapshot: board(LONG), send: () => undefined } });
    await nextTick();
    const typed = `${LONG}\none more\nand another`;
    await fireEvent.update(box(), typed);
    await nextTick();
    expect(box().style.height).toBe(contentHeight(typed));
  });
});
