'use strict';

/* ───────── helpers ───────── */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const canvasToBlob = (c, type = 'image/jpeg', q = 0.92) => new Promise(r => c.toBlob(r, type, q));
const hasArabic = s => /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(s);

const state = {
  pages: [],      // {id, n, src:Blob, thumb, filter, text, conf, ocr, ver}
  cur: 0,
  lang: 'fra',
  busy: false,
  fontSize: 18,
  dir: 'auto',
  tab: 'img',
  zoom: 1,
  sel: null,
  showBoxes: true,
};
let seq = 0;
let toastTimer = 0;

function toast(msg, ms = 2600, action) {
  const t = $('#toast');
  t.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'toast-act'; b.textContent = action.label;
    b.onclick = () => { t.hidden = true; action.fn(); };
    t.append(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function ask(title, msg, yes = 'OK') {
  return new Promise(res => {
    $('#askTitle').textContent = title;
    $('#askMsg').textContent = msg;
    $('#askYes').textContent = yes;
    const m = $('#askModal'); m.hidden = false;
    const done = v => { m.hidden = true; $('#askYes').onclick = $('#askNo').onclick = null; res(v); };
    $('#askYes').onclick = () => done(true);
    $('#askNo').onclick = () => done(false);
    $('#askNo').focus();
  });
}

/* ───────── storage (IndexedDB, best effort) ───────── */
let dbp = null;
function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    try {
      const r = indexedDB.open('docscan', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('pages', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    } catch (e) { rej(e); }
  });
  return dbp;
}
async function dbDo(mode, fn) {
  try {
    const db = await openDb();
    return await new Promise((res, rej) => {
      const tx = db.transaction('pages', mode);
      const out = fn(tx.objectStore('pages'));
      tx.oncomplete = () => res(out && out.result);
      tx.onerror = () => rej(tx.error);
    });
  } catch (e) { return null; }
}
const persistPage = p => dbDo('readwrite', s => s.put({ id: p.id, n: p.n, src: p.src, thumb: p.thumb, filter: p.filter, text: p.text, conf: p.conf, ocr: p.ocr, layers: (p.layers || []).map(cleanLayer) }));
const removePersisted = id => dbDo('readwrite', s => s.delete(id));
const clearPersisted = () => dbDo('readwrite', s => s.clear());
const loadPersisted = () => dbDo('readonly', s => s.getAll());
const persistTimers = new Map();
function schedulePersist(p) {
  clearTimeout(persistTimers.get(p.id));
  persistTimers.set(p.id, setTimeout(() => persistPage(p), 500));
}
function flushPersist() {
  for (const [id, t] of persistTimers) {
    clearTimeout(t);
    const p = state.pages.find(x => x.id === id);
    if (p) persistPage(p);
  }
  persistTimers.clear();
}
function saveSettings() {
  try { localStorage.setItem('ds.settings', JSON.stringify({ lang: state.lang, fontSize: state.fontSize, dir: state.dir, cur: state.cur })); } catch (e) { /* ignore */ }
}
function loadSettings() {
  try { Object.assign(state, JSON.parse(localStorage.getItem('ds.settings') || '{}')); } catch (e) { /* ignore */ }
}

/* ───────── images ───────── */
async function blobToCanvas(blob, maxSide = 2200) {
  let bmp;
  try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
  catch (e) {
    bmp = await new Promise((res, rej) => {
      const i = new Image(); const u = URL.createObjectURL(blob);
      i.onload = () => { URL.revokeObjectURL(u); res(i); };
      i.onerror = () => rej(new Error('image'));
      i.src = u;
    });
  }
  const w = bmp.width || bmp.naturalWidth, h = bmp.height || bmp.naturalHeight;
  const k = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  return c;
}

function makeThumb(c) {
  const k = 160 / Math.max(c.width, c.height);
  const t = document.createElement('canvas');
  t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
  t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
  return t.toDataURL('image/jpeg', 0.7);
}

/* Document filter: gray, remove uneven light (shadows), push paper to white. */
function filterCanvas(src, mode) {
  if (mode === 'orig') return src;
  const w = src.width, h = src.height, n = w * h;
  const out = document.createElement('canvas'); out.width = w; out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0);
  const img = ctx.getImageData(0, 0, w, h), d = img.data;
  const g = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (d[j] * 299 + d[j + 1] * 587 + d[j + 2] * 114) / 1000;

  if (mode === 'gray') {
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[g[i] | 0]++;
    let acc = 0, lo = 0, hi = 255;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * 0.01) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > n * 0.02) { hi = v; break; } }
    if (hi - lo < 20) { lo = 0; hi = 255; }
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const v = clamp((g[i] - lo) / (hi - lo), 0, 1) * 255;
      d[j] = d[j + 1] = d[j + 2] = v;
    }
    ctx.putImageData(img, 0, 0);
    return out;
  }

  // paper level per block: mean of the brighter pixels in each block
  const B = Math.max(8, Math.round(Math.max(w, h) / 90));
  const bw = Math.ceil(w / B), bh = Math.ceil(h / B);
  const sum = new Float32Array(bw * bh), cnt = new Float32Array(bw * bh);
  for (let y = 0; y < h; y++) {
    const by = (y / B) | 0;
    for (let x = 0; x < w; x++) { const k = by * bw + ((x / B) | 0); sum[k] += g[y * w + x]; cnt[k]++; }
  }
  const mean = new Float32Array(bw * bh);
  for (let k = 0; k < mean.length; k++) mean[k] = sum[k] / (cnt[k] || 1);
  sum.fill(0); cnt.fill(0);
  for (let y = 0; y < h; y++) {
    const by = (y / B) | 0;
    for (let x = 0; x < w; x++) {
      const k = by * bw + ((x / B) | 0); const v = g[y * w + x];
      if (v >= mean[k]) { sum[k] += v; cnt[k]++; }
    }
  }
  let paper = new Float32Array(bw * bh);
  for (let k = 0; k < paper.length; k++) paper[k] = cnt[k] ? sum[k] / cnt[k] : 255;
  for (let pass = 0; pass < 2; pass++) { // smooth 3x3
    const nx = new Float32Array(paper.length);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      let s = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy >= 0 && yy < bh && xx >= 0 && xx < bw) { s += paper[yy * bw + xx]; c++; }
      }
      nx[y * bw + x] = s / c;
    }
    paper = nx;
  }
  const bwMode = mode === 'bw';
  for (let y = 0; y < h; y++) {
    const fy = clamp((y + 0.5) / B - 0.5, 0, bh - 1), y0 = fy | 0, y1 = Math.min(bh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = clamp((x + 0.5) / B - 0.5, 0, bw - 1), x0 = fx | 0, x1 = Math.min(bw - 1, x0 + 1), tx = fx - x0;
      const p = (paper[y0 * bw + x0] * (1 - tx) + paper[y0 * bw + x1] * tx) * (1 - ty) +
                (paper[y1 * bw + x0] * (1 - tx) + paper[y1 * bw + x1] * tx) * ty;
      let v = clamp(g[y * w + x] / Math.max(p, 40), 0, 1.1) * 255;      // paper ≈ 255
      v = bwMode ? (v < 160 ? 0 : 255) : clamp((v - 95) / (232 - 95), 0, 1) * 255;
      const j = (y * w + x) * 4;
      d[j] = d[j + 1] = d[j + 2] = v;
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

/* small caches so we do not keep every page decoded */
const srcCache = new Map();   // key id@ver -> canvas
const procCache = new Map();  // key id@ver@filter -> canvas
function trimCache(m, max) { while (m.size > max) m.delete(m.keys().next().value); }
function dropCaches(p) {
  for (const k of [...srcCache.keys()]) if (k.startsWith(p.id + '@')) srcCache.delete(k);
  for (const k of [...procCache.keys()]) if (k.startsWith(p.id + '@')) procCache.delete(k);
}
async function getSrcCanvas(p) {
  const k = p.id + '@' + p.ver;
  if (!srcCache.has(k)) { srcCache.set(k, await blobToCanvas(p.src)); trimCache(srcCache, 3); }
  return srcCache.get(k);
}
async function getProcessed(p, f = p.filter) {
  const k = p.id + '@' + p.ver + '@' + f;
  if (!procCache.has(k)) {
    const s = await getSrcCanvas(p);
    await sleep(0);
    procCache.set(k, filterCanvas(s, f)); trimCache(procCache, 3);
  }
  return procCache.get(k);
}

/* ───────── pages ───────── */
const cur = () => state.pages[state.cur];

async function addFiles(files) {
  files = [...files].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|bmp)$/i.test(f.name));
  if (!files.length) { toast('Choose an image (JPG or PNG)'); return; }
  showProgress('Preparing images…', '', 0.1);
  try {
    let i = 0;
    for (const f of files) {
      i++;
      setProgress(`Preparing image ${i} of ${files.length}`, '', i / files.length);
      const c = await blobToCanvas(f);
      const blob = await canvasToBlob(c);
      const p = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), n: ++seq, src: blob, thumb: makeThumb(c), filter: 'orig', layers: [], text: '', conf: null, ocr: 'idle', ver: 0 };
      state.pages.push(p);
      persistPage(p);
      await sleep(0);
    }
    state.cur = state.pages.length - 1;
    state.tab = 'img';
  } catch (e) {
    console.error(e);
    toast('Could not open this image. Try another one.');
  } finally { hideProgress(); }
  renderAll();
}

function deletePage(i = state.cur) {
  const p = state.pages[i]; if (!p) return;
  flushEditor();
  dropCaches(p); removePersisted(p.id);
  state.sel = null;
  state.pages.splice(i, 1);
  if (i < state.cur) state.cur--;
  state.cur = clamp(state.cur, 0, Math.max(0, state.pages.length - 1));
  renderAll();
  toast('Page deleted', 6000, { label: 'Undo', fn: () => {
    state.pages.splice(Math.min(i, state.pages.length), 0, p);
    persistPage(p);
    state.cur = state.pages.indexOf(p);
    renderAll();
  } });
}

async function newDoc() {
  if (!state.pages.length) return;
  if (!(await ask('Start a new document?', 'All current pages and texts will be deleted.', 'Delete and start over'))) return;
  srcCache.clear(); procCache.clear();
  state.pages = []; state.cur = 0; state.sel = null; await clearPersisted();
  renderAll();
}

async function rotate(dir) {
  const p = cur(); if (!p) return;
  const c = await getSrcCanvas(p);
  const r = document.createElement('canvas'); r.width = c.height; r.height = c.width;
  const ctx = r.getContext('2d');
  ctx.translate(r.width / 2, r.height / 2); ctx.rotate(dir * Math.PI / 2); ctx.drawImage(c, -c.width / 2, -c.height / 2);
  await replaceSource(p, r);
}
async function replaceSource(p, canvas) {
  p.src = await canvasToBlob(canvas);
  p.thumb = makeThumb(canvas);
  dropCaches(p); p.ver++;
  if ((p.layers || []).length) { p.layers = []; toast('The picture changed. Tap “Read text” again to detect the lines.', 4200); }
  state.sel = null;
  persistPage(p);
  renderStrip(); renderImage();
}

/* ───────── rendering ───────── */
function renderAll() {
  const has = state.pages.length > 0;
  $('#empty').hidden = has; $('#work').hidden = !has;
  document.body.dataset.empty = has ? '0' : '1';
  document.body.dataset.tab = state.tab;
  renderStrip();
  if (has) { renderImage(); renderText(); }
  renderTabs();
  saveSettings();
}

function renderTabs() {
  document.body.dataset.tab = state.tab;
  $('#tabImg').setAttribute('aria-selected', state.tab === 'img');
  $('#tabTxt').setAttribute('aria-selected', state.tab === 'txt');
}

function renderStrip() {
  const el = $('#strip'); el.textContent = '';
  state.pages.forEach((p, i) => {
    const w = document.createElement('div'); w.className = 'thumbw';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'thumb'; b.style.backgroundImage = `url("${p.thumb}")`;
    b.setAttribute('aria-label', 'Page ' + (i + 1));
    if (i === state.cur) b.setAttribute('aria-current', 'true');
    const n = document.createElement('span'); n.className = 'n'; n.textContent = i + 1; b.append(n);
    if (p.ocr === 'done') { const ok = document.createElement('span'); ok.className = 'ok'; ok.title = 'Text read'; b.append(ok); }
    b.onclick = () => selectPage(i);
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'tx'; x.title = 'Delete page ' + (i + 1); x.setAttribute('aria-label', 'Delete page ' + (i + 1));
    x.innerHTML = '<svg width="14" height="14"><use href="#i-close"/></svg>';
    x.onclick = e => { e.stopPropagation(); deletePage(i); };
    w.append(b, x); el.append(w);
  });
  const add = document.createElement('button');
  add.type = 'button'; add.className = 'thumb'; add.setAttribute('aria-label', 'Add page');
  add.style.display = 'grid'; add.style.placeItems = 'center'; add.style.color = 'var(--accent)'; add.style.borderStyle = 'dashed';
  add.innerHTML = '<svg width="26" height="26"><use href="#i-plus"/></svg>';
  add.onclick = () => $('#inGal').click();
  const addw = document.createElement('div'); addw.className = 'thumbw'; addw.append(add); el.append(addw);
  $('#btnOcrAll').hidden = state.pages.length < 2;
}

function selectPage(i) {
  flushEditor();
  state.sel = null;
  state.cur = i; renderStrip(); renderImage(); renderText(); saveSettings();
}

/* ───────── in-place editing: text layers drawn on the picture ───────── */
const FONTS = {
  sans: 'Arial, "Cairo", Helvetica, sans-serif',
  serif: 'Georgia, "Times New Roman", "Cairo", serif',
  mono: '"Courier New", "Cairo", monospace',
};
const mctx = document.createElement('canvas').getContext('2d');
const view = { W: 0, H: 0 };
let lidSeq = 0;
const newLid = () => 'L' + Date.now().toString(36) + (++lidSeq);
const lum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
const cleanLayer = l => Object.fromEntries(Object.entries(l).filter(([k]) => k[0] !== '_'));
const isChanged = l => l.kind === 'new' || l.text !== l.orig || l.del || l.ox || l.oy || l.size !== null ||
  l.bold !== l.bold0 || l.font !== l.font0 || l.color !== null;
const selLayer = () => { const p = cur(); return p && p.layers ? p.layers.find(l => l.id === state.sel) : null; };
const rgbCss = c => `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`;
const hex2 = v => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0');
const rgbHex = c => '#' + hex2(c[0]) + hex2(c[1]) + hex2(c[2]);

function layersFromBlocks(blocks) {
  const out = [];
  for (const b of blocks || []) for (const para of b.paragraphs || []) for (const ln of para.lines || []) {
    const t = (ln.text || '').replace(/\s+/g, ' ').trim();
    const bb = ln.bbox;
    if (!t || !bb || bb.x1 - bb.x0 < 4 || bb.y1 - bb.y0 < 4) continue;
    const words = ln.words || [];
    const bold = words.length > 0 && words.filter(w => w.is_bold).length > words.length / 2;
    const font = words.length > 0 && words.filter(w => w.is_serif).length > words.length / 2 ? 'serif' : 'sans';
    out.push({ id: newLid(), kind: 'ocr', text: t, orig: t, x: bb.x0, y: bb.y0, w: bb.x1 - bb.x0, h: bb.y1 - bb.y0,
      ox: 0, oy: 0, size: null, bold, bold0: bold, font, font0: font, color: null, del: false, anchor: hasArabic(t) ? 'right' : 'left' });
  }
  return out;
}

/* OCR boxes are loose (and can swallow a coloured banner): shrink each one to the real ink. */
function tightenLayer(sctx, l, IW, IH) {
  const x = clamp(Math.floor(l.x), 0, IW - 1), y = clamp(Math.floor(l.y), 0, IH - 1);
  const w = Math.min(IW - x, Math.ceil(l.w)), h = Math.min(IH - y, Math.ceil(l.h));
  if (w < 6 || h < 6) return;
  const d = sctx.getImageData(x, y, w, h).data;
  // background = the most common colour in the box (a banner beats the paper next to it)
  const cnt = new Int32Array(4096), sr = new Float64Array(4096), sg = new Float64Array(4096), sb = new Float64Array(4096);
  for (let i = 0; i < w * h; i++) {
    const q = ((d[i * 4] >> 4) << 8) | ((d[i * 4 + 1] >> 4) << 4) | (d[i * 4 + 2] >> 4);
    cnt[q]++; sr[q] += d[i * 4]; sg[q] += d[i * 4 + 1]; sb[q] += d[i * 4 + 2];
  }
  let best = 0;
  for (let q = 1; q < 4096; q++) if (cnt[q] > cnt[best]) best = q;
  const bg = [sr[best] / cnt[best], sg[best] / cnt[best], sb[best] / cnt[best]];
  const isInk = i => Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 110;
  // rows that are ink from edge to edge are another surface (e.g. the edge of a banner), not letters
  const wide = w > 3 * h, rowOk = new Uint8Array(h);
  for (let yy = 0; yy < h; yy++) {
    let c = 0;
    for (let xx = 0; xx < w; xx++) if (isInk((yy * w + xx) * 4)) c++;
    rowOk[yy] = c > 0 && !(wide && c > w * 0.7) ? 1 : 0;
  }
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let yy = 0; yy < h; yy++) {
    if (!rowOk[yy]) continue;
    for (let xx = 0; xx < w; xx++) {
      if (isInk((yy * w + xx) * 4)) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy; }
    }
  }
  if (x1 < 0 || (x1 - x0 + 1) < 4 || (y1 - y0 + 1) < 6) return;
  l.x = x + Math.max(0, x0 - 1); l.y = y + Math.max(0, y0 - 1);
  l.w = Math.min(w, x1 - x0 + 3); l.h = Math.min(h, y1 - y0 + 3);
}

/* How tall the letters of a text are, in em (capitals, x-height letters, descenders). */
function glyphSpan(t) {
  const asc = /[A-Zbdfhklt0-9]/.test(t), desc = /[gjpqy]/.test(t);
  return { top: asc ? 0.72 : (/[a-z]/.test(t) ? 0.53 : 0.72), bot: desc ? 0.21 : 0, desc };
}

function layerSize(l) {
  if (l.size) return l.size;
  if (l._auto) return l._auto;
  const o = l.orig || l.text, g = glyphSpan(o);
  let s = clamp(l.h / (g.top + g.bot), 8, 2000);
  if (o.length >= 5) {
    mctx.font = `${l.bold0 ? '700 ' : ''}${s}px ${FONTS[l.font0 || 'sans']}`;
    const mw = mctx.measureText(o).width;
    if (mw > 0) { const f = s * l.w / mw; if (f > s * 0.75 && f < s * 1.3) s = f; }
  }
  return (l._auto = s);
}

function baselineOf(l, size) {
  if (l.kind === 'new') return l.y + l.h * 0.8 + l.oy;
  return l.y + l.h - (glyphSpan(l.orig).desc ? 0.21 * size : 0) + l.oy;
}

function boxOf(l) {
  const size = layerSize(l);
  mctx.font = `${l.bold ? '700 ' : ''}${size}px ${FONTS[l.font]}`;
  const tw = mctx.measureText(l.text || ' ').width;
  const rtl = hasArabic(l.text);
  const right = l.anchor ? l.anchor === 'right' : rtl;
  const w = Math.max(l.kind === 'new' ? 0 : l.w, tw + 4);
  const h = Math.max(l.h, size * 1.12);
  const x = (right ? l.x + l.w - w : l.x) + l.ox;
  return { x, y: l.y + (l.h - h) / 2 + l.oy, w, h, size, rtl, right };
}

/* Paint the area of a line with the colours around it (fades between the 4 edges). */
function eraseRegion(sctx, octx, X, Y, W, H, IW, IH) {
  X = Math.max(0, Math.floor(X)); Y = Math.max(0, Math.floor(Y));
  W = Math.min(IW - X, Math.ceil(W)); H = Math.min(IH - Y, Math.ceil(H));
  if (W < 2 || H < 2) return [255, 255, 255];
  const t = 3;
  const strip = (sx, sy, sw, sh) => sctx.getImageData(sx, sy, sw, sh).data;
  const means = (d, n, byRow, sw) => {
    const out = new Float32Array(n * 3), len = d.length / 4;
    const per = len / n;
    for (let i = 0; i < len; i++) {
      const idx = byRow ? Math.floor(i / sw) : i % sw;
      out[idx * 3] += d[i * 4]; out[idx * 3 + 1] += d[i * 4 + 1]; out[idx * 3 + 2] += d[i * 4 + 2];
    }
    for (let i = 0; i < out.length; i++) out[i] /= per;
    // light smoothing so JPEG noise does not draw lines
    const sm = new Float32Array(out.length);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) {
      let s = 0, k = 0;
      for (let j = -3; j <= 3; j++) { const q = i + j; if (q >= 0 && q < n) { s += out[q * 3 + c]; k++; } }
      sm[i * 3 + c] = s / k;
    }
    return sm;
  };
  let L = X - t >= 0 ? means(strip(X - t, Y, t, H), H, true, t) : null;
  let R = X + W + t <= IW ? means(strip(X + W, Y, t, H), H, true, t) : null;
  let T = Y - t >= 0 ? means(strip(X, Y - t, W, t), W, false, W) : null;
  let B = Y + H + t <= IH ? means(strip(X, Y + H, W, t), W, false, W) : null;
  if (!L) L = R; if (!R) R = L; if (!T) T = B; if (!B) B = T;
  const hOk = !!L, vOk = !!T;
  const avg = [0, 0, 0]; let na = 0;
  for (const a of [L, R, T, B]) if (a) { for (let i = 0; i < a.length; i += 3) { avg[0] += a[i]; avg[1] += a[i + 1]; avg[2] += a[i + 2]; na++; } }
  if (!na) return [255, 255, 255];
  avg[0] /= na; avg[1] /= na; avg[2] /= na;
  const light = lum(avg[0], avg[1], avg[2]) > 128;
  const img = octx.createImageData(W, H), d = img.data;
  for (let y = 0; y < H; y++) {
    const ty = (y + 0.5) / H;
    for (let x = 0; x < W; x++) {
      const tx = (x + 0.5) / W;
      let h0 = 0, h1 = 0, h2 = 0, v0 = 0, v1 = 0, v2 = 0;
      if (hOk) {
        h0 = L[y * 3] * (1 - tx) + R[y * 3] * tx; h1 = L[y * 3 + 1] * (1 - tx) + R[y * 3 + 1] * tx; h2 = L[y * 3 + 2] * (1 - tx) + R[y * 3 + 2] * tx;
      }
      if (vOk) {
        v0 = T[x * 3] * (1 - ty) + B[x * 3] * ty; v1 = T[x * 3 + 1] * (1 - ty) + B[x * 3 + 1] * ty; v2 = T[x * 3 + 2] * (1 - ty) + B[x * 3 + 2] * ty;
      }
      let r, g, b;
      if (!hOk) { r = v0; g = v1; b = v2; }
      else if (!vOk) { r = h0; g = h1; b = h2; }
      else {
        const lh = lum(h0, h1, h2), lv = lum(v0, v1, v2);
        if (Math.abs(lh - lv) < 14) { r = (h0 + v0) / 2; g = (h1 + v1) / 2; b = (h2 + v2) / 2; }
        else if ((lh >= lv) === light) { r = h0; g = h1; b = h2; } else { r = v0; g = v1; b = v2; }
      }
      const j = (y * W + x) * 4;
      d[j] = r; d[j + 1] = g; d[j + 2] = b; d[j + 3] = 255;
    }
  }
  octx.putImageData(img, X, Y);
  return avg;
}

/* Colour of the letters: mean of the pixels that differ most from the background. */
function inkOf(sctx, l, bg, IW, IH) {
  const x = clamp(Math.floor(l.x), 0, IW - 1), y = clamp(Math.floor(l.y), 0, IH - 1);
  const w = Math.max(1, Math.min(IW - x, Math.ceil(l.w))), h = Math.max(1, Math.min(IH - y, Math.ceil(l.h)));
  const d = sctx.getImageData(x, y, w, h).data, n = w * h, bl = lum(bg[0], bg[1], bg[2]);
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[Math.min(255, Math.abs(lum(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]) - bl) | 0)]++;
  let acc = 0, th = 255;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.08) { th = v; break; } }
  if (th < 40) return bl > 128 ? [20, 20, 20] : [240, 240, 240];
  const s = [0, 0, 0]; let c = 0;
  for (let i = 0; i < n; i++) {
    const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
    if (Math.abs(lum(r, g, b) - bl) >= th) { s[0] += r; s[1] += g; s[2] += b; c++; }
  }
  return c ? [s[0] / c, s[1] / c, s[2] / c] : [20, 20, 20];
}

function drawLayerText(ctx, l, ink) {
  const b = boxOf(l);
  ctx.font = `${l.bold ? '700 ' : ''}${b.size}px ${FONTS[l.font]}`;
  ctx.textBaseline = 'alphabetic';
  ctx.direction = b.rtl ? 'rtl' : 'ltr';
  ctx.textAlign = b.right ? 'right' : 'left';
  ctx.fillStyle = l.color || rgbCss(ink);
  const m = ctx.measureText(l.text);
  const ox = b.right ? b.x + b.w - 2 : b.x + (m.actualBoundingBoxLeft || 0);   // line the first letter up with the old one
  ctx.fillText(l.text, ox, baselineOf(l, b.size));
}

/* The picture with every edit applied (full resolution). Used by the preview and by exports. */
async function renderResult(p) {
  const base = await getProcessed(p);
  const act = (p.layers || []).filter(isChanged);
  if (!act.length) return base;
  const W = base.width, H = base.height;
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const ctx = out.getContext('2d');
  ctx.drawImage(base, 0, 0);
  const sctx = base.getContext('2d', { willReadFrequently: true });
  const key = p.id + '@' + p.ver + '@' + p.filter;
  for (const l of act) {
    if (l.kind !== 'ocr') continue;
    const pad = Math.max(2, Math.round(l.h * 0.14));
    l._bg = eraseRegion(sctx, ctx, l.x - pad, l.y - pad, l.w + 2 * pad, l.h + 2 * pad, W, H);
    if (l._inkKey !== key) { l._ink = inkOf(sctx, l, l._bg, W, H); l._inkKey = key; }
  }
  ctx.save();
  for (const l of act) {
    if (l.del || !l.text) continue;
    drawLayerText(ctx, l, l.kind === 'new' ? [17, 17, 17] : (l._ink || [20, 20, 20]));
  }
  ctx.restore();
  return out;
}

/* ───────── preview + overlay ───────── */
let renderToken = 0, rafId = 0;
const imgScale = () => $('#preview').getBoundingClientRect().width / (view.W || 1);

async function drawPreview() {
  const p = cur(); if (!p) return;
  const r = await renderResult(p);
  const cv = $('#preview');
  if (cv.width !== r.width || cv.height !== r.height) { cv.width = r.width; cv.height = r.height; }
  cv.getContext('2d').drawImage(r, 0, 0);
  view.W = r.width; view.H = r.height;
}
function scheduleRender() {
  if (rafId) return;
  rafId = requestAnimationFrame(async () => { rafId = 0; await drawPreview(); });
}

async function renderImage() {
  const p = cur(); if (!p) return;
  const token = ++renderToken;
  $$('#filters button').forEach(b => b.setAttribute('aria-pressed', b.dataset.f === p.filter));
  await drawPreview();
  if (token !== renderToken) return;
  $('#wrap').style.width = state.zoom * 100 + '%';
  $('#zoomLbl').textContent = Math.round(state.zoom * 100) + '%';
  $('#hint').textContent = (p.layers && p.layers.length)
    ? 'Tap any line on the picture to edit it. Green boxes are the lines you changed.'
    : 'Tap “Read text” to detect the lines on the picture, then edit or translate them.';
  renderOverlay();
}

function geom(el, b) {
  el.style.left = b.x / view.W * 100 + '%'; el.style.top = b.y / view.H * 100 + '%';
  el.style.width = b.w / view.W * 100 + '%'; el.style.height = b.h / view.H * 100 + '%';
}

function renderOverlay() {
  const p = cur(), ov = $('#overlay');
  ov.textContent = '';
  if (!p || !view.W) { syncFmt(); return; }
  for (const l of p.layers || []) {
    const sel = state.sel === l.id;
    if (!state.showBoxes && !sel) continue;
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'lbox' + (sel ? ' sel' : '') + (l.del ? ' del' : '') + (isChanged(l) && !l.del ? ' chg' : '');
    el.dataset.id = l.id; el.setAttribute('aria-label', l.text);
    geom(el, boxOf(l));
    el.onclick = e => { e.stopPropagation(); selectLayer(l.id); };
    ov.append(el);
  }
  const l = selLayer();
  if (l && !l.del) placeInline(l);
  syncFmt();
}

function placeInline(l) {
  const ov = $('#overlay');
  $$('.inline, .mv', ov).forEach(e => e.remove());
  const b = boxOf(l), sc = imgScale(), px = b.size * sc, k = px / 16;
  const inp = document.createElement('input');
  inp.type = 'text'; inp.className = 'inline'; inp.value = l.text; inp.dir = 'auto';
  inp.setAttribute('aria-label', 'Edit this line');
  inp.style.cssText = `left:${b.x * sc}px;top:${b.y * sc}px;width:${b.w * sc / k}px;height:${b.h * sc / k}px;` +
    `font:${l.bold ? '700 ' : ''}16px ${FONTS[l.font]};transform:scale(${k});` +
    `background:${l._bg ? rgbCss(l._bg) : '#fff'};color:${l.color || (l._ink ? rgbCss(l._ink) : '#111')};` +
    `text-align:${b.right ? 'right' : 'left'};`;
  inp.addEventListener('input', () => {
    l.text = inp.value;
    const nb = boxOf(l);
    inp.style.width = nb.w * imgScale() / k + 'px';
    const el = $(`.lbox[data-id="${l.id}"]`, ov); if (el) geom(el, nb);
    scheduleRender(); schedulePersist(cur());
  });
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
  ov.append(inp);
  const mv = document.createElement('button');
  mv.type = 'button'; mv.className = 'mv'; mv.title = 'Drag to move the line'; mv.setAttribute('aria-label', 'Move the line'); mv.textContent = '✥';
  mv.style.left = Math.max(0, b.x * sc - 2) + 'px'; mv.style.top = Math.max(0, b.y * sc - 30) + 'px';
  mv.addEventListener('pointerdown', e => startMove(e, l, mv, inp));
  ov.append(mv);
  return inp;
}

function startMove(e, l, handle, inp) {
  e.preventDefault(); e.stopPropagation();
  handle.setPointerCapture(e.pointerId);
  const sc = imgScale(), sx = e.clientX, sy = e.clientY, ox = l.ox, oy = l.oy;
  const move = ev => {
    l.ox = ox + (ev.clientX - sx) / sc; l.oy = oy + (ev.clientY - sy) / sc;
    const b = boxOf(l);
    const el = $(`.lbox[data-id="${l.id}"]`); if (el) geom(el, b);
    inp.style.left = b.x * sc + 'px'; inp.style.top = b.y * sc + 'px';
    handle.style.left = Math.max(0, b.x * sc - 2) + 'px'; handle.style.top = Math.max(0, b.y * sc - 30) + 'px';
    scheduleRender();
  };
  const up = () => {
    handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
    schedulePersist(cur()); renderOverlay();
  };
  handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
}

function setZoom(z) {
  state.zoom = clamp(z, 1, 4);
  $('#wrap').style.width = state.zoom * 100 + '%';
  $('#zoomLbl').textContent = Math.round(state.zoom * 100) + '%';
  renderOverlay();
}

function selectLayer(id, focus = true) {
  state.sel = id;
  if (state.zoom < 2) { state.zoom = 2; $('#wrap').style.width = '200%'; $('#zoomLbl').textContent = '200%'; }
  renderOverlay();
  const l = selLayer(); if (!l) return;
  const stage = $('#stage'), wrap = $('#wrap'), b = boxOf(l), sc = imgScale();
  stage.scrollTo({ left: wrap.offsetLeft + (b.x + b.w / 2) * sc - stage.clientWidth / 2, top: wrap.offsetTop + (b.y + b.h / 2) * sc - stage.clientHeight / 3 });
  const inp = $('.inline', $('#overlay'));
  if (inp && focus) inp.focus({ preventScroll: true });
}
function deselect() { if (state.sel) { state.sel = null; renderOverlay(); } }

function syncFmt() {
  const l = selLayer(), bar = $('#fmtbar');
  bar.hidden = !l;
  if (!l) return;
  $('#fmBold').setAttribute('aria-pressed', !!l.bold);
  $('#fmFont').value = l.font;
  $('#fmColor').value = l.color || (l._ink ? rgbHex(l._ink) : '#111111');
  $('#fmDel').title = l.kind === 'new' ? 'Delete this text' : (l.del ? 'Bring the line back' : 'Erase this line from the picture');
  $('#fmDel').setAttribute('aria-label', $('#fmDel').title);
  $('#fmRevert').hidden = l.kind === 'new';
}
function editSel(fn) {
  const l = selLayer(); if (!l) return;
  fn(l); schedulePersist(cur()); scheduleRender(); renderOverlay();
}
function revertLayer(l) {
  l.text = l.orig; l.ox = 0; l.oy = 0; l.size = null; l.bold = l.bold0; l.font = l.font0; l.color = null; l.del = false;
}

function addText() {
  const p = cur(); if (!p) return;
  const stage = $('#stage'), wrap = $('#wrap'), sc = imgScale() || 1;
  const size = Math.round(Math.max(24, view.W * 0.035));
  const text = 'New text';
  mctx.font = `${size}px ${FONTS.sans}`;
  const w = mctx.measureText(text).width + 4;
  const cx = (stage.scrollLeft + stage.clientWidth / 2 - wrap.offsetLeft) / sc;
  const cy = (stage.scrollTop + stage.clientHeight / 2 - wrap.offsetTop) / sc;
  const l = { id: newLid(), kind: 'new', text, orig: '', x: clamp(cx - w / 2, 0, view.W - w), y: clamp(cy - size * 0.6, 0, view.H - size * 1.2),
    w, h: size * 1.2, ox: 0, oy: 0, size, bold: false, bold0: false, font: 'sans', font0: 'sans', color: null, del: false };
  p.layers = p.layers || []; p.layers.push(l);
  schedulePersist(p);
  scheduleRender();
  selectLayer(l.id);
  const inp = $('.inline', $('#overlay')); if (inp) inp.select();
}

/* ───────── translation to English (runs in the browser, nothing is uploaded) ───────── */
const TR_MODELS = { ara: 'Xenova/opus-mt-ar-en', fra: 'Xenova/opus-mt-fr-en' };
const TR_NAMES = { ara: 'Arabic', fra: 'French' };
const tr = { lang: '', pipe: null, T: null, files: {} };

async function getTranslator(lang) {
  if (tr.pipe && tr.lang === lang) return tr.pipe;
  if (!tr.T) tr.T = await import('https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2');
  const T = tr.T;
  T.env.allowLocalModels = false; T.env.useBrowserCache = true;
  T.env.backends.onnx.wasm.numThreads = 1;
  tr.files = {};
  tr.pipe = await T.pipeline('translation', TR_MODELS[lang], {
    progress_callback: m => {
      if (m.status === 'progress' && m.total) {
        tr.files[m.file] = { loaded: m.loaded, total: m.total };
        let L = 0, Tt = 0;
        for (const f of Object.values(tr.files)) { L += f.loaded; Tt += f.total; }
        setProgress('Downloading the ' + TR_NAMES[lang] + ' to English model…', (L / 1048576).toFixed(0) + ' of ' + (Tt / 1048576).toFixed(0) + ' MB', Tt ? L / Tt * 0.5 : 0);
      } else if (m.status === 'ready') setProgress('Starting the translator…', '', 0.5);
    },
  });
  tr.lang = lang;
  return tr.pipe;
}

function shouldTranslate(lang, t) {
  if (/@|https?:|www\./i.test(t)) return false;
  if (lang === 'ara') return hasArabic(t);
  return /[A-Za-zÀ-ÿ]{3,}/.test(t) && !/^[\d\s+().\-\/]+$/.test(t);
}

async function translateCurrent() {
  const p = cur(); if (!p || state.busy) return;
  const lang = state.lang;
  if (lang === 'eng') { toast('The text language is English already. Pick Arabic or French in “Text language” first.', 4500); return; }
  const items = (p.layers || []).filter(l => l.kind === 'ocr' && !l.del && l.text.trim() && shouldTranslate(lang, l.text));
  if (!items.length) { toast('No lines to translate. Tap “Read text” first (with the right text language).', 4500); return; }
  let first = true;
  try { first = !localStorage.getItem('ds.tr.' + lang); } catch (e) { /* ignore */ }
  if (first && !(await ask('Download the translator?', 'First time only: the ' + TR_NAMES[lang] + ' to English model (about 100 MB) is downloaded and saved in your browser. After that it works without internet and nothing you scan leaves your phone.', 'Download and translate'))) return;
  state.busy = true; setBusy(true);
  showProgress('Preparing the translator…', '', 0.02);
  try {
    const pipe = await getTranslator(lang);
    try { localStorage.setItem('ds.tr.' + lang, '1'); } catch (e) { /* ignore */ }
    let done = 0;
    for (const l of items) {
      setProgress('Translating…', (done + 1) + ' of ' + items.length, 0.5 + 0.5 * done / items.length);
      await sleep(0);
      const out = await pipe(l.text, { num_beams: 1, max_new_tokens: 200 });
      const t = ((out && out[0] && out[0].translation_text) || '').trim();
      if (t) {
        l.text = t; l.size = null; l._auto = 0;
        const size = layerSize(l);               // keep the translation inside the old line's width
        mctx.font = `${l.bold ? '700 ' : ''}${size}px ${FONTS[l.font]}`;
        const tw = mctx.measureText(t).width;
        if (tw > l.w * 1.08) l.size = Math.max(size * 0.55, size * l.w * 1.08 / tw);
      }
      done++;
    }
    p.text = textFromLayers(p);
    persistPage(p);
    state.sel = null;
    renderText(); renderImage();
    toast('Translated ' + done + (done === 1 ? ' line' : ' lines') + '. Tap any line to fix a translation.', 5000);
  } catch (e) {
    console.error(e);
    tr.pipe = null;
    toast('Translation failed: ' + (e && e.message ? e.message : e) + '. It needs an internet connection the first time, and does not work inside the claude.ai preview.', 8000);
  } finally {
    state.busy = false; setBusy(false); hideProgress();
  }
}

async function resetEdits() {
  const p = cur(); if (!p || !(p.layers || []).some(isChanged)) { toast('Nothing to reset'); return; }
  if (!(await ask('Reset the picture?', 'All edits you made on this picture will be removed.', 'Reset'))) return;
  p.layers = p.layers.filter(l => l.kind !== 'new');
  p.layers.forEach(revertLayer);
  state.sel = null; schedulePersist(p); renderImage();
}

function textFromLayers(p) {
  const ls = (p.layers || []).filter(l => !l.del && l.text.trim()).sort((a, b) => (a.y + a.oy) - (b.y + b.oy) || a.x - b.x);
  let out = '', prev = null;
  for (const l of ls) {
    if (prev) out += ((l.y + l.oy) - (prev.y + prev.oy + prev.h) > prev.h * 0.9) ? '\n\n' : '\n';
    out += l.text; prev = l;
  }
  return out;
}


function renderText() {
  const p = cur(); if (!p) return;
  const ed = $('#editor');
  ed.value = p.text;
  ed.style.fontSize = state.fontSize + 'px';
  ed.dir = state.dir;
  $('#btnDir').textContent = '⇄ ' + ({ auto: 'Auto', rtl: 'Right to left', ltr: 'Left to right' })[state.dir];
  $('#ocrLabel').textContent = $('#ocrLabel2').textContent = p.ocr === 'done' ? 'Read again' : 'Read text';
  updateStats();
}

function updateStats() {
  const p = cur(); if (!p) return;
  const words = (p.text.match(/\S+/g) || []).length;
  $('#stWords').textContent = words + (words === 1 ? ' word' : ' words');
  $('#stConf').textContent = p.conf != null ? 'Reading accuracy about ' + p.conf + '%' : '';
}

function flushEditor() {
  const p = cur(); if (!p) return;
  const v = $('#editor').value;
  if (v !== p.text) { p.text = v; schedulePersist(p); }
}

/* ───────── editor tools ───────── */
function setEditorText(text) {
  const ed = $('#editor'); ed.focus(); ed.select();
  let ok = false;
  try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
  if (!ok || ed.value !== text) ed.value = text;
  ed.dispatchEvent(new Event('input', { bubbles: true }));
}

function joinLines(t) {
  return t.replace(/\r/g, '').split(/\n{2,}/).map(par => par.split('\n').map(s => s.trim()).filter(Boolean).join(' ')).filter(Boolean).join('\n\n');
}

function findNext() {
  const q = $('#findIn').value, ed = $('#editor');
  if (!q) { $('#findCount').textContent = ''; return; }
  const text = ed.value.toLowerCase(), needle = q.toLowerCase();
  const total = text.split(needle).length - 1;
  let i = text.indexOf(needle, ed.selectionEnd);
  if (i < 0) i = text.indexOf(needle);
  $('#findCount').textContent = total ? total + (total === 1 ? ' match' : ' matches') : 'No match';
  if (i >= 0) { ed.focus(); ed.setSelectionRange(i, i + q.length); }
}
function replaceAll() {
  const q = $('#findIn').value, r = $('#repIn').value, ed = $('#editor');
  if (!q) return;
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const n = (ed.value.match(re) || []).length;
  if (!n) { $('#findCount').textContent = 'No match'; return; }
  setEditorText(ed.value.replace(re, () => r));
  $('#findCount').textContent = 'Replaced ' + n;
}

async function copyText() {
  const t = $('#editor').value;
  if (!t) { toast('There is no text to copy'); return; }
  try { await navigator.clipboard.writeText(t); toast('Text copied'); }
  catch (e) {
    const ed = $('#editor'); ed.focus(); ed.select();
    try { document.execCommand('copy'); toast('Text copied'); } catch (e2) { toast('Could not copy. Select the text and copy it by hand.'); }
  }
}

/* ───────── progress ───────── */
function showProgress(label, sub = '', v = 0) { $('#progress').hidden = false; setProgress(label, sub, v); }
function setProgress(label, sub = '', v = 0) {
  $('#prLabel').textContent = label; $('#prSub').textContent = sub;
  $('#prBar').style.width = Math.round(clamp(v, 0, 1) * 100) + '%';
}
function hideProgress() { $('#progress').hidden = true; }

/* ───────── OCR ───────── */
let worker = null, workerLang = '', ocrCtx = { i: 0, n: 1, label: '' };
async function getWorker(lang) {
  if (worker && workerLang === lang) return worker;
  if (worker) { try { await worker.terminate(); } catch (e) { /* ignore */ } worker = null; }
  const base = new URL('vendor/tess/', document.baseURI).href;
  // The language files are stored as *.traineddata.wasm (the host only serves some extensions);
  // this tiny wrapper redirects Tesseract's request for *.traineddata.gz to that name.
  const wrapper = 'const f=self.fetch.bind(self);self.fetch=(u,o)=>f(String(u).replace(/\\.traineddata\\.gz$/,".traineddata.wasm"),o);' +
    'importScripts(' + JSON.stringify(base + 'worker.min.js') + ');';
  const w = await Tesseract.createWorker(lang, 1, {
    workerPath: URL.createObjectURL(new Blob([wrapper], { type: 'application/javascript' })),
    workerBlobURL: false,
    corePath: base + 'core',
    langPath: base + 'lang',
    logger: m => {
      if (m.status === 'recognizing text') {
        setProgress(ocrCtx.label, Math.round(m.progress * 100) + '%', (ocrCtx.i + m.progress) / ocrCtx.n);
      } else if (/core/.test(m.status)) setProgress('Loading the reading engine…', '', 0.05);
      else if (/language|traineddata/.test(m.status)) setProgress('Loading the language…', '', 0.05 + 0.1 * (m.progress || 0));
    },
  });
  try { await w.setParameters({ preserve_interword_spaces: '1' }); } catch (e) { /* optional */ }
  worker = w; workerLang = lang;
  return w;
}

function cleanOcr(t) {
  return (t || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function runOcr(indices) {
  if (state.busy || !indices.length) return;
  flushEditor();
  const targets = indices.map(i => state.pages[i]);
  if (targets.some(p => p.ocr === 'done' && p.text.trim())) {
    const ok = await ask('Read the text again?', 'The current text (with your edits) will be replaced.', 'Read again');
    if (!ok) return;
  }
  state.busy = true; setBusy(true);
  showProgress('Loading the reading engine…', 'The first time takes a moment', 0.02);
  try {
    const w = await getWorker(state.lang);
    ocrCtx.n = targets.length;
    for (let k = 0; k < targets.length; k++) {
      const p = targets[k];
      ocrCtx.i = k;
      ocrCtx.label = targets.length > 1 ? `Reading page ${state.pages.indexOf(p) + 1} (${k + 1}/${targets.length})` : 'Reading the text…';
      setProgress(ocrCtx.label, '', k / targets.length);
      const c = await getProcessed(p, 'doc');   // same size as the picture, cleaner for reading
      const { data } = await w.recognize(c, {}, { text: true, blocks: true });
      p.text = cleanOcr(data.text); p.conf = Math.round(data.confidence); p.ocr = 'done';
      p.layers = layersFromBlocks(data.blocks);
      const sc0 = await getSrcCanvas(p), sx0 = sc0.getContext('2d', { willReadFrequently: true });
      p.layers.forEach(l => tightenLayer(sx0, l, sc0.width, sc0.height));
      persistPage(p);
      if (p === cur()) { state.sel = null; renderText(); renderImage(); }
    }
    renderStrip();
    if (targets.length === 1 && !targets[0].text) toast('No text found. Try another filter or language.', 4200);
    else { toast('Text read. Tap any line on the picture to edit it.', 4000); setTab('img'); }
  } catch (e) {
    console.error(e);
    try { if (worker) await worker.terminate(); } catch (e2) { /* ignore */ }
    worker = null;
    toast('Reading failed: ' + (e && e.message ? e.message : e), 6000);
  } finally {
    state.busy = false; setBusy(false); hideProgress();
  }
}
function setBusy(b) { $$('#btnOcr, #btnOcr2, #btnOcrAll, #btnExport, #btnTranslate').forEach(x => x.disabled = b); }

function setTab(t) { state.tab = t; renderTabs(); saveSettings(); }

/* ───────── crop ───────── */
const crop = { c: null, s: 1, rect: null, drag: null };
async function openCrop() {
  const p = cur(); if (!p) return;
  const src = await getSrcCanvas(p);
  crop.c = src;
  $('#cropModal').hidden = false;
  await sleep(30);
  const stage = $('#cropStage');
  const maxW = stage.clientWidth - 24, maxH = stage.clientHeight - 24;
  crop.s = Math.min(maxW / src.width, maxH / src.height, 1);
  const cv = $('#cropCv');
  cv.width = Math.round(src.width * crop.s); cv.height = Math.round(src.height * crop.s);
  crop.rect = { x: cv.width * 0.05, y: cv.height * 0.05, w: cv.width * 0.9, h: cv.height * 0.9 };
  drawCrop();
}
function drawCrop() {
  const cv = $('#cropCv'), ctx = cv.getContext('2d'), r = crop.rect;
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.drawImage(crop.c, 0, 0, cv.width, cv.height);
  ctx.fillStyle = 'rgba(5, 10, 15, .62)';
  ctx.fillRect(0, 0, cv.width, r.y);
  ctx.fillRect(0, r.y + r.h, cv.width, cv.height - r.y - r.h);
  ctx.fillRect(0, r.y, r.x, r.h);
  ctx.fillRect(r.x + r.w, r.y, cv.width - r.x - r.w, r.h);
  ctx.strokeStyle = '#f0a500'; ctx.lineWidth = 2; ctx.strokeRect(r.x, r.y, r.w, r.h);
  ctx.strokeStyle = 'rgba(240,165,0,.45)'; ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < 3; i++) {
    ctx.moveTo(r.x + r.w * i / 3, r.y); ctx.lineTo(r.x + r.w * i / 3, r.y + r.h);
    ctx.moveTo(r.x, r.y + r.h * i / 3); ctx.lineTo(r.x + r.w, r.y + r.h * i / 3);
  }
  ctx.stroke();
  ctx.fillStyle = '#f0a500';
  for (const [hx, hy] of [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h], [r.x + r.w / 2, r.y], [r.x + r.w / 2, r.y + r.h], [r.x, r.y + r.h / 2], [r.x + r.w, r.y + r.h / 2]]) {
    ctx.fillRect(hx - 6, hy - 6, 12, 12);
  }
}
function cropPoint(e) {
  const cv = $('#cropCv'), b = cv.getBoundingClientRect();
  return { x: (e.clientX - b.left) * cv.width / b.width, y: (e.clientY - b.top) * cv.height / b.height, k: cv.width / b.width };
}
function cropHit(pt) {
  const r = crop.rect, t = 26 * pt.k;
  const inX = pt.x > r.x - t && pt.x < r.x + r.w + t, inY = pt.y > r.y - t && pt.y < r.y + r.h + t;
  if (!inX || !inY) return null;
  const m = {
    l: Math.abs(pt.x - r.x) < t, r: Math.abs(pt.x - (r.x + r.w)) < t,
    t: Math.abs(pt.y - r.y) < t, b: Math.abs(pt.y - (r.y + r.h)) < t,
  };
  if (m.l && m.r) { m.l = Math.abs(pt.x - r.x) <= Math.abs(pt.x - r.x - r.w); m.r = !m.l; }
  if (m.t && m.b) { m.t = Math.abs(pt.y - r.y) <= Math.abs(pt.y - r.y - r.h); m.b = !m.t; }
  if (m.l || m.r || m.t || m.b) return m;
  if (pt.x > r.x && pt.x < r.x + r.w && pt.y > r.y && pt.y < r.y + r.h) return { move: true };
  return null;
}
function initCrop() {
  const cv = $('#cropCv');
  cv.addEventListener('pointerdown', e => {
    const pt = cropPoint(e), m = cropHit(pt);
    if (!m) return;
    cv.setPointerCapture(e.pointerId);
    crop.drag = { m, x0: pt.x, y0: pt.y, r0: { ...crop.rect } };
  });
  cv.addEventListener('pointermove', e => {
    const d = crop.drag; if (!d) return;
    const pt = cropPoint(e), dx = pt.x - d.x0, dy = pt.y - d.y0, r0 = d.r0, W = cv.width, H = cv.height, MIN = 40;
    const r = crop.rect;
    if (d.m.move) {
      r.x = clamp(r0.x + dx, 0, W - r0.w); r.y = clamp(r0.y + dy, 0, H - r0.h);
    } else {
      if (d.m.l) { const nx = clamp(r0.x + dx, 0, r0.x + r0.w - MIN); r.x = nx; r.w = r0.x + r0.w - nx; }
      if (d.m.r) { r.w = clamp(r0.w + dx, MIN, W - r0.x); }
      if (d.m.t) { const ny = clamp(r0.y + dy, 0, r0.y + r0.h - MIN); r.y = ny; r.h = r0.y + r0.h - ny; }
      if (d.m.b) { r.h = clamp(r0.h + dy, MIN, H - r0.y); }
    }
    drawCrop();
  });
  const end = () => { crop.drag = null; };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  $('#cropCancel').onclick = () => { $('#cropModal').hidden = true; };
  $('#cropOk').onclick = async () => {
    const p = cur(), r = crop.rect, s = crop.s;
    const sx = Math.round(r.x / s), sy = Math.round(r.y / s), sw = Math.round(r.w / s), sh = Math.round(r.h / s);
    const out = document.createElement('canvas'); out.width = Math.max(1, sw); out.height = Math.max(1, sh);
    out.getContext('2d').drawImage(crop.c, sx, sy, sw, sh, 0, 0, sw, sh);
    $('#cropModal').hidden = true;
    await replaceSource(p, out);
  };
}

/* ───────── export ───────── */
let downloadsCap = null;
(async () => {
  try { if (window.claude && window.claude.use) downloadsCap = await window.claude.use('downloads'); } catch (e) { downloadsCap = null; }
})();

async function saveFile(name, blob) {
  if (downloadsCap) {
    try { await downloadsCap.save({ filename: name, data: blob }); toast('Saved: ' + name, 3500); return true; }
    catch (e) {
      if (e && e.code === 'declined') { toast('Download cancelled'); return false; }
      if (e && e.code === 'host_unavailable') { toast('This app cannot save files here. Open the link in a browser.', 6000); return false; }
      // otherwise fall through to the plain download
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  toast('Downloaded: ' + name, 3500);
  return true;
}

const exp = { fmt: 'pdf-scan', scope: 'all' };
const EXT = { img: 'jpg', 'pdf-scan': 'pdf', 'pdf-text': 'pdf', docx: 'docx', xlsx: 'xlsx', txt: 'txt' };

function openExport() {
  flushEditor();
  exp.scope = state.pages.length > 1 ? 'all' : 'cur';
  const d = new Date();
  const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  $('#fname').value = 'scan-' + stamp;
  $('#optScope').hidden = state.pages.length < 2;
  syncExportUi();
  $('#exportModal').hidden = false;
}
function syncExportUi() {
  $$('#formats button').forEach(b => b.setAttribute('aria-checked', b.dataset.fmt === exp.fmt));
  $$('#scope button').forEach(b => b.setAttribute('aria-pressed', b.dataset.s === exp.scope));
  $('#optXlsx').hidden = exp.fmt !== 'xlsx';
  const list = exportPages();
  const needText = exp.fmt !== 'pdf-scan' && exp.fmt !== 'img';
  $('#optScope').hidden = state.pages.length < 2 || exp.fmt === 'img';
  const empty = needText ? list.filter(p => !p.text.trim()).map(p => state.pages.indexOf(p) + 1) : [];
  const w = $('#exWarn');
  if (empty.length) { w.hidden = false; w.textContent = (empty.length > 1 ? 'Pages ' : 'Page ') + empty.join(', ') + ' have no text. Tap “Read text” first.'; }
  else w.hidden = true;
}
const exportPages = () => (exp.scope === 'cur' || exp.fmt === 'img') ? [cur()] : state.pages.slice();

async function buildScanPdf(pages) {
  const { jsPDF } = window.jspdf; let doc = null;
  for (let i = 0; i < pages.length; i++) {
    setProgress('Building the PDF…', `Page ${i + 1} of ${pages.length}`, i / pages.length);
    const c = await renderResult(pages[i]);
    const land = c.width > c.height;
    const fmt = land ? [842, 595] : [595, 842];
    if (!doc) doc = new jsPDF({ unit: 'pt', format: [595, 842], orientation: land ? 'l' : 'p' });
    else doc.addPage([595, 842], land ? 'l' : 'p');
    const W = fmt[0], H = fmt[1], k = Math.min(W / c.width, H / c.height), w = c.width * k, h = c.height * k;
    doc.addImage(c.toDataURL('image/jpeg', 0.85), 'JPEG', (W - w) / 2, (H - h) / 2, w, h);
    await sleep(0);
  }
  return doc.output('blob');
}

async function buildTextPdf(pages) {
  try { await document.fonts.load('28px Cairo', 'Aب'); } catch (e) { /* fallback font */ }
  const { jsPDF } = window.jspdf;
  const W = 1240, H = 1754, M = 110, FS = 30, LH = 52;
  const fam = '"Cairo", "Noto Naskh Arabic", Tahoma, Arial, sans-serif';
  const doc = new jsPDF({ unit: 'pt', format: 'a4', orientation: 'p' });
  let first = true;
  const newPage = () => {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); x.fillStyle = '#111';
    x.font = `${FS}px ${fam}`; x.textBaseline = 'alphabetic';
    return { c, x, y: M + FS };
  };
  const flush = pg => {
    if (!first) doc.addPage('a4', 'p');
    first = false;
    doc.addImage(pg.c.toDataURL('image/jpeg', 0.9), 'JPEG', 0, 0, 595.28, 841.89);
  };
  for (let pi = 0; pi < pages.length; pi++) {
    setProgress('Building the PDF…', `Page ${pi + 1} of ${pages.length}`, pi / pages.length);
    let pg = newPage();
    const lines = pages[pi].text.replace(/\r/g, '').split('\n');
    for (const line of lines) {
      const rtl = hasArabic(line);
      pg.x.direction = rtl ? 'rtl' : 'ltr'; pg.x.textAlign = rtl ? 'right' : 'left';
      const ax = rtl ? W - M : M;
      const words = line.split(/(\s+)/).filter(s => s.length), rows = [];
      let row = '';
      for (const w of words) {
        const t = row + w;
        if (row && pg.x.measureText(t.trimEnd()).width > W - 2 * M) { rows.push(row.trimEnd()); row = w.trimStart(); } else row = t;
      }
      rows.push(row.trimEnd());
      for (const r of rows) {
        if (pg.y > H - M) { flush(pg); pg = newPage(); pg.x.direction = rtl ? 'rtl' : 'ltr'; pg.x.textAlign = rtl ? 'right' : 'left'; }
        if (r) pg.x.fillText(r, ax, pg.y);
        pg.y += LH;
      }
    }
    flush(pg);
    await sleep(0);
  }
  return doc.output('blob');
}

async function buildDocx(pages) {
  const D = window.docx;
  const sections = pages.map(p => {
    const paras = p.text.replace(/\r/g, '').split('\n').map(line => {
      const rtl = hasArabic(line);
      return new D.Paragraph({
        bidirectional: rtl,
        spacing: { after: 100 },
        children: [new D.TextRun({ text: line, rightToLeft: rtl, size: 24, font: 'Arial' })],
      });
    });
    return { properties: {}, children: paras.length ? paras : [new D.Paragraph('')] };
  });
  const doc = new D.Document({ sections });
  return D.Packer.toBlob(doc);
}

function cellValue(s) {
  const t = s.trim();
  if (/^-?\d{1,15}([.,]\d+)?$/.test(t) && !/^-?0\d/.test(t)) return Number(t.replace(',', '.'));
  return t;
}
function rowsFromText(text, mode) {
  return text.replace(/\r/g, '').split('\n').map(l => {
    const line = l.replace(/\s+$/, '');
    if (!line.trim()) return [];
    if (mode === 'line') return [cellValue(line)];
    if (mode === 'word') return line.trim().split(/\s+/).map(cellValue);
    return line.trim().split(/\t+| {2,}| \| /).map(s => s.trim()).filter(Boolean).map(cellValue);
  });
}
function buildXlsx(pages) {
  const X = window.XLSX, wb = X.utils.book_new(), mode = $('#xlsxMode').value;
  pages.forEach(p => {
    const rows = rowsFromText(p.text, mode);
    const ws = X.utils.aoa_to_sheet(rows.length ? rows : [[]]);
    const widths = [];
    rows.forEach(r => r.forEach((v, i) => { widths[i] = Math.max(widths[i] || 8, Math.min(60, String(v).length + 2)); }));
    ws['!cols'] = widths.map(w => ({ wch: w }));
    X.utils.book_append_sheet(wb, ws, 'Page ' + (state.pages.indexOf(p) + 1));
  });
  const arr = X.write(wb, { bookType: 'xlsx', type: 'array' });
  return new Blob([arr], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
function buildTxt(pages) {
  const body = pages.map((p, i) => (pages.length > 1 ? `--- Page ${state.pages.indexOf(p) + 1} ---\n` : '') + p.text).join('\n\n');
  return new Blob(['\ufeff' + body], { type: 'text/plain;charset=utf-8' });
}

async function doExport() {
  flushEditor();
  const pages = exportPages().filter(Boolean);
  if (!pages.length) return;
  const name = ($('#fname').value.trim().replace(/[\\/:*?"<>|]+/g, '-') || 'scan') + '.' + EXT[exp.fmt];
  $('#exportModal').hidden = true;
  state.busy = true; setBusy(true);
  showProgress('Building the file…', '', 0.05);
  let blob;
  try {
    if (exp.fmt === 'img') blob = await canvasToBlob(await renderResult(pages[0]), 'image/jpeg', 0.93);
    else if (exp.fmt === 'pdf-scan') blob = await buildScanPdf(pages);
    else if (exp.fmt === 'pdf-text') blob = await buildTextPdf(pages);
    else if (exp.fmt === 'docx') blob = await buildDocx(pages);
    else if (exp.fmt === 'xlsx') blob = buildXlsx(pages);
    else blob = buildTxt(pages);
  } catch (e) {
    console.error(e); toast('Could not build the file: ' + (e && e.message || e), 6000);
    blob = null;
  } finally { state.busy = false; setBusy(false); hideProgress(); }
  if (blob) await saveFile(name, blob);
}

/* ───────── wiring ───────── */
function init() {
  loadSettings();
  $('#lang').value = state.lang;

  $$('[data-act="cam"]').forEach(b => b.onclick = () => $('#inCam').click());
  $$('[data-act="gal"]').forEach(b => b.onclick = () => $('#inGal').click());
  for (const id of ['#inCam', '#inGal']) {
    $(id).addEventListener('change', e => { const f = e.target.files; if (f && f.length) addFiles(f); e.target.value = ''; });
  }

  $('#lang').onchange = e => { state.lang = e.target.value; saveSettings(); };
  $('#btnNew').onclick = newDoc;
  $('#tabImg').onclick = () => setTab('img');
  $('#tabTxt').onclick = () => setTab('txt');

  $$('#filters button').forEach(b => b.onclick = () => {
    const p = cur(); if (!p || p.filter === b.dataset.f) return;
    p.filter = b.dataset.f; persistPage(p); renderImage();
  });
  $('#btnRotL').onclick = () => rotate(-1);
  $('#btnRotR').onclick = () => rotate(1);
  $('#btnCrop').onclick = openCrop;
  $('#btnDel').onclick = () => deletePage();
  initCrop();

  $('#btnAddText').onclick = addText;
  $('#btnTranslate').onclick = translateCurrent;
  $('#btnBoxes').onclick = () => { state.showBoxes = !state.showBoxes; $('#btnBoxes').setAttribute('aria-pressed', state.showBoxes); renderOverlay(); };
  $('#btnZoomIn').onclick = () => setZoom(state.zoom + (state.zoom < 2 ? 0.5 : 1));
  $('#btnZoomOut').onclick = () => setZoom(state.zoom - (state.zoom <= 2 ? 0.5 : 1));
  $('#btnResetEdits').onclick = resetEdits;
  $('#overlay').addEventListener('click', e => { if (e.target.id === 'overlay') deselect(); });
  $('#fmSizeUp').onclick = () => editSel(l => { l.size = Math.round(layerSize(l) * 1.08 * 10) / 10; });
  $('#fmSizeDn').onclick = () => editSel(l => { l.size = Math.round(layerSize(l) * 0.92 * 10) / 10; });
  $('#fmBold').onclick = () => editSel(l => { l.bold = !l.bold; });
  $('#fmFont').onchange = e => editSel(l => { l.font = e.target.value; });
  $('#fmColor').addEventListener('input', e => { const l = selLayer(); if (!l) return; l.color = e.target.value; schedulePersist(cur()); scheduleRender(); });
  $('#fmDel').onclick = () => {
    const l = selLayer(), p = cur(); if (!l) return;
    if (l.kind === 'new') { p.layers = p.layers.filter(x => x !== l); state.sel = null; schedulePersist(p); scheduleRender(); renderOverlay(); }
    else editSel(x => { x.del = !x.del; });
  };
  $('#fmRevert').onclick = () => editSel(revertLayer);
  $('#fmDone').onclick = deselect;
  $('#btnFromImg').onclick = async () => {
    const p = cur(); if (!p) return;
    const t = textFromLayers(p);
    if (!t) { toast('There are no lines on the picture. Tap “Read text” first.'); return; }
    if ($('#editor').value.trim() && !(await ask('Replace the text?', 'The text in this box will be replaced by the text on the edited picture.', 'Replace'))) return;
    setEditorText(t); toast('Text updated from the picture');
  };

  $('#btnOcr').onclick = $('#btnOcr2').onclick = () => runOcr([state.cur]);
  $('#btnOcrAll').onclick = () => runOcr(state.pages.map((_, i) => i));

  $('#editor').addEventListener('input', () => {
    const p = cur(); if (!p) return;
    p.text = $('#editor').value; schedulePersist(p); updateStats();
  });
  $('#btnFind').onclick = () => {
    const bar = $('#findBar'); bar.hidden = !bar.hidden;
    $('#btnFind').setAttribute('aria-pressed', !bar.hidden);
    if (!bar.hidden) $('#findIn').focus();
  };
  $('#findIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); findNext(); } });
  $('#btnFindNext').onclick = findNext;
  $('#btnRepAll').onclick = replaceAll;
  $('#btnJoin').onclick = () => {
    const ed = $('#editor'); if (!ed.value.trim()) return;
    setEditorText(joinLines(ed.value)); toast('Lines joined. Press Ctrl+Z to undo.', 3200);
  };
  $('#btnFontUp').onclick = () => { state.fontSize = clamp(state.fontSize + 2, 12, 36); renderText(); saveSettings(); };
  $('#btnFontDn').onclick = () => { state.fontSize = clamp(state.fontSize - 2, 12, 36); renderText(); saveSettings(); };
  $('#btnDir').onclick = () => { state.dir = ({ auto: 'rtl', rtl: 'ltr', ltr: 'auto' })[state.dir]; renderText(); saveSettings(); };
  $('#btnCopy').onclick = copyText;

  $('#btnExport').onclick = openExport;
  $$('#formats button').forEach(b => b.onclick = () => { exp.fmt = b.dataset.fmt; syncExportUi(); });
  $$('#scope button').forEach(b => b.onclick = () => { exp.scope = b.dataset.s; syncExportUi(); });
  $$('#exportModal [data-close]').forEach(b => b.onclick = () => { $('#exportModal').hidden = true; });
  $('#exportModal').addEventListener('click', e => { if (e.target.id === 'exportModal') $('#exportModal').hidden = true; });
  $('#btnDoExport').onclick = doExport;

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { for (const m of ['#exportModal', '#cropModal']) $(m).hidden = true; deselect(); }
  });
  addEventListener('pagehide', flushPersist);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushPersist(); });

  renderAll();
  restore();
}

async function restore() {
  const rows = await loadPersisted();
  if (!rows || !rows.length) return;
  rows.sort((a, b) => a.n - b.n);
  state.pages = rows.map(r => ({ ...r, layers: r.layers || [], ver: 0 }));
  seq = Math.max(...rows.map(r => r.n), 0);
  try { state.cur = clamp(JSON.parse(localStorage.getItem('ds.settings') || '{}').cur | 0, 0, state.pages.length - 1); } catch (e) { state.cur = 0; }
  renderAll();
}

init();
