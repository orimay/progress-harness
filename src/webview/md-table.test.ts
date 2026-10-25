import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { renderMarkdown } = await import('./md.ts');

const rows = [
  '| Lane | Before | After |',
  '| --- | --- | --- |',
  '| Task workers | $58.92, 90 sessions, $0.65 each | $37.98, 51 sessions, $0.74 each |',
  '| Other | $0.75 | $0.66 |',
  '| **Total** | **$68.70**, 195 sessions | **$43.87**, 110 sessions |',
];

describe('markdown tables', () => {
  it('renders header, separator and rows as a table', () => {
    const html = renderMarkdown(`**Cost per lane:**\n\n${rows.join('\n')}\n\nAfter text.`);
    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html).toContain('<th>Lane</th>');
    expect(html.match(/<tr>/g)).toHaveLength(4);
    expect(html).toContain('<td><strong>Total</strong></td>');
    expect(html).toContain('<td>$0.75</td>');
    expect(html).not.toContain('---');
    expect(html).toContain('After text.');
  });

  it('renders the same table with blank lines between rows', () => {
    const html = renderMarkdown(rows.join('\n\n'));
    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html.match(/<tr>/g)).toHaveLength(4);
  });

  it('leaves pipe text without a separator row as a paragraph', () => {
    const html = renderMarkdown('| a | b |\n| c | d |');
    expect(html).not.toContain('<table');
    expect(html).toContain('| a | b |');
  });

  it('escapes html in cells', () => {
    const html = renderMarkdown('| x |\n|---|\n| <b>y</b> |');
    expect(html).toContain('&lt;b&gt;');
  });
});
