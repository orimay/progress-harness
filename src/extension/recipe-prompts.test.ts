import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SEED } from '../tracker/recipes/seed.ts';
import { resolveExecutable } from './exec.ts';
import { noInstallBuildRule } from './harness.ts';

const env = { HOME: process.env.HOME, PATH: process.env.PATH };
afterEach(() => {
  process.env.HOME = env.HOME;
  process.env.PATH = env.PATH;
});

describe('extension prompts and lookups take tool names from recipe data', () => {
  it('validator rule names the recipe install-build command', () => {
    expect(noInstallBuildRule()).toContain('`npm run build`');
    const r = noInstallBuildRule({ ...SEED, installBuild: 'make install-ext' });
    expect(r).toContain('`make install-ext`');
    expect(r).not.toContain('npm run build');
  });

  it('executable lookup searches recipe home bin dirs, not a fixed list', () => {
    const home = mkdtempSync(join(tmpdir(), 'rp-'));
    mkdirSync(join(home, 'odd', 'bin'), { recursive: true });
    const exe = join(home, 'odd', 'bin', 'zz-fake-tool');
    writeFileSync(exe, '#!/bin/sh\n');
    chmodSync(exe, 0o755);
    process.env.HOME = home;
    process.env.PATH = '';
    expect(resolveExecutable('zz-fake-tool')).toBeNull();
    expect(resolveExecutable('zz-fake-tool', { ...SEED, homeBinDirs: ['odd/bin'] })).toBe(exe);
  });
});
