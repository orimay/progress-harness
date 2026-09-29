/**
 * THE MCP BROKER: one long-lived agent per account that holds the account's MCP servers (claude.ai
 * connectors, settings servers, opencode's configured ones) and answers other agents' requests.
 *
 * Workers run with NO MCP servers (`NO_MCP_ARGS`, `extension/plugins.ts`): the tool schemas alone
 * put ~180-240K tokens into a run's second turn. A worker that needs an external service asks the
 * broker instead — `guide mcp '{"ask":"..."}'` — and gets back the answer, never the schemas.
 *
 * - One broker per account (`BrokerSpec.key`), shared by every worker on it, whatever its backend.
 *   It runs detached, as `guide mcp-broker`, reachable on a unix socket next to its state, so it
 *   outlives the worker that started it and a window reload. It exits after `BROKER_IDLE_MS` idle.
 * - ONE REQUEST AT A TIME, each in a FRESH CONTEXT. claude: `/clear` in the same process, checked
 *   by the session id changing — the system prompt and tool list stay byte-identical across clears,
 *   so every request after the first reads its prefix from cache. opencode: a new session per
 *   request on `opencode serve`, deleted after.
 * - A crashed or wedged agent is restarted on the next request; a failed `/clear` restarts it too.
 * - READ-ONLY unless the request says `"write":true`. The rule rides in the request, not in the
 *   system prompt: an appended system prompt would break the byte-stable prefix.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What the host hands every worker in `GUIDE_MCP_BROKER`: how to start this account's broker. */
export interface BrokerSpec {
  backend: 'claude' | 'opencode';
  /** The account — one broker per key. */
  key: string;
  model: string;
  cmd: string;
  args: string[];
  env: Record<string, string>;
}

export const BROKER_ENV = 'GUIDE_MCP_BROKER';

/** A request no event arrives for in this long is abandoned and its agent restarted. Silence, not
 *  duration: a long lookup that keeps streaming is left alone. */
export const BROKER_QUIET_MS = 300_000;
/** No request for this long and the broker exits — nobody needs an idle agent holding connectors. */
export const BROKER_IDLE_MS = 30 * 60_000;

/** Env a broker must never inherit from the worker that started it: the no-connectors switch, the
 *  worker's account, and the worker's own run files. */
const WORKER_ONLY_ENV = [
  'ENABLE_CLAUDEAI_MCP_SERVERS',
  'CLAUDE_CONFIG_DIR',
  'GUIDE_STEP_LOG',
  'GUIDE_CONTEXT_FILE',
  'GUIDE_CONTEXT_HOOK',
  'HARNESS_WORKER',
];

export function readBrokerSpec(env: NodeJS.ProcessEnv = process.env): BrokerSpec | undefined {
  const raw = env[BROKER_ENV];
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as BrokerSpec;
  } catch {
    return undefined;
  }
}

/** The broker's state dir: socket, services list, log. Short, because a unix socket path is capped
 *  at ~104 bytes. */
export function brokerDir(key: string): string {
  return join(tmpdir(), `guide-mcp-${createHash('sha1').update(key).digest('hex').slice(0, 10)}`);
}

const socketPath = (key: string) => join(brokerDir(key), 'sock');
const servicesPath = (key: string) => join(brokerDir(key), 'services.json');

/** The services the account's broker last reported connected, or none if it never ran. */
export function knownServices(key: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(servicesPath(key), 'utf8')) as unknown;
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

export interface BrokerRequest {
  ask?: string;
  write?: boolean;
  list?: boolean;
}

export interface BrokerReply {
  ok: boolean;
  text: string;
  services?: string[];
}

/** What the broker agent reads before every request. */
export function brokerPrompt(req: BrokerRequest): string {
  const mode = req.write
    ? 'WRITE ALLOWED: make exactly the change asked, nothing beyond it, and say what you changed (ids, links).'
    : 'READ ONLY: look things up only. Call no tool that creates, changes, sends, posts or deletes anything. ' +
      'If the request needs a change, do nothing and answer that it needs "write":true.';
  return [
    'You answer a request from another agent, using your MCP tools. It cannot see them, only your answer.',
    mode,
    'Answer with what you found: facts, ids, links, quoted values. No preamble. ' +
      'No tool fits? Say so and name the services you have.',
    '',
    'REQUEST:',
    req.ask ?? '',
  ].join('\n');
}

/** One agent session a broker drives. */
interface AgentSession {
  ask(prompt: string): Promise<string>;
  services(): string[];
  close(): void;
}

function brokerEnv(spec: BrokerSpec): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of WORKER_ONLY_ENV) delete env[name];
  delete env[BROKER_ENV];
  return { ...env, ...spec.env };
}

/** claude in stream-json mode: one process, `/clear` between requests. */
export class ClaudeSession implements AgentSession {
  private child: ChildProcess | undefined;
  private buffer = '';
  private sessionId = '';
  private connected: string[] = [];
  private waiter: ((event: Record<string, unknown>) => void) | undefined;
  private dead: Error | undefined;

  constructor(
    private readonly spec: BrokerSpec,
    private readonly cwd: string,
    private readonly quietMs = BROKER_QUIET_MS,
    private readonly log: (line: string) => void = () => {},
  ) {}

  services(): string[] {
    return this.connected;
  }

  private start(): void {
    this.dead = undefined;
    this.buffer = '';
    this.sessionId = '';
    const child = spawn(this.spec.cmd, this.spec.args, {
      cwd: this.cwd,
      env: brokerEnv(this.spec),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout?.on('data', (d: Buffer) => {
      this.buffer += d.toString();
      let at: number;
      while ((at = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, at).trim();
        this.buffer = this.buffer.slice(at + 1);
        if (line) this.onLine(line);
      }
    });
    // Read, not merely piped: an unread pipe fills and blocks the child on its next write.
    child.stderr?.on('data', (d: Buffer) => this.log(`stderr: ${d.toString().trim()}`));
    const died = (err: Error) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.dead = err;
      this.waiter?.({ type: 'exit' });
    };
    child.on('error', died);
    child.on('close', code => died(new Error(`the broker agent exited (${String(code)})`)));
  }

  private onLine(line: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (event.type === 'system' && event.subtype === 'init') {
      const servers = (event.mcp_servers ?? []) as { name: string; status: string }[];
      this.connected = servers.filter(s => s.status === 'connected').map(s => s.name);
    }
    this.waiter?.(event);
  }

  /** Send one user turn and resolve with its `result` event. */
  private turn(content: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let quiet: ReturnType<typeof setTimeout>;
      const done = (fn: () => void) => {
        clearTimeout(quiet);
        this.waiter = undefined;
        fn();
      };
      const heard = () => {
        clearTimeout(quiet);
        quiet = setTimeout(
          () => done(() => reject(new Error(`no word from the broker agent for ${this.quietMs / 1000}s`))),
          this.quietMs,
        );
      };
      this.waiter = event => {
        heard();
        if (event.type === 'exit') done(() => reject(this.dead ?? new Error('the broker agent exited')));
        else if (event.type === 'result') done(() => resolve(event));
      };
      heard();
      this.child?.stdin?.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`,
      );
    });
  }

  async ask(prompt: string): Promise<string> {
    if (!this.child) this.start();
    try {
      // A fresh context for every request, and proof of it: `/clear` answers with a new session id.
      // The first request of a process already has one.
      if (this.sessionId) {
        const before = this.sessionId;
        const cleared = await this.turn('/clear');
        if (cleared.session_id === before) throw new Error('/clear left the session as it was');
      }
      const result = await this.turn(prompt);
      this.sessionId = String(result.session_id ?? '');
      const usage = (result.usage ?? {}) as Record<string, number>;
      this.log(
        `cache read ${usage.cache_read_input_tokens ?? 0}, created ${usage.cache_creation_input_tokens ?? 0}`,
      );
      const text = typeof result.result === 'string' ? result.result : '';
      if (result.is_error) throw new Error(text || 'the broker agent failed the request');
      return text;
    } catch (err) {
      // Whatever failed — exit, silence, a failed clear, an auth error — the next request starts
      // from a new process rather than from a state nobody can vouch for.
      this.close();
      throw err;
    }
  }

  close(): void {
    const child = this.child;
    this.child = undefined;
    child?.kill('SIGTERM');
  }
}

/** opencode: `opencode serve`, one fresh session per request over its HTTP API. */
export class OpencodeSession implements AgentSession {
  private child: ChildProcess | undefined;
  private base: Promise<string> | undefined;
  private connected: string[] = [];

  constructor(
    private readonly spec: BrokerSpec,
    private readonly cwd: string,
    private readonly quietMs = BROKER_QUIET_MS,
    private readonly log: (line: string) => void = () => {},
  ) {}

  services(): string[] {
    return this.connected;
  }

  private start(): Promise<string> {
    const child = spawn(this.spec.cmd, this.spec.args, {
      cwd: this.cwd,
      env: brokerEnv(this.spec),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    return new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('opencode serve never said where it listens')), 60_000);
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
        const url = /listening on (http:\/\/\S+)/.exec(out)?.[1];
        if (url) {
          clearTimeout(timer);
          resolve(url);
        }
      });
      child.stderr?.on('data', (d: Buffer) => this.log(`stderr: ${d.toString().trim()}`));
      child.on('close', code => {
        clearTimeout(timer);
        if (this.child === child) this.close();
        reject(new Error(`opencode serve exited (${String(code)})`));
      });
    });
  }

  private async call(base: string, path: string, method: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.quietMs),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    const text = await response.text();
    return text ? (JSON.parse(text) as unknown) : undefined;
  }

  async ask(prompt: string): Promise<string> {
    this.base ??= this.start();
    try {
      const base = await this.base;
      const status = (await this.call(base, '/mcp', 'GET')) as Record<string, { status?: string }>;
      this.connected = Object.entries(status ?? {})
        .filter(([, s]) => s.status === 'connected')
        .map(([name]) => name);
      const session = (await this.call(base, '/session', 'POST', {})) as { id: string };
      try {
        const slash = this.spec.model.indexOf('/');
        const reply = (await this.call(base, `/session/${session.id}/message`, 'POST', {
          parts: [{ type: 'text', text: prompt }],
          model: { providerID: this.spec.model.slice(0, slash), modelID: this.spec.model.slice(slash + 1) },
        })) as { info?: { error?: unknown }; parts?: { type: string; text?: string }[] };
        if (reply.info?.error) throw new Error(JSON.stringify(reply.info.error));
        return (reply.parts ?? [])
          .filter(p => p.type === 'text')
          .map(p => p.text ?? '')
          .join('\n')
          .trim();
      } finally {
        await this.call(base, `/session/${session.id}`, 'DELETE').catch(() => undefined);
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  close(): void {
    const child = this.child;
    this.child = undefined;
    this.base = undefined;
    child?.kill('SIGTERM');
  }
}

/**
 * The broker process: serve requests on the account's socket, one at a time, until idle. Resolves
 * when it stops. `session` is injectable so the queue can be tested without an agent.
 */
export async function serveBroker(
  spec: BrokerSpec,
  opts: { session?: AgentSession; idleMs?: number } = {},
): Promise<void> {
  const dir = brokerDir(spec.key);
  mkdirSync(dir, { recursive: true });
  const log = (line: string) => {
    try {
      appendFileSync(join(dir, 'broker.log'), `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* the log is advisory */
    }
  };
  const session =
    opts.session ??
    (spec.backend === 'opencode'
      ? new OpencodeSession(spec, dir, BROKER_QUIET_MS, log)
      : new ClaudeSession(spec, dir, BROKER_QUIET_MS, log));
  const idleMs = opts.idleMs ?? BROKER_IDLE_MS;
  const sock = socketPath(spec.key);

  let queue: Promise<unknown> = Promise.resolve();
  let idle: ReturnType<typeof setTimeout> | undefined;
  let pending = 0;

  const handle = async (req: BrokerRequest): Promise<BrokerReply> => {
    if (req.list) {
      // The list is only as fresh as the last request; an idle broker answers one to learn it.
      if (session.services().length === 0) await session.ask('Reply with just: ok').catch(() => '');
      const services = session.services();
      return { ok: true, text: services.join(', '), services };
    }
    if (!req.ask?.trim()) return { ok: false, text: 'nothing asked: send {"ask":"<what you need>"}' };
    log(`${req.write ? 'WRITE' : 'read'}: ${req.ask.slice(0, 200)}`);
    try {
      const text = await session.ask(brokerPrompt(req));
      return { ok: true, text, services: session.services() };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      log(`failed: ${text}`);
      return { ok: false, text };
    } finally {
      try {
        writeFileSync(servicesPath(spec.key), JSON.stringify(session.services()));
      } catch {
        /* advisory */
      }
    }
  };

  return new Promise((resolve, reject) => {
    const server = createServer((socket: Socket) => {
      let raw = '';
      socket.on('data', (d: Buffer) => {
        raw += d.toString();
        const at = raw.indexOf('\n');
        if (at === -1) return;
        let req: BrokerRequest;
        try {
          req = JSON.parse(raw.slice(0, at)) as BrokerRequest;
        } catch {
          socket.end(`${JSON.stringify({ ok: false, text: 'unreadable request' })}\n`);
          return;
        }
        pending++;
        clearTimeout(idle);
        const turn = queue.then(() => handle(req));
        queue = turn.catch(() => undefined);
        void turn.then(reply => {
          socket.end(`${JSON.stringify(reply)}\n`);
          pending--;
          armIdle();
        });
      });
      socket.on('error', () => undefined);
    });
    const stop = () => {
      server.close();
      session.close();
      rmSync(sock, { force: true });
      resolve();
    };
    const armIdle = () => {
      clearTimeout(idle);
      if (pending === 0) idle = setTimeout(stop, idleMs);
    };
    server.on('error', reject);
    server.listen(sock, () => {
      log(`serving ${spec.backend} ${spec.model}`);
      armIdle();
    });
  });
}

function sendOnce(sock: string, req: BrokerRequest): Promise<BrokerReply> {
  return new Promise((resolve, reject) => {
    const socket = connect(sock);
    let raw = '';
    socket.on('connect', () => socket.write(`${JSON.stringify(req)}\n`));
    socket.on('data', (d: Buffer) => (raw += d.toString()));
    socket.on('end', () => {
      try {
        resolve(JSON.parse(raw.trim()) as BrokerReply);
      } catch {
        reject(new Error('the broker hung up without an answer'));
      }
    });
    socket.on('error', reject);
  });
}

/**
 * Ask the account's broker, starting it when none is listening. A socket file nobody answers on is
 * a broker that died without cleaning up: it is removed and a new one started.
 */
export async function askBroker(
  spec: BrokerSpec,
  req: BrokerRequest,
  launch: () => void = () => launchBroker(spec),
): Promise<BrokerReply> {
  const sock = socketPath(spec.key);
  try {
    return await sendOnce(sock, req);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw err;
  }
  if (existsSync(sock)) rmSync(sock, { force: true });
  launch();
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      return await sendOnce(sock, req);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== 'ENOENT' && code !== 'ECONNREFUSED') || Date.now() > deadline) throw err;
      await new Promise(r => setTimeout(r, 250));
    }
  }
}

/** Start `guide mcp-broker` detached, in its own process group, so it outlives the caller. */
function launchBroker(spec: BrokerSpec): void {
  const node = process.env.GUIDE_NODE_BIN || process.execPath;
  const cli = process.env.GUIDE_CLI_BIN || process.argv[1];
  mkdirSync(brokerDir(spec.key), { recursive: true });
  spawn(node, [cli, 'mcp-broker'], {
    cwd: brokerDir(spec.key),
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, [BROKER_ENV]: JSON.stringify(spec) },
  }).unref();
}
