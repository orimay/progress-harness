import type { Surreal } from 'surrealdb';
import { GUIDE_OP, guideWriteProblem } from '../guides.ts';
import {
  listRecipes,
  pinRecipe,
  recipeHistory,
  recipesElsewhere,
  resolveRecipe,
  retireRecipe,
  storedVersion,
} from './store.ts';
import { reuseRecipe, trialRecipe } from './trial.ts';

/**
 * `recipe` and `learn` step pages. Every write goes through a trial in a throwaway copy of the
 * project root; writes land at the project-root scope.
 */

export interface RecipePageInput {
  op?: string;
  recipe?: unknown;
  expect?: number;
  trial?: string[];
  pin?: boolean;
  /** Retire the op here: hidden from reads, history kept. Needs "expect" and "reason". */
  retire?: boolean;
  revert?: number;
  reason?: string;
  uses?: string[];
  task?: string;
  /** Project folder whose recipe to reuse here (adopted at machine level after a passing trial). */
  reuse?: string;
}

const show = (v: unknown) => JSON.stringify(v);

function refuse(error: string, fix: string): number {
  console.log(`⚠ ${error}`);
  console.log(fix);
  return 1;
}

const reviseUsage = (op: string, v: number | string) =>
  `Send: {"page":"recipe","op":"${op}","recipe":<new body>,"expect":${v},"reason":"<why>","trial":["<argv proving it>"]}`;

async function write(
  db: Surreal,
  root: string,
  s: RecipePageInput,
  op: string,
  body: unknown,
  expect: number,
): Promise<number> {
  if (!s.reason?.trim())
    return refuse('"reason" missing: say why this version exists.', reviseUsage(op, expect));
  if (op.startsWith(GUIDE_OP)) {
    const g = await guideWriteProblem(db, root, op, body);
    if ('problem' in g)
      return refuse(
        g.problem,
        'Read every guide first: {"page":"guides"}. Settle set, send again.',
      );
    body = g.body;
  }
  if (!Array.isArray(s.trial) || s.trial.length === 0 || !s.trial.every(a => typeof a === 'string'))
    return refuse(
      '"trial" missing: argv that proves the recipe, run in a throwaway copy of the folder. Exit 0 = adopt.',
      reviseUsage(op, expect),
    );
  const r = await trialRecipe(db, {
    rev: {
      op,
      scope: root,
      body,
      uses: s.uses,
      expect,
      reason: s.reason.trim(),
      source: s.task ?? 'agent',
    },
    folder: root,
    probe: s.trial,
    trusted: true,
  });
  if (r.adopted) {
    console.log(`✓ recipe "${op}" now version ${r.version} (trial exit 0).`);
    return 0;
  }
  if (r.refused)
    return refuse(
      `trial passed, write refused: ${r.refused}.`,
      `Read it again: {"page":"recipe","op":"${op}"}, then decide.`,
    );
  return refuse(
    `trial failed (exit ${r.exitCode ?? 'none'}): nothing written, prior version stays.\n${r.output}`,
    'Fix the recipe or the trial argv, send again.',
  );
}

export async function runRecipePage(
  db: Surreal,
  root: string,
  s: RecipePageInput,
): Promise<number> {
  const op = s.op?.trim();
  if (!op) {
    const ops = [...new Set((await listRecipes(db, root)).map(h => h.op))];
    console.log(ops.length ? `Ops stored here: ${ops.join(', ')}` : 'No ops stored here yet.');
    console.log('Read one: {"page":"recipe","op":"<op>"}. New op: {"page":"learn"}.');
    return 0;
  }
  const cur = await resolveRecipe(db, op, root);

  if (s.pin !== undefined) {
    if (!cur || cur.scope !== root)
      return refuse(
        `no recipe "${op}" at this folder to pin.`,
        `Read: {"page":"recipe","op":"${op}"}`,
      );
    await pinRecipe(db, op, root, s.pin);
    console.log(
      s.pin ? `✓ "${op}" pinned: harness may not revise it on its own.` : `✓ "${op}" unpinned.`,
    );
    return 0;
  }

  if (s.retire) {
    const here = cur?.scope === root ? cur.version : 0;
    if (!here)
      return refuse(
        `no recipe "${op}" at this folder to retire.`,
        `Read: {"page":"recipe","op":"${op}"}`,
      );
    const usage = `Send: {"page":"recipe","op":"${op}","retire":true,"expect":${here},"reason":"<where its content went>"}`;
    if (s.expect !== here)
      return refuse(`"expect" must name the version you read (now ${here}).`, usage);
    if (!s.reason?.trim()) return refuse('"reason" missing: say where its content went.', usage);
    const r = await retireRecipe(db, {
      op,
      scope: root,
      expect: here,
      reason: s.reason.trim(),
      source: s.task ?? 'agent',
    });
    if ('conflict' in r)
      return refuse(
        `version conflict: current is ${r.conflict.current}. Read again, decide again.`,
        usage,
      );
    console.log(
      `✓ "${op}" retired at version ${'version' in r ? r.version : here + 1}; its history stays readable here.`,
    );
    return 0;
  }

  const writing = s.recipe !== undefined || s.revert !== undefined;
  if (writing) {
    const here = cur?.scope === root ? cur.version : 0;
    if (typeof s.expect !== 'number')
      return refuse(
        `"expect" missing: name the version you read (now ${here}). Revise without it is refused.`,
        reviseUsage(op, here),
      );
    if (s.expect !== here)
      return refuse(
        `version conflict: you read ${s.expect}, current is ${here}. Read again, decide again.`,
        reviseUsage(op, here),
      );
    let body = s.recipe;
    if (s.revert !== undefined) {
      const old = (await recipeHistory(db, op, root)).find(v => v.version === s.revert);
      if (!old)
        return refuse(
          `no version ${s.revert} of "${op}" here.`,
          `Read history: {"page":"recipe","op":"${op}"}`,
        );
      body = old.body;
    }
    return write(db, root, s, op, body, s.expect);
  }

  if (s.reuse !== undefined) {
    if (
      !Array.isArray(s.trial) ||
      s.trial.length === 0 ||
      !s.trial.every(a => typeof a === 'string')
    )
      return refuse(
        '"trial" missing: argv that proves the recipe works here, run in a throwaway copy.',
        `Send: {"page":"recipe","op":"${op}","reuse":"${s.reuse}","trial":["<argv>"]}`,
      );
    const r = await reuseRecipe(db, { op, folder: root, probe: s.trial, from: s.reuse });
    if (r.adopted) {
      console.log(
        `✓ recipe "${op}" from ${s.reuse} reused at machine level, version ${r.version} (trial exit 0). A recipe at this folder still overrides it.`,
      );
      return 0;
    }
    return refuse(
      r.blocked ??
        r.refused ??
        `trial failed (exit ${r.exitCode ?? 'none'}): nothing written.\n${r.output}`,
      'Fix the trial argv, or learn a recipe for this folder.',
    );
  }

  if (!cur) {
    const kept = await recipeHistory(db, op, root);
    if (kept.length) {
      console.log(`"${op}" is retired here; history:`);
      for (const v of kept)
        console.log(`  v${v.version} by ${v.source}: ${v.reason} — ${show(v.body)}`);
    }
    for (const h of await recipesElsewhere(db, op, root))
      console.log(
        `Learned in ${h.scope} (v${h.version}): ${show(h.body)} — reuse: {"page":"recipe","op":"${op}","reuse":"${h.scope}","trial":["<argv>"]}`,
      );
    console.log(`No recipe "${op}" stored for this folder; seed (built-in) applies if it has one.`);
    console.log(
      `New op from a finding: {"page":"learn","op":"${op}","recipe":<body>,"reason":"<finding>","trial":["<argv>"]}`,
    );
    return 0;
  }
  console.log(
    `recipe "${op}" — version ${cur.version} at ${cur.scope || 'machine level'}${cur.pinned ? ', pinned' : ''}`,
  );
  console.log(`  current: ${show(cur.body)}`);
  if (cur.uses.length) console.log(`  uses: ${cur.uses.join(', ')}`);
  console.log('history:');
  for (const v of await recipeHistory(db, op, cur.scope))
    console.log(`  v${v.version} by ${v.source}: ${v.reason} — ${show(v.body)}`);
  console.log(
    `Revise: {"page":"recipe","op":"${op}","recipe":<body>,"expect":${cur.version},"reason":"..","trial":[..]} · ` +
      `revert: "revert":<v> instead of "recipe" · pin: {"page":"recipe","op":"${op}","pin":true|false}`,
  );
  return 0;
}

export async function runLearnPage(db: Surreal, root: string, s: RecipePageInput): Promise<number> {
  const op = s.op?.trim();
  if (!op || s.recipe === undefined)
    return refuse(
      '"op" and "recipe" required.',
      'Send: {"page":"learn","op":"<operation>","recipe":<body>,"reason":"<finding it comes from>","trial":["<argv>"]}',
    );
  const cur = await resolveRecipe(db, op, root);
  if (cur?.scope === root)
    return refuse(
      `"${op}" already exists here (version ${cur.version}): learn records new ops only.`,
      `Change it instead: {"page":"recipe","op":"${op}","recipe":<body>,"expect":${cur.version},"reason":"..","trial":[..]}`,
    );
  return write(db, root, s, op, s.recipe, await storedVersion(db, op, root));
}
