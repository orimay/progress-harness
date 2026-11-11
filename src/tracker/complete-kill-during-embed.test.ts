import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { setEmbedder } from './embed.ts';
import { runStep } from './step.ts';

/**
 * A process killed while the `complete` page loads the embedding model must not leave the task in
 * `validating` with no completion stamp (h1qon93mm4o9zfaah12w: exit 137 right after "Loading
 * embedding model"). The kill is modelled as an embedder that never returns: whatever the page
 * wrote before its first `embed()` is all a SIGKILL there would leave behind.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-complete-kill-root-'));

describe('complete killed during the embedder load', () => {
  let db: Surreal;
  let task: TaskRecord;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    task = await insertTask(
      db,
      { title: 'ship the report', summary: 'ship the report', acs: ['the check exits 0'] },
      { embedding: ZERO_EMBEDDING },
    );
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('leaves the task out of validating until its stamp is written', async () => {
    let loading!: () => void;
    const modelLoading = new Promise<void>(resolve => (loading = resolve));
    setEmbedder(() => {
      loading();
      return new Promise<never>(() => {});
    });
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
    const run = runStep(
      db,
      JSON.stringify({
        page: 'complete',
        files: [],
        task: shortId(task.id),
        evidence: 'x'.repeat(2_000),
        check: 'node -e "process.exit(0)"',
        acChecks: [
          {
            ac: 1,
            checked: 'node -e "process.exit(0)"',
            result: 'exit 0, nothing printed',
            reachedFrom: 'src/extension/index.ts activate → code under test',
          },
        ],
        userEffect: 'none: test-only',
      }),
      ArgvKind.requests,
    );
    const first = await Promise.race([modelLoading.then(() => 'loading'), run]);
    expect(first, out.join('\n')).toBe('loading');

    const [rows] = await db.query<[TaskRecord[]]>('SELECT state, dx_notes FROM $id', {
      id: task.id,
    });
    const row = rows?.[0];
    expect(row?.dx_notes ?? '').not.toContain('Verified: ');
    expect(row?.state).toBe('open');
  });
});
