import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { planWorker, type WorkerBrief } from '../extension/agent-runtime.ts';
import { runCheck } from '../tracker/gate.ts';
import {
  execFile,
  execFileSync,
  execSync,
  HARNESS_NICE,
  spawn,
  spawnSync,
} from './low-priority.ts';

/**
 * Every process the harness starts runs niced. Each child here reports its OWN nice value
 * (`ps -o nice= -p $$`), so the assertion is on what the OS scheduled, not on how it got there.
 * The async paths renice right after `spawn` returns, so their child sleeps a moment before it
 * looks — a real worker takes far longer than that to boot.
 */
const ownNice = 'ps -o nice= -p $$';
const lateNice = `sleep 0.3; ${ownNice}`;

const niceOf = (out: string | Buffer): number => Number(String(out).trim());

describe('every way the harness starts a process runs it niced', () => {
  it('spawn', async () => {
    const child = spawn('sh', ['-c', lateNice]);
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += String(d)));
    await new Promise(resolve => child.on('close', resolve));
    expect(niceOf(out)).toBeGreaterThanOrEqual(HARNESS_NICE);
  });

  it('execFile, with a callback', async () => {
    const out = await new Promise<string>((resolve, reject) =>
      execFile('sh', ['-c', lateNice], (err, stdout) => (err ? reject(err) : resolve(stdout))),
    );
    expect(niceOf(out)).toBeGreaterThanOrEqual(HARNESS_NICE);
  });

  it('execFile, promisified — still resolves { stdout, stderr }', async () => {
    const { stdout } = await promisify(execFile)('sh', ['-c', lateNice]);
    expect(niceOf(stdout)).toBeGreaterThanOrEqual(HARNESS_NICE);
  });

  it('spawnSync, with an argv', () => {
    const r = spawnSync('sh', ['-c', ownNice], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(niceOf(r.stdout)).toBeGreaterThanOrEqual(HARNESS_NICE);
  });

  it('spawnSync, with a shell command line', () => {
    const r = spawnSync(`${ownNice} && echo both`, { shell: true, encoding: 'utf8' });
    const [nice, second] = r.stdout.trim().split('\n');
    expect(niceOf(nice)).toBeGreaterThanOrEqual(HARNESS_NICE);
    expect(second).toBe('both');
  });

  it('execFileSync', () => {
    expect(niceOf(execFileSync('sh', ['-c', ownNice]))).toBeGreaterThanOrEqual(HARNESS_NICE);
  });

  it('execSync', () => {
    expect(niceOf(execSync(ownNice))).toBeGreaterThanOrEqual(HARNESS_NICE);
  });

  it('a sync start still reports a missing binary as a failure', () => {
    const r = spawnSync('no-such-binary-ph', [], { encoding: 'utf8' });
    expect(r.error !== undefined || r.status !== 0).toBe(true);
  });
});

describe('the harness spawn paths run their child niced', () => {
  it('a completion check (runCheck)', () => {
    const r = runCheck(ownNice, process.cwd());
    expect(r.exitCode).toBe(0);
    expect(niceOf(r.output)).toBeGreaterThanOrEqual(HARNESS_NICE);
  });

  it('a worker (planWorker), and so every tool shell it starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-nice-worker-'));
    const niceFile = join(dir, 'nice.txt');
    const stub = join(dir, 'claude');
    writeFileSync(stub, `#!/bin/sh\ncat > /dev/null\nsh -c '${ownNice}' > ${JSON.stringify(niceFile)}\n`);
    chmodSync(stub, 0o755);

    const brief: WorkerBrief = {
      role: 'task',
      model: 'claude-sonnet-5',
      profile: { name: 'default', backend: 'claude', models: [] },
      brief: 'test brief',
      guideCliBin: process.execPath,
      nodeBin: process.execPath,
      projectRoot: process.cwd(),
      idleMs: 30_000,
    };
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    try {
      expect((await planWorker(brief)()).code).toBe(0);
    } finally {
      process.env.PATH = previousPath;
    }
    expect(niceOf(readFileSync(niceFile, 'utf8'))).toBeGreaterThanOrEqual(HARNESS_NICE);
  });

  it('no other source file starts a process through node:child_process directly', () => {
    const src = join(import.meta.dirname, '..');
    const files = (function walk(dir: string): string[] {
      return readdirSync(dir).flatMap(name => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? walk(path) : [path];
      });
    })(src).filter(f => /\.(ts|vue)$/.test(f) && !/\.test\.ts$/.test(f) && !f.endsWith('low-priority.ts'));
    const direct = files.filter(f =>
      /^import (?!type\b)[^;]*from ['"](node:)?child_process['"]/m.test(readFileSync(f, 'utf8')),
    );
    expect(direct).toEqual([]);
  });
});
