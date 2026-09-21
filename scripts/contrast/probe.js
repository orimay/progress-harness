// Render every class string the board's tailwind-variants tables can produce, on each of the
// parent surfaces the board actually uses, and measure the BUILT css. The preview fixture paints
// one snapshot's worth of states; this reaches the ones it never shows (error/warning banners, a
// blocked window, a stop button, a retired pill) without having to drive the app into them.
window.__probe = (classStrings, surfaces) => {
  document.querySelectorAll('.__probe-host').forEach(n => n.remove());
  const host = document.createElement('div');
  host.className = '__probe-host bg-zinc-950 text-zinc-100';
  host.style.position = 'absolute';
  host.style.left = '0';
  host.style.top = '0';
  host.style.width = '900px';
  document.body.appendChild(host);
  const made = [];
  for (const surface of surfaces) {
    const outer = document.createElement('div');
    outer.className = surface;
    host.appendChild(outer);
    for (const cls of classStrings) {
      const el = document.createElement('span');
      el.className = '__probe ' + cls;
      el.textContent = 'Wg';
      outer.appendChild(el);
      made.push({ surface, cls, el });
    }
  }
  window.__probeNodes = made;
  return made.length;
};

window.__probeRead = () =>
  window.__probeNodes.map(({ surface, cls, el }) => {
    const m = window.__measureEl(el);
    return { surface, cls, ratio: m.ratio, need: m.need, pass: m.pass, fg: m.fg, bg: m.bg };
  });
