import { spawnSync } from '../shared/low-priority.ts';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { activeRecipes, NEVER_COPIED } from './checkspace.ts';
import { type CheckResult, runCheck } from './gate.ts';

/**
 * RED BEFORE THE FIX, PROVEN BY A RUN (task mu0nxkk1kqnhzibp1bam).
 *
 * A test that is merely new proves nothing: it may pass with or without the fix. Here the named
 * files go back to their version before the fix commit IN A THROWAWAY COPY of the tree, the test
 * runs and must fail; then the fixed files come back and it must pass. The real tree is never
 * touched, so other lanes are never disturbed.
 */
export interface RedGreen {
  ok: boolean;
  red: CheckResult;
  green: CheckResult | null;
  /** Why it was refused, when it was. */
  refusal?: string;
}

/** The file's content before `fix`, or null when it did not exist there. */
function parentContent(root: string, fix: string, path: string): null | string {
  const [cmd, ...args] = (activeRecipes().vcs.parentFile ?? []).map(a =>
    a.replaceAll('{rev}', fix).replaceAll('{path}', path),
  );
  if (!cmd) throw new Error('no version-control read for a file before a commit (recipe vcs.parentFile is empty)');
  const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...activeRecipes().vcs.env } });
  return r.status === 0 ? r.stdout : null;
}

export function proveRedGreen(root: string, fix: string, check: string, files: string[]): RedGreen {
  const copy = mkdtempSync(join(tmpdir(), 'guide-red-green-'));
  try {
    const skip = new Set([...NEVER_COPIED, 'node_modules', '.guide']);
    cpSync(root, copy, { recursive: true, filter: src => !skip.has(basename(src)) });
    if (existsSync(join(root, 'node_modules')))
      symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));

    for (const f of files) {
      const before = parentContent(root, fix, f);
      const target = join(copy, f);
      if (before === null) rmSync(target, { force: true });
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, before);
      }
    }
    const red = runCheck(check, copy);
    if (red.ok)
      return {
        ok: false,
        red,
        green: null,
        refusal: 'test passed without the fix — it cannot catch the bug it claims to cover',
      };

    for (const f of files) {
      rmSync(join(copy, f), { force: true });
      if (existsSync(join(root, f))) cpSync(join(root, f), join(copy, f));
    }
    const green = runCheck(check, copy);
    if (!green.ok)
      return { ok: false, red, green, refusal: 'test fails with the fix too — red proves nothing' };
    return { ok: true, red, green };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
