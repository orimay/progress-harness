import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardFinding, BoardResolvedFinding, BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { optimisticFor } from './optimistic.ts';
import { decidedSince, NAV_TABS, tabBadge } from './useBoard.ts';

/**
 * THE FINDINGS TAB: every finding a worker parked is listed with Approve, Hold and Dismiss, the waiting
 * count rides on the tab, and the autoaccept switch and policy box send their intents.
 *
 * The components are not mounted (see vitest.config.ts); what is pinned is the vocabulary the tab
 * paints from, the optimistic paint of each intent, and that each control sends the intent the
 * host routes to the `findings` page (`src/extension/findings-intent.test.ts` runs that half
 * against the real page).
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

const finding = (id: string, over: Partial<BoardFinding> = {}): BoardFinding => ({
  id,
  text: `finding ${id}`,
  kind: 'bug',
  ...over,
});

const board = (over: Partial<BoardSnapshot>): BoardSnapshot => ({ ...EMPTY_BOARD, ...over });

describe('the waiting count', () => {
  it('rides on the Findings tab, in the tone of something addressed to the reader', () => {
    expect(tabBadge('findings', board({ findings: [finding('a'), finding('b')] }))).toEqual({
      show: true,
      count: 2,
      tone: 'prompt',
    });
    expect(tabBadge('findings', EMPTY_BOARD)).toEqual({ show: false, count: 0, tone: 'prompt' });
  });

  it('does not count a finding the reader put on hold', () => {
    const snapshot = board({ findings: [finding('a'), finding('b', { held: true })] });
    expect(tabBadge('findings', snapshot).count).toBe(1);
  });

  it('has a tab entry that says what it counts', () => {
    const tab = NAV_TABS.find(t => t.name === 'findings');
    expect(tab?.label).toBe('Findings');
    expect(tab?.badgeTitle).toBeTruthy();
  });
});

describe('the decided list', () => {
  const decided = (id: string, resolvedAt: string): BoardResolvedFinding => ({
    ...finding(id),
    state: 'approved',
    resolvedAt,
  });

  it('keeps every finding decided since the webview loaded, approved and dismissed alike', () => {
    const since = Date.parse('2026-09-25T12:00:00Z');
    const snapshot = board({
      resolvedFindings: [
        { ...decided('new', '2026-09-25T12:05:00.123456Z'), state: 'dismissed' },
        decided('at', '2026-09-25T12:00:00Z'),
        decided('old', '2026-09-25T11:59:59Z'),
      ],
    });
    expect(decidedSince(snapshot, since).map(f => f.id)).toEqual(['new', 'at']);
    expect(decidedSince(EMPTY_BOARD, since)).toEqual([]);
  });

  it('is painted on the tab as cards with their decision, and Disapprove only while reversible', () => {
    const tab = read('src/webview/components/FindingsTab.vue');
    const card = read('src/webview/components/FindingCard.vue');
    expect(tab).toContain('decidedSince(props.snapshot)');
    expect(tab).toContain('v-for="f in decided"');
    expect(card).toContain("'state' in props.finding");
    expect(card).toContain('decided.value.reversible ? [DISAPPROVE] : []');
  });
});

describe('what each control paints before the host answers', () => {
  const before = board({
    findings: [finding('a'), finding('b')],
    findingSettings: { autoaccept: false, policy: '' },
  });

  it('Approve and Dismiss move that one finding to the decided list', () => {
    const approved = optimisticFor({ type: 'approveFinding', findingId: 'a' })!(before);
    expect(approved.findings.map(f => f.id)).toEqual(['b']);
    expect(approved.resolvedFindings).toMatchObject([{ id: 'a', state: 'approved' }]);
    const dismissed = optimisticFor({ type: 'dismissFinding', findingId: 'b' })!(approved);
    expect(dismissed.findings.map(f => f.id)).toEqual([]);
    expect(dismissed.resolvedFindings).toMatchObject([
      { id: 'b', state: 'dismissed' },
      { id: 'a', state: 'approved' },
    ]);
    expect(decidedSince(dismissed).map(f => f.id)).toEqual(['b', 'a']);
  });

  it('an approval paints as reversible, and Disapprove moves it back to the waiting list', () => {
    const approved = optimisticFor({ type: 'approveFinding', findingId: 'a' })!(before);
    expect(approved.resolvedFindings?.[0]?.reversible).toBe(true);
    const back = optimisticFor({ type: 'disapproveFinding', findingId: 'a' })!(approved);
    expect(back.findings.map(f => f.id)).toEqual(['b', 'a']);
    expect(back.findings.find(f => f.id === 'a')).toEqual(finding('a'));
    expect(back.resolvedFindings).toEqual([]);
  });

  it('Disapprove paints nothing over an approval triage already has', () => {
    const triaged = board({
      resolvedFindings: [{ ...finding('a'), state: 'approved', resolvedAt: '2026-09-25T12:00:00Z' }],
    });
    expect(optimisticFor({ type: 'disapproveFinding', findingId: 'a' })!(triaged)).toBe(triaged);
  });

  it('Hold and Release flip the card in place, and a held one can still be decided', () => {
    const held = optimisticFor({ type: 'holdFinding', findingId: 'a' })!(before);
    expect(held.findings).toEqual([finding('a', { held: true }), finding('b')]);
    expect(optimisticFor({ type: 'unholdFinding', findingId: 'a' })!(held).findings).toEqual(
      before.findings,
    );
    const dismissed = optimisticFor({ type: 'dismissFinding', findingId: 'a' })!(held);
    expect(dismissed.resolvedFindings?.[0]).not.toHaveProperty('held');
  });

  it('a decision already off the waiting list is not added twice', () => {
    const approved = optimisticFor({ type: 'approveFinding', findingId: 'a' })!(before);
    const again = optimisticFor({ type: 'approveFinding', findingId: 'a' })!(approved);
    expect(again.resolvedFindings?.map(f => f.id)).toEqual(['a']);
  });

  it('the switch and the policy paint as set', () => {
    const on = optimisticFor({ type: 'setFindingAutoaccept', on: true })!(before);
    expect(on.findingSettings).toEqual({ autoaccept: true, policy: '' });
    const policy = optimisticFor({ type: 'setFindingPolicy', policy: ' fix bugs ' })!(before);
    expect(policy.findingSettings).toEqual({ autoaccept: false, policy: 'fix bugs' });
  });

  it('Edit repaints that card with the new words and context, and an empty context drops it', () => {
    const edited = optimisticFor({
      type: 'editFinding',
      findingId: 'a',
      text: ' new words ',
      note: ' why it matters ',
    })!(before);
    expect(edited.findings).toEqual([
      { ...finding('a'), text: 'new words', note: 'why it matters' },
      finding('b'),
    ]);
    const cleared = optimisticFor({ type: 'editFinding', findingId: 'a', text: 'x', note: '' })!(
      edited,
    );
    expect(cleared.findings[0]).toEqual({ ...finding('a'), text: 'x' });
  });

  it('claims no setting over a board that has not read them', () => {
    const unread = board({ findings: [] });
    expect(optimisticFor({ type: 'setFindingAutoaccept', on: true })!(unread).findingSettings).toBe(
      undefined,
    );
  });
});

describe('the controls send what the host routes', () => {
  const tab = read('src/webview/components/FindingsTab.vue');
  const card = read('src/webview/components/FindingCard.vue');

  it('lists waiting findings with Approve, Hold and Dismiss, and held ones with Release', () => {
    expect(tab).toContain('v-for="f in findings"');
    expect(tab).toContain('v-for="f in held"');
    expect(card).toContain('[APPROVE, HOLD, DISMISS]');
    expect(card).toContain('[APPROVE, RELEASE, DISMISS]');
    expect(card).toContain("emit('act', a.move, finding.id)");
    expect(tab).toContain('props.send({ type, findingId })');
    expect(tab.match(/@act="onAct"/g)).toHaveLength(3);
  });

  it('lets an undecided finding be edited and given context, and paints the context apart', () => {
    expect(card).toContain("openEditor('text')");
    expect(card).toContain("openEditor('note')");
    expect(card).toContain("emit('edit', props.finding.id, textDraft.value.trim(), noteDraft.value.trim())");
    expect(card).toContain('renderMarkdown(finding.note)');
    expect(tab).toContain("props.send({ type: 'editFinding', findingId, text, note })");
    expect(tab.match(/@edit="onEdit"/g)).toHaveLength(3);
  });

  it('names the task each finding was found during', () => {
    expect(card).toContain('finding.taskSummary ?? finding.taskId');
  });

  it('has the autoaccept switch and the policy editor', () => {
    expect(tab).toContain("type: 'setFindingAutoaccept'");
    expect(tab).toContain("props.send({ type: 'setFindingPolicy', policy: draft.value.trim() })");
  });
});
