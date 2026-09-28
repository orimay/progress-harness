/**
 * DID THE USER EVER HEAR ABOUT IT?
 *
 * A change to code the user runs from a build does nothing they can see until the bundle is
 * rebuilt AND the window is reloaded — and the tracker had no place where that second half was
 * said. Measured on
 * msg:gc629c5xqb5niniwpz02: a requested UI feature was built, stamped done, and never reached the
 * screen, and nothing on the board could tell that task apart from one that did.
 *
 * So a completion may state its effect on the user, in one of two forms, and the statement is
 * stamped into the verification record the fulfillment board quotes:
 *   `reload: <what the user sees after Developer: Reload Window>`
 *   `none: <why nothing user-visible changed>` — an explicit decision, never a silent default.
 *
 * WHEN it is required is the project's to say, in its own CLAUDE.md / AGENTS.md. The tracker knows
 * no project's layout, so it cannot tell which task touches a bundle the user runs (user ruling,
 * 2026-09-28).
 */

export type UserEffect = { kind: 'none' | 'reload'; text: string };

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
