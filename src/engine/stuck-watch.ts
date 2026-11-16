/**
 * Stuck watch: decides from change signals whether a running check is stuck.
 *
 * A run is suspect only when no progress signal moved since the last sample AND either its tree
 * is CPU busy (spin shape) or it is far past its median duration. Only suspect runs reach the
 * model judge; a "working" verdict backs the next ask off, doubling each time. A "stuck" verdict
 * stops the run unless the user overruled; the user can also stop it outright.
 */

import { createSampler, type SamplerOptions, type SignalSnapshot } from './change-signals.ts';

export type Verdict = 'stuck' | 'working';

/** Elapsed past this multiple of the median ETA counts as far past it. */
export const FAR_PAST_ETA = 3;
/** First wait after a "working" verdict; doubles per further one. */
export const JUDGE_BACKOFF_MS = 30_000;

export interface StuckWatchOptions extends SamplerOptions {
  /** Median duration of this check, when known. */
  etaMs?: number;
  startedAt?: number;
  /** Model judge; called only for suspect runs. */
  judge: (snap: SignalSnapshot) => Promise<Verdict>;
  stop: () => void;
  /** First wait after a "working" verdict; defaults to JUDGE_BACKOFF_MS. */
  backoffMs?: number;
}

export interface StuckState {
  verdict: Verdict | 'stopped' | undefined;
  suspect: boolean;
  overruled: boolean;
  asks: number;
}

export function createStuckWatch(opts: StuckWatchOptions) {
  const sampler = createSampler(opts);
  const startedAt = opts.startedAt ?? Date.now();
  const st: StuckState = { verdict: undefined, suspect: false, overruled: false, asks: 0 };
  let nextAskAt = 0;
  let backoff = opts.backoffMs ?? JUDGE_BACKOFF_MS;
  let done = false;
  let samples = 0;

  const halt = (verdict: StuckState['verdict']) => {
    if (done) return;
    done = true;
    st.verdict = verdict;
    opts.stop();
  };

  return {
    state: (): StuckState => ({ ...st }),
    overrule() {
      st.overruled = true;
      if (st.verdict === 'stuck' && !done) st.verdict = 'working';
    },
    userStop() {
      halt('stopped');
    },
    async tick(): Promise<StuckState> {
      if (done) return { ...st };
      const snap = sampler.sample();
      samples++;
      const now = Date.now();
      const farPast = opts.etaMs !== undefined && now - startedAt > FAR_PAST_ETA * opts.etaMs;
      st.suspect = samples > 1 && snap.alive && !snap.progressing && (snap.cpuBusy || farPast);
      if (!st.suspect || st.overruled || now < nextAskAt) return { ...st };
      st.asks++;
      const verdict = await opts.judge(snap);
      if (st.overruled) return { ...st };
      if (verdict === 'stuck') {
        halt('stuck');
      } else {
        st.verdict = 'working';
        nextAskAt = Date.now() + backoff;
        backoff *= 2;
      }
      return { ...st };
    },
  };
}
