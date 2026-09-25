import type { Surreal } from 'surrealdb';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { shortId } from '../tracker/display.ts';
import { runStep } from '../tracker/step.ts';

/**
 * A RESUMED WORKER IS HANDED ITS TASK'S WORK PAGE — which it was not, silently, for as long as the
 * resume brief has existed.
 *
 * `readWorkPage()` in `harness.ts` sent a BARE `{"page":"work","role":"task","probe":true}`, on the
 * reasoning that `probe` kept the read from claiming a second task. The `work` page has never
 * accepted `probe`, so the tracker refused every one of those calls with a field error, `runGuide`
 * threw, and the `catch` handed back '' — leaving each resumed worker with the literal fallback
 * string `{"page":"work","role":"task"}` in place of its body, criteria and work log. Nothing
 * surfaced, because an empty work page is indistinguishable from an unreachable tracker.
 *
 * Naming the task is also the guard `probe` was standing in for: bare, the page routes, and the
 * task lane's router CLAIMS the next leaf when nothing is active.
 *
 * Both halves are pinned here — the tracker's actual behaviour on the two payload shapes, and the
 * shape `harness.ts` sends — because the bug was that the two disagreed and neither side said so.
 */
const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');
const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-resume-brief-root-'));

/** Run one step and return its exit code plus every line printed to stdout. */
async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

describe('the work page the resume brief reads', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('refuses the bare probe form the brief used to send', async () => {
    const refused = await step(db, { page: 'work', role: 'task', probe: true });
    expect(refused.code).not.toBe(0);
    expect(refused.out.join('\n')).toContain('does not accept "probe"');
  });

  it('renders the named task — body, criteria and work log — and claims nothing', async () => {
    const task = await insertTask(
      db,
      {
        title: 'the body a resumed worker needs to read',
        summary: 'resume brief carries the task',
        acs: ['the resumed worker reads the body it was given'],
        state: 'in_progress',
      },
      { embedding: ZERO_EMBEDDING },
    );
    const sid = shortId(task.id);
    const logged = await step(db, { page: 'progress', task: sid, text: 'wired the first half' });
    expect(logged.code).toBe(0);

    const rendered = await step(db, { page: 'work', task: sid });
    expect(rendered.code).toBe(0);
    const text = rendered.out.join('\n');
    // The page prints the task's headline, its criteria and the log — the three things a resumed
    // worker had been left to fetch for itself (the full body is one `show` away, as the page says).
    expect(text).toContain('resume brief carries the task');
    expect(text).toContain('the resumed worker reads the body it was given');
    expect(text).toContain('wired the first half');

    // The page only displays: the row it rendered is still the row it read.
    const [rows] = await db.query<[{ state: string }[]]>('SELECT * FROM $id', { id: task.id });
    expect(rows?.[0]?.state).toBe('in_progress');
  });
});

describe('what the brief actually sends', () => {
  it('names the task instead of probing, and reads nothing without an id', () => {
    expect(harness).toContain("JSON.stringify({ page: 'work', task: taskId })");
    expect(harness).toContain("if (taskId === undefined) return '';");
    expect(harness).toContain("const work = resume ? await readWorkPage(root, taskId) : '';");
    // The refused payload is gone from the call, and survives only in the comment that records
    // why: a resume that sends it gets a field error and an empty brief.
    const probing = harness
      .split('\n')
      .filter(line => line.includes("page: 'work'") && line.includes('probe'));
    expect(probing).toHaveLength(0);
  });
});
