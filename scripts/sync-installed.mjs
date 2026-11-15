/**
 * After `vite build`, copy the built extension into the locally-installed copy VS Code actually
 * runs (the webview serves dist/… from `context.extensionUri`, which is the installed folder, not
 * the project). Without this step every UI change looks "stale" until a developer manually resyncs.
 *
 * The installed extension folder is a build artifact of a full `vsce package && install`; copying
 * over its `dist` keeps the installed copy in lockstep without repackaging.
 *
 * `package.json` is copied too, and that is not cosmetic: VS Code reads the MANIFEST from the
 * installed folder, so activation events, contributed commands and — the one that bit us —
 * configuration DEFAULTS come from there, not from the project. The installed copy had sat at
 * `workerTimeout: 180000` while the project had raised it to 1800000, which silently killed every
 * task worker after three minutes even though the source said otherwise.
 *
 * `media/` is copied for the same reason: the manifest's icons point into it, so a changed icon
 * never shows until the installed copy has it.
 *
 * `@huggingface/transformers` is LINKED, not copied. It is external to the bundle (see
 * `vite.ext.config.ts`), so `dist/guide-cli.cjs` resolves it by walking up from the INSTALLED
 * folder — which has only the two deps `vsce` packed. Without this link the installed copy falls
 * back to zero vectors and every similarity search scores `NaN`. A symlink because the real tree
 * is ~345 MB of onnxruntime; `vsce` still ships neither (see `package-vsix.mjs`'s RUNTIME_DEPS).
 *
 * `surrealdb` and `typebox` are linked for the same reason: the copies `vsce` packed go stale. The
 * installed tree kept surrealdb 2.0.8 after the project moved to 2.2.2 for SurrealDB 4.0, every
 * readiness probe failed against the 4.0 daemon, and the wedge check SIGTERMed healthy daemons.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// A VALIDATOR DOES NOT INSTALL. It judges work; copying a bundle into the extension the user runs is
// a side effect on their live tool (measured 2026-10-03, msg 6iav0l36: one validator ran
// `npm run build`). The harness exports HARNESS_WORKER=<role> to every worker it spawns.
if (process.env.HARNESS_WORKER === 'validate') {
  console.error(
    'sync-installed: refused — a validator does not sync the installed extension. Read, test, typecheck only.',
  );
  process.exit(1);
}

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = process.env.HOME ?? '/Users/user';
const candidates = [
  join(home, '.vscode', 'extensions', 'local.progress-harness-0.1.0'),
  join(home, '.cursor', 'extensions'),
];

const installed = candidates.find(dir => existsSync(join(dir, 'package.json'))) ?? candidates[0];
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
cpSync(join(projectRoot, 'package.json'), join(installed, 'package.json'));
cpSync(join(projectRoot, 'media'), join(installed, 'media'), { recursive: true });
// Harness tree root, read by the CLI to file harness work (parallel repair) in the harness
// tracker. From node_modules' real path: a lane space links it to the real tree, and the
// space itself is deleted after hand-back.
writeFileSync(join(installed, 'harness-root'), dirname(realpathSync(join(projectRoot, 'node_modules'))) + '\n');

/** Link one workspace package into the installed tree's `node_modules`, replacing any stale link. */
function linkDep(name) {
  const src = join(projectRoot, 'node_modules', name);
  const dest = join(installed, 'node_modules', name);
  if (!existsSync(src)) {
    console.error(
      `sync-installed: ${name} is not installed — skipping link (searches stay unranked).`,
    );
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  // `lstat`, not `exists`: a link pointing at a since-removed store path reads as missing.
  try {
    lstatSync(dest);
    rmSync(dest, { recursive: true, force: true });
  } catch {
    // nothing there yet
  }
  symlinkSync(realpathSync(src), dest, 'dir');
}

for (const name of ['@huggingface/transformers', 'surrealdb', 'typebox']) linkDep(name);
console.log(`sync-installed: copied dist/ + package.json + media/ → ${installed}`);
