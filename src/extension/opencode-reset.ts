/**
 * WHEN OPENCODE'S CAP LIFTS — the number its own CLI throws away.
 *
 * MEASURED 2026-09-24. `opencode run --print-logs` against a capped model prints one line —
 * `AI_APICallError: Rate limit exceeded. Please try again later.` — and nothing else: no clock, no
 * reset, no retry-after. So `detectSessionLimit` reads a real cap with no instant in it, the hold
 * falls back to `LIMIT_WAIT_UNKNOWN_MS` (re-ask every 15 minutes) and the board can only say "no
 * reset time was given". The user had the number on screen the whole time, from opencode's own TUI:
 * "Free usage exceeded, subscribe to Go — retrying in 7206s".
 *
 * That number is NOT in the CLI's output and not in its session export: it comes off the wire. The
 * gateway answers the capped request with it, measured the same evening:
 *
 *     HTTP/2 429
 *     retry-after: 6936
 *     {"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded ..."}}
 *
 * So the harness asks the gateway the one question the CLI does not pass on. This is a REFINEMENT,
 * never a gate: the cap is already recorded from the CLI's own sentence before this runs, and every
 * way this can fail — no key, no network, a 429 without the header, any other status — leaves that
 * hold exactly as it was. A cap that cannot be timed is still a cap.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * The two Zen gateways, from `https://models.opencode.ai/api.json` (fields `opencode.api` and
 * `opencode-go.api`). Written down rather than fetched: this runs while an account is already
 * capped, and a lookup that needs the network to find out how long the network is unavailable adds
 * a second way to learn nothing. An unknown provider simply is not probed.
 */
export const ZEN_BASE: Record<string, string> = {
  opencode: 'https://opencode.ai/zen/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
};

/** opencode model ids are `provider/model` (`opencode/big-pickle`, `opencode-go/glm-5.3`). */
export function providerOf(model: string): string | undefined {
  const slash = model.indexOf('/');
  return slash > 0 ? model.slice(0, slash) : undefined;
}

/** The API key opencode signed in with, from its own auth store — the same file the CLI reads, so
 *  nothing new has to be configured and nothing is stored twice. Exact provider first; failing
 *  that, the one key there is, because `opencode-go`'s key is what the measured 429 came back to. */
export function opencodeKey(provider: string, home = homedir()): string | undefined {
  const fromEnv = process.env.OPENCODE_API_KEY;
  if (fromEnv) return fromEnv;
  try {
    const raw = readFileSync(join(home, '.local', 'share', 'opencode', 'auth.json'), 'utf8');
    const auth = JSON.parse(raw) as Record<string, { type?: string; key?: string }>;
    const keys = Object.entries(auth).filter(([, v]) => typeof v?.key === 'string');
    const exact = keys.find(([name]) => name === provider);
    return (exact ?? keys[0])?.[1]?.key;
  } catch {
    return undefined;
  }
}

/** `retry-after` in seconds, as a delta a hold can be dated from. Rejects anything that is not a
 *  plain count of seconds: the header also has an HTTP-date form, and a misread date would put the
 *  reset in 1970 — which reads as "already lifted" and spawns straight back into the wall. */
export function retryAfterMs(header: null | string | undefined): number | undefined {
  if (!header) return undefined;
  const seconds = /^\s*(\d{1,7})\s*$/.exec(header);
  return seconds ? Number(seconds[1]) * 1000 : undefined;
}

/**
 * Ask the gateway when this model's cap lifts. Returns the epoch ms, or `undefined` when it will
 * not say.
 *
 * The request is the cheapest completion the API accepts, because `retry-after` rides the 429 for
 * a REQUEST — there is no endpoint that just reports a budget. It is sent only after a cap has
 * already been read off the CLI, so the answer is a 429 in every case this exists for; in the race
 * where the cap lifted in between, the cost is one token and the hold is cleared by the run that
 * follows anyway.
 */
export async function probeOpencodeReset(opts: {
  model: string;
  now?: number;
  /** Injected in tests; the real one is the platform `fetch`. */
  fetchImpl?: typeof fetch;
  home?: string;
  timeoutMs?: number;
}): Promise<number | undefined> {
  const provider = providerOf(opts.model);
  const base = provider ? ZEN_BASE[provider] : undefined;
  if (!provider || !base) return undefined;
  const key = opencodeKey(provider, opts.home);
  if (!key) return undefined;
  const call = opts.fetchImpl ?? globalThis.fetch;
  if (!call) return undefined;
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), opts.timeoutMs ?? 10_000);
  try {
    const res = await call(`${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: opts.model.slice(provider.length + 1),
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ok' }],
      }),
      signal: control.signal,
    });
    const after = retryAfterMs(res.headers.get('retry-after'));
    return after === undefined ? undefined : (opts.now ?? Date.now()) + after;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
