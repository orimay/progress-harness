// oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- see below
// A dev-only .mjs script: it imports the BUILT bundle and drives it through a hand-made
// `vscode` stub, so every value here is `any` to the type-aware rules and every stub method
// is an empty noop on purpose. There are no types at this boundary to check against.
/**
 * Package the VSIX with the runtime node modules the extension host needs AFTER install.
 *
 * The Vite ext build externalizes `surrealdb` + `typebox` (ESM deps rollup can't inline into
 * CJS), so the installed extension resolves them from its own `node_modules/`. With pnpm the
 * store is a web of symlinks, so `--no-dependencies` + the old `.vscodeignore` rule produced a
 * VSIX without them and activation failed with `Cannot find module 'surrealdb'`.
 *
 * This stages an isolated `.vsix/` tree: dist + media + manifest + a REAL (dereferenced) copy of
 * exactly the runtime deps, then runs vsce there so the VSIX carries them.
 *
 *     node scripts/package-vsix.mjs            # builds dist first
 *     node scripts/package-vsix.mjs --no-build # reuse existing dist
 */
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const staging = join(root, '.vsix');
// oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string falls back too, which `??` would keep.
const out = process.env.VSIX_OUT || '/tmp/progress-harness.vsix';

/** Resolve a package's real (pnpm-store, symlink-following) root dir via its exported entry. */
function pkgRoot(name) {
  const entry = require.resolve(name, { paths: [root] });
  let dir = dirname(entry);
  for (let i = 0; i < 8; i++) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      if (pkg.name === name) return dir;
    }
    const next = dirname(dir);
    if (next === dir) break;
    dir = next;
  }
  throw new Error(`could not find package root for ${name} (via ${entry})`);
}

// Real runtime deps of the extension host (everything else is webview/build-time).
const RUNTIME_DEPS = ['surrealdb', 'typebox'];

const run = (cmd, opts = {}) => execSync(cmd, { cwd: root, stdio: 'inherit', ...opts });

if (!process.argv.includes('--no-build')) {
  console.error('[package] building...');
  run('pnpm build');
}

rmSync(staging, { recursive: true, force: true });
mkdirSync(join(staging, 'dist'), { recursive: true });
mkdirSync(join(staging, 'media'), { recursive: true });

// Minimal manifest: same metadata/contribs, but `dependencies` trimmed to the runtime deps so
// vsce packs exactly what we materialize below (no vue/tailwind/build-time churn).
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
manifest.dependencies = Object.fromEntries(RUNTIME_DEPS.map(d => [d, manifest.dependencies?.[d]]));
// Three fixed keys, and the packaged manifest must not carry them at all: a key left behind as
// `undefined` still ships.
// oxlint-disable-next-line typescript/no-dynamic-delete
for (const key of ['scripts', 'devDependencies', 'packageManager']) delete manifest[key];
writeFileSync(join(staging, 'package.json'), JSON.stringify(manifest, null, 2));

cpSync(join(root, 'dist'), join(staging, 'dist'), { recursive: true, dereference: true });
cpSync(join(root, 'media', 'harness-activity.svg'), join(staging, 'media', 'harness-activity.svg'));
cpSync(join(root, 'readme.md'), join(staging, 'readme.md'));
cpSync(join(root, '.vscodeignore'), join(staging, '.vscodeignore'));

// Materialize the runtime deps as real directories (dereference pnpm symlinks, incl. nested
// deps like surrealdb's `@surrealdb/sqon`, and the typebox `value` subpath).
for (const dep of RUNTIME_DEPS) {
  const src = pkgRoot(dep);
  const dest = join(staging, 'node_modules', ...dep.split('/'));
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true, dereference: true });
  // The vendored copy is self-contained (surrealdb's `require` condition is a bundled CJS file);
  // clear declared deps so vsce's `npm list --production` validation doesn't chase the pnpm-only
  // @surrealdb/sqon / tslib / typescript peers that aren't needed at runtime.
  const pkgFile = join(dest, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  delete pkg.dependencies;
  delete pkg.peerDependencies;
  delete pkg.devDependencies;
  writeFileSync(pkgFile, JSON.stringify(pkg, null, 2));
}

console.error('[package] deps staged:', RUNTIME_DEPS);
run(
  `"${join(root, 'node_modules', '.bin', 'vsce')}" package --allow-missing-repository --out "${out}"`,
  { cwd: staging },
);

console.error(`[package] wrote ${out}`);
