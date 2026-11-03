/**
 * ONE COLOUR PER STATUS, ON EVERY SURFACE. USER RULING, 2026-09-25: _"harness has inconsistent
 * colors. I expect: purple for supervisor, green for active, blue for open, yellow for blocked (and
 * suspended due to tokens out of budget), gray for disabled … must be applied across the whole
 * system, including Flow"_. Each component used to declare its own `tone` table, so open was amber
 * on one tab and the same hue meant "capped" on the next.
 *
 * Every tv `tone`/`step` variant that paints a status reads its classes from here — the Tasks tab,
 * the header pills, Flow, the Right now panel, the lane chains and the activity
 * feed — so a status looks the same wherever it is shown.
 *
 * - `open` blue — ready to be picked up.
 * - `active` green — a worker holds it, or it runs now.
 * - `supervised` purple — the supervisor is judging it.
 * - `blocked` yellow — waiting on something else, including an account out of token budget.
 * - `question` orange — waiting on an answer from you: a block, one shade warmer.
 * - `done` pink — finished; the one hue left that no live state is read as.
 * - `fault` red — broken until somebody acts (signed out, a failed run, offline).
 * - `disabled` gray — switched off by the user; off is a choice, not a fault.
 * - `neutral` gray — no status at all, just a fact.
 *
 * Written out in full, never assembled from a hue name: Tailwind only ships classes it can read
 * literally in the source.
 */
export type Status =
  | 'active'
  | 'blocked'
  | 'disabled'
  | 'done'
  | 'fault'
  | 'neutral'
  | 'open'
  | 'question'
  | 'supervised';

/** A tinted chip: fill, text and border. */
export const STATUS_PILL: Record<Status, string> = {
  open: 'bg-sky-500/10 text-sky-300 border-sky-500/30',
  active: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30',
  supervised: 'bg-violet-500/10 text-violet-300 border-violet-500/30',
  blocked: 'bg-yellow-500/10 text-yellow-300 border-yellow-500/30',
  question: 'bg-orange-500/10 text-orange-300 border-orange-500/30',
  done: 'bg-pink-500/10 text-pink-300 border-pink-500/30',
  fault: 'bg-rose-500/10 text-rose-300 border-rose-500/30',
  disabled: 'bg-zinc-800/40 text-zinc-450 border-zinc-700/60',
  neutral: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30',
};

/** The status said by text colour alone — a count, a status line. */
export const STATUS_TEXT: Record<Status, string> = {
  open: 'text-sky-300',
  active: 'text-emerald-300',
  supervised: 'text-violet-300',
  blocked: 'text-yellow-300',
  question: 'text-orange-300',
  done: 'text-pink-300',
  fault: 'text-rose-300',
  disabled: 'text-zinc-450',
  neutral: 'text-zinc-300',
};

/** The accent border of a card that stands for a status — a Flow stop. */
export const STATUS_BORDER: Record<Status, string> = {
  open: 'border-sky-500/40',
  active: 'border-emerald-500/40',
  supervised: 'border-violet-500/40',
  blocked: 'border-yellow-500/40',
  question: 'border-orange-500/40',
  done: 'border-pink-500/40',
  fault: 'border-rose-500/40',
  disabled: 'border-zinc-700/60',
  neutral: 'border-zinc-700/60',
};

/** A worker's dot. */
export const STATUS_DOT: Pick<
  Record<Status, string>,
  'active' | 'disabled' | 'fault' | 'open' | 'supervised'
> = {
  active: 'bg-emerald-400',
  open: 'bg-sky-400',
  fault: 'bg-rose-400',
  supervised: 'bg-violet-400',
  disabled: 'bg-zinc-500',
};
