import { beforeEach, describe, expect, it } from 'vitest';
import { modelUnavailable } from './server-error.ts';
import {
  clearAllSessionLimits,
  detectSessionLimit,
  LIMIT_WAIT_UNKNOWN_MS,
  noteSessionLimit,
  RESET_MARGIN_MS,
  sessionLimitAdvice,
} from './session-limit.ts';

const now = Date.UTC(2026, 9, 28, 12, 0, 0);
const wait = (text: string) => detectSessionLimit(text, now)?.resetsAt;

describe('each provider names its reset its own way', () => {
  it('Anthropic API: retry-after header, seconds', () => {
    expect(wait('429 rate_limit_error headers: {"retry-after":"42"}')).toBe(now + 42_000);
    expect(wait('rate_limit_error retry-after: 42')).toBe(now + 42_000);
  });

  it('Anthropic API: anthropic-ratelimit-*-reset RFC 3339 instant', () => {
    expect(wait('rate_limit_error anthropic-ratelimit-tokens-reset: 2026-10-28T12:30:00Z')).toBe(
      now + 30 * 60_000,
    );
  });

  it('OpenAI: "Please try again in 6m0s" and "in 1.5s"', () => {
    expect(wait('Rate limit reached for gpt-5 ... Please try again in 6m0s. Visit')).toBe(now + 360_000);
    expect(wait('Rate limit reached for gpt-5. Please try again in 1.5s.')).toBe(now + 1500);
    expect(wait('Rate limit reached. Please try again in 250ms.')).toBe(now + 250);
  });

  it('OpenAI: x-ratelimit-reset-requests duration header', () => {
    expect(wait('429 Too Many Requests x-ratelimit-reset-requests: 1m30s')).toBe(now + 90_000);
  });

  it('Codex CLI: "try again in 2 hours 5 minutes" / "in 1 day 3 hours"', () => {
    expect(wait("You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.")).toBe(
      now + 2 * 3_600_000 + 5 * 60_000,
    );
    expect(wait("You've hit your usage limit. Try again in 1 day 3 hours.")).toBe(now + 27 * 3_600_000);
  });

  it('opencode: "retrying in 7206s" from the gateway retry-after, and retry-after-ms', () => {
    expect(wait('level=ERROR Rate limit exceeded, retrying in 7206s')).toBe(now + 7_206_000);
    expect(wait('Rate limit exceeded retry-after-ms: 1500')).toBe(now + 1500);
  });

  it('Gemini: retryDelay in RetryInfo and "Please retry in 37.5s"', () => {
    expect(wait('429 Too Many Requests {"@type":"...RetryInfo","retryDelay":"37s"}')).toBe(now + 37_000);
    expect(wait('rate limit exceeded. Please retry in 37.5s.')).toBe(now + 37_500);
  });

  it('OpenRouter: X-RateLimit-Reset epoch milliseconds', () => {
    expect(wait('429 Too Many Requests X-RateLimit-Reset: 1761654700000')).toBe(1761654700000);
  });

  it('a provider "model unavailable" error that names a retry-after is held to it', () => {
    const limit = modelUnavailable({
      stdoutTail: 'Error: Upstream request failed: Model is unavailable. retry-after: 120',
    });
    expect(limit?.kind).toBe('unavailable');
    expect(limit?.resetsAt).toBeGreaterThanOrEqual(Date.now() + 119_000);
  });

  it('nothing to read: no reset', () => {
    expect(wait('Rate limit exceeded')).toBeUndefined();
    expect(wait('rate_limit_error retry-after: soon')).toBeUndefined();
  });
});

describe('the notice tells a stated reset from the 15m guess', () => {
  const now = Date.now();
  beforeEach(() => clearAllSessionLimits());

  it('a stated reset is shown as that time, with no guess', () => {
    const limit = detectSessionLimit('Rate limit exceeded, retrying in 7206s', now)!;
    const hold = noteSessionLimit({ profile: 'OC', model: 'm', limit, now });
    expect(hold.until).toBe(now + 7_206_000 + RESET_MARGIN_MS);
    const text = sessionLimitAdvice(hold);
    expect(text).toContain('(in 2h');
    expect(text).not.toMatch(/guess/);
  });

  it('no stated reset: 15m, marked as a guess', () => {
    const hold = noteSessionLimit({
      profile: 'OC',
      model: 'm',
      limit: { kind: 'unavailable', raw: 'Model is unavailable.' },
      now,
    });
    expect(hold.until).toBe(now + LIMIT_WAIT_UNKNOWN_MS);
    expect(sessionLimitAdvice(hold)).toContain('The provider named no reset time, so 15m is a guess');
  });
});
