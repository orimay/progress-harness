import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Two routing papercuts that cost a worker several cycles (task 7wicrt9oolgg460evd71):
 *   1. `{"page":"note","note":"<prose>"}` — the page NAMED note does not read a `note` field, and
 *      the owner (`enrich`) was named only in a parenthetical AFTER the refusal.
 *   2. `{"page":"help","help":"note"}` — the natural next probe answered `unknown page "help"`
 *      plus the 42-page list, which reads as if help does not exist at all.
 *
 * These assert the REFUSAL WORDING (the first `⚠` line), not just the exit status: a handler that
 * dies of a ReferenceError also exits 1, so both are checked together.
 *
 * TESTS-ENCODE-THE-BUG guards: a genuinely unknown page must STILL get the unknown-page list, and
 * a page that does accept its fields must NOT get the enrich redirect.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = 25_000;
const TEST_TIMEOUT_MS = 30_000;

const root = mkdtempSync(join(tmpdir(), 'harness-note-help-root-'));
mkdirSync(join(root, '.guide'), { recursive: true });
// A LIVE transcript pointer, so this root represents a normally configured project. Without one
// every run warns on stderr that the sweep has nothing to read — true of an empty fixture, and
// nothing to do with the routing under test, but it would make `stderr` non-empty everywhere
// below. The file it points at is empty on purpose: the sweep reads it and finds nothing.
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
  const stdout = result.stdout ?? '';
  return {
    code: result.status,
    stdout,
    stderr: result.stderr ?? '',
    /** The first line of the refusal itself — the STEP echo above it is not the message. */
    firstLine: stdout.split('\n').find(l => l.trimStart().startsWith('⚠')) ?? '',
  };
}

/**
 * WHERE THE DEAD-TRANSCRIPT WARNING GOES. It has been tried in both stdout positions and neither
 * is free: the FIRST line of a page is its answer (the refusal cases below read it as such) and
 * the LAST is the receipt for whatever the page wrote. So the warning goes to stderr — the same
 * channel `watch` already prints it on — and stdout stays the page's own words.
 */
describe('the dead-transcript warning is a diagnostic, not page output', () => {
  const bare = mkdtempSync(join(tmpdir(), 'harness-no-transcript-root-'));
  mkdirSync(join(bare, '.guide'), { recursive: true });
  afterAll(() => {
    rmSync(bare, { recursive: true, force: true });
  });

  it(
    'warns on stderr and leaves the page it interrupts untouched on stdout',
    () => {
      const result = spawnSync('bun', [CLI, 'step', JSON.stringify({ page: 'help' })], {
        encoding: 'utf8',
        timeout: SPAWN_TIMEOUT_MS,
        env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_PROJECT_ROOT: bare },
      });
      expect(result.stderr ?? '').toContain('NO LIVE TRANSCRIPT TO READ');
      expect(result.stdout ?? '').not.toContain('NO LIVE TRANSCRIPT TO READ');
    },
    TEST_TIMEOUT_MS,
  );
});

describe('note page and help page routing', () => {
  it(
    'a note sent to {"page":"note"} is refused with {"page":"enrich"} on the FIRST line',
    () => {
      const { code, stdout, stderr, firstLine } = step({
        page: 'note',
        task: '7wicrt9oolgg460evd71',
        note: 'measured 59-77ms of a 1.1s cold start',
      });
      expect(stderr).toBe('');
      expect(code).toBe(1);
      expect(firstLine).toContain('{"page":"enrich"}');
      // The prose must not be reported as stored by a page that never reads it.
      expect(stdout).not.toContain('note added');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    '{"page":"help","help":"<page>"} prints that page\'s help, not an unknown-page list',
    () => {
      const { code, stdout, stderr } = step({ page: 'help', help: 'note' });
      expect(stderr).toBe('');
      expect(code).toBe(0);
      expect(stdout).toContain('Help: note');
      expect(stdout).not.toContain('unknown page');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'control: a genuinely unknown page still gets the unknown-page list',
    () => {
      const { code, stdout, firstLine } = step({ page: 'nosuchpage' });
      expect(code).toBe(1);
      expect(firstLine).toContain('unknown page "nosuchpage"');
      expect(stdout).toContain('Pages: ');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'control: a field the addressed page DOES accept gets no enrich redirect',
    () => {
      const { stdout } = step({ page: 'note', task: '7wicrt9oolgg460evd71', ask: 'a question' });
      expect(stdout).not.toContain('{"page":"enrich"}');
    },
    TEST_TIMEOUT_MS,
  );
});
