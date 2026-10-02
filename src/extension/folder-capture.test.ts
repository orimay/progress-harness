import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileCapture } from './folder-capture.ts';
import { connectGuide, disposeGuide, getBoardData, setGuideRuntime } from './guide.ts';

/**
 * A MESSAGE BELONGS TO THE FOLDER IT WAS TYPED IN (msg:45hh7iiu1sm573p7czod): "when I add a task
 * and switch to another folder, I see my text logged for another folder". The user adds in A and
 * switches to B before the write returns; the words and the image pasted with them land in A, and
 * B's inbox never shows them.
 */
const A = mkdtempSync(join(tmpdir(), 'harness-capture-a-'));
const B = mkdtempSync(join(tmpdir(), 'harness-capture-b-'));
const WORDS = 'fix the header layout in folder A';
const IMAGE = { name: 'clipboard-1.png', mime: 'image/png', data: 'iVBORw0KGgo=' };
const saved = {
  GUIDE_ENGINE: process.env.GUIDE_ENGINE,
  GUIDE_PROJECT_ROOT: process.env.GUIDE_PROJECT_ROOT,
  GUIDE_DB_DIR: process.env.GUIDE_DB_DIR,
};

const inboxTexts = async (root: string) =>
  ((await getBoardData(root)).inbox ?? []).map(m => m.text);

async function attachmentCount(root: string): Promise<number> {
  const [rows] = await (await connectGuide(root)).query<[{ n: number }[]]>(
    'SELECT count() AS n FROM attachment GROUP ALL',
  );
  return rows[0]?.n ?? 0;
}

beforeAll(() => {
  // One in-memory store per folder runtime, no daemon; nothing inherited from a live session.
  process.env.GUIDE_ENGINE = 'mem';
  delete process.env.GUIDE_PROJECT_ROOT;
  delete process.env.GUIDE_DB_DIR;
  for (const root of [A, B]) mkdirSync(join(root, '.guide'), { recursive: true });
  setGuideRuntime(B);
  setGuideRuntime(A);
});
afterAll(() => {
  disposeGuide();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const root of [A, B]) rmSync(root, { recursive: true, force: true });
});

describe('adding a message, then switching folder before the write returns', () => {
  it("files the words and the pasted image in the folder they were typed in, never in the other's", async () => {
    const filing = fileCapture(A, WORDS, [IMAGE]);
    setGuideRuntime(B);
    expect(await filing).toEqual({});

    expect(await inboxTexts(A)).toEqual([WORDS]);
    expect(await inboxTexts(B)).toEqual([]);
    expect(await attachmentCount(A)).toBe(1);
    expect(await attachmentCount(B)).toBe(0);
  });
});
