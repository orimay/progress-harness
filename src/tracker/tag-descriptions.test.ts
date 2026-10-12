import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

/** The capture page's tag list prints each tag's description beside its name, so a tagger reads
 *  what a tag means instead of guessing from the name (msg pab9et8nduedkmteg2y0). */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const ROOT = mkdtempSync(join(tmpdir(), 'harness-tag-desc-root-'));
mkdirSync(join(ROOT, '.guide'), { recursive: true });
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

it('capture lists each used tag with its description, and says when it has none', () => {
  const seedPath = join(mkdtempSync(join(tmpdir(), 'harness-tag-desc-seed-')), 'seed.json');
  writeFileSync(
    seedPath,
    JSON.stringify([
      { title: 'Fix the board header', tags: ['ui', 'webview'] },
      { title: 'Fix the board footer', tags: ['ui', 'webview'] },
    ]),
  );
  const result = spawnSync(
    'bun',
    [
      CLI,
      'step',
      JSON.stringify({ page: 'skills', tagged: {}, meanings: { ui: 'what the user sees and clicks' } }),
      JSON.stringify({ page: 'capture' }),
    ],
    {
      encoding: 'utf8',
      timeout: 25_000,
      env: { ...PARENT_ENV, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: ROOT, GUIDE_SEED: seedPath },
    },
  );
  expect(result.stdout).toContain('Tags (by usage):\n');
  expect(result.stdout).toContain('  ui(2) — what the user sees and clicks\n');
  expect(result.stdout).toContain('  webview(2) — (no description yet)\n');
}, 30_000);
