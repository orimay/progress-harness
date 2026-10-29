import type { SilenceReport, SilenceRuling } from './agent-runtime.ts';
import type { HarnessContext, WorkerReporter } from './harness.ts';

/**
 * The row the triage FINDING worker paints (msg i0oeepcyyew4ej7pw2ku). It runs beside the head
 * triage worker, so it must not share the head's lane-keyed state: board rows are keyed by agent
 * name, and the head's silence ticket (`supervised.triage`) is cleared by any `triage` update.
 */
export const FINDING_AGENT = 'worker-triage-finding';

/**
 * The head lane's context with its reporting swapped for the finding run's own: its own row, its
 * own judge, and no supervisor stop hook (that one rules on the head lane's state).
 */
export function findingContext(
  ctx: HarnessContext,
  own: {
    onUpdate: WorkerReporter;
    onSilence: (report: SilenceReport) => Promise<SilenceRuling>;
  },
): HarnessContext {
  return {
    ...ctx,
    onUpdate: upd => own.onUpdate({ ...upd, agent: FINDING_AGENT }),
    onSilence: own.onSilence,
    onStopped: undefined,
  };
}
