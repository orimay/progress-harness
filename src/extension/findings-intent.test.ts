import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { CLI } from '../tracker/cli-env.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import {
  approveFinding,
  dismissFinding,
  listHeldFindings,
  listParkedFindings,
  listUnprocessedMessages,
  PARKED_FINDINGS_QUERY,
  type ParkedFindingRow,
  parkFinding,
} from '../tracker/db/messages.ts';
import { shortId } from '../tracker/db/schema.ts';
import { readFindingSettings } from '../tracker/db/settings.ts';
import { runStep } from '../tracker/step.ts';
import { type FindingsIntent, findingsPayload } from './findings-intent.ts';

/**
 * THE BOARD'S FINDINGS CONTROLS, END TO END ON THE TRACKER SIDE: each intent the Findings tab sends
 * is turned into the payload the host hands `runGuide`, and that payload is run through the REAL
 * `findings` page against an in-memory tracker. What is checked is the row the page wrote — an
 * approval that printed "approved" but left the finding out of the triage queue fails here.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-findings-intent-'));
mkdirSync(join(ROOT, '.guide'), { recursive: true });

let db: Surreal;
beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb(`findings_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

async function run(raw: string): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  // The host sends the tab's writes as the user (index.ts `runGuide` with `caller: 'user'`); a
  // `park` in the same file is an agent's.
  CLI.caller = raw.includes('"fromUser":true') ? 'user' : 'agent';
  try {
    return { code: await runStep(db, raw, ArgvKind.requests), out: out.join('\n') };
  } finally {
    CLI.caller = 'agent';
    log.mockRestore();
  }
}

const send = (intent: FindingsIntent) => run(findingsPayload(intent));

describe('the Findings tab, through the findings page', () => {
  it('Approve puts the finding in the triage queue, where the triage lane is served it', async () => {
    const finding = await parkFinding(db, 'foo.test.ts fails on main', 'failing-test');
    expect(await listUnprocessedMessages(db)).toEqual([]);

    const { code } = await send({ type: 'approveFinding', findingId: shortId(finding.id) });
    expect(code).toBe(0);
    expect(await listParkedFindings(db)).toEqual([]);
    expect((await listUnprocessedMessages(db)).map(m => m.id.toString())).toEqual([
      finding.id.toString(),
    ]);

    // What the triage worker is handed next is this message, through the normal triage flow.
    const triage = await run('{"role":"triage"}');
    expect(triage.out).toContain('"page":"triage"');
    expect(triage.out).toContain('foo.test.ts fails on main');
  });

  it('Dismiss takes it off the list and out of triage, with the user as the verdict', async () => {
    const finding = await parkFinding(db, 'rename foo in x.ts', 'improvement');

    const { code } = await send({ type: 'dismissFinding', findingId: shortId(finding.id) });
    expect(code).toBe(0);
    expect(await listParkedFindings(db)).toEqual([]);
    expect(await listUnprocessedMessages(db)).toEqual([]);
    const [rows] = await db.query<[{ verdict_by?: string; processed_at?: unknown }[]]>(
      'SELECT verdict_by, processed_at FROM $id',
      { id: finding.id },
    );
    expect(rows[0]?.verdict_by).toBe('user');
    expect(rows[0]?.processed_at).toBeDefined();
  });

  it('the autoaccept switch turns on and off, and a finding parked while on skips approval', async () => {
    expect((await send({ type: 'setFindingAutoaccept', on: true })).code).toBe(0);
    expect((await readFindingSettings(db)).autoaccept).toBe(true);
    const auto = await parkFinding(db, 'stray debug.log', 'leftover');
    expect(auto.approved_at).toBeDefined();
    expect(await listParkedFindings(db)).toEqual([]);

    expect((await send({ type: 'setFindingAutoaccept', on: false })).code).toBe(0);
    expect((await readFindingSettings(db)).autoaccept).toBe(false);
  });

  it('the policy editor saves the policy, and saving it empty clears it', async () => {
    const policy = 'fix bugs, ignore improvements';
    expect((await send({ type: 'setFindingPolicy', policy })).code).toBe(0);
    expect((await readFindingSettings(db)).policy).toBe(policy);

    expect((await send({ type: 'setFindingPolicy', policy: '' })).code).toBe(0);
    expect((await readFindingSettings(db)).policy).toBe('');
  });

  it('Disapprove takes an approval back out of the triage queue and back to waiting', async () => {
    const finding = await parkFinding(db, 'stray console.log in y.ts', 'leftover');
    const findingId = shortId(finding.id);
    expect((await send({ type: 'approveFinding', findingId })).code).toBe(0);
    expect(await listUnprocessedMessages(db)).toHaveLength(1);

    const { code, out } = await send({ type: 'disapproveFinding', findingId });
    expect(code).toBe(0);
    expect(out).toContain(`✓ disapproved msg:${findingId}`);
    expect(await listUnprocessedMessages(db)).toEqual([]);
    expect((await listParkedFindings(db)).map(m => m.id.toString())).toEqual([finding.id.toString()]);
    expect((await run('{"role":"triage"}')).out).not.toContain('"page":"triage"');
  });

  it('Disapprove leaves an approval alone once a triage run holds it', async () => {
    const finding = await parkFinding(db, 'foo.test.ts fails on main', 'failing-test');
    const findingId = shortId(finding.id);
    await send({ type: 'approveFinding', findingId });
    await run('{"role":"triage"}');

    const { out } = await send({ type: 'disapproveFinding', findingId });
    expect(out).toContain('triage already has it — unchanged');
    expect(await listUnprocessedMessages(db)).toHaveLength(1);
  });

  it('Hold keeps a finding out of the waiting list and the triage queue without dismissing it', async () => {
    const finding = await parkFinding(db, 'rename foo in x.ts', 'improvement');
    const findingId = shortId(finding.id);

    const { code } = await send({ type: 'holdFinding', findingId });
    expect(code).toBe(0);
    expect(await listParkedFindings(db)).toEqual([]);
    expect(await listUnprocessedMessages(db)).toEqual([]);
    expect((await listHeldFindings(db)).map(m => m.id.toString())).toEqual([finding.id.toString()]);
    const [rows] = await db.query<[{ processed_at?: unknown; approved_at?: unknown }[]]>(
      'SELECT processed_at, approved_at FROM $id',
      { id: finding.id },
    );
    expect(rows[0]?.processed_at).toBeUndefined();
    expect(rows[0]?.approved_at).toBeUndefined();

    expect((await send({ type: 'unholdFinding', findingId })).code).toBe(0);
    expect(await listHeldFindings(db)).toEqual([]);
    expect((await listParkedFindings(db)).map(m => m.id.toString())).toEqual([finding.id.toString()]);
  });

  it('Edit rewrites the text and adds the user context, which the board reads and triage is shown', async () => {
    const finding = await parkFinding(db, 'foo.ts crashes', 'bug');
    const findingId = shortId(finding.id);

    const { code } = await send({
      type: 'editFinding',
      findingId,
      text: 'foo.ts:42 crashes on empty input',
      note: 'only on Windows paths',
    });
    expect(code).toBe(0);
    const [rows] = await db.query<[ParkedFindingRow[]]>(PARKED_FINDINGS_QUERY);
    expect(rows.map(r => [r.text, r.finding_note])).toEqual([
      ['foo.ts:42 crashes on empty input', 'only on Windows paths'],
    ]);

    await send({ type: 'approveFinding', findingId });
    const triage = await run('{"role":"triage"}');
    expect(triage.out).toContain('foo.ts:42 crashes on empty input');
    expect(triage.out).toContain('User added context to it');
    expect(triage.out).toContain('only on Windows paths');
  });

  it('Edit with an empty context clears it, and a held finding can be edited too', async () => {
    const finding = await parkFinding(db, 'rename foo', 'improvement');
    const findingId = shortId(finding.id);
    await send({ type: 'holdFinding', findingId });
    await send({ type: 'editFinding', findingId, text: 'rename foo', note: 'soon' });
    expect((await listHeldFindings(db))[0]?.finding_note).toBe('soon');

    expect((await send({ type: 'editFinding', findingId, text: 'rename foo', note: '' })).code).toBe(0);
    expect((await listHeldFindings(db))[0]?.finding_note).toBeUndefined();
  });

  it('Edit of an approved finding lands and keeps it approved; refused once dismissed, and with empty text', async () => {
    const finding = await parkFinding(db, 'foo', 'bug');
    const findingId = shortId(finding.id);
    const read = async () =>
      (await db.query<[{ text: string; approved_at?: unknown }[]]>('SELECT text, approved_at FROM $id', {
        id: finding.id,
      }))[0][0];

    expect((await send({ type: 'editFinding', findingId, text: '  ', note: '' })).code).not.toBe(0);
    await approveFinding(db, finding.id);
    expect((await send({ type: 'editFinding', findingId, text: 'bar', note: '' })).code).toBe(0);
    expect(await read()).toMatchObject({ text: 'bar', approved_at: expect.anything() });

    const other = await parkFinding(db, 'baz', 'bug');
    await dismissFinding(db, other.id);
    const refused = await send({ type: 'editFinding', findingId: shortId(other.id), text: 'qux', note: '' });
    expect(refused.code).not.toBe(0);
    const [rows] = await db.query<[{ text: string }[]]>('SELECT text FROM $id', { id: other.id });
    expect(rows[0]?.text).toBe('baz');
  });

  it('a finding id the page does not know fails the intent instead of passing quietly', async () => {
    // A non-zero exit is what `runGuide` throws on, and that is the board's error banner.
    const { code } = await send({ type: 'approveFinding', findingId: 'nosuch1' });
    expect(code).not.toBe(0);
  });
});

describe('the host routes every findings intent', () => {
  it('dispatches each one to the findings page handler', () => {
    const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    for (const type of [
      'approveFinding',
      'disapproveFinding',
      'dismissFinding',
      'editFinding',
      'holdFinding',
      'unholdFinding',
      'setFindingAutoaccept',
      'setFindingPolicy',
    ])
      expect(host).toContain(`case '${type}':`);
    expect(host).toContain("runGuide(['step', findingsPayload(intent)]");
  });
});
