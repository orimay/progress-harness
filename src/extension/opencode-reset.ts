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
 * gateway answers the capped request with it:
 *
 *     HTTP/2 429
 *     retry-after: 53240
 *     {"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded ..."}}
 *
 * WHY THE CLI SENDS THE PROBE, NOT THIS MODULE. MEASURED 2026-10-17 on `opencode/big-pickle`: a
 * request made from here — with the signed-in key, the CLI's key `public`, its `x-opencode-*`
 * headers and user agent — gets `403 FreeTierError` ("OpenCode's free tier can only be used from
 * within OpenCode"), never the 429, so every hold on a free model stayed at 15 minutes. The gateway
 * answers the 429 only to a request carrying OpenCode's own prompts. So the harness runs the CLI
 * itself with its gateway pointed at a local forwarder (`provider.<id>.options.baseURL`, opencode's
 * own config) and reads `retry-after` off the reply as it passes through.
 *
 * This is a REFINEMENT, never a gate: the cap is already recorded from the CLI's own sentence before
 * this runs, and every way this can fail — no CLI, no network, a 429 without the header, any other
 * status — leaves that hold exactly as it was. A cap that cannot be timed is still a cap.
 */

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { spawn } from '../shared/low-priority.ts';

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

/** `retry-after` in seconds, as a delta a hold can be dated from. Rejects anything that is not a
 *  plain count of seconds: the header also has an HTTP-date form, and a misread date would put the
 *  reset in 1970 — which reads as "already lifted" and spawns straight back into the wall. */
export function retryAfterMs(header: null | string | undefined): number | undefined {
  if (!header) return undefined;
  const seconds = /^\s*(\d{1,7})\s*$/.exec(header);
  return seconds ? Number(seconds[1]) * 1000 : undefined;
}

/** The CLI run that sends the probe, pointed at `baseURL`; `exited` when it ends on its own.
 *  Returns how to stop it. */
export type ProbeRun = (opts: {
  bin: string;
  model: string;
  provider: string;
  baseURL: string;
  exited(): void;
}) => { stop(): void };

/** `opencode run` with the provider's gateway swapped for the forwarder — config, not a flag, so
 *  the user's own config still applies. Its own session goes under the temp dir, out of projects. */
const runCli: ProbeRun = ({ bin, model, provider, baseURL, exited }) => {
  const child = spawn(bin, ['run', '--model', model, '--dir', tmpdir(), 'ok'], {
    env: {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { [provider]: { options: { baseURL } } } }),
    },
    stdio: 'ignore',
  });
  child.on('error', exited);
  child.on('exit', exited);
  return { stop: () => child.kill() };
};

/** The CLI's request body — always JSON text, so it goes on as a string. */
async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** The gateway's answer: when the cap lifts, or why it names no time. */
export type ProbeAnswer = { at: number } | { why: string };

/** `error.message` from the gateway's JSON error body, if it has one. */
function gatewayMessage(body: string): string {
  try {
    const message = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    return typeof message === 'string' ? message : '';
  } catch {
    return '';
  }
}

/**
 * Ask the gateway, through the CLI, when this model's cap lifts. Returns the epoch ms, the reason
 * a refusal named no time (MEASURED 2026-10-28: `nemotron-3-ultra-free` "Model is unavailable" is
 * a 400 with no header), or `undefined` when nothing came back.
 *
 * Sent only after a cap has already been read off the CLI, so the answer is a 429 in every case
 * this exists for; in the race where the cap lifted in between, the run is stopped at the first
 * reply and the hold is cleared by the run that follows anyway.
 */
export async function probeOpencodeReset(opts: {
  model: string;
  /** The opencode CLI; without it nothing can be asked. */
  bin?: string;
  now?: number;
  /** Injected in tests; the real ones are the platform `fetch` and `opencode run`. */
  fetchImpl?: typeof fetch;
  run?: ProbeRun;
  timeoutMs?: number;
}): Promise<ProbeAnswer | undefined> {
  const provider = providerOf(opts.model);
  const base = provider ? ZEN_BASE[provider] : undefined;
  const call = opts.fetchImpl ?? globalThis.fetch;
  if (!provider || !base || !opts.bin || !call) return undefined;
  const bin = opts.bin;
  return new Promise(resolve => {
    let settled = false;
    let cli: undefined | { stop(): void };
    const finish = (at: ProbeAnswer | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cli?.stop();
      server.close();
      server.closeAllConnections();
      resolve(at);
    };
    const timer = setTimeout(() => finish(undefined), opts.timeoutMs ?? 60_000);
    // The forwarder: every request the CLI makes goes on to the real gateway unchanged, and the
    // reply comes back to the CLI unchanged. The first reply settles the probe either way.
    const server = createServer((req, res) => {
      void (async () => {
        const headers = Object.fromEntries(
          Object.entries(req.headers).filter(
            (h): h is [string, string] => typeof h[1] === 'string' && h[0] !== 'host' && h[0] !== 'content-length',
          ),
        );
        const up = await call(`${base}${req.url ?? ''}`, {
          method: req.method,
          headers,
          body: req.method === 'GET' ? undefined : await bodyOf(req),
        });
        // Any refusal may carry the header, not only a 429: an unavailable model answers 400.
        const refused = up.status >= 400;
        const after = refused ? retryAfterMs(up.headers.get('retry-after')) : undefined;
        const said = refused && after === undefined ? gatewayMessage(await up.text().catch(() => '')) : '';
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
        res.end();
        void up.body?.cancel().catch(() => {});
        if (after !== undefined) finish({ at: (opts.now ?? Date.now()) + after });
        else if (refused)
          finish({
            why: `opencode's gateway answered HTTP ${up.status}${said ? ` “${said}”` : ''} with no retry-after, so it names no reset time`,
          });
        else finish(undefined);
      })().catch(() => {
        res.writeHead(502).end();
        finish(undefined);
      });
    });
    server.on('error', () => finish(undefined));
    server.listen(0, '127.0.0.1', () => {
      if (settled) return;
      const { port } = server.address() as AddressInfo;
      cli = (opts.run ?? runCli)({
        bin,
        model: opts.model,
        provider,
        baseURL: `http://127.0.0.1:${port}`,
        exited: () => finish(undefined),
      });
    });
  });
}
