// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, describe, expect, it } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { now } from './clock';
import RightNowPanel from './components/RightNowPanel.vue';

/**
 * THE OUT-OF-BUDGET CARD SPEAKS PLAIN WORDS. User report, 2026-09-30: the card printed the model
 * windows as `[ { "model": …, "until": 1790811616706 } ]`, quoted an `opencode run` log tail with
 * `AI_APICallError` in it, and listed `judge, mcp lanes have it further down their chains`.
 */

afterEach(cleanup);

const at = 1_790_811_000_000;
const RAW =
  'rness-spawned `opencode run` that hits Rate limit exceeded e=primary error.error="AI_APICallError: Rate limit exceeded."';

function card() {
  now.value = at;
  const { container } = render(RightNowPanel, {
    props: {
      lane: {
        ...EMPTY_BOARD.lane,
        limits: [
          {
            profile: 'OC',
            kind: 'usage',
            raw: RAW,
            until: at + 30 * 60_000,
            lanes: ['triage', 'validate', 'task', 'judge', 'mcp'],
            stopped: ['triage', 'validate'],
            models: [
              { model: 'opencode/big-pickle', until: at + 30 * 60_000 },
              { model: 'opencode/muse-spark', until: at + 10 * 60_000 },
            ],
            fallbackTo: 'claude:personal (claude-sonnet-5-5)',
          },
        ],
        chains: {
          triage: [
            { profile: 'OC', model: 'opencode/big-pickle', state: 'cap', until: at + 30 * 60_000 },
            { profile: 'claude:work', model: 'claude-opus-5-5', state: 'switchedOff' },
            { profile: 'claude:personal', model: 'claude-sonnet-5-5', state: 'running' },
          ],
        },
      },
      agents: [],
      tasks: [],
      counts: EMPTY_BOARD.counts,
    },
  });
  const row = [...container.querySelectorAll<HTMLElement>('[title]')].find(el =>
    el.textContent?.includes('OC'),
  )!;
  return { text: container.textContent ?? '', row, container };
}

describe('the out-of-budget card', () => {
  it('shows no model-window JSON, epoch, provider error or internal lane wording', () => {
    const { text } = card();
    for (const leak of [
      '{',
      '"until"',
      String(at + 30 * 60_000),
      'AI_APICallError',
      'opencode run',
      'mcp lanes',
      'judge',
      'further down their chains',
    ])
      expect(text).not.toContain(leak);
  });

  it('lists each model once with account, reason and its own return', () => {
    const { container } = card();
    const items = [...container.querySelectorAll('ul > li')].map(li => li.textContent?.replace(/\s+/g, ' ').trim());
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/^OC · big-pickle back in 30m \(\d\d:\d\d\)\s*Retry$/);
    expect(items[1]).toMatch(/^OC · muse-spark back in 10m \(\d\d:\d\d\)\s*Retry$/);
  });

  /** User report, 2026-10-02: "it already says out of budget" — the header says it once, and each
   *  row puts its return on its own indented line, so the times scan down the list. */
  it('says out of budget once, in the header, with each return on its own indented line', () => {
    const { container, text } = card();
    expect(text.match(/out of budget/g)).toHaveLength(1);
    for (const li of container.querySelectorAll('ul > li')) {
      const when = [...li.children].find(el => el.textContent?.trim().startsWith('back'))!;
      expect(when.className).toMatch(/\bblock\b/);
      expect(when.className).toMatch(/\bpl-3\b/);
    }
  });

  it('says a lane waits only when it has no stand-in', () => {
    expect(card().text).not.toMatch(/lanes? waits? —/);
  });

  it('keeps the CLI words on hover', () => {
    expect(card().row.title).toContain('AI_APICallError');
  });
});

describe('the lane chain', () => {
  it('is one ordered list of short pairs, with no budget text', () => {
    const { container } = card();
    const chain = container.querySelector('ol[aria-label="Triage lane fallback order"]')!;
    const steps = [...chain.querySelectorAll('li')].map(li =>
      li.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(steps).toEqual([
      'OC (big-pickle)',
      '→claude:work (opus-5-5)· switched off',
      '→claude:personal (sonnet-5-5)',
    ]);
    expect(chain.textContent).not.toContain('budget');
    expect(chain.querySelector('[title*="Back in 30m"]')).not.toBeNull();
  });
});
