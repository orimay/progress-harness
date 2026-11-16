import { RecordId, type Surreal } from 'surrealdb';
import { markRecipeVerified, projectFingerprint, resolveRecipe, reviseRecipe } from './store.ts';
import { redact, redactValue, trialRecipe } from './trial.ts';

/**
 * `ingest` page — a pasted docs link or note becomes recipe PROPOSALS. The agent reads the source
 * and sends one proposal per recipe change; each is trialled in a throwaway copy and stored, never
 * applied. Passing ones wait as `awaiting-approval`; only the user (`fromUser`) applies or
 * dismisses them.
 */

export interface IngestInput {
  source?: string;
  proposals?: unknown;
  approve?: string | string[];
  dismiss?: string | string[];
  fromUser?: boolean;
  task?: string;
}

interface Proposal {
  op: string;
  recipe: unknown;
  reason: string;
  trial: string[];
  uses?: string[];
}

type ProposalState = 'awaiting-approval' | 'trial-failed' | 'applied' | 'dismissed';

interface ProposalRow extends Proposal {
  id: RecordId;
  source: string;
  scope: string;
  state: ProposalState;
  exitCode: null | number;
  output: string;
  at: Date;
}

const USAGE =
  'Send: {"page":"ingest","source":"<docs link or pasted note>","proposals":[{"op":"<op>","recipe":<body>,"reason":"<what the source says>","trial":["<argv>"]}]}';

function refuse(error: string, fix: string): number {
  console.log(`⚠ ${error}`);
  console.log(fix);
  return 1;
}

const ids = (v?: string | string[]) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const shortId = (r: ProposalRow) => String(r.id.id);

function valid(p: unknown): p is Proposal {
  if (!p || typeof p !== 'object') return false;
  const x = p as Record<string, unknown>;
  return (
    typeof x.op === 'string' && x.op.trim() !== '' && x.recipe !== undefined &&
    typeof x.reason === 'string' && x.reason.trim() !== '' &&
    Array.isArray(x.trial) && x.trial.length > 0 && x.trial.every(a => typeof a === 'string')
  );
}

async function rows(db: Surreal, scope: string): Promise<ProposalRow[]> {
  await db.query('DEFINE TABLE IF NOT EXISTS recipe_proposal SCHEMALESS');
  const [r] = await db.query<[ProposalRow[]]>('SELECT * FROM recipe_proposal WHERE scope = $scope ORDER BY at', { scope });
  return r;
}

async function settle(db: Surreal, root: string, s: IngestInput): Promise<number> {
  if (s.fromUser !== true)
    return refuse(
      'applying or dismissing a proposal is the USER\'s decision.',
      'Agent proposes with {"page":"ingest","source":..,"proposals":[..]} and leaves approval to the user.',
    );
  const all = await rows(db, root);
  const find = (id: string) => all.find(r => shortId(r) === id);
  for (const id of ids(s.dismiss)) {
    const r = find(id);
    if (!r || r.state !== 'awaiting-approval') return refuse(`no proposal ${id} awaiting approval.`, 'List: {"page":"ingest"}');
    await db.query('UPDATE $id SET state = "dismissed"', { id: r.id });
    console.log(`✓ proposal ${id} ("${r.op}") dismissed; nothing applied.`);
  }
  for (const id of ids(s.approve)) {
    const r = find(id);
    if (!r || r.state !== 'awaiting-approval') return refuse(`no proposal ${id} awaiting approval.`, 'List: {"page":"ingest"}');
    const cur = await resolveRecipe(db, r.op, root);
    const expect = cur?.scope === root ? cur.version : 0;
    const w = await reviseRecipe(db, {
      op: r.op, scope: root, body: r.recipe, uses: r.uses, expect,
      reason: `${r.reason} (from ${r.source})`, source: 'user',
    });
    if (!('version' in w))
      return refuse(`proposal ${id} not applied: ${'refused' in w ? w.refused : `version conflict, now ${w.conflict.current}`}.`, 'List: {"page":"ingest"}');
    await markRecipeVerified(db, r.op, root, projectFingerprint(root));
    await db.query('UPDATE $id SET state = "applied"', { id: r.id });
    console.log(`✓ proposal ${id} applied: "${r.op}" now version ${w.version}.`);
  }
  return 0;
}

export async function runIngestPage(db: Surreal, root: string, s: IngestInput): Promise<number> {
  if (s.approve !== undefined || s.dismiss !== undefined) return settle(db, root, s);

  if (s.source === undefined && s.proposals === undefined) {
    const all = await rows(db, root);
    if (!all.length) {
      console.log('No recipe proposals for this folder.');
      console.log(USAGE);
      return 0;
    }
    for (const r of all)
      console.log(`[${shortId(r)}] ${r.state} "${r.op}" from ${r.source} — ${r.reason} — ${JSON.stringify(r.recipe)} (trial exit ${r.exitCode ?? 'none'})`);
    console.log('User applies: {"page":"ingest","approve":"<id>","fromUser":true} · dismiss: "dismiss":"<id>"');
    return 0;
  }

  const source = s.source?.trim();
  if (!source) return refuse('"source" missing: the docs link or pasted note the proposals come from.', USAGE);
  if (!Array.isArray(s.proposals) || s.proposals.length === 0)
    return refuse('"proposals" missing: one {op, recipe, reason, trial} per recipe change the source implies.', USAGE);
  const bad = s.proposals.findIndex(p => !valid(p));
  if (bad >= 0) return refuse(`proposal ${bad + 1} needs "op", "recipe", "reason" and non-empty "trial" argv.`, USAGE);

  const src = redact(source);
  for (const p of s.proposals as Proposal[]) {
    const t = await trialRecipe(db, {
      rev: { op: p.op, scope: root, body: p.recipe, uses: p.uses, expect: 0, reason: p.reason, source: `ingest:${src}` },
      folder: root,
      probe: p.trial,
      trusted: true,
      adopt: false,
    });
    const state: ProposalState = t.exitCode === 0 ? 'awaiting-approval' : 'trial-failed';
    const [[row]] = await db.query<[ProposalRow[]]>('CREATE recipe_proposal CONTENT $row', {
      row: {
        op: p.op, recipe: redactValue(p.recipe), reason: p.reason, trial: p.trial, uses: p.uses ?? [],
        source: src, scope: root, state, exitCode: t.exitCode ?? null, output: t.output, at: new Date(),
      },
    });
    console.log(`[${shortId(row)}] ${state} "${p.op}" (trial exit ${t.exitCode ?? 'none'})${state === 'trial-failed' ? `\n${t.output}` : ''}`);
  }
  console.log('Nothing applied. Proposals wait for the user: they apply them on the Recipes side or via {"page":"ingest","approve":"<id>","fromUser":true}.');
  return 0;
}
