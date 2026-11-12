/**
 * What a weaver's resolution is re-validated against. Involved tasks come from the code the
 * resolution rewrites (the recipe's `origin` step names the commits that introduced it), never from
 * a guess; a landed child brings the parent ACs it covers. The review then splits every involved AC:
 * judged afresh, rerun on its recorded proof, promoted after a red rerun, or blocked for lack of a test.
 */
import type { LaneTask } from './lane-pool.ts';

/** One criterion in the review. `ac` is 1-based, as on the tracker. */
export interface AcRef {
  task: string;
  ac: number;
  text: string;
  /** Parent AC: the child task whose work covers it, whose fate it follows. */
  via?: string;
}

export interface ReviewPlan {
  /** Judged in full with fresh proof: the incoming task's ACs, touched ACs, parent ACs of a touched child. */
  judge: AcRef[];
  /** Untouched ACs whose recorded proof reran green in the space. */
  rerun: AcRef[];
  /** Untouched ACs whose recorded proof went red: promoted to full judgment (also listed in `judge`). */
  promoted: AcRef[];
  /** Touched ACs no test covers: the resolution cannot be accepted while any is here. */
  blocked: AcRef[];
}

/**
 * Landed tasks whose id appears in what `origin` printed (descriptions of the commits that
 * introduced the code the resolution rewrites), then the incoming task. Order of `landed` is kept.
 */
export function involvedFromOrigin(originOut: string, landed: LaneTask[], incoming: LaneTask): LaneTask[] {
  const words = new Set(originOut.split(/[^\w:.-]+/).filter(Boolean));
  const hit = landed.filter(t => t.id !== incoming.id && (words.has(t.id) || words.has(t.id.replace(/^task:⟨?|⟩$/g, ''))));
  return [...hit, incoming];
}

/** Parent ACs a child covers, as review entries that follow it. */
export const parentAcsOf = (t: LaneTask): AcRef[] =>
  t.parent ? (t.covers ?? []).map(c => ({ task: t.parent!, ac: c.ac, text: c.text, via: t.id })) : [];

/**
 * Splits the involved ACs. `changed` = paths the resolution changed; an AC is touched when the code
 * its proof covers is among them. `rerun` runs a recorded proof in the space and says if it passed.
 */
export function planReview(
  involved: LaneTask[],
  incoming: LaneTask,
  changed: string[],
  rerun: (check: string) => boolean,
): ReviewPlan {
  const plan: ReviewPlan = { judge: [], rerun: [], promoted: [], blocked: [] };
  const paths = new Set(changed);
  const hot = new Set<string>();
  for (const t of involved) {
    (t.acs ?? []).forEach((text, i) => {
      const ref: AcRef = { task: t.id, ac: i + 1, text };
      if (t.id === incoming.id) return void plan.judge.push(ref);
      const proof = t.proofs?.find(p => p.ac === i + 1);
      const touched = !proof?.check || proof.files.some(f => paths.has(f));
      if (touched) {
        hot.add(t.id);
        plan.judge.push(ref);
        // A touched AC must be re-provable: no recorded test = it blocks acceptance. A task that
        // records no proofs at all has unknown coverage: judged, not blocked.
        if (t.proofs && !proof?.check) plan.blocked.push(ref);
        return;
      }
      if (rerun(proof!.check!)) plan.rerun.push(ref);
      else {
        hot.add(t.id);
        plan.promoted.push(ref);
        plan.judge.push(ref);
      }
    });
  }
  // A parent AC follows its child: judged when the child is, kept on its rerun otherwise.
  for (const t of involved)
    for (const p of parentAcsOf(t)) (hot.has(t.id) || t.id === incoming.id ? plan.judge : plan.rerun).push(p);
  return plan;
}

/** Gaps a plan forces into a verdict: every blocked AC. */
export const blockedGaps = (plan: ReviewPlan): string[] =>
  plan.blocked.map(r => `AC ${r.ac} of ${r.task} ("${r.text}") is touched by the resolution but no test covers it`);
