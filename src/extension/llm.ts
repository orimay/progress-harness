/**
 * Direct-LLM agent driver. The harness owns the models layer: it calls the Anthropic Messages API
 * (or any OpenAI-compatible endpoint) directly to run worker agents, instead of delegating to a
 * Claude Code / OpenCode subagent harness.
 *
 * Each worker agent is a turn-loop: the harness feeds the brief + the running transcript to the
 * model, the model returns tool calls (the `guide-cli step` / `watch` / file tools), the harness
 * executes them and appends the results, then re-calls. The gate (shared engine) runs between
 * turns and decides whether the agent keeps working or returns.
 *
 * Config comes from VS Code configuration (`progressHarness.*`) or env fallbacks, so no key is
 * committed. See `activate()` for wiring.
 */

export interface ChatMessage {
  role: 'assistant' | 'user';
  content: string;
}

export interface LlmConfig {
  /** Anthropic API key. */
  apiKey: string;
  /** e.g. `claude-sonnet-4-5`, surfaced for the dashboard dev field. */
  model: string;
  /** Anthropic Messages API template. Defaults to the Anthropic endpoint. */
  baseUrl?: string;
  /** Native tool-call support off/on. The harness prefers tool calls but can degrade to text. */
  maxTokens?: number;
}

/** A tool call the model wants executed: `guide`-cli subcommand, `bash`, or an MCP server tool. */
export interface ToolCall {
  /**
   * `guide` / `bash` for the built-ins, otherwise a namespaced MCP tool (`<server>__<tool>`).
   */
  name: string;
  input: Record<string, unknown>;
}

/** A tool certificate handed to the model alongside `guide` (MCP server tools, etc.). */
export interface ExtraTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LlmTurn {
  text: string;
  calls: ToolCall[];
  stopReason: 'end_turn' | 'max_tokens' | 'tool_use';
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * One non-streaming completion against the Anthropic Messages API. Kept deliberately small — no
 * SDK, just `fetch` — so the harness has zero network deps beyond Node's built-ins and the only
 * moving parts are the request shape and the tool proto. Returns the assistant's text + tool calls.
 */
export async function complete(
  cfg: LlmConfig,
  messages: ChatMessage[],
  extraTools?: ExtraTool[],
): Promise<LlmTurn> {
  const base = cfg.baseUrl ?? 'https://api.anthropic.com/v1';
  const url = `${base}/messages`;
  const body: Record<string, unknown> = {
    model: cfg.model,
    max_tokens: cfg.maxTokens ?? 4096,
    messages,
    system:
      'You are a progress-guide worker. Follow the standing brief exactly: do the ONE unit of ' +
      'work you were given, send "role" on every step call, and return when done or blocked. ' +
      'Use the `guide` tool to call guide-cli (step/watch/counts). Read the page it returns and ' +
      'act on it. Never ask the user directly — park decisions. MCP tools (if any) are prefixed ' +
      'with their server name + "__".',
    tools: [
      {
        name: 'guide',
        description:
          'Call the progress tracker CLI. args like ["step", \'{"page":"start","task":"<id>"}\'].',
        input_schema: {
          type: 'object',
          properties: {
            args: {
              type: 'array',
              items: { type: 'string' },
              description: 'Subcommand + JSON payload arguments for guide-cli.',
            },
          },
          required: ['args'],
        },
      },
      ...(extraTools ?? []).map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema ?? { type: 'object' },
      })),
    ],
  };

  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new LlmError(
      `llm request failed: ${err instanceof Error ? err.message : String(err)}`,
      0,
    );
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new LlmError(`llm HTTP ${resp.status}: ${text.slice(0, 300)}`, resp.status);
  }

  const data = (await resp.json()) as {
    stop_reason: string;
    content: (
      | { type: 'text'; text: string }
      | {
          type: 'tool_use';
          id: string;
          name: string;
          input: Record<string, unknown>;
        }
    )[];
  };

  const text = data.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map(c => c.text)
    .join('\n');
  const calls: ToolCall[] = data.content
    .filter(
      (c): c is { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> } =>
        c.type === 'tool_use',
    )
    .map(c => ({ name: c.name, input: c.input ?? {} }));

  return {
    text,
    calls,
    stopReason:
      data.stop_reason === 'tool_use'
        ? 'tool_use'
        : data.stop_reason === 'max_tokens'
          ? 'max_tokens'
          : 'end_turn',
  };
}
