import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { describeTags } from './db/tags.ts';
import { insertTask } from './db/tasks.ts';
import { runStep } from './step.ts';
import { slow } from '../test-scale.ts';

/** Asked with "showTagDescriptions": true, the triage and capture tag lists print each tag's description
 *  beside its name (msg pab9et8nduedkmteg2y0); bare lists are `new-tag-description.test.ts`. */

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
      JSON.stringify({ page: 'capture', showTagDescriptions: true }),
    ],
    {
      encoding: 'utf8',
      timeout: slow(25_000),
      env: { ...PARENT_ENV, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: ROOT, GUIDE_SEED: seedPath },
    },
  );
  expect(result.stdout).toContain('Tags (by usage):\n');
  expect(result.stdout).toContain('  ui(2) — what the user sees and clicks\n');
  expect(result.stdout).toContain('  webview(2) — (no description yet)\n');
}, slow(30_000));

it('the triage extract step lists each used tag with its description, and says when it has none', async () => {
  const saved = process.env.GUIDE_PROJECT_ROOT;
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  const { db } = await createMemDb();
  const zero = new Array<number>(384).fill(0);
  for (const title of ['Fix the board header', 'Fix the board footer']) {
    await insertTask(db, { title, summary: title, tags: ['ui', 'webview'] }, { embedding: zero });
  }
  await describeTags(db, { ui: 'what the user sees and clicks' });
  const msgSid = shortId((await insertMessage(db, 'the board header is cut off')).id);
  await runStep(db, JSON.stringify({ page: 'triage', message: msgSid, role: 'triage', acs: ['Header shows in full'] }), ArgvKind.requests);

  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify({ page: 'triage', message: msgSid, role: 'triage', ac: 1, triage: 'extract', showTagDescriptions: true }), ArgvKind.requests);
  log.mockRestore();
  await db.close();
  if (saved === undefined) delete process.env.GUIDE_PROJECT_ROOT;
  else process.env.GUIDE_PROJECT_ROOT = saved;

  const out = lines.join('\n');
  expect(out).toContain('Tags (by usage):\n');
  expect(out).toContain('  ui(2) — what the user sees and clicks\n');
  expect(out).toContain('  webview(2) — (no description yet)\n');
});
