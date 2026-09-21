import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './db/engine.ts';
import { shortId } from './db/schema.ts';
import {
  flagMergeCandidate,
  insertTask,
  mergeTasks,
  nextLeaf,
  openMergeCandidates,
  settleMergeCandidate,
} from './db/tasks.ts';

/**
 * WHO DECIDES a merge, and whether the task can still be worked while it is undecided.
 *
 * MEASURED 2026-09-21 22:24-22:28: six tasks were flagged as merge candidates in three minutes and
 * all six stopped dead. The flag was written into `questions[]`, and an unanswered question makes
 * a task non-actionable by derivation — so the mechanism guaranteed the USER was the only possible
 * reader, while the prompt it carried said the reader was a worker. The user's ruling (2026-09-15,
 * and again on seeing the six): "LLM must always decide itself, unless user's decision is
 * absolutely needed there."
 *
 * So the pin is not on the prompt's wording — it is on the mechanism: a nomination goes on
 * `merge_candidates`, the task stays in the router, and the worker that picks it up is handed both
 * commands that settle it.
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb(`harness-merge-candidate_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

const task = (summary: string) =>
  insertTask(db, { summary, title: `${summary} — the whole filing, at length.` }, NO_EMBED);

const reload = async (id: Parameters<typeof settleMergeCandidate>[1]) => {
  const [rows] = await db.query<[Parameters<typeof openMergeCandidates>[0][]]>(
    'SELECT * FROM $id',
    { id },
  );
  return rows[0];
};

describe('a nomination leaves the task WORKABLE', () => {
  it('records the pair without parking a question, and the router still serves the task', async () => {
    const other = await task('Commit gate blames a peer lane for a file nobody touched');
    const self = await task('Worker cannot return: gate demands someone else commit');

    await flagMergeCandidate(db, self, { similarity: 0.91, task: other });
    const flagged = await reload(self.id);

    // The whole fix, in one assertion: no question was parked, so nothing about this nomination
    // makes the task wait on a human.
    expect(flagged.questions ?? []).toHaveLength(0);
    expect(openMergeCandidates(flagged)).toEqual([
      expect.objectContaining({ other: shortId(other.id), similarity: 0.91 }),
    ]);

    // And it is still the work the router hands out — the six flagged tasks were not.
    const served = await nextLeaf(db);
    expect(served).not.toBeNull();
    expect([shortId(other.id), shortId(self.id)]).toContain(shortId(served!.id));
  });

  it('records the same pair once, however often detection runs', async () => {
    const other = await task('Task search has no embedder registered');
    const self = await task('Similarity always comes back NaN in search');

    await flagMergeCandidate(db, self, { similarity: 0.88, task: other });
    await flagMergeCandidate(db, await reload(self.id), { similarity: 0.9, task: other });

    expect((await reload(self.id)).merge_candidates).toHaveLength(1);
  });
});

describe('settling — the second of the two ways a nomination ends', () => {
  it("keeps the ruling and the reader's words, and shows the pair to nobody again", async () => {
    const other = await task('Task view: surface the originating message');
    const self = await task('Task search has no embedder registered');
    const otherSid = shortId(other.id);

    await flagMergeCandidate(db, self, { similarity: 0.888, task: other });
    expect(await settleMergeCandidate(db, self.id, otherSid, 'one is search, one is a view')).toBe(
      true,
    );

    const settled = await reload(self.id);
    // Kept, not dropped: the entry IS what stops the pair being nominated a second time.
    expect(settled.merge_candidates).toHaveLength(1);
    expect(settled.merge_candidates?.[0]).toMatchObject({
      note: 'one is search, one is a view',
      settled: 'separate',
    });
    expect(openMergeCandidates(settled)).toHaveLength(0);
  });

  it('refuses when there is no open nomination for that pair — nothing to settle twice', async () => {
    const other = await task('Fallback chains editor on the Profiles tab');
    const self = await task('Session limit: hold the account, not the lane');
    const otherSid = shortId(other.id);

    expect(await settleMergeCandidate(db, self.id, otherSid, 'unrelated')).toBe(false);
    await flagMergeCandidate(db, self, { similarity: 0.76, task: other });
    expect(await settleMergeCandidate(db, self.id, otherSid, 'unrelated')).toBe(true);
    expect(await settleMergeCandidate(db, self.id, otherSid, 'unrelated')).toBe(false);
  });
});

describe('a merge leaves no nomination naming a row that is gone', () => {
  it("drops every task's entry for the folded row, keeper included", async () => {
    const keeper = await task('The surviving ticket');
    const fold = await task('The duplicate ticket');
    const bystander = await task('A third ticket that was flagged against the duplicate');
    const foldSid = shortId(fold.id);

    await flagMergeCandidate(db, keeper, { similarity: 0.8, task: fold });
    await flagMergeCandidate(db, bystander, { similarity: 0.79, task: fold });

    await mergeTasks(db, keeper.id, fold.id);

    // `merge_candidates` holds SHORT IDS, not record links, so no REFERENCE cascade reaches them:
    // without the explicit sweep both of these would name a deleted row.
    for (const id of [keeper.id, bystander.id]) {
      const row = await reload(id);
      expect((row.merge_candidates ?? []).map(c => c.other)).not.toContain(foldSid);
    }
  });
});

describe('the pages are wired to it', () => {
  const step = readFileSync(join(__dirname, 'step.ts'), 'utf8');

  it('prints BOTH settling commands in the brief, and read-both-first before either', () => {
    // The brief's own text, asserted on the source rather than on a rendered page: the lines are
    // generated in `mergeCheckLines`, and what matters is that neither command can go missing.
    const block = step.slice(
      step.indexOf('function mergeCheckLines'),
      step.indexOf('Every ancestor of a loaded context'),
    );
    expect(block).toContain('Read BOTH tickets first');
    expect(block).toContain('"page":"show"');
    expect(block).toContain('"confirm":true');
    expect(block).toContain('"separate":true');
    // It never routes the decision to the user.
    expect(block).not.toContain('"page":"answer"');
  });

  it('shows the block on the dispatch brief AND the work page — a resumed worker sees it too', () => {
    expect(step).toContain('...mergeCheckLines(sid, task),');
    expect(step).toContain("for (const line of mergeCheckLines(sid, task, '')) console.log(line);");
  });

  it('records rather than parks at the detection point, in both answer paths', () => {
    expect(step.match(/flagMergeCandidate\(/g)).toHaveLength(1);
    expect(step).not.toContain('parkMergeCandidate');
    expect(step.match(/for the next worker on it to settle/g)).toHaveLength(2);
  });

  it('takes "separate" on the merge page, with no confirm gate and a mandatory reason', () => {
    expect(step).toContain("'merge': ['task', 'to', 'confirm', 'separate', 'why'],");
    const run = step.slice(step.indexOf('async function runMerge'), step.indexOf('ORDER_TEXT_LEN'));
    // Answered BEFORE the confirm gate: there is nothing to confirm, and the gate would be a
    // second round-trip on a call that destroys nothing.
    expect(run.indexOf('state.separate === true')).toBeLessThan(
      run.indexOf('if (state.confirm !== true)'),
    );
    expect(run).toContain('no reason given for keeping them separate');
    expect(run).toContain('settleMergeCandidate(db, duplicate.id, targetSid, why)');
  });
});
