import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/** Parallel mode through the real tracker CLI: read, self-test, recipe edit, impossible-verdict. */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

const PASSING = {
  setup: 'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || cp "$f" "$GUIDE_SOURCE/$f"; done',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};
/** Plain copy: second hand-back overwrites the first, so self-test fails. */
const COPY_ONLY = { ...PASSING, contribute: 'cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"', conflict: 'true' };

function project(recipe?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'parallel-page-'));
  mkdirSync(join(dir, '.guide'), { recursive: true });
  if (recipe) writeFileSync(join(dir, '.guide', 'isolation-recipe.json'), JSON.stringify(recipe));
  return dir;
}

function step(root: string, payload: object) {
  const r = spawnSync('bun', [CLI, 'step', JSON.stringify({ page: 'parallel', ...payload })], {
    encoding: 'utf8',
    timeout: slow(25_000),
    env: { ...PARENT_ENV, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: root },
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const T = slow(60_000);

describe('parallel page via CLI', () => {
  it('reads off with no recipe', () => {
    expect(step(project(), {}).out).toContain('parallel: off');
  }, T);

  it('reads off with a recipe whose self-test fails, and repair keeps it off', () => {
    const dir = project(COPY_ONLY);
    expect(step(dir, {}).out).toContain('parallel: off');
    const r = step(dir, { repair: true, project: 'p1' });
    expect(r.status).not.toBe(0);
    expect(step(dir, {}).out).toContain('parallel: off');
  }, T);

  it('a passing self-test switches on and stores setup cost', () => {
    const dir = project(PASSING);
    expect(step(dir, { repair: true, project: 'p1' }).status).toBe(0);
    const read = step(dir, {}).out;
    expect(read).toContain('parallel: on');
    expect(read).toMatch(/setup cost per space: \d+(\.\d+)? ms/);
  }, T);

  it('a failing recipe edit is refused and the old recipe stays', () => {
    const dir = project(PASSING);
    const before = readFileSync(join(dir, '.guide', 'isolation-recipe.json'), 'utf8');
    const r = step(dir, { recipe: COPY_ONLY, reason: 'try plain copy' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('refused');
    expect(readFileSync(join(dir, '.guide', 'isolation-recipe.json'), 'utf8')).toBe(before);
    expect(step(dir, {}).out).not.toContain('try plain copy');
  }, T);

  it('a passing edit lands with its reason in history', () => {
    const dir = project();
    const r = step(dir, { recipe: PASSING, reason: 'copy with base snapshot' });
    expect(r.status).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, '.guide', 'isolation-recipe.json'), 'utf8'))).toEqual(PASSING);
    const read = step(dir, {}).out;
    expect(read).toContain('copy with base snapshot');
    expect(read).toContain('parallel: on');
  }, T);

  it('an impossible-verdict is stored and shown by the mode read', () => {
    const dir = project(COPY_ONLY);
    expect(step(dir, { impossible: 'store allows one writer only', project: 'p1' }).status).toBe(0);
    const read = step(dir, {}).out;
    expect(read).toContain('parallel: off');
    expect(read).toContain('impossible here: store allows one writer only');
  }, T);
});
