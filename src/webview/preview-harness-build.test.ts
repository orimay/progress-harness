import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import webviewConfig from '../../vite.webview.config.ts';

/**
 * The browser preview harness (preview.html + its default snapshot fixture) is a tracked SOURCE
 * that the webview build copies into dist/web via vite's `publicDir`. `emptyOutDir` wipes dist/web
 * on every build, so the moment `publicDir`/`copyPublicDir` is dropped from
 * vite.webview.config.ts the preview silently disappears from the built output and only comes
 * back if someone hand-drops it there again — which the next rebuild destroys.
 *
 * These cases pin both halves: the sources exist where the config points, and the build is still
 * wired to copy them there.
 *
 * They deliberately do NOT sha256 the built dist/web against these sources, and re-adding that
 * comparison reds the suite for a reason that is not about the code. `dist` is build output: it is
 * absent from the VCS file list and named in `NEVER_COPIED` (src/tracker/checkspace.ts), so a
 * check running in a `.guide/checkspace` copy sees either no dist at all or a frozen one that no
 * sync ever updates or prunes. Measured 2026-09-23: copy `b` had no dist/web, while copy `a` held
 * a dist/web/snapshot.js from an older build and failed the comparison (5abb4fb2 vs the source's
 * aec95e9e) at the same moment the real tree passed it. What can actually regress here is the
 * config below, and unlike the artifact it is a tracked source the copy always carries.
 */

const pkgRoot = resolve(import.meta.dirname, '../..');
const previewSrc = resolve(pkgRoot, 'src/webview/preview');

describe('webview preview harness survives a build', () => {
  it('keeps the preview sources in the repo', () => {
    expect(existsSync(previewSrc), `missing preview sources at ${previewSrc}`).toBe(true);
    // The two files the preview needs to open in a plain browser: the shell and the fixture it
    // feeds the board. Both are named here so a rename has to be a deliberate edit of this test.
    const names = readdirSync(previewSrc).sort();
    expect(names).toContain('preview.html');
    expect(names).toContain('snapshot.js');
  });

  it('keeps the build wired to copy them into dist/web', () => {
    // publicDir must point AT the preview sources. Dropped, vite falls back to `<root>/public`,
    // which this package does not have, and the preview stops being built at all.
    expect(webviewConfig.publicDir).toBe(previewSrc);
    // `copyPublicDir` already defaults to true, so the regression to catch is someone setting it
    // false — assert the behaviour, not the spelling, or deleting the explicit line reds this for
    // no reason.
    expect(webviewConfig.build?.copyPublicDir ?? true).toBe(true);
    // ...and lands them in the directory preview.html is actually served from.
    expect(webviewConfig.build?.outDir).toBe('dist/web');
  });
});
