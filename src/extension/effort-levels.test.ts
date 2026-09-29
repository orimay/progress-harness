import { describe, expect, it } from 'vitest';
import { parseClaudeEffortLevels } from './backends/claude-models.ts';
import { parseOpencodeVerbose } from './backends/opencode-models.ts';
import { withEffortLevels } from './model-catalog.ts';

/**
 * Which models have an effort setting is DISCOVERED, never guessed: opencode reports each model's
 * `variants`, Claude Code answers its control protocol's `initialize` with `supportedEffortLevels`
 * per model. Both fixtures below are verbatim slices of what the installed CLIs printed on
 * 2026-09-10 — including the rows that report NO effort support, which is what makes the dashboard
 * hide the selector instead of offering a setting that would do nothing.
 */

// `opencode models --verbose`: one model with variants, one without (trimmed to the fields read).
const OPENCODE_VERBOSE = `opencode/ling-3.0-flash-fin-free
{
  "id": "ling-3.0-flash-fin-free",
  "providerID": "opencode",
  "name": "Ling 3.0 Flash Fin Free",
  "status": "active",
  "cost": { "input": 0, "output": 0 },
  "limit": { "context": 262144, "output": 32768 },
  "capabilities": { "reasoning": true, "toolcall": true, "input": { "image": false } },
  "variants": { "low": {}, "medium": {}, "high": {} }
}
opencode/big-pickle
{
  "id": "big-pickle",
  "providerID": "opencode",
  "name": "Big Pickle",
  "status": "active",
  "cost": { "input": 0, "output": 0 },
  "limit": { "context": 200000, "output": 32000 },
  "capabilities": { "reasoning": true, "toolcall": true, "input": { "image": false } },
  "variants": {}
}
`;

// One `control_response` line from `claude -p --verbose --input-format stream-json
// --output-format stream-json` answering `{"subtype":"initialize"}` (models array only).
const CLAUDE_INIT = `${JSON.stringify({
  type: 'control_response',
  response: {
    response: {
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-5',
          displayName: 'Default (recommended)',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'claude-fable-5[1m]',
          resolvedModel: 'claude-fable-5[1m]',
          displayName: 'Fable',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          value: 'haiku',
          resolvedModel: 'claude-haiku-4-5-20251001',
          displayName: 'Haiku',
        },
      ],
    },
  },
})}\n`;

describe('effort levels come from the CLIs, per model', () => {
  it("reads opencode's per-model variants as its effort levels", () => {
    const models = parseOpencodeVerbose(OPENCODE_VERBOSE);
    const ling = models.find(m => m.id === 'opencode/ling-3.0-flash-fin-free');
    const pickle = models.find(m => m.id === 'opencode/big-pickle');
    expect(ling?.effortLevels).toEqual(['low', 'medium', 'high']);
    // `variants: {}` is a model with no effort setting — no levels, so no selector.
    expect(pickle?.effortLevels).toBeUndefined();
  });

  it("keeps a free model's 0/0 price so the dashboard can say 'free' instead of hiding it", () => {
    const models = parseOpencodeVerbose(OPENCODE_VERBOSE);
    expect(models.find(m => m.id === 'opencode/big-pickle')?.pricing).toEqual({
      input: 0,
      output: 0,
    });
    expect(models.find(m => m.id === 'opencode/ling-3.0-flash-fin-free')?.pricing).toEqual({
      input: 0,
      output: 0,
    });
  });

  it("reads Claude Code's supportedEffortLevels out of its initialize response", () => {
    const levels = parseClaudeEffortLevels(CLAUDE_INIT);
    expect(levels.get('claude-opus-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // The roster id has no `[1m]` suffix, but it is the same model as the row that reported levels.
    expect(levels.get('claude-fable-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // Haiku reports neither supportsEffort nor levels.
    expect(levels.get('claude-haiku-4-5-20251001')).toBeUndefined();
    expect(levels.get('claude-haiku-4-5')).toBeUndefined();
  });

  it('stamps the reported levels onto the roster and leaves unreported models bare', () => {
    const roster = withEffortLevels(
      [{ id: 'claude-opus-5' }, { id: 'claude-fable-5' }, { id: 'claude-haiku-4-5-20251001' }],
      parseClaudeEffortLevels(CLAUDE_INIT),
    );
    expect(roster.map(m => m.effortLevels?.length ?? 0)).toEqual([5, 5, 0]);
  });
});
