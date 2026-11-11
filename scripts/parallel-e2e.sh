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
SP=src/engine/lane-pool-safe-points.test.ts
LQ=src/engine/lane-questions-surface.test.ts
PB=src/engine/parallel-brief.test.ts
IR=src/engine/isolation-recipe.test.ts

# The bundle the running extension loads carries the parallel-lanes code.
section bundle sh -c 'D="$HOME/.vscode/extensions/local.progress-harness-0.1.0/dist"; for s in guide-lane- "no passing self-test recorded" "Yours to improve" "lane question, shared by" "step failed:"; do grep -lF "$s" "$D/"*.cjs | grep -q . || { echo "bundle lacks: $s"; exit 1; }; done'
section 1-mode   vt $E2E $SUP $LP $IR $PG -t '\(1\)|no recipe|failing recipe|copy-only recipe|setup cost is recorded|self-test pass on record|impossible verdict'
section 2-lanes  vt $E2E $SUP $SP -t '\(2\)|safe-point|reuse step|mid-edit|no sync step|landed, not when it is approved|land one at a time'
section 3-clean  vt $SUP $LP $SP -t 'clean landing|recorded proof check'
section 4-review vt $RR $LP -t 'involved|review splits|promoted|no covering test|breaking the child|reject|incompatible reopens'
section 5-questions vt $LP $LQ -t 'zero linked|three-way|lane question|held'
section 5-outside vt $E2E -t '\(5\)'
section 6-switchoff vt $E2E $SUP $PG $SP -t '\(6\)|hand-back|died mid-hand-back|single conflict|impossible|repair|step that exits non-zero|teardown step|dead weave'
section 7-recipe vt $PG $PB -t 'recipe edit|impossible verdict|recipe'
section 8-orphans vt $SUP $SP -t 'killed lane|dead lane space'
section 9-ui     vt src/extension/brief-system-prompt.test.ts src/webview/parallel-lanes.dom.test.ts $PB -t 'recipe|ON|OFF|parallel'
section 10-guard vt src/engine/isolation-names-no-tool.test.ts src/tracker/recipes/tool-audit.test.ts
exit $fail
