import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GUIDE_SHIM } from './guide-shim.ts';

describe('guide shim', () => {
  it('passes a payload longer than 986 characters through to the CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guide-shim-'));
    const cli = join(dir, 'cli.cjs');
    writeFileSync(cli, 'console.log(JSON.stringify(process.argv.slice(1)))');
    const shim = join(dir, 'guide');
    writeFileSync(shim, GUIDE_SHIM);
    chmodSync(shim, 0o755);
    const payload = JSON.stringify({ page: 'note', answer: 'x'.repeat(1200) });

    const run = spawnSync(shim, ['step', payload], {
      encoding: 'utf8',
      env: { ...process.env, GUIDE_NODE_BIN: process.execPath, GUIDE_CLI_BIN: cli },
    });

    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([cli, 'step', payload]);
  });
});
