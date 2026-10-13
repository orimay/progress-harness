// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FolderTab, TrackerRootOption, WebviewIntent } from '../shared/protocol.ts';
import FolderTabStrip from './components/FolderTabStrip.vue';
import { rootIntent, rootOptions, rootTitle, rootTrackerChip, rootWhere } from './useBoard.ts';

/**
 * The + menu's suggestions: nearby folders holding a `.guide` (`snapshot.roots`) that are not open
 * as a tab yet. What a row MEANS is asserted on the pure helpers; what the menu PAINTS and SENDS is
 * asserted on the mounted strip, reached by role and name.
 */

const root = (over: Partial<TrackerRootOption>): TrackerRootOption => ({
  dir: '/w',
  kind: 'current',
  distance: 0,
  hasTracker: true,
  label: 'w',
  rel: '.',
  ...over,
});

const tab = (over: Partial<FolderTab>): FolderTab => ({
  root: '/w',
  name: 'w',
  renamed: false,
  preview: false,
  active: false,
  working: false,
  supervised: false,
  questions: null,
  answers: null,
  ...over,
});

const ROOTS = [
  root({ dir: '/w/apps', kind: 'current', label: 'apps', rel: '.', hasTracker: false }),
  root({ dir: '/w', kind: 'parent', distance: 1, label: 'w', rel: '..' }),
  root({ dir: '/w/apps/client', kind: 'child', distance: 1, label: 'client', rel: 'client' }),
  root({ dir: '/w/apps/api', kind: 'child', distance: 1, label: 'api', rel: 'api' }),
];

const TABS = [
  tab({ root: '/w/apps', name: 'apps', active: true }),
  tab({ root: '/w/apps/api', name: 'api' }),
];

afterEach(cleanup);

describe('suggestion rows', () => {
  it("offers only folders with a tracker that are not a tab yet, in the host's order", () => {
    expect(rootOptions(ROOTS, TABS).map(r => r.value)).toEqual(['/w', '/w/apps/client']);
  });

  it('offers nothing when every tracker nearby is already open', () => {
    expect(rootOptions(ROOTS, [...TABS, tab({ root: '/w' }), tab({ root: '/w/apps/client' })])).toEqual(
      [],
    );
  });

  it('says where each folder is, in words', () => {
    expect(rootWhere(ROOTS[0])).toBe('this folder');
    expect(rootWhere(ROOTS[1])).toBe('1 level up');
    expect(rootWhere(root({ kind: 'parent', distance: 2 }))).toBe('2 levels up');
    expect(rootWhere(ROOTS[2])).toBe('1 level down');
    expect(rootWhere(root({ kind: 'child', distance: 3 }))).toBe('3 levels down');
  });

  it('gives the relation chip a tooltip — never a bare word', () => {
    for (const row of rootOptions(ROOTS, [])) {
      expect(row.where.label.length).toBeGreaterThan(0);
      expect(row.where.title.length).toBeGreaterThan(20);
    }
  });

  it('spells out what "no tracker yet" means, including that nothing was created', () => {
    const chip = rootTrackerChip(root({ dir: '/w/apps', hasTracker: false }));
    expect(chip.label).toBe('no tracker yet');
    expect(chip.title).toContain('/w/apps/.guide');
    expect(chip.title).toContain('nothing is created until you add a task');
  });

  it("names the absolute path in a row's hover text, because that is what is being chosen", () => {
    expect(rootTitle(ROOTS[2])).toContain('/w/apps/client');
    expect(rootOptions(ROOTS, [])[1].title).toBe(rootTitle(ROOTS[2]));
  });

  it('shows the relative path alongside the folder name so siblings are distinguishable', () => {
    const rows = rootOptions(
      [
        root({ dir: '/w/a/lib', kind: 'child', distance: 2, label: 'lib', rel: 'a/lib' }),
        root({ dir: '/w/b/lib', kind: 'child', distance: 2, label: 'lib', rel: 'b/lib' }),
      ],
      [],
    );
    expect(rows.map(r => r.detail)).toEqual(['a/lib — /w/a/lib', 'b/lib — /w/b/lib']);
  });
});

describe('setTrackerRoot intent', () => {
  it('carries the folder the user picked', () => {
    expect(rootIntent('/w/apps', '/w')).toEqual({ type: 'setTrackerRoot', dir: '/w' });
  });

  it('sends nothing when the folder is already the one on screen', () => {
    expect(rootIntent('/w/apps', '/w/apps')).toBeNull();
    expect(rootIntent('/w/apps', '')).toBeNull();
  });
});

describe('the + menu', () => {
  const mount = (roots?: TrackerRootOption[]) => {
    const send = vi.fn<(i: WebviewIntent) => void>();
    render(FolderTabStrip, { props: { tabs: TABS, roots, send } });
    return { send, add: screen.getByRole('button', { name: 'Add folder' }) };
  };

  it('opens the folder dialog straight away when there is nothing to suggest', async () => {
    const { send, add } = mount(ROOTS.slice(0, 1));
    expect(add.getAttribute('aria-haspopup')).toBeNull();
    await fireEvent.click(add);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'addFolderTab' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('lists the nearby trackers not open yet, then the dialog, focusing the first', async () => {
    const { send, add } = mount(ROOTS);
    expect(add.getAttribute('aria-haspopup')).toBe('menu');
    expect(add.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(add);
    expect(add.getAttribute('aria-expanded')).toBe('true');
    const items = screen.getAllByRole('menuitem');
    expect(items.map(i => i.getAttribute('aria-label') ?? i.textContent?.trim())).toEqual([
      'w — 1 level up, /w',
      'client — 1 level down, /w/apps/client',
      'Open a folder…',
    ]);
    expect(document.activeElement).toBe(items[0]);
    expect(send).not.toHaveBeenCalled();
  });

  it('opens a picked suggestion as the active tab', async () => {
    const { send, add } = mount(ROOTS);
    await fireEvent.click(add);
    await fireEvent.click(screen.getByRole('menuitem', { name: /client/ }));
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'setTrackerRoot', dir: '/w/apps/client' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('still reaches the folder dialog from the menu', async () => {
    const { send, add } = mount(ROOTS);
    await fireEvent.click(add);
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Open a folder…' }));
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'addFolderTab' });
  });

  it('moves with the arrow keys, wrapping, and Escape closes it back onto +', async () => {
    const { send, add } = mount(ROOTS);
    await fireEvent.click(add);
    const items = screen.getAllByRole('menuitem');
    await fireEvent.keyDown(items[0], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[2]);
    await fireEvent.keyDown(items[2], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    await fireEvent.keyDown(items[0], { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(add);
    expect(send).not.toHaveBeenCalled();
  });
});
