// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * THE CAPTURE BOX STOPS GROWING AT TWICE ITS INITIAL HEIGHT (msg:zgf5qgbnj8cne6j8y0us): _"Describe
 * a new task..." input grows indefinitely, occupying the whole space. It may be allowed to grow,
 * but not as much. Maybe 2x the initial height (of three buttons)?_ The button column is 108px, so
 * the cap is 216px.
 *
 * happy-dom lays nothing out, so the box answers the way a real one does in Chromium: 20px a line
 * plus 12px of padding, never under its `min-h-[108px]` less the 2px border, and 2px of border
 * between `offsetHeight` and `clientHeight`.
 */
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^New task/ });

const type = async (lines: number) => {
  const el = box();
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => Math.max(106, el.value.split('\n').length * 20 + 12),
  });
  Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => 2 });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 0 });
  await fireEvent.update(el, Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join('\n'));
};

beforeEach(() => {
  boardReady.value = true;
  render(TasksTab, { props: { snapshot: EMPTY_BOARD, send: () => undefined } });
});
afterEach(cleanup);

describe('the Tasks-tab capture box height', () => {
  it('stays at the 108px button column for one line, without scrolling', async () => {
    await type(1);
    expect(box().style.height).toBe('108px');
    expect(box().style.overflowY).toBe('');
  });

  it('grows with a few lines, still without scrolling', async () => {
    await type(8);
    expect(box().style.height).toBe('174px');
    expect(box().style.overflowY).toBe('');
  });

  it('stops at 216px on many lines and scrolls inside itself', async () => {
    await type(60);
    expect(box().style.height).toBe('216px');
    expect(box().style.overflowY).toBe('auto');
  });

  it('stops scrolling again once the text fits under the cap', async () => {
    await type(60);
    await type(3);
    expect(box().style.height).toBe('108px');
    expect(box().style.overflowY).toBe('');
  });
});
