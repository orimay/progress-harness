#!/usr/bin/env bash
# Tests for bin/jj-show — the wrapper that stops `jj file show` answering "absent" for a path it
# never actually looked for.
#
# Every case runs against a REAL throwaway jj repo built in a temp dir, not a stub: the subject is
# jj's own fileset globbing, so a stubbed `jj` would test nothing. The repo contains one bracketed
# path (`pages/task/[taskId]/relations.tpl.vue`, the shape of every Nuxt dynamic route in this
# monorepo) and one plain one.
#
# §1 is a BASELINE, not a test of the wrapper: it asserts that bare `jj file show` still exits 0
# printing nothing on the bracketed path. The day that stops being true, this helper is obsolete
# and the failure here is how anyone finds out.
#
# Contract under test:
#   - bare jj, bracketed path      → exit 0, EMPTY output (the trap; baseline)
#   - jj-show, bracketed path      → prints the file, exit 0
#   - jj-show, bracketed + missing → exit 66, names the path, says NOT FOUND
#   - jj-show, plain path          → still works, exit 0
#   - jj-show, several paths       → all printed, one missing still fails the run
#   - jj-show with no -r           → exit 64 (the `@` default is the OTHER documented trap)
#   - jj-show, empty file          → exit 0 and a note that it EXISTS and is empty
#   - jj-show outside a jj repo    → jj's own error and code, never 66
set -u

WRAPPER="$(cd "$(dirname "$0")" && pwd)/jj-show"
PASS=0 FAIL=0
BRACKETED='pages/task/[taskId]/relations.tpl.vue'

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

# A repo whose PARENT revision (`@-`) holds the files: that is the revision every before/after
# comparison reads, and the one the 2026-09-04 misreading was against.
setup() {
  TMP=$(mktemp -d)
  mkdir -p "$TMP/repo/pages/task/[taskId]" "$TMP/repo/pages/plain"
  echo '<template>relations</template>' > "$TMP/repo/$BRACKETED"
  echo '<template>plain</template>' > "$TMP/repo/pages/plain/index.vue"
  : > "$TMP/repo/pages/plain/empty.vue"
  (
    cd "$TMP/repo" || exit 1
    jj git init --quiet > /dev/null 2>&1
    jj --config user.name=spec --config user.email=spec@example.invalid \
      commit -m 'fixture' > /dev/null 2>&1
  )
}
teardown() { rm -rf "$TMP"; }

# ── §1 baseline: the trap this wrapper exists for is still live ───────────────
setup
OUT=$(cd "$TMP/repo" && jj file show -r @- "$BRACKETED" 2>&1)
RC=$?
check eq '§1 bare jj on a bracketed path exits 0 — no error to notice' "$RC" 0
check eq '§1 ...and prints NOTHING, which reads exactly like "absent"' "$OUT" ''
OUT=$(cd "$TMP/repo" && jj file show -r @- 'pages/plain/index.vue' 2>&1)
check has '§1 the same bare form is fine on a plain path (so nothing looks broken)' "$OUT" 'plain'
teardown

# ── §2 a bracketed path that EXISTS prints the file ───────────────────────────
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" -r @- "$BRACKETED" 2>&1)
RC=$?
check eq '§2 jj-show on a bracketed path exits 0' "$RC" 0
check has '§2 jj-show on a bracketed path prints the file' "$OUT" 'relations'
teardown

# ── §3 a bracketed path that does NOT exist fails loudly ──────────────────────
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" -r @- 'pages/task/[taskId]/nope.vue' 2>&1)
RC=$?
check eq '§3 a missing path is a non-zero exit, not an empty success' "$RC" 66
check has '§3 the failure names the path' "$OUT" 'pages/task/[taskId]/nope.vue'
check has '§3 the failure says NOT FOUND in words' "$OUT" 'NOT FOUND'
teardown

# ── §4 plain, non-bracketed paths still work ──────────────────────────────────
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" -r @- 'pages/plain/index.vue' 2>&1)
RC=$?
check eq '§4 a plain path exits 0' "$RC" 0
check has '§4 a plain path prints the file' "$OUT" 'plain'
teardown

# ── §5 several paths: everything found is printed, anything missing still fails ─
# The half-success is the shape that cost a wrong conclusion, so a run with one bad path among
# good ones must not come back green just because most of it worked.
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" -r @- "$BRACKETED" 'pages/plain/index.vue' 2>&1)
RC=$?
check eq '§5 several existing paths exit 0' "$RC" 0
check has '§5 ...and the first is printed' "$OUT" 'relations'
check has '§5 ...and so is the second' "$OUT" 'plain'
OUT=$(cd "$TMP/repo" && "$WRAPPER" -r @- "$BRACKETED" 'pages/gone.vue' 2>&1)
RC=$?
check eq '§5 one missing path among good ones still fails the run' "$RC" 66
check has '§5 ...while the good path was still printed' "$OUT" 'relations'
teardown

# ── §6 -r is required ─────────────────────────────────────────────────────────
# Bare `jj file show` defaults to `@` — the working copy including auto-snapshotted edits — so a
# before/after comparison written without -r compares a tree with itself.
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" "$BRACKETED" 2>&1)
RC=$?
check eq '§6 omitting -r is refused, not defaulted to the working copy' "$RC" 64
check has '§6 the refusal shows the usage' "$OUT" 'usage: jj-show -r'
teardown

# ── §7 an empty file is reported as empty, never as absent ────────────────────
setup
OUT=$(cd "$TMP/repo" && "$WRAPPER" -r @- 'pages/plain/empty.vue' 2>&1)
RC=$?
check eq '§7 a genuinely empty file is a success' "$RC" 0
check has '§7 ...and says so, so empty stdout is never read as "absent"' "$OUT" 'EXISTS'
teardown

# ── §8 other jj failures keep their own meaning ───────────────────────────────
# 66 means "that path is not in that revision". Painting every jj error with it would hide the
# real one — a wrong CWD is the most likely, since the repos here are per-package.
setup
OUT=$(cd "$TMP" && "$WRAPPER" -r @- 'pages/plain/index.vue' 2>&1)
RC=$?
check has '§8 outside a jj repo, jj own error reaches the caller' "$OUT" 'no jj repo'
if [ "$RC" -eq 66 ]; then
  FAIL=$((FAIL + 1))
  printf 'FAIL: §8 a non-path failure was mislabelled as NOT FOUND (66)\n'
else
  PASS=$((PASS + 1))
fi
teardown

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
