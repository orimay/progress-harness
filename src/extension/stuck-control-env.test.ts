import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { listLiveRuns } from '../tracker/stuck-control.ts';
import { probeArg } from '../tracker/stuck-probe.ts';
import { stuckControlDir } from './stuck-control-env.ts';

it('a check run spawned with the host env appears in the folder the board lists', async () => {
  const env = { ...process.env };
  delete env.GUIDE_STUCK_CONTROL_DIR;
  const dir = stuckControlDir(mkdtempSync(join(tmpdir(), 'host-')), env);
  expect(existsSync(dir)).toBe(true);
  expect(env.GUIDE_STUCK_CONTROL_DIR).toBe(dir);
  const runner = join(import.meta.dirname, '../tracker/stuck-runner.ts');
  const c = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', runner,
    probeArg('sh', ['-c', 'sleep 30'], dir)], { env, stdio: 'ignore' });
  const end = Date.now() + 20000;
  while (!listLiveRuns(dir).some(r => r.pid === c.pid)) {
    if (Date.now() > end) throw new Error('run never listed');
    await new Promise(r => setTimeout(r, 50));
  }
  c.kill('SIGTERM');
}, 30000);
