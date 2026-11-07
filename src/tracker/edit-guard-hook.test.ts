import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * `guide edit-guard` is the PreToolUse hook for Edit/Write: it reads the hook payload on stdin and
 * asks the tracker of the EDITED FILE's project. A file under no `.guide` is never blocked; a block
 * names the project whose counts caused it.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const TIMEOUT = slow(30_000);
const { HARNESS_WORKER: _lane, GUIDE_PROJECT_ROOT: _r, GUIDE_DB_DIR: _d, ...PARENT_ENV } =
  process.env;

const TRACKED = mkdtempSync(join(tmpdir(), 'edit-guard-tracked-'));
mkdirSync(join(TRACKED, '.guide'), { recursive: true });
const UNTRACKED = mkdtempSync(join(tmpdir(), 'edit-guard-untracked-'));

function hook(filePath: string, seed: unknown[]) {
  const seedPath = join(mkdtempSync(join(tmpdir(), 'edit-guard-seed-')), 'seed.json');
  writeFileSync(seedPath, JSON.stringify(seed));
  const r = spawnSync('bun', [CLI, 'edit-guard'], {
    encoding: 'utf8',
    timeout: TIMEOUT,
    cwd: UNTRACKED,
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: filePath },
    }),
    env: { ...PARENT_ENV, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_SEED: seedPath },
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const OPEN = [{ title: 'Open work', summary: 'open', fixedId: 'open0001', state: 'open' }];
const ACTIVE = [{ ...OPEN[0], state: 'in-progress' }];

describe('guide edit-guard hook', () => {
  it('file in a folder without its own tracker: allowed, prints nothing', () => {
    const r = hook(join(UNTRACKED, 'a.ts'), OPEN);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('');
  }, TIMEOUT);

  it('file in a tracked folder with open work and nothing in progress: denied, names that folder', () => {
    const r = hook(join(TRACKED, 'sub', 'a.ts'), OPEN);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain(TRACKED);
  }, TIMEOUT);

  it('file in a tracked folder with a task in progress: allowed', () => {
    const r = hook(join(TRACKED, 'a.ts'), ACTIVE);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('');
  }, TIMEOUT);

  it('garbage on stdin: fails open', () => {
    const r = spawnSync('bun', [CLI, 'edit-guard'], {
      encoding: 'utf8',
      timeout: TIMEOUT,
      input: 'not json',
      env: { ...PARENT_ENV, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero' },
    });
    expect(r.status).toBe(0);
    expect((r.stdout ?? '').trim()).toBe('');
  }, TIMEOUT);
});
