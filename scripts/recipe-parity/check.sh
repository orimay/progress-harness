#!/bin/sh
# Re-runs the check-placement probes and diffs them against the verdicts recorded before the
# hard-coded check paths moved into recipe data. Exit 0 = same verdicts on both trees.
set -e
here=$(cd "$(dirname "$0")" && pwd)
H=$(cd "$here/../.." && pwd)
FA=${FA:-$H/../../apps/focus-assistant}
node --experimental-transform-types "$here/run.ts" "$H" 'test -f src/tracker/checkspace.ts' 'node_modules/.bin/vitest --version' 2>/dev/null | diff "$here/before-harness.jsonl" -
node --experimental-transform-types "$here/run.ts" "$FA" 'test -f apps/pwa/.nuxt/tsconfig.json' 'test -f apps/pwa/package.json' 2>/dev/null | diff "$here/before-focus-assistant.jsonl" -
echo parity-ok
