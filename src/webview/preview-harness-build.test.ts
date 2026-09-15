import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The browser preview harness (preview.html + its default snapshot fixture) is a tracked SOURCE
 * that the webview build copies into dist/web via vite's `publicDir`. `emptyOutDir` wipes dist/web
 * on every build, so the moment `publicDir`/`copyPublicDir` is dropped from
 * vite.webview.config.ts the preview silently disappears from the built output and only comes
 * back if someone hand-drops it there again — which the next rebuild destroys.
 *
 * These cases pin both halves: the sources exist where the config points, and a built dist/web
 * carries byte-identical copies of every one of them.
 */

const pkgRoot = resolve(import.meta.dirname, '../..');
const previewSrc = resolve(pkgRoot, 'src/webview/preview');
const distWeb = resolve(pkgRoot, 'dist/web');

const sha256 = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

describe('webview preview harness survives a build', () => {
  it('keeps the preview sources in the repo', () => {
    expect(existsSync(previewSrc), `missing preview sources at ${previewSrc}`).toBe(true);
    // The two files the preview needs to open in a plain browser: the shell and the fixture it
    // feeds the board. Both are named here so a rename has to be a deliberate edit of this test.
    const names = readdirSync(previewSrc).sort();
    expect(names).toContain('preview.html');
    expect(names).toContain('snapshot.js');
  });

  it('copies every preview source into dist/web byte-for-byte', () => {
    expect(
      existsSync(distWeb),
      `dist/web is missing — run \`npm run build:web\` in ${pkgRoot} first`,
    ).toBe(true);

    // Whatever lives in the publicDir, not just the two named above — a third preview asset must
    // be copied too, and this fails the day it is not.
    const sources = readdirSync(previewSrc, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
    expect(sources.length).toBeGreaterThan(0);

    const missing = sources.filter((name) => !existsSync(resolve(distWeb, name)));
    expect(
      missing,
      `dist/web is missing preview asset(s) ${missing.join(', ')} — vite's publicDir/copyPublicDir ` +
        `must keep src/webview/preview in the build output; re-run \`npm run build:web\``,
    ).toEqual([]);

    for (const name of sources) {
      expect(
        sha256(resolve(distWeb, name)),
        `dist/web/${name} differs from src/webview/preview/${name} — the built copy has drifted ` +
          `from the tracked source; re-run \`npm run build:web\``,
      ).toBe(sha256(resolve(previewSrc, name)));
    }
  });
});
