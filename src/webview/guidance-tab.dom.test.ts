// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardGuidanceEntry, BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string; id: string; text?: string; [key: string]: unknown }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; id: string }) => posted.push(msg),
}));

const { boardReady } = await import('./boot');
const { acceptHostMessage } = await import('./bridge');
const { acceptGuidance, resetGuidance } = await import('./guidance');
const { default: GuidanceTab } = await import('./components/GuidanceTab.vue');

/**
 * THE GUIDANCE TAB, mounted: the index lists every tag with its rule count and first title, a tag
 * opens to its full rules, and guidance the user writes goes to the host as ONE free-form message
 * (`addGuidance`) — an agent splits it — waits in "Waiting to be filed", and shows up in the index
 * once triage has filed it.
 */
const index: BoardGuidanceEntry[] = [
  {
    id: 'tg6g2lr',
    tags: ['tracker/topic-index'],
    text: 'A question the index already answers is never parked for the user\nguide answers it from the entry.',
  },
  { id: 't6crx79', tags: ['tracker/topic-index'], text: 'Blind-judge incidents: read blindReason first\nThe reason says why.' },
  { id: 't3iuo3i', tags: ['focus-assistant/ui'], text: 'We strive for the best UI/UX/DX/AX ever possible' },
];

const tagRow = (tag: string) =>
  within(screen.getByRole('list', { name: 'Guidance by tag' }))
    .getAllByRole('listitem')
    .find(li => li.getAttribute('data-guidance-tag') === tag);

const mount = (snapshot: BoardSnapshot = EMPTY_BOARD) =>
  render(GuidanceTab, { props: { snapshot, send: () => undefined } });

let view: ReturnType<typeof mount>;
beforeEach(async () => {
  boardReady.value = true;
  view = mount();
  expect(posted.at(-1)?.type).toBe('loadGuidance');
  acceptGuidance({ type: 'guidance', entries: index });
  await nextTick();
});
afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetGuidance();
  posted.length = 0;
});

describe('the Guidance tab', () => {
  it('reads the index even while the board snapshot is still pending', () => {
    cleanup();
    boardReady.value = false;
    posted.length = 0;
    mount();
    expect(posted.map(m => m.type)).toEqual(['loadGuidance']);
  });

  it('lists every tag, alphabetically, with its rule count and first title', () => {
    const tags = within(screen.getByRole('list', { name: 'Guidance by tag' }))
      .getAllByRole('listitem')
      .map(li => li.getAttribute('data-guidance-tag'))
      .filter(Boolean);
    expect(tags).toEqual(['focus-assistant/ui', 'tracker/topic-index']);
    const summary = tagRow('tracker/topic-index')!.querySelector('summary')!.textContent!;
    expect(summary).toContain('2 rules');
    expect(summary).toContain('A question the index already answers is never parked for the user');
    expect(tagRow('focus-assistant/ui')!.querySelector('summary')!.textContent).toContain('1 rule');
  });

  it('opens a tag to its rules, each with its title and full text', () => {
    const rules = within(screen.getByRole('list', { name: 'Rules under tracker/topic-index' }))
      .getAllByRole('listitem')
      .filter(li => li.hasAttribute('data-guidance-id'));
    expect(rules.map(r => r.getAttribute('data-guidance-id'))).toEqual(['tg6g2lr', 't6crx79']);
    expect(rules[1].textContent).toContain('Blind-judge incidents: read blindReason first');
    expect(rules[1].textContent).toContain('The reason says why.');
  });

  it('lists an entry filed under two tags under each of them, with both tags on it', async () => {
    const both: BoardGuidanceEntry = {
      id: 'tboth01',
      tags: ['focus-assistant/ui', 'a11y'],
      text: 'Touch targets are 44px or larger\nEvery tappable control is at least 44 by 44 pixels.',
    };
    acceptGuidance({ type: 'guidance', entries: [...index, both] });
    await nextTick();

    for (const tag of ['a11y', 'focus-assistant/ui']) {
      const rule = within(screen.getByRole('list', { name: `Rules under ${tag}` }))
        .getAllByRole('listitem')
        .find(li => li.getAttribute('data-guidance-id') === 'tboth01');
      expect(rule, tag).toBeDefined();
      const tags = within(rule!).getByRole('list', { name: 'Tags of Touch targets are 44px or larger' });
      expect(within(tags).getAllByRole('listitem').map(li => li.textContent?.trim())).toEqual([
        'focus-assistant/ui',
        'a11y',
      ]);
    }
    expect(tagRow('a11y')!.querySelector('summary')!.textContent).toContain('1 rule');
    expect(tagRow('focus-assistant/ui')!.querySelector('summary')!.textContent).toContain('2 rules');
  });

  it('asks to confirm a multi-tag removal only under the tag it was clicked in', async () => {
    const both: BoardGuidanceEntry = { id: 'tboth01', tags: ['focus-assistant/ui', 'a11y'], text: 'Touch targets\n44px.' };
    acceptGuidance({ type: 'guidance', entries: [...index, both] });
    await nextTick();
    const under = (tag: string) =>
      within(screen.getByRole('list', { name: `Rules under ${tag}` }))
        .getAllByRole('listitem')
        .find(li => li.getAttribute('data-guidance-id') === 'tboth01')!;
    await fireEvent.click(within(under('a11y')).getByRole('button', { name: 'Remove' }));
    expect(within(under('a11y')).getByRole('button', { name: 'Remove for good' })).toBeTruthy();
    expect(within(under('focus-assistant/ui')).queryByRole('button', { name: 'Remove for good' })).toBeNull();
  });

  it('sends free-form words for an agent to split, shows them waiting, then lists the filed rule', async () => {
    const words = 'All testing is black-box only. Assert what a caller observes, never internals.';
    await fireEvent.update(screen.getByLabelText('Guidance for agents'), words);
    await fireEvent.click(screen.getByRole('button', { name: 'Send to agents' }));

    const sent = posted.at(-1)!;
    expect(sent).toMatchObject({ type: 'addGuidance', text: words });
    acceptHostMessage({ type: 'intentSettled', id: sent.id });
    await nextTick();
    await nextTick();
    expect((screen.getByLabelText('Guidance for agents') as HTMLTextAreaElement).value).toBe('');

    // The host's next board carries the message in the inbox, flagged as guidance.
    await view.rerender({
      snapshot: { ...EMPTY_BOARD, inbox: [{ id: 'm1', text: words, author: 'user', guidance: true, state: 'waiting' }] },
    });
    const waiting = within(screen.getByRole('list', { name: 'Guidance waiting to be filed' })).getAllByRole('listitem');
    expect(waiting.map(li => li.getAttribute('data-message-id'))).toEqual(['m1']);

    // Triage files it and the message leaves the inbox: the tab re-reads the index.
    posted.length = 0;
    await view.rerender({ snapshot: { ...EMPTY_BOARD, inbox: [] } });
    expect(posted.map(m => m.type)).toEqual(['loadGuidance']);
    acceptGuidance({
      type: 'guidance',
      entries: [...index, { id: 'tnew001', tags: ['test'], text: 'Tests are black-box only\nAssert what a caller observes, never internals.' }],
    });
    await nextTick();

    expect(tagRow('test')!.querySelector('summary')!.textContent).toContain('Tests are black-box only');
    expect(screen.queryByRole('list', { name: 'Guidance waiting to be filed' })).toBeNull();
  });

  it('keeps the words and says why when the send fails', async () => {
    await fireEvent.update(screen.getByLabelText('Guidance for agents'), 'Prefer small commits');
    await fireEvent.click(screen.getByRole('button', { name: 'Send to agents' }));
    acceptHostMessage({ type: 'intentFailed', id: posted.at(-1)!.id, message: 'no tracker in this folder' });
    await nextTick();
    await nextTick();
    expect(screen.getByRole('alert').textContent).toContain('no tracker in this folder');
    expect((screen.getByLabelText('Guidance for agents') as HTMLTextAreaElement).value).toBe('Prefer small commits');
  });

  describe('editing an entry', () => {
    const WORDS = 'all testing is black-box only, and every button needs a label';
    const linked: BoardGuidanceEntry[] = [
      { id: 'tlink01', tags: ['test'], text: 'Tests are black-box only\nAssert what a caller observes.', source: { id: 'm1', text: WORDS } },
      { id: 'tlink02', tags: ['a11y'], text: 'Every button has a label\nIcon-only buttons carry a name.', source: { id: 'm1', text: WORDS } },
    ];
    const rule = (tag: string, id: string) =>
      within(screen.getByRole('list', { name: `Rules under ${tag}` }))
        .getAllByRole('listitem')
        .find(li => li.getAttribute('data-guidance-id') === id)!;

    beforeEach(async () => {
      acceptGuidance({ type: 'guidance', entries: [...index, ...linked] });
      await nextTick();
    });

    it('shows the original words only in edit mode, beside every rule split from them', async () => {
      expect(screen.queryByText(WORDS)).toBeNull();
      expect(screen.queryByLabelText('Your original words')).toBeNull();

      await fireEvent.click(within(rule('test', 'tlink01')).getByRole('button', { name: 'Edit' }));

      expect((screen.getByLabelText('Your original words') as HTMLTextAreaElement).value).toBe(WORDS);
      const together = within(screen.getByRole('list', { name: 'Rules from this guidance' })).getAllByRole('listitem');
      expect(together.map(li => li.textContent?.trim())).toEqual(['Tests are black-box only', 'Every button has a label']);

      await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByLabelText('Your original words')).toBeNull();
    });

    it('regenerates every rule from the adjusted words', async () => {
      await fireEvent.click(within(rule('test', 'tlink01')).getByRole('button', { name: 'Edit' }));
      await fireEvent.update(screen.getByLabelText('Your original words'), 'all testing is black-box only');
      await fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));

      const sent = posted.at(-1)!;
      expect(sent).toMatchObject({ type: 'regenerateGuidance', messageId: 'm1', text: 'all testing is black-box only' });
      acceptHostMessage({ type: 'intentSettled', id: sent.id });
      await nextTick();
      await nextTick();
      expect(screen.queryByLabelText('Your original words')).toBeNull();
    });

    it('edits one rule\'s tags, title and text directly', async () => {
      await fireEvent.click(within(rule('a11y', 'tlink02')).getByRole('button', { name: 'Edit' }));
      await fireEvent.update(screen.getByLabelText('Tags, comma-separated'), 'a11y, focus-assistant/ui');
      await fireEvent.update(screen.getByLabelText('Title'), 'Buttons are labelled');
      await fireEvent.update(screen.getByLabelText('Rule'), 'Every button has an accessible name.');
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      expect(posted.at(-1)).toMatchObject({
        type: 'editGuidance',
        entryId: 'tlink02',
        tags: ['a11y', 'focus-assistant/ui'],
        text: 'Buttons are labelled\nEvery button has an accessible name.',
      });
    });

    it('keeps the form open and shows the refusal inline when a direct edit is refused', async () => {
      await fireEvent.click(within(rule('test', 'tlink01')).getByRole('button', { name: 'Edit' }));
      await fireEvent.update(screen.getByLabelText('Tags, comma-separated'), 'tests');
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      acceptHostMessage({
        type: 'intentFailed',
        id: posted.at(-1)!.id,
        message: 'Not saved: "tests" is the same subject as the existing tag "test" — reuse it.',
      });
      await nextTick();
      await nextTick();

      expect(within(rule('test', 'tlink01')).getByRole('alert').textContent).toContain('reuse it');
      expect((screen.getByLabelText('Tags, comma-separated') as HTMLInputElement).value).toBe('tests');
    });

    it('offers only the direct edit for an entry with no source message', async () => {
      await fireEvent.click(within(rule('tracker/topic-index', 't6crx79')).getByRole('button', { name: 'Edit' }));
      expect(screen.queryByLabelText('Your original words')).toBeNull();
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Blind-judge incidents: read blindReason first');
    });
  });
});
