import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// No `GUIDE_EMBEDDER`: this file reads `cli-main.ts` as source and never spawns it.

/**
 * SOURCE guards on the embedder wiring, in the same spirit as `cli-main.test.ts`: every defect
 * below survives a green suite, because the suite drives the tracker in-process and deliberately
 * keeps `embed.ts`'s inert zero-vector default.
 *
 * The history this pins down (measured 2026-09-21 on this task): with nothing calling
 * `setEmbedder`, every query embedded to a zero vector, `vector::similarity::cosine` returned
 * 0/0, and `{"page":"search"}` printed ten hits at `similarity NaN` in alphabetical order. The
 * tracker was perfectly healthy by its own tests the entire time. Only the built binary against a
 * real store shows it, so the check that fits a unit suite is on the source lines.
 */

const trackerDir = import.meta.dirname;
const packageDir = join(trackerDir, '..', '..');
const read = (...parts: string[]): string => readFileSync(join(packageDir, ...parts), 'utf8');

describe('both process entry points register the real embedder', () => {
  it('the standalone CLI registers it before running a page', () => {
    const source = read('src', 'tracker', 'cli-main.ts');
    expect(source).toContain("from './embed-model.ts'");
    expect(source).toContain('registerModelEmbedder();');
  });

  it('the extension host registers it in activate', () => {
    const source = read('src', 'extension', 'index.ts');
    // A board capture must embed with the same model a worker does, or it writes a zero vector
    // that no later search can ever rank — the row is invisible, not merely unranked.
    const activate = source.slice(source.indexOf('export function activate'));
    expect(activate).toContain('registerModelEmbedder();');
  });

  it('no tracker module registers it — the suite keeps the inert default', () => {
    // `setEmbedder` is an explicit opt-in taken by a PROCESS, never by tracker code: a tracker
    // module calling it would load a 345 MB ONNX runtime inside every test file that imports it.
    const embedModel = read('src', 'tracker', 'embed-model.ts');
    expect(embedModel).toContain('export function registerModelEmbedder');
    expect(embedModel).not.toMatch(/^\s*registerModelEmbedder\(\);/m);
  });
});

describe('the model stays out of the bundle and off the startup path', () => {
  it('imports @huggingface/transformers dynamically, never at module top level', () => {
    const source = read('src', 'tracker', 'embed-model.ts');
    // Lazy is the whole bargain: a static import would pay the runtime's load cost on EVERY
    // `guide` call, and nearly none of them touch a vector.
    expect(source).toMatch(/await import\('@huggingface\/transformers'\)/);
    expect(source).not.toMatch(/^import .* from '@huggingface\/transformers'/m);
  });

  it('keeps the dependency external to the built bundle', () => {
    const config = read('vite.ext.config.ts');
    expect(config).toMatch(/external:.*'@huggingface\/transformers'/s);
  });

  it('links the dependency into the installed extension', () => {
    // The bundle resolves an external by walking up from the installed folder, which otherwise
    // carries only surrealdb + typebox — so the link is what makes `external` resolvable at all.
    expect(read('scripts', 'sync-installed.mjs')).toMatch(/for \(const name of \[[^\]]*'@huggingface\/transformers'[^\]]*\]\) linkDep\(name\)/);
    expect(read('package.json')).toContain('"@huggingface/transformers"');
  });

  it('falls back to zero vectors rather than throwing when the package is absent', () => {
    // A VSIX install does not ship it. Search degrading to "unranked" is survivable; a `guide`
    // command that dies on every page is not.
    const source = read('src', 'tracker', 'embed-model.ts');
    expect(source).toMatch(/catch[\s\S]{0,400}return undefined;/);
    expect(source).toContain('if (!extract) return zeros(texts.length);');
  });
});

describe('the CLI never calls process.exit with the ONNX runtime loaded', () => {
  const source = read('src', 'tracker', 'cli-main.ts');

  it('routes every exit through endRun', () => {
    // `process.exit()` while the runtime is up ABORTS — `libc++abi: ... mutex lock failed`,
    // status 134 — AFTER the page has printed in full, so a caller reading the exit code sees a
    // crash for a command that entirely succeeded.
    expect(source).toContain('function endRun(code: number)');
    expect(source).toContain('endRun(caught.code);');
    expect(source).toContain('endRun(0);');
  });

  it('exits directly only when the runtime was never booted', () => {
    expect(source).toContain('process.exitCode = code;');
    expect(source).toContain('if (!embedderLoaded()) process.exit(code);');
  });

  it('calls process.exit nowhere outside endRun', () => {
    const outsideEndRun = source.slice(source.indexOf('async function main'));
    expect(outsideEndRun).not.toContain('process.exit(');
  });

  it('keeps an unref-d watchdog so a held-open loop still ends', () => {
    // Better to end in the old bad way than to hang a worker forever on a process that has
    // already said everything it had to say.
    expect(source).toMatch(/setTimeout\(\(\) => process\.exit\(code\), 5_000\)\.unref\(\)/);
  });
});
