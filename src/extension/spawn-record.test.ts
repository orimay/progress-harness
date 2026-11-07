import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { applyWorkerUpdate, liveAgents, resetAgents } from './agents.ts';
import type { WorkerOutcome } from './agent-runtime.ts';
import { type HarnessContext, runAdoptedWorker, runWorker } from './harness.ts';
import { opencodeSpawnEnv } from './plugins.ts';
import { slow } from '../test-scale.ts';

/**
 * A RUN SAYS WHAT IT WAS SPAWNED WITH — supervisor, 2026-09-30: three validators of a spawn-env fix
 * replayed `opencode run` in a shell where they set the env themselves, which proves that shell,
 * never the harness. The spawn now records the backend env and the bundle's mtime on the worker's
 * row and in a file the worker reads, and this reads both back from a real spawn.
 */

const opencode: Profile = { name: 'oc', backend: 'opencode', models: [] };

/** An installed-extension layout: the guide CLI and the extension bundle side by side in `dist`. */
function extensionDir(): { guideCliBin: string; bundle: string } {
  const dist = join(mkdtempSync(join(tmpdir(), 'ph-spawn-ext-')), 'dist');
  mkdirSync(dist);
  const guideCliBin = join(dist, 'guide-cli.cjs');
  const bundle = join(dist, 'extension.cjs');
  writeFileSync(guideCliBin, '');
  writeFileSync(bundle, '');
  // A date nothing else would produce, so a match cannot be a coincidence of "now".
  utimesSync(
    bundle,
    new Date('2026-01-02T03:04:05Z'),
    new Date('2026-01-02T03:04:05Z'),
  );
  return { guideCliBin, bundle };
}

/** A stand-in `opencode` that writes down the env it got and the spawn file it was pointed at. */
function stubOpencode(): { dir: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ph-spawn-bin-'));
  const bin = join(dir, 'opencode');
  const out = join(dir, 'seen.json');
  writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `printf '{"path":"%s","env":%s,"file":%s}' "$GUIDE_SPAWN_FILE" "$(printf '%s' "$OPENCODE_CONFIG_CONTENT" | ${JSON.stringify(process.execPath)} -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(0,"utf8")))')" "$(cat "$GUIDE_SPAWN_FILE")" > ${JSON.stringify(out)}`,
    ].join('\n'),
  );
  chmodSync(bin, 0o755);
  return { dir, out };
}

const saved = {
  PATH: process.env.PATH,
  GUIDE_SPAWN_FILE: process.env.GUIDE_SPAWN_FILE,
};

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetAgents();
});

describe('a spawned worker run records what it carried', () => {
  it('puts the opencode spawn env and the bundle mtime on the row and in the file the worker reads', async () => {
    const { guideCliBin, bundle } = extensionDir();
    const { dir, out } = stubOpencode();
    // First on PATH, so it is found before any real opencode on this machine.
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    // A harness worker running this test has its own spawn file exported; the stub must see ours.
    delete process.env.GUIDE_SPAWN_FILE;
    const ctx: HarnessContext = {
      askTool: 'board',
      assignments: {},
      guideCliBin,
      nodeBin: process.execPath,
      projectRoot: mkdtempSync(join(tmpdir(), 'ph-spawn-root-')),
      onUpdate: applyWorkerUpdate,
    };

    await runWorker(
      ctx,
      { role: 'validate', profile: opencode, model: 'opencode-go/glm-5.3' },
      {
        role: 'validate',
        taskId: 'task:abc',
      },
    );

    const expectedEnv = opencodeSpawnEnv();
    const mtime = statSync(bundle).mtime.toISOString();
    const row = liveAgents().find(a => a.name === 'worker-validate');
    expect(row?.spawned?.env).toEqual(expectedEnv);
    expect(row?.spawned?.bundle.path).toBe(bundle);
    expect(row?.spawned?.bundle.mtime).toBe(mtime);
    expect(
      Date.parse(row?.spawned?.bundle.hostStartedAt ?? ''),
    ).toBeLessThanOrEqual(Date.now());

    const seen = JSON.parse(readFileSync(out, 'utf8'));
    // What the process really got, and what the file it was pointed at says — both the harness's.
    expect(seen.env).toBe(expectedEnv.OPENCODE_CONFIG_CONTENT);
    expect(seen.file).toEqual(row?.spawned);

    // A window that takes a run over after a reload reads the record from the run dir the
    // previous window's spawn left — here, the bytes this spawn wrote (its own dir is gone on exit).
    resetAgents();
    const runDir = mkdtempSync(join(tmpdir(), 'ph-spawn-run-'));
    writeFileSync(join(runDir, basename(seen.path)), JSON.stringify(seen.file));
    const outcome = {
      stepOut: '',
      footprint: 'silent',
      steps: [],
      stdoutTail: '',
      stderrTail: '',
      ended: '',
      code: null,
      canceled: false,
      durationMs: 0,
      log: [],
    } as WorkerOutcome;
    const claim = {
      instance: 'h',
      pid: 1,
      role: 'validate',
      subject: 'task:abc',
      runDir,
      command: 'opencode',
      startedAt: new Date().toISOString(),
    };
    await runAdoptedWorker(ctx, claim, () => () => Promise.resolve(outcome));
    expect(
      liveAgents().find(a => a.name === 'worker-validate')?.spawned,
    ).toEqual(row?.spawned);
  }, slow(20_000));
});
