// Drawww content script.
//
// How "draw AND scroll" works:
//  * Every stroke is stored in the coordinate space of the thing that scrolls
//    under it: the page itself, or an inner scrolling box (chat panes, docs
//    viewers...). So when that thing scrolls, the ink moves with it.
//  * Strokes pinned to the page live in a layer that is part of the document
//    (position:absolute at the document origin), so the browser scrolls them
//    together with the content: no lag, no swimming.
//  * Strokes pinned to an inner scroll box live in a fixed layer that follows
//    the box on every scroll, clipped to the box.
//  * While drawing is on, the input surface still lets you scroll:
//      - Finger mode: one finger draws, two fingers scroll (with momentum).
//      - Pen mode:    the stylus/mouse draws, any finger scrolls.
//      - Mouse wheel and touchpad scrolling are always passed through.
//      - Keyboard scrolling (arrows, space, PgUp/PgDn) is never blocked.
//    The scrollbar is never covered, so it can always be dragged.

(() => {
  if (window.__drawwwLoaded) return;
  window.__drawwwLoaded = true;

  const SVGNS = 'http://www.w3.org/2000/svg';
  const Z = 2147483647;
  const SETTINGS_KEY = 'drawww:settings';
  const pageKey = () => 'drawww:page:' + location.origin + location.pathname + location.search;

  // ---------- state ----------
  const settings = {
    tool: 'pen',
    color: '#E8412C',
    size: 4,
    input: 'finger', // 'finger' = finger draws; 'pen' = pen/mouse draws, fingers scroll
    bar: null, // {x, y}
    penHinted: false,
  };
  let barOpen = false;
  let drawOn = false; // input surface active
  let hidden = false;
  let strokes = [];
  let undoStack = [];
  let redoStack = [];
  let key = pageKey();
  let fontsLoaded = false;

  // ---------- fonts (bundled, loaded through the FontFace API so they work inside shadow DOM) ----------
  function loadFonts() {
    if (fontsLoaded) return;
    fontsLoaded = true;
    const list = [
      ['Drawww Lalezar', 'fonts/Lalezar-Regular.woff2', '400'],
      ['Drawww Kufi', 'fonts/ReemKufi.woff2', '400 700'],
      ['Drawww Tajawal', 'fonts/Tajawal-Regular.woff2', '400'],
      ['Drawww Tajawal', 'fonts/Tajawal-Bold.woff2', '700'],
    ];
    for (const [family, file, weight] of list) {
      try {
        const f = new FontFace(family, `url(${chrome.runtime.getURL(file)})`, { weight });
        f.load().then((ff) => document.fonts.add(ff)).catch(() => {});
      } catch (_) {}
    }
  }

  // ---------- small helpers ----------
  const round = (n) => Math.round(n * 10) / 10;
  const isOurs = (el) => el === docHost || el === uiHost;

  function rootIsScroller() {
    const se = document.scrollingElement || document.documentElement;
    return se.scrollHeight > innerHeight + 1 || se.scrollWidth > innerWidth + 1;
  }

  function isScrollable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.documentElement) return false;
    if (el === document.body) {
      // The body is only a real scroll box when the root itself does not scroll.
      if (rootIsScroller()) return false;
    }
    const cs = getComputedStyle(el);
    const oy = cs.overflowY, ox = cs.overflowX;
    const sy = (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 1;
    const sx = (ox === 'auto' || ox === 'scroll' || ox === 'overlay') && el.scrollWidth > el.clientWidth + 1;
    return sy || sx;
  }

  function elementAt(x, y) {
    const els = document.elementsFromPoint(x, y);
    for (const el of els) if (!isOurs(el)) return el;
    return null;
  }

  // The scroll container a new stroke gets pinned to (null = the page).
  function findAnchor(x, y) {
    let el = elementAt(x, y);
    while (el && el !== document.documentElement) {
      if (isScrollable(el)) return el;
      el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
    }
    return null;
  }

  // Client-space position of an anchor's content origin, plus its visible box.
  function originOf(anchor) {
    if (!anchor) return { x: -scrollX, y: -scrollY, clip: null };
    const r = anchor.getBoundingClientRect();
    const bx = r.left + anchor.clientLeft, by = r.top + anchor.clientTop;
    return {
      x: bx - anchor.scrollLeft,
      y: by - anchor.scrollTop,
      clip: { x: bx, y: by, w: anchor.clientWidth, h: anchor.clientHeight },
    };
  }

  function selectorFor(el) {
    if (!el) return null;
    if (el === document.body) return 'body';
    const parts = [];
    while (el && el.nodeType === 1 && el !== document.documentElement) {
      if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
        parts.unshift('#' + CSS.escape(el.id));
        return parts.join(' > ');
      }
      let i = 1, s = el;
      while ((s = s.previousElementSibling)) if (s.tagName === el.tagName) i++;
      parts.unshift(el.tagName.toLowerCase() + ':nth-of-type(' + i + ')');
      el = el.parentElement;
    }
    return 'html > ' + parts.join(' > ');
  }

  // ---------- scrolling on behalf of the user ----------
  function canScroll(el, axis, d) {
    if (axis === 'y') {
      const max = el.scrollHeight - el.clientHeight;
      return d > 0 ? el.scrollTop < max - 0.5 : el.scrollTop > 0.5;
    }
    const max = el.scrollWidth - el.clientWidth;
    return d > 0 ? el.scrollLeft < max - 0.5 : el.scrollLeft > 0.5;
  }

  // Scroll whatever is under (x, y) by (dx, dy), chaining up to the page like a native scroll.
  function scrollAt(x, y, dx, dy) {
    let ex = null, ey = null;
    let el = elementAt(x, y);
    while (el && el !== document.documentElement && (!ex || !ey)) {
      if (isScrollable(el)) {
        if (!ex && dx && canScroll(el, 'x', dx)) ex = el;
        if (!ey && dy && canScroll(el, 'y', dy)) ey = el;
      }
      el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
    }
    let wx = 0, wy = 0;
    if (dx) ex ? (ex.scrollLeft += dx) : (wx = dx);
    if (dy) ey ? (ey.scrollTop += dy) : (wy = dy);
    if (wx || wy) window.scrollBy({ left: wx, top: wy, behavior: 'instant' });
    renderAnchoredNow();
  }

  // ---------- layers ----------
  let docHost, docSvg; // page-pinned strokes, scroll natively with the document
  let uiHost, ui; // fixed overlay: anchored strokes, input surface, toolbar
  let elayer, surface, bar, toast, cursorDot;
  const anchorGroups = new Map(); // Element -> {svg, g}

  const HOST_BASE =
    'all:initial !important;display:block !important;pointer-events:none !important;' +
    'margin:0 !important;padding:0 !important;border:0 !important;';

  function ensureDocLayer() {
    if (docHost && docHost.isConnected) return;
    docHost = document.createElement('drawww-ink');
    docHost.setAttribute(
      'style',
      HOST_BASE +
        'position:absolute !important;left:0 !important;top:0 !important;width:0 !important;height:0 !important;' +
        'overflow:visible !important;z-index:' + (Z - 1) + ' !important;'
    );
    const sr = docHost.attachShadow({ mode: 'closed' });
    docSvg = document.createElementNS(SVGNS, 'svg');
    docSvg.setAttribute('width', '1');
    docSvg.setAttribute('height', '1');
    docSvg.setAttribute('style', 'position:absolute;left:0;top:0;overflow:visible;pointer-events:none');
    sr.appendChild(docSvg);
    document.documentElement.appendChild(docHost);
    calibrateDocLayer();
  }

  // If <html> is positioned with an offset, nudge the layer so its origin is the document origin.
  function calibrateDocLayer() {
    if (!docHost) return;
    docHost.style.setProperty('transform', 'none', 'important');
    const r = docHost.getBoundingClientRect();
    const cx = -(r.left + scrollX), cy = -(r.top + scrollY);
    if (Math.abs(cx) > 0.5 || Math.abs(cy) > 0.5) {
      docHost.style.setProperty('transform', `translate(${cx}px, ${cy}px)`, 'important');
    }
  }

  function ensureUiLayer() {
    if (uiHost && uiHost.isConnected) return;
    loadFonts();
    uiHost = document.createElement('drawww-ui');
    uiHost.setAttribute(
      'style',
      HOST_BASE + 'position:fixed !important;inset:0 !important;z-index:' + Z + ' !important;'
    );
    ui = uiHost.attachShadow({ mode: 'closed' });
    ui.innerHTML = `<style>${CSS_TEXT}</style>
      <svg class="elayer" xmlns="${SVGNS}"></svg>
      <div class="surface"></div>
      <div class="cursor"></div>
      <div class="toast"></div>`;
    elayer = ui.querySelector('.elayer');
    surface = ui.querySelector('.surface');
    toast = ui.querySelector('.toast');
    cursorDot = ui.querySelector('.cursor');
    document.documentElement.appendChild(uiHost);
    bindSurface();
    fitSurface();
  }

  // Leave the scrollbars uncovered so they stay draggable.
  function fitSurface() {
    if (!surface) return;
    const de = document.documentElement;
    surface.style.right = Math.max(0, innerWidth - de.clientWidth) + 'px';
    surface.style.bottom = Math.max(0, innerHeight - de.clientHeight) + 'px';
  }

  function groupFor(anchor) {
    let g = anchorGroups.get(anchor);
    if (g) return g;
    ensureUiLayer();
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('overflow', 'hidden');
    const inner = document.createElementNS(SVGNS, 'g');
    svg.appendChild(inner);
    elayer.appendChild(svg);
    g = { svg, g: inner };
    anchorGroups.set(anchor, g);
    positionGroup(anchor, g);
    return g;
  }

  function positionGroup(anchor, g) {
    if (!anchor.isConnected) {
      g.svg.setAttribute('display', 'none');
      return;
    }
    const o = originOf(anchor);
    g.svg.removeAttribute('display');
    g.svg.setAttribute('x', o.clip.x);
    g.svg.setAttribute('y', o.clip.y);
    g.svg.setAttribute('width', Math.max(0, o.clip.w));
    g.svg.setAttribute('height', Math.max(0, o.clip.h));
    g.g.setAttribute('transform', `translate(${o.x - o.clip.x} ${o.y - o.clip.y})`);
  }

  function renderAnchoredNow() {
    for (const [anchor, g] of anchorGroups) positionGroup(anchor, g);
  }

  let rafPending = false;
  function scheduleAnchored() {
    if (rafPending || !anchorGroups.size) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      renderAnchoredNow();
    });
  }

  // ---------- strokes ----------
  function pathD(p) {
    const n = p.length / 2;
    if (n === 0) return '';
    const f = (v) => round(v);
    if (n === 1) return `M${f(p[0])} ${f(p[1])}l0.01 0`;
    let d = `M${f(p[0])} ${f(p[1])}`;
    if (n === 2) return d + `L${f(p[2])} ${f(p[3])}`;
    for (let i = 1; i < n - 1; i++) {
      const x = p[i * 2], y = p[i * 2 + 1];
      const mx = (x + p[i * 2 + 2]) / 2, my = (y + p[i * 2 + 3]) / 2;
      d += `Q${f(x)} ${f(y)} ${f(mx)} ${f(my)}`;
    }
    return d + `L${f(p[p.length - 2])} ${f(p[p.length - 1])}`;
  }

  function strokeWidth(s) {
    return s.tool === 'marker' ? s.size * 4 : s.size;
  }

  function makePath(s) {
    const el = document.createElementNS(SVGNS, 'path');
    el.setAttribute('fill', 'none');
    el.setAttribute('stroke', s.color);
    el.setAttribute('stroke-width', strokeWidth(s));
    el.setAttribute('stroke-linecap', s.tool === 'marker' ? 'square' : 'round');
    el.setAttribute('stroke-linejoin', 'round');
    if (s.tool === 'marker') el.setAttribute('opacity', '0.38');
    s.el = el;
    updatePath(s);
    return el;
  }

  function updatePath(s) {
    s.el.setAttribute('d', pathD(s.pts));
  }

  function computeBox(s) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < s.pts.length; i += 2) {
      const x = s.pts[i], y = s.pts[i + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const pad = strokeWidth(s) / 2;
    s.box = { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad };
  }

  function resolveAnchor(s) {
    if (!s.sel) return true;
    if (s.anchor && s.anchor.isConnected) return true;
    try {
      s.anchor = document.querySelector(s.sel);
    } catch (_) {
      s.anchor = null;
    }
    return !!s.anchor;
  }

  const mounted = new Set();
  function mount(s) {
    if (!s.el) makePath(s);
    if (!s.sel) {
      ensureDocLayer();
      docSvg.appendChild(s.el);
    } else {
      if (!resolveAnchor(s)) return false; // try again later
      groupFor(s.anchor).g.appendChild(s.el);
    }
    mounted.add(s);
    return true;
  }

  function sync() {
    const live = new Set(strokes);
    for (const s of mounted) if (!live.has(s)) {
      s.el && s.el.remove();
      mounted.delete(s);
    }
    for (const s of strokes) if (!mounted.has(s)) mount(s);
    // drop empty anchor groups
    for (const [a, g] of anchorGroups) if (!g.g.firstChild) {
      g.svg.remove();
      anchorGroups.delete(a);
    }
    updateBarState();
  }

  function commit(next) {
    undoStack.push(strokes);
    if (undoStack.length > 200) undoStack.shift();
    redoStack = [];
    strokes = next;
    sync();
    save();
  }

  function undo() {
    if (!undoStack.length) return;
    redoStack.push(strokes);
    strokes = undoStack.pop();
    sync();
    save();
  }

  function redo() {
    if (!redoStack.length) return;
    undoStack.push(strokes);
    strokes = redoStack.pop();
    sync();
    save();
  }

  // ---------- persistence ----------
  let saveTimer = 0;
  function save() {
    clearTimeout(saveTimer);
    const k = key;
    const data = strokes.map((s) => ({
      t: s.tool,
      c: s.color,
      w: s.size,
      a: s.sel,
      p: s.pts.map(round),
    }));
    saveTimer = setTimeout(() => {
      if (data.length) chrome.storage.local.set({ [k]: { v: 1, s: data, at: Date.now() } });
      else chrome.storage.local.remove(k);
    }, 300);
  }

  async function load() {
    const k = key;
    const got = await chrome.storage.local.get(k);
    const rec = got[k];
    if (k !== key) return;
    strokes = [];
    undoStack = [];
    redoStack = [];
    if (rec && Array.isArray(rec.s)) {
      for (const r of rec.s) {
        const s = { tool: r.t, color: r.c, size: r.w, sel: r.a || null, anchor: null, pts: r.p, el: null };
        computeBox(s);
        strokes.push(s);
      }
    }
    sync();
  }

  // ---------- input ----------
  const pointers = new Map(); // pointerId -> {x, y, type}
  let gesture = null;
  let momentum = 0;

  const touches = () => [...pointers.values()].filter((p) => p.type === 'touch');
  function centroid(list) {
    let x = 0, y = 0;
    for (const p of list) {
      x += p.x;
      y += p.y;
    }
    return { x: x / list.length, y: y / list.length };
  }

  function stopMomentum() {
    cancelAnimationFrame(momentum);
    momentum = 0;
  }

  function startPan() {
    const c = centroid(touches());
    gesture = { kind: 'pan', last: c, samples: [] };
  }

  function rebasePan() {
    if (gesture && gesture.kind === 'pan') {
      const t = touches();
      if (t.length) gesture.last = centroid(t);
    }
  }

  function movePan() {
    const t = touches();
    if (!t.length) return;
    const c = centroid(t);
    const dx = c.x - gesture.last.x, dy = c.y - gesture.last.y;
    gesture.last = c;
    if (!dx && !dy) return;
    scrollAt(c.x, c.y, -dx, -dy);
    const now = performance.now();
    gesture.samples.push({ t: now, dx, dy });
    while (gesture.samples.length && now - gesture.samples[0].t > 100) gesture.samples.shift();
  }

  function endPan() {
    const g = gesture;
    gesture = null;
    const s = g.samples;
    if (s.length < 2) return;
    const dt = performance.now() - s[0].t;
    if (dt <= 0 || performance.now() - s[s.length - 1].t > 60) return; // finger rested before lifting
    let sx = 0, sy = 0;
    for (const q of s) {
      sx += q.dx;
      sy += q.dy;
    }
    let vx = -sx / dt, vy = -sy / dt; // px per ms
    const at = g.last;
    let prev = performance.now();
    const step = (now) => {
      const ms = Math.min(32, now - prev);
      prev = now;
      scrollAt(at.x, at.y, vx * ms, vy * ms);
      const decay = Math.pow(0.996, ms);
      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) < 0.03) {
        momentum = 0;
        return;
      }
      momentum = requestAnimationFrame(step);
    };
    if (Math.hypot(vx, vy) > 0.15) momentum = requestAnimationFrame(step);
  }

  function startStroke(e, tool) {
    const anchor = findAnchor(e.clientX, e.clientY);
    const s = {
      tool,
      color: settings.color,
      size: settings.size,
      anchor,
      sel: anchor ? selectorFor(anchor) : null,
      pts: [],
      el: null,
      t0: performance.now(),
    };
    makePath(s);
    if (anchor) groupFor(anchor).g.appendChild(s.el);
    else {
      ensureDocLayer();
      docSvg.appendChild(s.el);
    }
    gesture = { kind: 'draw', id: e.pointerId, ptype: e.pointerType, stroke: s };
    addPoint(s, e.clientX, e.clientY, true);
  }

  function addPoint(s, cx, cy, force) {
    const o = originOf(s.anchor);
    const x = cx - o.x, y = cy - o.y;
    const n = s.pts.length;
    if (!force && n && Math.hypot(x - s.pts[n - 2], y - s.pts[n - 1]) < 0.8) return false;
    s.pts.push(x, y);
    return true;
  }

  function finishStroke(keep) {
    const s = gesture.stroke;
    gesture = null;
    if (!keep) {
      s.el.remove();
      return;
    }
    computeBox(s);
    mounted.add(s); // already in the DOM
    commit([...strokes, s]);
  }

  // Short accidental stroke made by the first finger of a two-finger scroll.
  function isAccidental(s) {
    let len = 0;
    for (let i = 2; i < s.pts.length; i += 2) len += Math.hypot(s.pts[i] - s.pts[i - 2], s.pts[i + 1] - s.pts[i - 1]);
    return performance.now() - s.t0 < 300 || len < 24;
  }

  function distToSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const l = dx * dx + dy * dy;
    let t = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  const ERASER_R = 12;
  // Erase along the path from the previous sample, so fast swipes do not skip lines.
  function eraseAlong(cx, cy) {
    const last = gesture && gesture.last;
    if (gesture) gesture.last = { x: cx, y: cy };
    if (!last) return eraseAt(cx, cy);
    const steps = Math.max(1, Math.ceil(Math.hypot(cx - last.x, cy - last.y) / (ERASER_R / 2)));
    for (let i = 1; i <= steps; i++) eraseAt(last.x + ((cx - last.x) * i) / steps, last.y + ((cy - last.y) * i) / steps);
  }

  function eraseAt(cx, cy) {
    const hit = [];
    for (const s of strokes) {
      if (!mounted.has(s)) continue;
      if (s.anchor && !s.anchor.isConnected) continue;
      const o = originOf(s.anchor);
      const x = cx - o.x, y = cy - o.y;
      const r = ERASER_R + strokeWidth(s) / 2;
      const b = s.box;
      if (x < b.x0 - ERASER_R || x > b.x1 + ERASER_R || y < b.y0 - ERASER_R || y > b.y1 + ERASER_R) continue;
      const p = s.pts;
      if (p.length === 2) {
        if (Math.hypot(x - p[0], y - p[1]) <= r) hit.push(s);
        continue;
      }
      for (let i = 2; i < p.length; i += 2) {
        if (distToSeg(x, y, p[i - 2], p[i - 1], p[i], p[i + 1]) <= r) {
          hit.push(s);
          break;
        }
      }
    }
    if (!hit.length) return;
    const gone = new Set(hit);
    const next = strokes.filter((s) => !gone.has(s));
    if (gesture && gesture.kind === 'erase' && gesture.committed) {
      // one undo step per eraser drag
      strokes = next;
      sync();
      save();
    } else {
      commit(next);
      if (gesture && gesture.kind === 'erase') gesture.committed = true;
    }
  }

  function showCursor(x, y, on) {
    if (!cursorDot) return;
    cursorDot.style.display = on ? 'block' : 'none';
    if (on) cursorDot.style.transform = `translate(${x - ERASER_R}px, ${y - ERASER_R}px)`;
  }

  function onDown(e) {
    if (!drawOn) return;
    e.preventDefault();
    stopMomentum();
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    if (e.pointerType === 'pen' && settings.input === 'finger' && !settings.penHinted) {
      settings.penHinted = true;
      settings.input = 'pen';
      saveSettings();
      updateBarState();
      flash('Stylus found: pen draws, fingers scroll');
    }

    // Palm rejection: while the pen or mouse is drawing, touches are ignored.
    if (e.pointerType === 'touch' && gesture && gesture.kind !== 'pan' && gesture.ptype !== 'touch') return;
    try {
      surface.setPointerCapture(e.pointerId);
    } catch (_) {}
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });

    if (e.pointerType === 'touch') {
      const n = touches().length;
      if (settings.input === 'pen' || n >= 2) {
        if (gesture && gesture.kind === 'draw') finishStroke(!isAccidental(gesture.stroke));
        if (gesture && gesture.kind === 'erase') gesture = null;
        if (!gesture) startPan();
        else rebasePan();
        return;
      }
      if (gesture) return;
    } else if (gesture) {
      return; // already drawing or scrolling
    }

    // pen barrel eraser button / eraser end
    const tool = e.button === 5 || e.buttons & 32 ? 'eraser' : settings.tool;
    if (tool === 'eraser') {
      gesture = { kind: 'erase', id: e.pointerId, ptype: e.pointerType, committed: false };
      eraseAlong(e.clientX, e.clientY);
      showCursor(e.clientX, e.clientY, true);
    } else {
      startStroke(e, tool);
    }
  }

  function onMove(e) {
    if (!drawOn) return;
    const p = pointers.get(e.pointerId);
    if (!p) {
      // hover
      if (e.pointerType !== 'touch') showCursor(e.clientX, e.clientY, settings.tool === 'eraser');
      return;
    }
    p.x = e.clientX;
    p.y = e.clientY;
    if (!gesture) return;
    if (gesture.kind === 'pan') {
      if (p.type === 'touch') movePan();
    } else if (gesture.kind === 'draw' && gesture.id === e.pointerId) {
      const s = gesture.stroke;
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      let changed = false;
      for (const ce of evs.length ? evs : [e]) changed = addPoint(s, ce.clientX, ce.clientY) || changed;
      if (changed) updatePath(s);
    } else if (gesture.kind === 'erase' && gesture.id === e.pointerId) {
      showCursor(e.clientX, e.clientY, true);
      eraseAlong(e.clientX, e.clientY);
    }
  }

  function onUp(e) {
    const p = pointers.get(e.pointerId);
    pointers.delete(e.pointerId);
    if (!p || !gesture) return;
    if (gesture.kind === 'draw' && gesture.id === e.pointerId) finishStroke(true);
    else if (gesture.kind === 'erase' && gesture.id === e.pointerId) {
      gesture = null;
      if (e.pointerType !== 'mouse') showCursor(0, 0, false);
    } else if (gesture.kind === 'pan' && p.type === 'touch') {
      if (touches().length) rebasePan();
      else endPan();
    }
  }

  function onWheel(e) {
    if (!drawOn || e.ctrlKey) return; // ctrl+wheel / pinch = browser zoom
    e.preventDefault();
    stopMomentum();
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight * 0.9 : 1;
    let dx = e.deltaX * k, dy = e.deltaY * k;
    if (e.shiftKey && !dx) {
      dx = dy;
      dy = 0;
    }
    scrollAt(e.clientX, e.clientY, dx, dy);
  }

  function bindSurface() {
    surface.addEventListener('pointerdown', onDown);
    surface.addEventListener('pointermove', onMove);
    surface.addEventListener('pointerup', onUp);
    surface.addEventListener('pointercancel', onUp);
    surface.addEventListener('pointerleave', (e) => {
      if (!pointers.has(e.pointerId)) showCursor(0, 0, false);
    });
    surface.addEventListener('wheel', onWheel, { passive: false });
    surface.addEventListener('contextmenu', (e) => drawOn && e.preventDefault());
  }

  // ---------- toolbar ----------
  const COLORS = ['#16130F', '#E8412C', '#F2A900', '#1F9D55', '#1E6BFF', '#8A3FFC', '#FF5FA2', '#FFFFFF'];
  const SIZES = [2, 4, 8];

  const ICON = {
    grip: '<svg viewBox="0 0 24 24"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>',
    pen: '<svg viewBox="0 0 24 24" class="ln"><path d="M4 20l1.2-4.6L16.5 4.1a2 2 0 0 1 2.9 0l.5.5a2 2 0 0 1 0 2.9L8.6 18.8z"/><path d="M14.5 6.1l3.4 3.4"/></svg>',
    marker: '<svg viewBox="0 0 24 24" class="ln"><path d="M9 15l-4 4h5l2-2"/><path d="M9 15l7.6-9.4a2 2 0 0 1 2.9-.2l.1.1a2 2 0 0 1-.2 2.9L10 16"/><path d="M14 20h6"/></svg>',
    eraser: '<svg viewBox="0 0 24 24" class="ln"><path d="M8.5 20H20"/><path d="M5.3 14.3l8.9-8.9a2 2 0 0 1 2.8 0l2.6 2.6a2 2 0 0 1 0 2.8L12 18.4a3 3 0 0 1-4.2 0l-2.5-2.5a1.1 1.1 0 0 1 0-1.6z"/><path d="M9.5 10.1l5.4 5.4"/></svg>',
    undo: '<svg viewBox="0 0 24 24" class="ln"><path d="M9 4L4 9l5 5"/><path d="M4 9h10a5 5 0 0 1 0 10h-3"/></svg>',
    redo: '<svg viewBox="0 0 24 24" class="ln"><path d="M15 4l5 5-5 5"/><path d="M20 9H10a5 5 0 0 0 0 10h3"/></svg>',
    eye: '<svg viewBox="0 0 24 24" class="ln"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    eyeOff: '<svg viewBox="0 0 24 24" class="ln"><path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>',
    trash: '<svg viewBox="0 0 24 24" class="ln"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/></svg>',
    close: '<svg viewBox="0 0 24 24" class="ln"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    finger: '<svg viewBox="0 0 24 24" class="ln"><path d="M9 11V5.5a1.5 1.5 0 0 1 3 0V11"/><path d="M12 10V8.5a1.5 1.5 0 0 1 3 0V11"/><path d="M15 10.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-4.6-2.2L4.2 16a1.6 1.6 0 0 1 2.4-2.1L9 16"/></svg>',
    stylus: '<svg viewBox="0 0 24 24" class="ln"><path d="M3 21l2-6L16 4l4 4L9 19z"/><path d="M13.5 6.5l4 4"/><path d="M3 21l2-1"/></svg>',
  };

  function buildBar() {
    bar = document.createElement('div');
    bar.className = 'bar';
    bar.innerHTML = `
      <div class="head">
        <button class="grip" data-drag title="Drag to move">${ICON.grip}</button>
        <span class="word">drawww</span>
        <button class="x" data-act="close" title="Close toolbar (drawings stay)">${ICON.close}</button>
      </div>
      <button class="mode" data-act="mode" title="Switch between drawing and using the page (Esc)">
        <span class="dot"></span><span class="mlabel">Drawing</span>
      </button>
      <div class="lbl">Tool</div>
      <div class="row3">
        <button class="ib" data-tool="pen" title="Pen (P)">${ICON.pen}</button>
        <button class="ib" data-tool="marker" title="Highlighter (H)">${ICON.marker}</button>
        <button class="ib" data-tool="eraser" title="Eraser (E)">${ICON.eraser}</button>
      </div>
      <div class="lbl">Ink</div>
      <div class="swatches">
        ${COLORS.map((c) => `<button class="sw" data-color="${c}" style="--c:${c}" title="${c}"></button>`).join('')}
      </div>
      <div class="row3 sizes">
        ${SIZES.map((s) => `<button class="ib sz" data-size="${s}" title="Size ${s}"><i style="--s:${s + 3}px"></i></button>`).join('')}
      </div>
      <div class="lbl">Fingers</div>
      <button class="input" data-act="input" title="What a single finger does"></button>
      <div class="row3">
        <button class="ib" data-act="undo" title="Undo (Ctrl+Z)">${ICON.undo}</button>
        <button class="ib" data-act="redo" title="Redo (Ctrl+Shift+Z)">${ICON.redo}</button>
        <button class="ib" data-act="hide" title="Hide / show drawings">${ICON.eye}</button>
      </div>
      <button class="clear" data-act="clear" title="Remove every drawing on this page">${ICON.trash}<span>Clear page</span></button>
    `;
    ui.appendChild(bar);

    bar.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.tool) setTool(b.dataset.tool);
      else if (b.dataset.color) {
        settings.color = b.dataset.color;
        if (settings.tool === 'eraser') settings.tool = 'pen';
        saveSettings();
        updateBarState();
      } else if (b.dataset.size) {
        settings.size = +b.dataset.size;
        if (settings.tool === 'eraser') settings.tool = 'pen';
        saveSettings();
        updateBarState();
      } else if (b.dataset.act) act(b.dataset.act, b);
    });

    // dragging
    const grip = bar.querySelector('[data-drag]');
    let drag = null;
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const r = bar.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    });
    grip.addEventListener('pointermove', (e) => {
      if (!drag) return;
      placeBar(e.clientX - drag.dx, e.clientY - drag.dy);
    });
    const endDrag = () => {
      if (!drag) return;
      drag = null;
      const r = bar.getBoundingClientRect();
      settings.bar = { x: r.left, y: r.top };
      saveSettings();
    };
    grip.addEventListener('pointerup', endDrag);
    grip.addEventListener('pointercancel', endDrag);

    if (settings.bar) placeBar(settings.bar.x, settings.bar.y);
    else placeBar(document.documentElement.clientWidth - 134, 16);
  }

  function placeBar(x, y) {
    const w = bar.offsetWidth || 114, h = Math.min(bar.offsetHeight || 500, innerHeight - 16);
    x = Math.max(8, Math.min(innerWidth - w - 8, x));
    y = Math.max(8, Math.min(innerHeight - h - 8, y));
    bar.style.left = x + 'px';
    bar.style.top = y + 'px';
  }

  function setTool(t) {
    settings.tool = t;
    saveSettings();
    if (t !== 'eraser') showCursor(0, 0, false);
    if (!drawOn) setDraw(true);
    updateBarState();
  }

  let clearArmed = 0;
  function act(a, btn) {
    if (a === 'close') closeBar();
    else if (a === 'mode') setDraw(!drawOn);
    else if (a === 'input') {
      settings.input = settings.input === 'finger' ? 'pen' : 'finger';
      settings.penHinted = true;
      saveSettings();
      updateBarState();
      flash(settings.input === 'finger' ? 'One finger draws · two fingers scroll' : 'Pen & mouse draw · fingers scroll');
    } else if (a === 'undo') undo();
    else if (a === 'redo') redo();
    else if (a === 'hide') setHidden(!hidden);
    else if (a === 'clear') {
      if (!strokes.length) return;
      if (clearArmed) {
        clearTimeout(clearArmed);
        clearArmed = 0;
        btn.classList.remove('armed');
        btn.querySelector('span').textContent = 'Clear page';
        commit([]);
        flash('Page cleared · undo brings it back');
      } else {
        btn.classList.add('armed');
        btn.querySelector('span').textContent = 'Tap again';
        clearArmed = setTimeout(() => {
          clearArmed = 0;
          btn.classList.remove('armed');
          btn.querySelector('span').textContent = 'Clear page';
        }, 2500);
      }
    }
  }

  function updateBarState() {
    if (!bar) return;
    bar.classList.toggle('off', !drawOn);
    bar.querySelector('.mlabel').textContent = drawOn ? 'Drawing' : 'Browsing';
    for (const b of bar.querySelectorAll('[data-tool]')) b.classList.toggle('on', b.dataset.tool === settings.tool);
    for (const b of bar.querySelectorAll('[data-color]'))
      b.classList.toggle('on', b.dataset.color.toLowerCase() === settings.color.toLowerCase());
    for (const b of bar.querySelectorAll('[data-size]')) b.classList.toggle('on', +b.dataset.size === settings.size);
    bar.style.setProperty('--ink', settings.color);
    const inp = bar.querySelector('[data-act="input"]');
    inp.innerHTML =
      settings.input === 'finger'
        ? `${ICON.finger}<span>1 draws<br>2 scroll</span>`
        : `${ICON.stylus}<span>pen draws<br>fingers scroll</span>`;
    bar.querySelector('[data-act="undo"]').disabled = !undoStack.length;
    bar.querySelector('[data-act="redo"]').disabled = !redoStack.length;
    bar.querySelector('[data-act="hide"]').innerHTML = hidden ? ICON.eyeOff : ICON.eye;
    bar.querySelector('[data-act="clear"]').disabled = !strokes.length;
  }

  let toastTimer = 0;
  function flash(msg) {
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2200);
  }

  function setDraw(on) {
    drawOn = on;
    if (surface) {
      surface.classList.toggle('active', on);
      surface.dataset.tool = settings.tool;
    }
    if (!on) {
      pointers.clear();
      if (gesture && gesture.kind === 'draw') finishStroke(true);
      gesture = null;
      showCursor(0, 0, false);
    }
    if (on && hidden) setHidden(false);
    updateBarState();
  }

  function setHidden(h) {
    hidden = h;
    if (docHost) docHost.style.setProperty('visibility', h ? 'hidden' : 'visible', 'important');
    if (elayer) elayer.style.visibility = h ? 'hidden' : 'visible';
    updateBarState();
  }

  function openBar() {
    ensureUiLayer();
    if (!bar) buildBar();
    bar.style.display = '';
    barOpen = true;
    setDraw(true);
    requestAnimationFrame(() => placeBar(parseFloat(bar.style.left), parseFloat(bar.style.top)));
  }

  function closeBar() {
    barOpen = false;
    setDraw(false);
    if (bar) bar.style.display = 'none';
  }

  // ---------- settings ----------
  function saveSettings() {
    chrome.storage.local.set({ [SETTINGS_KEY]: settings });
    if (surface) surface.dataset.tool = settings.tool;
  }

  // ---------- keyboard ----------
  function isTyping(e) {
    const t = e.composedPath ? e.composedPath()[0] : e.target;
    return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (!barOpen || isTyping(e)) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape' && drawOn) {
        setDraw(false);
        e.preventDefault();
        return;
      }
      if (!drawOn) return;
      const k = e.key.toLowerCase();
      if (mod && k === 'z') {
        e.shiftKey ? redo() : undo();
        e.preventDefault();
        e.stopPropagation();
      } else if (mod && k === 'y') {
        redo();
        e.preventDefault();
        e.stopPropagation();
      } else if (!mod && !e.altKey) {
        if (k === 'p') setTool('pen');
        else if (k === 'h') setTool('marker');
        else if (k === 'e') setTool('eraser');
      }
    },
    true
  );

  // ---------- page events ----------
  document.addEventListener('scroll', scheduleAnchored, { capture: true, passive: true });
  window.addEventListener('resize', () => {
    fitSurface();
    calibrateDocLayer();
    scheduleAnchored();
    if (bar && barOpen) placeBar(parseFloat(bar.style.left), parseFloat(bar.style.top));
  });

  // Inner scroll boxes can move when the layout changes; strokes waiting for a
  // box that has not rendered yet (single-page apps) get attached when it shows up.
  setInterval(() => {
    if (anchorGroups.size) renderAnchoredNow();
    if (mounted.size !== strokes.length) {
      const before = mounted.size;
      for (const s of strokes) if (!mounted.has(s)) mount(s);
      if (mounted.size !== before) renderAnchoredNow();
    }
    // single-page-app navigation: each URL has its own drawings
    const k = pageKey();
    if (k !== key) {
      key = k;
      if (gesture && gesture.kind === 'draw') finishStroke(false);
      gesture = null;
      load();
    }
    // some pages wipe nodes they do not know about
    if (docHost && !docHost.isConnected && mounted.size) document.documentElement.appendChild(docHost);
    if (uiHost && !uiHost.isConnected) document.documentElement.appendChild(uiHost);
  }, 700);

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg && msg.type === 'drawww:toggle') {
      barOpen ? closeBar() : openBar();
      reply({ open: barOpen });
    }
  });

  // ---------- styles ----------
  const CSS_TEXT = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .elayer { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
    .surface { position: absolute; left: 0; top: 0; right: 0; bottom: 0; pointer-events: none;
      touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
    .surface.active { pointer-events: auto; cursor: crosshair; }
    .surface.active[data-tool="eraser"] { cursor: none; }
    .cursor { position: absolute; left: 0; top: 0; width: ${ERASER_R * 2}px; height: ${ERASER_R * 2}px;
      border-radius: 50%; border: 2px solid #16130F; background: rgba(255,255,255,.55);
      box-shadow: 0 0 0 1px #fff; display: none; pointer-events: none; }

    .bar {
      --paper: #F4EEE3; --ink-black: #16130F; --hot: #E8412C;
      position: absolute; width: 114px; max-height: calc(100vh - 16px); overflow-y: auto; overflow-x: hidden;
      scrollbar-width: none;
      pointer-events: auto; touch-action: none; user-select: none; -webkit-user-select: none;
      background: var(--paper); color: var(--ink-black);
      border: 2px solid var(--ink-black); border-radius: 16px;
      box-shadow: 5px 5px 0 var(--ink-black);
      padding: 6px 7px 8px; display: flex; flex-direction: column; gap: 6px;
      font-family: 'Drawww Kufi', 'Drawww Tajawal', sans-serif; font-size: 11px; line-height: 1;
      transition: box-shadow .15s ease, transform .15s ease;
    }
    .bar::-webkit-scrollbar { display: none; }
    .bar.off { box-shadow: 2px 2px 0 var(--ink-black); }

    button { all: unset; box-sizing: border-box; cursor: pointer; display: grid; place-items: center;
      color: inherit; font: inherit; -webkit-tap-highlight-color: transparent; }
    button:disabled { opacity: .3; cursor: default; }
    svg { width: 20px; height: 20px; display: block; }
    svg:not(.ln) { fill: currentColor; }
    svg.ln { fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }

    .head { display: flex; align-items: center; justify-content: space-between; gap: 2px; }
    .grip { width: 14px; height: 26px; cursor: grab; opacity: .55; touch-action: none; }
    .grip:active { cursor: grabbing; }
    .grip svg { width: 16px; height: 16px; }
    .word { font-family: 'Drawww Lalezar', 'Drawww Kufi', sans-serif; font-size: 18px; letter-spacing: 0;
      line-height: 1; padding-top: 4px; color: var(--ink-black); }
    .x { width: 20px; height: 20px; border-radius: 6px; }
    .x svg { width: 14px; height: 14px; }
    .x:hover { background: var(--ink-black); color: var(--paper); }

    .mode { width: 100%; height: 34px; border-radius: 10px; background: var(--ink-black); color: var(--paper);
      display: flex; align-items: center; justify-content: center; gap: 6px;
      font-family: 'Drawww Lalezar', sans-serif; font-size: 15px; padding-top: 3px; }
    .mode .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--hot); margin-top: -3px;
      box-shadow: 0 0 0 2px var(--paper); animation: pulse 1.6s ease-in-out infinite; }
    .bar.off .mode { background: transparent; color: var(--ink-black); outline: 2px dashed var(--ink-black); outline-offset: -2px; }
    .bar.off .mode .dot { background: #9c958a; animation: none; }
    @keyframes pulse { 50% { transform: scale(.7); } }

    .lbl { font-weight: 700; font-size: 9px; letter-spacing: 1.4px; text-transform: uppercase; opacity: .55;
      margin: 3px 0 -2px 2px; }

    .row3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px; }
    .ib { height: 28px; border-radius: 8px; }
    .ib:hover:not(:disabled) { background: rgba(22,19,15,.09); }
    .ib.on { background: var(--hot); color: #fff; box-shadow: inset 0 0 0 2px var(--ink-black); }
    .ib.on[data-tool] svg { filter: drop-shadow(1px 1px 0 var(--ink-black)); }

    .swatches { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; padding: 0 1px; }
    .sw { aspect-ratio: 1; border-radius: 50%; background: var(--c); box-shadow: inset 0 0 0 1.5px var(--ink-black); }
    .sw.on { box-shadow: inset 0 0 0 1.5px var(--ink-black), 0 0 0 2px var(--paper), 0 0 0 3.5px var(--ink-black); }
    .sizes i { display: block; width: var(--s); height: var(--s); border-radius: 50%; background: var(--ink, #16130F);
      box-shadow: 0 0 0 1px rgba(22,19,15,.6); }
    .sizes .ib.on { background: var(--paper); box-shadow: inset 0 0 0 2px var(--ink-black); }

    .input { width: 100%; min-height: 36px; border-radius: 10px; border: 2px solid var(--ink-black);
      display: flex; align-items: center; gap: 5px; padding: 4px 5px; text-align: left;
      font-size: 9.5px; font-weight: 700; line-height: 1.15; }
    .input svg { width: 18px; height: 18px; flex: none; }
    .input:hover { background: #fff; }

    .clear { width: 100%; height: 28px; border-radius: 9px; display: flex; gap: 5px; align-items: center;
      justify-content: center; font-size: 10px; font-weight: 700; }
    .clear svg { width: 15px; height: 15px; }
    .clear:hover:not(:disabled) { background: rgba(22,19,15,.09); }
    .clear.armed { background: var(--hot); color: #fff; }

    .toast { position: absolute; left: 50%; bottom: 28px; transform: translate(-50%, 20px); opacity: 0;
      background: #16130F; color: #F4EEE3; border-radius: 999px; padding: 11px 18px 9px;
      font-family: 'Drawww Kufi', 'Drawww Tajawal', sans-serif; font-size: 13px; font-weight: 600; letter-spacing: .2px;
      box-shadow: 4px 4px 0 #E8412C; transition: opacity .2s, transform .2s; pointer-events: none; white-space: nowrap; }
    .toast.show { opacity: 1; transform: translate(-50%, 0); }
  `;
  // ---------- boot ----------
  chrome.storage.local.get(SETTINGS_KEY).then((got) => {
    Object.assign(settings, got[SETTINGS_KEY] || {});
    updateBarState();
  });
  load();

})();
