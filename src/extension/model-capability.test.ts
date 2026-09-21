import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '../shared/protocol.ts';
import {
  detectVisionRefusal,
  isObservedIncapable,
  modelCan,
  rememberIncapability,
  type ObservedIncapability,
} from './model-capability.ts';

/** The real rows, as `opencode models --verbose` reported them here on 2026-09-22. */
const ROSTER: ModelInfo[] = [
  { id: 'opencode/big-pickle', capabilities: ['tool use'] },
  { id: 'opencode-go/kimi-k3', capabilities: ['tool use', 'vision', 'attachments'] },
  { id: 'opencode-go/glm-5.3', capabilities: ['tool use'] },
];

const can = (model: string, observed: ObservedIncapability[] = [], roster = ROSTER) =>
  modelCan({
    capability: 'vision',
    model,
    observed,
    profile: 'opencode',
    roster,
  });

describe('modelCan', () => {
  it('reads the live roster: big-pickle cannot see, kimi-k3 can', () => {
    expect(can('opencode/big-pickle')).toBe(false);
    expect(can('opencode-go/kimi-k3')).toBe(true);
  });

  /**
   * An unreachable CLI leaves an EMPTY roster, and treating that as blindness would push every
   * single run down the chain. Being wrong the other way costs one run, and that run is what
   * teaches the host the truth (`rememberIncapability`).
   */
  it('treats a model it knows nothing about as capable', () => {
    expect(can('opencode-go/never-heard-of-it', [], [])).toBe(true);
  });

  it('falls back to the catalog for a claude model absent from the roster', () => {
    expect(
      modelCan({
        capability: 'vision',
        model: 'claude-opus-5',
        observed: [],
        profile: 'work',
        roster: [],
      }),
    ).toBe(true);
  });

  /** The manifest is a claim; a run is evidence. Evidence wins. */
  it('lets a remembered incapability override a roster that claims vision', () => {
    const observed: ObservedIncapability[] = [
      {
        at: '2026-09-22T10:00:00.000Z',
        capability: 'vision',
        model: 'opencode-go/kimi-k3',
        profile: 'opencode',
      },
    ];
    expect(can('opencode-go/kimi-k3', observed)).toBe(false);
    // Another account running the same id is a different pairing and is untouched by it.
    expect(isObservedIncapable(observed, 'other', 'opencode-go/kimi-k3', 'vision')).toBe(false);
  });
});

describe('detectVisionRefusal', () => {
  it.each([
    "I'm not able to view images.",
    'I cannot see the image you attached.',
    'Sorry, I am unable to view images or other attachments.',
    'This model does not support image input.',
    'As a text-only model, I can only read text.',
  ])('recognises %j as the model saying it cannot see', text => {
    expect(detectVisionRefusal(text)).toBe(true);
  });

  it.each([
    'The screenshot shows a stack trace from auth.ts line 42.',
    'I opened the image and the error reads "connection refused".',
    '',
  ])('does not read %j as a refusal', text => {
    expect(detectVisionRefusal(text)).toBe(false);
  });
});

describe('rememberIncapability', () => {
  it('records the pairing once, keeping the first evidence and the first date', () => {
    const first = rememberIncapability([], {
      at: '2026-09-22T10:00:00.000Z',
      capability: 'vision',
      evidence: "I'm not able to view images",
      model: 'opencode/big-pickle',
      profile: 'opencode',
    });
    const again = rememberIncapability(first, {
      at: '2026-09-23T10:00:00.000Z',
      capability: 'vision',
      evidence: 'I cannot see the image',
      model: 'opencode/big-pickle',
      profile: 'opencode',
    });
    expect(again).toHaveLength(1);
    expect(again[0].at).toBe('2026-09-22T10:00:00.000Z');
    expect(again[0].evidence).toBe("I'm not able to view images");
  });
});
