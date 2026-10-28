import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type ProbeRun,
  probeOpencodeReset,
  providerOf,
  retryAfterMs,
  ZEN_BASE,
} from './opencode-reset.ts';
import { modelUnavailable } from './server-error.ts';
import { LIMIT_WAIT_UNKNOWN_MS, limitWaitMs, RESET_MARGIN_MS } from './session-limit.ts';

/**
 * MEASURED 2026-10-17 against the live gateway, which is where every expectation below comes from.
 * `opencode run -m opencode/big-pickle`, routed through a logging forwarder, got on every call:
 *
 *     HTTP/2 429
 *     retry-after: 53240
 *     {"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}}
 *
 * The same request sent from outside OpenCode got `403 FreeTierError` and no header, which is why
 * the CLI sends the probe. Through `opencode run --print-logs` the cap is one line with no number in
 * it at all. So the point of these tests is the header, and that a missing, odd or unreachable
 * header costs the caller nothing.
 */

const BIG_PICKLE_429 = new Response(
  '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}}',
  { status: 429, headers: { 'retry-after': '53240', 'content-type': 'application/json' } },
);
const FREE_TIER_403 = new Response(
  '{"type":"error","error":{"type":"FreeTierError","message":"OpenCode\'s free tier can only be used from within OpenCode."}}',
  { status: 403, headers: { 'content-type': 'application/json' } },
);

describe('which gateway to ask', () => {
  it('splits the provider off the model id', () => {
    expect(providerOf('opencode/big-pickle')).toBe('opencode');
    expect(providerOf('opencode-go/glm-5.3')).toBe('opencode-go');
    expect(providerOf('claude-opus-5')).toBeUndefined();
  });

  it('knows the two Zen bases and nothing else', () => {
    expect(ZEN_BASE.opencode).toBe('https://opencode.ai/zen/v1');
    expect(ZEN_BASE['opencode-go']).toBe('https://opencode.ai/zen/go/v1');
  });
});

describe('reading retry-after', () => {
  it('takes a plain count of seconds', () => {
    expect(retryAfterMs('6936')).toBe(6_936_000);
    expect(retryAfterMs(' 60 ')).toBe(60_000);
  });

  /** The header's other legal form is an HTTP date. Read as a number it would be NaN or a stray
   *  integer, and a reset in the past reads as "already lifted" — straight back into the wall. */
  it('refuses anything that is not seconds', () => {
    expect(retryAfterMs('Wed, 24 Sep 2026 22:04:24 GMT')).toBeUndefined();
    expect(retryAfterMs('')).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs('12.5')).toBeUndefined();
  });
});

describe('probing through the CLI', () => {
  const now = 1_700_000_000_000;

  /** A stand-in for `opencode run`: posts what the CLI posts to the forwarder it was pointed at. */
  const cli =
    (seen: { baseURL?: string; provider?: string; stopped?: boolean }): ProbeRun =>
    ({ baseURL, provider }) => {
      seen.baseURL = baseURL;
      seen.provider = provider;
      void fetch(`${baseURL}/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer public', 'x-opencode-client': 'cli' },
        body: '{"model":"big-pickle","stream":true}',
      }).catch(() => {});
      return { stop: () => (seen.stopped = true) };
    };

  it('dates the reset from the reproduced BigPickle 429, forwarding the CLI request unchanged', async () => {
    const seen: { baseURL?: string; provider?: string; stopped?: boolean } = {};
    let sent: { url: string; auth: string | null; body: string } | undefined;
    const answer = await probeOpencodeReset({
      model: 'opencode/big-pickle',
      bin: '/usr/bin/opencode',
      now,
      run: cli(seen),
      fetchImpl: (async (url: string, init: RequestInit) => {
        sent = {
          url: String(url),
          auth: new Headers(init.headers).get('authorization'),
          body: String(init.body),
        };
        return BIG_PICKLE_429.clone();
      }) as unknown as typeof fetch,
    });
    expect(answer).toEqual({ at: now + 53_240_000 });
    expect(seen.provider).toBe('opencode');
    expect(seen.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(seen.stopped).toBe(true);
    expect(sent).toEqual({
      url: 'https://opencode.ai/zen/v1/chat/completions',
      auth: 'Bearer public',
      body: '{"model":"big-pickle","stream":true}',
    });
  });

  it('says why for the 403 a request from outside OpenCode gets', async () => {
    const answer = await probeOpencodeReset({
      model: 'opencode/big-pickle',
      bin: '/usr/bin/opencode',
      now,
      run: cli({}),
      fetchImpl: (async () => FREE_TIER_403.clone()) as unknown as typeof fetch,
    });
    expect(answer).toEqual({
      why: "opencode's gateway answered HTTP 403 “OpenCode's free tier can only be used from within OpenCode.” with no retry-after, so it names no reset time",
    });
  });

  it('says why for a 429 that carries no header', async () => {
    const answer = await probeOpencodeReset({
      model: 'opencode/big-pickle',
      bin: '/usr/bin/opencode',
      now,
      run: cli({}),
      fetchImpl: (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
    });
    expect(answer).toEqual({
      why: "opencode's gateway answered HTTP 429 with no retry-after, so it names no reset time",
    });
  });

  /**
   * MEASURED 2026-10-28: `opencode/nemotron-3-ultra-free` through the forwarder got
   *
   *     HTTP 400
   *     {"error":{"type":"server_error","message":"Upstream request failed: Model is unavailable."}}
   *
   * and no header, while the CLI printed only "Model is unavailable" — a cap with no instant.
   */
  const NEMOTRON_400 = '{"error":{"type":"server_error","message":"Upstream request failed: Model is unavailable."}}';
  const nemotronCap = modelUnavailable({ stdoutTail: 'Error: Upstream request failed: Model is unavailable.' }, now);

  it('dates an unavailable nemotron cap from the gateway retry-after, whatever the status', async () => {
    expect(nemotronCap?.resetsAt).toBeUndefined();
    const answer = await probeOpencodeReset({
      model: 'opencode/nemotron-3-ultra-free',
      bin: '/usr/bin/opencode',
      now,
      run: cli({}),
      fetchImpl: (async () =>
        new Response(NEMOTRON_400, { status: 400, headers: { 'retry-after': '7206' } })) as unknown as typeof fetch,
    });
    expect(answer).toEqual({ at: now + 7_206_000 });
    const at = (answer as { at: number }).at;
    expect(limitWaitMs({ ...nemotronCap!, resetsAt: at }, now)).toBe(7_206_000 + RESET_MARGIN_MS);
    expect(limitWaitMs(nemotronCap!, now)).toBe(LIMIT_WAIT_UNKNOWN_MS);
  });

  it('says why an unavailable nemotron cap has no reset, quoting the gateway', async () => {
    const answer = await probeOpencodeReset({
      model: 'opencode/nemotron-3-ultra-free',
      bin: '/usr/bin/opencode',
      now,
      run: cli({}),
      fetchImpl: (async () => new Response(NEMOTRON_400, { status: 400 })) as unknown as typeof fetch,
    });
    expect(answer).toEqual({
      why: "opencode's gateway answered HTTP 400 “Upstream request failed: Model is unavailable.” with no retry-after, so it names no reset time",
    });
  });

  it('says nothing about a reply that is not a refusal', async () => {
    const answer = await probeOpencodeReset({
      model: 'opencode/nemotron-3-ultra-free',
      bin: '/usr/bin/opencode',
      now,
      run: cli({}),
      fetchImpl: (async () => new Response('{}', { status: 200, headers: { 'retry-after': '60' } })) as unknown as typeof fetch,
    });
    expect(answer).toBeUndefined();
  });

  /** Every failure is silent: the cap is already held on the CLI's own word, and a probe that
   *  throws must not unsettle it. */
  it('says nothing when the gateway cannot be reached at all', async () => {
    const answer = await probeOpencodeReset({
      model: 'opencode/big-pickle',
      bin: '/usr/bin/opencode',
      now,
      run: cli({}),
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
    });
    expect(answer).toBeUndefined();
  });

  it('settles at once when the CLI exits without asking', async () => {
    const answer = await probeOpencodeReset({
      model: 'opencode/big-pickle',
      bin: '/usr/bin/opencode',
      now,
      timeoutMs: 60_000,
      run: ({ exited }) => {
        setTimeout(exited, 0);
        return { stop: () => {} };
      },
      fetchImpl: (async () => BIG_PICKLE_429.clone()) as unknown as typeof fetch,
    });
    expect(answer).toBeUndefined();
  });

  it('does not run anything for a provider it has no gateway for, or without the CLI', async () => {
    let ran = 0;
    const run: ProbeRun = () => {
      ran += 1;
      return { stop: () => {} };
    };
    expect(await probeOpencodeReset({ model: 'claude-opus-5', bin: '/usr/bin/opencode', run })).toBeUndefined();
    expect(await probeOpencodeReset({ model: 'opencode/big-pickle', run })).toBeUndefined();
    expect(ran).toBe(0);
  });
});

/**
 * THE WIRING, walked on the source: the host module cannot be imported without `vscode` (same
 * approach as `supervisor-wiring.test.ts`). What matters is WHEN the probe runs — after the hold,
 * never as a condition of taking one — and that a claude cap, which states its own reset, is never
 * overwritten by a header.
 */
describe('where the probe is called from', () => {
  const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');

  it('refines a hold that is already taken', () => {
    expect(host).toContain('void timeCap(opts.assignment, opts.limit);');
    expect(host.indexOf('const hold = noteSessionLimit({ profile')).toBeLessThan(
      host.indexOf('void timeCap('),
    );
  });

  it('asks only a backend that has a reset probe, with its CLI, and only when the CLI named no reset', () => {
    expect(host).toContain('const bin = findBin(backend);');
    expect(host).toContain('bin ? await backend.capReset?.(assignment.model, bin) : undefined');
    expect(host).toContain('if (limit.resetsAt !== undefined) return;');
  });

  it('never resurrects a hold that has since gone', () => {
    expect(host).toContain('if (!limitHold(profile, assignment.model)) return;');
  });
});
