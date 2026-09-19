import { describe, expect, it } from 'vitest';
import type { BoardSnapshot, TrackerRootOption } from '../shared/protocol.ts';
import { rootIntent, rootOptions, rootTitle, rootTrackerChip, rootWhere } from './useBoard.ts';

/**
 * What the root picker PUTS ON SCREEN and what it SENDS. The board's rows are derived here rather
 * than in the component so both halves can be asserted without mounting Vue — and so the planned
 * UI redesign can restyle the rows without re-deriving what a row means.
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

const snap = (roots: TrackerRootOption[], current: string): BoardSnapshot => ({
  connected: true,
  projectDir: current,
  root: current,
  rootHasTracker: roots.find(r => r.dir === current)?.hasTracker ?? false,
  roots,
  counts: {
    open: 0,
    active: 0,
    validating: 0,
    blocked: 0,
    remaining: 0,
    parked: 0,
    questions: 0,
    doneSession: 0,
    triaging: 0,
    unprocessed: 0,
  },
  tasks: [],
  questions: [],
  notes: [],
  answeredQuestions: [],
  answeredQuestionsMore: 0,
  agents: [],
  lane: {
    paused: true,
    finishing: false,
    task: 'paused',
    triage: 'paused',
    validate: 'paused',
    waitingAgent: null,
  },
});

describe('root picker rows', () => {
  const roots = [
    root({ dir: '/w/apps', kind: 'current', label: 'apps', rel: '.', hasTracker: false }),
    root({ dir: '/w', kind: 'parent', distance: 1, label: 'w', rel: '..' }),
    root({ dir: '/w/apps/pwa', kind: 'child', distance: 1, label: 'pwa', rel: 'pwa' }),
  ];

  it("keeps the host's order and offers one row per candidate", () => {
    const rows = rootOptions(snap(roots, '/w/apps'));
    expect(rows.map(r => r.value)).toEqual(['/w/apps', '/w', '/w/apps/pwa']);
  });

  it('says where each folder is, in words', () => {
    expect(rootWhere(roots[0])).toBe('this folder');
    expect(rootWhere(roots[1])).toBe('1 level up');
    expect(rootWhere(root({ kind: 'parent', distance: 2 }))).toBe('2 levels up');
    expect(rootWhere(roots[2])).toBe('1 level down');
    expect(rootWhere(root({ kind: 'child', distance: 3 }))).toBe('3 levels down');
  });

  it('gives every chip a tooltip — never a bare word', () => {
    const rows = rootOptions(snap(roots, '/w/apps'));
    for (const row of rows) {
      expect(row.badges.length).toBe(2);
      for (const b of row.badges) {
        expect(b.label.length).toBeGreaterThan(0);
        expect(b.title.length).toBeGreaterThan(20);
      }
    }
  });

  it('spells out what "no tracker yet" means, including that nothing was created', () => {
    const chip = rootTrackerChip(root({ dir: '/w/apps', hasTracker: false }));
    expect(chip.label).toBe('no tracker yet');
    expect(chip.title).toContain('/w/apps/.guide');
    expect(chip.title).toContain('nothing is created until you add a task');
  });

  it("names the absolute path in a row's hover text, because that is what is being chosen", () => {
    expect(rootTitle(roots[2])).toContain('/w/apps/pwa');
  });

  it('shows the relative path alongside the folder name so siblings are distinguishable', () => {
    const rows = rootOptions(
      snap(
        [
          root({ dir: '/w', kind: 'current', label: 'w', rel: '.' }),
          root({ dir: '/w/a/lib', kind: 'child', distance: 2, label: 'lib', rel: 'a/lib' }),
          root({ dir: '/w/b/lib', kind: 'child', distance: 2, label: 'lib', rel: 'b/lib' }),
        ],
        '/w',
      ),
    );
    expect(rows[1].detail).toBe('a/lib — /w/a/lib');
    expect(rows[2].detail).toBe('b/lib — /w/b/lib');
  });
});

describe('setTrackerRoot intent', () => {
  const roots = [
    root({ dir: '/w/apps', kind: 'current', label: 'apps', rel: '.', hasTracker: false }),
    root({ dir: '/w', kind: 'parent', distance: 1, label: 'w', rel: '..' }),
  ];

  it('carries the folder the user picked', () => {
    expect(rootIntent(snap(roots, '/w/apps'), '/w')).toEqual({ type: 'setTrackerRoot', dir: '/w' });
  });

  it('sends nothing when the folder is already the one on screen', () => {
    expect(rootIntent(snap(roots, '/w/apps'), '/w/apps')).toBeNull();
    expect(rootIntent(snap(roots, '/w/apps'), '')).toBeNull();
  });
});
