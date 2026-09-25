/**
 * A dev script that calls the built bundle's `activate()` runs the host's recovery pass, which
 * releases, reaps and takes over every claim in the host-shared registry not minted by its own
 * process. Against the real registry that is the live window's running workers. These pin down the
 * knob that keeps a script off that registry, and that every such script under `scripts/` uses it.
 */
import { readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { ownerPath } from './folder-ownership.ts';
import { hostStateDir, judgeRegistryPath, registryPath } from './worker-registry.ts';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');
const ISOLATE = "import './isolate-host-state.mjs';";

const saved = process.env.PROGRESS_HARNESS_STATE_DIR;
afterEach(() => {
  if (saved === undefined) delete process.env.PROGRESS_HARNESS_STATE_DIR;
  else process.env.PROGRESS_HARNESS_STATE_DIR = saved;
});

describe('hostStateDir', () => {
  it('defaults to the shared dir under the OS temp dir', () => {
    delete process.env.PROGRESS_HARNESS_STATE_DIR;
    expect(hostStateDir()).toBe(join(tmpdir(), 'progress-harness'));
  });

  it('moves both registries when PROGRESS_HARNESS_STATE_DIR is set', () => {
    process.env.PROGRESS_HARNESS_STATE_DIR = '/tmp/ph-isolated';
    expect(registryPath()).toBe('/tmp/ph-isolated/workers.json');
    expect(judgeRegistryPath()).toBe('/tmp/ph-isolated/judges.json');
  });

  it('leaves folder ownership shared, so a script on a folder the real window owns stays blocked', () => {
    process.env.PROGRESS_HARNESS_STATE_DIR = '/tmp/ph-isolated';
    expect(ownerPath('/some/root').startsWith(join(tmpdir(), 'progress-harness', 'folders'))).toBe(true);
  });
});

describe('scripts that call activate()', () => {
  const callers = readdirSync(SCRIPTS)
    .filter((name) => /\.(mjs|js|cjs|ts)$/.test(name))
    .filter((name) => /\b\w+\.activate\(/.test(readFileSync(join(SCRIPTS, name), 'utf8')));

  it('are found', () => {
    expect(callers.length).toBeGreaterThanOrEqual(5);
  });

  it.each(callers)('%s isolates the host-shared state before anything else loads', (name) => {
    const firstImport = readFileSync(join(SCRIPTS, name), 'utf8')
      .split('\n')
      .find((line) => line.startsWith('import '));
    expect(firstImport).toBe(ISOLATE);
  });
});
