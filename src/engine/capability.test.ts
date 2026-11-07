import { describe, expect, it } from 'vitest';
import {
  canDealWithSubagents,
  CLAUDE_CAPABILITY,
  detectCapability,
  OPENCODE_CAPABILITY,
  UNKNOWN_CAPABILITY,
} from './capability.ts';
import { useTestTimeout } from './test-timeout.ts';

// bun reads no config that carries a timeout — `vite.config.ts` is the test runner's and this suite is
// not run by the test runner — so the file sets its own. See shared/test-timeout.ts.
useTestTimeout();

describe('detectCapability', () => {
  it('recognises the Claude Code runtime', () => {
    expect(detectCapability('claude')).toBe(CLAUDE_CAPABILITY);
  });

  it('recognises the OpenCode runtime', () => {
    expect(detectCapability('opencode')).toBe(OPENCODE_CAPABILITY);
  });

  it('falls back to the unknown (inline-only) profile for anything else', () => {
    expect(detectCapability(undefined)).toBe(UNKNOWN_CAPABILITY);
    expect(detectCapability('some-other-runtime')).toBe(UNKNOWN_CAPABILITY);
  });
});

describe('canDealWithSubagents', () => {
  it('is true for Claude and OpenCode: both spawn workers and observe their completion', () => {
    expect(canDealWithSubagents(CLAUDE_CAPABILITY)).toBe(true);
    expect(canDealWithSubagents(OPENCODE_CAPABILITY)).toBe(true);
  });

  it('is false for an unknown runtime — the plugin deals directly with the LLM there', () => {
    expect(canDealWithSubagents(UNKNOWN_CAPABILITY)).toBe(false);
  });

  it('is false for a runtime that can spawn workers but cannot observe their completion', () => {
    expect(
      canDealWithSubagents({
        runtime: 'claude',
        subagents: true,
        subagentEvents: false,
        subagentAsks: false,
      }),
    ).toBe(false);
  });

  it('honours an explicit disable override', () => {
    expect(canDealWithSubagents(CLAUDE_CAPABILITY, { enabled: false })).toBe(false);
  });

  it('remembers that workers cannot ask the user directly', () => {
    expect(CLAUDE_CAPABILITY.subagentAsks).toBe(false);
    expect(OPENCODE_CAPABILITY.subagentAsks).toBe(false);
    expect(UNKNOWN_CAPABILITY.subagents).toBe(false);
  });
});
