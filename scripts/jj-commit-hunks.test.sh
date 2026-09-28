#!/bin/sh
# Spec for bin/jj-commit-hunks. Every case builds its own throwaway jj repo under $TMPDIR, so
# nothing here can touch a real working copy.
#
#   sh vscode-ext/progress-harness/scripts/jj-commit-hunks.test.sh
set -u

# Invoked by ABSOLUTE PATH, and the bin/ directory is deliberately NOT added to PATH: that is how
# a worker has to call it, because the plugin's bin/ is not on an agent's PATH.
CMD="$(cd "$(dirname "$0")" && pwd)/jj-commit-hunks"

pass=0
fail=0

ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
no() { fail=$((fail + 1)); printf '  FAIL %s\n     %s\n' "$1" "${2-}"; }

# Scratch files (patches, logs, exit codes) live OUTSIDE the repo on purpose: written inside it
# they show up as untracked files in `jj diff`, and a patch file holding the word LANE-A makes the
# "lane A is no longer pending" assertion pass or fail for the wrong reason.
scratch=$(mktemp -d "${TMPDIR:-/tmp}/jj-commit-hunks-spec-scratch-XXXXXX")

# A repo whose src/shared.ts is committed, then edited by TWO lanes at once: lane A on line 1,
# lane B on line 9. This is the exact shape measured in packages/guide-cli on 2026-09-17.
new_repo() {
  repo=$(mktemp -d "${TMPDIR:-/tmp}/jj-commit-hunks-spec-XXXXXX")
  (
    cd "$repo" || exit 1
    jj git init --colocate > /dev/null 2>&1 || jj init --git > /dev/null 2>&1
    mkdir -p src
    i=1
    : > src/shared.ts
    while [ "$i" -le 9 ]; do
      printf 'export const v%s = %s;\n' "$i" "$i" >> src/shared.ts
      i=$((i + 1))
    done
    jj commit -m base src/shared.ts > /dev/null
    sed -i '' 's/export const v1 = 1;/export const v1 = 111; \/\/ LANE-A/' src/shared.ts
    sed -i '' 's/export const v9 = 9;/export const v9 = 999; \/\/ LANE-B/' src/shared.ts
  ) || return 1
  printf '%s' "$repo"
}

# Lane A's hunk, and nothing else.
mine_patch() {
  cat <<'EOF'
diff --git a/src/shared.ts b/src/shared.ts
--- a/src/shared.ts
+++ b/src/shared.ts
@@ -1,4 +1,4 @@
-export const v1 = 1;
+export const v1 = 111; // LANE-A
 export const v2 = 2;
 export const v3 = 3;
 export const v4 = 4;
EOF
}

echo '§1 the happy path splits one file between two lanes'
repo=$(new_repo)
(
  cd "$repo" || exit 1
  mine_patch > "$scratch/mine.patch"
  "$CMD" -m 'lane A only' --patch "$scratch/mine.patch" src/shared.ts > "$scratch/out.log" 2>&1
  echo "$?" > "$scratch/rc"
)
if [ "$(cat "$scratch/rc")" = 0 ]; then ok 'exits 0'; else no 'exits 0' "rc=$(cat "$scratch/rc"); $(cat "$scratch/out.log")"; fi
landed=$(cd "$repo" && jj diff -r @- --git)
case "$landed" in
  *LANE-A*) ok 'the commit contains lane A' ;;
  *) no 'the commit contains lane A' "$landed" ;;
esac
case "$landed" in
  *LANE-B*) no 'the commit does NOT contain lane B' "$landed" ;;
  *) ok 'the commit does NOT contain lane B' ;;
esac
pending=$(cd "$repo" && jj diff --git)
case "$pending" in
  *LANE-B*) ok 'lane B is still pending in @' ;;
  *) no 'lane B is still pending in @' "$pending" ;;
esac
case "$pending" in
  *LANE-A*) no 'lane A is no longer pending in @' "$pending" ;;
  *) ok 'lane A is no longer pending in @' ;;
esac
rm -rf "$repo"

echo '§2 a patch that does not apply commits nothing and puts the peer back'
repo=$(new_repo)
before=$(cat "$repo/src/shared.ts")
(
  cd "$repo" || exit 1
  printf 'diff --git a/src/shared.ts b/src/shared.ts\n--- a/src/shared.ts\n+++ b/src/shared.ts\n@@ -1,2 +1,2 @@\n-this line does not exist\n+nor does this one\n' > "$scratch/bad.patch"
  "$CMD" -m nope --patch "$scratch/bad.patch" src/shared.ts > "$scratch/out.log" 2>&1
  echo "$?" > "$scratch/rc"
)
if [ "$(cat "$scratch/rc")" = 65 ]; then ok 'exits 65'; else no 'exits 65' "rc=$(cat "$scratch/rc"); $(cat "$scratch/out.log")"; fi
if [ "$(cat "$repo/src/shared.ts")" = "$before" ]; then
  ok 'the mixed working copy is byte-identical afterwards'
else
  no 'the mixed working copy is byte-identical afterwards' "$(cd "$repo" && jj diff --git)"
fi
desc=$(cd "$repo" && jj log -r @- --no-graph -T 'description')
case "$desc" in
  base*) ok 'no commit was created' ;;
  *) no 'no commit was created' "@- is now: $desc" ;;
esac
rm -rf "$repo"

echo '§3 a path with no pending change is refused BEFORE anything is restored'
repo=$(new_repo)
(
  cd "$repo" || exit 1
  printf 'export const untouched = 0;\n' > src/clean.ts
  jj commit -m clean src/clean.ts > /dev/null 2>&1
  mine_patch > "$scratch/mine.patch"
  "$CMD" -m nope --patch "$scratch/mine.patch" src/clean.ts > "$scratch/out.log" 2>&1
  echo "$?" > "$scratch/rc"
)
if [ "$(cat "$scratch/rc")" = 66 ]; then ok 'exits 66'; else no 'exits 66' "rc=$(cat "$scratch/rc"); $(cat "$scratch/out.log")"; fi
case "$(cat "$scratch/out.log")" in
  *'NOTHING TO DO'*) ok 'says NOTHING TO DO' ;;
  *) no 'says NOTHING TO DO' "$(cat "$scratch/out.log")" ;;
esac
rm -rf "$repo"

echo '§4 usage errors are refused without touching the repo'
repo=$(new_repo)
(cd "$repo" && "$CMD" --patch /dev/null src/shared.ts > /dev/null 2>&1; echo "$?" > "$scratch/rc")
if [ "$(cat "$scratch/rc")" = 64 ]; then ok 'a missing -m exits 64'; else no 'a missing -m exits 64' "rc=$(cat "$scratch/rc")"; fi
(cd "$repo" && "$CMD" -m m src/shared.ts > /dev/null 2>&1; echo "$?" > "$scratch/rc")
if [ "$(cat "$scratch/rc")" = 64 ]; then ok 'a missing --patch exits 64'; else no 'a missing --patch exits 64' "rc=$(cat "$scratch/rc")"; fi
(cd "$repo" && "$CMD" -m m --patch /no/such/patch src/shared.ts > /dev/null 2>&1; echo "$?" > "$scratch/rc")
if [ "$(cat "$scratch/rc")" = 64 ]; then ok 'an unreadable patch exits 64'; else no 'an unreadable patch exits 64' "rc=$(cat "$scratch/rc")"; fi
(cd "$repo" && "$CMD" -m m --patch /dev/null > /dev/null 2>&1; echo "$?" > "$scratch/rc")
if [ "$(cat "$scratch/rc")" = 64 ]; then ok 'no paths at all exits 64'; else no 'no paths at all exits 64' "rc=$(cat "$scratch/rc")"; fi
rm -rf "$repo"

rm -rf "$scratch"

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
