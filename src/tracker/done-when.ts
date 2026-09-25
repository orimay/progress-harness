/**
 * A done-when split into its separately checkable outcomes — one per top-level `;` clause.
 *
 * A task with no stored ACs is judged against its done-when. Kept whole, a done-when naming five
 * outcomes became ONE criterion, so `complete` took one acChecks entry for all five and a gap in
 * any of them hid behind the others (task dsqh5mmbzbwalph839zs). Split, each clause is its own
 * criterion, checked and answered for on its own.
 *
 * Only `;` splits, and only outside backticks, parentheses and brackets: a comma or an "and" is
 * as often inside one outcome ("add (imported, created)") as between two, and a split nobody can
 * predict is worse than none. A done-when with no top-level `;` comes back as one clause.
 */
export function splitDoneWhen(verify: string): string[] {
  const clauses: string[] = [];
  let depth = 0;
  let inCode = false;
  let start = 0;
  for (let i = 0; i < verify.length; i++) {
    const ch = verify[i];
    if (ch === '`') inCode = !inCode;
    else if (inCode) continue;
    else if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    else if (ch === ';' && depth === 0) {
      clauses.push(verify.slice(start, i));
      start = i + 1;
    }
  }
  clauses.push(verify.slice(start));
  return clauses.map(c => c.trim()).filter(c => c !== '');
}
