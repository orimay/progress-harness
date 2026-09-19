/**
 * The argv door of `step`: decide what the words after `step` actually ARE before anything tries
 * to run them (aqxhe6xf7auieh6ke042).
 *
 * More than one token is ambiguous. Either the caller batched several pages into one invocation
 * (refused: one page per call), or the caller sent ONE payload and the SHELL tore it apart —
 * measured 2026-09-01, a 3135-char completion object whose prose held 6 apostrophes: inside a
 * single-quoted argument each `'` closes the quote, so every space in the unquoted run that
 * follows becomes a word break. The old guard could not tell those apart and always answered
 * "one request per invocation", sending the worker looking for a second request it never sent.
 *
 * The discriminator is per-token JSON: separate pages are each valid JSON on their own, shell
 * wreckage is not. Damage is NOT reassembled even when the tokens rejoin into a parsable object,
 * because the bytes the shell ate (the apostrophes, or whatever a backtick command-substituted
 * away) are gone — accepting the rejoin would record prose the caller never wrote. The answer is
 * to name the quoting and point at `step -`, which reads the payload from stdin where no shell
 * quoting applies.
 */

export const ArgvKind = {
  /** `step -` — payload comes from stdin. */
  stdin: 'stdin',
  /** Zero or one token: hand it to the router as-is. */
  requests: 'requests',
  /** Several tokens, each valid JSON on its own — a real multi-page batch. */
  multiPage: 'multiPage',
  /** Several tokens that are not each JSON — one payload broken by shell quoting. */
  shellSplit: 'shellSplit',
} as const;
export type ArgvKind = (typeof ArgvKind)[keyof typeof ArgvKind];

export interface ArgvResolution {
  kind: ArgvKind;
  /** The tokens as received (empty for `stdin`). */
  requests: string[];
  /** For `shellSplit`: the tokens rejoined with single spaces parse as one JSON object. */
  rejoins: boolean;
}

function parses(token: string): boolean {
  try {
    JSON.parse(token);
    return true;
  } catch {
    return false;
  }
}

export function resolveArgvRequests(tokens: string[]): ArgvResolution {
  if (tokens.length === 1 && tokens[0] === '-') {
    return { kind: ArgvKind.stdin, requests: [], rejoins: false };
  }
  if (tokens.length <= 1) return { kind: ArgvKind.requests, requests: tokens, rejoins: false };
  if (tokens.every(parses)) return { kind: ArgvKind.multiPage, requests: tokens, rejoins: false };
  return { kind: ArgvKind.shellSplit, requests: tokens, rejoins: parses(tokens.join(' ')) };
}

/**
 * Every subcommand `index.ts` dispatches on. A token that is not JSON but IS one of these is not
 * quoting damage: it is the subcommand name arriving twice (measured 2026-09-06,
 * l474tropkp91kef2hy1b - a python `subprocess.run` with a LIST argv, no shell at all, whose list
 * already ended with `step` and appended `['step', payload]`). The old answer spent its whole
 * output on apostrophes and backticks, none of which applied, and named neither token it got.
 */
const SUBCOMMANDS = new Set([
  'capture-message',
  'counts',
  'next',
  'push-notice',
  'remember-transcript',
  'report',
  'status',
  'step',
  'sweep-transcript',
  'watch',
]);

/**
 * What guide-cli actually received, safe to print on ONE line of a log a human and other agents
 * read. A payload carries arbitrary text, so: whitespace (newlines included) collapses to single
 * spaces, control characters become `\xNN`, the result is clamped to `limit` characters with the
 * full length named, and it is wrapped in guillemets so nothing inside it can start a line - a
 * forged `STEP` line or refusal banner cannot reach column 0 through the echo.
 */
export function echoReceived(text: string, limit = 120): string {
  const flat = text
    .replace(/\s+/g, ' ')
    // Control AND format characters: a zero-width or bidi-override character in a payload would
    // otherwise reorder the line a human reads without appearing in it.
    .replace(/[\p{Cc}\p{Cf}]/gu, c => `\\u${(c.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`)
    .trim();
  const shown = flat.length > limit ? `${flat.slice(0, limit)}...` : flat;
  return `«${shown}» (${text.length} chars received)`;
}

/**
 * How many complete JSON objects/arrays sit CONCATENATED in `text`, or 0 when it is not that shape
 * at all. Two payloads written back-to-back into one stdin heredoc is a measured trigger of the
 * invalid-JSON refusal (8euz5tyyqk7j5tyv16q2, note dx014786) and it looks nothing like quoting
 * damage, so naming the count is the whole fix.
 */
export function concatenatedJsonCount(text: string): number {
  const t = text.trim();
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = 0;
  let count = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (depth > 0 && c === '"') {
      inString = true;
      continue;
    }
    if (c === '{' || c === '[') {
      if (depth === 0) start = i;
      depth++;
      continue;
    }
    if (c === '}' || c === ']') {
      depth--;
      if (depth < 0) return 0;
      if (depth === 0) {
        try {
          JSON.parse(t.slice(start, i + 1));
        } catch {
          return 0;
        }
        count++;
      }
      continue;
    }
    if (depth === 0 && !/\s/.test(c)) return 0;
  }
  return depth === 0 && !inString ? count : 0;
}

/**
 * The refusal for `shellSplit`. Every branch ECHOES the tokens it received, because the two
 * recorded triggers were both identified instantly by that alone: token 1 of the argv door names
 * the cause where a paragraph about apostrophes could not.
 *
 * A token that is a known SUBCOMMAND name is answered on its own terms - that shape reaches here
 * through a list argv with no shell involved, so quoting advice is not merely unhelpful, it is
 * wrong (note dxbfc46c on e20420nem7dn0im8n59w).
 */
export function shellDamagePrompt(resolved: ArgvResolution): string {
  const echo = resolved.requests.map((t, i) => `  token ${i + 1} = ${echoReceived(t)}`);
  const doubled = resolved.requests.find(t => SUBCOMMANDS.has(t.trim()));
  if (doubled !== undefined) {
    return [
      `⚠ argv holds the subcommand name again — you passed \`${doubled.trim()}\` twice, so guide-cli read ${resolved.requests.length} arguments where it takes one payload.`,
      ...echo,
      `  Fix: send the payload ALONE after the subcommand — \`guide step '<json>'\`. If you build argv as a list, the list must not already end with \`${doubled.trim()}\` before you append it. No shell quoting is involved in this one.`,
    ].join('\n');
  }
  const lines = [
    `⚠ your shell split ONE payload into ${resolved.requests.length} arguments — this is quoting damage, not a multi-page batch, and guide-cli never received the object you sent.`,
    ...echo,
    "  Cause: an apostrophe inside a single-quoted payload ('…it's…') closes the quote, so the words after it become separate arguments. Backticks are the same hazard the other way: inside double quotes the shell EXECUTES them before guide-cli runs.",
    '  Fix: send the payload on STDIN, where no shell quoting applies — write it to a file and run `guide step - < payload.json` (or pipe it in). Do not re-quote it on the command line.',
  ];
  if (resolved.rejoins) {
    lines.push(
      '  Not reassembled on purpose: the tokens rejoined with spaces do parse, but the apostrophes are already gone from them, so accepting that would record prose you never wrote.',
    );
  }
  return lines.join('\n');
}

/**
 * The refusal for `step -` that read an EMPTY stdin. Routing an empty payload would answer with
 * the default work page at exit 0, which reads as success while the caller's write is gone —
 * measured 2026-09-17 against the vendored standalone entry, whose `CLI.stdin` was pinned to the
 * test-only empty sink so EVERY heredoc payload was swallowed exactly that way. The silence is the
 * bug, so this is a hard error even when nothing is wrong with the tracker itself.
 */
export function emptyStdinPrompt(): string {
  return [
    '⚠ `step -` read an EMPTY payload from stdin — nothing was routed and NOTHING WAS WRITTEN.',
    '  Refused rather than routed: an empty request would have answered with the default page at exit 0, and you would have read that as your write succeeding.',
    '  Cause: stdin was closed, empty, or never connected — `guide step -` typed with no redirect, a heredoc whose body went somewhere else, or a wrapper that runs the CLI without passing its stdin through.',
    "  Fix: send the payload on stdin as ONE JSON object — `guide step - <<'JSON'` … `JSON` (the quoted marker stops the shell expanding `$` and backticks), or `guide step - < payload.json`.",
  ].join('\n');
}
