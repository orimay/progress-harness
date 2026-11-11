import type { Surreal } from 'surrealdb';
import { isAbsolute, normalize } from 'node:path';
import { listRecipes } from './recipes/store.ts';

/**
 * VALIDATION GUIDES. USER, 2026-11-11: one guide per PRODUCT (an app, a CLI), not per feature,
 * bound to the project paths that product lives in. Stored as recipes "guide:<name>" so they get
 * history, trial, retire and the Guidance tab for free.
 *
 * Paths collapse: a nested path joins its parent, inside one guide and across guides. The one
 * exception is a deliberate carve-out ("carveOut": a different product living inside another's
 * folder), shown as "[parent]/rest". A file belongs to the guide whose path is nearest above it.
 */

export const GUIDE_OP = 'guide:';
/** Shorter steps than this cannot say how to start, drive and read a product. */
export const MIN_STEPS = 200;

export interface GuideBody {
  paths: string[];
  carveOut: boolean;
  steps: string;
}
export interface Guide extends GuideBody {
  name: string;
  version: number;
}

const inside = (child: string, parent: string) =>
  parent === '' || child === parent || child.startsWith(`${parent}/`);

function cleanPath(raw: string): null | string {
  const p = normalize(raw.trim()).replace(/\/+$/, '');
  if (isAbsolute(p) || p === '..' || p.startsWith('../')) return null;
  return p === '.' ? '' : p;
}

/** Every guide this project holds, by name. */
export async function listGuides(db: Surreal, root: string): Promise<Guide[]> {
  const seen = new Set<string>();
  const out: Guide[] = [];
  for (const r of await listRecipes(db, root)) {
    if (!r.op.startsWith(GUIDE_OP) || seen.has(r.op)) continue;
    seen.add(r.op);
    const b = (r.body ?? {}) as Partial<GuideBody>;
    out.push({
      name: r.op.slice(GUIDE_OP.length),
      version: r.version,
      paths: b.paths ?? [],
      carveOut: !!b.carveOut,
      steps: String(b.steps ?? ''),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The guide whose path is nearest above `file`, or undefined. */
export function guideFor(guides: Guide[], file: string): Guide | undefined {
  let best: { g: Guide; depth: number } | undefined;
  for (const g of guides)
    for (const p of g.paths)
      if (inside(file, p) && (!best || p.length > best.depth)) best = { g, depth: p.length };
  return best?.g;
}

/** A carve-out path as "[parent]/rest"; any other path as is. */
export function shownPath(guides: Guide[], path: string): string {
  const owner = guides.find(g => g.paths.includes(path));
  if (!owner?.carveOut) return path;
  const parent = guides
    .filter(g => g !== owner)
    .flatMap(g => g.paths)
    .filter(p => p !== path && inside(path, p))
    .sort((a, b) => b.length - a.length)[0];
  return parent === undefined ? path : `[${parent}]${path.slice(parent.length)}`;
}

const CARVE_RULE =
  'carveOut only when sub-path is DIFFERENT PRODUCT: started differently, driven differently, AND result seen elsewhere ' +
  '(CLI folder inside extension whose panel is clicked in editor). NOT for new screen, panel, module or feature of same product, ' +
  'NOT for second way to check same code (story viewer beside app, unit tests beside CLI): add section to parent guide.';

/** The body to store, or why this write is refused. */
export async function guideWriteProblem(
  db: Surreal,
  root: string,
  op: string,
  raw: unknown,
): Promise<{ body: GuideBody } | { problem: string }> {
  const b = (raw ?? {}) as Partial<GuideBody>;
  if (!Array.isArray(b.paths) || !b.paths.every(p => typeof p === 'string') || b.paths.length === 0)
    return { problem: '"paths" missing: project-relative folders this product lives in.' };
  const cleaned: string[] = [];
  for (const p of b.paths) {
    const c = cleanPath(p);
    if (c === null) return { problem: `path "${p}" is outside this project.` };
    cleaned.push(c);
  }
  const paths = [...new Set(cleaned)]
    .filter(p => !cleaned.some(q => q !== p && inside(p, q)))
    .sort();
  const steps = String(b.steps ?? '').trim();
  if (steps.length < MIN_STEPS)
    return {
      problem: `"steps" too thin (${steps.length} chars, need ${MIN_STEPS}+): say how to start product on throwaway state, drive it like user, where outcome shows, what pass and fail look like, traps, fallback.`,
    };
  const carveOut = b.carveOut === true;
  const name = op.slice(GUIDE_OP.length);
  const others = (await listGuides(db, root)).filter(g => g.name !== name);
  let carved = false;
  for (const p of paths)
    for (const g of others)
      for (const q of g.paths) {
        if (p === q)
          return {
            problem: `"${p}" already belongs to guide "${g.name}". Same product = merge into it, retire this one.`,
          };
        if (inside(p, q)) {
          if (!carveOut)
            return {
              problem: `"${p}" sits inside guide "${g.name}" ("${q}"): joins it. Merge there, or send "carveOut":true. ${CARVE_RULE}`,
            };
          carved = true;
        } else if (inside(q, p) && !g.carveOut)
          return {
            problem: `"${p}" would swallow guide "${g.name}" ("${q}"). Same product = merge "${g.name}" in, retire it. Different product = "${g.name}" sends "carveOut":true. ${CARVE_RULE}`,
          };
      }
  if (carveOut && !carved)
    return { problem: `"carveOut" but no path sits inside another guide: drop it.` };
  return { body: { paths, carveOut, steps } };
}

/** How to keep the guide set — shown on the guides page and in the verdict gate. Caveman, no tool names. */
export const GUIDE_HOW =
  'GUIDE = how stranger exercises ONE PRODUCT from user seat. Broad product (web app, CLI, extension panel), never feature/screen. Bound to project paths product lives in.\n' +
  'Body: {"paths":["<folder>",…],"steps":"<guide>"} (+"carveOut":true, rare). One guide may own unrelated folders. Nested folder joins parent.\n' +
  'STEPS MUST SAY: 1) start product on throwaway state (cmd, port, seed data, env); 2) drive it like user (where to click/type/call); 3) where outcome shows + how to read it; ' +
  '4) pass vs fail look; 5) traps met (cache, stale build, second instance, timing); 6) user seat out of reach → fallback: walk each user story through code paths it takes, check each edge case has test mocking only outer boundaries. ' +
  'STEPS FORMAT: Markdown person reads easily: one short lead line, then numbered list "1." one step per line, sub-bullets for detail, backticks for commands and paths. Never one long line of "1) 2)".\n' +
  'Write so fresh agent with zero context succeeds first try. Concrete commands, paths, expected output. No vague "verify it works".\n' +
  'BEFORE ANY CHANGE: read EVERY guide here. Then settle whole set — extend, merge, split, new, retire, any mix — until each product has one guide and nothing known is lost (move content before retiring its holder).\n' +
  'NEW: {"page":"learn","op":"guide:<product>","recipe":{"paths":[…],"steps":"…"},"reason":"<what you found>","trial":["<argv proving start/drive works>"]}\n' +
  'EXTEND/MERGE: {"page":"recipe","op":"guide:<product>","recipe":{…whole new body…},"expect":<version>,"reason":"..","trial":[..]}\n' +
  'RETIRE: {"page":"recipe","op":"guide:<product>","retire":true,"expect":<version>,"reason":"<where content went>"} — history kept.\n' +
  `CARVE-OUT: ${CARVE_RULE} Shown as "[parent]/rest". Steps converge with parent later → merge back, retire.\n` +
  'NO RELIABLE WAY: question to user (how can this product be validated?), stop until answered, file answer as guide.';

/** `{"page":"guides"}`: every guide in full, then how to keep the set. */
export async function runGuidesPage(db: Surreal, root: string): Promise<number> {
  const gs = await listGuides(db, root);
  if (!gs.length) console.log('No guides yet.');
  for (const g of gs) {
    console.log(
      `guide "${g.name}" v${g.version}${g.carveOut ? ' (carve-out)' : ''} — ${g.paths.map(p => shownPath(gs, p) || '<whole project>').join(', ')}`,
    );
    console.log(`  ${g.steps.replace(/\n/g, '\n  ')}`);
  }
  console.log(`\n${GUIDE_HOW}`);
  return 0;
}
