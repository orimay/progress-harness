import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * `capture-message -` reads the words from stdin. EDR kills a process whose argv holds 986+ chars,
 * so a long message passed as an argument never landed.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const TIMEOUT_MS = slow(30_000);

function run(argv: string[], input?: string) {
  const root = mkdtempSync(join(tmpdir(), 'harness-capture-stdin-'));
  mkdirSync(join(root, '.guide'), { recursive: true });
  return spawnSync('bun', [CLI, ...argv], {
    encoding: 'utf8',
    input,
    timeout: slow(25_000),
    env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: root },
  });
}

function texts(stdout: string): string[] {
  const line = stdout.split('\n').find(l => l.startsWith('MESSAGES_JSON:'));
  if (!line) throw new Error(`no MESSAGES_JSON line in stdout:\n${stdout}`);
  return (JSON.parse(line.slice('MESSAGES_JSON:'.length)) as { text: string }[]).map(m => m.text);
}

describe('capture-message on stdin', () => {
  it(
    'a 1500-char message piped on stdin is captured intact',
    () => {
      const words = `please fix the board ${'word '.repeat(296)}end`;
      expect(words.length).toBeGreaterThanOrEqual(1500);
      const r = run(['capture-message', '-'], words);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`captured (${words.length} chars)`);
      expect(texts(r.stdout)).toEqual([words]);
    },
    TIMEOUT_MS,
  );

  it(
    'empty stdin files nothing',
    () => {
      const r = run(['capture-message', '-'], '   \n');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('no message text given');
    },
    TIMEOUT_MS,
  );

  it(
    'a literal "-" is never filed as the message',
    () => {
      const r = run(['capture-message', '-'], 'use option b');
      expect(texts(r.stdout)).toEqual(['use option b']);
    },
    TIMEOUT_MS,
  );
});
