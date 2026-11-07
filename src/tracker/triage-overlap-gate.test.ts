import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { listAllTasks } from './db/tasks.ts';
import { registerModelEmbedder } from './embed-model.ts';
import { runStep } from './step.ts';

/**
 * A REWORDED RE-ASK IS STOPPED AT THE DUPLICATE GATE (msg nc0741nd0on03xmnv2d9).
 *
 * Two triage passes extracted "Fix five failing task-page story tests" and "Fix 6 failing
 * task-page story tests" — the second names one more story, and the five they share are the same
 * five. No AC string matched, and `extract`'s gate only knew exact AC matches, so both were filed.
 * The gate also searches the ask semantically now; this runs the real embedder, since the
 * threshold it guards is measured against that model.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-overlap-gate-root-'));

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

beforeAll(() => {
  registerModelEmbedder();
});

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

const FIVE = {
  message:
    'Five Storydeck story tests fail under npx vp test run app/pages/task/ in apps/shop, the same with and without this task\'s faketest.auto-imports.ts change: details.tpl.stories.ts:89 Postponing, and relations.tpl.stories.ts:185/193/201/209 Picker Query Plain, Picker Query Tag, Picker Query Exact, Picker No Matches.',
  ac: "Running npx vp test run app/pages/task/ in apps/shop passes the story tests details.tpl.stories.ts Postponing and relations.tpl.stories.ts Picker Query Plain, Picker Query Tag, Picker Query Exact and Picker No Matches (0 failed for these five), proven by that command's output.",
  ask: 'Fix the five failing Storydeck story tests under app/pages/task/ in apps/shop: details.tpl.stories.ts:89 Postponing, and relations.tpl.stories.ts:185/193/201/209 Picker Query Plain, Picker Query Tag, Picker Query Exact, Picker No Matches. They fail with and without the faketest.auto-imports.ts change from task yiwyafn2np1ja929rc0s, so the cause is elsewhere. Find the root cause and fix it (story or component, whichever is wrong).',
  verify: 'npx vp test run app/pages/task/ in apps/shop shows 0 failures for those five stories.',
  summary: 'Fix five failing task-page story tests',
};

const SIX = {
  message:
    "8 tests fail on the current tree with or without this task's change (checked by reverting it and rerunning): app/features/task/mocks.test.ts:40 pays rent on the 1st of the month, app/features/task/ui/a-swipe-undoes-a-done-subtask.test.ts:347, and storydeck stories TaskDetailShell.stories.ts:112 Premium Hidden, pages/task/[taskId]/details.tpl.stories.ts:89 Postponing, pages/task/[taskId]/relations.tpl.stories.ts:185/193/201/209 Picker Query Plain/Tag/Exact, Picker No Matches. See: npx vp test run <those files> in apps/shop.",
  ac: 'pages/task/[taskId]/relations.tpl.stories.ts stories Picker Query Plain, Picker Query Tag, Picker Query Exact and Picker No Matches pass in apps/shop (exit 0, 0 failed)',
  ask: "Fix the 6 failing storydeck story tests in apps/shop: TaskDetailShell.stories.ts:112 Premium Hidden, pages/task/[taskId]/details.tpl.stories.ts:89 Postponing, and pages/task/[taskId]/relations.tpl.stories.ts:185/193/201/209 Picker Query Plain/Tag/Exact and Picker No Matches. They fail on the current tree independent of task 4fh6r8tj9qq15ztwssm8's change. Find the root cause(s) (shared or per file) and fix them.",
  verify: 'npx vp test run on the three story files in apps/shop exits 0, 0 failed',
  summary: 'Fix 6 failing task-page story tests',
};

async function extract(filing: typeof FIVE) {
  const msgSid = shortId((await insertMessage(db, filing.message)).id);
  await step({ page: 'triage', message: msgSid, role: 'triage', acs: [filing.ac] });
  const res = await step({
    page: 'triage',
    message: msgSid,
    role: 'triage',
    ac: 1,
    triage: 'extract',
    ask: filing.ask,
    verify: filing.verify,
    summary: filing.summary,
    confirm: true,
  });
  await step({ page: 'triage', message: msgSid, role: 'triage', triage: 'done' });
  return res;
}

describe('triage extract: an overlapping re-ask', () => {
  it('stops the 6-story task at the duplicate gate with a merge offer naming the 5-story task', async () => {
    expect((await extract(FIVE)).code).toBe(0);
    const [five] = await listAllTasks(db);
    expect(five.summary).toBe(FIVE.summary);

    const res = await extract(SIX);

    expect(res.code).toBe(0);
    expect(res.out).toContain('Possible duplicate');
    expect(res.out).toContain(shortId(five.id));
    expect(res.out).toContain('"duplicateAction":"merge"');
    expect((await listAllTasks(db)).map(t => t.summary)).toEqual([FIVE.summary]);
  });
});
