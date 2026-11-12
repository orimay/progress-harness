import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE HOST RUNS THE LANES — source-level, because `index.ts` imports `vscode` (same shape as
 * `held-out-wiring.test.ts`). The lanes themselves are tested in `task-supervisor.test.ts`
 * ("parallel lanes in recipe spaces"); this is the extension feeding them and honouring the space.
 */
describe('the extension runs task lanes in recipe spaces', () => {
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
  const harness = readFileSync(join(import.meta.dirname, 'harness.ts'), 'utf8');
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'));

  it('gives the task supervisor the folder and the lane count from settings', () => {
    const start = host.slice(host.indexOf('function startTaskSupervisor'));
    const call = start.slice(0, start.indexOf('spawn:'));
    expect(call).toMatch(/projectDir: s\.root,/);
    expect(call).toMatch(/lanes: \(\) => vscode\.workspace\.getConfiguration\('progressHarness'\)\.get<number>\('taskLanes', 4\)/);
  });

  it('defaults the lane setting to four', () => {
    expect(manifest.contributes.configuration.properties['progressHarness.taskLanes'].default).toBe(4);
  });

  it('starts the worker in the space it was handed, the real tree otherwise', () => {
    expect(host).toMatch(/spawn: async \(task, cwd\) =>/);
    expect(host).toMatch(/\.\.\.\(cwd !== undefined && cwd !== s\.root && \{ cwd \}\),/);
    expect(harness).toMatch(/\.\.\.\(opts\.cwd !== undefined && \{ cwd: opts\.cwd \}\),/);
  });
});
