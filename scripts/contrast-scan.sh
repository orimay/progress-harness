#!/bin/bash
# WCAG AA contrast scan of the BUILT webview. Runs axe-core's `color-contrast` rule over the board
# in every tab, collapsed and expanded, under each of the three theme classes VS Code puts on
# <body> — and alongside it a resolver of our own (scripts/contrast/audit.js) that composites
# ancestor backgrounds itself, so the nodes axe declines to judge get a real number instead of
# being quietly counted as passes.
#
#   npm run build && bash scripts/contrast-scan.sh
#
# Exits non-zero, and prints the offending pair with its measured ratio, on any failure.
#
# Needs: a built dist/web, python3, and the repo's `bin/playwright-cli` launcher. axe-core is
# fetched into a scratch dir on first run; nothing is added to this package's dependencies.
set -u

PKG="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$PKG/../.." && pwd)"
PW="$ROOT/bin/playwright-cli"
WEB="$PKG/dist/web"
SCRATCH="${TMPDIR:-/tmp}/progress-harness-contrast"
PORT="${CONTRAST_PORT:-8811}"
SESSION="contrast-scan"

[ -f "$WEB/preview.html" ] || { echo "no built preview at $WEB — run \`npm run build\` first" >&2; exit 2; }
[ -x "$PW" ] || { echo "missing $PW" >&2; exit 2; }

mkdir -p "$SCRATCH"
if [ ! -f "$SCRATCH/node_modules/axe-core/axe.min.js" ]; then
  echo "fetching axe-core into $SCRATCH …"
  (cd "$SCRATCH" && npm install axe-core@4.13.0 --no-audit --no-fund --silent) || exit 2
fi

# The scan assets ride along in dist/web so the page can load them same-origin. They are build
# output, so the next `npm run build` clears them; they are removed here too.
cleanup() {
  rm -f "$WEB/axe.min.js" "$WEB/contrast-audit.js" "$WEB/contrast-probe.js"
  [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null
  "$PW" -s=$SESSION close >/dev/null 2>&1
}
trap cleanup EXIT

cp "$SCRATCH/node_modules/axe-core/axe.min.js" "$WEB/axe.min.js"
cp "$PKG/scripts/contrast/audit.js" "$WEB/contrast-audit.js"
cp "$PKG/scripts/contrast/probe.js" "$WEB/contrast-probe.js"

(cd "$WEB" && python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1) &
SERVER_PID=$!
for _ in $(seq 1 20); do
  curl -sf -o /dev/null "http://127.0.0.1:$PORT/preview.html" && break
  sleep 0.25
done

cd "$ROOT"
run() { "$PW" -s=$SESSION run-code "$1" 2>&1 | sed -n '/### Result/,/### Ran/p' | sed '1d;$d'; }

"$PW" -s=$SESSION open "http://127.0.0.1:$PORT/preview.html" >/dev/null 2>&1
sleep 2
run "async (page) => { await page.addScriptTag({ url: 'http://127.0.0.1:$PORT/axe.min.js' }); await page.addScriptTag({ url: 'http://127.0.0.1:$PORT/contrast-audit.js' }); return 1; }" >/dev/null

FAILED=0
for THEME in vscode-dark vscode-light vscode-high-contrast; do
  echo ""
  echo "#### <body class=\"$THEME\">"
  run "async (page) => page.evaluate(t => { document.body.className = t; document.body.setAttribute('data-vscode-theme-kind', t); return t; }, '$THEME')" >/dev/null
  for TAB in Board Flow Tasks Questions Profiles; do
    run "async (page) => page.evaluate(n => { const b = [...document.querySelectorAll('nav button')].find(x => x.textContent.trim().startsWith(n)); b && b.click(); return !!b; }, '$TAB')" >/dev/null
    sleep 1
    for STATE in collapsed expanded; do
      if [ "$STATE" = expanded ]; then
        run "async (page) => page.evaluate(() => { for (const d of document.querySelectorAll('details')) d.open = true; for (const e of document.querySelectorAll('[aria-expanded=\"false\"]')) e.click(); return 1; })" >/dev/null
        sleep 1
      fi
      OUT=$(run "async (page) => page.evaluate(async () => { const r = await window.axe.run(document, { runOnly: { type: 'rule', values: ['color-contrast'] } }); const s = window.__contrastSweep(); return { pass: r.passes.reduce((a,v)=>a+v.nodes.length,0), viol: r.violations.flatMap(v=>v.nodes.map(n=>{const c=(n.any||[]).find(x=>x.data&&x.data.contrastRatio)||{};const d=c.data||{};return d.contrastRatio+':1 need '+d.expectedContrastRatio+' '+d.fgColor+' on '+d.bgColor+' | '+(n.html||'').slice(0,70);})), incomplete: r.incomplete.reduce((a,v)=>a+v.nodes.length,0), swept: s.checked, sweepFails: s.fails.map(f=>f.ratio+':1 need '+f.need+' '+f.fg+' on '+f.bg+' '+f.size+' ['+f.cls+'] '+f.text) }; })")
      echo "$OUT" | TAB="$TAB" STATE="$STATE" node -e "
        let s=''; process.stdin.on('data',d=>s+=d).on('end',()=>{
          const j=JSON.parse(s); const bad=j.viol.length+j.sweepFails.length;
          console.log((bad?'FAIL':'ok  ')+' '+(process.env.TAB+'/'+process.env.STATE).padEnd(20)+
            ' axe '+String(j.pass).padStart(4)+' pass / '+j.viol.length+' violations / '+j.incomplete+' incomplete'+
            ' | resolver '+String(j.swept).padStart(4)+' text nodes / '+j.sweepFails.length+' below AA');
          for (const v of [...j.viol, ...j.sweepFails]) console.log('       '+v);
          process.exit(bad ? 1 : 0);
        });"
      [ ${PIPESTATUS[1]:-0} -ne 0 ] && FAILED=1
    done
  done
done

echo ""
if [ "$FAILED" -ne 0 ]; then echo "WCAG AA contrast: FAILED"; exit 1; fi
echo "WCAG AA contrast: every checked pair passes"
