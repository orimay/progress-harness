import { beforeEach, describe, expect, it } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';
import {
  clearAllSessionLimits,
  LIMIT_WAIT_UNKNOWN_MS,
  limitHold,
  limitInStdout,
  noteSessionLimit,
  pickFor,
} from './session-limit.ts';

/** MEASURED 2026-11-06 22:00: claude:personal's whole stdout on every run, exit 1. */
const BILLING =
  "Claude Code can't use your Claude subscription, usually because a payment is past due. Update your payment details at claude.ai/settings/billing";

const claude = (name: string, models: string[]): Profile => ({ name, backend: 'claude', models });

beforeEach(() => clearAllSessionLimits());

describe('an account-level failure holds the profile', () => {
  const now = 1_700_000_000_000;
  const personal = claude('claude:personal', ['claude-opus-5']);
  const work = claude('claude:work', ['claude-sonnet-5']);
  const steps: LaneStep[] = [
    { profile: 'claude:personal', model: 'claude-opus-5' },
    { profile: 'claude:work', model: 'claude-sonnet-5' },
  ];

  it('reads the billing line off a failed run as an account hold, quoting the CLI', () => {
    const limit = limitInStdout(BILLING, { backend: 'claude', code: 1 }, now);
    expect(limit?.kind).toBe('account');
    expect(limit?.raw).toContain("can't use your Claude subscription");
  });

  it('falls back to the next profile, holds every model, and re-probes after the unknown wait', () => {
    const limit = limitInStdout(BILLING, { backend: 'claude', code: 1 }, now)!;
    noteSessionLimit({ profile: 'claude:personal', model: 'claude-opus-5', limit, capsSpanModels: true, now });
    expect(limitHold('claude:personal', 'claude-haiku-5', now)?.limit.raw).toContain('payment is past due');
    const choice = pickFor({ role: 'task', steps, profiles: [personal, work], disabledProfiles: [], now });
    expect(choice.assignment?.profile.name).toBe('claude:work');
    expect(limitHold('claude:personal', 'claude-opus-5', now + LIMIT_WAIT_UNKNOWN_MS + 1)).toBeUndefined();
  });

  it('does not fire on a clean multi-line answer that quotes it, nor on an opencode run', () => {
    expect(limitInStdout(`done.\nquoted: ${BILLING}`, { backend: 'claude', code: 0 }, now)).toBeUndefined();
    expect(limitInStdout(`log: ${BILLING}`, { backend: 'claude', code: 1 }, now)).toBeUndefined();
    expect(limitInStdout(BILLING, { backend: 'opencode', code: 1 }, now)).toBeUndefined();
  });
});
