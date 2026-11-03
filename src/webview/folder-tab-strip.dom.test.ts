// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FolderTab, WebviewIntent } from '../shared/protocol.ts';
import FolderTabStrip from './components/FolderTabStrip.vue';
import { controlKey, resetInFlight, trackInFlight } from './in-flight';

/**
 * THE FOLDER TAB STRIP, mounted: what it paints for `snapshot.tabs` and which intent each gesture
 * sends. Everything is reached by role and name — the strip has no test hooks.
 */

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

const TWO = [
  tab({ root: '/w/apps', name: 'apps', active: true }),
  tab({ root: '/w/client', name: 'client' }),
];

const mount = (tabs: FolderTab[] = TWO) => {
  const send = vi.fn<(i: WebviewIntent) => void>();
  const view = render(FolderTabStrip, { props: { tabs, send } });
  return { send, ...view };
};

const middleClick = (el: Element) =>
  fireEvent(el, new MouseEvent('auxclick', { button: 1, bubbles: true }));

afterEach(() => {
  cleanup();
  resetInFlight();
});

describe('the folder tab strip', () => {
  it('paints one tab per open folder, the active one selected', () => {
    mount();
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(screen.getByRole('tab', { name: /apps/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: /client/ }).getAttribute('aria-selected')).toBe('false');
  });

  it('switches folder on a click, and does nothing for the tab already active', async () => {
    const { send } = mount();
    await fireEvent.click(screen.getByRole('tab', { name: /client/ }));
    expect(send).toHaveBeenCalledWith({ type: 'setTrackerRoot', dir: '/w/client' });
    send.mockClear();
    await fireEvent.click(screen.getByRole('tab', { name: /apps/ }));
    expect(send).not.toHaveBeenCalled();
  });

  it('shows the clicked folder as open, with a spinner, before the host answers', async () => {
    let answer = () => {};
    trackInFlight(
      controlKey('setTrackerRoot', '/w/client'),
      () => new Promise<void>(r => (answer = r)),
    );
    const { send } = mount();
    const client = screen.getByRole('tab', { name: /client/ });
    expect(client.getAttribute('aria-selected')).toBe('true');
    expect(client.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('tab', { name: /apps/ }).getAttribute('aria-selected')).toBe('false');
    // A second click on the folder already being opened is a no-op.
    await fireEvent.click(client);
    expect(send).not.toHaveBeenCalled();
    answer();
    await new Promise(r => setTimeout(r));
    expect(client.getAttribute('aria-selected')).toBe('false');
  });

  it('adds a folder from the + button and from a middle-click on the empty strip', async () => {
    const { send } = mount();
    await fireEvent.click(screen.getByRole('button', { name: 'Add folder' }));
    expect(send).toHaveBeenLastCalledWith({ type: 'addFolderTab' });
    send.mockClear();
    await middleClick(screen.getByRole('tablist'));
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'addFolderTab' });
  });

  it('closes a tab from its × and from a middle-click on it', async () => {
    const { send } = mount();
    await fireEvent.click(screen.getByRole('button', { name: 'Close client' }));
    expect(send).toHaveBeenLastCalledWith({ type: 'closeFolderTab', root: '/w/client' });
    send.mockClear();
    await middleClick(screen.getByRole('tab', { name: /apps/ }));
    // The strip's own middle-click (add a folder) must not fire as well.
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'closeFolderTab', root: '/w/apps' });
  });

  it('offers no way to close the last tab', async () => {
    const { send } = mount([tab({ root: '/w', name: 'w', active: true })]);
    expect(screen.queryByRole('button', { name: /^Close/ })).toBeNull();
    const only = screen.getByRole('tab', { name: /w/ });
    await middleClick(only);
    await fireEvent.keyDown(only, { key: 'Delete' });
    expect(send).not.toHaveBeenCalled();
  });

  it('renames inline: Enter saves the new name', async () => {
    const { send } = mount();
    await fireEvent.dblClick(screen.getByRole('tab', { name: /client/ }));
    const input = screen.getByRole('textbox', { name: /Rename tab client/ });
    await fireEvent.update(input, 'Client App');
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'renameFolderTab',
      root: '/w/client',
      name: 'Client App',
    });
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('renames from the keyboard too (F2), and Escape sends nothing', async () => {
    const { send } = mount();
    await fireEvent.keyDown(screen.getByRole('tab', { name: /apps/ }), { key: 'F2' });
    const input = screen.getByRole('textbox', { name: /Rename tab apps/ });
    await fireEvent.update(input, 'something else');
    await fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('sends a blank name to reset a renamed tab', async () => {
    const { send } = mount([
      tab({ root: '/w/apps', name: 'Mine', renamed: true, active: true }),
      tab({ root: '/w/client', name: 'client' }),
    ]);
    await fireEvent.dblClick(screen.getByRole('tab', { name: /Mine/ }));
    const input = screen.getByRole('textbox', { name: /Rename tab Mine/ });
    await fireEvent.update(input, '  ');
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'renameFolderTab',
      root: '/w/apps',
      name: '',
    });
  });

  it('shows the full folder path in a tooltip on hover and on keyboard focus', async () => {
    mount();
    const client = screen.getByRole('tab', { name: /client/ });
    expect(screen.queryByRole('tooltip')).toBeNull();

    await fireEvent.mouseEnter(client);
    expect(screen.getByRole('tooltip').textContent).toContain('/w/client');
    expect(client.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id);
    await fireEvent.mouseLeave(client);
    expect(screen.queryByRole('tooltip')).toBeNull();

    await fireEvent.focus(screen.getByRole('tab', { name: /apps/ }));
    expect(screen.getByRole('tooltip').textContent).toContain('/w/apps');
  });

  it('writes a preview tab in italics and pins it on a double-click', async () => {
    const { send } = mount([
      tab({ root: '/w/apps', name: 'apps', active: true }),
      tab({ root: '/w/client', name: 'client', preview: true }),
    ]);
    const preview = screen.getByRole('tab', {
      name: 'client — no agent working, preview — double-click to pin',
    });
    expect(preview.querySelector('.italic')?.textContent).toBe('client');
    expect(screen.getByRole('tab', { name: /apps/ }).querySelector('.italic')).toBeNull();

    await fireEvent.dblClick(preview);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'pinFolderTab', root: '/w/client' });
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('says in words whether an agent is working and how many questions are open', () => {
    mount([
      tab({ root: '/w/apps', name: 'apps', active: true, working: true, questions: 2 }),
      tab({ root: '/w/client', name: 'client', questions: 1 }),
      tab({ root: '/w/idle', name: 'idle', questions: 0 }),
    ]);
    const named = (name: string) => screen.getByRole('tab', { name });
    expect(named('apps — agent working, 2 open questions').textContent).toContain('2?');
    expect(named('client — no agent working, 1 open question').textContent).toContain('1?');
    expect(named('idle — no agent working').textContent).not.toContain('?');
  });

  // msg:fk2xfmwv61jln43g7j0o — a folder whose lanes cannot start says why on its tab, even in the background.
  it('says why a folder\'s lanes are not starting', () => {
    mount([
      tab({ root: '/w/apps', name: 'apps', active: true }),
      tab({ root: '/w/client', name: 'client', blocked: 'another editor window is working this folder' }),
    ]);
    const named = (name: string) => screen.getByRole('tab', { name });
    expect(
      named('client — no agent working, lanes not starting: another editor window is working this folder')
        .textContent,
    ).toContain('!');
    expect(named('apps — no agent working').textContent).not.toContain('!');
  });

  // msg:xmy6fihujj8pzrwx0vi4 — the folder tab counts answers waiting to be read, as it counts questions.
  it('counts the answers ready in each folder beside its questions', () => {
    mount([
      tab({ root: '/w/apps', name: 'apps', active: true, questions: 1, answers: 2 }),
      tab({ root: '/w/client', name: 'client', answers: 1 }),
      tab({ root: '/w/idle', name: 'idle', answers: 0 }),
    ]);
    const named = (name: string) => screen.getByRole('tab', { name });
    expect(named('apps — no agent working, 1 open question, 2 answers ready').textContent).toContain('2↩');
    expect(named('client — no agent working, 1 answer ready').textContent).toContain('1↩');
    expect(named('idle — no agent working').textContent).not.toContain('↩');
  });

  // msg:mqleovkkk8px95934opb — a background folder's flow counts are kept fresh and read on its tab.
  it('says how many tasks stand open, active and validating in each folder', () => {
    mount([
      tab({ root: '/w/apps', name: 'apps', active: true }),
      tab({ root: '/w/client', name: 'client', working: true, flow: { open: 3, active: 1, validating: 0 } }),
      tab({ root: '/w/new', name: 'new', flow: null }),
    ]);
    screen.getByRole('tab', { name: 'client — agent working, 3 open, 1 active, 0 validating' });
    screen.getByRole('tab', { name: 'new — no agent working' });
  });

  // The tab's dot is the folder's lane dot in small: violet while a lane is under supervision —
  // even once that lane's worker has ended — green while a worker runs, a hollow ring when idle.
  it('paints its dot violet when a lane is under supervision, green when working, a ring when idle', () => {
    mount([
      tab({ root: '/w/watched', name: 'watched', active: true, supervised: true }),
      tab({ root: '/w/busy', name: 'busy', working: true }),
      tab({ root: '/w/idle', name: 'idle' }),
    ]);
    const dot = (name: RegExp) =>
      screen.getByRole('tab', { name }).querySelector('[aria-hidden="true"]')!.classList;
    expect([...dot(/^watched/)]).toContain('bg-violet-400');
    expect([...dot(/^watched/)]).not.toContain('bg-emerald-400');
    expect([...dot(/^busy/)]).toContain('bg-emerald-400');
    expect([...dot(/^busy/)]).not.toContain('bg-violet-400');
    expect([...dot(/^idle/)]).toEqual(expect.arrayContaining(['border', 'border-zinc-450']));
    expect([...dot(/^idle/)].some(c => c.startsWith('bg-'))).toBe(false);
    expect(screen.getByRole('tab', { name: /^watched/ }).getAttribute('aria-label')).toBe(
      'watched — no agent working, under supervision',
    );
  });

  it('paints a paused folder blue and a stopped one red, and names the state', () => {
    mount([
      tab({ root: '/w/run', name: 'run', active: true, working: true, state: 'running' }),
      tab({ root: '/w/held', name: 'held', working: true, supervised: true, state: 'paused' }),
      tab({ root: '/w/off', name: 'off', state: 'stopped' }),
    ]);
    const dot = (name: RegExp) => [
      ...screen.getByRole('tab', { name }).querySelector('[aria-hidden="true"]')!.classList,
    ];
    expect(dot(/^run/)).toContain('bg-emerald-400');
    expect(dot(/^held/)).toContain('bg-sky-400');
    expect(dot(/^held/).filter(c => c.startsWith('bg-'))).toEqual(['bg-sky-400']);
    expect(dot(/^off/)).toContain('bg-rose-400');
    expect(dot(/^off/)).not.toContain('border');
    expect(screen.getByRole('tab', { name: /^held/ }).getAttribute('aria-label')).toMatch(/paused/);
    expect(screen.getByRole('tab', { name: /^off/ }).getAttribute('aria-label')).toMatch(/stopped/);
    expect(screen.getByRole('tab', { name: /^run/ }).getAttribute('aria-label')).not.toMatch(
      /paused|stopped/,
    );
  });

  it('moves focus between tabs with the arrow keys, wrapping at the ends', async () => {
    mount();
    const apps = screen.getByRole('tab', { name: /apps/ });
    apps.focus();
    await fireEvent.keyDown(apps, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /client/ }));
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(apps);
  });
});
