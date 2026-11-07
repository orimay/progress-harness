import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * quz78yp's ruling: a split with notes must DISTRIBUTE them, not duplicate every note onto
 * every subtask. The propose/judge flow is two step calls with the caller doing both halves —
 * the first without "notes" on the parts gets the note gate; the deterministic judge then
 * refuses a distribution that drops an original note. Task
 * orsrn9l5738nf82n0xo9: this tree's `runSplit` had no
 * counterpart until now.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
/** The distribution test makes three step calls in a row; under full-suite load each can take
 *  most of a spawn budget, so its test budget covers all three. */
const THREE_STEPS_TIMEOUT_MS = 3 * SPAWN_TIMEOUT_MS;

const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-split-notes-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

function writeSeed(tasks: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-split-notes-seed-'));
  const path = join(dir, 'seed.json');
  writeFileSync(path, JSON.stringify(tasks));
  return path;
}

function runStep(requests: string[], seed?: unknown[]) {
  return spawnSync('bun', [CLI, 'step', ...requests], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...process.env,
      GUIDE_ENGINE: 'mem',
      GUIDE_EMBEDDER: 'zero',
      GUIDE_PROJECT_ROOT: ISOLATED_ROOT,
      ...(seed ? { GUIDE_SEED: writeSeed(seed) } : {}),
    },
  });
}

interface DumpedTask {
  id: string;
  title: string;
  dx_notes?: string;
}

function tasksFrom(stdout: string): DumpedTask[] {
  const line = stdout.split('\n').find(l => l.startsWith('TASKS_JSON:'));
  if (!line) throw new Error(`no TASKS_JSON line in stdout:\n${stdout}`);
  return JSON.parse(line.slice('TASKS_JSON:'.length)) as DumpedTask[];
}

describe('split with notes', () => {
  it(
    'gates on a per-part note distribution and refuses one that drops a note',
    () => {
      const seed = [
        {
          fixedId: 'notesplit01',
          title: 'Umbrella',
          summary: 'umbrella',
          dx_notes: 'first idea, only relevant to part one\nsecond idea, only relevant to part two',
        },
      ];
      const gate = runStep(
        [
          '{"page":"split","task":"notesplit01","researchGate":"no","parts":[{"title":"part one","verify":"one done"},{"title":"part two","verify":"two done"}]}',
        ],
        seed,
      );
      expect(gate.status).toBe(0);
      expect(gate.stdout).toContain('carries 2 note(s)');
      expect(gate.stdout).toContain('first idea, only relevant to part one');
      expect(gate.stdout).toContain('second idea, only relevant to part two');
      const handles = [...(gate.stdout ?? '').matchAll(/\[dx[0-9a-f]{6}\]/g)].map(m =>
        m[0].slice(1, -1),
      );
      expect(handles).toHaveLength(2);
      const [h1, h2] = handles;

      // Dropping a handle from every part is refused, nothing created.
      const dropped = runStep(
        [
          `{"page":"split","task":"notesplit01","researchGate":"no","parts":[{"title":"part one","verify":"one done","notes":["${h1}"]},{"title":"part two","verify":"two done","notes":[]}]}`,
        ],
        seed,
      );
      expect(dropped.status).toBe(1);
      expect(dropped.stdout).toContain('drops 1 original note(s)');
      expect(dropped.stdout).toContain(h2);

      // A distribution that covers both, one-to-one (no unreasonable duplication), succeeds.
      const ok = runStep(
        [
          `{"page":"split","task":"notesplit01","researchGate":"no","parts":[{"title":"part one","verify":"one done","notes":["${h1}"]},{"title":"part two","verify":"two done","notes":["${h2}"]}]}`,
        ],
        seed,
      );
      expect(ok.status).toBe(0);
      const tasks = tasksFrom(ok.stdout ?? '');
      const one = tasks.find(t => t.title === 'part one');
      const two = tasks.find(t => t.title === 'part two');
      expect(one?.dx_notes).toContain('only relevant to part one');
      expect(one?.dx_notes ?? '').not.toContain('only relevant to part two');
      expect(two?.dx_notes).toContain('only relevant to part two');
      expect(two?.dx_notes ?? '').not.toContain('only relevant to part one');
    },
    THREE_STEPS_TIMEOUT_MS,
  );
});
