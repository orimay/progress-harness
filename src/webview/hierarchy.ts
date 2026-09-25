/**
 * THE BOARD'S ONE HIERARCHY VOCABULARY.
 *
 * USER REPORT, 2026-09-22: "everything scans like a shitty mess … no visual hierarchy at all."
 * The cause was structural, not per-screen: all 21 components wrote their own `tv({...})` slots
 * from scratch, and every one of them independently reached for the same
 * `rounded-xl border-zinc-800/70 bg-zinc-900/40 p-3` panel and the same
 * `text-xs uppercase text-zinc-400` label. A rarely-touched settings strip, a counts grid and the
 * one section a screen exists FOR therefore came out at identical visual weight, so nothing on any
 * screen was dominant and nothing was subordinate.
 *
 * Emphasis is made by DE-emphasis (Refactoring UI ch2): the levels below matter because they are
 * used against each other. A screen picks ONE `SURFACE.lead` — its focal point — and everything
 * else steps down to `panel` or `quiet`. Three rungs, no more: a fourth would be nuance nobody can
 * see, and the checklist in `ui-design-mastery/references/visual-hierarchy.md` asks for exactly
 * three tiers of text for the same reason. The three TEXT tiers themselves are not tokens here —
 * they are already one set of utilities the whole webview shares and `contrast-palette.test.ts`
 * pins them: `text-zinc-100` primary, `text-zinc-400` secondary, `text-zinc-450` tertiary.
 * `zinc-200`/`zinc-300` are the secondary tier under another name, not a fourth level.
 *
 * COLOUR IS NOT A LEVEL HERE. The palette is pinned to WCAG AA by `contrast-palette.test.ts` and
 * the status colours (`status-palette.ts`: blue = open, green = active, purple = supervised,
 * yellow = blocked, orange = question, pink = done, red = fault, gray = disabled) carry MEANING,
 * never rank. Rank is carried by fill, spacing, size and weight, so the
 * hierarchy survives the grayscale test that colour-coding alone fails.
 */

/**
 * Three surface levels, from the section a screen is FOR down to the context it is read in.
 *
 * Each sets its own inner rhythm as well as its chrome: the lead panel is not just brighter, it is
 * roomier, and the quiet one is not just dimmer, it is tighter — spacing is half of what makes one
 * block outrank another, and splitting the two apart is how panels drifted to equal weight before.
 */
export const SURFACE = {
  /**
   * THE ONE THING THIS SCREEN IS FOR. Solid fill (not a 40% wash), a border a step brighter than
   * the page's, a shadow, and 16px of padding against everything else's 12px. At most one per
   * screen — a second one is two focal points, which is none.
   */
  lead: 'rounded-xl border border-zinc-700 bg-zinc-900 p-4 space-y-3 shadow-lg shadow-black/40',
  /** Ordinary content: the board's long-standing panel, unchanged, now explicitly the MIDDLE rung. */
  panel: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-3',
  /**
   * Context, settings and things already dealt with. NO BORDER — a border is visually heavy and
   * this rung's whole job is to stop competing; the block is held together by its fill and by the
   * space around it instead ("prefer spacing/background over borders", Refactoring UI).
   */
  quiet: 'rounded-xl bg-zinc-900/25 px-3 py-2.5 space-y-2',
} as const;

/**
 * Three rungs of label, one per surface level, so a label never outranks the thing it names.
 *
 * `lead` is deliberately NOT uppercase: sentence case at primary colour reads as a title, while
 * the uppercase-tracked form reads as a caption no matter how big it is set.
 */
export const HEADING = {
  /** Names a `SURFACE.lead` section. The only PANEL heading painted in primary text, and set at
   *  the same 14px/600 as a task title or a role name — one content-heading rung, used everywhere. */
  lead: 'text-sm font-semibold text-zinc-100',
  /** Names a `SURFACE.panel`. */
  panel: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
  /** Names a group INSIDE a panel — a task's "Done when", a counts group. Quiet on purpose: seven
   *  of these stacked at panel weight is the wall of identical labels the task view used to be. */
  group: 'text-[10px] font-semibold text-zinc-450 uppercase tracking-wider',
} as const;

/**
 * Three button levels. At most ONE `primary` visible per section; "cancel" is never primary.
 *
 * `destructive` is an OUTLINE that only turns red on hover, not a solid red fill: a rarely-used
 * removal must look LESS prominent than the safe action beside it until the reader has committed
 * to it ("hierarchy trumps semantics", Refactoring UI). Solid red belongs on a confirmation step,
 * which is not what these rows are.
 *
 * Sizing is part of the level, so a row that is deliberately denser than the default overrides it
 * AFTER the token (`${BTN.destructive} rounded-md text-[11px] px-2 py-1`) — tailwind-merge keeps
 * the last of each conflicting utility, so the level's colours survive and only the metrics change.
 */
const BTN_BASE =
  'rounded-lg text-xs font-medium px-3 py-1.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
export const BTN = {
  primary: `${BTN_BASE} bg-emerald-800 hover:bg-emerald-700 text-zinc-100`,
  secondary: `${BTN_BASE} border border-zinc-600 text-zinc-200 hover:bg-zinc-800`,
  destructive: `${BTN_BASE} border border-zinc-700 text-zinc-400 hover:text-rose-200 hover:border-rose-500/50 hover:bg-rose-500/10`,
} as const;

/**
 * A READING MEASURE for explanatory prose. This panel is also rendered in an editor-wide tab, where
 * an unconstrained paragraph ran to ~200 characters a line — nearly three times the 45-75 the eye
 * can track, which is why the help text on the Profiles tab read as a wall rather than as sentences.
 *
 * `ch` IS NOT A CHARACTER. It is the advance width of "0", and prose in this font averages about
 * 0.81 of that — so the `72ch` this token used to carry was not 72 characters, it was 89, still
 * over the band the docstring above asks for. Measured in the built board at 11px: `max-w-[72ch]`
 * resolved to a 498.87px box whose longest line held 89 characters; `max-w-[56ch]` resolves to
 * 388px and holds about 69. The ratio is a property of the font, not of the size, so one value
 * lands inside 45-75 at every type size the board uses.
 */
export const PROSE_MEASURE = 'max-w-[56ch]';
