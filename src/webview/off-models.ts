import type { LimitView } from '../shared/protocol.ts';
import { now } from './clock';

/**
 * OFF MODELS AS PEOPLE READ THEM — the board's out-of-budget list and the Profiles tab print the
 * same account, model and return time, so both read them from here.
 */

/** A model as the chain and the warning list print it: `opencode/big-pickle` → `big-pickle`,
 *  `claude-opus-5-5` → `opus-5-5`. The account beside it already says which provider it is. */
export function shortModel(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1).replace(/^claude-/, '');
}

/** A hold's `until` as a countdown — the only clock a cap has, per model. */
export function countdown(until: number): string {
  const left = until - now.value;
  const minutes = Math.max(0, Math.round(left / 60_000));
  if (left <= 0) return 'any moment now';
  if (minutes < 1) return 'in under a minute';
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `in ${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  return `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** The same instant as a local time of day, with the day when it is not today. */
export function clockAt(until: number): string {
  const d = new Date(until);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date(now.value).toDateString()
    ? time
    : `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

/** Every off model, one row each: an account-wide cap (no models named) is one row, `id` empty. */
export function offModels(limits: LimitView[] | undefined): {
  profile: string;
  id: string;
  model: string;
  clock: string;
  at: string;
  gone?: string;
}[] {
  return (limits ?? []).flatMap(limit =>
    (limit.models?.length ? limit.models : [{ model: '', until: limit.until }]).map(m => ({
      profile: limit.profile,
      id: m.model,
      model: m.model ? shortModel(m.model) : 'every model',
      clock: countdown(m.until),
      at: clockAt(m.until),
      ...('gone' in m && m.gone ? { gone: m.gone } : {}),
    })),
  );
}
