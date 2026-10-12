import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { runStep } from '../tracker/step.ts';
import { connectGuide, disposeGuide, setGuideRuntime } from './guide.ts';
import { readGuidanceEntries } from './guidance-intent.ts';

/**
 * GUIDANCE BELONGS TO ITS FOLDER. Each folder tab is its own tracker, and the topic index the
 * Guidance tab lists and agents are briefed from is that tracker's: a rule filed while folder A is
 * active is listed and briefed in A, and never in B.
 */
const A = mkdtempSync(join(tmpdir(), 'harness-guidance-a-'));
const B = mkdtempSync(join(tmpdir(), 'harness-guidance-b-'));
const RULE = 'Folder A rule\nOnly folder A agents read this.';
const prevEngine = process.env.GUIDE_ENGINE;

/** One tracker page in folder `root`, as an agent there runs it; what it printed. */
async function step(root: string, payload: unknown): Promise<string> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await runStep(await connectGuide(root), JSON.stringify(payload), ArgvKind.requests);
  } finally {
    log.mockRestore();
  }
  return lines.join('\n');
}

beforeAll(async () => {
  // One in-memory store per folder runtime, no daemon.
  process.env.GUIDE_ENGINE = 'mem';
  for (const root of [A, B]) mkdirSync(join(root, '.guide'), { recursive: true });
  setGuideRuntime(B);
  setGuideRuntime(A);
  await step(A, { page: 'topic', tag: 'folder-a', text: RULE, rule: 'Follow it.', tagDescriptions: { 'folder-a': 'folder A rules' } });
});
afterAll(() => {
  disposeGuide();
  if (prevEngine === undefined) delete process.env.GUIDE_ENGINE;
  else process.env.GUIDE_ENGINE = prevEngine;
  for (const root of [A, B]) rmSync(root, { recursive: true, force: true });
});

describe('guidance across two folders', () => {
  it('is listed on the Guidance tab only in the folder it was filed in', async () => {
    setGuideRuntime(A);
    expect((await readGuidanceEntries(await connectGuide())).map(e => e.text)).toEqual([RULE]);
    setGuideRuntime(B);
    expect(await readGuidanceEntries(await connectGuide())).toEqual([]);
  });

  it("is briefed to agents of its own folder, never to another folder's", async () => {
    expect(await step(A, { page: 'topic', tag: 'folder-a' })).toContain('Folder A rule');
    expect(await step(A, { page: 'topic' })).toContain('folder-a');
    expect(await step(B, { page: 'topic', tag: 'folder-a' })).toContain('nothing is filed under "folder-a"');
    expect(await step(B, { page: 'topic' })).not.toContain('folder-a');
  });
});
