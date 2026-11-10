#!/bin/sh
# Proves each done-when section (1)-(10) of the parallel-lanes spec. One log per section in $OUT.
# Usage: sh scripts/parallel-e2e.sh   (from the progress-harness folder)
cd "$(dirname "$0")/.." || exit 2
OUT=${OUT:-/tmp/parallel-e2e}
mkdir -p "$OUT"
fail=0
section() {
  name=$1; shift
  if "$@" > "$OUT/$name.log" 2>&1; then echo "PASS $name"; else echo "FAIL $name (see $OUT/$name.log)"; fail=1; fi
}
vt() { npx vitest run "$@"; }
E2E=src/extension/parallel-e2e.test.ts
SUP=src/extension/task-supervisor.test.ts
LP=src/engine/lane-pool.test.ts
RR=src/engine/resolution-review.test.ts
PG=src/engine/parallel-guard.test.ts

# The bundle the running extension loads carries the parallel-lanes code.
section bundle sh -c 'grep -l "guide-lane-" "$HOME/.vscode/extensions/local.progress-harness-0.1.0/dist/"*.cjs | grep -q .'
section 1-mode   vt $E2E $SUP $LP -t '\(1\)|no recipe|failing recipe|copy-only recipe|setup cost is recorded'
section 2-lanes  vt $E2E $SUP -t '\(2\)|mid-edit|no sync step|landed, not when it is approved|land one at a time'
section 3-clean  vt $SUP $LP -t 'clean landing'
section 4-review vt $RR $LP -t 'involved|review splits|promoted|no covering test|breaking the child|reject|incompatible reopens'
section 5-questions vt $LP -t 'zero linked|three-way'
section 5-outside vt $E2E -t '\(5\)'
section 6-switchoff vt $E2E $SUP $PG -t '\(6\)|hand-back|died mid-hand-back|single conflict|impossible|repair'
section 7-recipe vt $PG -t 'recipe edit'
section 8-orphans vt $SUP -t 'killed lane'
section 9-ui     vt src/extension/brief-system-prompt.test.ts src/webview/parallel-lanes.dom.test.ts -t 'recipe|ON|OFF|parallel'
section 10-guard vt src/engine/isolation-names-no-tool.test.ts src/tracker/recipes/tool-audit.test.ts
exit $fail
