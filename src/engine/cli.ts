/**
 * In-process adaptation of the shared engine's headless bridge (upstream: the plugin's
 * `shared/cli.ts`, a `bun` script the bash hooks shell out to). The extension drives the same
 * decisions from the extension host, so this file keeps the exact request schema and switch
 * bodies but exposes `runCliOperation(raw): string` — one JSON line, same as the CLI wrote to
 * stdout — instead of `Bun.argv` / `process.exit`. Malformed input throws instead of exiting.
 *
 * Request ops: `stop` (NON-STOP gate), `ask-guard`, `edit-guard`, `context`. Ops mirror
 * engine.ts 1:1 so the harness never re-derives a decision or message.
 */

import { type GuideCounts, normalizeCounts, type WorkerRole } from './core.ts';
import { chooseWorkers, chooseWorkMode, type WorkModeInput } from './delegate.ts';
import { onSubagentAskAttempt, onSubagentStop, type SubagentStopInput } from './delegate.ts';
import {
  type AskGuardInput,
  type EditGuardInput,
  onAskGuard,
  onEditGuard,
  onStop,
  routeTaskChange,
  type StopInput,
} from './engine.ts';
import { readAgentWaits, readLiveAgents } from './liveness.ts';
import {
  injectedContext,
  messageCapturedBlock,
  taskChangedBlock,
  workerDelegateContext,
} from './messages.ts';

const CLI = 'progress-guide shared decision engine (cli.ts)';

function fail(msg: string): never {
  // Must be visible AND non-zero so a hook fails closed (never silently allows).
  throw new Error(`${CLI}: ${msg}`);
}

export type Request =
  | (AskGuardInput & { op: 'ask-guard' })
  | (EditGuardInput & { op: 'edit-guard' })
  | (StopInput & { op: 'stop' })
  | (SubagentStopInput & { op: 'subagent-stop' })
  | (WorkModeInput & { op: 'mode' })
  | ({ channel: { guideCmd: string; askTool: string } } & { op: 'subagent-ask-attempt' })
  | {
      op: 'context';
      captured?: string;
      next?: string;
      countsOut?: string;
      askTool: string;
      worker?: boolean;
      guideCmd?: string;
      marker?: string;
      roles?: WorkerRole[];
    }
  | { op: 'liveness'; projectDir?: string }
  | { op: 'message-captured'; ids: string[]; channel: { guideCmd: string } }
  | { op: 'task-changed'; notice: string; channel: { guideCmd: string; askTool: string } };

/** Dispatch one request JSON, returning the one-line JSON answer the CLI printed to stdout. */
export function runCliOperation(raw: string): string {
  if (!raw) fail("usage: runCliOperation '<request-json>'");

  let req: unknown;
  try {
    req = JSON.parse(raw);
  } catch {
    fail('bad request JSON');
  }

  // Hooks pass `guide-cli counts --json` through verbatim, so its `unprocessed_messages` key has
  // to be mapped onto GuideCounts.unprocessed here — once, at the boundary — or every downstream
  // decision reads `undefined` and stops treating unprocessed messages as actionable work.
  if (typeof req === 'object' && req !== null && 'counts' in req) {
    (req as { counts: GuideCounts | null }).counts = normalizeCounts(
      (req as { counts: unknown }).counts,
    );
  }

  const op = (req as { op?: unknown }).op;
  switch (op) {
    case 'ask-guard': {
      return JSON.stringify(onAskGuard(req as AskGuardInput));
    }
    case 'context': {
      const r = req as {
        captured?: string;
        next?: string;
        countsOut?: string;
        askTool: string;
        worker?: boolean;
        guideCmd?: string;
        marker?: string;
        roles?: WorkerRole[];
        active?: number;
        triaging?: number;
      };
      return JSON.stringify({
        text: r.worker
          ? workerDelegateContext({
              // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
              guideCmd: r.guideCmd || '(guide-cli unavailable)',
              countsOut: r.countsOut,
              askTool: r.askTool,
              // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
              marker: r.marker || '',
              roles: r.roles,
              active: r.active,
              triaging: r.triaging,
            })
          : injectedContext({
              captured: r.captured,
              next: r.next,
              countsOut: r.countsOut,
              askTool: r.askTool,
            }),
      });
    }
    case 'edit-guard': {
      return JSON.stringify(onEditGuard(req as EditGuardInput));
    }
    case 'liveness': {
      // The on-demand answer to "is a background agent running right now?", for a user who cannot
      // wait for the next stop notice (or who is looking at a session from another terminal).
      const r = req as { projectDir?: string };
      // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
      const live = readLiveAgents(r.projectDir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
      return JSON.stringify({ running: live.length > 0, live });
    }
    case 'message-captured': {
      const r = req as { ids?: string[]; channel?: { guideCmd?: string } };
      return JSON.stringify({
        text: messageCapturedBlock({
          ids: (r.ids ?? []).filter(id => typeof id === 'string' && id !== ''),
          // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
          guideCmd: r.channel?.guideCmd || '(guide-cli unavailable)',
        }),
      });
    }
    case 'mode': {
      const r = req as WorkModeInput;
      // `roles` rides along so the harness spawns the right lanes off ONE engine call.
      return JSON.stringify({ mode: chooseWorkMode(r), roles: chooseWorkers(r) });
    }
    case 'stop': {
      const r = req as StopInput;
      // The bash hook cannot parse the liveness sentinels, so the probe is taken HERE — the status
      // readout then reports an agent that is really alive instead of inferring one from a held
      // task. Only when the project root is known: without it we would probe an empty directory and
      // report a healthy run as a crash.
      const root = process.env.CLAUDE_PROJECT_DIR;
      const live = r.live ?? (root ? readLiveAgents(root) : undefined);
      // Same reason, different store: the parent's own record of WHICH agent it is waiting on, which
      // is what lets the wait block drop its resume path (see `readAgentWaits`). Read here rather
      // than in bash for the same reason `live` is — and without a project root it stays undefined,
      // so a harness that cannot look is never mistaken for one that looked and found nothing.
      const waitingOn = r.waitingOn ?? (root ? readAgentWaits(root) : undefined);
      return JSON.stringify(onStop({ ...r, live, waitingOn }));
    }
    case 'subagent-ask-attempt': {
      const r = req as { channel: { guideCmd: string; askTool: string } };
      return JSON.stringify(onSubagentAskAttempt(r));
    }
    case 'subagent-stop': {
      return JSON.stringify(onSubagentStop(req as SubagentStopInput));
    }
    case 'task-changed': {
      const r = req as {
        notice: string;
        touched?: string[];
        active?: string;
        channel?: { guideCmd?: string };
      };
      // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
      const guideCmd = r.channel?.guideCmd || '(guide-cli unavailable)';
      // With an `active` task named, the push is ADDRESSED: only the agent holding the touched task
      // hears it. Without one the harness is the old, unaddressed caller — render as before.
      if (typeof r.active === 'string') {
        const routed = routeTaskChange({
          touched: (r.touched ?? []).filter(id => typeof id === 'string' && id !== ''),
          active: r.active,
          notice: r.notice,
          channel: { guideCmd, askTool: '' },
        });
        // Silence is an empty text: the hooks already treat that as "inject nothing".
        return JSON.stringify({ text: routed.action === 'notify' ? routed.message : '' });
      }
      return JSON.stringify({
        text: taskChangedBlock({ notice: r.notice, guideCmd, task: (r.touched ?? [])[0] }),
      });
    }
    default:
      fail(
        `unknown op '${String(op)}' (expect stop | liveness | ask-guard | edit-guard | context | task-changed | message-captured | subagent-stop | subagent-ask-attempt | mode)`,
      );
  }
}
