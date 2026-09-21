/**
 * WHAT A MODEL CAN ACTUALLY DO, and what to believe when its sources disagree.
 *
 * The occasion is `opencode/big-pickle`, the opencode primary here: `opencode models --verbose`
 * reports `capabilities.input.image = false` for it (checked 2026-09-22), so a lane bound to it
 * meets work — a pasted screenshot, a file the task turns on — that it physically cannot do. The
 * fallback chains answer that, and this module is the fact they are walked against.
 *
 * FOUR SOURCES, MOST TRUSTED FIRST:
 *
 *  1. OBSERVED — what a run of this exact model actually said about itself. A manifest is a claim
 *     and a run is evidence, so this outranks everything. User ruling, 2026-09-22: "if model says
 *     its incapable, remember."
 *  2. THE LIVE ROSTER — the capabilities the CLI reported for the id (`parseOpencodeVerbose` turns
 *     `capabilities.input.image` into the word `vision`).
 *  3. THE CATALOG — `enrich`, for a model the roster does not list (a stale Claude id, a roster
 *     that has not landed yet).
 *  4. NOTHING AT ALL -> CAPABLE. An unreachable CLI has an empty roster, and reading that as
 *     blindness would push every run on the machine down the chain. The asymmetry decides it:
 *     being wrong this way costs ONE run, and that run is what writes source 1.
 */
import type { ModelInfo } from '../shared/protocol.ts';
import { catalogCapabilities } from './model-catalog.ts';

/** The capabilities a fallback can be walked for. One today; the shape is the point. */
export type ModelCapability = 'vision';

/** The word each capability wears in `ModelInfo.capabilities`, which is what both rosters speak. */
const CAPABILITY_WORD: Record<ModelCapability, string> = { vision: 'vision' };

/**
 * A capability a model DENIED having, at runtime, in its own words. Persisted (see
 * `progressHarness.observedIncapable`) because the alternative is re-buying the same dead run
 * every time the window reloads.
 */
export interface ObservedIncapability {
  /** Profile NAME, because the same id under two accounts is two different runtimes. */
  profile: string;
  model: string;
  capability: ModelCapability;
  /** ISO timestamp of the FIRST time it said so — shown on the panel next to the Forget action. */
  at: string;
  /** The sentence it said it in, kept so the user can judge the host's reading of it. */
  evidence?: string;
}

export function isObservedIncapable(
  observed: ObservedIncapability[],
  profile: string,
  model: string,
  capability: ModelCapability,
): boolean {
  return observed.some(
    o => o.profile === profile && o.model === model && o.capability === capability,
  );
}

/** Can this profile's model do this, right now, on the best evidence available? */
export function modelCan(opts: {
  capability: ModelCapability;
  profile: string;
  model: string;
  /** The live roster for this backend, as `modelsFor` holds it. Empty is a normal answer. */
  roster: ModelInfo[];
  observed: ObservedIncapability[];
}): boolean {
  if (isObservedIncapable(opts.observed, opts.profile, opts.model, opts.capability)) return false;
  const word = CAPABILITY_WORD[opts.capability];
  const listed = opts.roster.find(m => m.id === opts.model);
  if (listed?.capabilities?.length) return listed.capabilities.includes(word);
  const known = catalogCapabilities(opts.model);
  // No capability list from either source: nobody has ever said, and "unknown" is not "no". The
  // CATALOG is asked, never `enrich` — its heuristic answers `['tool use']` for any id it does not
  // recognise, which is a guess wearing the clothes of an answer.
  if (!known?.length) return true;
  return known.includes(word);
}

/**
 * THE MODEL SAYING IT CANNOT SEE, read off its own output.
 *
 * A sibling of `detectModelRefusal` and matched the same way: loosely, on the half of the sentence
 * these answers keep. Providers write this a dozen ways ("I'm not able to view images", "as a
 * text-only model"), and the wording drifts, but the pairing of an inability word with an image
 * word does not. Deliberately narrow on the inability side — "the image shows a stack trace" is a
 * model that CAN see, and must never be read as one that cannot.
 */
const CANNOT = /\b(?:can(?:'|’)?t|cannot|can not|unable to|not able to|do(?:es)? not support|don(?:'|’)?t support|no ability to)\b/i;
const SIGHT = /\b(?:see|view|look at|read|process|open|display|render|analy[sz]e|support)\b/i;
const SUBJECT = /\b(?:image|images|picture|pictures|screenshot|screenshots|photo|photos|visual|visuals|attachment|attachments|image input|vision)\b/i;
const TEXT_ONLY = /\btext[- ]only\b/i;

export function detectVisionRefusal(output: string): boolean {
  if (!output) return false;
  if (TEXT_ONLY.test(output)) return true;
  for (const line of output.split(/(?<=[.!?\n])/)) {
    if (!CANNOT.test(line) || !SUBJECT.test(line)) continue;
    // The inability has to be ABOUT looking, not about some other verb in the same breath.
    if (SIGHT.test(line)) return true;
  }
  return false;
}

/**
 * Add a denial to the remembered list, once. The FIRST telling is kept whole — its date is when the
 * host learned this and its wording is what it learned it from, and a later run repeating the same
 * refusal is not new information.
 */
export function rememberIncapability(
  observed: ObservedIncapability[],
  found: ObservedIncapability,
): ObservedIncapability[] {
  if (isObservedIncapable(observed, found.profile, found.model, found.capability)) return observed;
  return [...observed, found];
}

/** Drop one remembered denial — the panel's Forget action. A model that gains sight in a release
 *  has no other way out, and the roster re-claiming the capability does NOT clear it by itself:
 *  the observation was evidence and the manifest is what lied the first time. */
export function forgetIncapability(
  observed: ObservedIncapability[],
  profile: string,
  model: string,
  capability: ModelCapability,
): ObservedIncapability[] {
  return observed.filter(
    o => !(o.profile === profile && o.model === model && o.capability === capability),
  );
}
