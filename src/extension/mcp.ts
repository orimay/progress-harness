/**
 * MCP client for the harness.
 *
 * VSCode's stable MCP API is server-registration for Copilot's agent host — there is no public
 * extension client that an extension can call arbitrary MCP server tools through. The standalone
 * harness therefore acts as its own MCP *client* (SDK), sharing the exact servers Claude Code uses:
 * it reads the same config files, so existing servers work with zero re-configuration.
 *
 * Config sources, in merge order (later wins on name collision):
 *   1. `<project>/.mcp.json` (project-local MCP servers)
 *   2. `~/.claude.json` -> `projects[<project>].mcpServers` (per-project, Claude app)
 *   3. `~/.claude.json` -> `mcpServers` (global, Claude app)
 *
 * A connected server exposes its tools as `<serverName>__<toolName>`; the worker LLM calls them
 * through the same ToolCall channel as `guide`. The session is created per harness run and disposed
 * when the run ends.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A server entry as found in `.mcp.json` / `~/.claude.json` `mcpServers`. */
export interface McpServerSpec {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Remote servers. `type: 'sse' | 'http' | 'websocket'`; bare `url` -> streamable HTTP. */
  url?: string;
  type?: string;
  headers?: Record<string, string>;
}

/** A callable tool the harness exposes to the worker LLM, namespaced by server. */
export interface McpToolDefinition {
  /** `<serverName>__<toolName>` — unique across servers, safe for the tool-name grammar. */
  name: string;
  server: string;
  description: string;
  inputSchema: object;
}

interface BoundTool {
  server: string;
  client: Client;
  toolName: string;
  description: string;
  inputSchema: object;
}

export class McpError extends Error {
  readonly server?: string;

  constructor(message: string, server?: string) {
    super(message);
    this.name = 'McpError';
    this.server = server;
  }
}

/**
 * One harness-run MCP session: resolves the same servers Claude Code has, connects over stdio /
 * streamable HTTP, and dispatches tool calls. `dispose()` must be called when the run ends.
 */
export class McpSession {
  private readonly clients: Map<string, Client>;
  private readonly tools: Map<string, BoundTool>;

  private constructor(clients: Map<string, Client>, tools: Map<string, BoundTool>) {
    this.clients = clients;
    this.tools = tools;
  }

  /** Connect to every configured server and enumerate its tools. Never throws if a server fails. */
  static async create(projectRoot?: string): Promise<McpSession> {
    const specs = resolveMcpConfig(projectRoot);
    const clients = new Map<string, Client>();
    const tools = new Map<string, BoundTool>();

    for (const [serverName, spec] of Object.entries(specs)) {
      try {
        const client = await connectServer(serverName, spec);
        clients.set(serverName, client);
        const listed = await client.listTools();
        for (const tool of listed.tools) {
          if (!tool.name) continue;
          tools.set(`${serverName}__${tool.name}`, {
            server: serverName,
            client,
            toolName: tool.name,
            description: tool.description ?? `Run "${tool.name}" on MCP server "${serverName}".`,
            inputSchema: (tool.inputSchema ?? { type: 'object' }) as object,
          });
        }
      } catch (err) {
        // A broken server never bricks the harness — report and skip it.
        console.error(`[progress-harness] MCP server "${serverName}" failed:`, err);
      }
    }

    return new McpSession(clients, tools);
  }

  /** All enumerateable tools for the worker's tool certificate. */
  listTools(): McpToolDefinition[] {
    const out: McpToolDefinition[] = [];
    for (const bound of this.tools.values()) {
      out.push({
        name: toolNamespacedKey(bound.server, bound.toolName),
        server: bound.server,
        description: bound.description,
        inputSchema: bound.inputSchema,
      });
    }
    return out;
  }

  /** True when `toolName` (namespaced) is backed by a connected server. */
  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Invoke a namespaced tool and stringify its result content for the transcript. */
  async call(name: string, args: Record<string, unknown>): Promise<string> {
    const bound = this.tools.get(name);
    if (!bound) throw new McpError(`no such MCP tool: ${name}`);
    const result = await bound.client.callTool({ name: bound.toolName, arguments: args });
    const content = result.content as readonly Record<string, unknown>[] | undefined;
    return stringifyContent(content, result.isError as boolean | undefined);
  }

  /** Disconnect every server. Idempotent and never throws. */
  async dispose(): Promise<void> {
    for (const client of this.clients.values()) {
      try {
        await client.close();
      } catch (err) {
        console.error('[progress-harness] MCP dispose error:', err);
      }
    }
    this.clients.clear();
    this.tools.clear();
  }
}

function toolNamespacedKey(server: string, tool: string): string {
  // Keep the namespaced key grammar-safe and unambiguous.
  return `${server.replace(/[^a-zA-Z0-9_-]/g, '_')}__${tool}`;
}

async function connectServer(serverName: string, spec: McpServerSpec): Promise<Client> {
  const client = new Client({ name: 'progress-harness', version: '0.1.0' }, { capabilities: {} });
  if (spec.command) {
    const env = resolveEnv(spec.env);
    const transport = new StdioClientTransport({
      command: expandEnv(spec.command),
      args: (spec.args ?? []).map(expandEnv),
      env,
      stderr: 'pipe',
    });
    await client.connect(transport);
    return client;
  }
  const url = spec.url;
  if (!url) throw new McpError(`MCP server "${serverName}" has neither command nor url`);
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: spec.headers },
  });
  try {
    await client.connect(transport);
  } catch (err) {
    throw new McpError(
      `MCP server "${serverName}" connect failed: ${err instanceof Error ? err.message : String(err)}`,
      serverName,
    );
  }
  return client;
}

/** Merge config sources; a server name resolves to the most specific source. */
export function resolveMcpConfig(projectRoot?: string): Record<string, McpServerSpec> {
  const merged: Record<string, McpServerSpec> = {};

  const projectFile = projectRoot ? join(projectRoot, '.mcp.json') : null;
  if (projectFile && existsSync(projectFile)) {
    mergeMcpServers(merged, parseProjectMcp(readJsonFile(projectFile), projectRoot));
  }

  const claudeJson = join(homedir(), '.claude.json');
  if (existsSync(claudeJson)) {
    const data = readJsonFile(claudeJson) as {
      projects?: Record<string, { mcpServers?: Record<string, McpServerSpec> }>;
      mcpServers?: Record<string, McpServerSpec>;
    };
    if (projectRoot && data.projects) {
      // Claude keys projects by the path prefix; match the deepest one that is a prefix.
      const keys = Object.keys(data.projects).sort((a, b) => b.length - a.length);
      const match = keys.find(k => projectRoot.startsWith(k));
      if (match && data.projects[match]?.mcpServers) {
        mergeMcpServers(merged, data.projects[match].mcpServers);
      }
    }
    if (data.mcpServers) mergeMcpServers(merged, data.mcpServers);
  }

  return merged;
}

function parseProjectMcp(
  data: Record<string, unknown>,
  projectRoot?: string,
): Record<string, McpServerSpec> {
  const servers = (data as { mcpServers?: Record<string, McpServerSpec> }).mcpServers ?? {};
  const out: Record<string, McpServerSpec> = {};
  for (const [name, spec] of Object.entries(servers)) {
    // `.mcp.json` supports `$CWD` in args/env to refer to the owning project dir.
    out[name] = {
      ...spec,
      args: (spec.args ?? []).map(a => (projectRoot ? a.replace('$CWD', projectRoot) : a)),
    };
  }
  return out;
}

function mergeMcpServers(
  target: Record<string, McpServerSpec>,
  source: Record<string, McpServerSpec>,
): void {
  for (const [name, spec] of Object.entries(source)) {
    if (spec) target[name] = spec;
  }
}

/** Expand `$VAR` / `${VAR}` in a string from process.env. */
function expandEnv(value: string): string {
  return value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name: string) => {
    const v = process.env[name];
    return v !== undefined ? v : whole;
  });
}

function resolveEnv(env?: Record<string, string>): Record<string, string> {
  // Claude's stdio servers inherit the shell env; do the same so `command` binaries resolve.
  const inherited: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const [k, v] of Object.entries(env ?? {})) {
    inherited[k] = expandEnv(v);
  }
  return inherited;
}

function stringifyContent(
  content: readonly Record<string, unknown>[] | undefined,
  isError?: boolean,
): string {
  if (!content || content.length === 0)
    return isError ? 'MCP tool failed with no output' : '(empty)';
  /** A block field as a string, or the fallback: every value on a content block is `unknown`. */
  const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
  const parts = content.map(block => {
    const resource = block.resource as undefined | { uri?: string; text?: string };
    switch (block.type) {
      case 'image':
        return `[image ${str(block.mimeType, 'application/octet-stream')} (${str(block.data).length} bytes)]`;
      case 'resource':
        return `[resource ${resource?.uri ?? ''}]\n${resource?.text ?? ''}`;
      case 'text':
        return str(block.text);
      default:
        return JSON.stringify(block);
    }
  });
  return parts.join('\n');
}

function readJsonFile(p: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}
