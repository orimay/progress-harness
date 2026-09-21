import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Spec for `scripts/vp-test` — the pty wrapper the tracker's `complete` help and `gate.ts` send
 * every vitest check through, and therefore the thing standing between a run that never happened
 * and a completion that claims it did.
 *
 * It lives beside the tracker because the tracker is what NAMES it: the `complete` help topic in
 * `step.ts`, the composing hint on the `complete` page, and `unreportedTestRun` in `gate.ts` all
 * print the path, and this suite is what runs on every harness change. The script itself is at the
 * REPO ROOT, not in this package's `scripts/`, because it is generic — `apps/pwa` uses it too (see
 * that script's header).
 *
 * Every case runs the wrapper REDIRECTED (`spawnSync` on a pipe), because the non-tty invocation
 * is the whole subject: it is what an agent types to capture a long log and what `runCheck` does
 * to every completion check. `vpx` is stubbed on PATH, so the cases are about the WRAPPER and not
 * about any real suite — the no-summary stub reproduces the documented false green (exit 0, prints
 * nothing) without needing a vite-plus version that still has it.
 *
 * The two guards the wrapper exists for:
 *   - it ATTACHES A PTY, so `vp test` cannot exit 0 having run nothing, and refuses (65) a run
 *     that printed no summary despite the pty;
 *   - it REFUSES A NAMED TEST FILE THAT DOES NOT EXIST, because vitest drops an unmatched path
 *     silently and prints a green summary for the siblings that did match.
 */

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'scripts', 'vp-test');

/** `script` and `mktemp` are what the wrapper is built on, resolved against the REAL PATH before
 * the fixture narrows it — a lookup falling through to the stub dir would "pass" the refusal cases
 * for the wrong reason. */
const REAL_TOOLS = ['script', 'mktemp', 'cat', 'grep', 'rm', 'sh'].map(tool => {
  const found = spawnSync('command', ['-v', tool], { encoding: 'utf8', shell: true });
  return [tool, found.stdout.trim()] as const;
});

let dir = '';

/** Write a fake `vpx` that runs `body` and exits `code`, recording the argv it was handed. */
function stubVpx(body: string, code: number): void {
  const path = join(dir, 'bin', 'vpx');
  writeFileSync(path, `#!/bin/sh\nprintf '%s' "$*" > "${dir}/argv"\n${body}\nexit ${code}\n`);
  chmodSync(path, 0o755);
}

/** Run the wrapper on a pipe, exactly as a completion check does. */
function run(...args: string[]) {
  const result = spawnSync(join(dir, 'vp-test'), args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:/usr/bin:/bin` },
  });
  return { code: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

function argv(): string {
  try {
    return readFileSync(join(dir, 'argv'), 'utf8');
  } catch {
    return '';
  }
}

beforeEach(() => {
  // Relative arguments are resolved against the CWD by the missing-path guard, so each case gets
  // its own tree and runs from inside it.
  dir = mkdtempSync(join(tmpdir(), 'harness-vp-test-'));
  mkdirSync(join(dir, 'bin'));
  const wrapper = join(dir, 'vp-test');
  writeFileSync(wrapper, readFileSync(SCRIPT, 'utf8'));
  chmodSync(wrapper, 0o755);
  for (const [tool, path] of REAL_TOOLS) {
    if (path !== '') writeFileSync(join(dir, 'bin', tool), `#!/bin/sh\nexec ${path} "$@"\n`);
  }
  for (const [tool] of REAL_TOOLS) chmodSync(join(dir, 'bin', tool), 0o755);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('vp-test attaches a pty', () => {
  it('gives the runner a tty even though its own stdout is a pipe', () => {
    // The direct proof: the stub asks `[ -t 1 ]` about the stdout IT was handed. Without the
    // `script` wrapping it would see the pipe this test spawned it on.
    stubVpx(`if [ -t 1 ]; then echo TTY; else echo NOTTY; fi\necho ' Test Files  1 passed (1)'`, 0);
    const { code, out } = run('--run', '--project', 'unit');
    expect(out).toContain('TTY');
    expect(out).not.toContain('NOTTY');
    expect(code).toBe(0);
  });

  it('lets the summary reach the redirected output', () => {
    stubVpx(`echo ' Test Files  2 passed (2)'`, 0);
    const { code, out } = run('--run');
    expect(out).toContain('Test Files  2 passed (2)');
    expect(code).toBe(0);
  });

  it('refuses a runner that exits 0 printing no summary', () => {
    // The false green the pty exists for: with the pty already attached, no summary means the run
    // really did not happen, so exit 0 must not survive.
    stubVpx('true', 0);
    const { code, out } = run('--run');
    expect(code).toBe(65);
    expect(out).toContain('REFUSING');
    expect(out).toContain('needs a pty');
  });

  it('leaves a real failure its own exit code', () => {
    stubVpx(`echo ' Test Files  1 failed (1)'`, 1);
    const { code, out } = run('--run');
    expect(code).toBe(1);
    expect(out).not.toContain('REFUSING');
  });

  it('never invents 65 over a crash that already failed', () => {
    stubVpx('echo "config load failed" >&2', 2);
    expect(run('--run').code).toBe(2);
  });

  it('hands `vp test` the caller arguments verbatim', () => {
    // A wrapper that swallowed its arguments would run the WHOLE suite while the caller believed
    // it had named one file — a quieter version of the same lie.
    writeFileSync(join(dir, 'foo.test.ts'), '');
    stubVpx(`echo ' Test Files  1 passed (1)'`, 0);
    run('--run', 'foo.test.ts');
    expect(argv()).toBe('vp test --run foo.test.ts');
  });
});

describe('vp-test refuses a named test file that does not exist', () => {
  beforeEach(() => {
    mkdirSync(join(dir, 'app', 'pages'), { recursive: true });
    writeFileSync(join(dir, 'app', 'pages', 'real.test.ts'), '');
  });

  it('refuses the partial match vitest would report as green', () => {
    // Measured on vitest 4.1.9: naming two real files plus one missing exits 0 with a wholly
    // normal `Test Files  2 passed (2)` and no mention of the third path. The summary check cannot
    // see that — it is byte-for-byte an honest one — so it is caught here, by existence.
    stubVpx(`echo ' Test Files  2 passed (2)'`, 0);
    const { code, out } = run('--run', 'app/pages/real.test.ts', 'app/pages/gone.test.ts');
    expect(code).toBe(65);
    expect(out).toContain('app/pages/gone.test.ts');
    expect(out).not.toContain('syntax error');
  });

  it('refuses BEFORE spending the run', () => {
    stubVpx(`echo ' Test Files  2 passed (2)'`, 0);
    run('--run', 'app/pages/real.test.ts', 'app/pages/gone.test.ts');
    expect(argv()).toBe('');
  });

  it('leaves the all-missing case to vitest, which already fails loudly', () => {
    // Nothing is silently dropped when nothing matches: vitest echoes a `filter:` line naming every
    // path and exits 1. A 65 here would only replace an honest failure with a different one.
    stubVpx(`echo 'No test files found, exiting with code 1'`, 1);
    const { code } = run('--run', 'app/pages/nope-a.test.ts', 'app/pages/nope-b.test.ts');
    expect(argv()).toBe('vp test --run app/pages/nope-a.test.ts app/pages/nope-b.test.ts');
    expect(code).toBe(1);
  });

  it.each([
    ['a directory', ['--run', 'app/pages']],
    ['a suffix filter with no existing parent', ['--run', 'pages/real.test.ts']],
    ['a path-shaped flag value', ['--run', '-t', 'app/pages/nope.test.ts']],
    ['a value-taking flag', ['--run', '--project', 'unit']],
  ])('does not refuse %s', (_label, args) => {
    // Conservative on purpose: a false refusal blocks real work, a miss only leaves today's
    // behaviour. A vitest positional is a substring filter, not a path.
    stubVpx(`echo ' Test Files  1 passed (1)'`, 0);
    expect(run(...args).code).toBe(0);
  });
});
