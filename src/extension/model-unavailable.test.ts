import { beforeEach, describe, expect, it } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';
import { modelUnavailable, unavailableTaskNote } from './server-error.ts';
import {
  clearAllSessionLimits,
  LIMIT_WAIT_UNKNOWN_MS,
  noteSessionLimit,
  pickFor,
  sessionLimitLine,
} from './session-limit.ts';

/**
 * THE PROVIDER'S MODEL IS DOWN, NOT THE TASK — supervisor report 2026-10-26: validate runs on
 * 6s10rl725nwo3vt3lrmw died twice on `Upstream request failed: Model is unavailable.`
 * (opencode / nemotron-3-ultra-free). The harness read it as a server crash and re-ran the SAME
 * model, so the configured fallback never ran. The strings are opencode's own, from that run's
 * `.guide/harness.log`.
 */
const STDERR_LINE =
  'timestamp=2026-10-26T13:09:49.101Z level=ERROR run=788701d3 message=process error="Upstream request failed: Model is unavailable."';
const COLOURED = '\x1b[91m\x1b[1mError: \x1b[0mUpstream request failed: Model is unavailable.';
const ended = (line: string) => `exited with code 1; stderr ended with:\n${line}`;

const oc: Profile = { name: 'opencode', backend: 'opencode', models: ['nemotron-3-ultra-free', 'big-pickle'] };
const claude: Profile = { name: 'claude:work', backend: 'claude', models: ['claude-sonnet-5-5'] };
const primary: LaneStep = { profile: 'opencode', model: 'nemotron-3-ultra-free' };
const fallback: LaneStep = { profile: 'claude:work', model: 'claude-sonnet-5-5' };
const now = Date.parse('2026-10-26T13:09:50Z');

beforeEach(() => {
  clearAllSessionLimits();
});

describe('modelUnavailable', () => {
  it('reads the outage off the stderr log line and the coloured Error: line', () => {
    for (const line of [STDERR_LINE, COLOURED]) {
      const limit = modelUnavailable({ stdoutTail: '', ended: ended(line) });
      expect(limit?.kind).toBe('unavailable');
      expect(limit?.raw).toContain('Model is unavailable');
      expect(limit?.resetsAt).toBeUndefined();
    }
  });

  it('reads the JSON error event on stdout', () => {
    const event =
      '{"type":"error","error":{"name":"APIError","data":{"message":"Upstream request failed: Model is unavailable."}}}';
    expect(modelUnavailable({ stdoutTail: event })?.kind).toBe('unavailable');
  });

  it('is silent on a plain server crash, on prose quoting the words, and on empty output', () => {
    expect(
      modelUnavailable({ stdoutTail: '', ended: ended('Error: Unexpected server error') }),
    ).toBeUndefined();
    expect(
      modelUnavailable({ stdoutTail: 'the run died with "Model is unavailable" (nemotron)', ended: ended('boom') }),
    ).toBeUndefined();
    expect(modelUnavailable({ stdoutTail: '' })).toBeUndefined();
    expect(modelUnavailable({ stdoutTail: '', ended: '' })).toBeUndefined();
  });
});

describe('a model-unavailable run moves the lane to its fallback', () => {
  const hold = () => {
    const limit = modelUnavailable({ stdoutTail: '', ended: ended(STDERR_LINE) });
    if (!limit) throw new Error('outage not read');
    return noteSessionLimit({ profile: 'opencode', model: 'nemotron-3-ultra-free', limit, now });
  };

  it('runs the primary model before anything failed', () => {
    const choice = pickFor({ role: 'validate', steps: [primary, fallback], profiles: [oc, claude], now });
    expect(choice.assignment?.model).toBe('nemotron-3-ultra-free');
  });

  it('retries on the next step of the chain once the primary is unavailable', () => {
    hold();
    const choice = pickFor({ role: 'validate', steps: [primary, fallback], profiles: [oc, claude], now });
    expect(choice.assignment?.profile.name).toBe('claude:work');
    expect(choice.assignment?.model).toBe('claude-sonnet-5-5');
    expect(choice.fellBackFrom).toBe('opencode');
  });

  it('holds only that model, even on a backend whose caps span models', () => {
    const limit = modelUnavailable({ stdoutTail: '', ended: ended(STDERR_LINE) });
    if (!limit) throw new Error('outage not read');
    noteSessionLimit({ profile: 'opencode', model: 'nemotron-3-ultra-free', limit, capsSpanModels: true, now });
    const sameAccount: LaneStep = { profile: 'opencode', model: 'big-pickle' };
    const choice = pickFor({ role: 'validate', steps: [primary, sameAccount], profiles: [oc], now });
    expect(choice.assignment?.model).toBe('big-pickle');
  });

  it('asks the primary again after the unknown-reset wait, not days later', () => {
    expect(hold().until).toBe(now + LIMIT_WAIT_UNKNOWN_MS);
    const later = pickFor({
      role: 'validate',
      steps: [primary, fallback],
      profiles: [oc, claude],
      now: now + LIMIT_WAIT_UNKNOWN_MS + 1,
    });
    expect(later.assignment?.model).toBe('nemotron-3-ultra-free');
  });

  it('runs nothing when the chain has no other step, and says why', () => {
    hold();
    const choice = pickFor({ role: 'validate', steps: [primary], profiles: [oc], now });
    expect(choice.assignment).toBeUndefined();
    expect(choice.reason).toBeTruthy();
  });

  it('words the hold as an unavailable model, not as a spent budget', () => {
    const line = sessionLimitLine({ lane: 'validate', profile: 'opencode', model: 'nemotron-3-ultra-free', hold: hold() });
    expect(line).toContain('unavailable');
    expect(line).not.toContain('out of budget');
  });
});

describe('unavailableTaskNote', () => {
  it('names the lane, the model and that the task was not judged', () => {
    const note = unavailableTaskNote({ lane: 'validate', profile: 'opencode', model: 'nemotron-3-ultra-free' });
    expect(note).toContain('validate');
    expect(note).toContain('opencode (nemotron-3-ultra-free)');
    expect(note).toContain('Model is unavailable');
    expect(note).toMatch(/fallback|another step/i);
  });
});
