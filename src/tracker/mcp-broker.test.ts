import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { brokerSpec } from '../extension/agent-runtime.ts';
import { mcpLine } from '../extension/harness.ts';
import {
  askBroker,
  brokerDir,
  type BrokerSpec,
  brokerPrompt,
  ClaudeSession,
  knownServices,
  serveBroker,
} from './mcp-broker.ts';

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function spec(over: Partial<BrokerSpec> = {}): BrokerSpec {
  const key = `test:${Math.random()}`;
  stops.push(() => rmSync(brokerDir(key), { recursive: true, force: true }));
  return {
    backend: 'claude',
    key,
    model: 'm',
    cmd: 'claude',
    args: [],
    env: {},
    ...over,
  };
}

/** A broker in this process, over a fake session, stopped after the test. */
function startBroker(s: BrokerSpec, answer: (prompt: string) => Promise<string>) {
  const asked: string[] = [];
  let closed = false;
  const session = {
    ask: async (prompt: string) => {
      asked.push(prompt);
      return answer(prompt);
    },
    services: () => ['Gmail', 'Calendar'],
    close: () => {
      closed = true;
    },
  };
  const served = serveBroker(s, { session, idleMs: 200 });
  return { asked, served, closed: () => closed };
}

describe('MCP broker', () => {
  it('answers one request at a time, in arrival order', async () => {
    const s = spec();
    let running = 0;
    let overlap = false;
    const { asked } = startBroker(s, async prompt => {
      running++;
      if (running > 1) overlap = true;
      await new Promise(r => setTimeout(r, 30));
      running--;
      return prompt.split('REQUEST:\n')[1];
    });
    const launch = () => {
      /* already serving */
    };
    const replies = await Promise.all(
      ['first', 'second', 'third'].map(ask => askBroker(s, { ask }, launch)),
    );
    expect(replies.map(r => r.text)).toEqual(['first', 'second', 'third']);
    expect(overlap).toBe(false);
    expect(asked).toHaveLength(3);
  });

  it('is read-only unless the request says write', () => {
    expect(brokerPrompt({ ask: 'x' })).toContain('READ ONLY');
    expect(brokerPrompt({ ask: 'x' })).toContain('"write":true');
    expect(brokerPrompt({ ask: 'x', write: true })).toContain('WRITE ALLOWED');
    expect(brokerPrompt({ ask: 'x', write: true })).not.toContain('READ ONLY');
  });

  it('starts a broker when none listens, and records the services it reports', async () => {
    const s = spec();
    const reply = await askBroker(s, { ask: 'hello' }, () => {
      startBroker(s, async () => 'hi');
    });
    expect(reply).toMatchObject({ ok: true, text: 'hi' });
    expect(knownServices(s.key)).toEqual(['Gmail', 'Calendar']);
  });

  it('says what failed instead of hanging when the agent fails', async () => {
    const s = spec();
    startBroker(s, async () => {
      throw new Error('auth expired');
    });
    const reply = await askBroker(s, { ask: 'x' }, () => undefined);
    expect(reply).toEqual({ ok: false, text: 'auth expired' });
  });

  it('exits when idle and closes its agent', async () => {
    const s = spec();
    const broker = startBroker(s, async () => 'ok');
    await askBroker(s, { ask: 'x' }, () => undefined);
    await broker.served;
    expect(broker.closed()).toBe(true);
  });
});

/** A stand-in for `claude -p --input-format stream-json`: one `result` per user turn, a new session
 *  id after `/clear` unless told to keep it. */
function fakeClaude(dir: string): string {
  const script = join(dir, 'fake-claude.cjs');
  writeFileSync(
    script,
    `
let session = 1;
const log = require('fs').appendFileSync;
let buf = '';
process.stdin.on('data', d => {
  buf += d;
  let at;
  while ((at = buf.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buf.slice(0, at));
    buf = buf.slice(at + 1);
    const content = msg.message.content;
    log(process.env.FAKE_LOG, content.split('\\n')[0] + '\\n');
    if (content === '/clear') {
      if (!process.env.FAKE_KEEP_SESSION) session++;
      console.log(JSON.stringify({ type: 'result', session_id: 's' + session, result: '' }));
      continue;
    }
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' + session,
      mcp_servers: [{ name: 'Gmail', status: 'connected' }, { name: 'Drive', status: 'needs-auth' }] }));
    console.log(JSON.stringify({ type: 'result', session_id: 's' + session, result: 'answer ' + session }));
  }
});
`,
  );
  return script;
}

describe('claude broker session', () => {
  it('clears before every request after the first, and checks the session changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-claude-'));
    const log = join(dir, 'turns.log');
    const session = new ClaudeSession(
      spec({ cmd: process.execPath, args: [fakeClaude(dir)], env: { FAKE_LOG: log } }),
      dir,
    );
    stops.push(() => session.close());
    expect(await session.ask('one')).toBe('answer 1');
    expect(await session.ask('two')).toBe('answer 2');
    expect(readFileSync(log, 'utf8').split('\n').filter(Boolean)).toEqual(['one', '/clear', 'two']);
    expect(session.services()).toEqual(['Gmail']);
  });

  it('restarts the agent when /clear leaves the session as it was', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-claude-'));
    const log = join(dir, 'turns.log');
    const session = new ClaudeSession(
      spec({
        cmd: process.execPath,
        args: [fakeClaude(dir)],
        env: { FAKE_LOG: log, FAKE_KEEP_SESSION: '1' },
      }),
      dir,
    );
    stops.push(() => session.close());
    await session.ask('one');
    await expect(session.ask('two')).rejects.toThrow('/clear');
    // A new process: its first request needs no clear.
    expect(await session.ask('three')).toBe('answer 1');
  });

  it('keeps worker-only settings out of the agent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-claude-'));
    const envOut = join(dir, 'env.json');
    const script = join(dir, 'env.cjs');
    writeFileSync(
      script,
      `require('fs').writeFileSync(${JSON.stringify(envOut)}, JSON.stringify(process.env));
       process.stdin.once('data', () => console.log(JSON.stringify({ type: 'result', session_id: 'a', result: 'x' })));`,
    );
    const prev = process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
    process.env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
    const session = new ClaudeSession(spec({ cmd: process.execPath, args: [script] }), dir);
    stops.push(() => session.close());
    try {
      await session.ask('q');
    } finally {
      if (prev === undefined) delete process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
      else process.env.ENABLE_CLAUDEAI_MCP_SERVERS = prev;
    }
    expect(JSON.parse(readFileSync(envOut, 'utf8'))).not.toHaveProperty(
      'ENABLE_CLAUDEAI_MCP_SERVERS',
    );
  });
});

describe('broker spec and brief', () => {
  const profile = { name: 'claude:default', backend: 'claude' as const, models: [] };

  it('loads MCP servers and keeps /clear usable', () => {
    const s = brokerSpec(profile, 'haiku');
    expect(s.args).not.toContain('--strict-mcp-config');
    expect(s.args).not.toContain('--disable-slash-commands');
    expect(s.args).toContain('--exclude-dynamic-system-prompt-sections');
    expect(s.env).not.toHaveProperty('ENABLE_CLAUDEAI_MCP_SERVERS');
    expect(s.key).toBe('claude:');
  });

  it('is one broker per account, whatever the model', () => {
    const other = { ...profile, claudeConfigDir: '/x' };
    expect(brokerSpec(profile, 'a').key).toBe(brokerSpec(profile, 'b').key);
    expect(brokerSpec(other, 'a').key).not.toBe(brokerSpec(profile, 'a').key);
  });

  it('runs opencode as a server', () => {
    const s = brokerSpec({ name: 'opencode', backend: 'opencode', models: [] }, 'p/m');
    expect(s.args[0]).toBe('serve');
  });

  it('names the services in the brief once known', () => {
    expect(mcpLine(['Gmail', 'Calendar'])).toContain('(Gmail, Calendar)');
    expect(mcpLine([])).toContain('{"list":true}');
    expect(mcpLine([])).toContain('guide mcp');
  });
});
