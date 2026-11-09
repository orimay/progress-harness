import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * Two criteria given the same result text are refused (one verification cannot stand for two), and
 * the refusal says what to send instead — msg 6iav0l36: workers sent identical results and the old
 * reply only asked a question.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-same-result-root-'));

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

describe('identical per-criterion result text', () => {
  it('is refused with the entry to re-send and both criteria named', async () => {
    const task = await insertTask(
      db,
      {
        title: 'ship the report',
        summary: 'ship the report',
        verify: 'the report is written and its check exits 0',
        acs: ['the report leads with its finding', 'the check exits 0'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    const sid = shortId(task.id);
    const { code, out } = await step({
      page: 'complete',
      task: sid,
      evidence: 'report written, check run',
      check: 'node -e "process.exit(0)"',
      acChecks: [
        { ac: 1, checked: 'grep -n "lead" src/report.md', result: 'exit 0, all good', reachedFrom: 'src/extension/index.ts activate → code under test' },
        { ac: 2, checked: 'node -e "process.exit(0)"', result: 'Exit 0,  all good', reachedFrom: 'src/extension/index.ts activate → code under test' },
      ],
    });
    expect(code).not.toBe(0);
    expect(out).toContain('criteria 1 and 2 were given SAME result text');
    expect(out).toContain('{"ac":2,"checked":"<what you ran/read for it>","result":"<what came back for it>"}');
    expect(out).toContain('criterion 1: "the report leads with its finding"; criterion 2: "the check exits 0"');
    expect(out).toContain(`{"page":"extend","task":"${sid}"}`);
  });
});
