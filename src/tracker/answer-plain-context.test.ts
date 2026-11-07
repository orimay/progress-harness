import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * A REPLY TO THE USER READS FOR SOMEONE WHO NEVER SAW THE TASK. User message hg35f0ujcy34li1t49mr
 * (2026-10-13): an answer naming only task ids, commit hashes and "index entry"/"backfilled" was
 * unreadable to them. The `writing` help and the lane brief's `answerRule` both say so. The brief
 * is read as source, because `harness.ts` imports `vscode`.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, 'cli-main.ts');
const root = mkdtempSync(join(tmpdir(), 'harness-answer-plain-root-'));
mkdirSync(join(root, '.guide'), { recursive: true });

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function writingHelp(): string {
  const result = spawnSync('bun', [CLI, 'step', JSON.stringify({ help: 'writing' })], {
    encoding: 'utf8',
    timeout: slow(25_000),
    env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: root },
  });
  expect(result.status).toBe(0);
  return result.stdout ?? '';
}

describe('a reply to the user carries its own context', () => {
  it('the writing help says answers read for someone who never saw the task', () => {
    const answers = /ANSWERS \(settled[\s\S]*?(?=PROGRESS LINES)/.exec(writingHelp())?.[0] ?? '';
    expect(answers).toContain('who never saw');
    expect(answers).toContain('what changed');
    expect(answers).toContain('where to see it');
    expect(answers).toContain('No task ids, page names, internal feature terms');
    expect(answers).toContain('commit hashes as only context');
  }, slow(30_000));

  it('the lane brief answer rule says the same', () => {
    const harness = readFileSync(join(HERE, '..', 'extension', 'harness.ts'), 'utf8');
    const rule = /const answerRule =([\s\S]*?);\n/.exec(harness)?.[1] ?? '';
    expect(rule).toContain('SOMEONE WHO NEVER SAW TASK');
    expect(rule).toContain('what changed, where to see it');
    expect(rule).toContain('No task ids, page names, internal feature terms or commit hashes as only context');
  });
});
