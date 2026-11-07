import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { daemonPidsForStore } from './db/daemon.ts';
import { TrackerRuntime } from './runtime.ts';
import { slow } from '../test-scale.ts';

// No `GUIDE_EMBEDDER`: this file runs the tracker in-process and never spawns `cli-main.ts`.

/**
 * The in-process command surface that replaced the subprocess bridge. Runs against the same
 * `GUIDE_ENGINE=mem` engine the upstream guide-cli suites use, so the assertions hold without
 * spawning a real daemon.
 */
describe('TrackerRuntime (in-process)', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-tracker-'));
  mkdirSync(join(root, '.guide'), { recursive: true });
  let runtime: TrackerRuntime;
  const prevEngine = process.env.GUIDE_ENGINE;

  beforeAll(() => {
    process.env.GUIDE_ENGINE = 'mem';
    runtime = new TrackerRuntime(root);
  });

  afterAll(async () => {
    await runtime.dispose();
    if (prevEngine === undefined) delete process.env.GUIDE_ENGINE;
    else process.env.GUIDE_ENGINE = prevEngine;
    rmSync(root, { recursive: true, force: true });
  });

  it('counts --json returns parseable engine counts on exit 0', async () => {
    const { code, stdout, stderr } = await runtime.call(['counts', '--json']);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout) as { open: number; unprocessed_messages: number };
    expect(parsed.open).toBe(0);
    expect(parsed.unprocessed_messages).toBe(0);
  });

  it('a step with an unknown JSON page is refused without throwing', async () => {
    const { code, stderr } = await runtime.call(['step', JSON.stringify({ page: 'help' })]);
    // `help` is not a page: the CLI answers with a refusal prompt (exit 1) rather than throwing.
    expect(code).toBe(1);
    expect(stderr).toBe('');
  });

  it('`step -` with an EMPTY stdin is refused, never routed to the default page', async () => {
    // 1gh5ars2faofk435fn6m: `cli-main.ts` pinned `CLI.stdin` to the test-only empty sink, so every
    // heredoc payload the standalone `dist/guide-cli.cjs` was sent arrived as '' and got ROUTED —
    // answering with the work page at exit 0 while the caller's write was silently gone. An empty
    // request must be a hard error, because to the caller a routed page is indistinguishable
    // from a successful write.
    const { code, stdout } = await runtime.call(['step', '-'], '');
    expect(code).toBe(1);
    expect(stdout).toContain('read EMPTY payload from stdin');
    expect(stdout).toContain('NOTHING WAS WRITTEN');
    expect(stdout).not.toContain('STEP {');
  });

  it('`step -` routes a payload that actually arrived on stdin', async () => {
    const { code, stdout } = await runtime.call(['step', '-'], '{"page":"totally-bogus-page-xyz"}');
    // Proof the payload was READ rather than swallowed: the router got far enough to name the page.
    expect(code).toBe(1);
    expect(stdout).toContain('totally-bogus-page-xyz');
  });

  it('the tracker enforces one request per invocation (non-mem) — but mem chains', async () => {
    // `GUIDE_ENGINE=mem` is the one engine allowed to chain requests; assert the door exists.
    const { code } = await runtime.call(['step', '{}', '{}']);
    expect(code).toBe(0);
  });

  it('captures page output under a console whose methods cannot be assigned (VS Code extension host)', async () => {
    // 4nj99sk78hukhjx8h1e5: the extension host redefines every console method as a
    // non-configurable accessor with a no-op setter, so capturing by `console.log = …` came back
    // empty for every in-process page. Recreate that console for the duration of the calls.
    const real = globalThis.console;
    const hostPrinted: unknown[][] = [];
    const locked = Object.create(real) as Console;
    for (const method of ['log', 'error', 'warn'] as const) {
      Object.defineProperty(locked, method, {
        get: () => (...args: unknown[]) => hostPrinted.push(args),
        set: () => undefined,
      });
    }
    globalThis.console = locked;
    try {
      const routed = await runtime.call(['step', '{}']);
      const refused = await runtime.call(['step', '-'], '{"page":"totally-bogus-page-xyz"}');
      expect(routed.code).toBe(0);
      expect(routed.stdout.trim()).not.toBe('');
      expect(refused.stdout).toContain('totally-bogus-page-xyz');
      expect(hostPrinted).toEqual([]);
    } finally {
      globalThis.console = real;
    }
  });

  it('boardCounts reads live lane + tallies off the same connection', async () => {
    const db = await runtime.connect();
    const board = await runtime.boardCounts(db);
    expect(board).not.toBeNull();
    expect(board.open).toBe(0);
    expect(board.questions).toBe(0);
    expect(typeof board.liveLane).toBe('object');
    await db.close();
  });

  /**
   * THE OVERNIGHT-SILENCE REGRESSION (measured 2026-09-17). The board and all three lanes are
   * driven by LIVE SELECTs taken on ONE cached client. That client used to be cached forever: when
   * the machine slept and the socket died, every surface kept the dead client, painted an empty
   * project and reported nothing, and only a window reload recovered. A replacement client is what
   * the watchers detect (they key their subscriptions on its identity), so `connect` has to hand
   * one back — and say so, because nobody else can see the swap.
   */
  describe('a connection that stopped working is replaced, not reused', () => {
    it('hands back a NEW client once the old one is gone, and reports the swap', async () => {
      const events: string[] = [];
      const off = runtime.observe(event => events.push(event));
      const first = await runtime.connect();
      expect(await runtime.connect()).toBe(first);

      await first.close(); // what a slept laptop leaves behind: a client that is no longer connected

      const second = await runtime.connect();
      expect(second).not.toBe(first);
      expect(second.status).toBe('connected');
      expect(events).toContain('reopened');
      off();
    });

    it('board tallies THROW on a dead connection rather than reading as an empty project', async () => {
      const db = await runtime.connect();
      await db.close();
      await expect(runtime.boardCounts(db)).rejects.toThrow();
    });
  });

  it('a connect under mem strands no surreal daemon on the temp store', async () => {
    // Asserts the PROCESS, not the handle: `dispose()` closing a client says nothing about a
    // child daemon, and a daemon left holding this temp root outlives the whole run (the
    // teardown deletes the directory under it, so it is not even recoverable).
    await runtime.dispose();
    await runtime.connect();
    await runtime.dispose();
    expect(await daemonPidsForStore(root)).toEqual([]);
    // 90s, not the default 30s: reading the process table is allowed to RETRY a `ps` that times
    // out under load (see `processListing`), so the worst case here is 30s of waiting for the one
    // answer that must never be guessed at.
  }, slow(90_000));
});

/**
 * THE BLANK BOARD THAT ONLY A FOLDER SWITCH CURED (user report, 2026-09-16; reproduced twice in
 * `.guide/harness.log` on 2026-09-19, both times 59 minutes after activation).
 *
 * A root session lasts an hour. When it lapses the socket stays up and the driver stays
 * `connected`, so NOTHING here fires: no `reconnecting`, no `disconnected`, no replacement. Every
 * read answers with empty sets and no error, every LIVE SELECT goes quiet, and the cached client
 * is handed out unchanged for the rest of the window — which is why pointing the board at another
 * `.guide` folder and back, the one path that threw the client away, was the only cure.
 *
 * So a blank read is checked rather than trusted, and a connection that fails the check is
 * replaced exactly as a dropped socket is.
 */
describe('a connection that lost its root session is replaced, not read again', () => {
  const prevEngine = process.env.GUIDE_ENGINE;
  /** One runtime PER CASE: the one-rebuild-per-client latch is state, and a shared runtime would
   *  let one case arm or disarm the next one's. */
  const made: { runtime: TrackerRuntime; root: string }[] = [];

  beforeAll(() => {
    process.env.GUIDE_ENGINE = 'mem';
  });

  afterAll(async () => {
    for (const { runtime, root } of made) {
      await runtime.dispose();
      rmSync(root, { recursive: true, force: true });
    }
    if (prevEngine === undefined) delete process.env.GUIDE_ENGINE;
    else process.env.GUIDE_ENGINE = prevEngine;
  });

  function newRuntime(): TrackerRuntime {
    const root = mkdtempSync(join(tmpdir(), 'harness-deauth-'));
    const runtime = new TrackerRuntime(root);
    made.push({ runtime, root });
    return runtime;
  }

  /**
   * Make THIS client answer `INFO FOR DB` the way an unauthenticated session does — by refusing.
   *
   * The real client is blinded in place rather than wrapped: `reviveIfDeauthenticated` remembers
   * the client it rebuilt BY IDENTITY, and the caller (`getBoardData`) hands it the very object
   * `connect()` returned, so a wrapper would quietly defeat the one-rebuild-per-client latch the
   * cases below are about.
   */
  function blind(db: Surreal): Surreal {
    Object.defineProperty(db, 'query', {
      configurable: true,
      value: () => Promise.reject(new Error('IAM error: Not enough permissions')),
    });
    return db;
  }

  it('leaves a healthy connection alone — an empty tracker that really is empty', async () => {
    const runtime = newRuntime();
    const db = await runtime.connect();
    expect(await runtime.reviveIfDeauthenticated(db)).toBeNull();
    expect(await runtime.connect()).toBe(db);
  });

  it('hands back a NEW client and reports the swap, so the LIVE SELECTs are re-taken', async () => {
    const runtime = newRuntime();
    const events: string[] = [];
    const off = runtime.observe(event => events.push(event));
    const stale = await runtime.connect();

    const fresh = await runtime.reviveIfDeauthenticated(blind(stale));

    expect(fresh).not.toBeNull();
    expect(fresh).not.toBe(stale);
    expect(fresh!.status).toBe('connected');
    // `reopened` is what `watchBoard` and the three lanes key on; without it the replacement
    // would be invisible and the board would stay as quiet as it was before.
    expect(events).toContain('reopened');
    off();
  });

  it('rebuilds a given client at most ONCE — the repaint it triggers must not loop', async () => {
    const runtime = newRuntime();
    // The rebuild emits `reopened`, which queues a repaint, which reads the board again. If that
    // read were blank and rebuilt again, every blank read would mint another client forever.
    expect(await runtime.reviveIfDeauthenticated(blind(await runtime.connect()))).not.toBeNull();
    const rebuilt = await runtime.connect();
    expect(await runtime.reviveIfDeauthenticated(blind(rebuilt))).toBeNull();
  });

  it('is armed again once a probe comes back healthy — an hour later is a new lapse', async () => {
    const runtime = newRuntime();
    expect(await runtime.reviveIfDeauthenticated(blind(await runtime.connect()))).not.toBeNull();
    const rebuilt = await runtime.connect();
    expect(await runtime.reviveIfDeauthenticated(rebuilt)).toBeNull(); // healthy: clears the latch
    expect(await runtime.reviveIfDeauthenticated(blind(rebuilt))).not.toBeNull();
  });
});
