import { describe, expect, it } from 'vitest';
import { contextHookReply } from './context-cap.ts';
import { loadHold, loadNote } from './load-gate.ts';
import type { WorkerClaim } from './worker-registry.ts';

const claim = (role: string, root = '/a') => ({ role, root }) as unknown as WorkerClaim;

describe('load gate', () => {
  it('holds a second task worker only when busy and one already runs', () => {
    expect(loadHold({ load: 130, cores: 10 }, [claim('task')], '/a')).toMatchObject({ running: 1 });
    expect(loadHold({ load: 130, cores: 10 }, [], '/a')).toBeNull();
    expect(loadHold({ load: 130, cores: 10 }, [claim('triage'), claim('validate')], '/a')).toBeNull();
    expect(loadHold({ load: 8, cores: 10 }, [claim('task')], '/a')).toBeNull();
  });

  it('a folder with no task worker of its own is never held by workers in other folders', () => {
    const elsewhere = [claim('task', '/b'), claim('task', '/c')];
    expect(loadHold({ load: 130, cores: 10 }, elsewhere, '/a')).toBeNull();
    expect(loadHold({ load: 130, cores: 10 }, [...elsewhere, claim('task')], '/a')).toMatchObject({
      running: 1,
    });
  });

  it('threshold boundary: 30 on 10 cores is not busy, just over is', () => {
    expect(loadNote({ load: 30, cores: 10 })).toBeUndefined();
    expect(loadNote({ load: 30.1, cores: 10 })).toMatch(/timings are INVALID/);
  });

  it('busy note tells the worker to keep working, not defer', () => {
    const note = loadNote({ load: 226, cores: 10 }) ?? '';
    expect(note).toMatch(/Keep working/);
    expect(note).toMatch(/Do NOT defer/);
  });

  it('the hook reply carries the busy note with or without a context reading', () => {
    const note = loadNote({ load: 100, cores: 10 });
    const ctx = (r: string | undefined) =>
      (JSON.parse(r ?? '{}') as { hookSpecificOutput?: { additionalContext?: string } })
        .hookSpecificOutput?.additionalContext ?? '';
    expect(ctx(contextHookReply(undefined, note))).toMatch(/MACHINE BUSY/);
    const both = ctx(contextHookReply({ tokens: 120_000, soft: 100_000, hard: 160_000 }, note));
    expect(both).toMatch(/CONTEXT CAP/);
    expect(both).toMatch(/MACHINE BUSY/);
    expect(contextHookReply(undefined, undefined)).toBeUndefined();
  });
});
