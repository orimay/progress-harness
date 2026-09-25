import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STATUS_BORDER, STATUS_DOT, STATUS_PILL, STATUS_TEXT, type Status } from './status-palette.ts';

/**
 * ONE COLOUR PER STATUS, ON EVERY SURFACE — user ruling 2026-09-25, quoted in `status-palette.ts`.
 * A SOURCE WALK for the surfaces, because this tree has no renderer configured (see
 * `vitest.config.ts`).
 */
const webview = resolve(import.meta.dirname);
const read = (file: string) => readFileSync(resolve(webview, file), 'utf8');

const HUE: Record<Status, string> = {
  open: 'sky',
  active: 'emerald',
  supervised: 'violet',
  blocked: 'yellow',
  question: 'orange',
  done: 'pink',
  fault: 'rose',
  disabled: 'zinc',
  neutral: 'zinc',
};

describe('the status palette', () => {
  it('paints each status the hue the ruling names', () => {
    for (const [status, hue] of Object.entries(HUE) as [Status, string][]) {
      expect(STATUS_PILL[status], status).toContain(`text-${hue}-`);
      expect(STATUS_TEXT[status], status).toContain(`text-${hue}-`);
      expect(STATUS_BORDER[status], status).toContain(`border-${hue}-`);
    }
    expect(STATUS_DOT).toEqual({ active: 'bg-emerald-400', supervised: 'bg-violet-400', disabled: 'bg-zinc-500' });
  });

  it('gives every coloured status a hue of its own', () => {
    const coloured = Object.entries(HUE).filter(([s]) => s !== 'disabled' && s !== 'neutral');
    expect(new Set(coloured.map(([, hue]) => hue)).size).toBe(coloured.length);
    expect(new Set(Object.values(STATUS_PILL)).size).toBe(Object.keys(STATUS_PILL).length);
  });
});

describe('every status surface reads the palette', () => {
  const surfaces: [string, string[]][] = [
    ['App.vue', ['open: { pill: STATUS_PILL.open }', 'prompt: { tabBadgeClass: STATUS_TEXT.question }']],
    ['components/ActivityPanel.vue', ['open: { pill: STATUS_PILL.open }', 'blocked: { pill: STATUS_PILL.blocked }']],
    ['components/TaskRow.vue', ['open: { pill: STATUS_PILL.open }', 'blocked: { pill: STATUS_PILL.blocked, relation: STATUS_PILL.blocked }']],
    ['components/CountsGrid.vue', ['open: { value: STATUS_TEXT.open }', 'blocked: { value: STATUS_TEXT.blocked }']],
    ['components/FlowTab.vue', ['open: { card: STATUS_BORDER.open, value: STATUS_TEXT.open }', 'blocked: { card: STATUS_BORDER.blocked, value: STATUS_TEXT.blocked }']],
    ['components/RightNowPanel.vue', ['working: { pill: STATUS_PILL.active', 'held: { pill: STATUS_PILL.blocked', 'paused: { pill: STATUS_PILL.disabled', 'supervised: { pill: STATUS_PILL.supervised', 'cap: { chainStep: STATUS_PILL.blocked }']],
    ['components/LaneStepRow.vue', ['off: { pill: STATUS_PILL.disabled }', 'runs: { pill: STATUS_PILL.active }']],
    ['components/QuestionCard.vue', ['question: { pill: STATUS_PILL.question }']],
    ['components/InboxMessageCard.vue', ['triaging: { true: { status: STATUS_TEXT.active } }']],
    ['components/AccountRow.vue', ['active: { pill: STATUS_PILL.active }']],
    ['components/ProfilesTab.vue', ['active: { pill: STATUS_PILL.active }']],
  ];
  for (const [file, lines] of surfaces)
    it(`${file} takes its status colours from status-palette.ts`, () => {
      const body = read(file);
      for (const line of lines) expect(body, line).toContain(line);
    });

  it('sends the Flow stops and the counts to the same tones', async () => {
    const { FLOW_STOPS } = await import('./flow-graph.ts');
    const { COUNT_GROUPS } = await import('./useBoard.ts');
    const counts = new Map(COUNT_GROUPS.flatMap(g => g.items).map(i => [i.key, i.tone]));
    for (const stop of FLOW_STOPS) expect(stop.tone, stop.key).toBe(counts.get(stop.key));
    expect(counts.get('blocked')).toBe('blocked');
  });

  it('maps each task state to its status', async () => {
    const { stateTone } = await import('./useBoard.ts');
    expect(stateTone('open')).toBe('open');
    expect(stateTone('in_progress')).toBe('active');
    expect(stateTone('validating')).toBe('active');
    expect(stateTone('blocked')).toBe('blocked');
    expect(stateTone('questions')).toBe('question');
    expect(stateTone('done')).toBe('done');
  });
});
