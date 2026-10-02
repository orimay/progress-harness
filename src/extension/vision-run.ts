/**
 * THE VISION SIDE-RUN: what a sighted model is asked, on behalf of a lane that cannot see.
 *
 * The describe-once rule already exists — an agent opens a file, writes what it saw with
 * `guide attachment describe`, and every later reader gets the description instead of the bytes.
 * This module is that rule's stand-in half: when the lane's own model reports no image input, a
 * capable hop is asked to look ONCE, write the description, and hand the work straight back.
 *
 * USER RULING, 2026-09-22: the side-run "must have an awesome prompt to properly instruct what and
 * how and why to extract and describe", and "it must know which context to extract". The prompt is
 * the whole quality of this feature: no lane after this one can look at the file again, so anything
 * the describer leaves out is lost for the rest of the task. A generic caption helps nobody.
 *
 * Kept apart from the spawn path on purpose — the text is the thing worth asserting on, and a
 * template buried in a spawn callback is a template that is never read again.
 */

/** What the describer is told the work is, so it can extract what THIS task turns on. */
export interface VisionContext {
  /** The task the attachment is blocking. */
  title: string;
  /** Its acceptance criteria, in order. Empty is fine — a freshly triaged task may have none. */
  acceptanceCriteria?: string[];
  /**
   * The message, question or context entry the file arrived with, VERBATIM. All three arrival paths
   * land here; the describer is never told which one it was, because it does not change the job.
   */
  originating?: string;
}

export interface VisionAttachment {
  /** The `att:<sid>` an agent passes to `guide attachment open|describe`. */
  sid: string;
  name: string;
  mime: string;
}

export interface VisionRunInput {
  context: VisionContext;
  /** The undescribed attachments, all of them in one run — one look, one hand-back. */
  attachments: VisionAttachment[];
  /** How this lane invokes the CLI (`cliInvocation()` — `guide`, or the bun entry in dev). */
  cli: string;
  /** The model the lane would have run, named so the describer knows who it is writing for. */
  onBehalfOf: string;
}

/**
 * The prompt, filled. Four parts, in this order, because the WHY is what turns a caption into a
 * transcription and it has to land before the instructions do.
 */
export function visionRunPrompt(input: VisionRunInput): string {
  const { context: c, cli } = input;
  const files = input.attachments
    .map(a => `- att:${a.sid} — ${a.name} (${a.mime})`)
    .join('\n');
  const acs = (c.acceptanceCriteria ?? []).filter(a => a.trim() !== '');

  return [
    'You are looking at files on behalf of another model that cannot see them.',
    '',
    'WHY THIS MATTERS',
    `The model running this task is ${input.onBehalfOf}. It has no image input: it will never see`,
    'these files, and neither will any lane after it. Your description REPLACES the file for every',
    'later reader. Whatever you do not write down is lost for this task — nobody can go back and',
    'look again. Write as if you are the last person who will ever see it, because you are.',
    '',
    'THE WORK THIS BELONGS TO',
    `Task: ${c.title}`,
    ...(acs.length
      ? ['Acceptance criteria:', ...acs.map((a, i) => `  ${i + 1}. ${a}`)]
      : ['Acceptance criteria: none recorded yet.']),
    ...(c.originating?.trim()
      ? ['', 'The file arrived with this, verbatim:', quote(c.originating.trim())]
      : []),
    '',
    'Extract what THIS task turns on, in full. If the file plainly has nothing to do with the task,',
    'say so and describe it anyway — do not invent a connection to make it fit.',
    '',
    'THE FILES',
    files,
    '',
    'HOW TO DESCRIBE',
    '- Transcribe text VERBATIM, never summarised: error messages, stack traces, code, URLs, ids,',
    '  numbers, field labels, button text, log lines. Keep the source spelling, casing and',
    '  punctuation, including its mistakes.',
    '- Name what the artifact is first — a screenshot of an app, a terminal, a diagram, a design',
    '  mock, a photo of a screen, a scan.',
    '- Describe layout, colour and state only where they carry meaning: which tab is selected, what',
    '  is disabled, which row is highlighted, what is red.',
    '- Say plainly what is unreadable — "the third line is cut off", "the text under the cursor is',
    '  too blurry to read". Never guess at it and never fill it in from context.',
    '',
    'WHAT NOT TO DO',
    '- No advice, no proposed fix, no next steps. The description is evidence; the lane that reads',
    '  it does the deciding.',
    '- No speculation about why the file was sent or what the person meant.',
    '- No praise, no preamble, no sign-off.',
    '',
    'HOW TO DO IT',
    ...input.attachments.flatMap(a => [
      `${cli} attachment open ${a.sid} --out <path>   then read that path`,
      `${cli} attachment describe ${a.sid} "<everything you got from it>"`,
    ]),
    '',
    'Describe every file listed above, then stop. Change nothing else: no edits, no task updates,',
    'no comments. The lane that asked for this is waiting on you and resumes the moment you exit.',
  ].join('\n');
}

/** The originating text, marked off so a describer cannot mistake it for instructions to follow. */
function quote(text: string): string {
  return text
    .split('\n')
    .map(l => `> ${l}`)
    .join('\n');
}

/** The activity line for one side-run. USER RULING, 2026-09-21: no silent fallback — a run nobody
 *  asked for is announced, with who looked and on whose behalf. */
export function visionRunLine(opts: {
  profile: string;
  model: string;
  onBehalfOf: string;
  count: number;
}): string {
  const files = opts.count === 1 ? '1 file' : `${opts.count} files`;
  return `${opts.profile} · ${opts.model} is reading ${files} for ${opts.onBehalfOf}, which reports no image input`;
}

/** The activity line once the look has landed, so the board does not sit on the side-run line
 *  while the lane respawns on its own model. */
export function visionDoneLine(opts: {
  profile: string;
  model: string;
  onBehalfOf: string;
  count: number;
  /** The lane that waited on the look — `triage`, `task`. */
  lane: string;
}): string {
  const files = opts.count === 1 ? '1 file' : `${opts.count} files`;
  return `${opts.profile} · ${opts.model} described ${files} — ${opts.lane} resumes on ${opts.onBehalfOf}`;
}
