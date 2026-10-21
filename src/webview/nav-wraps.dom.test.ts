// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, expect, it, vi } from 'vitest';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: App } = await import('./App.vue');

/**
 * EVERY TAB IN SIGHT (msg:qux8b27nfnqwtfn2rsbs): "tasks are also important, not only board,
 * questions and answers ... make these tabs wrap, so that the user could see them all at all
 * times". A narrow panel wraps the tab row onto more lines; it never hides tabs behind a scroll.
 */
afterEach(cleanup);

it('wraps the tab row instead of scrolling it sideways', () => {
  render(App);
  const nav = screen.getByRole('navigation', { name: 'Sections of the Progress panel' });
  const classes = nav.className.split(/\s+/);
  expect(classes).toContain('flex-wrap');
  expect(classes).not.toContain('overflow-x-auto');
  expect(classes).not.toContain('overflow-x-scroll');
});
