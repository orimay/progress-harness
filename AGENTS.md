# progress-harness — verification

## `src/tracker/` IS the tracker — the other copy is frozen

`src/tracker/` began as a vendored copy of `packages/guide-cli/src/`. **USER RULING, 2026-09-21: guide-cli and `plugins/progress-guide` are no longer maintained — do not edit them, do not run their tests, do not port anything into them.** That retires the 2026-09-15 answer to tracker question `q7obqk8` ("Support BOTH in parallel"), which held while both copies ran real work. Root `CLAUDE.md` rule 5 is the current statement.

- **`src/tracker/` is what a worker runs — but only once it is BUILT.** This extension hands each worker a generated `bin/guide` shim (`src/extension/agent-runtime.ts:169`) pointing at `$GUIDE_CLI_BIN` = `~/.vscode/extensions/local.progress-harness-0.1.0/dist/guide-cli.cjs` (`src/extension/index.ts`). So a source edit here changes nothing a worker executes until `npm run build` (which runs `scripts/sync-installed.mjs`); the window still needs a manual reload for the webview.
- **Behaviour that exists only in the frozen guide-cli gets WRITTEN here, deliberately, never `cp`-ed.** The two are a drifted fork in both directions — measured 2026-09-15 with `diff -rq packages/guide-cli/src vscode-ext/progress-harness/src/tracker`: nine shared files differ (`step.ts` 719 differing lines, `index.ts` 160, `db/messages.ts` 149, `db/guide-dir.ts` 73, `db/engine.ts` and `embed.ts` 63 each, `watch.ts` 55). Read both files before taking anything across.
- `~/.local/bin/guide` still execs `packages/guide-cli/src/index.ts`, so a HUMAN typing `guide` in a terminal drives the frozen tree against the same store. Treat what it prints as stale, and seed test data with the vendored CLI (`dist/guide-cli.cjs`), never with `vpx bun packages/guide-cli/src/index.ts` — see item 11 below.
- This repo's tree usually carries other lanes' uncommitted edits — stage by path, never `git commit -a` / a bare `jj commit` of everything. See **Committing here** below.

## Committing here: use jj, and NEVER reach for gpg

This repo is a **colocated jj repo** (`.jj/repo/store/git_target` -> `../../../.git`), so commit with **jj**, not plain git — user directive, 2026-09-15 (question `qxqstq2` on task `l4v3ngx5jx13ugcqc163`): _"we must use jj, not git"_. The helper `/Users/dmitriibaranov/Projects/private/plugins/progress-guide/bin/jj-commit` is the one to use; it verifies which files actually landed (exit 65 = partial).

**Why that helper exists: every path argument to every `jj` subcommand is a FILESET PATTERN, matched as a glob.** A path containing `[...]` — every Nuxt dynamic route in this monorepo, `app/pages/task/[taskId]/` — is read as a character class and matches nothing, and quoting in the shell does not help because the glob is jj's. Measured 2026-09-05 on jj 0.44.0: `jj file show -r @- 'apps/pwa/app/pages/task/[taskId]/relations.tpl.vue'` exited **0** printing **0 bytes**, while the same read as `'file:"…"'` printed 17172; that empty output was read as "the file did not exist in the parent" and a pre-existing typecheck error got reported as newly introduced. On the commit side it is worse, because a mismatch is not an error but a DROP: measured 2026-09-06, `jj commit -m partial 'pages/task/[taskId]/relations.test.ts' pages/plain/index.vue sub/deep/thing.ts` exited 0, created the commit, and left the bracketed path still `M` in `jj status`; bare `jj squash` prints `Nothing changed.` and exits 0. So wrap every path yourself as `'file:"<path>"'`, or use the wrappers, which do it and then verify the landed set.

**This repo is deliberately UNSIGNED, and you need NO `--no-gpg-sign` flag.** Signing is off here three ways over: global jj sets `git.sign-commits = false` and `signing.behavior = "drop"`, this repo's local git config sets `commit.gpgsign false` and `tag.gpgsign false`, and since 2026-09-17 the global `~/.gitconfig` no longer sets `commit.gpgSign` at all. Any older note telling you to pass `git commit --no-gpg-sign` here is stale — the flag is a no-op now.

**Signing belongs to the core project only** (`~/Projects/core`), where it is configured in that repo's own `.jj/repo/config.toml` (gpg backend, key `3AF5B2EC3C34522D`, `git.sign-on-push = true`). Nothing outside core signs.

If you ever meet a pinentry prompt or `gpg failed to sign the data`, do NOT work around it with a flag and do not retry: something has re-enabled signing where it should not be. The signing key is a **smartcard subkey** (`gpg --list-secret-keys 3AF5B2EC3C34522D` shows `ssb>` with a card serial), so a non-interactive agent shell can never sign — `gpg --batch --detach-sign` exits 2 with `signing failed: Operation cancelled` in under a second. File it as a tracker task instead.

## `command not found: <your whole command line>` is a quoting bug, not a missing binary

The agent shell is zsh (`$0` = `/bin/zsh`, `ZSH_VERSION=5.9`, `BASH_VERSION` unset), and zsh does NOT word-split an unquoted parameter — so a command kept in a string variable runs as one command whose NAME contains spaces. The habit every shell-literate worker has, `JJ="jj --config user.name=spec --config user.email=spec@example.invalid"; $JJ commit -m base`, prints `command not found: jj --config user.name=spec …` and exits **127** (measured 2026-09-06, zsh 5.9), while the identical two lines under `bash -c` run jj normally. The message names a filename that cannot exist, but it is the same SHAPE a genuinely missing binary produces, so it gets read as a PATH problem.

**The failed command is not the damage; everything measured after it is.** Reproduced with the fixture step's output sent to `/dev/null`, the way a probe script does it: `$JJ commit -m base` exited 127 unseen, so the base commit never happened, and then `jj diff -r @- --name-only` printed 0 bytes at exit 0 and `jj squash --into @-` exited 127 — which is exactly the signature of the fileset trap above, and was read as jj behaviour for a whole round-trip. A probe that hides stdout has to check the rc of its FIXTURE steps, because a fixture that never ran produces output that looks like data.

**Use a shell function or an array, never a string variable.** `jj() { command jj --config user.name=spec "$@"; }` (the `command` is load-bearing — without it zsh re-resolves the function and dies with `maximum nested function level reached`), or `jj_args=(--config user.name=spec); jj "${jj_args[@]}" commit -m base`. Do NOT reach for `${=VAR}` or `setopt shwordsplit`: both run the command correctly and so look like a fix, but they split on every whitespace including whitespace inside a value, so the first commit message containing a space silently becomes extra arguments. The same trap arrives a second way — an unquoted path LIST (`PATHS=$(…); jj-commit -m x $PATHS`) hands one argument holding every path. One path per line through `xargs` is the working form, `-0` if a path can contain a space.

## Watching the Board during development

To observe the harness UI (Board repaint, triage spawning, task views), launch a VS Code development host with the extension and read its webview over Chrome DevTools Protocol.

### Quick recipe

1. **Prepare a throwaway workspace:**

```sh
mkdir -p /tmp/ph-ws1
# Optional: fake profile for no-cost spawns
mkdir -p /tmp/ph-ws1/.vscode
cat > /tmp/ph-ws1/.vscode/settings.json <<'EOF'
{
  "progressHarness.profiles": [{"name":"fake","backend":"opencode","models":["fake-model"]}],
  "progressHarness.roles": {"task":"fake","triage":"fake"},
  "progressHarness.opencodeBin": "/usr/bin/false"
}
EOF
```

2. **Find a free debug port:**

```sh
for p in 9333 9334 9335 9336; do
  curl -s -m 1 http://127.0.0.1:$p/json/version >/dev/null || { echo $p; break; }
done
```

3. **Launch VS Code development host** (replace `<repo>` with the absolute path to `vscode-ext/progress-harness`):

```sh
env -u ELECTRON_RUN_AS_NODE "/Applications/Visual Studio Code.app/Contents/MacOS/Code" \
  --user-data-dir=/tmp/ph-ud1 \
  --remote-debugging-port=9333 \
  --extensionDevelopmentPath=<repo> \
  /tmp/ph-ws1 &
```

Wait ~25s for startup, then open the Board by clicking the Progress activity bar item through CDP (see script below), or manually click it in the UI.

4. **Seed data into the throwaway tracker** (use the vendored CLI binary that the harness uses). Works before or after step 3:

```sh
cd /tmp/ph-ws1
GUIDE_PROJECT_ROOT=/tmp/ph-ws1 GUIDE_DB_DIR=/tmp/ph-ws1 \
  node <repo>/dist/guide-cli.cjs step '{"page":"capture","ask":"test task","verify":"done","summary":"test","confirm":true}'
```

Both variables are required, set to the SAME path string the dev host was given:

- **Without them the CLI roots at `process.cwd()`**, which macOS reports as `/private/tmp/ph-ws1`. The extension roots at `/tmp/ph-ws1`. A daemon is found by the literal `surrealkv:<root>/.guide/db` in its command line, so neither side sees the other's daemon. The second one spawned dies with `Database at /tmp/ph-ws1/.guide/db/LOCK is already locked by another process`, and the Board shows that error.
- **An agent shell already exports both, pointing at the REAL project.** A bare `cd /tmp/ph-ws1 && node .../guide-cli.cjs` from a harness worker writes into the live tracker, not the throwaway one.

Check: `ps -axo pid=,command= | grep '[s]urrealkv:.*ph-ws1'` lists exactly ONE process, on `surrealkv:/tmp/ph-ws1/.guide/db`.

5. **Read what the Board shows:**

Use the script at `vscode-ext/progress-harness/scripts/watch-board.mjs`, or manually:

```sh
curl -s http://127.0.0.1:9333/json/list | jq
# Find the webview target with url starting with "vscode-webview://..."
# Connect to its webSocketDebuggerUrl and send CDP commands
```

6. **Teardown:**

```sh
# Find VS Code pid
ps aux | grep 'Visual Studio Code.app/Contents/MacOS/Code' | grep extensionDevelopmentPath
kill -TERM <vscode-pid>
# Find leftover surreal daemon for the workspace
ps aux | grep surreal | grep /tmp/ph-ws1
kill -TERM <surreal-pid>  # NEVER use SIGKILL
```

### Traps that cost launch cycles (all verified on real runs)

1. **`screencapture` cannot take a real picture** — this machine has not granted the shell Screen Recording. The substitute that works is reading the webview's rendered DOM over CDP, which is the actual painted document.

2. **ELECTRON_RUN_AS_NODE=1 breaks VS Code launch** — the shell has this set, making the binary answer "bad option: --user-data-dir" (looks like a wrong flag, is really a wrong mode). Prefix with `env -u ELECTRON_RUN_AS_NODE`.

3. **The `code` CLI is no good** — it hands the request to the user's already-running VS Code and never starts a development host. Launch the app binary directly.

4. **--user-data-dir must be a SHORT path** — pointed at the session scratchpad, VS Code dies with "listen EINVAL" because the unix socket path exceeds 103 characters. Use `/tmp/xxx`.

5. **Pass --remote-debugging-port and --extensionDevelopmentPath** — and open a throwaway folder as the workspace so the extension talks to an isolated tracker, not the user's real one.

6. **Clicking through CDP does nothing until Page.bringToFront** — clicks are silently swallowed without it (looks like a wrong selector).

7. **The Board webview shows up in /json/list as its own target only AFTER opening** — and its content sits in a nested same-origin iframe, so read it as `document.querySelector('iframe').contentDocument`.

8. **GUIDE_ENGINE=mem gives every TrackerRuntime.call() a FRESH database** — so a live subscription taken on runtime.connect() never sees writes made through the CLI surface. Do not use it for watching Board repaints.

9. **The binary is named `Code`, not `Electron`** — guessing `.../MacOS/Electron` fails with "No such file or directory" that lands in the redirected launch log, NOT on the terminal (launch looks like it worked). Confirm with `ls /Applications/Visual Studio Code.app/Contents/MacOS/`.

10. **A debug port that is already taken answers anyway** — with a stray Chrome/Electron already listening, `curl http://127.0.0.1:<port>/json/list` returns a valid target list (wrong targets), and nothing says the dev host never started. Tell-tale: no target titled `[Extension Development Host] ... - <workspace>` and targets of type `browser_ui`. Probe the port BEFORE launching.

11. **Seed with the vendored CLI, not the live one** — `vpx bun packages/guide-cli/src/index.ts` PRINTS success but writes somewhere else (the row never appears in the throwaway tracker). Use `node <repo>/dist/guide-cli.cjs` — the same binary the harness hands its workers.

12. **Fake profile for observable spawns without burning a real agent** — put `progressHarness.profiles=[{name:fake,backend:opencode,models:[fake-model]}]` with roles binding to it, and `progressHarness.opencodeBin=/usr/bin/false` in the workspace settings. Every spawn runs `/usr/bin/false`, returns in seconds, and still produces real worker rows and lane transitions. NOTE: the board reads "offline / no profiles" for the first few seconds after activation (daemon still opening, not a settings problem) — re-read after ~10s.

13. **CDP Runtime.evaluate SHARES ONE GLOBAL SCOPE** — a `const t = ...` in one evaluation makes every later evaluation that declares `t` fail with `SyntaxError: Identifier t has already been declared` (comes back as an error object where page text was expected, reads like the webview died). Use `var` with an unusual name, or wrap in an IIFE.

### Tracker daemon HTTP /sql access

The throwaway tracker daemon comes up on extension activation:

- Port: read from `<workspace>/.guide/port`
- Namespace: read from `<workspace>/.guide/namespace`
- Database: `guide`
- Auth: `root:root`
- Headers: `surreal-ns: <namespace>`, `surreal-db: guide`

Query over HTTP to read/write without going through the extension:

```sh
PORT=$(cat /tmp/ph-ws1/.guide/port)
NS=$(cat /tmp/ph-ws1/.guide/namespace)
curl -s -X POST http://127.0.0.1:$PORT/sql \
  -H "surreal-ns: $NS" \
  -H "surreal-db: guide" \
  -u root:root \
  -d "SELECT id, summary FROM task ORDER BY created_at DESC LIMIT 5;"
```

NOTE: `ORDER BY <field>` needs that field SELECTed or it is a parse error.

### Complete script: scripts/watch-board.mjs

The script `scripts/watch-board.mjs` automates the entire flow:

```sh
node vscode-ext/progress-harness/scripts/watch-board.mjs [--workspace /tmp/ph-ws] [--port 9345]
```

It performs all steps: finds a free port (or uses the one you provide), sets up a throwaway workspace with fake profile settings, launches VS Code with the extension, opens the Board view via CDP, waits for the daemon to initialize, reads the Board's text content, prints it to stdout, and cleans up (SIGTERMs VS Code and the surreal daemon, removes temp directories).

The script exits 0 with the Board content on success, or exits 1 on any error (port taken, launch failure, Board not found).

## Scripts that call `activate()` get a registry of their own

`activate()` runs the host's recovery pass: every claim in `workers.json` and `judges.json` not minted by the calling process is treated as a dead window's, so its task is released and its pid signalled. Those files live in `hostStateDir()` (`src/extension/worker-registry.ts`), which is `$TMPDIR/progress-harness` — shared with the real window, whatever tracker root a script uses.

The knob is `PROGRESS_HARNESS_STATE_DIR`. `scripts/isolate-host-state.mjs` points it at a fresh temp dir, and it is the FIRST import of every script that calls the built bundle's `activate()`:

- `scripts/activation-smoke.mjs`
- `scripts/effort-smoke.mjs`
- `scripts/side-by-side-smoke.mjs`
- `scripts/create-task-intent-probe.mjs`
- `scripts/delete-account-intent-probe.mjs`

A new such script needs the same first line, `import './isolate-host-state.mjs';` — `src/extension/smoke-isolation.test.ts` fails until it has it.

The knob does NOT move the folder ownership records (`$TMPDIR/progress-harness/folders/`, `ownerPath()` in `src/extension/folder-ownership.ts`). A script activating on a folder the real window owns has to read that record: it paints `blocked` and runs no lanes, and a blocked decision writes nothing. Moved with the registries, the record reads as unowned and the script starts real workers on the live tracker (seen 2026-09-26: `effort-smoke.mjs` on the live root started triage workers until it was killed).

The isolation is the first guard, not the only one: activation's recovery pass skips every claim whose `host` pid is still running — `hostedElsewhere()` in `src/extension/worker-registry.ts`, shared by `strandedHolds()`, `reapForeignWorkers()` and `adoptForeignWorkers()`. A script built against an older bundle, or a second VS Code window, still cannot release, reap or adopt a live window's workers.

## The gate is tsc + vp-test, NOT `vp check`

Two commands, both run from this directory (`/Users/dmitriibaranov/Projects/private/vscode-ext/progress-harness`):

```sh
vpx tsc --noEmit -p tsconfig.json
script -q /tmp/harness-test.log /Users/dmitriibaranov/Projects/private/scripts/vp-test --run
```

Types: `vpx tsc --noEmit -p tsconfig.json` — exits 0 on a clean tree, prints nothing. Tests: `scripts/vp-test --run`, the repo-root vitest runner wrapper (it moved out of `plugins/progress-guide/bin` when that tree was frozen, and it is NOT on PATH under a bare name; spec: `src/tracker/vp-test.test.ts`). `vp test` needs a pty: `script` must be the FIRST word, the log path must be absolute and outside the repo, and a pipe to `grep` empties the log — read the capture back with `grep -a` instead. Judge the run by its `Test Files` / `Tests` summary lines, never by exit code alone, and never quote the counts anywhere: name the command, not the number.

### One file, and the node trap

A single file is `npm test -- src/tracker/triage-non-head.test.ts` from this directory — NOT a bare `npx vitest run <file>`. `npx vitest` uses the node first on PATH, and in a plain shell that is `/usr/local/bin/node` v16.20.2, where vitest 5 dies before collecting anything:

```
SyntaxError: The requested module 'node:os' does not provide an export named 'availableParallelism'
```

That is the interpreter, not the suite — this tree's tests are fine. vitest 5 needs node >= 20; node 22 is at `$HOME/.vite-plus/bin/node`. `npm test` goes through `scripts/run-tests.mjs`, which finds such a node and puts it in front of PATH for you, so it passes with node 16 first on PATH. The `vp-test` gate above is unaffected either way: `vpx` brings its own runtime.

### A run that cannot lie: `scripts/test-strict.sh`

`npm test` reports through its exit code, and an exit code cannot tell a green suite from a run that never started, crashed a worker, or was quietly narrowed to three files. `scripts/test-strict.sh` judges the OUTPUT instead and exits non-zero unless the text proves the run: no summary line → 3, a runtime crash banner → 2, `N failed` → 4, green summary but a non-zero exit → 5.

```sh
TEST_STRICT_LOG=/tmp/harness-suite.log ./scripts/test-strict.sh     # run the suite, then judge it
./scripts/test-strict.sh --verdict-only /tmp/harness-suite.log --full   # judge a captured log
```

`--verdict-only` is what the tracker's `complete` help sends a worker to when a suite is past the gate's 600s ceiling: run it off the clock, keep the log, let the check judge the log in milliseconds. It is only worth anything because of two further refusals — a log any file under `src/` or `scripts/` is NEWER than is STALE (exit 7), and under `--full` a log covering fewer files than `src/` holds is a PARTIAL run (exit 8). This package's own suite is nowhere near that ceiling (26.75s, 127 files, 2026-09-22), so a live `npm test` check is fine here; the script exists because the help may not point at `packages/guide-cli/scripts/bun-test-strict.sh`, which is frozen and expected to be deleted. It is written for vitest, not copied from that one — bun's summary line, which the frozen script judges, does not appear in a vitest log at all. Spec: `src/tracker/test-strict.test.ts`.

## Why `vp check` is not the gate here

`vpx vp check` exits 1 in this package before it reaches anything a worker's own edit affects, for three independent pre-existing reasons:

1. **Format stage.** It reports formatting issues in dozens of files, all pre-existing drift unrelated to any current change, and it stops there. Several of the flagged files are markdown, and oxfmt must NOT be run on `src/agents/*.md`: those two are agent BRIEFS a worker is handed RAW, and `src/engine/delegate.test.ts` asserts on exact phrases inside them. Formatting a copy of `src/agents/guide-triage-worker.md` rewrote the literal env-var family `RESIDENT_WAIT_MAX_*` into escaped garbage and collapsed deliberately separate rule lines in `guide-worker.md` into single paragraphs — a content change, not a style change. The monorepo root config already excludes `plugins/progress-guide/**/*.md` for exactly this reason.
2. **Lint stage.** Run past the format stage with `vpx vp check --no-fmt`, it reports a few hundred pre-existing lint errors and warnings across more files than the format stage touches — typed-lint rules (`no-unsafe-member-access`, `no-confusing-void-expression`, and friends) over sources and over `scripts/*.mjs`. None of that is a worker's edit either.
3. **No package-local config.** vp 0.2.1 resolves fmt/lint config from the WORKSPACE ROOT config only. A `vite.config.ts` placed in this directory is never loaded — verified by a config that throws on import: `vp check` ran to completion without the throw surfacing, while adding an ignore pattern to `/Users/dmitriibaranov/Projects/private/vite.config.ts` did take effect here. So the exclusions this package needs cannot be declared in this package, and the root config that would carry them is itself in no version control.

Consequence: do not use `vp check` as a completion check in this package and do not run `vp check --fix` here — the fix would reformat vendored, test-asserted markdown. Redirect its output to a file if you do run it for information (it panics with `os error 35` when piped), and note that its GREEN summary line also contains the word "errors", so grepping for that word decides nothing.

Formatting a file you actually edited is still fine and is still oxfmt: `vpx vp fmt <explicit paths>`. Never `npx prettier` — there is no `.prettierrc` in this monorepo. Never format markdown here.

## Watching the Board live

Any UI verification (does the Board repaint, does triage spawn correctly, do counts update) requires looking at the actual running extension. Use the `watch-board.mjs` script to launch a throwaway VS Code development host and read the Board's content:

```sh
node scripts/watch-board.mjs
```

This script launches VS Code with the built extension loaded against a throwaway workspace and tracker, opens the Board view via Chrome DevTools Protocol, and prints what the Board currently shows. The workspace uses a fake profile (backend=opencode, bin=/usr/bin/false) so worker spawns return immediately without calling any real model.

Optional arguments:

- `--workspace /tmp/custom-ws` — use a specific workspace directory instead of a random one
- `--port 9345` — use a specific debug port (default 9345)

The script exits 0 with the Board's text content on stdout when successful, or exits 1 on any error (port already taken, VS Code launch failure, Board not appearing, etc).

### Seeding the throwaway tracker

The extension's tracker daemon starts on activation and listens on a port recorded in `<workspace>/.guide/port`, using a namespace recorded in `<workspace>/.guide/namespace`. To seed tasks/questions "from outside", use the **vendored CLI** at `<repo>/dist/guide-cli.cjs`, NOT the live workspace one:

```sh
# After watch-board.mjs has launched VS Code and printed the Board content:
WORKSPACE=/tmp/ph-ws-xxxxx  # The workspace path from watch-board output or --workspace arg
cd "$WORKSPACE"
GUIDE_PROJECT_ROOT="$WORKSPACE" GUIDE_DB_DIR="$WORKSPACE" \
  node /Users/dmitriibaranov/Projects/private/vscode-ext/progress-harness/dist/guide-cli.cjs step '{"page":"capture","ask":"test task","verify":"it works","summary":"test","confirm":true}'
```

The two variables are not optional — see Quick recipe step 4 for the LOCK clash and the live-tracker write they prevent.

The Board counts repaint within a second of the write landing. Using the live CLI (`vpx bun packages/guide-cli/src/index.ts`) writes to a different namespace and the rows never appear in the Board.

To read tracker state directly, use HTTP /sql against the daemon:

```sh
PORT=$(cat "$WORKSPACE/.guide/port")
NS=$(cat "$WORKSPACE/.guide/namespace")
curl -u root:root \
  -H "surreal-ns: $NS" \
  -H "surreal-db: guide" \
  -X POST \
  "http://127.0.0.1:$PORT/sql" \
  -d "SELECT id, summary FROM task ORDER BY created_at"
```

Note that `ORDER BY <field>` requires that field to be in the SELECT list, or it is a parse error.

### Why thirteen traps

The `watch-board.mjs` script encapsulates a working recipe discovered through eight original traps (documented in task body) plus five more (discovered in subsequent runs). The complete list:

1. **screencapture fails** — this machine has not granted the agent's shell Screen Recording permission. Reading the rendered DOM over CDP works.
2. **ELECTRON_RUN_AS_NODE poisoning** — the agent shell has `ELECTRON_RUN_AS_NODE=1` set, which makes VS Code reject `--user-data-dir` with a message that looks like a wrong flag. Unset it before launching.
3. **code CLI is no good** — it hands the request to the user's already-running VS Code and never starts a development host. Launch `/Applications/Visual Studio Code.app/Contents/MacOS/Code` directly.
4. **user-data-dir path length** — a path longer than 103 characters causes VS Code to die with `listen EINVAL` on the unix socket. Use a short temp path like `/tmp/xxx`.
5. **Pass required flags** — `--remote-debugging-port=<port>` and `--extensionDevelopmentPath=<repo>`, and open a throwaway folder as the workspace.
6. **Page.bringToFront required** — clicks over CDP are silently swallowed until you call `Page.bringToFront` on the workbench target. This looks like the wrong selector but is really missing setup.
7. **Board appears late** — the Board webview shows up in `/json/list` as its own target only AFTER the view is opened (activation is lazy). Its content sits in a nested same-origin iframe: `document.querySelector('iframe').contentDocument`.
8. **GUIDE_ENGINE=mem gotcha** — under `GUIDE_ENGINE=mem`, every `TrackerRuntime.call()` gets a fresh database, so a live subscription taken on `runtime.connect()` never sees writes made through the CLI surface. This is NOT an engine limitation, it is a connection isolation issue. Not relevant to the script (uses file-backed daemon), but documented here because it cost an hour.
9. **Binary is named Code** — guessing `.../MacOS/Electron` (the name VS Code's own Electron build uses in other layouts) fails with `No such file or directory` into the redirected launch log, NOT the terminal. Confirm with `ls /Applications/Visual Studio Code.app/Contents/MacOS/`.
10. **Debug port already taken** — a port that is already taken answers `/json/version` anyway, and the answer looks like success. The dev host never started. Tell-tale: no target titled `[Extension Development Host]` and targets of type `browser_ui`. Probe the port before launching and pick a free one.
11. **Seed with vendored CLI** — running `vpx bun packages/guide-cli/src/index.ts step ...` from the throwaway workspace prints a successful `filed <id>` line, but the row never appears: it writes to a different namespace. Use `node <repo>/dist/guide-cli.cjs` instead.
12. **Fake profile for observable spawns** — put `progressHarness.profiles=[{name:fake,backend:opencode,models:[fake-model]}]`, `progressHarness.roles` binding task and triage to it, and `progressHarness.opencodeBin=/usr/bin/false` in the workspace `.vscode/settings.json` before launching. Every spawn then runs `/usr/bin/false`, returns in seconds, and still produces real worker rows and lane transitions, so "did a worker start?" is answerable in six seconds with no model cost. Note the Board reads "offline / no profiles" for the first few seconds after activation — that is the daemon still opening, not a settings problem; re-read after ~10s.
13. **CDP global scope pollution** — `Runtime.evaluate` shares one global scope across calls, so a `const t = ...` in one evaluation makes every later evaluation that declares `t` fail with `SyntaxError: Identifier t has already been declared`. The failure comes back as an error object where the page text was expected. Use `var` with an unusual name, or wrap every expression in an IIFE.
