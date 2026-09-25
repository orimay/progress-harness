/**
 * DID THE USER EVER HEAR ABOUT IT?
 *
 * A change to the harness tree does nothing a user can see until the bundle is rebuilt AND the
 * window is reloaded — and the tracker had no place where that second half was said. Measured on
 * msg:gc629c5xqb5niniwpz02: a requested UI feature was built, stamped done, and never reached the
 * screen, and nothing on the board could tell that task apart from one that did.
 *
 * So a completion that names the harness tree must state its effect on the user, in one of two
 * forms, and the statement is stamped into the verification record the fulfillment board quotes:
 *   `reload: <what the user sees after Developer: Reload Window>`
 *   `none: <why nothing user-visible changed>` — an explicit decision, never a silent default.
 *
 * DETECTION IS BY TEXT, not by diff. The project root has no VCS of its own (the harness is a
 * nested jj repo whose working copy accumulates many tasks' edits), so a diff cannot say which
 * task touched what. A task that works in the harness tree names it — in its own filing, its
 * check (which runs at the project root and so has to path into it), or its per-AC checks.
 */

const HARNESS_TREE = /vscode-ext\/progress-harness\b/;

export type UserEffect = { kind: 'none' | 'reload'; text: string };

export function touchesHarnessTree(texts: (string | undefined)[]): boolean {
  return texts.some(t => t !== undefined && HARNESS_TREE.test(t));
}

/** The declared effect, or null when the value is neither form or carries no words after it. */
export function parseUserEffect(value: string | undefined): UserEffect | null {
  const match = /^\s*(reload|none)\s*:\s*(\S[\s\S]*)$/i.exec(value ?? '');
  if (!match) return null;
  return { kind: match[1].toLowerCase() as UserEffect['kind'], text: match[2].trim() };
}

/** The line stamped into dx_notes, inside the `Criteria verified` block the boards quote. */
export function userEffectStamp(effect: UserEffect): string {
  return effect.kind === 'reload'
    ? `User effect: RELOAD WINDOW — ${effect.text}`
    : `User effect: none expected — ${effect.text}`;
}
