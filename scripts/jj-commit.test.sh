#!/usr/bin/env bash
# Tests for bin/jj-commit — the wrapper that stops `jj commit` / `jj squash` leaving a path behind
# and calling it a success.
#
# Every case runs against a REAL throwaway jj repo built in a temp dir, not a stub: the subject is
# jj's own fileset globbing, so a stubbed `jj` would test nothing. Each repo contains one bracketed
# path (`pages/task/[taskId]/relations.test.ts`, the shape of every Nuxt dynamic route in this
# monorepo) and plain ones alongside it.
#
# §1 is a BASELINE, not a test of the wrapper: it asserts that bare `jj commit` still exits 0 and
# silently DROPS a bracketed path, and that bare `jj squash` still says `Nothing changed.` and
# exits 0. The day either stops being true, this helper is obsolete and the failure here is how
# anyone finds out.
#
# Contract under test:
#   - bare jj commit, bracketed path   → exit 0, path NOT in the commit, still dirty (the trap)
#   - bare jj squash, bracketed path   → exit 0, `Nothing changed.`, still dirty (the trap)
#   - jj-commit -m, bracketed + plain  → exit 0, both land, working copy clean, says "verified"
#   - jj-commit -m, plain path only    → exit 0, lands
#   - jj-commit, a path that does not land → exit 65, names it, prints the squash recovery line
#   - jj-commit --into <rev>, bracketed   → exit 0, leaves the working copy, lands in <rev>
#   - jj-commit with no -m / no paths / -m together with --into → exit 64, nothing committed
#   - jj-commit, path with no pending change → exit 66 BEFORE running jj, nothing committed
#   - jj-commit, a whole path list joined into ONE argument (the zsh no-word-split trap) → exit 66
#     with its own diagnostic; a misspelled path that merely CONTAINS a space keeps the ordinary one
#   - jj-commit outside a jj repo      → jj's own error and code, never 65 or 66
set -u

WRAPPER="$(cd "$(dirname "$0")" && pwd)/jj-commit"
PASS=0 FAIL=0
BRACKETED='pages/task/[taskId]/relations.test.ts'

check() { # check eq|has <label> <actual> <expected>
  mode=$1
  shift
  if [ "$mode" = eq ]; then
    if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); else
      FAIL=$((FAIL + 1))
      printf 'FAIL: %s\n  expected: %s\n  actual:   %s\n' "$1" "$3" "$2"
    fi
  else
    case "$2" in
      *"$3"*) PASS=$((PASS + 1)) ;;
      *)
        FAIL=$((FAIL + 1))
        printf 'FAIL: %s\n  expected to contain: %s\n  actual:\n%s\n' "$1" "$3" "$2"
        ;;
    esac
  fi
}
no() { # no has <label> <actual> <unexpected>
  shift
  case "$2" in
    *"$3"*)
      FAIL=$((FAIL + 1))
      printf 'FAIL: %s\n  expected NOT to contain: %s\n  actual:\n%s\n' "$1" "$3" "$2"
      ;;
    *) PASS=$((PASS + 1)) ;;
  esac
}

# A repo with a committed base revision and all three files dirty in the working copy — the state
# every "commit what I just wrote" call starts from. The identity goes in the REPO config, not a
# `--config` flag, because the wrapper runs jj itself.
setup() {
  TMP=$(mktemp -d)
  mkdir -p "$TMP/repo/pages/task/[taskId]" "$TMP/repo/pages/plain" "$TMP/repo/sub/deep"
  echo one > "$TMP/repo/$BRACKETED"
  echo one > "$TMP/repo/pages/plain/index.vue"
  echo one > "$TMP/repo/sub/deep/thing.ts"
  (
    cd "$TMP/repo" || exit 1
    jj git init --quiet > /dev/null 2>&1
    jj config set --repo user.name spec > /dev/null 2>&1
    jj config set --repo user.email spec@example.invalid > /dev/null 2>&1
    jj commit -m base > /dev/null 2>&1
    echo two > "$BRACKETED"
    echo two > pages/plain/index.vue
    echo two > sub/deep/thing.ts
  )
}
teardown() { rm -rf "$TMP"; }

# ── §1 baseline: the trap this wrapper exists for is still live ───────────────
setup
OUT=$(cd "$TMP/repo" && jj commit -m bare "$BRACKETED" 'pages/plain/index.vue' 2>&1)
RC=$?
check eq '§1 bare jj commit with a bracketed path exits 0 — no error to notice' "$RC" 0
LANDED=$(cd "$TMP/repo" && jj diff -r @- --name-only)
check has '§1 the plain path did land, so the commit looks fine' "$LANDED" 'pages/plain/index.vue'
no has '§1 ...but the bracketed path was silently DROPPED from the commit' "$LANDED" '[taskId]'
STILL=$(cd "$TMP/repo" && jj status)
check has '§1 ...and is still sitting in the working copy' "$STILL" "$BRACKETED"
OUT=$(cd "$TMP/repo" && jj squash --into @- "$BRACKETED" 2>&1)
RC=$?
check eq '§1 bare jj squash with a bracketed path also exits 0' "$RC" 0
check has '§1 ...saying only "Nothing changed."' "$OUT" 'Nothing changed'
teardown

# ── §2 the all-landed case: bracketed and plain together ──────────────────────
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" -m 'all of them' "$BRACKETED" 'pages/plain/index.vue' 2>&1)
RC=$?
check eq '§2 jj-commit with a bracketed path exits 0' "$RC" 0
check has '§2 ...and says it VERIFIED the landed set, not merely that jj was happy' "$OUT" 'verified'
check has '§2 ...counting every path it was given' "$OUT" 'all 2 path(s)'
LANDED=$(cd "$TMP/repo" && jj diff -r @- --name-only)
check has '§2 the bracketed path really is in the commit' "$LANDED" '[taskId]'
check has '§2 ...and so is the plain one' "$LANDED" 'pages/plain/index.vue'
LEFT=$(cd "$TMP/repo" && jj diff -r @ --name-only)
no has '§2 nothing was left behind in the working copy' "$LEFT" '[taskId]'
teardown

# ── §3 a plain, non-bracketed path on its own still works ─────────────────────
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" -m 'plain' 'pages/plain/index.vue' 2>&1)
RC=$?
check eq '§3 a plain path exits 0' "$RC" 0
check has '§3 a plain path is verified too' "$OUT" 'all 1 path(s)'
LANDED=$(cd "$TMP/repo" && jj diff -r @- --name-only)
check has '§3 the plain path is in the commit' "$LANDED" 'pages/plain/index.vue'
teardown

# ── §4 one path missing → non-zero, named, with the recovery command ──────────
# Induced by real jj behaviour, not a stub: squashing a REVERT of a file into the revision that
# introduced it cancels the file out of that revision's diff, so it neither stays pending nor
# appears in the target. That is exactly the shape a dropped path leaves behind, and the reason
# the check is "did this path land" rather than "did jj exit 0".
setup
(
  cd "$TMP/repo" || exit 1
  jj commit -m mid > /dev/null 2>&1 # base -> mid: both files now "two"
  echo one > "$BRACKETED"           # revert: cancels out of mid's diff
  echo three > pages/plain/index.vue
)
OUT=$(cd "$TMP/repo" && "$WRAPPER" --into @- "$BRACKETED" 'pages/plain/index.vue' 2>&1)
RC=$?
check eq '§4 a path that did not land is exit 65, not a green run' "$RC" 65
check has '§4 the failure says PARTIAL in words' "$OUT" 'PARTIAL'
check has '§4 the failure NAMES the path that did not land' "$OUT" "$BRACKETED"
no has '§4 ...and does not accuse the path that did land' "$OUT" 'pages/plain/index.vue"'
check has '§4 the failure prints the quoted squash line that recovers it' "$OUT" "jj squash --into @- 'file:\"$BRACKETED\"'"
teardown

# ── §5 the squash verb takes the same path safely ─────────────────────────────
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" --into @- "$BRACKETED" 2>&1)
RC=$?
check eq '§5 jj-commit --into with a bracketed path exits 0' "$RC" 0
check has '§5 ...and verifies the squash landed' "$OUT" 'verified'
LEFT=$(cd "$TMP/repo" && jj diff -r @ --name-only)
no has '§5 the bracketed path left the working copy' "$LEFT" '[taskId]'
LANDED=$(cd "$TMP/repo" && jj diff -r @- --name-only)
check has '§5 ...and is in the destination revision' "$LANDED" '[taskId]'
teardown

# ── §6 usage errors refuse before touching the repo ───────────────────────────
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" 'pages/plain/index.vue' 2>&1)
RC=$?
check eq '§6 omitting -m is refused, never committed with an empty message' "$RC" 64
check has '§6 the refusal shows the usage' "$OUT" 'usage: jj-commit -m'
OUT=$(cd "$TMP/repo" && "$WRAPPER" -m 'no paths' 2>&1)
check eq '§6 a message with no paths is refused, not a commit of everything' "$?" 64
OUT=$(cd "$TMP/repo" && "$WRAPPER" -m 'both' --into @- 'pages/plain/index.vue' 2>&1)
check eq '§6 -m together with --into is refused rather than half-honoured' "$?" 64
DESC=$(cd "$TMP/repo" && jj log -r @- --no-graph -T 'description')
check has '§6 after all three refusals the repo is untouched' "$DESC" 'base'
teardown

# ── §7 a path with no pending change is refused BEFORE jj runs ────────────────
# Left as a note-and-continue it would be the same silent no-op in another costume: a typo'd path
# would produce a commit that does not contain what you asked for.
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" -m 'typo' 'pages/plain/indx.vue' 2>&1)
RC=$?
check eq '§7 a path with nothing pending is exit 66' "$RC" 66
check has '§7 ...says NOTHING TO DO' "$OUT" 'NOTHING TO DO'
check has '§7 ...names the path' "$OUT" 'pages/plain/indx.vue'
DESC=$(cd "$TMP/repo" && jj log -r @- --no-graph -T 'description')
check has '§7 ...and made no commit at all' "$DESC" 'base'
teardown

# ── §8 other jj failures keep their own meaning ───────────────────────────────
# 65 and 66 are this helper's own words. Painting a wrong CWD with either would hide the real
# problem, and a wrong CWD is the most likely one since the repos here are per-package.
setup
OUT=$(cd "$TMP" && "$WRAPPER" -m 'outside' 'repo/pages/plain/index.vue' 2>&1)
RC=$?
check has '§8 outside a jj repo, jj own error reaches the caller' "$OUT" 'no jj repo'
if [ "$RC" -eq 65 ] || [ "$RC" -eq 66 ]; then
  FAIL=$((FAIL + 1))
  printf 'FAIL: §8 a non-path failure was mislabelled as PARTIAL/NOTHING TO DO (%s)\n' "$RC"
else
  PASS=$((PASS + 1))
fi
teardown

# ── §9 a whole path list arriving as ONE argument gets its own diagnostic ─────
# The zsh word-split trap, measured 2026-09-04 on task 4uub1basnj1hf7ifzu53: 58 correct paths in an
# unquoted shell variable arrive as argv[1] (zsh does not word-split an unquoted expansion), the
# pre-flight probe fails on the blob, and exit 66 used to say "misspelled" about paths that were all
# correct. Fixed under task tdfpvpnjv7ybt5306dr3. The guard must be narrow: a legitimate path CAN
# contain a space, so "contains whitespace" is not enough — the second half of this section is the
# falsification, run in a repo that really has a spaced path.
setup
JOINED="$BRACKETED pages/plain/index.vue sub/deep/thing.ts"
OUT=$(cd "$TMP/repo" && "$WRAPPER" -m 'joined' "$JOINED" 2>&1)
RC=$?
check eq '§9 a joined path list is still refused BEFORE jj runs, exit 66' "$RC" 66
check has '§9 ...with its own headline, not the misspelling one' "$OUT" 'ONE ARGUMENT, MANY PATHS'
check has '§9 ...naming zsh word-splitting as the cause' "$OUT" 'zsh does NOT word-split'
check has '§9 ...and giving the xargs form that works' "$OUT" 'xargs jj-commit -m "$MSG" < paths.txt'
check has '§9 ...counting the pieces that really are pending' "$OUT" '3 of its 3'
no has '§9 ...and not blaming a typo' "$OUT" 'is misspelled'
DESC=$(cd "$TMP/repo" && jj log -r @- --no-graph -T 'description')
check has '§9 ...having committed nothing' "$DESC" 'base'
teardown

# The falsification: one real path that contains a space, misspelled. Its whitespace pieces are not
# themselves pending paths, so it must keep the ORDINARY message.
setup
SPACED='pages/plain/two words.vue'
(
  cd "$TMP/repo" || exit 1
  echo two > "$SPACED"
)
OUT=$(cd "$TMP/repo" && "$WRAPPER" -m 'spaced ok' "$SPACED" 2>&1)
check eq '§9 a real path containing a space commits normally' "$?" 0
OUT=$(cd "$TMP/repo" && "$WRAPPER" -m 'spaced typo' 'pages/plain/two wrods.vue' 2>&1)
RC=$?
check eq '§9 a MISSPELLED spaced path is still exit 66' "$RC" 66
check has '§9 ...and still reads as a misspelling, not as a joined list' "$OUT" 'NOTHING TO DO'
check has '§9 ...naming the path it could not find' "$OUT" 'pages/plain/two wrods.vue'
no has '§9 ...not hijacked by the word-split diagnostic' "$OUT" 'ONE ARGUMENT, MANY PATHS'
teardown

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
