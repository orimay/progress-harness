import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * USER RULING, 2026-11-09: a revise that widened a DONE task's scope left it done, so the new
 * scope was never worked and nothing said so (rkmwkz7xpw7vee67lfv5). A scope change to a finished
 * task reopens it; a cosmetic one (summary, tags) does not.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const TEST_TIMEOUT_MS = slow(30_000);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-revise-reopen-root-'));
mkdirSync(join(ROOT, '.guide'), { recursive: true });
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

function step(state: string, req: object) {
  const seed = [{ title: 'Body', summary: 'Sum', fixedId: 'task0001', state, tags: ['ui'], verify: 'old done-when' }];
  const seedPath = join(mkdtempSync(join(tmpdir(), 'harness-revise-reopen-seed-')), 'seed.json');
  writeFileSync(seedPath, JSON.stringify(seed));
  const r = spawnSync('bun', [CLI, 'step', JSON.stringify(req)], {
    encoding: 'utf8',
    timeout: slow(25_000),
    env: { ...PARENT_ENV, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: ROOT, GUIDE_SEED: seedPath },
  });
  const out = r.stdout ?? '';
  const line = out.split('\n').find(l => l.startsWith('TASKS_JSON:'));
  if (!line) throw new Error(`no TASKS_JSON line:\n${out}\n${r.stderr}`);
  const task = (JSON.parse(line.slice('TASKS_JSON:'.length)) as { id: string; state: string }[]).find(t => t.id === 'task:task0001');
  return { out, task };
}

describe('revise of a finished task', () => {
  for (const finished of ['done', 'validating']) {
    it(`a new done-when reopens a ${finished} task and says so`, () => {
      const { out, task } = step(finished, { page: 'revise', task: 'task0001', verify: 'new done-when' });
      expect(task?.state).toBe('open');
      expect(out).toContain('reopened');
    }, TEST_TIMEOUT_MS);
  }

  it('a new body reopens a done task', () => {
    const { task } = step('done', { page: 'revise', task: 'task0001', body: 'Body, now with much more scope to build' });
    expect(task?.state).toBe('open');
  }, TEST_TIMEOUT_MS);

  it('a new criterion reopens a done task', () => {
    const { task } = step('done', { page: 'revise', task: 'task0001', acs: ['Board shows the weave lane, checked by `npm test board`'] });
    expect(task?.state).toBe('open');
  }, TEST_TIMEOUT_MS);

  it('a summary or tag change leaves a done task done', () => {
    const { task } = step('done', { page: 'revise', task: 'task0001', summary: 'Better title', tags: ['ui', 'board'] });
    expect(task?.state).toBe('done');
  }, TEST_TIMEOUT_MS);

  it('an open task stays open', () => {
    const { out, task } = step('open', { page: 'revise', task: 'task0001', verify: 'new done-when' });
    expect(task?.state).toBe('open');
    expect(out).not.toContain('reopened');
  }, TEST_TIMEOUT_MS);
});
