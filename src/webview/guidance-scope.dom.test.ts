// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardGuidanceEntry, BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD as BLANK } from '../shared/empty-board.ts';

const posted: { type: string; id: string; [key: string]: unknown }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; id: string }) => posted.push(msg),
}));

const { boardReady } = await import('./boot');
const { acceptHostMessage } = await import('./bridge');
const { acceptGuidance, resetGuidance } = await import('./guidance');
const { default: GuidanceTab } = await import('./components/GuidanceTab.vue');

/**
 * SCOPE ON THE GUIDANCE TAB (`blvhg7kkl1q1lzgumd24`): every entry says where it applies, the index
 * filters by scope, and the add and edit forms set it.
 */
const index: BoardGuidanceEntry[] = [
  { id: 'tevery1', tags: ['all-work'], text: 'Write plain words' },
  { id: 'tquest1', tags: ['question', 'lane/task'], text: 'Never add a dependency without asking' },
  { id: 'tvalid1', tags: ['checks', 'lane/validate'], text: 'Rerun every check you are shown' },
  { id: 'tsubj01', tags: ['mobile-app/ui'], text: 'The mobile app uses the design system' },
];

const ROOT = '/work/a';
const EMPTY_BOARD: BoardSnapshot = { ...BLANK, root: ROOT };

const groupTags = () =>
  within(screen.getByRole('list', { name: 'Guidance by tag' }))
    .getAllByRole('listitem')
    .map(li => li.getAttribute('data-guidance-tag'))
    .filter(Boolean);

const shownIds = () =>
  [...new Set([...document.querySelectorAll('[data-guidance-id]')].map(li => li.getAttribute('data-guidance-id')))];

const scopeOf = (title: string) =>
  within(screen.getAllByRole('list', { name: `When agents are told ${title}` })[0])
    .getAllByRole('listitem')
    .map(li => li.textContent?.trim());

const showFilter = (name: string) =>
  within(screen.getByRole('group', { name: 'Show rules by when agents are told' })).getByRole('button', { name });

beforeEach(async () => {
  boardReady.value = true;
  render(GuidanceTab, { props: { snapshot: EMPTY_BOARD, send: () => undefined } });
  acceptGuidance({ type: 'guidance', root: ROOT, entries: index });
  await nextTick();
});
afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetGuidance();
  posted.length = 0;
});

describe('scope on the Guidance tab', () => {
  it('shows when agents are told every entry: its scopes, then its topics', () => {
    expect(scopeOf('Write plain words')).toEqual(['Everywhere']);
    expect(scopeOf('Never add a dependency without asking')).toEqual(['On questions', 'Task workers']);
    expect(scopeOf('Rerun every check you are shown')).toEqual(['Validators', 'on topic checks']);
    expect(scopeOf('The mobile app uses the design system')).toEqual(['on topic mobile-app/ui']);
  });

  it('lists scope groups first, in scope order, then subject tags', () => {
    expect(groupTags()).toEqual(['all-work', 'question', 'lane/task', 'lane/validate', 'checks', 'mobile-app/ui']);
  });

  it('splits scope groups from topic groups, under their own headings, topics set apart', () => {
    const tagsIn = (name: string) =>
      within(screen.getByRole('list', { name }))
        .getAllByRole('listitem')
        .map(li => li.getAttribute('data-guidance-tag'))
        .filter(Boolean);
    expect(screen.getByRole('heading', { name: 'By role and step' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'By topic' })).toBeDefined();
    expect(tagsIn('By role and step')).toEqual(['all-work', 'question', 'lane/task', 'lane/validate']);
    expect(tagsIn('By topic')).toEqual(['checks', 'mobile-app/ui']);
    const look = (tag: string) => document.querySelector(`[data-guidance-tag="${tag}"] details`)!.className;
    expect(look('checks')).not.toBe(look('all-work'));
  });

  it('heads a group filed under a scope tag with its label', () => {
    const row = within(screen.getByRole('list', { name: 'Guidance by tag' }))
      .getAllByRole('listitem')
      .find(li => li.getAttribute('data-guidance-tag') === 'all-work')!;
    expect(row.querySelector('summary')!.textContent).toContain('Everywhere');
  });

  it('offers a filter only for the kinds that hold a rule, each with its count', () => {
    const filters = within(screen.getByRole('group', { name: 'Show rules by when agents are told' }));
    expect(filters.getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual([
      'All',
      'Everywhere',
      'On questions',
      'Task workers',
      'Validators',
      'Topics only',
    ]);
    expect(showFilter('All').textContent).toContain('4');
    expect(showFilter('Validators').textContent).toContain('1');
  });

  it('filters the index by scope', async () => {
    expect(showFilter('All').getAttribute('aria-pressed')).toBe('true');
    expect(shownIds()).toHaveLength(4);

    await fireEvent.click(showFilter('Validators'));
    expect(showFilter('Validators').getAttribute('aria-pressed')).toBe('true');
    expect(shownIds()).toEqual(['tvalid1']);
    expect(groupTags()).toEqual(['lane/validate', 'checks']);

    await fireEvent.click(showFilter('On questions'));
    expect(shownIds()).toEqual(['tquest1']);

    await fireEvent.click(showFilter('Topics only'));
    expect(shownIds()).toEqual(['tsubj01']);

    await fireEvent.click(showFilter('All'));
    expect(shownIds()).toHaveLength(4);
  });

  it('sends the scope picked for new guidance, and none when nothing is picked', async () => {
    const add = screen.getByRole('form', { name: 'Tell agents something' });
    const picker = within(add).getByRole('group', { name: 'When agents are told' });
    await fireEvent.update(screen.getByLabelText('Guidance for agents'), 'never add a dependency without asking');
    await fireEvent.click(within(picker).getByLabelText('On questions'));
    await fireEvent.click(within(picker).getByLabelText('Task workers'));
    await fireEvent.click(within(add).getByRole('button', { name: 'Send to agents' }));
    expect(posted.at(-1)).toMatchObject({
      type: 'addGuidance',
      text: 'never add a dependency without asking',
      scope: ['question', 'lane/task'],
    });

    acceptHostMessage({ type: 'intentSettled', id: posted.at(-1)!.id });
    await nextTick();
    await nextTick();
    // Sent: the picked scope clears with the words.
    expect((within(picker).getByLabelText('On questions') as HTMLInputElement).checked).toBe(false);

    posted.length = 0;
    await fireEvent.update(screen.getByLabelText('Guidance for agents'), 'plain words');
    await fireEvent.click(within(add).getByRole('button', { name: 'Send to agents' }));
    expect(posted.at(-1)).toMatchObject({ type: 'addGuidance', text: 'plain words' });
    expect(posted.at(-1)).not.toHaveProperty('scope');
  });

  describe('placement left to the agent (kcse1tkmi1d6bj44eor1)', () => {
    const addPicker = () =>
      within(screen.getByRole('form', { name: 'Tell agents something' })).getByRole('group', {
        name: 'When agents are told',
      });
    const decide = () => within(addPicker()).getByLabelText('Let the agent decide') as HTMLInputElement;
    const checkedLabels = () =>
      within(addPicker())
        .getAllByRole('checkbox')
        .filter(box => (box as HTMLInputElement).checked)
        .map(box => box.parentElement!.textContent!.trim());

    it('is offered beside the explicit scopes, and sends placement to the agent with no scope', async () => {
      await fireEvent.update(screen.getByLabelText('Guidance for agents'), 'commit before finishing');
      await fireEvent.click(decide());
      await fireEvent.click(
        within(screen.getByRole('form', { name: 'Tell agents something' })).getByRole('button', { name: 'Send to agents' }),
      );
      expect(posted.at(-1)).toMatchObject({ type: 'addGuidance', text: 'commit before finishing', agentPlaces: true });
      expect(posted.at(-1)).not.toHaveProperty('scope');
    });

    it('is never checked beside an explicit scope: the one clicked last wins', async () => {
      await fireEvent.click(within(addPicker()).getByLabelText('Validators'));
      await fireEvent.click(within(addPicker()).getByLabelText('On questions'));
      await fireEvent.click(decide());
      expect(checkedLabels()).toEqual(['Let the agent decide']);
      await fireEvent.click(within(addPicker()).getByLabelText('Triage'));
      expect(checkedLabels()).toEqual(['Triage']);
    });

    it('is not offered when editing a filed rule', async () => {
      const rule = within(screen.getByRole('list', { name: 'Rules under lane/validate' }))
        .getAllByRole('listitem')
        .find(li => li.getAttribute('data-guidance-id') === 'tvalid1')!;
      await fireEvent.click(within(rule).getByRole('button', { name: 'Edit' }));
      const form = screen.getByRole('form', { name: 'Edit Rerun every check you are shown' });
      expect(within(form).queryByLabelText('Let the agent decide')).toBeNull();
    });
  });

  it('edits an entry\'s scope beside its subject tags', async () => {
    const rule = within(screen.getByRole('list', { name: 'Rules under lane/validate' }))
      .getAllByRole('listitem')
      .find(li => li.getAttribute('data-guidance-id') === 'tvalid1')!;
    await fireEvent.click(within(rule).getByRole('button', { name: 'Edit' }));

    const form = screen.getByRole('form', { name: 'Edit Rerun every check you are shown' });
    expect((within(form).getByLabelText('Topics, comma-separated') as HTMLInputElement).value).toBe('checks');
    const picker = within(form).getByRole('group', { name: 'When agents are told' });
    expect((within(picker).getByLabelText('Validators') as HTMLInputElement).checked).toBe(true);
    expect((within(picker).getByLabelText('Everywhere') as HTMLInputElement).checked).toBe(false);

    await fireEvent.click(within(picker).getByLabelText('Validators'));
    await fireEvent.click(within(picker).getByLabelText('Everywhere'));
    await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    expect(posted.at(-1)).toMatchObject({ type: 'editGuidance', entryId: 'tvalid1', tags: ['checks', 'all-work'] });
  });

  describe('"Everywhere" is never checked beside another scope', () => {
    const checked = (picker: HTMLElement) =>
      within(picker)
        .getAllByRole('checkbox')
        .filter(box => (box as HTMLInputElement).checked)
        .map(box => box.parentElement!.textContent!.trim());

    it('on the form that sends new guidance', async () => {
      const picker = within(screen.getByRole('form', { name: 'Tell agents something' })).getByRole('group', {
        name: 'When agents are told',
      });
      await fireEvent.click(within(picker).getByLabelText('On questions'));
      await fireEvent.click(within(picker).getByLabelText('Validators'));
      expect(checked(picker)).toEqual(['On questions', 'Validators']);

      await fireEvent.click(within(picker).getByLabelText('Everywhere'));
      expect(checked(picker)).toEqual(['Everywhere']);

      await fireEvent.click(within(picker).getByLabelText('Triage'));
      expect(checked(picker)).toEqual(['Triage']);
    });

    it('on the edit form, and the saved tags follow what shows', async () => {
      const rule = within(screen.getByRole('list', { name: 'Rules under question' }))
        .getAllByRole('listitem')
        .find(li => li.getAttribute('data-guidance-id') === 'tquest1')!;
      await fireEvent.click(within(rule).getByRole('button', { name: 'Edit' }));
      const form = screen.getByRole('form', { name: 'Edit Never add a dependency without asking' });
      const picker = within(form).getByRole('group', { name: 'When agents are told' });
      expect(checked(picker)).toEqual(['On questions', 'Task workers']);

      await fireEvent.click(within(picker).getByLabelText('Everywhere'));
      expect(checked(picker)).toEqual(['Everywhere']);
      await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
      expect(posted.at(-1)).toMatchObject({ type: 'editGuidance', entryId: 'tquest1', tags: ['all-work'] });
    });
  });

  describe('a rule saves with a title alone, and with scope or tags alone', () => {
    const editForm = async (listName: string, id: string, title: string) => {
      const rule = within(screen.getByRole('list', { name: listName }))
        .getAllByRole('listitem')
        .find(li => li.getAttribute('data-guidance-id') === id)!;
      await fireEvent.click(within(rule).getByRole('button', { name: 'Edit' }));
      return screen.getByRole('form', { name: `Edit ${title}` });
    };

    it('an edit with no rule below the title sends the title alone', async () => {
      const form = await editForm('Rules under lane/validate', 'tvalid1', 'Rerun every check you are shown');
      await fireEvent.update(within(form).getByLabelText('Title'), 'We strive for the best UI ever possible');
      await fireEvent.update(within(form).getByLabelText('Rule'), '');
      await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
      expect(posted.at(-1)).toMatchObject({ type: 'editGuidance', text: 'We strive for the best UI ever possible' });
    });

    it('a new rule under a tag needs only its title and brief line', async () => {
      const group = within(screen.getByRole('list', { name: 'Guidance by tag' }))
        .getAllByRole('listitem')
        .find(li => li.getAttribute('data-guidance-tag') === 'checks')!;
      await fireEvent.click(within(group).getByRole('button', { name: 'Add rule' }));
      await fireEvent.update(within(group).getByLabelText('New rule title'), 'Checks are reproducible');
      const add = within(group).getByRole('button', { name: 'Add rule' }) as HTMLButtonElement;
      expect(add.disabled).toBe(true);
      await fireEvent.update(within(group).getByLabelText('Brief line'), 'Make every check rerunnable.');
      expect(add.disabled).toBe(false);
      await fireEvent.click(add);
      expect(posted.at(-1)).toMatchObject({
        type: 'addGuidanceRule',
        tag: 'checks',
        text: 'Checks are reproducible',
        rule: 'Make every check rerunnable.',
      });
    });

    it('a title-only rule is listed with its title and no body', async () => {
      acceptGuidance({ type: 'guidance', root: ROOT, entries: [...index, { id: 'ttitle1', tags: ['ui'], text: 'Title only' }] });
      await nextTick();
      const rule = within(screen.getByRole('list', { name: 'Rules under ui' }))
        .getAllByRole('listitem')
        .find(li => li.getAttribute('data-guidance-id') === 'ttitle1')!;
      expect(rule.textContent).toContain('Title only');
    });

    it('scope without subject tags, and subject tags without scope, both save', async () => {
      let form = await editForm('Rules under lane/validate', 'tvalid1', 'Rerun every check you are shown');
      await fireEvent.update(within(form).getByLabelText('Topics, comma-separated'), '');
      await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
      expect(posted.at(-1)).toMatchObject({ type: 'editGuidance', entryId: 'tvalid1', tags: ['lane/validate'] });
      acceptHostMessage({ type: 'intentSettled', id: posted.at(-1)!.id });
      await nextTick();
      await nextTick();

      form = await editForm('Rules under lane/validate', 'tvalid1', 'Rerun every check you are shown');
      await fireEvent.click(within(within(form).getByRole('group', { name: 'When agents are told' })).getByLabelText('Validators'));
      await fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
      expect(posted.at(-1)).toMatchObject({ type: 'editGuidance', entryId: 'tvalid1', tags: ['checks'] });
    });
  });
});

describe('moment scopes on the Guidance tab', () => {
  it('shows a moment rule under its moment, filters to it, and sends a picked moment with new guidance', async () => {
    acceptGuidance({
      type: 'guidance',
      root: ROOT,
      entries: [...index, { id: 'tend001', tags: ['moment/end'], text: 'Commit all work with fossil' }],
    });
    await nextTick();
    expect(scopeOf('Commit all work with fossil')).toEqual(['At task end']);

    await fireEvent.click(showFilter('At task end'));
    expect(shownIds()).toEqual(['tend001']);

    const add = screen.getByRole('form', { name: 'Tell agents something' });
    const picker = within(add).getByRole('group', { name: 'When agents are told' });
    for (const label of ['At task start', 'At each progress log', 'At task end'])
      expect(within(picker).getByLabelText(label)).toBeTruthy();
    await fireEvent.update(screen.getByLabelText('Guidance for agents'), 'make sure all work is fossil committed');
    await fireEvent.click(within(picker).getByLabelText('At task end'));
    await fireEvent.click(within(add).getByRole('button', { name: 'Send to agents' }));
    expect(posted.at(-1)).toMatchObject({
      type: 'addGuidance',
      text: 'make sure all work is fossil committed',
      scope: ['moment/end'],
    });
  });
});
