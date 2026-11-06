import { runCheckSomewhere } from '../../src/tracker/checkspace.ts';
const [root, ...extra] = process.argv.slice(2);
const nonce = Date.now();
const cmds = [
  'test -f package.json',
  'test -d node_modules/.bin',
  'test -d .git',
  'test ! -e dist',
  'docker ps',
  'curl -s localhost:1',
  'node -e "process.exit(1)"',
  `echo EADDRINUSE >&2; exit 1 # ${nonce}`,
  ...extra,
];
for (const c of cmds) {
  const r = runCheckSomewhere(c, root);
  console.log(JSON.stringify({ cmd: c.replace(String(nonce), 'N'), place: r.place, ok: r.ok, why: r.why }));
}
