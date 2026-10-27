/**
 * Tiny markdown → HTML renderer for the webview (CSP forbids external libs, and the content is
 * our own tracker text). Everything is HTML-escaped first, so no raw tags ever survive the
 * renderer — the output is safe to drop into `v-html`.
 */
import { linkifyTaskRefs } from './task-refs.ts';

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Emphasis, inline code and links on an already-escaped line. */
function inline(s: string): string {
  // Inline code first — its content must never be interpreted as formatting.
  let out = '';
  const parts = s.split('`');
  for (let p = 0; p < parts.length; p++) {
    out += p % 2 === 1 ? `<code>${esc(parts[p])}</code>` : esc(parts[p]);
  }
  // Task references LAST, over the assembled line: that way `task:<id>` written inside backticks
  // is linked too, and no emphasis pass can run over the title text the link carries.
  return linkifyTaskRefs(
    out
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(
        /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener">$1</a>',
      ),
  );
}

function block(text: string, level: number): string {
  return `<h${level} class="md-h${level}">${inline(text.trim())}</h${level}>`;
}

function isRow(line: string): boolean {
  return /^\s*\|.*\|\s*$/.test(line);
}

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
}

/** Render a markdown source string to a safe HTML fragment. */
export function renderMarkdown(src: string): string {
  const raw = src.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  let code: null | string[] = null;
  let list: null | { ordered: boolean; items: string[] } = null;

  const flushList = () => {
    if (!list) return;
    const items = list.items.map(it => `<li>${inline(it.trim())}</li>`);
    out.push(list.ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
    list = null;
  };
  const flushCode = () => {
    if (code) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
    code = null;
  };

  for (; i < raw.length; i++) {
    const line = raw[i];
    if (line.startsWith('```')) {
      flushList();
      if (code) {
        flushCode();
        continue;
      }
      code = [];
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    // Table: a pipe row followed by a separator row. Blank lines between rows are skipped, since
    // pasted tables arrive with one after every row.
    const nextRow = (from: number) => {
      let j = from;
      while (j < raw.length && /^\s*$/.test(raw[j])) j++;
      return j < raw.length && isRow(raw[j]) ? j : -1;
    };
    const sep = isRow(line) ? nextRow(i + 1) : -1;
    if (sep >= 0 && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(raw[sep])) {
      flushList();
      const head = cells(line).map(c => `<th>${inline(c)}</th>`).join('');
      const body: string[] = [];
      i = sep;
      for (let j = nextRow(i + 1); j >= 0; j = nextRow(j + 1)) {
        body.push(`<tr>${cells(raw[j]).map(c => `<td>${inline(c)}</td>`).join('')}</tr>`);
        i = j;
      }
      // Wrapped so a wide table scrolls sideways inside its card instead of overflowing it.
      out.push(
        `<div class="md-table-scroll"><table class="md-table"><thead><tr>${head}</tr></thead><tbody>${body.join('')}</tbody></table></div>`,
      );
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      flushList();
      out.push(block(h[2], h[1].length));
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      flushList();
      out.push(`<blockquote>${inline(quote[1])}</blockquote>`);
      continue;
    }
    const ul = /^[-*]\s+(.*)$/.exec(line);
    const ol = /^\d+\.\s+(.*)$/.exec(line);
    if (ul || ol) {
      if (!list || list.ordered !== Boolean(ol)) {
        flushList();
        list = { ordered: Boolean(ol), items: [] };
      }
      list.items.push((ul?.[1] ?? ol![1]).replace(/^\[[ xX]\]\s*/, ''));
      continue;
    }
    const bullet = /^\s*$/.exec(line);
    if (bullet) {
      flushList();
      out.push('<p class="md-p"></p>');
      continue;
    }
    flushList();
    out.push(`<p class="md-p">${inline(line)}</p>`);
  }
  flushList();
  flushCode();
  return out.join('\n');
}

/** First N chars of a block of text with a markdown-stripped, single-line preview. */
export function previewOf(src: string, max = 220): string {
  const plain = src
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*\-\d.\s]+/g, m => (m.trim() ? ' ' : m))
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}
