#!/bin/sh
# Re-runs the check-placement probes and diffs them against the verdicts recorded before the
# hard-coded check paths moved into recipe data. Exit 0 = same verdicts on both trees.
# Usage: check.sh [<other-tree> <probe> <probe>] — the second tree and its probes are the caller's;
# before-other.jsonl holds the verdicts recorded for them.
set -e
here=$(cd "$(dirname "$0")" && pwd)
H=$(cd "$here/../.." && pwd)
node --experimental-transform-types "$here/run.ts" "$H" 'test -f src/tracker/checkspace.ts' 'node_modules/.bin/vitest --version' 2>/dev/null | diff "$here/before-harness.jsonl" -
if [ -n "$1" ]; then
  node --experimental-transform-types "$here/run.ts" "$1" "$2" "$3" 2>/dev/null | diff "$here/before-other.jsonl" -
fi
echo parity-ok
