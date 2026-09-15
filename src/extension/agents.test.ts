import { readFileSync } from 'fs';
import { join } from 'path';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyWorkerUpdate, liveAgents, resetAgents } from './agents.ts';

/**
 * The flicker case. The symptom the user reported was a worker "appearing every few seconds for a
 * brief moment" while it was in fact running the whole time, and the cause was that a worker row
 * lived only in a one-off overlay while every full snapshot rebuilt `agents` EMPTY — and full
 * snapshots are pushed constantly (the board's live subscription pushes one on every tracker
 * write).
 *
 * "Visible" is defined here exactly as the Board defines it: `RightNowPanel.vue` renders one row per
 * entry of `BoardSnapshot.agents`, so a worker is on screen if and only if it is in that array.
 * The last case is a source guard, because the wiring it protects lives in `index.ts`, which
 * imports `vscode` and cannot be loaded here: a green unit test beside a snapshot builder that
 * still hard-codes `agents: []` would be exactly the "test encodes the bug" trap.
 */

beforeEach(() => {
  resetAgents();
});

describe('worker registry — a running worker stays on the board for its whole run', () => {
  it('keeps the row across any number of unrelated snapshot rebuilds', () => {
    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'starting', message: 'spawning' });
    // Every one of these stands for a full snapshot rebuild triggered by something else entirely
    // (a tracker write, a settings change, a board resubscribe).
    for (let rebuild = 0; rebuild < 10; rebuild++) {
      const rows = liveAgents();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: 'worker-triage', role: 'triage', alive: true });
    }

    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'working', message: 'running' });
    expect(liveAgents()).toHaveLength(1);
    expect(liveAgents()[0]?.alive).toBe(true);
  });

  it('marks a finished worker not-alive instead of dropping it, and never duplicates a lane row', () => {
    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'starting', message: 'spawning' });
    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'returned', message: 'done (12s)' });
    const rows = liveAgents();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'worker-triage', alive: false, briefed: 'done (12s)' });

    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'starting', message: 'spawning again' });
    expect(liveAgents()).toHaveLength(1);
    expect(liveAgents()[0]?.alive).toBe(true);
  });

  it('reads the lane from the agent name when the update carries none', () => {
    applyWorkerUpdate({ agent: 'worker-validate', state: 'working', message: 'checking' });
    applyWorkerUpdate({ agent: 'parent', state: 'waiting', message: 'gate' });
    expect(liveAgents().map(a => a.role)).toEqual(['validate', 'task']);
  });

  it('is the snapshot builder\'s only source of worker rows', () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    expect(src).toContain('agents: liveAgents()');
    // The overlay-plus-empty-rebuild shape that produced the flicker must not come back.
    expect(src).not.toContain('agents: [],');
  });
});
