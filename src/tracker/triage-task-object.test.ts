import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { runStep } from './step.ts';

/**
 * Triage workers sent `"task":{title,body,files}` beside `acs` (13 of 38 runs). The refusal said only
 * `"task" must be string`, so each run spent a help call and extra round trips. It now names the
 * extract call, with a full example.
 */

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const capture = (...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  };
  const log = vi.spyOn(console, 'log').mockImplementation(capture);
  const error = vi.spyOn(console, 'error').mockImplementation(capture);
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  error.mockRestore();
  return { code, out: lines.join('\n') };
}

beforeEach(async () => {
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
});

describe('triage with a task object', () => {
  it('refusal names the extract call with an example', async () => {
    const { code, out } = await step({
      page: 'triage',
      message: 'abc123',
      acs: ['Board shows the count'],
      task: { title: 'Show count', body: 'Board shows the count', files: ['src/a.ts'] },
    });
    expect(code).not.toBe(0);
    expect(out).toContain('"triage":"extract"');
    expect(out).toContain(
      '{"page":"triage","message":"abc123","ac":1,"triage":"extract","ask":"<title + body>"',
    );
    expect(out).toContain('"files":["<file read>"]');
    expect(out).not.toContain('must be string');
  });

  it('a string task on triage is not refused for its type', async () => {
    const { out } = await step({ page: 'triage', message: 'abc123', task: 'xyz' });
    expect(out).not.toContain('not new task object');
  });

  it('a task object on another page keeps the generic refusal', async () => {
    const { out } = await step({ page: 'start', task: { title: 'x' } });
    expect(out).toContain('"task" must be string');
  });
});
