/**
 * Tiny PATH/executable resolution. Used to locate the `opencode` binary (and any future CLI), out
 * of the sandbox-broken process env that some extension hosts inherit. Falls back to a couple of
 * conventional locations so profiles degrade gracefully.
 */
import { accessSync, constants } from 'fs';
import { join } from 'path';
import { cwd } from 'process';
import { type Recipes, SEED } from '../tracker/recipes/seed.ts';

export function resolveExecutable(name: string, r: Recipes = SEED): null | string {
  const candidates: string[] = [];
  const pathEnv = (process.env.PATH ?? '').split(':').filter(Boolean);
  for (const dir of pathEnv) candidates.push(join(dir, name));

  const home = process.env.HOME;
  if (home) {
    for (const dir of r.homeBinDirs) candidates.push(join(home, dir, name));
  }
  // Conventional multi-user locations (e.g. Homebrew on Apple Silicon).
  candidates.push(join('/opt/homebrew', 'bin', name), join('/usr/local', 'bin', name));
  // Best-effort fallback into this repo, in case a vendored copy exists.
  try {
    candidates.push(join(cwd(), 'node_modules', '.bin', name));
  } catch {
    /* cwd may be unavailable in sandboxed hosts */
  }

  for (const p of candidates) {
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* not here */
    }
  }
  return null;
}
