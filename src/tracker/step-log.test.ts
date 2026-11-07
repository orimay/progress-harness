// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { readStepLog } from '../extension/agent-runtime.ts';
import { withStepLog } from './step-log.ts';
import { slow } from '../test-scale.ts';

/**
 * The harness reads this file to know a worker is alive. MEASURED 2026-09-17: the tee lived in a
 * `guide` shim on PATH, a worker called the CLI directly for an hour, and the harness judged the
 * silence — so the tee now lives here, where every invocation goes through it.
 */
const logPath = () => join(mkdtempSync(join(tmpdir(), 'step-log-')), 'steps.log');
const original = process.env.GUIDE_STEP_LOG;
// A shell that exported `GUIDE_ENGINE=mem` would silence every tee below.
const originalEngine = process.env.GUIDE_ENGINE;
delete process.env.GUIDE_ENGINE;

afterEach(() => {
  if (original === undefined) delete process.env.GUIDE_STEP_LOG;
  else process.env.GUIDE_STEP_LOG = original;
});

afterAll(() => {
  if (originalEngine !== undefined) process.env.GUIDE_ENGINE = originalEngine;
});

describe('teeing a step call to the harness step log', () => {
  it('writes the request, the output and the terminator the harness parses', async () => {
    const log = logPath();
    process.env.GUIDE_STEP_LOG = log;
    const payload = '{"page":"progress","task":"abc123"}';
    await withStepLog(payload, async () => {
      process.stdout.write('logged progress\n');
      return 0;
    });
    const raw = readFileSync(log, 'utf8');
    expect(raw).toContain(`# req ${Buffer.from(payload, 'utf8').toString('base64')}`);
    expect(raw).toContain('logged progress');
    expect(raw.trimEnd().endsWith('--end--')).toBe(true);
  });

  it('has the request on disk before the page runs, so a call killed mid-flight still names its page', async () => {
    // MEASURED 2026-09-26 on task:94qwi772pi7eo743nfxa: the lane signalled the worker while its
    // `complete` was still finishing (exit 137) and a block written only in `finally` never landed.
    const log = logPath();
    process.env.GUIDE_STEP_LOG = log;
    const payload = '{"page":"complete","task":"abc123"}';
    let during = '';
    await withStepLog(payload, async () => {
      during = readFileSync(log, 'utf8');
      return 0;
    });
    expect(during).toBe(`# req ${Buffer.from(payload, 'utf8').toString('base64')}\n`);
  });

  it('appends one block per call, so a run reads as a sequence of steps', async () => {
    const log = logPath();
    process.env.GUIDE_STEP_LOG = log;
    await withStepLog('{"page":"start"}', async () => (process.stdout.write('one\n'), 0));
    await withStepLog('{"page":"complete"}', async () => (process.stdout.write('two\n'), 0));
    expect(
      readFileSync(log, 'utf8')
        .split('--end--')
        .filter(b => b.trim()).length,
    ).toBe(2);
  });

  it('writes the output in one record naming its request and exit, so concurrent calls stay paired', async () => {
    const log = logPath();
    process.env.GUIDE_STEP_LOG = log;
    const payload = '{"page":"complete","task":"abc123"}';
    const request = Buffer.from(payload, 'utf8').toString('base64');
    await withStepLog(payload, async () => (process.stdout.write('refused\n'), 1));
    expect(readFileSync(log, 'utf8')).toBe(
      `# req ${request}\n# res ${request} 1\nrefused\n\n--end--\n`,
    );
  });

  it('records a step that threw as having thrown', async () => {
    const log = logPath();
    process.env.GUIDE_STEP_LOG = log;
    await expect(
      withStepLog('{"page":"complete"}', async () => {
        throw new Error('page blew up');
      }),
    ).rejects.toThrow('page blew up');
    expect(readFileSync(log, 'utf8')).toMatch(/^# res \S+ threw$/m);
  });

  it('does nothing at all when no harness set a log', async () => {
    delete process.env.GUIDE_STEP_LOG;
    await expect(withStepLog('{"page":"work"}', async () => 7)).resolves.toBe(7);
  });

  it('never fails the step over the record of it', async () => {
    process.env.GUIDE_STEP_LOG = join(tmpdir(), 'no-such-dir-step-log', 'steps.log');
    await expect(withStepLog('{"page":"work"}', async () => 0)).resolves.toBe(0);
  });

  it('restores stdout even when the step throws', async () => {
    const log = logPath();
    process.env.GUIDE_STEP_LOG = log;
    // The IDENTITY of the function is what this test holds on to — it is compared, never called,
    // so there is no `this` to lose.
    // oxlint-disable-next-line typescript/unbound-method
    const before = process.stdout.write;
    await expect(
      withStepLog('{"page":"work"}', async () => {
        throw new Error('page blew up');
      }),
    ).rejects.toThrow('page blew up');
    // oxlint-disable-next-line typescript/unbound-method
    expect(process.stdout.write).toBe(before);
  });
});

describe('a throwaway tracker run inside a worker', () => {
  // MEASURED 2026-10-02: worker 8ib2l7 ran the full suite, `user-finish.test.ts` spawned the CLI
  // with `GUIDE_ENGINE=mem` and `{"page":"start","task":"tskfinish007"}`, and the spawn inherited
  // the worker's `GUIDE_STEP_LOG`. The harness read the fixture's `start` as the task the worker
  // had worked, handed `tskfinish007` to the validate lane, and the board raised
  // "intent loadTask failed: no task tskfinish007 in this tracker".
  it('leaves the worker step log alone, so the harness never reads a fixture id as the worked task', async () => {
    const log = logPath();
    const root = mkdtempSync(join(tmpdir(), 'step-log-root-'));
    mkdirSync(join(root, '.guide'), { recursive: true });
    const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
    const { HARNESS_WORKER: _lane, ...env } = process.env;
    spawnSync('bun', [cli, 'step', '{"page":"start","task":"tskstray001"}'], {
      encoding: 'utf8',
      timeout: slow(25_000),
      env: {
        ...env,
        GUIDE_ENGINE: 'mem',
        GUIDE_PROJECT_ROOT: root,
        GUIDE_STEP_LOG: log,
        GUIDE_EMBEDDER: 'zero',
      },
    });
    expect((await readStepLog(log)).workedTaskId).toBeUndefined();
  }, slow(30_000));
});
