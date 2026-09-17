/**
 * Universal-plugin capability layer. Harness-agnostic: declares WHAT each runtime can do for
 * the guide loop (spawn worker subagents, observe their completion, let them ask the user).
 * The universal plugin consults these profiles to pick its mode: DELEGATE guide work to a
 * worker subagent when the runtime can, otherwise deal DIRECTLY with the LLM inline (the
 * original behaviour). Each harness wires its own profile at startup.
 */

export type RuntimeId = 'claude' | 'opencode' | 'unknown' | 'vscode';

export interface Capability {
  runtime: RuntimeId;
  /** Can this runtime spawn worker subagents to do guide work? */
  subagents: boolean;
  /** Does this runtime fire a completion event for subagent turns (Stop for the child)? */
  subagentEvents: boolean;
  /** Can a worker subagent ask the user questions directly? */
  subagentAsks: boolean;
}

export const CLAUDE_CAPABILITY: Capability = {
  runtime: 'claude',
  subagents: true,
  subagentEvents: true,
  subagentAsks: false,
};

export const OPENCODE_CAPABILITY: Capability = {
  runtime: 'opencode',
  subagents: true,
  subagentEvents: true,
  subagentAsks: false,
};

/**
 * The VSCode harness runtime: it spawns worker agents (its own in-process LLM turn-loops) and
 * observes their completion, but workers never ask the user directly — they park decisions.
 * Structurally equivalent to the OpenCode profile, so `chooseWorkMode` delegates to workers the
 * same way.
 */
export const VSCODE_CAPABILITY: Capability = {
  runtime: 'vscode',
  subagents: true,
  subagentEvents: true,
  subagentAsks: false,
};

export const UNKNOWN_CAPABILITY: Capability = {
  runtime: 'unknown',
  subagents: false,
  subagentEvents: false,
  subagentAsks: false,
};

export function detectCapability(runtimeId: string | undefined): Capability {
  switch (runtimeId) {
    case 'claude':
      return CLAUDE_CAPABILITY;
    case 'opencode':
      return OPENCODE_CAPABILITY;
    case 'vscode':
      return VSCODE_CAPABILITY;
    default:
      return UNKNOWN_CAPABILITY;
  }
}

export function canDealWithSubagents(
  capability: Capability,
  opts?: { enabled?: boolean },
): boolean {
  if (opts?.enabled === false) return false;
  return capability.subagents && capability.subagentEvents;
}
