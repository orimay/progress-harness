/**
 * After `vite build`, copy the built extension into the locally-installed copy VS Code actually
 * runs (the webview serves dist/… from `context.extensionUri`, which is the installed folder, not
 * the project). Without this step every UI change looks "stale" until a developer manually resyncs.
 *
 * The installed extension folder is a build artifact of a full `vsce package && install`; copying
 * over its `dist` keeps the installed copy in lockstep without repackaging.
 */
import { cpSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = process.env.HOME ?? '/Users/user';
const candidates = [
  join(home, '.vscode', 'extensions', 'local.progress-harness-0.1.0'),
  join(home, '.cursor', 'extensions'),
];

const installed = candidates.find((dir) => existsSync(join(dir, 'package.json'))) ?? candidates[0];
const distSrc = join(projectRoot, 'dist');

if (!existsSync(distSrc)) {
  console.error('sync-installed: no dist/ — run a build first.');
  process.exit(1);
}
if (!existsSync(join(installed, 'package.json'))) {
  console.error(`sync-installed: installed extension not found at ${installed} — skipping copy.`);
  process.exit(1);
}

rmSync(join(installed, 'dist'), { recursive: true, force: true });
cpSync(distSrc, join(installed, 'dist'), { recursive: true });
console.log(`sync-installed: copied dist/ → ${installed}/dist`);