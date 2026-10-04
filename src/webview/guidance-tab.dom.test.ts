// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardGuidanceEntry, BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD as BLANK } from '../shared/empty-board.ts';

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
  { id: 't3iuo3i', tags: ['mobile-app/ui'], text: 'We strive for the best UI/UX/DX/AX ever possible' },
];

/** The folder the tab is pointed at; its index answers carry it. */
const ROOT = '/work/a';
const EMPTY_BOARD: BoardSnapshot = { ...BLANK, root: ROOT };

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
  acceptGuidance({ type: 'guidance', root: ROOT, entries: index });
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

  it('lists every topic, alphabetically, with its rule count and when agents are told it', () => {
    const tags = within(screen.getByRole('list', { name: 'Guidance by tag' }))
      .getAllByRole('listitem')
      .map(li => li.getAttribute('data-guidance-tag'))
      .filter(Boolean);
    expect(tags).toEqual(['mobile-app/ui', 'tracker/topic-index']);
    const summary = tagRow('tracker/topic-index')!.querySelector('summary')!;
    expect(summary.textContent).toContain('Topic');
    expect(summary.textContent).toContain('2 rules');
    // The heading carries no rule title to cut short: it says when its rules are told.
    expect(summary.textContent).not.toContain('A question the index already answers');
    expect(summary.querySelector('[data-guidance-hint]')!.textContent).toBe(
      'Told to workers whose task carries the topic “tracker/topic-index”.',
    );
    expect(tagRow('mobile-app/ui')!.querySelector('summary')!.textContent).toContain('1 rule');
  });

  it('explains how guidance works, open, above everything', () => {
    const explainer = document.querySelector<HTMLDetailsElement>('[data-guidance-explainer]')!;
    expect(explainer.open).toBe(true);
    expect(explainer.querySelector('summary')!.textContent).toContain('How guidance works');
    for (const words of ['In a brief', 'As a step of a task', 'On a topic', 'On questions'])
      expect(explainer.textContent).toContain(words);
    expect(explainer.textContent).toContain('Task workers or At task start?');
  });

  it('opens a tag to its rules, each with its title and full text', () => {
    const rules = within(screen.getByRole('list', { name: 'Rules under tracker/topic-index' }))
      .getAllByRole('listitem')
      .filter(li => li.hasAttribute('data-guidance-id'));
    expect(rules.map(r => r.getAttribute('data-guidance-id'))).toEqual(['tg6g2lr', 't6crx79']);
    expect(rules[1].textContent).toContain('Blind-judge incidents: read blindReason first');
    expect(rules[1].textContent).toContain('The reason says why.');
  });

  it('shows every group open, without a click', () => {
    for (const tag of ['mobile-app/ui', 'tracker/topic-index'])
      expect(tagRow(tag)!.querySelector('details')!.open, tag).toBe(true);
  });

  it('shows an entry filed under two tags in full under the first, and points there from the other', async () => {
    const both: BoardGuidanceEntry = {
      id: 'tboth01',
      tags: ['mobile-app/ui', 'a11y'],
      text: 'Touch targets are 44px or larger\nEvery tappable control is at least 44 by 44 pixels.',
    };
    acceptGuidance({ type: 'guidance', root: ROOT, entries: [...index, both] });
    await nextTick();

    const rule = within(screen.getByRole('list', { name: 'Rules under a11y' }))
      .getAllByRole('listitem')
      .find(li => li.getAttribute('data-guidance-id') === 'tboth01')!;
    expect(rule.textContent).toContain('Every tappable control is at least 44 by 44 pixels.');
    const tags = within(rule).getByRole('list', { name: 'When agents are told Touch targets are 44px or larger' });
    expect(within(tags).getAllByRole('listitem').map(li => li.textContent?.trim())).toEqual([
      'on topic mobile-app/ui',
      'on topic a11y',
    ]);

    const rulesUnderUi = within(screen.getByRole('list', { name: 'Rules under mobile-app/ui' })).getAllByRole('listitem');
    expect(rulesUnderUi.some(li => li.getAttribute('data-guidance-id') === 'tboth01')).toBe(false);
    const pointer = within(screen.getByRole('list', { name: 'Also under mobile-app/ui, shown in full above' }))
      .getAllByRole('listitem')
      .find(li => li.getAttribute('data-guidance-id') === 'tboth01')!;
    expect(pointer.textContent).toContain('Touch targets are 44px or larger');
    expect(pointer.textContent).toContain('shown in full under a11y');
    expect(pointer.textContent).not.toContain('Every tappable control');
    expect(within(pointer).queryAllByRole('button')).toEqual([]);
    const single = within(screen.getByRole('list', { name: 'Rules under mobile-app/ui' }))
      .getAllByRole('listitem')
      .find(li => li.getAttribute('data-guidance-id') === 't3iuo3i')!;
    expect(within(single).queryByRole('list', { name: /^Also under/ })).toBeNull();
    expect(tagRow('a11y')!.querySelector('summary')!.textContent).toContain('1 rule');
    expect(tagRow('mobile-app/ui')!.querySelector('summary')!.textContent).toContain('2 rules');
  });

  it('asks to confirm a multi-tag removal once, where the rule shows in full', async () => {
    const both: BoardGuidanceEntry = { id: 'tboth01', tags: ['mobile-app/ui', 'a11y'], text: 'Touch targets\n44px.' };
    acceptGuidance({ type: 'guidance', root: ROOT, entries: [...index, both] });
    await nextTick();
    const rule = within(screen.getByRole('list', { name: 'Rules under a11y' }))
      .getAllByRole('listitem')
      .find(li => li.getAttribute('data-guidance-id') === 'tboth01')!;
    await fireEvent.click(within(rule).getByRole('button', { name: 'Remove' }));
    expect(screen.getAllByRole('button', { name: 'Remove for good' })).toHaveLength(1);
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
      root: ROOT,
      entries: [...index, { id: 'tnew001', tags: ['test'], text: 'Tests are black-box only\nAssert what a caller observes, never internals.' }],
    });
    await nextTick();

    expect(tagRow('test')!.textContent).toContain('Tests are black-box only');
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

  it("drops the left folder's index at once, and its late answer, and reads the new folder's", async () => {
    expect(tagRow('mobile-app/ui')).toBeDefined();
    posted.length = 0;
    await view.rerender({ snapshot: { ...EMPTY_BOARD, root: '/work/b' } });
    expect(posted.map(m => m.type)).toEqual(['loadGuidance']);
    expect(screen.queryByRole('list', { name: 'Guidance by tag' })).toBeNull();
    // The answer to the read made while the board still showed folder a lands after the switch.
    acceptGuidance({ type: 'guidance', root: ROOT, entries: index });
    await nextTick();
    expect(screen.queryByRole('list', { name: 'Guidance by tag' })).toBeNull();
    acceptGuidance({ type: 'guidance', root: '/work/b', entries: [{ id: 'tb00001', tags: ['folder-b'], text: 'A rule of b' }] });
    await nextTick();
    expect(tagRow('folder-b')).toBeDefined();
    expect(tagRow('mobile-app/ui')).toBeUndefined();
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
      acceptGuidance({ type: 'guidance', root: ROOT, entries: [...index, ...linked] });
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
      await fireEvent.update(screen.getByLabelText('Topics, comma-separated'), 'a11y, mobile-app/ui');
      await fireEvent.update(screen.getByLabelText('Title'), 'Buttons are labelled');
      await fireEvent.update(screen.getByLabelText('Rule'), 'Every button has an accessible name.');
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      expect(posted.at(-1)).toMatchObject({
        type: 'editGuidance',
        entryId: 'tlink02',
        tags: ['a11y', 'mobile-app/ui'],
        text: 'Buttons are labelled\nEvery button has an accessible name.',
      });
    });

    it('keeps the form open and shows the refusal inline when a direct edit is refused', async () => {
      await fireEvent.click(within(rule('test', 'tlink01')).getByRole('button', { name: 'Edit' }));
      await fireEvent.update(screen.getByLabelText('Topics, comma-separated'), 'tests');
      await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      acceptHostMessage({
        type: 'intentFailed',
        id: posted.at(-1)!.id,
        message: 'Not saved: "tests" is the same subject as the existing tag "test" — reuse it.',
      });
      await nextTick();
      await nextTick();

      expect(within(rule('test', 'tlink01')).getByRole('alert').textContent).toContain('reuse it');
      expect((screen.getByLabelText('Topics, comma-separated') as HTMLInputElement).value).toBe('tests');
    });

    it('offers only the direct edit for an entry with no source message', async () => {
      await fireEvent.click(within(rule('tracker/topic-index', 't6crx79')).getByRole('button', { name: 'Edit' }));
      expect(screen.queryByLabelText('Your original words')).toBeNull();
      expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Blind-judge incidents: read blindReason first');
    });
  });

  describe('a tag heading', () => {
    const ui: BoardGuidanceEntry[] = [
      { id: 'ttew3ii', tags: ['phone-app/ui'], text: 'Thumb reach\nPrimary controls sit low.', source: { id: 'm2', text: 'thumbs' } },
      { id: 'ttbj39r', tags: ['phone-app/ui', 'all-work'], text: 'Best experience\nPick the best option.' },
    ];
    const group = () => tagRow('phone-app/ui')!;

    beforeEach(async () => {
      acceptGuidance({ type: 'guidance', root: ROOT, entries: [...index, ...ui] });
      await nextTick();
    });

    it('says under the heading when agents are told its rules', () => {
      expect(group().querySelector('[data-guidance-hint]')!.textContent).toBe(
        'Told to workers whose task carries the topic “phone-app/ui”.',
      );
      expect(tagRow('all-work')!.querySelector('[data-guidance-hint]')!.textContent).toBe(
        'In the brief of every agent, on every task.',
      );
    });

    it('renames the tag, and keeps the name and says why when it is refused', async () => {
      await fireEvent.click(within(group()).getByRole('button', { name: 'Rename topic' }));
      await fireEvent.update(within(group()).getByLabelText('New topic name'), 'Mobile UI');
      await fireEvent.click(within(group()).getByRole('button', { name: 'Rename' }));
      expect(posted.at(-1)).toMatchObject({ type: 'renameGuidanceTag', from: 'phone-app/ui', to: 'Mobile UI' });
      acceptHostMessage({ type: 'intentFailed', id: posted.at(-1)!.id, message: 'Not renamed: "Mobile UI" is not a valid new tag' });
      await nextTick();
      await nextTick();
      expect(within(group()).getByRole('alert').textContent).toContain('not a valid new tag');
      expect((within(group()).getByLabelText('New topic name') as HTMLInputElement).value).toBe('Mobile UI');

      await fireEvent.update(within(group()).getByLabelText('New topic name'), 'mobile-app/ui');
      await fireEvent.click(within(group()).getByRole('button', { name: 'Rename' }));
      acceptHostMessage({ type: 'intentSettled', id: posted.at(-1)!.id });
      await nextTick();
      await nextTick();
      expect(within(group()).queryByLabelText('New topic name')).toBeNull();
    });

    it('files a rule of the user\'s own under the tag', async () => {
      await fireEvent.click(within(group()).getByRole('button', { name: 'Add rule' }));
      await fireEvent.update(within(group()).getByLabelText('New rule title'), 'Dark mode first');
      await fireEvent.update(within(group()).getByLabelText('New rule'), 'Every screen is designed dark.');
      await fireEvent.click(within(group()).getByRole('button', { name: 'Add rule' }));
      expect(posted.at(-1)).toMatchObject({
        type: 'addGuidanceRule',
        tag: 'phone-app/ui',
        text: 'Dark mode first\nEvery screen is designed dark.',
      });
    });

    it('marks a topic heading as one, and heads a built-in scope by its name alone', () => {
      expect(within(group().querySelector('summary')!).getByText('Topic')).toBeTruthy();
      expect(within(tagRow('all-work')!.querySelector('summary')!).queryByText('Topic')).toBeNull();
      expect(tagRow('all-work')!.querySelector('summary')!.textContent).toContain('Everywhere');
    });

    it('offers add-rule but no rename under a built-in scope', () => {
      expect(within(tagRow('all-work')!).getAllByRole('button', { name: 'Add rule' })).toHaveLength(1);
      expect(within(tagRow('all-work')!).queryByRole('button', { name: 'Rename topic' })).toBeNull();
    });
  });
});
