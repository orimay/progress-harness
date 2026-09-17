import { type Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './db/engine.ts';
import { insertTask, parkMergeCandidate } from './db/tasks.ts';

/**
 * The merge prompt has to be READABLE, because it asks for a decision. Until 2026-09-15 it
 * interpolated the other task's `title`, and in this tracker a title is the whole FILING — the
 * user was handed a machine tag plus ~2000 characters of file paths, line numbers and shell
 * snippets, and still could not tell what the other ticket was ABOUT (task
 * glbp5i1k9fluhht4o9fs, from their verbatim complaint). It now names each ticket in ONE plain
 * sentence, says in plain words why a similarity score is not itself the decision, and quotes
 * neither body.
 *
 * The live-tree twin of this pin is in `packages/guide-cli/src/step.test.ts` ('the
 * merge-candidate prompt names both tickets in plain words'), which drives the same generator
 * end-to-end through the CLI's `answer` page; this one calls `parkMergeCandidate` directly, so
 * it needs no embedder and no similarity fixture.
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

/** A body shaped like the real ones: multi-sentence engineering prose with paths, ids and code
 * spans. If any of it reaches the prompt, the substring assertions below fail. */
const body = (tag: string): string =>
  `${tag} root cause is pinned to one tier in path_written (plugins/progress-guide/hooks/subagent.sh:569): ` +
  `\`if [ "$uniq_base" = 1 ]\` looks for /<basename> ANYWHERE in the write-evidence haystack. ` +
  `MEASURED 2026-09-09 on task xd0zgmz4bs20yd4nnght, reproduced by lifting the tier logic into a ` +
  `standalone script with that single path as WORKER_INPUTS: \`MATCH tier3 basename\`. THE FIX: reject ` +
  `an occurrence that is part of an absolute path outside $repo, since an absolute write target ` +
  `localises itself completely and never needs the suffix tier at all, ${tag} ${tag} ${tag}.`;

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb(`harness-merge-prompt_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

describe('parkMergeCandidate — the prompt is plain words, never a pasted task body', () => {
  it('names both tickets in one sentence apiece and quotes NEITHER filing', async () => {
    const otherBody = body('The SubagentStop commit gate misattributes a peer lane dirty file.');
    const ownBody = body('The commit gate blocks a worker over a file it never wrote.');
    const otherSummary = 'Commit gate blames a peer lane for a file this worker never touched';
    const ownSummary = 'Worker cannot return: gate demands a commit of someone else work';

    const other = await insertTask(db, { summary: otherSummary, title: otherBody }, NO_EMBED);
    const self = await insertTask(db, { summary: ownSummary, title: ownBody }, NO_EMBED);
    await parkMergeCandidate(db, self, { similarity: 0.91, task: other });

    const [rows] = await db.query<[{ questions?: { ask: string }[] }[]]>('SELECT * FROM $id', {
      id: self.id,
    });
    const ask = rows?.[0]?.questions?.[0]?.ask ?? '';

    // ONE plain sentence apiece: both summaries are there, in full, and nothing is code.
    expect(ask).toContain(otherSummary);
    expect(ask).toContain(ownSummary);
    expect(ask).not.toContain('`');
    expect(ask).not.toContain('\n');

    // Readable in one pass, and no span of either FILING is quoted. 200 characters is the window
    // the task's done-when names; the old prompt failed this on the first window.
    expect(ask.length).toBeLessThanOrEqual(600);
    for (const text of [otherBody, ownBody]) {
      for (let i = 0; i + 200 <= text.length; i += 1) {
        expect(ask).not.toContain(text.slice(i, i + 200));
      }
    }

    // It does not pretend to have decided, and it says why in plain words rather than printing a
    // similarity number and leaving the reader to guess what that licenses.
    expect(ask).toMatch(/may be the same piece of work/i);
    expect(ask).toMatch(/read both/i);
    expect(ask).not.toMatch(/similarity 0\./i);
  });
});
