import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * THE EXTENSION IS PORTABLE. USER RULING, 2026-09-28: no file in this repo names the machine it
 * was written on — not the home directory, not the user's name (not even part of it), not the
 * folder that holds the checkout. A worker brief that carried an absolute helper path pointed every
 * other machine at a file that does not exist there.
 *
 * The forbidden strings are read off THIS machine, so the guard never spells them out itself.
 */

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP = new Set(['node_modules', 'dist', '.jj', '.git', '.guide', '.tmp-fmtfix']);
const TEXT = /\.(ts|mts|mjs|js|vue|json|md|sh|css|html)$|^[^.]+$/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return TEXT.test(name) ? [path] : [];
  });
}

function forbidden(): string[] {
  const home = homedir();
  const user = userInfo().username;
  // The checkout's parent folders below home, e.g. `Projects/<monorepo>`.
  const above = relative(home, join(REPO, '..', '..'));
  const out = [home, user, user.slice(0, 6)];
  if (above && !above.startsWith('..')) out.push(above);
  return out.filter(s => s.length >= 4);
}

describe('no file names the machine it was written on', () => {
  it('holds no home path, user name or checkout folder', () => {
    const needles = forbidden();
    const hits = files(REPO).flatMap(path => {
      const text = readFileSync(path, 'utf8').toLowerCase();
      return needles
        .filter(n => text.includes(n.toLowerCase()))
        .map(n => `${relative(REPO, path)}: ${n}`);
    });
    expect(hits).toEqual([]);
  });
});
