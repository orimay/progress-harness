/**
 * WHAT HAPPENS WHEN A TASK CARRIES A FILE THE LANE CANNOT SEE — decided here, before the spawn.
 *
 * USER RULING, 2026-09-22: "if the lane faces the image or file it needs to look at, and it's not
 * capable of doing it, it must fall back to what is capable, for just this piece of work", and
 * "if no visual capability, forbid attachments, if task already there, make task blocked until user
 * describes what is on image (and let preview it)".
 *
 * The trigger is an attachment with NO description, which is the describe-once rule's own marker
 * (`attachmentListing`): once anything has looked, every later reader gets the words instead of the
 * bytes, and this gate goes quiet. Keying off that rather than off where the file came from covers
 * all three arrival paths at once — the triaged capture, an answer to a question, and added
 * context.
 *
 * Pure, so the three outcomes can be asserted without a tracker or a spawn: the host reads the
 * attachments and hands them in.
 */
import type { ModelCapability } from './model-capability.ts';
import type { Profile } from '../shared/protocol.ts';
import type { WorkerAssignment } from './harness.ts';

/** The part of an attachment this decision turns on. */
export interface GateAttachment {
  sid: string;
  name: string;
  mime: string;
  /** Absent or blank = nobody has looked at it yet. */
  description?: string;
}

export type VisionGate =
  /** Nothing to do: no unseen files, or the lane's own model can read them. */
  | { kind: 'clear' }
  /** Run this assignment first, on these files only, then hand the task back to its lane. */
  | { kind: 'side-run'; assignment: WorkerAssignment; attachments: GateAttachment[] }
  /** Nothing in reach can see: park a question and let the person describe it themselves. */
  | { kind: 'blocked'; ask: string; attachments: GateAttachment[] };

/**
 * The summary the held task's question carries, and the marker that identifies it again when the
 * answer comes back: the user's words then go into `attachment.description`, which is where a
 * describer's would have gone. Both are read identically by every later lane — that is the
 * describe-once rule holding, whoever did the describing.
 *
 * Defined in `shared/protocol.ts` because the board recognises it too, to paint the file beside the
 * question, and neither side may import the other.
 */
export { VISION_HOLD_SUMMARY } from '../shared/protocol.ts';

/** Files that need eyes: images, and nothing else. A pasted `.txt` is readable by any model. */
export function needsEyes(a: GateAttachment): boolean {
  return a.mime.startsWith('image/') && (a.description ?? '').trim() === '';
}

export function visionGate(opts: {
  /** What the lane would run if nothing were in the way. */
  assignment: WorkerAssignment;
  attachments: GateAttachment[];
  capable: (profile: Profile, model: string, capability: ModelCapability) => boolean;
  /** `pickFor({ need: 'vision' })`, already bound to the settings — `undefined` when no hop can. */
  standIn: () => undefined | WorkerAssignment;
  /**
   * Describe in a side-run even when the lane can see. Triage: an image it Reads stays in its
   * context for every later turn; a describe-only run pays that once and hands triage words
   * (token audit 9ptvq77m). No hop left to describe → the sighted lane looks itself.
   */
  alwaysDescribe?: boolean;
}): VisionGate {
  const unseen = opts.attachments.filter(needsEyes);
  if (!unseen.length) return { kind: 'clear' };
  const sees = opts.capable(opts.assignment.profile, opts.assignment.model, 'vision');
  if (sees && !opts.alwaysDescribe) return { kind: 'clear' };
  const stand = opts.standIn();
  if (sees && !stand) return { kind: 'clear' };
  if (stand) return { kind: 'side-run', assignment: stand, attachments: unseen };
  return { kind: 'blocked', ask: blockedAsk(unseen), attachments: unseen };
}

/**
 * The question parked on a task nobody can look at. It asks for the SAME thing the side-run would
 * have written, because both end up in `attachment.description` and every later lane reads them
 * identically — a description a person typed is worth exactly as much as one a model wrote.
 */
export function blockedAsk(attachments: GateAttachment[]): string {
  const names = attachments.map(a => a.name).join(', ');
  const one = attachments.length === 1;
  return [
    `What is on ${one ? 'this file' : 'these files'}: ${names}?`,
    '',
    `No model in use can read ${one ? 'it' : 'them'}, so this task is held until somebody says what`,
    `${one ? 'it shows' : 'they show'}. The card shows the file next to this question.`,
    '',
    'Transcribe any text in it exactly — error messages, code, URLs, numbers, labels — and say what',
    'kind of thing it is. What you write is what every worker on this task will get instead of the',
    'file itself.',
  ].join('\n');
}
