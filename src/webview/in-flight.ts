import { computed, type ComputedRef, ref } from 'vue';
import type { WebviewIntentBody } from '../shared/protocol.ts';

/**
 * WHICH CONTROL IS WAITING ON THE HOST RIGHT NOW.
 *
 * `pending.ts` knows how many intents are unanswered; it cannot tell one control from another, so
 * nothing could be painted from it — a single global "saving…" would grey out the whole board
 * because one profile row was deleted. This module is the missing half: every intent is filed under
 * the CONTROL it came from, so each button, row and dropdown can go busy on its own click and
 * nothing else moves.
 *
 * A module-level registry rather than a ref per component, for the same reason `boardReady` is one
 * (`boot.ts`): the controls sit four components deep across three tabs, and the fact that a write
 * is in flight is minted in the store, not where the click happened.
 *
 * Kept free of `vscode` and of the bridge: it is a counter table keyed by a string.
 */
export type ControlKey = string;

/**
 * The control an intent came from, as a key both ends can compute.
 *
 * The store derives it FROM THE INTENT (`controlKeyFor`); a component derives it from what it is
 * about to send, before it sends anything. They have to agree exactly, so both go through here and
 * `in-flight.test.ts` asserts every intent type round-trips between the two.
 */
export function controlKey(type: WebviewIntentBody['type'], subject?: string): ControlKey {
  return subject === undefined ? type : `${type}:${subject}`;
}

/**
 * WHAT the intent acts on — the part that distinguishes two instances of the SAME control.
 *
 * Only identity belongs here, never a value: `setPaused` is one button that swaps its face, so
 * keying it on `paused` would leave the pressed button live and mark an absent one busy. Same for
 * `setRoleBinding`, which is keyed on the role and not on the profile being chosen.
 */
function subjectOf(intent: WebviewIntentBody): string | undefined {
  switch (intent.type) {
    // Every per-note control keys on the note: one card waiting must not quiet the card under it,
    // and Acknowledge, Ask and Make-a-task stay separately busy on the same card because they are
    // three different writes and none of them implies another.
    case 'acknowledgeNote':
    case 'createTaskFromNote':
    case 'followUpNote':
    case 'correctTaskNote':
    case 'deleteTaskNote':
      return intent.noteId;
    case 'addTaskContext':
    case 'discardTask':
    case 'finishTask':
    case 'moveTask':
    case 'moveTaskToFolder':
    case 'parkTask':
    case 'reopenTask':
    case 'stopTask':
    case 'takeOverTask':
    case 'wakeTask':
      return intent.taskId;
    case 'deleteProfile':
    case 'setActiveProfile':
      return intent.name;
    case 'lookAgain':
      return intent.role;
    case 'addAccount':
    case 'pickBin':
      return intent.backend;
    case 'parkAnswer':
      return intent.questionId;
    // Every finding move keys on the finding: deciding one card leaves the others live.
    case 'approveFinding':
    case 'disapproveFinding':
    case 'dismissFinding':
    case 'editFinding':
    case 'holdFinding':
    case 'unholdFinding':
      return intent.findingId;
    // Keyed on the message: saving one card leaves the others live.
    case 'deleteMessage':
    case 'editMessage':
    case 'moveMessageToFolder':
    case 'releaseMessage':
    case 'takeOverMessage':
      return intent.messageId;
    case 'removeAccount':
    case 'signInAccount':
    case 'useAccount':
      return intent.accountId;
    case 'setProfileEnabled':
      return intent.profile;
    case 'setNotification':
      return intent.kind;
    case 'setSkillOn':
      return intent.name;
    case 'setPluginOn':
      return intent.id;
    case 'forgetIncapability':
      return `${intent.profile}:${intent.model}`;
    case 'retryModel':
      return `${intent.profile}:${intent.model ?? ''}`;
    // ONE KEY PER ROW OF ONE LANE. A lane's steps sit under each other and each saves on its own,
    // so keying on the role alone would grey out a whole chain while one row's model is being
    // written. A move keys on the row that was GRABBED, which is the one the user is waiting on.
    case 'removeLaneStep':
    case 'setLaneStep':
      return `${intent.role}:${intent.index}`;
    case 'moveLaneStep':
      return `${intent.role}:${intent.from}`;
    case 'setTrackerRoot':
      return intent.dir;
    // Per tab, so closing or renaming one leaves every other tab's controls live.
    case 'closeFolderTab':
    case 'pinFolderTab':
    case 'renameFolderTab':
      return intent.root;
    case 'stopWorker':
      return intent.agent;
    default:
      return undefined;
  }
}

export function controlKeyFor(intent: WebviewIntentBody): ControlKey {
  return controlKey(intent.type, subjectOf(intent));
}

// A count, not a boolean: the same control can be pressed twice before the first answer arrives
// (a second reorder of the same row), and the first ack must not un-busy a write still in flight.
const counts = ref<Record<ControlKey, number>>({});

/** Is this control's own write still unanswered? Reactive — bind it straight to `:disabled`. */
export function isBusy(key: ControlKey): boolean {
  return (counts.value[key] ?? 0) > 0;
}

/**
 * Is ANY instance of this control waiting — for the single control whose SUBJECT changes with each
 * click, the tracker-root picker being the one: the key carries the folder that was chosen, so the
 * picker itself cannot name the key it is waiting on until after the choice is made.
 */
export function isAnyBusy(type: WebviewIntentBody['type']): boolean {
  const prefix = `${type}:`;
  return Object.keys(counts.value).some(
    key => (key === type || key.startsWith(prefix)) && counts.value[key] > 0,
  );
}

/**
 * The subject of the newest waiting instance of this control, or null. The folder switch paints
 * from it: the folder just clicked shows as the open one before the host has answered.
 */
export function busySubject(type: WebviewIntentBody['type']): null | string {
  const prefix = `${type}:`;
  const keys = Object.keys(counts.value).filter(k => k.startsWith(prefix) && counts.value[k] > 0);
  return keys.length ? keys[keys.length - 1].slice(prefix.length) : null;
}

/** Every control waiting on the host. What a whole-panel "saving…" would be painted from. */
export const busyControls: ComputedRef<ControlKey[]> = computed(() =>
  Object.keys(counts.value).filter(k => counts.value[k] > 0),
);

/**
 * Mark the control busy for exactly as long as its write is unanswered.
 *
 * The key is marked SYNCHRONOUSLY, before `run` is called, so the control is already disabled when
 * the click handler returns — a handler that awaits before marking leaves one frame in which the
 * button is live and the second click lands. It is cleared on BOTH outcomes, including the
 * `IntentTimeout` a lost ack turns into (`pending.ts`), because a control that can never come back
 * is worse than one that came back too early.
 */
export function trackInFlight<T>(key: ControlKey, run: () => Promise<T>): Promise<T> {
  counts.value[key] = (counts.value[key] ?? 0) + 1;
  const release = () => {
    const left = (counts.value[key] ?? 1) - 1;
    if (left > 0) counts.value[key] = left;
    // The key is a `ControlKey` — a closed set this module builds — and the entry has to LEAVE the
    // map: `isBusy` reads presence, and a key left behind with `undefined` would keep the reactive
    // object growing for the life of the webview.
    // oxlint-disable-next-line typescript/no-dynamic-delete
    else delete counts.value[key];
  };
  let started: Promise<T>;
  try {
    started = run();
  } catch (err) {
    release();
    throw err;
  }
  // `started` itself is handed back, NOT a promise chained off it: a chained one would put the
  // caller's own handler a microtask later than it was before this wrapper existed, and a refusal
  // that arrives a tick late is a refusal the error banner can miss within the turn. `release` is
  // attached first, so it still runs before anything the caller attaches.
  started.then(release, release);
  return started;
}

/** Test seam: back to a board with nothing in flight. */
export function resetInFlight(): void {
  counts.value = {};
}

/**
 * Hover text for a control that is mid-write. It names what is happening rather than repeating the
 * control's own sentence, which describes an act that has already been asked for.
 */
export const BUSY_TITLE =
  'Sent — waiting for the board to confirm it. The control comes back as soon as it answers, and ' +
  'says why if it refused.';

/** Title for a control: the busy sentence while its own write is in flight, its own otherwise. */
export function busyTitle(key: ControlKey, own: string): string {
  return isBusy(key) ? BUSY_TITLE : own;
}
