import * as pdfjs from '../vendor/pdf.min.mjs';
import { fonts, docFontMap, initFonts, addUserFont, removeUserFont, cssFamily, baselineOffset, LINE_HEIGHT, glyphsMissingIn } from './fonts.js';
import { exportPdf, resolveFont } from './export.js';

pdfjs.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.mjs';

const $ = id => document.getElementById(id);
const pagesEl = $('pages'), viewer = $('viewer'), thumbsEl = $('thumbs'), propsBody = $('props-body');

const S = {
  doc: null, bytes: null, name: '',
  all: new Map(), order: [], images: new Map(),
  zoom: 1.333, tool: 'select', sel: null,
  undo: [], redo: [], current: null, editing: null,
  docFonts: new Map(), scanned: false, fontTarget: null,
  defaults: { textSize: 14, textColor: '#000000', stroke: '#e03131', fill: 'none', sw: 2, hl: '#ffe066' },
};
let seq = 0;
const uid = p => p + (++seq);

/* ---------- 유틸 ---------- */
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) e.setAttribute(k, v);
  }
  for (const c of kids) e.append(c);
  return e;
}
let toastTimer;
function toast(msg, ms = 4000) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}
const hex = (r, g, b) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
const clone = o => JSON.parse(JSON.stringify(o));

/* ---------- 실행 취소 ---------- */
const snap = () => JSON.stringify({ order: S.order, pages: [...S.all.values()].map(p => [p.id, p.rot, p.anns]) });
function restore(s) {
  const d = JSON.parse(s);
  S.order = d.order;
  for (const [id, rot, anns] of d.pages) { const p = S.all.get(id); p.rot = rot; p.anns = anns; }
}
function pushUndo() { S.undo.push(snap()); if (S.undo.length > 100) S.undo.shift(); S.redo = []; updateButtons(); }
function afterRestore() { S.sel = null; syncPages(); renderProps(); updateButtons(); }
function undo() { if (!S.undo.length) return; closeEditor(true); S.redo.push(snap()); restore(S.undo.pop()); afterRestore(); }
function redo() { if (!S.redo.length) return; closeEditor(true); S.undo.push(snap()); restore(S.redo.pop()); afterRestore(); }
function updateButtons() {
  $('btn-undo').disabled = !S.undo.length; $('btn-redo').disabled = !S.redo.length;
  $('btn-save').disabled = !S.doc;
}
let lastMutate = 0;
function mutate(p, a, fn) { const now = Date.now(); if (now - lastMutate > 700) pushUndo(); lastMutate = now; fn(a); drawOverlay(p); }

/* ---------- 좌표 ---------- */
function toStage(p, ev) {
  const r = p.el.getBoundingClientRect(), z = S.zoom;
  const wx = ev.clientX - r.left, wy = ev.clientY - r.top, W = p.w * z, H = p.h * z;
  let x, y;
  switch (p.rot) {
    case 90: x = wy; y = H - wx; break;
    case 180: x = W - wx; y = H - wy; break;
    case 270: x = W - wy; y = wx; break;
    default: x = wx; y = wy;
  }
  return { x: x / z, y: y / z };
}

/* ---------- 문서 열기 ---------- */
async function loadPdf(file) {
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    const doc = await pdfjs.getDocument({
      data: buf.slice(), cMapUrl: 'vendor/cmaps/', cMapPacked: true, standardFontDataUrl: 'vendor/standard_fonts/',
    }).promise;
    closeEditor(true);
    S.doc = doc; S.bytes = buf; S.name = file.name.replace(/\.pdf$/i, '');
    S.all = new Map(); S.order = []; S.images = new Map(); S.sel = null; S.undo = []; S.redo = [];
    S.docFonts = new Map(); S.scanned = false; docFontMap.clear();
    pagesEl.replaceChildren(); thumbsEl.replaceChildren();
    for (let i = 0; i < doc.numPages; i++) {
      const page = await doc.getPage(i + 1);
      const vp = page.getViewport({ scale: 1 });
      const p = { id: 'p' + i, src: i, rot: 0, w: vp.width, h: vp.height, anns: [], runs: null, runEls: new Map() };
      S.all.set(p.id, p); S.order.push(p.id);
      makePage(p); makeThumb(p);
    }
    $('empty').hidden = true;
    $('file-name').textContent = file.name;
    syncPages(); renderProps(); updateButtons();
    toast('PDF를 열었습니다. 글자를 클릭하면 바로 수정할 수 있습니다.');
  } catch (err) {
    console.error(err);
    toast(err && err.name === 'PasswordException' ? '암호가 걸린 PDF는 지원하지 않습니다.' : 'PDF를 열 수 없습니다: ' + (err.message || err));
  }
}

/* ---------- 페이지 DOM ---------- */
const io = new IntersectionObserver(entries => {
  for (const e of entries) {
    const p = S.all.get(e.target.dataset.id);
    if (!p) continue;
    p.visible = e.isIntersecting;
    if (e.isIntersecting && p.renderedZoom !== S.zoom) renderPage(p);
  }
}, { root: viewer, rootMargin: '600px 0px' });

function makePage(p) {
  const el_ = el('div', { class: 'page', 'data-id': p.id });
  const layer = el('div', { class: 'layer' });
  const canvas = el('canvas', { class: 'pdf' });
  const runs = el('div', { class: 'runs' });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'gfx'); svg.setAttribute('viewBox', `0 0 ${p.w} ${p.h}`);
  const html = el('div', { class: 'htmlLayer' });
  const annBox = el('div', { class: 'annBox' });
  html.append(annBox);
  layer.append(canvas, runs, svg, html);
  el_.append(layer);
  Object.assign(p, { el: el_, layer, canvas, runsEl: runs, svg, html, annBox });
  el_.addEventListener('pointerdown', e => onPointerDown(p, e));
  io.observe(el_);
}

function layoutPage(p) {
  const z = S.zoom, W = p.w * z, H = p.h * z, r = p.rot;
  p.el.style.width = (r % 180 ? H : W) + 'px';
  p.el.style.height = (r % 180 ? W : H) + 'px';
  p.layer.style.width = p.w + 'px'; p.layer.style.height = p.h + 'px';
  const T = { 0: '', 90: `translate(${H}px,0) rotate(90deg)`, 180: `translate(${W}px,${H}px) rotate(180deg)`, 270: `translate(0,${W}px) rotate(270deg)` }[r];
  p.layer.style.transform = `${T} scale(${z})`;
}

function syncPages() {
  pagesEl.replaceChildren(...S.order.map(id => S.all.get(id).el));
  S.order.forEach(id => { const p = S.all.get(id); layoutPage(p); drawOverlay(p); });
  pagesEl.className = S.tool === 'select' ? 'tool-select' : 'tool-other';
  buildThumbs();
  if (!S.current || !S.order.includes(S.current)) S.current = S.order[0];
}

async function renderPage(p) {
  const token = (p.token = (p.token || 0) + 1);
  if (p.renderTask) { try { p.renderTask.cancel(); } catch {} }
  const page = await S.doc.getPage(p.src + 1);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const vp = page.getViewport({ scale: S.zoom * dpr });
  const c = el('canvas', { class: 'pdf' });
  c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  try {
    p.renderTask = page.render({ canvasContext: c.getContext('2d', { willReadFrequently: true }), viewport: vp });
    await p.renderTask.promise;
  } catch (e) { if (e && e.name === 'RenderingCancelledException') return; console.error(e); return; }
  if (token !== p.token) return;
  p.canvas.replaceWith(c); p.canvas = c; p.renderedZoom = S.zoom;
  await ensureRuns(p);
  drawOverlay(p);
}

/* ---------- 글자(줄) 추출 ---------- */
async function ensureRuns(p) {
  if (p.runs) return p.runs;
  if (p.runsPromise) return p.runsPromise;
  p.runsPromise = (async () => {
    const page = await S.doc.getPage(p.src + 1);
    const vp = page.getViewport({ scale: 1 });
    const [tc] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
    const realName = fn => {
      try { return (page.commonObjs.get(fn).name || fn).replace(/^[A-Z]{6}\+/, ''); } catch { return fn; }
    };
    const raw = [];
    for (const it of tc.items) {
      if (!it.transform || it.str === undefined) continue;
      const tr = pdfjs.Util.transform(vp.transform, it.transform);
      const size = Math.hypot(tr[2], tr[3]);
      if (size < 1 || Math.abs(tr[1]) > size * 0.05) continue; // 가로쓰기만 지원
      raw.push({ str: it.str, x: tr[4], base: tr[5], size, w: it.width * (size / (it.height || size)), font: realName(it.fontName) });
    }
    const lines = [];
    let cur = null;
    for (const r of raw) {
      if (r.str === '' ) continue;
      if (cur && Math.abs(r.base - cur.base) < cur.size * 0.35 && r.x >= cur.x1 - cur.size * 0.5 && r.x - cur.x1 < cur.size * 2.2) {
        const gap = r.x - cur.x1;
        if (gap > cur.size * 0.15 && !cur.text.endsWith(' ') && !r.str.startsWith(' ')) cur.text += ' ';
        cur.text += r.str; cur.x1 = r.x + r.w;
      } else {
        cur = { text: r.str, x: r.x, x1: r.x + r.w, base: r.base, size: r.size, fonts: new Map() };
        lines.push(cur);
      }
      cur.fonts.set(r.font, (cur.fonts.get(r.font) || 0) + r.str.length);
    }
    p.runs = lines.filter(l => l.text.trim()).map((l, i) => {
      const font = [...l.fonts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const d = S.docFonts.get(font) || { key: font, count: 0 };
      d.count += l.text.length; S.docFonts.set(font, d);
      return {
        id: `${p.id}_r${i}`, text: l.text, font, size: l.size, base: l.base, x: l.x,
        cx: l.x - 1, cy: l.base - l.size * 0.9, cw: l.x1 - l.x + 2, ch: l.size * 1.2,
      };
    });
    buildRunEls(p);
    return p.runs;
  })();
  return p.runsPromise;
}

function buildRunEls(p) {
  p.runsEl.replaceChildren(); p.runEls = new Map();
  for (const r of p.runs) {
    const d = el('div', { class: 'run', title: '클릭하여 글자 수정' });
    Object.assign(d.style, { left: r.cx + 'px', top: r.cy + 'px', width: r.cw + 'px', height: r.ch + 'px' });
    d.addEventListener('click', () => { if (S.tool === 'select') startRunEdit(p, r); });
    p.runsEl.append(d); p.runEls.set(r.id, d);
  }
}

/* ---------- 색 추출 ---------- */
function sampleColors(p, r) {
  const c = p.canvas;
  if (!p.renderedZoom || !c.width) return { fg: '#000000', bg: '#ffffff' };
  const k = c.width / p.w;
  const x0 = Math.max(0, Math.floor(r.cx * k)), y0 = Math.max(0, Math.floor(r.cy * k));
  const w = Math.min(c.width - x0, Math.ceil(r.cw * k)), h = Math.min(c.height - y0, Math.ceil(r.ch * k));
  if (w < 1 || h < 1) return { fg: '#000000', bg: '#ffffff' };
  const d = c.getContext('2d').getImageData(x0, y0, w, h).data;
  const hist = new Map();
  for (let i = 0; i < d.length; i += 4) {
    const key = (d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | (d[i + 2] >> 4);
    const e = hist.get(key);
    if (e) e.n++; else hist.set(key, { n: 1, r: d[i], g: d[i + 1], b: d[i + 2] });
  }
  const bg = [...hist.values()].sort((a, b) => b.n - a.n)[0];
  let best = null, bd = 0;
  for (let i = 0; i < d.length; i += 4) {
    const dist = (d[i] - bg.r) ** 2 + (d[i + 1] - bg.g) ** 2 + (d[i + 2] - bg.b) ** 2;
    if (dist > bd) { bd = dist; best = [d[i], d[i + 1], d[i + 2]]; }
  }
  return { bg: hex(bg.r, bg.g, bg.b), fg: best && bd > 1500 ? hex(...best) : '#000000' };
}

/* ---------- 오버레이 그리기 ---------- */
const ESC = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function drawOverlay(p) {
  const sel = S.sel && S.sel.pid === p.id ? S.sel.id : null;
  let svg = '';
  const box = p.annBox; box.replaceChildren();
  for (const a of p.anns) {
    const cls = 'shape' + (a.id === sel ? ' selected' : '');
    const stroke = a.stroke && a.stroke !== 'none' && a.sw > 0 ? `stroke="${a.stroke}" stroke-width="${a.sw}"` : 'stroke="none"';
    switch (a.type) {
      case 'rect':
        svg += `<rect class="${cls}" data-id="${a.id}" x="${a.x}" y="${a.y}" width="${a.w}" height="${a.h}" fill="${a.fill || 'none'}" ${stroke} />`; break;
      case 'highlight':
        svg += `<rect class="${cls}" data-id="${a.id}" x="${a.x}" y="${a.y}" width="${a.w}" height="${a.h}" fill="${a.fill}" fill-opacity="${a.opacity ?? 0.4}" style="mix-blend-mode:multiply" />`; break;
      case 'ellipse':
        svg += `<ellipse class="${cls}" data-id="${a.id}" cx="${a.x + a.w / 2}" cy="${a.y + a.h / 2}" rx="${Math.abs(a.w / 2)}" ry="${Math.abs(a.h / 2)}" fill="${a.fill || 'none'}" ${stroke} />`; break;
      case 'line':
        svg += `<g class="${cls}" data-id="${a.id}"><line x1="${a.x1}" y1="${a.y1}" x2="${a.x2}" y2="${a.y2}" stroke="transparent" stroke-width="${Math.max(10, a.sw + 8)}"/><line x1="${a.x1}" y1="${a.y1}" x2="${a.x2}" y2="${a.y2}" stroke="${a.stroke}" stroke-width="${a.sw}" stroke-linecap="round"/></g>`; break;
      case 'pen':
        svg += `<polyline class="${cls}" data-id="${a.id}" points="${a.pts.map(q => q.join(',')).join(' ')}" fill="none" stroke="${a.stroke}" stroke-width="${a.sw}" stroke-linecap="round" stroke-linejoin="round" />`; break;
      case 'image': {
        const im = S.images.get(a.imgId);
        svg += `<image class="${cls}" data-id="${a.id}" href="${im ? im.url : ''}" x="${a.x}" y="${a.y}" width="${a.w}" height="${a.h}" preserveAspectRatio="none" />`; break;
      }
      case 'text': {
        const f = resolveFont(a);
        const d = el('div', { class: 'ann text' + (a.id === sel ? ' selected' : ''), 'data-id': a.id });
        d.textContent = a.text;
        Object.assign(d.style, { left: a.x + 'px', top: a.y + 'px', fontSize: a.size + 'px', color: a.color, fontFamily: cssFamily(f) });
        if (a.id === sel) d.append(el('div', { class: 'sel-frame' }));
        box.append(d); break;
      }
      case 'edit': {
        const f = resolveFont(a);
        const d = el('div', { class: 'ann edit', 'data-id': a.id });
        const cover = el('div', { class: 'cover' });
        Object.assign(cover.style, { left: a.cx + 'px', top: a.cy + 'px', width: a.cw + 'px', height: a.ch + 'px', background: a.bg });
        const t = el('div', { class: 't' }); t.textContent = a.text;
        Object.assign(t.style, { left: a.x + 'px', top: (a.baseline - baselineOffset(f, a.size)) + 'px', fontSize: a.size + 'px', color: a.color, fontFamily: cssFamily(f) });
        d.append(cover, t);
        if (a.id === sel) {
          const fr = el('div', { class: 'sel-frame' });
          Object.assign(fr.style, { left: (a.cx - 2) + 'px', top: (a.cy - 2) + 'px', width: (a.cw + 4) + 'px', height: (a.ch + 4) + 'px', right: 'auto', bottom: 'auto' });
          d.append(fr);
        }
        box.append(d); break;
      }
    }
  }
  p.svg.innerHTML = svg;
  const a = sel && p.anns.find(x => x.id === sel);
  if (a) addHandles(p, a);
  for (const [rid, d] of p.runEls) d.classList.toggle('done', p.anns.some(x => x.type === 'edit' && x.runId === rid));
}

function addHandles(p, a) {
  const hs = [];
  if (['rect', 'ellipse', 'image', 'highlight'].includes(a.type)) hs.push(['br', a.x + a.w, a.y + a.h]);
  if (a.type === 'line') hs.push(['p1', a.x1, a.y1], ['p2', a.x2, a.y2]);
  for (const [k, x, y] of hs) {
    const h = el('div', { class: 'handle', 'data-h': k });
    Object.assign(h.style, { left: x + 'px', top: y + 'px', transform: `translate(-50%,-50%) scale(${1 / S.zoom})`, cursor: 'nwse-resize' });
    p.annBox.append(h);
  }
}

/* ---------- 선택 ---------- */
function findAnn(p, id) { return p.anns.find(a => a.id === id); }
function select(pid, id) {
  const old = S.sel;
  S.sel = pid ? { pid, id } : null;
  if (old && old.pid !== pid) drawOverlay(S.all.get(old.pid));
  if (pid) drawOverlay(S.all.get(pid)); else if (old) drawOverlay(S.all.get(old.pid));
  renderProps();
}
function deleteSelected() {
  if (!S.sel) return;
  const p = S.all.get(S.sel.pid);
  pushUndo();
  p.anns = p.anns.filter(a => a.id !== S.sel.id);
  select(null);
}

/* ---------- 포인터 처리 ---------- */
let lastDown = { id: null, t: 0 };
function onPointerDown(p, e) {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  if (e.target.closest('.editor')) return;
  if (S.editing) closeEditor(false);
  S.current = p.id; markCurrent();
  if (S.tool === 'select') {
    const h = e.target.closest('.handle');
    if (h && S.sel) { startResize(p, findAnn(p, S.sel.id), h.dataset.h, e); return; }
    const t = e.target.closest('[data-id]');
    if (t && t.dataset.id) {
      const a = findAnn(p, t.dataset.id);
      if (!a) return;
      e.preventDefault();
      const again = lastDown.id === a.id && Date.now() - lastDown.t < 400;
      lastDown = { id: a.id, t: Date.now() };
      if (!S.sel || S.sel.id !== a.id) select(p.id, a.id);
      if (a.type === 'edit') { startAnnEdit(p, a); return; }
      if (a.type === 'text' && again) { startTextEdit(p, a); return; }
      startMove(p, a, e);
      return;
    }
    if (!e.target.closest('.run') && S.sel) select(null);
  } else {
    e.preventDefault();
    startCreate(p, e);
  }
}

function drag(onMove, onUp) {
  const mv = ev => onMove(ev);
  const up = ev => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); onUp && onUp(ev); };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
}

function startMove(p, a, e) {
  const st = toStage(p, e), orig = clone(a), before = snap();
  let moved = false;
  drag(ev => {
    const c = toStage(p, ev), dx = c.x - st.x, dy = c.y - st.y;
    if (!moved) { if (Math.hypot(dx, dy) * S.zoom < 3) return; moved = true; S.undo.push(before); S.redo = []; updateButtons(); }
    if ('x' in a) { a.x = orig.x + dx; a.y = orig.y + dy; }
    if (a.type === 'line') { a.x1 = orig.x1 + dx; a.x2 = orig.x2 + dx; a.y1 = orig.y1 + dy; a.y2 = orig.y2 + dy; }
    if (a.type === 'pen') a.pts = orig.pts.map(q => [q[0] + dx, q[1] + dy]);
    drawOverlay(p);
  });
}

function startResize(p, a, which, e) {
  const before = snap(); let moved = false; const ratio = a.h / a.w;
  drag(ev => {
    if (!moved) { moved = true; S.undo.push(before); S.redo = []; updateButtons(); }
    const c = toStage(p, ev);
    if (which === 'br') {
      a.w = Math.max(4, c.x - a.x);
      a.h = a.type === 'image' ? a.w * ratio : Math.max(4, c.y - a.y);
    } else if (which === 'p1') { a.x1 = c.x; a.y1 = c.y; } else { a.x2 = c.x; a.y2 = c.y; }
    drawOverlay(p);
  });
}

function startCreate(p, e) {
  const st = toStage(p, e), d = S.defaults, before = snap();
  if (S.tool === 'text') {
    const a = { id: uid('a'), type: 'text', x: st.x, y: st.y, text: '', size: d.textSize, color: d.textColor, fontId: 'noto', isNew: true };
    startTextEdit(p, a); setTool('select'); return;
  }
  let a;
  switch (S.tool) {
    case 'rect': case 'ellipse': a = { type: S.tool, x: st.x, y: st.y, w: 0, h: 0, stroke: d.stroke, fill: d.fill, sw: d.sw }; break;
    case 'highlight': a = { type: 'highlight', x: st.x, y: st.y, w: 0, h: 0, fill: d.hl, opacity: 0.4 }; break;
    case 'line': a = { type: 'line', x1: st.x, y1: st.y, x2: st.x, y2: st.y, stroke: d.stroke, sw: d.sw }; break;
    case 'pen': a = { type: 'pen', pts: [[st.x, st.y]], stroke: d.stroke, sw: d.sw }; break;
    default: return;
  }
  a.id = uid('a'); p.anns.push(a);
  const tool = S.tool;
  drag(ev => {
    const c = toStage(p, ev);
    if (tool === 'line') { a.x2 = c.x; a.y2 = c.y; }
    else if (tool === 'pen') a.pts.push([c.x, c.y]);
    else { a.w = c.x - st.x; a.h = c.y - st.y; }
    drawOverlay(p);
  }, () => {
    if (a.w < 0) { a.x += a.w; a.w = -a.w; }
    if (a.h < 0) { a.y += a.h; a.h = -a.h; }
    const tiny = tool === 'line' ? Math.hypot(a.x2 - a.x1, a.y2 - a.y1) < 3
      : tool === 'pen' ? a.pts.length < 2 : (a.w < 3 || a.h < 3);
    if (tiny) { p.anns = p.anns.filter(x => x !== a); drawOverlay(p); return; }
    S.undo.push(before); S.redo = []; updateButtons();
    if (tool !== 'pen' && tool !== 'highlight') setTool('select');
    select(p.id, a.id);
  });
}

/* ---------- 인라인 편집기 ---------- */
function closeEditor(commit) {
  if (!S.editing) return;
  const ed = S.editing; S.editing = null;
  if (commit) ed.commit(); else ed.commitIfChanged();
}

function openEditor(p, cfg) {
  closeEditor(true);
  const ed = el('div', { class: 'editor' });
  try { ed.contentEditable = 'plaintext-only'; } catch {}
  if (ed.contentEditable !== 'plaintext-only') ed.contentEditable = 'true';
  ed.textContent = cfg.text;
  Object.assign(ed.style, {
    left: cfg.x + 'px', top: cfg.top + 'px', fontSize: cfg.size + 'px', fontFamily: cfg.family,
    color: cfg.color, background: cfg.bg || 'rgba(255,255,255,.96)', minWidth: (cfg.minW || 6) + 'px',
  });
  p.html.append(ed);
  let done = false;
  const value = () => ed.innerText.replace(/\n$/, '');
  const finish = () => { if (done) return false; done = true; S.editing = null; const v = value(); ed.remove(); cfg.onDone(v); return true; };
  S.editing = { ed, commit: finish, commitIfChanged: finish };
  ed.addEventListener('keydown', ev => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); done = true; S.editing = null; ed.remove(); cfg.onCancel && cfg.onCancel(); }
    else if (ev.key === 'Enter' && !ev.isComposing && (!cfg.multiline || ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); finish(); }
  });
  ed.addEventListener('blur', () => finish());
  ed.addEventListener('pointerdown', ev => ev.stopPropagation());
  ed.focus();
  const range = document.createRange(); range.selectNodeContents(ed);
  const sl = getSelection(); sl.removeAllRanges(); sl.addRange(range);
}

function startRunEdit(p, r) {
  const existing = p.anns.find(a => a.type === 'edit' && a.runId === r.id);
  if (existing) { select(p.id, existing.id); startAnnEdit(p, existing); return; }
  const { fg, bg } = sampleColors(p, r);
  const tmp = { id: uid('a'), type: 'edit', runId: r.id, cx: r.cx, cy: r.cy, cw: r.cw, ch: r.ch, x: r.x, baseline: r.base,
    text: r.text, orig: r.text, size: r.size, color: fg, bg, fontId: 'auto', fontRef: r.font };
  const f = resolveFont(tmp);
  openEditor(p, {
    text: r.text, x: r.x, top: r.base - baselineOffset(f, r.size), size: r.size, family: cssFamily(f), color: fg, bg, minW: r.cw,
    onDone: v => {
      if (v === r.text) return;
      pushUndo(); p.anns.push({ ...tmp, text: v });
      select(p.id, tmp.id); warnFonts(tmp, v);
    },
  });
}

function startAnnEdit(p, a) {
  const f = resolveFont(a);
  openEditor(p, {
    text: a.text, x: a.x, top: a.baseline - baselineOffset(f, a.size), size: a.size, family: cssFamily(f), color: a.color, bg: a.bg, minW: a.cw,
    onDone: v => {
      if (v === a.text) return;
      pushUndo();
      if (v === a.orig) { p.anns = p.anns.filter(x => x !== a); select(null); return; }
      a.text = v; drawOverlay(p); renderProps(); warnFonts(a, v);
    },
  });
}

function startTextEdit(p, a) {
  const f = resolveFont(a);
  openEditor(p, {
    text: a.text, x: a.x, top: a.y, size: a.size, family: cssFamily(f), color: a.color, multiline: true, minW: 40,
    onDone: v => {
      if (a.isNew) {
        if (!v.trim()) return;
        delete a.isNew; pushUndo(); a.text = v; p.anns.push(a); select(p.id, a.id); warnFonts(a, v);
      } else if (v !== a.text) {
        pushUndo();
        if (!v.trim()) { p.anns = p.anns.filter(x => x !== a); select(null); } else { a.text = v; drawOverlay(p); }
        warnFonts(a, v);
      }
    },
  });
}

const warned = new Set();
function warnFonts(a, text) {
  const f = resolveFont(a);
  if (a.type === 'edit' && f.builtin && a.fontRef && !warned.has(a.fontRef)) {
    warned.add(a.fontRef);
    toast(`원본 글꼴(${a.fontRef})의 TTF가 없어 Noto Sans KR로 대체했습니다. 같은 글꼴 파일은 「글꼴 관리」에서 올릴 수 있습니다.`, 6000);
    return;
  }
  const miss = glyphsMissingIn(f, text);
  if (miss.length) toast(`선택한 글꼴에 없는 글자(${miss.slice(0, 8).join(' ')})는 내장 대체 글꼴로 표시됩니다.`, 5000);
}

/* ---------- 속성 패널 ---------- */
function field(label, input) { return el('div', { class: 'prop' }, el('label', {}, label), input); }
function colorInput(val, on) {
  const i = el('input', { type: 'color', value: val }); i.addEventListener('input', () => on(i.value)); return i;
}
function numInput(val, min, max, step, on) {
  const i = el('input', { type: 'number', value: val, min, max, step }); i.addEventListener('input', () => { const v = parseFloat(i.value); if (!isNaN(v)) on(v); }); return i;
}
function fontSelect(a, withAuto) {
  const s = el('select');
  if (withAuto) s.append(el('option', { value: 'auto' }, '자동 (원본 글꼴 TTF → 없으면 Noto)'));
  for (const f of fonts.values()) s.append(el('option', { value: f.id }, f.label));
  s.value = a.fontId || 'noto';
  return s;
}
function fillControl(label, cur, on) {
  const none = el('input', { type: 'checkbox' }); none.checked = !cur || cur === 'none';
  const ci = colorInput(!cur || cur === 'none' ? '#ffffff' : cur, v => { none.checked = false; on(v); });
  none.addEventListener('change', () => on(none.checked ? 'none' : ci.value));
  return field(label, el('div', { class: 'row' }, ci, el('label', {}, none, ' 없음')));
}

function renderProps() {
  propsBody.replaceChildren();
  const p = S.sel && S.all.get(S.sel.pid);
  const a = p && findAnn(p, S.sel.id);
  const frag = [];
  if (!a) {
    if (!S.doc) { propsBody.append(el('p', { class: 'muted' }, 'PDF를 열면 속성이 여기에 표시됩니다.')); return; }
    const d = S.defaults;
    frag.push(el('p', { class: 'muted' }, '새로 만들 개체의 기본값입니다. 기존 글자를 수정하려면 「선택·글자 수정」 도구로 글자를 클릭하세요.'));
    frag.push(field('텍스트 크기', numInput(d.textSize, 4, 200, 1, v => d.textSize = v)));
    frag.push(field('텍스트 색', colorInput(d.textColor, v => d.textColor = v)));
    frag.push(field('선·테두리 색', colorInput(d.stroke, v => d.stroke = v)));
    frag.push(fillControl('채우기', d.fill, v => d.fill = v));
    frag.push(field('선 굵기', numInput(d.sw, 0, 40, 0.5, v => d.sw = v)));
    frag.push(field('형광펜 색', colorInput(d.hl, v => d.hl = v)));
    propsBody.append(...frag); return;
  }
  const del = el('button', { class: 'danger', onclick: deleteSelected }, a.type === 'edit' ? '원본으로 되돌리기' : '삭제');
  if (a.type === 'edit') {
    const f = resolveFont(a);
    if (a.fontId === 'auto' && f.builtin) {
      frag.push(el('div', { class: 'warn' }, `원본 글꼴 “${a.fontRef}”의 TTF가 등록되지 않아 Noto Sans KR로 대체됩니다. `,
        el('button', { onclick: () => openFontDialog() }, '글꼴 관리 열기')));
    } else if (a.fontId === 'auto') {
      frag.push(el('div', { class: 'warn', style: 'background:#e6f4ea;border-color:#b7dfc2;color:#1e6b34' }, `원본 글꼴용으로 올린 “${f.label}”을(를) 사용 중입니다.`));
    }
    const miss = glyphsMissingIn(f, a.text);
    if (miss.length && !f.builtin) frag.push(el('div', { class: 'warn' }, `이 글꼴 파일에 없는 글자: ${miss.slice(0, 12).join(' ')} — 내장 글꼴로 대체됩니다.`));
    const fs = fontSelect(a, true);
    fs.addEventListener('change', () => mutate(p, a, x => x.fontId = fs.value));
    frag.push(field('글꼴', fs));
    frag.push(field('글자 크기', numInput(+a.size.toFixed(2), 4, 200, 0.5, v => mutate(p, a, x => x.size = v))));
    frag.push(field('글자 색', colorInput(a.color, v => mutate(p, a, x => x.color = v))));
    frag.push(field('원본 글자를 덮는 배경색', colorInput(a.bg, v => mutate(p, a, x => x.bg = v))));
    frag.push(el('p', { class: 'small' }, `원본: ${a.orig}`));
    frag.push(el('p', { class: 'small' }, '글자를 클릭하면 다시 수정할 수 있습니다.'));
  } else if (a.type === 'text') {
    const fs = fontSelect(a, false);
    fs.addEventListener('change', () => mutate(p, a, x => x.fontId = fs.value));
    frag.push(field('글꼴', fs));
    frag.push(field('글자 크기', numInput(a.size, 4, 400, 1, v => mutate(p, a, x => x.size = v))));
    frag.push(field('글자 색', colorInput(a.color, v => mutate(p, a, x => x.color = v))));
    frag.push(el('p', { class: 'small' }, '더블클릭하면 내용을 수정할 수 있습니다. 줄바꿈은 Enter, 확정은 바깥 클릭 또는 Ctrl+Enter입니다.'));
  } else if (a.type === 'rect' || a.type === 'ellipse') {
    frag.push(field('테두리 색', colorInput(a.stroke, v => mutate(p, a, x => x.stroke = v))));
    frag.push(field('테두리 굵기', numInput(a.sw, 0, 40, 0.5, v => mutate(p, a, x => x.sw = v))));
    frag.push(fillControl('채우기', a.fill, v => mutate(p, a, x => x.fill = v)));
  } else if (a.type === 'line' || a.type === 'pen') {
    frag.push(field('색', colorInput(a.stroke, v => mutate(p, a, x => x.stroke = v))));
    frag.push(field('굵기', numInput(a.sw, 0.5, 40, 0.5, v => mutate(p, a, x => x.sw = v))));
  } else if (a.type === 'highlight') {
    frag.push(field('색', colorInput(a.fill, v => mutate(p, a, x => x.fill = v))));
    const r = el('input', { type: 'range', min: 0.1, max: 1, step: 0.05, value: a.opacity ?? 0.4 });
    r.addEventListener('input', () => mutate(p, a, x => x.opacity = parseFloat(r.value)));
    frag.push(field('투명도', r));
  } else if (a.type === 'image') {
    frag.push(el('p', { class: 'muted' }, '모서리 점을 끌어 크기를 조절하고, 본체를 끌어 이동하세요.'));
  }
  frag.push(del);
  propsBody.append(...frag);
}

/* ---------- 도구 ---------- */
const HINTS = {
  select: '글자를 클릭하면 줄 단위로 수정됩니다. 개체는 클릭해 선택·이동합니다.',
  text: '원하는 위치를 클릭한 뒤 글자를 입력하세요.',
  rect: '끌어서 사각형을 그리세요.', ellipse: '끌어서 타원을 그리세요.', line: '끌어서 선을 그리세요.',
  highlight: '끌어서 형광펜 영역을 지정하세요.', pen: '끌어서 자유롭게 그리세요.',
};
function setTool(t) {
  if (t === 'image') { if (!S.doc) return toast('먼저 PDF를 열어 주세요.'); $('file-img').click(); return; }
  S.tool = t;
  document.querySelectorAll('.tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  pagesEl.className = t === 'select' ? 'tool-select' : 'tool-other';
  $('hint').textContent = HINTS[t] || '';
  if (t !== 'select') closeEditor(true);
}

async function addImage(file) {
  let blob = file;
  if (!/^image\/(png|jpeg)$/.test(file.type)) {
    const bmp = await createImageBitmap(file);
    const c = el('canvas'); c.width = bmp.width; c.height = bmp.height; c.getContext('2d').drawImage(bmp, 0, 0);
    blob = await new Promise(r => c.toBlob(r, 'image/png'));
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const url = URL.createObjectURL(blob);
  const img = new Image(); img.src = url; await img.decode();
  const p = S.all.get(S.current || S.order[0]);
  const w = Math.min(p.w * 0.4, img.naturalWidth), h = w * img.naturalHeight / img.naturalWidth;
  const imgId = uid('img'); S.images.set(imgId, { bytes, mime: blob.type, url });
  pushUndo();
  const a = { id: uid('a'), type: 'image', imgId, x: (p.w - w) / 2, y: (p.h - h) / 2, w, h };
  p.anns.push(a); select(p.id, a.id);
  p.el.scrollIntoView({ block: 'nearest' });
  setTool('select');
}

/* ---------- 썸네일·페이지 관리 ---------- */
const thumbIO = new IntersectionObserver(entries => {
  for (const e of entries) if (e.isIntersecting) {
    const p = S.all.get(e.target.dataset.id);
    if (p && !p.thumbDone) renderThumb(p);
  }
}, { root: $('sidebar') });

function makeThumb(p) {
  const t = el('div', { class: 'thumb', 'data-id': p.id, draggable: 'true' });
  p.thumbEl = t; thumbIO.observe(t);
  t.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', p.id); t.classList.add('dragging'); });
  t.addEventListener('dragend', () => { t.classList.remove('dragging'); document.querySelectorAll('.drop-before').forEach(x => x.classList.remove('drop-before')); });
  t.addEventListener('dragover', e => { e.preventDefault(); t.classList.add('drop-before'); });
  t.addEventListener('dragleave', () => t.classList.remove('drop-before'));
  t.addEventListener('drop', e => {
    e.preventDefault(); t.classList.remove('drop-before');
    const id = e.dataTransfer.getData('text/plain');
    if (id && id !== p.id) movePage(id, S.order.indexOf(p.id));
  });
}
async function renderThumb(p) {
  p.thumbDone = true;
  const page = await S.doc.getPage(p.src + 1);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const vp = page.getViewport({ scale: (110 / p.w) * dpr });
  const c = el('canvas'); c.width = vp.width; c.height = vp.height;
  c.style.width = vp.width / dpr + 'px'; c.style.height = vp.height / dpr + 'px';
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  p.thumbCanvas = c; buildThumbs();
}
function buildThumbs() {
  thumbsEl.replaceChildren(...S.order.map((id, i) => {
    const p = S.all.get(id), t = p.thumbEl;
    t.className = 'thumb' + (id === S.current ? ' current' : '');
    const img = el('div', { class: 'thumb-img' });
    if (p.thumbCanvas) {
      p.thumbCanvas.style.transform = `rotate(${p.rot}deg)` + (p.rot % 180 ? ' scale(.75)' : '');
      img.append(p.thumbCanvas);
    }
    img.addEventListener('click', () => p.el.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    const btn = (txt, title, fn) => el('button', { title, onclick: ev => { ev.stopPropagation(); fn(); } }, txt);
    const meta = el('div', { class: 'thumb-meta' }, el('span', {}, `${i + 1}`),
      el('div', { class: 'thumb-btns' },
        btn('↑', '위로', () => movePage(id, i - 1)), btn('↓', '아래로', () => movePage(id, i + 2)),
        btn('↻', '시계 방향 회전', () => rotatePage(id)), btn('✕', '페이지 삭제', () => deletePage(id))));
    t.replaceChildren(img, meta);
    return t;
  }));
}
function markCurrent() { thumbsEl.querySelectorAll('.thumb').forEach(t => t.classList.toggle('current', t.dataset.id === S.current)); }
function movePage(id, to) {
  const from = S.order.indexOf(id);
  if (from < 0 || to < 0 || to > S.order.length) return;
  pushUndo();
  S.order.splice(from, 1); if (to > from) to--; S.order.splice(Math.max(0, to), 0, id);
  syncPages();
}
function rotatePage(id) { pushUndo(); const p = S.all.get(id); p.rot = (p.rot + 90) % 360; layoutPage(p); buildThumbs(); }
function deletePage(id) {
  if (S.order.length <= 1) return toast('마지막 페이지는 삭제할 수 없습니다.');
  if (!confirm('이 페이지를 삭제할까요? (실행 취소로 되돌릴 수 있습니다)')) return;
  closeEditor(true); pushUndo();
  S.order = S.order.filter(x => x !== id);
  if (S.sel && S.sel.pid === id) S.sel = null;
  syncPages(); renderProps();
}

/* ---------- 줌·스크롤 ---------- */
function setZoom(z) {
  z = Math.min(3, Math.max(0.5, z));
  if (z === S.zoom) return;
  closeEditor(true);
  const ratio = viewer.scrollTop / (viewer.scrollHeight || 1);
  S.zoom = z; $('zoom-label').textContent = Math.round(z * 75) + '%';
  S.order.forEach(id => { const p = S.all.get(id); layoutPage(p); if (p.visible) renderPage(p); drawOverlay(p); });
  viewer.scrollTop = ratio * viewer.scrollHeight;
}
let scrollRaf = 0;
viewer.addEventListener('scroll', () => {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    const mid = viewer.getBoundingClientRect().top + viewer.clientHeight / 2;
    for (const id of S.order) {
      const r = S.all.get(id).el.getBoundingClientRect();
      if (r.top <= mid && r.bottom >= mid) { if (S.current !== id) { S.current = id; markCurrent(); } break; }
    }
  });
});

/* ---------- 글꼴 관리 대화상자 ---------- */
async function openFontDialog() {
  $('fonts-dialog').hidden = false;
  $('doc-fonts').textContent = '문서의 글꼴을 확인하는 중…';
  if (S.doc && !S.scanned) { for (const id of S.order) await ensureRuns(S.all.get(id)); S.scanned = true; }
  renderFontDialog();
}
function renderFontDialog() {
  const df = $('doc-fonts'); df.replaceChildren();
  if (!S.docFonts.size) df.append(el('p', { class: 'muted' }, S.doc ? '감지된 글자 글꼴이 없습니다.' : 'PDF를 열면 이 문서의 글꼴이 표시됩니다.'));
  for (const [key, info] of S.docFonts) {
    const mapped = docFontMap.get(key);
    const row = el('div', { class: 'font-row' }, el('div', { class: 'name' }, el('b', {}, key), el('div', { class: 'small' }, `${info.count}자 사용`)));
    row.append(el('span', { class: 'badge' + (mapped ? '' : ' no') }, mapped ? '등록됨' : '미등록'));
    const sel = el('select'); sel.append(el('option', { value: '' }, '— 대체(Noto Sans KR) —'));
    for (const f of fonts.values()) if (!f.builtin) sel.append(el('option', { value: f.id }, f.label));
    sel.value = mapped || '';
    sel.addEventListener('change', () => { if (sel.value) docFontMap.set(key, sel.value); else docFontMap.delete(key); refreshAll(); renderFontDialog(); });
    row.append(sel, el('button', { onclick: () => { S.fontTarget = key; $('file-font').click(); } }, 'TTF 올리기'));
    df.append(row);
  }
  const uf = $('user-fonts'); uf.replaceChildren();
  const users = [...fonts.values()].filter(f => !f.builtin);
  if (!users.length) uf.append(el('p', { class: 'muted' }, '아직 추가한 글꼴이 없습니다.'));
  for (const f of users) {
    uf.append(el('div', { class: 'font-row' }, el('div', { class: 'name', style: `font-family:${cssFamily(f)}` }, f.label + ' — 가나다 ABC 123'),
      el('button', { onclick: () => { removeUserFont(f.id); refreshAll(); renderFontDialog(); } }, '삭제')));
  }
}
function refreshAll() { S.order.forEach(id => drawOverlay(S.all.get(id))); renderProps(); }

/* ---------- 이벤트 연결 ---------- */
$('btn-open').onclick = $('btn-open2').onclick = () => $('file-pdf').click();
$('file-pdf').onchange = e => { const f = e.target.files[0]; if (f) loadPdf(f); e.target.value = ''; };
$('file-img').onchange = e => { const f = e.target.files[0]; if (f) addImage(f).catch(err => toast('이미지를 불러올 수 없습니다.')); e.target.value = ''; };
$('btn-undo').onclick = undo; $('btn-redo').onclick = redo;
$('btn-zoom-in').onclick = () => setZoom(S.zoom + 0.167);
$('btn-zoom-out').onclick = () => setZoom(S.zoom - 0.167);
$('btn-fonts').onclick = openFontDialog;
$('fonts-close').onclick = () => ($('fonts-dialog').hidden = true);
$('btn-add-font').onclick = () => { S.fontTarget = null; $('file-font').click(); };
$('file-font').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const id = await addUserFont(f.name, new Uint8Array(await f.arrayBuffer()));
    if (S.fontTarget) docFontMap.set(S.fontTarget, id);
    refreshAll(); renderFontDialog();
    toast(`글꼴을 추가했습니다: ${fonts.get(id).label}`);
  } catch (err) { console.error(err); toast('글꼴 파일을 읽을 수 없습니다. TTF/OTF 파일인지 확인해 주세요.'); }
};
document.querySelectorAll('.tool').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
$('btn-save').onclick = async () => {
  closeEditor(true);
  try {
    toast('PDF를 만드는 중…', 60000);
    const { bytes, skipped } = await exportPdf(S);
    const a = el('a', { href: URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })), download: `${S.name}-edited.pdf` });
    document.body.append(a); a.click(); a.remove();
    toast(skipped.length ? `저장했습니다. 어떤 글꼴에도 없어 빠진 글자: ${skipped.slice(0, 10).join(' ')}` : 'PDF를 저장했습니다.', 6000);
  } catch (err) { console.error(err); toast('저장 중 오류가 발생했습니다: ' + (err.message || err), 8000); }
};
viewer.addEventListener('dragover', e => { e.preventDefault(); viewer.classList.add('dragover'); });
viewer.addEventListener('dragleave', () => viewer.classList.remove('dragover'));
viewer.addEventListener('drop', e => {
  e.preventDefault(); viewer.classList.remove('dragover');
  const f = [...e.dataTransfer.files].find(x => /pdf$/i.test(x.type) || /\.pdf$/i.test(x.name));
  if (f) loadPdf(f);
});
window.addEventListener('keydown', e => {
  const typing = S.editing || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (mod && e.key.toLowerCase() === 'y' && !typing) { e.preventDefault(); redo(); }
  else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); if (S.doc) $('btn-save').click(); }
  else if (!typing && !mod) {
    if (e.key === 'Delete' || e.key === 'Backspace') { if (S.sel) { e.preventDefault(); deleteSelected(); } }
    else if (e.key === 'Escape') select(null);
    else { const t = { v: 'select', t: 'text', r: 'rect', e: 'ellipse', l: 'line', h: 'highlight', p: 'pen', i: 'image' }[e.key.toLowerCase()]; if (t && S.doc) setTool(t); }
  }
});
window.addEventListener('beforeunload', e => { if (S.undo.length) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- 시작 ---------- */
(async () => {
  try { await initFonts(); } catch (e) { console.error(e); toast('내장 글꼴을 불러오지 못했습니다.'); }
  setTool('select'); renderProps(); updateButtons();
  window.__app = { S, loadPdf }; // 테스트용
})();
