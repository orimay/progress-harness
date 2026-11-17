import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { dismissFinding, listParkedFindings } from './db/messages.ts';
import { SettingKey, writeSetting } from './db/settings.ts';
import { runStep } from './step.ts';

/**
 * Audit issue 10: the supervisor parked the same "worker spawn ENOENT" report five times across
 * 2026-11-15/16. An identical report still waiting for the user is filed once; repeats fold in.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-finding-dedupe-'));

async function step(db: Surreal, payload: unknown): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return out.join('\n');
}

const REPORT = '[supervisor] worker spawn failed: spawn guide ENOENT';

describe('an identical parked report is filed once', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('five identical reports leave one waiting finding', async () => {
    const outs: string[] = [];
    for (let i = 0; i < 5; i++) outs.push(await step(db, { page: 'park', kind: 'bug', text: REPORT }));
    const parked = await listParkedFindings(db);
    expect(parked.filter(m => m.text === REPORT)).toHaveLength(1);
    expect(outs[4]).toMatch(/already parked/);
  });

  it('with autoaccept on, a repeat still folds into the queued one', async () => {
    await writeSetting(db, SettingKey.findingAutoaccept, 'true');
    await step(db, { page: 'park', kind: 'bug', text: REPORT });
    const out = await step(db, { page: 'park', kind: 'bug', text: REPORT });
    expect(out).toMatch(/already parked/);
    const [rows] = await db.query<[unknown[]]>("SELECT id FROM message WHERE author = 'agent'");
    expect(rows).toHaveLength(1);
  });

  it('whitespace-only differences still fold in', async () => {
    await step(db, { page: 'park', kind: 'bug', text: REPORT });
    await step(db, { page: 'park', kind: 'bug', text: `  ${REPORT}\n` });
    expect(await listParkedFindings(db)).toHaveLength(1);
  });

  it('different text or different kind is a separate finding', async () => {
    await step(db, { page: 'park', kind: 'bug', text: REPORT });
    await step(db, { page: 'park', kind: 'bug', text: `${REPORT} (other path)` });
    await step(db, { page: 'park', kind: 'other', text: REPORT });
    expect(await listParkedFindings(db)).toHaveLength(3);
  });

  it('once the user decided it, the same report files anew', async () => {
    await step(db, { page: 'park', kind: 'bug', text: REPORT });
    const [first] = await listParkedFindings(db);
    await dismissFinding(db, first!.id);
    await step(db, { page: 'park', kind: 'bug', text: REPORT });
    const parked = await listParkedFindings(db);
    expect(parked).toHaveLength(1);
    expect(String(parked[0]!.id)).not.toBe(String(first!.id));
  });
});
