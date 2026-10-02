import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentSession } from '../tracker/mcp-broker.ts';
import { McpHub } from './mcp-hub.ts';
import { detectSessionLimit } from './session-limit.ts';

const SLACK = 'Found it in #ops:\n> opencode run failed: Rate limit exceeded\nNobody replied after that.';

/**
 * A hub over one fake `work` account whose broker answers or fails with `reply`. `noteLimit` reads
 * with the real `detectSessionLimit`, as `startMcpHub` in `index.ts` does.
 */
function hub(reply: () => Promise<string>) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-hub-quoted-'));
  const holds = new Map<string, number>();
  const session = (): AgentSession => ({
    ask: reply,
    services: () => ['claude.ai Slack'],
    close: () => undefined,
  });
  const h = new McpHub({
    steps: () => [{ profile: 'work', model: 'm', spec: { backend: 'claude', model: 'm', cmd: 'x', args: [], env: {} } }],
    heldUntil: (profile, model) => holds.get(`${profile}/${model}`),
    noteLimit: (profile, model, text) => {
      const limit = detectSessionLimit(text);
      if (!limit) return undefined;
      holds.set(`${profile}/${model}`, Date.now() + 3_600_000);
      return holds.get(`${profile}/${model}`);
    },
    cachePath: join(dir, 'services.json'),
    cwd: dir,
    session,
  });
  return { h, holds };
}

describe('MCP hub: a quoted limit is not a cap', () => {
  it('a reply quoting `Rate limit exceeded` is the answer and holds nothing', async () => {
    expect(detectSessionLimit(SLACK)).toBeDefined();
    const { h, holds } = hub(async () => SLACK);
    expect(await h.route({ ask: 'what happened in #ops?', service: 'slack' })).toMatchObject({
      ok: true,
      text: SLACK,
      via: 'work',
    });
    await h.refresh();
    expect(holds.size).toBe(0);
  });

  it('a broker failure carrying the cap holds the account and model', async () => {
    const { h, holds } = hub(async () => {
      throw new Error('AI_APICallError: Rate limit exceeded');
    });
    expect(await h.route({ ask: 'what happened in #ops?', service: 'slack' })).toMatchObject({ ok: false });
    expect(holds.has('work/m')).toBe(true);
  });
});
