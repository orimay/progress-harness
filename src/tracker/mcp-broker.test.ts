import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { brokerSpec } from '../extension/agent-runtime.ts';
import { mcpLine } from '../extension/harness.ts';
import {
  askSocket,
  Broker,
  type BrokerSpec,
  brokerPrompt,
  ClaudeSession,
  NOT_HERE,
  serveRequests,
} from './mcp-broker.ts';

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function spec(over: Partial<BrokerSpec> = {}): BrokerSpec {
  return { backend: 'claude', model: 'm', cmd: 'claude', args: [], env: {}, ...over };
}

function fakeSession(answer: (prompt: string) => Promise<string>) {
  return { ask: answer, services: () => ['Gmail'], close: () => undefined };
}

describe('MCP broker', () => {
  it('answers one request at a time, in arrival order', async () => {
    let running = 0;
    let overlap = false;
    const broker = new Broker(
      fakeSession(async prompt => {
        running++;
        if (running > 1) overlap = true;
        await new Promise(r => setTimeout(r, 30));
        running--;
        return prompt;
      }),
    );
    const replies = await Promise.all(['first', 'second', 'third'].map(p => broker.ask(p)));
    expect(replies).toEqual(['first', 'second', 'third']);
    expect(overlap).toBe(false);
    expect(broker.asked).toBe(3);
  });

  it('keeps serving after a request fails', async () => {
    let n = 0;
    const broker = new Broker(
      fakeSession(async () => {
        if (n++ === 0) throw new Error('boom');
        return 'ok';
      }),
    );
    await expect(broker.ask('a')).rejects.toThrow('boom');
    expect(await broker.ask('b')).toBe('ok');
  });

  it('is read-only unless the request says write, and asks for the result only', () => {
    expect(brokerPrompt({ ask: 'x' })).toContain('READ ONLY');
    expect(brokerPrompt({ ask: 'x' })).toContain('"write":true');
    expect(brokerPrompt({ ask: 'x', write: true })).toContain('WRITE ALLOWED');
    expect(brokerPrompt({ ask: 'x', write: true })).not.toContain('READ ONLY');
    expect(brokerPrompt({ ask: 'x' })).toContain('FAILED: <reason>');
    expect(brokerPrompt({ ask: 'x' })).toContain(`${NOT_HERE} <what is missing>`);
  });

  it('carries a request and its reply over the socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-sock-'));
    const sock = join(dir, 's');
    const server = serveRequests(sock, async req => ({ ok: true, text: `got ${req.ask}`, via: 'work' }));
    stops.push(server.close);
    await server.ready;
    expect(await askSocket(sock, { ask: 'hi' })).toEqual({ ok: true, text: 'got hi', via: 'work' });
  });

  it('answers a handler that throws with the failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-sock-'));
    const sock = join(dir, 's');
    const server = serveRequests(sock, async () => {
      throw new Error('auth expired');
    });
    stops.push(server.close);
    await server.ready;
    expect(await askSocket(sock, { ask: 'x' })).toEqual({ ok: false, text: 'auth expired' });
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
    expect(s.args).toContain('haiku');
    expect(s.args).toContain('--tools=ToolSearch');
    expect(s.env).not.toHaveProperty('ENABLE_CLAUDEAI_MCP_SERVERS');
  });

  it('runs a claude account under its own config dir', () => {
    expect(brokerSpec({ ...profile, configDir: '/x' }, 'a').env).toEqual({ CLAUDE_CONFIG_DIR: '/x' });
  });

  it('runs opencode as a server', () => {
    const s = brokerSpec({ name: 'opencode', backend: 'opencode', models: [] }, 'p/m');
    expect(s.args[0]).toBe('serve');
  });

  it('names services, not accounts, with when each is usable', () => {
    const line = mcpLine([
      { profile: 'work', services: ['Gmail', 'Calendar'], about: { Gmail: 'mail search and send' } },
      { profile: 'home', services: ['Notion', 'Gmail'], heldUntil: Date.now() + 3_600_000 },
      { profile: 'lost', services: ['Drive'], signedOut: true },
      { profile: 'opencode' },
    ]);
    expect(line).toContain('- Gmail — mail search and send\n- Calendar\n- Notion (back ');
    expect(line).toContain('- waits for user sign-in: Drive');
    expect(line).toContain('- more not listed yet');
    expect(line).not.toContain('work');
    expect(line).toContain('guide mcp');
    expect(line).toContain('{"about":"<name>"}');
  });

  it('names only signed-in services to triage and validate workers', () => {
    const accounts = [
      { profile: 'work', services: ['Gmail'] },
      { profile: 'home', services: ['Notion'], heldUntil: Date.now() + 3_600_000 },
      { profile: 'lost', services: ['Drive'], signedOut: true },
      { profile: 'auth', services: [], needsAuth: ['Figma'] },
    ];
    for (const role of ['triage', 'validate'] as const) {
      const line = mcpLine(accounts, role);
      expect(line).toContain('- Gmail\n- Notion (back ');
      expect(line).not.toContain('Drive');
      expect(line).not.toContain('Figma');
      expect(line).not.toContain('waits for user sign-in');
    }
    const task = mcpLine(accounts, 'task');
    expect(task).toContain('- waits for user sign-in: Drive, Figma');
  });

  it('drops the line for triage and validate when every service waits on sign-in', () => {
    const accounts = [{ profile: 'lost', services: ['Drive'], signedOut: true }];
    expect(mcpLine(accounts, 'triage')).toBe('');
    expect(mcpLine(accounts, 'validate')).toBe('');
    expect(mcpLine(accounts, 'task')).toContain('- waits for user sign-in: Drive');
  });

  it('says nothing when the mcp lane has no account', () => {
    expect(mcpLine([])).toBe('');
  });
});
