import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * An agent reading `{"help":"<page>"}` copies the first call it sees. Pages that listed fields
 * only left the worker to assemble the JSON and its shell quoting by hand, which is where an
 * apostrophe in prose breaks the single-quoted form. So every agent-facing page OPENS with a
 * `YOU, THE WORKER, CALL IT` line and a literal `guide step` invocation; prose goes through the
 * stdin heredoc, whose terminator must sit at column 0 or the shell never closes it.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const TOPICS = [
  'split',
  'handoff',
  'park',
  'progress',
  'complete',
  'complete-check',
  'complete-evidence',
  'complete-acs',
  'fulfillment',
  'question',
  'question-writing',
  'question-lane',
  'ac',
  'evidence',
  'move',
  'order',
  'prioritize',
  'group',
  'search',
  'retag',
  'contract',
  'contract-worker',
  'contract-extract',
  'contract-merge',
  'contract-context',
  'contract-edit',
  'contract-schedule',
];

/** Pages whose example was placed after their field list, before the opens-with rule. */
const EXAMPLE_AFTER_FIELDS = new Set(['split', 'handoff', 'park', 'progress']);

const root = mkdtempSync(join(tmpdir(), 'harness-help-examples-root-'));
mkdirSync(join(root, '.guide'), { recursive: true });
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function help(topic: string): string {
  const result = spawnSync('bun', [CLI, 'step', JSON.stringify({ help: topic })], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: root },
  });
  expect(result.status).toBe(0);
  return result.stdout ?? '';
}

describe('agent help pages carry a copy-paste call', () => {
  it.each(TOPICS)(
    '%s names the worker and gives a literal guide step call',
    (topic) => {
      const lines = help(topic).split('\n');
      const callLine = lines.findIndex((line) => line.startsWith('YOU, THE WORKER, CALL IT'));
      expect(callLine).toBeGreaterThanOrEqual(0);
      if (!EXAMPLE_AFTER_FIELDS.has(topic)) {
        const header = lines.indexOf(`Help: ${topic}`);
        const firstBodyLine = lines.findIndex((line, i) => i > header && line.trim() !== '');
        expect(callLine).toBe(firstBodyLine);
      }
      const next = lines[callLine + 1] ?? '';
      expect(next).toMatch(/^guide step (- <<'JSON'|'\{)/);
      const heredocs = lines.filter((line) => line === "guide step - <<'JSON'").length;
      const terminators = lines.filter((line) => line === 'JSON').length;
      expect(terminators).toBe(heredocs);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('merge-then-split rule reaches the pages that decide overlap', () => {
  it.each(['contract-merge', 'triage'])(
    '%s states merge-then-split for partly overlapping open tasks',
    (topic) => {
      const text = help(topic);
      expect(text).toContain('MERGE-THEN-SPLIT');
      expect(text).toMatch(/do not fully overlap/);
    },
    TEST_TIMEOUT_MS,
  );
});
