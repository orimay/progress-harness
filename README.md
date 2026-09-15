# Progress Harness

A self-contained board and worker harness for VSCode. Progress Harness runs a small background
task tracker inside your project and lets worker models do the work: triage requests, break them
into tasks, keep a live board, validate results, and pause to ask the user questions — answered
right in the editor, asynchronously, while workers keep running.

Everything runs inside the extension. There are no external services and no separate CLIs to
install (except your worker CLI); the same decision engine, tracker and gate that power workers are
vendored into this extension and adapted to run in the extension host.

## What it looks like

- **Activity bar → "Progress" → Board** — the live view: counts (open, active, questions),
  worker lanes, profiles, and the current task list. Updates stream from the tracker via live
  queries, so the board moves as workers move.
- **Profiles tab** — declare which worker engine runs which kind of work. A profile is a
  CLI/account + a list of models; the triage / task / validate lanes each bind to a profile + model.
- **Command palette** — `Progress Harness: Open Board` opens the same board as an editor panel,
  and `Progress Harness: Run Workers` starts the worker loop for the current project.

## Requirements

- VSCode 1.90 or newer.
- Node.js 20+ for the extension host.
- A worker CLI, signed in on this machine, to run workers as:
  - Claude Code (`claude`, with any of your `~/.claude/profiles/*` credential profiles), or
  - the opencode CLI (`opencode`, with its own auth).
- macOS or Linux. A local SurrealDB data daemon is downloaded and managed automatically on first
  use; it never leaves your machine.

## Getting started

1. Install the extension from the packaged `.vsix`.
2. Open the **Board**; add a **Profile** on the *Profiles* tab (pick `claude` or `opencode`, a
   Claude credential profile if you have several, and a model list).
3. Bind the **triage** and **task** lanes to that profile (the *Who does each kind of work* block).
4. Open the project folder you want to track.
5. Run **Progress Harness: Run Workers** — workers start triaging and executing through your CLI.

Workers run the official CLI as subprocesses, so they use your existing sign-in — no API keys are
ever stored or handled by this extension. A legacy single-key configuration is migrated to a
`default` profile if present.

## Answering questions

Workers pause with questions instead of guessing. They appear under the **Questions** tab on the
Board as they are raised; you answer any of them at any time, while the other lanes keep working.
The tracker applies your answer and the worker continues. You can also answer from the command
line later — the question stays open until then.

## Validation

When a `validate` lane is bound, each finished task gets an independent second pass: a fresh worker
(in its own profile, with its own model) re-checks the task's done-when and acceptance criteria
against the real artifact and either re-affirms completion or parks an actionable review question.
It runs after every task worker that reports a result.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `progressHarness.profiles` | `[]` | Worker profiles: `name`, `backend` (`claude`/`opencode`), `claudeProfile`, `models`. Edit from the dashboard's Profiles tab. |
| `progressHarness.roles` | *(first profile)* | Which profile+model does triage / task / validate. |
| `progressHarness.activeProfile` | *(first profile)* | Default profile for unbound roles. |
| `progressHarness.watchEnabled` | `true` | Run the gate automatically when the tracker has work. |
| `progressHarness.workerTimeoutMs` | `180000` | Per-worker subprocess ceiling. |
| `progressHarness.apiKey` | *(legacy)* | Deprecated direct-API key. Migrated to a `default` profile; not used by CLI workers. |
| `progressHarness.projectRoot` | *(first workspace folder)* | Folder that holds the tracker data. |

No secrets are configured or stored by the extension — your CLI's own sign-in is the credential.

## How it works

- **Tracker** — tasks, messages, questions and milestones live in a project-local data store. On
  first use the extension spawns a private data daemon for the project and applies the schema.
- **Gate** — a running set of rules (stop/ask/edit guards, delegation, lane selection) sits
  between every worker turn and decides whether the worker continues, pauses, respawns, or stops.
- **Workers** — the extension parent runs the shared gate and spawns one worker subprocess per
  lane: `claude -p --profile <P> --model <M>` or `opencode run --model <M>`. The agent drives the
  vendored tracker through a `guide` PATH shim; its last step page feeds back to the gate.
- **Board** — the webview subscribes to snapshots pushed by the extension host and re-renders
  counts, lanes, tasks and open questions as rows change.

## Layout

- `src/extension/` — the VSCode host: activation, board webviews, profiles config, worker loop /
  subprocess transport (`agent-runtime.ts`), executable resolution.
- `src/webview/` — the Vue board UI.
- `src/engine/` — the vendored decision engine (gate rules, delegation, capability model) plus its
  test suite.
- `src/tracker/` — the vendored tracker (schema, step protocol, watch lanes, task/questions
  storage) adapted to an in-process library API + a standalone CLI entry, plus its tests.
- `media/` — view icons.

## Privacy

The tracker data, the daemon, and worker traffic all stay local to your machine and project. The
only network traffic is your worker CLI's backend (and any MCP servers you enable). No keys are
configured or stored by this extension.