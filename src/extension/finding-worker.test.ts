import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HarnessContext } from './harness.ts';
import { FINDING_AGENT, findingContext } from './finding-worker.ts';

const head = (): HarnessContext => ({
  askTool: 'x',
  assignments: {},
  guideCliBin: '',
  nodeBin: '',
  projectRoot: '/p',
  onUpdate: vi.fn(),
  onSilence: vi.fn(),
  onStopped: vi.fn(),
});

describe('the triage finding worker beside the head worker', () => {
  it('reports on its own row and is judged by its own judge, never the head lane', async () => {
    const ctx = head();
    const paint = vi.fn();
    const judge = vi.fn(async () => ({ action: 'wait' as const, reason: 'busy' }));
    const own = findingContext(ctx, { onUpdate: paint, onSilence: judge });
    own.onUpdate?.({ agent: 'worker-triage', lane: 'triage', state: 'working', message: 'm' });
    await own.onSilence?.({ role: 'triage' } as never);
    expect(paint).toHaveBeenCalledWith(expect.objectContaining({ agent: FINDING_AGENT }));
    expect(FINDING_AGENT).not.toBe('worker-triage');
    expect(judge).toHaveBeenCalledTimes(1);
    expect(ctx.onUpdate).not.toHaveBeenCalled();
    expect(ctx.onSilence).not.toHaveBeenCalled();
    expect(own.onStopped).toBeUndefined();
    expect(own.projectRoot).toBe('/p');
  });

  it('the host passes spawnFinding, and that path leaves the head lane state alone', () => {
    const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');
    const body = (fn: string) => host.slice(host.indexOf(fn), host.indexOf('\n}\n', host.indexOf(fn)));
    const lane = body('function startTriageSupervisor(');
    expect(lane).toContain('spawnFinding:');
    const finding = body('async function spawnTriageFinding(');
    expect(finding).toContain('findingContext(');
    expect(finding).not.toMatch(/s\.runTraces\.triage\s*=|s\.supervised|clearSupervision|stopWorkersFor/);
  });
});
