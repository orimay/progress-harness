import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/** "context" names only the shared context table; a task's own freeform text is a "note". */
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const root = mkdtempSync(join(tmpdir(), 'harness-note-wording-'));
mkdirSync(join(root, '.guide'), { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

function help(page: string): string {
  const r = spawnSync('bun', [CLI, 'step', JSON.stringify({ help: page })], {
    encoding: 'utf8',
    timeout: slow(25_000),
    env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: root },
  });
  return r.stdout ?? '';
}

describe('task note wording in prompts', () => {
  for (const page of ['extend', 'capture', 'enrich']) {
    it(`${page} help calls task text a NOTE, never task CONTEXT`, () => {
      const out = help(page);
      expect(out.length).toBeGreaterThan(50);
      expect(out).not.toMatch(/task CONTEXT/);
      expect(out).not.toMatch(/freeform CONTEXT/);
    }, slow(30_000));
  }
  it('extend help names the note route', () => {
    expect(help('extend')).toContain('finding = task NOTE');
  }, slow(30_000));
});
