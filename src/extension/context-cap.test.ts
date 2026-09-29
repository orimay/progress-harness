import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contextCapBanner } from '../tracker/context-cap.ts';
import { planWorker, type WorkerBrief } from './agent-runtime.ts';
import { contextOfTranscript } from './backends/claude.ts';
import { CONTEXT_HARD_CAP, CONTEXT_SOFT_CAP } from './context-cap.ts';
import { setLogFileRoot } from './log-file.ts';

/** One assistant turn as the claude CLI writes it into its transcript. */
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

describe('contextOfTranscript', () => {
  it('is the latest assistant turn: fresh input + cache reads + cache writes, output excluded', () => {
    const jsonl = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }),
      turn(10, 30_000, 5_000),
      turn(2, 60_000, 1_000),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'tool result' } }),
    ].join('\n');
    expect(contextOfTranscript(jsonl)).toBe(61_002);
  });

  it('skips a line still being written, and has nothing to say without an assistant turn', () => {
    expect(contextOfTranscript(`${turn(1, 1, 1)}\n{"type":"assistant","message":{"usage":`)).toBe(3);
    expect(contextOfTranscript(JSON.stringify({ type: 'user', usage: {} }))).toBeUndefined();
  });
});

describe('the tracker says so once the session is past the soft cap', () => {
  const file = (tokens: number) => {
    const path = join(mkdtempSync(join(tmpdir(), 'ph-context-')), 'context.json');
    writeFileSync(path, JSON.stringify({ tokens, soft: 100_000, hard: 160_000 }));
    return path;
  };

  it('prints nothing under the cap, or with no reading at all', () => {
    expect(contextCapBanner(file(99_999))).toBeUndefined();
    expect(contextCapBanner('/nonexistent/context.json')).toBeUndefined();
    // A harness worker exports its own GUIDE_CONTEXT_FILE; the no-argument default must not read it.
    const saved = process.env.GUIDE_CONTEXT_FILE;
    delete process.env.GUIDE_CONTEXT_FILE;
    try {
      expect(contextCapBanner()).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env.GUIDE_CONTEXT_FILE = saved;
    }
  });

  it('reads $GUIDE_CONTEXT_FILE when called with no argument', () => {
    const saved = process.env.GUIDE_CONTEXT_FILE;
    process.env.GUIDE_CONTEXT_FILE = file(112_400);
    try {
      expect(contextCapBanner()).toContain('this session is at 112K tokens, past its 100K cap.');
    } finally {
      if (saved === undefined) delete process.env.GUIDE_CONTEXT_FILE;
      else process.env.GUIDE_CONTEXT_FILE = saved;
    }
  });

  it('tells the worker to log and hand off, naming the size and both caps', () => {
    const banner = contextCapBanner(file(112_400));
    expect(banner).toContain('this session is at 112K tokens, past its 100K cap.');
    // A worker's own budget counter reads millions, so a bare "cap" read as an injected lie.
    expect(banner).toContain('COST cap, not your context window');
    expect(banner).toContain('{"page":"handoff"');
    expect(banner).toContain('At 160K harness stops this run');
  });
});

describe('a worker whose session grows past the caps', () => {
  afterEach(() => setLogFileRoot(tmpdir()));

  it('is told at the soft cap and stopped at the hard cap, both in harness.log', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ph-context-root-'));
    mkdirSync(join(root, '.guide'));
    setLogFileRoot(root);
    const transcript = join(root, 'session.jsonl');
    const seen = join(root, 'seen.json');
    // A stub `claude` that plays one long session: three turns, each re-reading more, then keeps
    // going for a minute — the run the cap exists to end. After the soft cap it reads what the
    // tracker CLI would read.
    const bin = mkdtempSync(join(tmpdir(), 'ph-context-bin-'));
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
      guideCliBin: process.execPath, // must exist: `missingWorkerFiles` refuses to spawn otherwise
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

    expect(out.contextCapped).toBe(true);
    expect(out.contextTokens).toBe(CONTEXT_HARD_CAP + 10_005);
    expect(out.durationMs).toBeLessThan(30_000);
    // What the worker's tracker calls read between the two caps.
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toEqual({
      tokens: CONTEXT_SOFT_CAP + 10_005,
      soft: CONTEXT_SOFT_CAP,
      hard: CONTEXT_HARD_CAP,
    });
    const log = readFileSync(join(root, '.guide', 'harness.log'), 'utf8');
    expect(log).toContain('context cap: worker task on task:long at 110K tokens (soft cap 100K)');
    expect(log).toContain(
      'context cap: worker task on task:long at 170K tokens (hard cap 160K) — stopped; the next worker starts a fresh session from the work log',
    );
  }, 40_000);
});
