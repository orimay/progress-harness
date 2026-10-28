#!/usr/bin/env node
/** postinstall: link `node_modules/.bin/node` to a node >= 20.
 *
 *  The pnpm bin shims (`node_modules/.bin/vitest` and the rest) exec `$basedir/node` when it is
 *  executable and fall back to the bare `node` on PATH otherwise. `/usr/local/bin/node` is v16 and
 *  can come first on PATH, so a plain `npx vitest run` died there. With this link every shim in
 *  this package runs on a working node whatever the caller's PATH. */
import { rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { candidates, findNode, MIN_MAJOR } from './find-node.mjs';

const link = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '.bin', 'node');
const node = findNode();
if (!node) {
  console.warn(
    `link-node: no node >= ${MIN_MAJOR} found (looked at ${candidates.join(', ')}); ` +
      'bin shims will use the node on PATH.',
  );
  process.exit(0);
}
rmSync(link, { force: true });
symlinkSync(node, link);
