import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE ANSWERED LIST IS A SURFACE, AND IT IS WIRED END TO END.
 *
 * The Vue components are not mounted here on purpose (see vitest.config.ts: the webview is built
 * by the vite config and proven in a real browser). What this file pins is the seam a browser run
 * cannot fail on later without somebody noticing — the four places the answered list has to be
 * named, and the fact that they name the SAME things. Drop `answeredQuestions` from the host
 * projection, or rename the intent on one side only, and the browser run keeps passing against an
 * old build while the real board goes quiet.
 *
 * The rendered proof (the section painted, an Acknowledge click, the item gone afterwards) is a
 * playwright run against `dist/web/preview.html`. The proof that acknowledging DESTROYS NOTHING is
 * `src/tracker/acknowledge-question.test.ts`, which reads the row back after the write.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

describe('the answered-questions surface is wired end to end', () => {
  it('projects the answered list onto the board snapshot', () => {
    const guide = read('src/extension/guide.ts');
    expect(guide).toContain('answeredQuestions:');
    expect(guide).toContain('answeredQuestionsMore:');
    // The list is READ in the board's one transaction, with the same page cap the projection
    // above documents — so the "and N more" line counts against the instant the board describes.
    expect(guide).toContain('readBoard(db, ANSWERED_QUESTIONS_PAGE)');
    expect(read('src/tracker/db/board-read.ts')).toContain('foldAnsweredUnacknowledged');
  });

  it('keeps the user’s answer and a worker’s settlement in separate fields', () => {
    // They are never merged into one "resolution" string. A settlement is a worker's reasoning on
    // recorded evidence, and no surface may render it as something the user said.
    const protocol = read('src/shared/protocol.ts');
    expect(protocol).toContain('export interface BoardAnsweredQuestion');
    expect(protocol).toMatch(/answer\?: string;/);
    expect(protocol).toMatch(/settled\?: string;/);
  });

  it('renders both shapes, and labels the settled one as not the user’s words', () => {
    const tab = read('src/webview/components/QuestionsTab.vue');
    expect(tab).toContain('snapshot.answeredQuestions');
    expect(tab).toContain('Answered questions');
    expect(tab).toContain('settled on evidence — not your words');
    // The cap has to be visible: a list silently missing rows is worse than a long one.
    expect(tab).toContain('answeredQuestionsMore');
  });

  it('names the same acknowledge intent in the component, the protocol and the host', () => {
    expect(read('src/webview/components/QuestionsTab.vue')).toContain(
      "type: 'acknowledgeQuestion'",
    );
    expect(read('src/shared/protocol.ts')).toContain("type: 'acknowledgeQuestion'");
    const host = read('src/extension/index.ts');
    expect(host).toContain("case 'acknowledgeQuestion':");
    // Routed through the `question` step page rather than writing the row here, so the page's
    // refusals (still open, already acknowledged) hold for the dashboard too.
    expect(host).toMatch(/page: 'question',[\s\S]{0,120}acknowledge: true/);
  });

  it('carries an answered question in the preview fixture, so the browser run has one to show', () => {
    const fixture = read('src/webview/preview/snapshot.js');
    expect(fixture).toContain('answeredQuestions:');
    expect(fixture).toContain('answeredQuestionsMore:');
    expect(fixture).toContain('settledBy:');
  });
});
