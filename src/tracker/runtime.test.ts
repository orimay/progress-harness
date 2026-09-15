import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrackerRuntime } from './runtime.ts';
import { daemonPidsForStore } from './db/daemon.ts';

/**
 * The in-process command surface that replaced the subprocess bridge. Runs against the same
 * `GUIDE_ENGINE=mem` engine the upstream guide-cli suites use, so the assertions hold without
 * spawning a real daemon.
 */
describe('TrackerRuntime (in-process)', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-tracker-'));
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

  it('the tracker enforces one request per invocation (non-mem) — but mem chains', async () => {
    // `GUIDE_ENGINE=mem` is the one engine allowed to chain requests; assert the door exists.
    const { code } = await runtime.call(['step', '{}', '{}']);
    expect(code).toBe(0);
  });

  it('boardCounts reads live lane + tallies off the same connection', async () => {
    const db = await runtime.connect();
    const board = await runtime.boardCounts(db);
    expect(board).not.toBeNull();
    expect(board!.open).toBe(0);
    expect(board!.questions).toBe(0);
    expect(typeof board!.liveLane).toBe('object');
    await db.close();
  });

  it('a connect under mem strands no surreal daemon on the temp store', async () => {
    // Asserts the PROCESS, not the handle: `dispose()` closing a client says nothing about a
    // child daemon, and a daemon left holding this temp root outlives the whole run (the
    // teardown deletes the directory under it, so it is not even recoverable).
    await runtime.dispose();
    await runtime.connect();
    await runtime.dispose();
    expect(daemonPidsForStore(root)).toEqual([]);
  });
});