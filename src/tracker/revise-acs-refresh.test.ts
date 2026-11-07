import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * USER ASK (msg xi6v2q1nfykjzfx3uz6r): new ACs can carry context the summary and tags missed, so
 * adding them must be able to refresh both — and an acs-only revise prompts the caller to check.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const TEST_TIMEOUT_MS = slow(30_000);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-revise-acs-root-'));
mkdirSync(join(ROOT, '.guide'), { recursive: true });
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;
const SEED = [{ title: 'Fix schedule view body', summary: 'Fix schedule view', fixedId: 'task0001', state: 'open', tags: ['ui'] }];
const NUDGE = 'still fit';

function step(req: object) {
  const seedPath = join(mkdtempSync(join(tmpdir(), 'harness-revise-acs-seed-')), 'seed.json');
  writeFileSync(seedPath, JSON.stringify(SEED));
  const r = spawnSync('bun', [CLI, 'step', JSON.stringify(req)], {
    encoding: 'utf8',
    timeout: slow(25_000),
    env: { ...PARENT_ENV, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: ROOT, GUIDE_SEED: seedPath },
  });
  const out = r.stdout ?? '';
  const line = out.split('\n').find(l => l.startsWith('TASKS_JSON:'));
  if (!line) throw new Error(`no TASKS_JSON line:\n${out}`);
  const task = (JSON.parse(line.slice('TASKS_JSON:'.length)) as { id: string; summary: string; tags: string[]; acs?: string[] }[]).find(
    t => t.id === 'task:task0001',
  );
  return { out, task };
}

const AC = 'Schedule editor opens as a bottom-sheet modal with a Done link, checked by `npm test schedule`';

describe('revise with acs refreshes summary and tags', () => {
  it('acs + summary + tags in one call writes all three', () => {
    const { out, task } = step({ page: 'revise', task: 'task0001', acs: [AC], summary: 'Schedule editor as bottom-sheet modal', tags: ['ui', 'schedule'] });
    expect(task?.acs).toContain(AC);
    expect(task?.summary).toBe('Schedule editor as bottom-sheet modal');
    expect(task?.tags).toEqual(['ui', 'schedule']);
    expect(out).not.toContain(NUDGE);
  }, TEST_TIMEOUT_MS);

  it('acs alone prompts to check summary and tags, leaves them as stored', () => {
    const { out, task } = step({ page: 'revise', task: 'task0001', acs: [AC] });
    expect(task?.acs).toContain(AC);
    expect(task?.summary).toBe('Fix schedule view');
    expect(out).toContain(`summary "Fix schedule view" and tags [ui] ${NUDGE}`);
  }, TEST_TIMEOUT_MS);

  it('an ac already on the task appends nothing and prompts nothing', () => {
    const seeded = { ...SEED[0], acs: [AC] };
    SEED[0] = seeded;
    const { out } = step({ page: 'revise', task: 'task0001', acs: [AC] });
    expect(out).not.toContain(NUDGE);
  }, TEST_TIMEOUT_MS);
});
