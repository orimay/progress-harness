import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * A read-only `show` pointed at a folder with no `.guide` used to create an empty store there and
 * leave a surreal daemon running (task okb1378m1znbwhs9ni2d). It now reports that no tracker
 * exists there and writes nothing. Real engine on purpose: the mem engine never touches disk.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const empty = mkdtempSync(join(tmpdir(), 'harness-no-store-'));
afterAll(() => {
  rmSync(empty, { recursive: true, force: true });
});

function daemonsFor(root: string): string {
  return spawnSync('pgrep', ['-fl', `surrealkv:${root}/`], { encoding: 'utf8' }).stdout ?? '';
}

describe('a read-only page on a folder without a tracker', () => {
  it(
    'show says no tracker exists there, creates no .guide and starts no daemon',
    () => {
      const env: NodeJS.ProcessEnv = { ...process.env, GUIDE_EMBEDDER: 'zero', GUIDE_DB_DIR: empty, GUIDE_PROJECT_ROOT: empty };
      delete env.GUIDE_ENGINE;
      delete env.GUIDE_STEP_LOG;
      delete env.GUIDE_CONTEXT_FILE;
      delete env.GUIDE_CONTEXT_HOOK;
      const result = spawnSync('bun', [CLI, 'step', JSON.stringify({ page: 'show', task: 'x' })], {
        cwd: empty,
        encoding: 'utf8',
        timeout: SPAWN_TIMEOUT_MS,
        env,
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`No tracker exists at ${empty}`);
      expect(existsSync(join(empty, '.guide'))).toBe(false);
      expect(daemonsFor(empty)).toBe('');
    },
    TEST_TIMEOUT_MS,
  );
});
