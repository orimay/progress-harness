import { describe, expect, it } from 'vitest';
import { looksLikeModelId, parseModels } from './model-catalog.ts';

/**
 * Shapes `parseModels` has to survive, and what each one really is.
 *
 * Read the provenance lines literally. `claude models list` is NOT a command in Claude Code
 * 2.1.220 — run, it is read as a prompt (timed 2026-09-15: 21.3s, exit 1, `Prompt is too long`),
 * so nothing here is or can be its output. The Claude roster is read off the installed CLI
 * instead; that path and its genuine inputs live in claude-roster.test.ts.
 */

/** Bare id list, as `opencode models` prints it — captured 2026-09-10. */
const OPENCODE_MODEL_LIST = `opencode/big-pickle
opencode/ling-3.0-flash-fin-free
opencode/mimo-v2.5-free
opencode/muse-spark-1.2-contributor-free
opencode/muse-spark-1.3-contributor-free
opencode/nemotron-3-ultra-free
opencode/nemotron-3.5-lightning-free
opencode-go/deepseek-flash
opencode-go/deepseek-v4-flash
opencode-go/deepseek-v4-flash-vision-exp
opencode-go/deepseek-v4-pro
opencode-go/glm-5.1
opencode-go/glm-5.2
opencode-go/glm-5.3
opencode-go/glm-5.3-flash
opencode-go/gpt-5.6-luna
opencode-go/grok-4.6
opencode-go/hy3
opencode-go/hy4-preview
opencode-go/kimi-k2.6
opencode-go/kimi-k2.7-code
opencode-go/kimi-k3
opencode-go/longcat-2.0
opencode-go/mimo-v2.5
opencode-go/mimo-v2.5-pro
opencode-go/minimax-m2.7
opencode-go/minimax-m3
opencode-go/muse-spark-1.2-contributor
opencode-go/muse-spark-1.3-contributor
opencode-go/qwen3.6-plus
opencode-go/qwen3.7-max
opencode-go/qwen3.7-plus
opencode-go/qwen3.8-flash
opencode-go/qwen3.8-max`;

/**
 * NOT CLI output: this is a model's CHAT REPLY to the words "claude models list", kept because a
 * markdown table wrapped in conversational prose is the worst case `parseModels` claims to handle
 * — the ids must come out and the prose ("Switch model: `/model`", the closing question) must not.
 */
const CLAUDE_CHAT_REPLY = `Model list (Claude, current):

| Model | ID |
|---|---|
| Fable 5 | \`claude-fable-5\` |
| Opus 5 | \`claude-opus-5\` (running now) |
| Sonnet 5 | \`claude-sonnet-5\` |
| Haiku 4.5 | \`claude-haiku-4-5-20251001\` |

Switch model: \`/model\`. Faster Opus output: \`/fast\`.

Want something else — model config in this repo, API pricing, agent model overrides? Say which.`;

describe('Model ID validation', () => {
  it('accepts opencode/ prefixed model IDs', () => {
    expect(looksLikeModelId('opencode/big-pickle')).toBe(true);
    expect(looksLikeModelId('opencode-go/deepseek-flash')).toBe(true);
    expect(looksLikeModelId('opencode-go/glm-5.1')).toBe(true);
  });

  it('accepts claude model IDs', () => {
    expect(looksLikeModelId('claude-fable-5')).toBe(true);
    expect(looksLikeModelId('claude-opus-5')).toBe(true);
    expect(looksLikeModelId('claude-sonnet-5')).toBe(true);
    expect(looksLikeModelId('claude-haiku-4-5-20251001')).toBe(true);
  });

  it('rejects prose that appears in CLI banners', () => {
    expect(looksLikeModelId('Claude')).toBe(false);
    expect(looksLikeModelId('Ready')).toBe(false);
    expect(looksLikeModelId('Custom')).toBe(false);
    expect(looksLikeModelId('Model')).toBe(false);
  });
});

describe('parseModels on captured shapes', () => {
  it('parses a bare id list from `opencode models`', () => {
    const ids = parseModels(OPENCODE_MODEL_LIST, 'opencode').map(m => m.id);
    expect(ids).toHaveLength(34);
    expect(ids[0]).toBe('opencode/big-pickle');
    expect(ids).toContain('opencode-go/deepseek-flash');
    expect(ids).toContain('opencode-go/glm-5.1');
  });

  it('pulls the ids out of a chat reply and leaves its prose behind', () => {
    const ids = parseModels(CLAUDE_CHAT_REPLY, 'claude').map(m => m.id);
    expect(ids).toEqual([
      'claude-fable-5',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-haiku-4-5-20251001',
    ]);
    expect(ids).not.toContain('/model');
    expect(ids).not.toContain('/fast');
  });
});
