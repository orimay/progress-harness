/**
 * THE OPEN FOLDER TABS — which tracker folders this window keeps open, in which order, under
 * which names, and which one the board is looking at.
 *
 * Every tab is a RUNNING folder (its own session: connection, live watch, lanes), not a bookmark:
 * switching tabs changes only which one the board shows, and nothing is reconnected or restarted.
 * The list survives a window reload through `workspaceState`, and each restored tab is opened again
 * as its own session.
 *
 * No `vscode` import: the session lifecycle and the filesystem are injected, so everything here is
 * asserted directly (`folder-tabs.test.ts`). `index.ts` wires it.
 */
import { basename } from 'node:path';
import type { FolderTab } from '../shared/protocol.ts';

/** Where the ordered tab list is kept. */
export const OPEN_TABS_KEY = 'progressHarness.openTabs';

/** Where the ACTIVE tab is kept — the key the single-folder board already used for its pick, so a
 *  workspace from before tabs restores onto the folder it was on. */
export const ACTIVE_TAB_KEY = 'progressHarness.trackerRoot';

/** One tab as stored. `name` is present only when the user set one; `preview` only while the tab
 *  is not pinned yet; `view` only once the user has picked a view tab in it; `task` only while a
 *  task a link opened is shown in it. */
export interface StoredTab {
  root: string;
  name?: string;
  preview?: true;
  view?: string;
  task?: string;
}

/** The slice of `vscode.Memento` this needs. */
export interface TabsState {
  get: <T>(key: string) => T | undefined;
  update: (key: string, value: unknown) => PromiseLike<void>;
}

export interface FolderTabsDeps {
  state: TabsState;
  /** Whether the folder already holds a `.guide/`. A read. */
  hasTracker: (root: string) => boolean;
  /** Create the folder's `.guide/` — the user added a folder that has none. */
  createTracker: (root: string) => void;
  /** Make sure the folder is running as a session. Idempotent. */
  open: (root: string) => void;
  /** Dispose the folder's session and stop its lanes. */
  close: (root: string) => Promise<void> | void;
}

/** What adding a folder did. */
export const AddOutcome = {
  /** The folder held a `.guide/`; its tracker is now a tab. */
  imported: 'imported',
  /** The folder held none; a fresh `.guide/` was created there. */
  created: 'created',
  /** The folder was already a tab; it was only switched to. */
  activated: 'activated',
} as const;
export type AddOutcome = (typeof AddOutcome)[keyof typeof AddOutcome];

/** What a tab's status indicator reads, per folder. */
export interface TabStatus {
  working: boolean;
  supervised: boolean;
  state?: 'paused' | 'running' | 'stopped';
  questions: null | number;
  answers: null | number;
  flow?: null | { open: number; active: number; validating: number };
  /** Why this folder's lanes are not starting, when it is a folder reason — see `FolderTab`. */
  blocked?: string;
}

/** Stored tabs as read back — anything that is not `{ root: string, name?: string, preview?: true,
 *  view?: string, task?: string }` is dropped, and a folder listed twice keeps its first place. */
function readStored(value: unknown): StoredTab[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: StoredTab[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const { root, name, preview, view, task } = item as Record<string, unknown>;
    if (typeof root !== 'string' || !root.trim() || seen.has(root)) continue;
    seen.add(root);
    out.push({
      root,
      ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
      ...(preview === true ? { preview } : {}),
      ...(typeof view === 'string' && view ? { view } : {}),
      ...(typeof task === 'string' && task ? { task } : {}),
    });
  }
  return out;
}

export class FolderTabs {
  private constructor(
    private readonly deps: FolderTabsDeps,
    private tabs: StoredTab[],
    private activeRoot: string,
  ) {}

  /**
   * Reopen the tabs this workspace had. The active tab is the stored one, else `fallbackRoot` (the
   * default resolution: setting, workspace folder, cwd) — and is added to the list if missing, so
   * the board is always on a tab. Every tab is opened as a session. Nothing is written: a
   * workspace that never touched a tab keeps no state.
   */
  public static restore(deps: FolderTabsDeps, fallbackRoot: string): FolderTabs {
    const tabs = readStored(deps.state.get(OPEN_TABS_KEY));
    const stored = deps.state.get<string>(ACTIVE_TAB_KEY)?.trim();
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string falls back too.
    const active = stored || fallbackRoot;
    if (!tabs.some(t => t.root === active)) tabs.push({ root: active });
    for (const tab of tabs) deps.open(tab.root);
    return new FolderTabs(deps, tabs, active);
  }

  public get active(): string {
    return this.activeRoot;
  }

  public list(): readonly StoredTab[] {
    return this.tabs;
  }

  public has(root: string): boolean {
    return this.tabs.some(t => t.root === root);
  }

  /**
   * Add a folder the user picked and make it active. A folder with a `.guide/` is imported as it
   * is; one without gets a fresh `.guide/`; one that is already a tab is only switched to.
   */
  public async add(root: string): Promise<AddOutcome> {
    if (this.has(root)) {
      await this.activate(root);
      return AddOutcome.activated;
    }
    const imported = this.deps.hasTracker(root);
    if (!imported) this.deps.createTracker(root);
    await this.activate(root);
    return imported ? AddOutcome.imported : AddOutcome.created;
  }

  /**
   * Make a folder the active tab, opening it as a new tab (no `.guide/` created) if it is not one.
   * `preview` opens that new tab unpinned — VS Code's preview tab, until `pin`. A tab that already
   * exists keeps whichever state it has. The tab is active the moment this is called; the promise
   * is only the save, which can take seconds on a loaded host (harness.log, 2026-09-30).
   */
  public async activate(root: string, preview = false): Promise<void> {
    const added = !this.has(root);
    if (added) this.tabs = [...this.tabs, preview ? { root, preview: true } : { root }];
    this.deps.open(root);
    this.activeRoot = root;
    if (added) await this.saveList();
    await this.deps.state.update(ACTIVE_TAB_KEY, root);
  }

  /**
   * Close a tab and dispose its session. Closing the active tab activates its right-hand
   * neighbour, or the left one when it was last. Returns the active tab afterwards.
   */
  public async close(root: string): Promise<string> {
    const index = this.tabs.findIndex(t => t.root === root);
    if (index === -1) return this.activeRoot;
    if (this.tabs.length === 1) throw new Error('the last open folder cannot be closed');
    this.tabs = this.tabs.filter(t => t.root !== root);
    await this.saveList();
    await this.deps.close(root);
    if (root === this.activeRoot) {
      await this.activate(this.tabs[Math.min(index, this.tabs.length - 1)].root);
    }
    return this.activeRoot;
  }

  /** Set a tab's display name; an empty or blank one resets it to the folder's own name. */
  public async rename(root: string, name: string): Promise<void> {
    const trimmed = name.trim();
    this.tabs = this.tabs.map(t => {
      if (t.root !== root) return t;
      const { name: _, ...rest } = t;
      return trimmed ? { ...rest, name: trimmed } : rest;
    });
    await this.saveList();
  }

  /** Pin a preview tab. A tab already pinned is left as it is. */
  public async pin(root: string): Promise<void> {
    if (!this.tabs.some(t => t.root === root && t.preview)) return;
    this.tabs = this.tabs.map(t => {
      if (t.root !== root) return t;
      const { preview: _, ...pinned } = t;
      return pinned;
    });
    await this.saveList();
  }

  /** Remember the view tab a folder is on, and the task a link opened in it. A folder that is not a
   *  tab, or is already there, is left as it is. */
  public async setView(root: string, view: string, task?: string): Promise<void> {
    if (!this.tabs.some(t => t.root === root && (t.view !== view || t.task !== task))) return;
    this.tabs = this.tabs.map(t => {
      if (t.root !== root) return t;
      const { task: _drop, ...rest } = t;
      return { ...rest, view, ...(task ? { task } : {}) };
    });
    await this.saveList();
  }

  /** The tab strip as the board paints it. */
  public views(statusOf: (root: string) => TabStatus): FolderTab[] {
    return this.tabs.map(t => ({
      root: t.root,
      name: t.name ?? folderName(t.root),
      renamed: t.name !== undefined,
      preview: t.preview === true,
      active: t.root === this.activeRoot,
      ...(t.view ? { view: t.view } : {}),
      ...(t.task ? { task: t.task } : {}),
      ...statusOf(t.root),
    }));
  }

  private saveList(): PromiseLike<void> {
    return this.deps.state.update(OPEN_TABS_KEY, this.tabs);
  }
}

/** A folder's own name; the path itself for a filesystem root, which has none. */
export function folderName(root: string): string {
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: `basename('/')` is an EMPTY string.
  return basename(root) || root;
}
