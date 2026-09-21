// Manual contrast resolver for the nodes axe reports as INCOMPLETE (it refuses to judge an element
// whose background it cannot prove: overlapped, behind an <img>/<svg>, or too little text). It
// composites every ancestor background itself and reports a real number, so nothing is left unread.
(function () {
  const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const L = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const ratio = (a, b) => { const [x, y] = [L(a), L(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  // Computed colours come back in whatever space the author wrote: Tailwind v4 emits `oklch(...)`,
  // so a regex over the numbers reads a HUE as a blue channel. Let the canvas do the conversion.
  const cv = document.createElement('canvas');
  cv.width = cv.height = 1;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const parse = s => {
    if (!s) return null;
    ctx.fillStyle = '#000000';
    ctx.fillStyle = s;
    const resolved = ctx.fillStyle;
    if (resolved === '#000000' && !/^(#000000|black|rgba?\(0, ?0, ?0)/.test(s.trim())) {
      // fillStyle rejected the string (e.g. `transparent` keeps the previous value in some paths)
      if (!/transparent|rgba\(0, ?0, ?0, ?0\)/.test(s)) return null;
      return [0, 0, 0, 0];
    }
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillRect(0, 0, 1, 1);
    const p = ctx.getImageData(0, 0, 1, 1).data;
    return [p[0], p[1], p[2], p[3] / 255];
  };
  const over = (fg, bg) => fg.slice(0, 3).map((c, i) => c * fg[3] + bg[i] * (1 - fg[3]));

  const bgOf = el => {
    let stack = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const c = parse(cs.backgroundColor);
      const op = parseFloat(cs.opacity);
      if (c && c[3] > 0) stack.push([c[0], c[1], c[2], c[3] * (isNaN(op) ? 1 : op)]);
      if (c && c[3] * (isNaN(op) ? 1 : op) >= 1) break;
    }
    let base = [255, 255, 255];
    for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base);
    return base;
  };

  const effOpacity = el => { let o = 1; for (let n = el; n; n = n.parentElement) { const v = parseFloat(getComputedStyle(n).opacity); if (!isNaN(v)) o *= v; } return o; };

  const isLarge = cs => {
    const px = parseFloat(cs.fontSize);
    const w = cs.fontWeight === 'bold' || +cs.fontWeight >= 700;
    return px >= 24 || (px >= 18.66 && w);
  };

  const measure = el => {
    const cs = getComputedStyle(el);
    const fgRaw = parse(cs.color);
    if (!fgRaw) return null;
    const bg = bgOf(el);
    const fg = over([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * effOpacity(el)], bg);
    const need = isLarge(cs) ? 3 : 4.5;
    const r = ratio(fg, bg);
    return {
      ratio: +r.toFixed(2), need, pass: r >= need,
      fg: '#' + fg.map(v => Math.round(v).toString(16).padStart(2, '0')).join(''),
      bg: '#' + bg.map(v => Math.round(v).toString(16).padStart(2, '0')).join(''),
      size: cs.fontSize, weight: cs.fontWeight,
      text: (el.textContent || '').trim().slice(0, 40),
    };
  };
  window.__measureEl = measure;
  window.__bgOf = bgOf;
  window.__ratioOf = ratio;
  window.__parseColor = parse;

  window.__contrastAudit = targets => {
    const out = [];
    for (const sel of targets) {
      let el;
      try { el = document.querySelector(sel); } catch { el = null; }
      if (!el) { out.push({ sel, error: 'not found' }); continue; }
      const cs = getComputedStyle(el);
      const fgRaw = parse(cs.color);
      if (!fgRaw) { out.push({ sel, error: 'no color' }); continue; }
      const bg = bgOf(el);
      const fg = over([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * effOpacity(el)], bg);
      const need = isLarge(cs) ? 3 : 4.5;
      const r = ratio(fg, bg);
      out.push({
        sel, ratio: +r.toFixed(2), need, pass: r >= need,
        fg: '#' + fg.map(v => Math.round(v).toString(16).padStart(2, '0')).join(''),
        bg: '#' + bg.map(v => Math.round(v).toString(16).padStart(2, '0')).join(''),
        size: cs.fontSize, weight: cs.fontWeight,
        text: (el.textContent || '').trim().slice(0, 40),
      });
    }
    return out;
  };

  // Every element with its OWN text, judged the same way — a sweep axe cannot be asked for.
  window.__contrastSweep = () => {
    const els = [...document.querySelectorAll('body *')].filter(el => {
      if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') return false;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') return false;
      if (el.closest('[aria-hidden="true"]')) return false;
      if (el.matches(':disabled') || el.closest(':disabled')) return false;
      return [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
    });
    const rows = [];
    for (const el of els) {
      const cs = getComputedStyle(el);
      const fgRaw = parse(cs.color);
      if (!fgRaw) continue;
      const bg = bgOf(el);
      const fg = over([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * effOpacity(el)], bg);
      const need = isLarge(cs) ? 3 : 4.5;
      const r = ratio(fg, bg);
      rows.push({
        ratio: +r.toFixed(2), need, pass: r >= need,
        fg: '#' + fg.map(v => Math.round(v).toString(16).padStart(2, '0')).join(''),
        bg: '#' + bg.map(v => Math.round(v).toString(16).padStart(2, '0')).join(''),
        size: cs.fontSize, weight: cs.fontWeight,
        cls: (el.getAttribute('class') || '').slice(0, 80),
        text: (el.textContent || '').trim().slice(0, 40),
      });
    }
    return { checked: rows.length, fails: rows.filter(r => !r.pass) };
  };
})();
