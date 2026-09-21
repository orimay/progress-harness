import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createMemDb } from './db/engine.ts';
import {
  acknowledgeNote,
  insertNote,
  listAcknowledgedNotes,
  listAnsweredUnacknowledgedNotes,
} from './db/notes.ts';

/**
 * The state formerly called `clarify` is now `feedback` (user decision, question qgcmnb5): the old
 * word read as an instruction — "go clarify this" — so agents filed genuine user-facing decisions
 * into it instead of parking them as embedded questions.
 *
 * These assert the AGENT-FACING SURFACES, which is where the confusion was produced: what the help
 * pages OFFER. A rename that lands in the type but leaves the help text offering the old word
 * would recur, so the surfaces are checked by RUNNING the CLI rather than by grepping the source.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = 25_000;
const TEST_TIMEOUT_MS = 30_000;

const root = mkdtempSync(join(tmpdir(), 'harness-feedback-root-'));
mkdirSync(join(root, '.guide'), { recursive: true });

// A LIVE transcript pointer, so this root represents a normally configured project. Without

// one every run warns on stderr that the sweep has nothing to read — true of an empty

// fixture, and nothing to do with what is under test here, but it would make `stderr`

// non-empty in every case below. The file it points at is empty on purpose: the sweep reads

// it and finds nothing. Where that warning belongs is pinned by note-page-and-help.test.ts.

const transcript = join(root, 'transcript.jsonl');

writeFileSync(transcript, '');

writeFileSync(join(root, '.guide', 'main-transcript'), `${transcript}\n`);
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function step(payload: unknown) {
  const result = spawnSync('bun', [CLI, 'step', JSON.stringify(payload)], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_PROJECT_ROOT: root },
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe('the renamed state on the agent-facing help surfaces', () => {
  for (const topic of ['capture', 'state', 'question', 'note', 'extract'] as const) {
    it(
      `{"page":"help","help":"${topic}"} offers "feedback" and never "clarify"`,
      () => {
        const { code, stdout, stderr } = step({ page: 'help', help: topic });
        expect(stderr).toBe('');
        expect(code).toBe(0);
        expect(stdout.toLowerCase()).not.toContain('clarify');
      },
      TEST_TIMEOUT_MS,
    );
  }

  it(
    'the state page names `feedback` as a settable word',
    () => {
      const { code, stdout } = step({ page: 'help', help: 'state' });
      expect(code).toBe(0);
      expect(stdout).toContain('feedback');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the note page tells the USER how to acknowledge an answer',
    () => {
      const { code, stdout } = step({ page: 'help', help: 'note' });
      expect(code).toBe(0);
      expect(stdout).toContain('"acknowledge":true');
    },
    TEST_TIMEOUT_MS,
  );
});

describe('claude_note acknowledgement — the USER clears an answered item', () => {
  it(
    'leaves the board on acknowledgement and stays readable afterwards',
    async () => {
      const { db } = await createMemDb();
      try {
        const note = await insertNote(db, { ask: 'Why is boot slow?', answer: 'DCL, not schema.' });
        expect(await listAnsweredUnacknowledgedNotes(db)).toHaveLength(1);

        await acknowledgeNote(db, note.id);

        expect(await listAnsweredUnacknowledgedNotes(db)).toHaveLength(0);
        const acked = await listAcknowledgedNotes(db);
        expect(acked).toHaveLength(1);
        expect(acked[0]?.ask).toBe('Why is boot slow?');
        expect(acked[0]?.answer).toBe('DCL, not schema.');
      } finally {
        await db.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses to acknowledge a note with no answer yet',
    async () => {
      const { db } = await createMemDb();
      try {
        const note = await insertNote(db, { ask: 'Explain the gate.' });
        await expect(acknowledgeNote(db, note.id)).rejects.toThrow(/no answer yet/);
      } finally {
        await db.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
