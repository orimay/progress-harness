import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskQuestion, TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { questionsBlock, shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * Task `dy1azeli5eu79dvz05cu`: a start page for an 11-question task was 75KB — every answered
 * question printed in full in the Questions block, then again in the brief's `decisions:` block.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-start-questions-root-'));
const BODY = (i: number): string => `ASK-BODY-${i} ${'a'.repeat(3000)}`;
const ANSWER = (i: number): string => `ANSWER-BODY-${i} ${'z'.repeat(3000)}`;

function questions(): TaskQuestion[] {
  return Array.from({ length: 11 }, (_, i) => ({
    id: `q00000${i.toString(36)}`,
    ask: BODY(i),
    summary: `summary ${i}`,
    ...(i === 9
      ? { settled: ANSWER(i), settled_by: 'evidence' }
      : i === 10
        ? { answer: ANSWER(i), answer_retracted_to: 'later ruling' }
        : { answer: ANSWER(i) }),
  }));
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('start page of a task with many resolved questions', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('prints each resolved question once, on one line, with a pointer to show', async () => {
    const task = await insertTask(
      db,
      { title: 'Many questions', summary: 'Many questions', verify: 'holds', acs: ['holds'] },
      { embedding: ZERO_EMBEDDING },
    );
    await db.query('UPDATE $id SET questions = $questions', {
      id: task.id,
      questions: questions(),
    });
    const sid = shortId(task.id);

    const { code, out } = await step(db, { page: 'start', task: sid });
    expect(code).toBe(0);
    expect(out.length).toBeLessThan(20_000);
    for (let i = 0; i < 11; i++) {
      expect(count(out, `ASK-BODY-${i} `)).toBe(0);
      expect(count(out, `summary ${i} →`)).toBe(1);
    }
    for (let i = 0; i < 10; i++) expect(count(out, `ANSWER-BODY-${i} `)).toBe(1);
    expect(out).toContain('  [✓] q000000: summary 0 → answer: ANSWER-BODY-0 ');
    expect(out).toContain(
      "  [=] q000009: summary 9 → settled on evidence (NOT user's words): ANSWER-BODY-9 ",
    );
    expect(out).toContain(
      '  [✗] q00000a: summary 10 → answer RETRACTED, do not act on it; replaced by: later ruling',
    );
    expect(out).toContain(`full ask and answer: {"page":"show","task":"${sid}"}`);
    expect(out).toContain('decisions: 11 resolved question(s)');
  });
});

describe('questionsBlock compact', () => {
  it('keeps open questions in full, with their answer and settle calls', () => {
    const task = {
      id: { id: 'tcompact' },
      questions: [
        { id: 'qopen01', ask: BODY(1), summary: 'open one', verify: 'decided' },
        { id: 'qdone02', ask: BODY(2), summary: 'done one', answer: ANSWER(2) },
      ],
    } as unknown as TaskRecord;
    const out = questionsBlock(task, { compact: true });
    expect(out).toContain(`  [?] qopen01: ${BODY(1)}  (verify: decided)`);
    expect(out).toContain('"question":"qopen01","answer":"<their words>"');
    expect(out).toContain('  [✓] qdone02: done one → answer: ANSWER-BODY-2 ');
    expect(out).not.toContain('ASK-BODY-2');
  });
});
