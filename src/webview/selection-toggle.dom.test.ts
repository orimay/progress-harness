// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it } from 'vitest';
import SelectionToggle from './components/SelectionToggle.vue';
import {
  acceptEditorSelection,
  editorSelection,
  includeSelection,
  selectionFlag,
} from './editor-selection';

/** The window's selection switch: off on load, one press to turn on, and a flag only when it would
 *  actually attach something. */
afterEach(() => {
  cleanup();
  includeSelection.value = false;
  editorSelection.value = null;
});

describe('SelectionToggle', () => {
  it('is off on load and sends no flag', () => {
    render(SelectionToggle);
    expect(screen.getByRole('button', { name: /Editor selection/ }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    acceptEditorSelection({ type: 'editorSelection', selection: { label: 'src/a.ts:3-4', lines: 2 } });
    expect(selectionFlag()).toEqual({});
  });

  it('on with nothing selected says so and still sends no flag', async () => {
    render(SelectionToggle);
    await fireEvent.click(screen.getByRole('button', { name: /Editor selection/ }));
    expect(screen.getByRole('button', { name: /none selected/ }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(selectionFlag()).toEqual({});
  });

  it('on with a selection names it and flags the send', async () => {
    render(SelectionToggle);
    acceptEditorSelection({ type: 'editorSelection', selection: { label: 'src/a.ts:3-4', lines: 2 } });
    await fireEvent.click(screen.getByRole('button', { name: /Editor selection/ }));
    expect(screen.getByRole('button', { name: /src\/a\.ts:3-4/ })).toBeTruthy();
    expect(selectionFlag()).toEqual({ withSelection: true });
  });

  it('ignores every other host frame', () => {
    expect(acceptEditorSelection({ type: 'error', message: 'x' })).toBe(false);
  });
});
