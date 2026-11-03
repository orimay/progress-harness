import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createGuideDir, hasGuideDir, requestStop, stopRequested } from '../tracker/db/guide-dir.ts';
import {
  ACTIVE_TAB_KEY,
  AddOutcome,
  FolderTabs,
  type FolderTabsDeps,
  OPEN_TABS_KEY,
  type TabsState,
} from './folder-tabs.ts';
import { pausedAtActivation } from './paused-default.ts';

/**
 * The open folder tabs, driven the way the host drives them: against real scratch folders (so
 * "imported" and "created" are about `.guide/` on disk), a `workspaceState` stand-in that outlives
 * the tabs object (so a reload is a second `restore` over the same state), and a session log that
 * records which folders were opened and closed.
 */

const scratch = mkdtempSync(join(tmpdir(), 'folder-tabs-'));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

let folders = 0;
function folder(opts: { tracker: boolean }): string {
  folders += 1;
  const dir = join(scratch, `f${folders}`);
  mkdirSync(dir);
  if (opts.tracker) createGuideDir(dir);
  return dir;
}

function memento(): TabsState & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: <T>(key: string) => data.get(key) as T | undefined,
    update: (key, value) => {
      data.set(key, structuredClone(value));
      return Promise.resolve();
    },
  };
}

function host(state = memento()): FolderTabsDeps & {
  state: ReturnType<typeof memento>;
  opened: string[];
  closed: string[];
} {
  const opened: string[] = [];
  const closed: string[] = [];
  return {
    state,
    opened,
    closed,
    hasTracker: hasGuideDir,
    createTracker: createGuideDir,
    open: root => {
      if (!opened.includes(root)) opened.push(root);
    },
    close: root => {
      closed.push(root);
    },
  };
}

const idle = () => ({ working: false, supervised: false, questions: null, answers: null });

describe('adding a folder', () => {
  it('imports a folder that already holds .guide, as the active tab', async () => {
    const home = folder({ tracker: true });
    const other = folder({ tracker: true });
    const deps = host();
    const tabs = FolderTabs.restore(deps, home);

    await expect(tabs.add(other)).resolves.toBe(AddOutcome.imported);

    expect(tabs.list().map(t => t.root)).toEqual([home, other]);
    expect(tabs.active).toBe(other);
    expect(deps.opened).toEqual([home, other]);
  });

  it('creates .guide in a folder that has none', async () => {
    const home = folder({ tracker: true });
    const bare = folder({ tracker: false });
    const tabs = FolderTabs.restore(host(), home);

    await expect(tabs.add(bare)).resolves.toBe(AddOutcome.created);

    expect(existsSync(join(bare, '.guide'))).toBe(true);
    expect(tabs.active).toBe(bare);
  });

  it('only switches to a folder that is already open', async () => {
    const home = folder({ tracker: true });
    const other = folder({ tracker: true });
    const deps = host();
    const tabs = FolderTabs.restore(deps, home);
    await tabs.add(other);

    await expect(tabs.add(home)).resolves.toBe(AddOutcome.activated);

    expect(tabs.list().map(t => t.root)).toEqual([home, other]);
    expect(tabs.active).toBe(home);
    expect(deps.opened).toEqual([home, other]);
  });
});

describe('closing a tab', () => {
  it('removes it, disposes its session and activates the right-hand neighbour', async () => {
    const [a, b, c] = [1, 2, 3].map(() => folder({ tracker: true }));
    const deps = host();
    const tabs = FolderTabs.restore(deps, a);
    await tabs.add(b);
    await tabs.add(c);
    await tabs.activate(b);

    await expect(tabs.close(b)).resolves.toBe(c);

    expect(tabs.list().map(t => t.root)).toEqual([a, c]);
    expect(deps.closed).toEqual([b]);
  });

  it('activates the left neighbour when the closed active tab was last', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const tabs = FolderTabs.restore(host(), a);
    await tabs.add(b);

    await expect(tabs.close(b)).resolves.toBe(a);
  });

  it('leaves the active tab alone when a background tab closes', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const tabs = FolderTabs.restore(host(), a);
    await tabs.add(b);

    await expect(tabs.close(a)).resolves.toBe(b);
    expect(tabs.active).toBe(b);
  });

  it('refuses to close the last tab', async () => {
    const a = folder({ tracker: true });
    const deps = host();
    const tabs = FolderTabs.restore(deps, a);

    await expect(tabs.close(a)).rejects.toThrow('the last open folder cannot be closed');
    expect(tabs.list().map(t => t.root)).toEqual([a]);
    expect(deps.closed).toEqual([]);
  });
});

describe('renaming a tab', () => {
  it('shows the name the user set, and the folder name again after an empty rename', async () => {
    const a = folder({ tracker: true });
    const tabs = FolderTabs.restore(host(), a);

    await tabs.rename(a, '  Harness  ');
    expect(tabs.views(idle)[0]).toMatchObject({ root: a, name: 'Harness', renamed: true });

    await tabs.rename(a, '   ');
    expect(tabs.views(idle)[0]).toMatchObject({ root: a, name: basename(a), renamed: false });
  });
});

describe('a preview tab', () => {
  it('opens unpinned, stays so when switched to again, and pins once', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const tabs = FolderTabs.restore(host(), a);

    await tabs.activate(b, true);
    expect(tabs.views(idle).map(t => t.preview)).toEqual([false, true]);

    await tabs.activate(a);
    await tabs.activate(b);
    expect(tabs.views(idle)[1]).toMatchObject({ root: b, preview: true, active: true });

    await tabs.pin(b);
    expect(tabs.views(idle)[1]).toMatchObject({ root: b, preview: false });
  });

  it('does not turn a pinned tab into a preview', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const tabs = FolderTabs.restore(host(), a);
    await tabs.add(b);

    await tabs.activate(b, true);
    expect(tabs.views(idle)[1]).toMatchObject({ root: b, preview: false });
  });

  it('keeps its preview state through a rename and a window reload', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const before = host();
    const tabs = FolderTabs.restore(before, a);
    await tabs.activate(b, true);
    await tabs.rename(b, 'Bee');

    const reloaded = FolderTabs.restore(host(before.state), a);
    expect(reloaded.list()).toEqual([{ root: a }, { root: b, name: 'Bee', preview: true }]);
  });
});

describe("a folder's view tab", () => {
  it('is kept per folder and survives a window reload', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const before = host();
    const tabs = FolderTabs.restore(before, a);
    await tabs.add(b);
    await tabs.setView(a, 'tasks');
    await tabs.setView(b, 'findings');

    const reloaded = FolderTabs.restore(host(before.state), a);
    expect(reloaded.views(idle).map(t => [t.root, t.view])).toEqual([
      [a, 'tasks'],
      [b, 'findings'],
    ]);
  });

  it('keeps the task a link opened in a folder across a reload, and drops it once the folder moves on', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const before = host();
    const tabs = FolderTabs.restore(before, a);
    await tabs.add(b);
    await tabs.setView(a, 'tasks', 'abc123');
    await tabs.setView(b, 'tasks', 'def456');
    await tabs.setView(b, 'tasks');

    const reloaded = FolderTabs.restore(host(before.state), a);
    expect(reloaded.views(idle).map(t => [t.root, t.view, t.task])).toEqual([
      [a, 'tasks', 'abc123'],
      [b, 'tasks', undefined],
    ]);
  });
});

describe('a window reload', () => {
  it('reopens the same tabs, in order, with their names and the same active tab', async () => {
    const [a, b, c] = [1, 2, 3].map(() => folder({ tracker: true }));
    const before = host();
    const tabs = FolderTabs.restore(before, a);
    await tabs.add(b);
    await tabs.add(c);
    await tabs.rename(c, 'Third');
    await tabs.activate(b);

    const after = host(before.state);
    const reloaded = FolderTabs.restore(after, a);

    expect(reloaded.list()).toEqual([{ root: a }, { root: b }, { root: c, name: 'Third' }]);
    expect(reloaded.active).toBe(b);
    expect(after.opened).toEqual([a, b, c]);
  });

  it('starts a workspace with no stored tabs on the default folder, writing nothing', () => {
    const a = folder({ tracker: false });
    const deps = host();
    const tabs = FolderTabs.restore(deps, a);

    expect(tabs.list()).toEqual([{ root: a }]);
    expect(tabs.active).toBe(a);
    expect(deps.state.data.size).toBe(0);
  });

  it('keeps a pick made before tabs existed as the active tab', () => {
    const [a, picked] = [1, 2].map(() => folder({ tracker: true }));
    const state = memento();
    state.data.set(ACTIVE_TAB_KEY, picked);

    const tabs = FolderTabs.restore(host(state), a);

    expect(tabs.list()).toEqual([{ root: picked }]);
    expect(tabs.active).toBe(picked);
  });

  it('drops stored entries that are not tabs', () => {
    const a = folder({ tracker: true });
    const state = memento();
    state.data.set(OPEN_TABS_KEY, [{ root: a }, { root: a }, null, { root: 7 }, 'x', { root: '' }]);

    expect(FolderTabs.restore(host(state), a).list()).toEqual([{ root: a }]);
  });
});

describe('the tab strip', () => {
  it('carries each background tab its own working, question and answer status', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const tabs = FolderTabs.restore(host(), a);
    await tabs.add(b);
    await tabs.activate(a);
    const status = new Map([
      [a, { working: false, supervised: false, questions: 0, answers: 0 }],
      [b, { working: true, supervised: true, questions: 2, answers: 3 }],
    ]);

    expect(tabs.views(root => status.get(root)!)).toEqual([
      {
        root: a,
        name: basename(a),
        renamed: false,
        preview: false,
        active: true,
        working: false,
        supervised: false,
        questions: 0,
        answers: 0,
      },
      {
        root: b,
        name: basename(b),
        renamed: false,
        preview: false,
        active: false,
        working: true,
        supervised: true,
        questions: 2,
        answers: 3,
      },
    ]);
  });
});

describe('activating a tab', () => {
  // A switch paints the moment the tab is active; the save behind it took seconds in the real
  // window (harness.log, 2026-09-30), and the board must not wait on it.
  it('is active and listed before its save settles', async () => {
    const [a, b] = [1, 2].map(() => folder({ tracker: true }));
    const state = memento();
    const tabs = FolderTabs.restore(host(state), a);
    let settle = (): void => {};
    state.update = (key, value) => {
      state.data.set(key, structuredClone(value));
      return new Promise<void>(resolve => {
        settle = resolve;
      });
    };

    const saved = tabs.activate(b);
    expect(tabs.active).toBe(b);
    expect(tabs.views(idle).map(t => t.root)).toEqual([a, b]);

    settle();
    await Promise.resolve();
    settle();
    await saved;
    expect(state.data.get(ACTIVE_TAB_KEY)).toBe(b);
  });
});

describe('reload with a running and a paused folder', () => {
  it('opens every saved tab, the unopened running one runs and the paused one stays paused', async () => {
    const running = folder({ tracker: true });
    const paused = folder({ tracker: true });
    const before = host();
    const tabs = FolderTabs.restore(before, paused);
    await tabs.add(running);
    await tabs.activate(paused);
    requestStop(paused);

    const after = host(before.state);
    FolderTabs.restore(after, paused);
    const opening = after.opened.map(root => [root, pausedAtActivation(0, stopRequested(root)).paused]);

    expect(opening).toEqual([
      [paused, true],
      [running, false],
    ]);
  });
});

describe('extension start with three known folders, one paused', () => {
  it('starts the two that were not paused, whichever tab is active', async () => {
    const a = folder({ tracker: true });
    const b = folder({ tracker: true });
    const c = folder({ tracker: true });
    const before = host();
    const tabs = FolderTabs.restore(before, a);
    await tabs.add(b);
    await tabs.add(c);
    await tabs.activate(a);
    requestStop(b);

    const after = host(before.state);
    FolderTabs.restore(after, a);
    const running = after.opened.filter(root => !pausedAtActivation(0, stopRequested(root)).paused);

    expect(after.opened).toEqual([a, b, c]);
    expect(running).toEqual([a, c]);
  });
});
