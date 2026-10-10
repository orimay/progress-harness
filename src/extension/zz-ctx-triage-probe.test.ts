import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, vi } from 'vitest';

const TEE = '/tmp/ctx-probe4-out.log';
const realSync = appendFileSync;
const tee = (line: string) => realSync(TEE, line + '\n');

vi.mock('node:fs/promises', async importOriginal => {
  const mod = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...mod,
    appendFile: (path, data, ...rest) => {
      const realApp = (globalThis as { __realApp?: typeof mod.appendFile }).__realApp ?? mod.appendFile;
      globalThis.__realApp = mod.appendFile;
      const r = mod.appendFile(path, data, ...rest);
      r.then(
        () => tee(`\nAPPDONE ${Date.now() % 100000} ${path} ${JSON.stringify(String(data).slice(0, 60))}`),
        (err) => tee(`\nAPPERR ${Date.now() % 100000} ${path} ${JSON.stringify(String(data).slice(0, 60))} :: ${String(err)}`),
      );
      return r;
    },
  };
});

import { planWorker, type WorkerBrief } from './agent-runtime.ts';
import { CONTEXT_HARD_CAP, CONTEXT_SOFT_CAP } from './context-cap.ts';
import { flushLogLines, setLogFileRoot } from './log-file.ts';

const turn = (input: number, read: number, write: number) =>
  JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      usage: {
        input_tokens: input,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: write,
        output_tokens: 99_999,
      },
    },
  });

it('probe4: capture fs/promises.appendFile errors for harness.log', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ph-ctx-probe4-root-'));
  mkdirSync(join(root, '.guide'));
  setLogFileRoot(root);
  const transcript = join(root, 'session.jsonl');
  const seen = join(root, 'seen.json');
  const bin = mkdtempSync(join(tmpdir(), 'ph-ctx-probe4-bin-'));
  const stub = join(bin, 'claude');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      'cat > /dev/null',
      `echo '${turn(5, 40_000, 5_000)}' >> ${transcript}`,
      'sleep 3',
      `echo '${turn(5, CONTEXT_SOFT_CAP, 10_000)}' >> ${transcript}`,
      'sleep 4',
      `cat "$GUIDE_CONTEXT_FILE" > ${seen}`,
      `echo '${turn(5, CONTEXT_HARD_CAP, 10_000)}' >> ${transcript}`,
      'sleep 60',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  const brief: WorkerBrief = {
    role: 'task',
    model: 'claude-opus-5',
    profile: { name: 'default', backend: 'claude', models: [] },
    brief: 'b',
    guideCliBin: process.execPath,
    nodeBin: process.execPath,
    projectRoot: root,
    subject: 'task:long',
    idleMs: 120_000,
    transcript,
  };
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ''}`;
  let out;
  try {
    out = await planWorker(brief)();
  } finally {
    process.env.PATH = previousPath;
  }
  tee(`\nCONTEXTCAPPED ${out.contextCapped} tokens ${out.contextTokens}`);
  tee(`\nATRESOLVE ${JSON.stringify(readFileSync(join(root, '.guide', 'harness.log'), 'utf8').split('\n'))}`);
  flushLogLines();
  tee(`\nAFTERFLUSH ${JSON.stringify(readFileSync(join(root, '.guide', 'harness.log'), 'utf8').split('\n'))}`);
}, 40_000);