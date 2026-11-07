import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * A worker shell pins `GUIDE_DB_DIR` to its own folder, so `cd B && GUIDE_PROJECT_ROOT=$PWD guide
 * step '{"page":"show","task":"<B task>"}'` searched the worker's tracker and answered a bare
 * `task "<id>" not found` — which reads as "the task is gone" (task f4ido35wuyf63rogmyug). The
 * refusal now names the store it searched and how to point at another folder's.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const storeRoot = mkdtempSync(join(tmpdir(), 'harness-not-found-a-'));
const otherFolder = mkdtempSync(join(tmpdir(), 'harness-not-found-b-'));
for (const root of [storeRoot, otherFolder]) mkdirSync(join(root, '.guide'), { recursive: true });
afterAll(() => {
  for (const root of [storeRoot, otherFolder]) rmSync(root, { recursive: true, force: true });
});

function step(payload: unknown) {
  const env: NodeJS.ProcessEnv = { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: storeRoot };
  delete env.GUIDE_DB_DIR;
  const result = spawnSync('bun', [CLI, 'step', JSON.stringify(payload)], {
    cwd: otherFolder,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env,
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe('a task id the tracker does not hold', () => {
  it(
    'show names the store it searched and how to read another folder\'s',
    () => {
      const { code, stdout, stderr } = step({ page: 'show', task: 'zzzzzzzzzzzzzzzzzzzz' });
      expect(stderr).toBe('');
      expect(code).toBe(1);
      expect(stdout).toContain(`task "zzzzzzzzzzzzzzzzzzzz" not found in the tracker at ${storeRoot}.`);
      expect(stdout).not.toContain(`tracker at ${otherFolder}`);
      expect(stdout).toContain('GUIDE_DB_DIR=<that folder>');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a page that resolves its task the shared way names the store too',
    () => {
      const { code, stdout } = step({ page: 'progress', task: 'zzzzzzzzzzzzzzzzzzzz', text: 'x' });
      expect(code).toBe(1);
      expect(stdout).toContain(`not found in the tracker at ${storeRoot}.`);
      expect(stdout).toContain('GUIDE_DB_DIR=<that folder>');
    },
    TEST_TIMEOUT_MS,
  );
});
