#!/usr/bin/env bash
# test-strict: run this package's vitest suite, and exit 0 ONLY when the run provably
# finished green. Also judges an ALREADY-CAPTURED log, which is the whole point of it.
#
# WRITTEN HERE, NOT COPIED. `packages/guide-cli/scripts/bun-test-strict.sh` is the same
# idea for `bun test`, and the tracker's `complete` help used to send every worker there.
# That package is frozen and expected to be deleted (root `CLAUDE.md` section 5), so the
# live tracker may not depend on it. A byte copy would not have worked anyway: that one
# judges Bun's `Ran N tests across M files.` summary and Bun's teardown panic, and THIS
# package runs vitest (`vitest.config.ts`, `npm test` -> `scripts/run-tests.mjs`), whose
# output carries neither. Everything below is the vitest reading of the same contract;
# the exit codes are kept identical so the two scripts stay one vocabulary.
#
# Usage:
#   scripts/test-strict.sh <vitest args...>              # run, then judge the output
#   scripts/test-strict.sh --verdict-only <log> [--full] # judge an already-captured log
#
# `--verdict-only` exists so the WHOLE suite can gate a completion. `{"page":"complete"}`
# executes its `check` under a hard 600s ceiling, and a suite past that cannot BE the check
# (task 8mtljl5n0rwrb8h09h6n). Instead the worker runs the suite themselves, with no clock on
# them, and the check judges the log in milliseconds. That only means anything if the log is
# held to the two things a live run gets for free:
#   - it must describe the CURRENT tree  -> the staleness guard below (exit 7)
#   - it must describe the WHOLE suite   -> `--full` (exit 8)
# Without those, a log from yesterday's tree, or from a three-file run, reads exactly like a
# green full-suite run - which is the silent narrowing this flag is supposed to prevent.
#
# Exit codes:
#   0  summary line present, 0 failed, no crash banner, vitest exited 0
#   2  crash banner present (even if the summary claims all passed)
#   3  summary line ABSENT (run aborted, never started, or the file filter matched nothing)
#   4  summary reports a non-zero failed count
#   5  summary looks green but vitest itself exited non-zero
#   6  usage error
#   7  --verdict-only: the log is STALE - a source file changed after the run
#   8  --verdict-only --full: the run covered fewer files than the suite has
#
# Spec: src/tracker/test-strict.test.ts.
set -u

readonly EXIT_OK=0
readonly EXIT_PANIC=2
readonly EXIT_NO_SUMMARY=3
readonly EXIT_FAILED_TESTS=4
readonly EXIT_BAD_STATUS=5
readonly EXIT_USAGE=6
readonly EXIT_STALE=7
readonly EXIT_PARTIAL=8

readonly PKG_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# vitest's end-of-run file line, e.g. " Test Files  3 passed (3)" or
# " Test Files  1 failed | 2 passed (3)". The parenthesised total is the file count.
readonly SUMMARY_RE='^[[:space:]]*Test Files[[:space:]]+.*\([0-9]+\)'
# The matching test-level line, " Tests  91 passed (91)". Read for the failed count only:
# a run can abort after printing neither, and file-level failures are the ones that decide.
readonly TESTS_RE='^[[:space:]]*Tests[[:space:]]+'
# Either summary line, in vitest's " N failed | M passed (T)" shape.
readonly FAILED_RE='[0-9]+ failed'
# Crashes vitest cannot summarise: a worker dying takes the counts with it, so a log can end
# mid-run with no summary at all, or - worse - with a green one printed before the banner.
# Kept to banners the RUNTIME emits, never wording a test could print itself.
readonly PANIC_RE='Segmentation fault|FATAL ERROR:|JavaScript heap out of memory|Unhandled Errors|Vitest caught [0-9]+ unhandled error'
# What vitest prints when a positional filter selects nothing. It exits 1 and prints no
# summary, so the missing-summary guard would catch it anyway - this names the cause.
readonly NO_MATCH_RE='No test files found'

# verdict <log> <vitest-exit-status> [defer-ok]
# `defer-ok` suppresses the closing OK line so a caller with further guards to run can have the
# LAST line be its own - every guard below turns on `tail -1` of a failed run reading as a
# failure, and an OK line printed above a later FAIL is its own trap.
verdict() {
  local log="$1" run_status="$2" defer_ok="${3:-}"

  if grep -qE "$PANIC_RE" "$log"; then
    grep -nE "$PANIC_RE" "$log" | head -5 >&2
    echo "test-strict: FAIL - runtime crash banner in output (vitest exit=${run_status})" >&2
    return $EXIT_PANIC
  fi

  if grep -qE "$NO_MATCH_RE" "$log"; then
    grep -nE "$NO_MATCH_RE" "$log" | head -3 >&2
    echo "test-strict: FAIL - the test filter matched NO test files; nothing ran (vitest exit=${run_status})" >&2
    return $EXIT_NO_SUMMARY
  fi

  if ! grep -qE "$SUMMARY_RE" "$log"; then
    echo "test-strict: FAIL - no 'Test Files  N passed (N)' summary line; the run did not finish (vitest exit=${run_status})" >&2
    return $EXIT_NO_SUMMARY
  fi

  # Both summary lines, so a run whose FILES all loaded but whose tests failed is still red.
  # Largest count wins: the two disagree by construction (files vs tests) and either being
  # non-zero is a failure.
  local fails
  fails=$(
    { grep -E "$SUMMARY_RE" "$log" | tail -1; grep -E "$TESTS_RE" "$log" | tail -1; } |
      grep -oE "$FAILED_RE" | grep -oE '[0-9]+' | sort -rn | head -1
  )
  if [ -n "${fails:-}" ] && [ "$fails" -ne 0 ]; then
    echo "test-strict: FAIL - ${fails} failing test(s)" >&2
    return $EXIT_FAILED_TESTS
  fi

  if [ "$run_status" -ne 0 ]; then
    echo "test-strict: FAIL - summary is green but vitest exited ${run_status}" >&2
    return $EXIT_BAD_STATUS
  fi

  [ -n "$defer_ok" ] || echo "test-strict: OK - $(grep -E "$SUMMARY_RE" "$log" | tail -1 | sed 's/^[[:space:]]*//')" >&2
  return $EXIT_OK
}

# A log describes the tree as it was WHEN THE RUN STARTED. Anything under src/ or scripts/
# touched since then is untested by it, so the log no longer stands for the working tree and
# the check that reads it proves nothing. mtime comparison only: `find -newer` is mtime-vs-mtime,
# needs no clock and no configured window, and an old log on an untouched tree is still a true
# statement about that tree. It does NOT see a dependency or vitest-version change - re-run the
# suite after either.
staleness() {
  local log="$1" newer
  newer=$(find "$PKG_ROOT/src" "$PKG_ROOT/scripts" -type f -newer "$log" -print 2>/dev/null | head -5)
  if [ -n "$newer" ]; then
    printf '%s\n' "$newer" >&2
    echo "test-strict: FAIL - the log is STALE: the file(s) above changed after the run finished; re-run the suite" >&2
    return $EXIT_STALE
  fi
  return 0
}

# --full: the summary must account for every test file on disk. A three-file run prints a
# perfectly green summary too, and telling the two apart by reading is exactly the narrowing this
# guard exists to catch. Counted off the filesystem rather than pinned to a number, so adding a
# test file cannot leave a stale figure behind - every `*.test.*` under src/ is inside one of the
# five include globs in `vitest.config.ts`, so the two counts are the same question.
scope() {
  local log="$1" ran expected
  ran=$(grep -E "$SUMMARY_RE" "$log" | tail -1 | grep -oE '\([0-9]+\)' | tail -1 | tr -d '()')
  expected=$(find "$PKG_ROOT/src" -type f \( -name '*.test.*' -o -name '*.spec.*' \) | wc -l | tr -d ' ')
  if [ -z "${ran:-}" ] || [ "$ran" -lt "$expected" ]; then
    echo "test-strict: FAIL - PARTIAL run: the summary covers ${ran:-0} file(s) but src/ holds ${expected} test file(s); --full wants the whole suite" >&2
    return $EXIT_PARTIAL
  fi
  return 0
}

if [ "${1:-}" = "--verdict-only" ]; then
  if [ -z "${2:-}" ] || [ ! -f "$2" ]; then
    echo "test-strict: usage: $0 --verdict-only <log-file> [--full]" >&2
    exit $EXIT_USAGE
  fi
  if [ -n "${3:-}" ] && [ "$3" != '--full' ]; then
    echo "test-strict: usage: $0 --verdict-only <log-file> [--full]" >&2
    exit $EXIT_USAGE
  fi
  # A captured log carries no exit status of its own; judge the text alone.
  # Content first: a log full of failures is a more useful verdict than "it is stale".
  verdict "$2" 0 defer-ok || exit $?
  staleness "$2" || exit $?
  if [ "${3:-}" = '--full' ]; then scope "$2" || exit $?; fi
  echo "test-strict: OK - $(grep -E "$SUMMARY_RE" "$2" | tail -1 | sed 's/^[[:space:]]*//')" >&2
  exit $EXIT_OK
fi

log="${TEST_STRICT_LOG:-$(mktemp -t test-strict)}"

# Progress: with stdout not a tty, vitest's DEFAULT reporter prints nothing at all until the run
# ends - no per-file line, no per-test line - so a backgrounded run of this package's slow suites
# is a blind wait (measured, vitest 5.0.0). `--reporter=dot` still emits one character per test
# through a pipe, and leaves the failure diagnostics, the `N failed` counts and both summary lines
# unchanged. Added only when the caller has not chosen a reporter of their own.
dots='--reporter=dot'
for arg in "$@"; do
  case "$arg" in
    --reporter | --reporter=*) dots='' ;;
  esac
done

# `run-tests.mjs` is `npm test`: it puts a node >= 20 in front of PATH before exec'ing vitest,
# because the node first on PATH in a plain shell is v16 and vitest 5 dies there before collecting
# anything - a failure that reads exactly like a broken suite. Going through it means this wrapper
# cannot be the thing that reintroduces that trap.
# `tee` streams while still leaving verdict() a log to judge; the status that matters is vitest's,
# i.e. PIPESTATUS[0] - plain `$?` here would be tee's and exit 5 ("summary green, vitest exited
# non-zero") could never fire again.
if [ -n "$dots" ]; then
  node "$PKG_ROOT/scripts/run-tests.mjs" "$dots" "$@" 2>&1 | tee "$log"
else
  node "$PKG_ROOT/scripts/run-tests.mjs" "$@" 2>&1 | tee "$log"
fi
status=${PIPESTATUS[0]}
echo "test-strict: log at $log" >&2
verdict "$log" "$status"
exit $?
