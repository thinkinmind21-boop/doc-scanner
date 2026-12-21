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
};
let seq = 0;
let toastTimer = 0;

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function ask(title, msg, yes = 'موافق') {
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
const persistPage = p => dbDo('readwrite', s => s.put({ id: p.id, n: p.n, src: p.src, thumb: p.thumb, filter: p.filter, text: p.text, conf: p.conf, ocr: p.ocr }));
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
async function getProcessed(p) {
  const k = p.id + '@' + p.ver + '@' + p.filter;
  if (!procCache.has(k)) {
    const s = await getSrcCanvas(p);
    await sleep(0);
    procCache.set(k, filterCanvas(s, p.filter)); trimCache(procCache, 3);
  }
  return procCache.get(k);
}

/* ───────── pages ───────── */
const cur = () => state.pages[state.cur];

async function addFiles(files) {
  files = [...files].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|bmp)$/i.test(f.name));
  if (!files.length) { toast('اختار صورة (JPG ولا PNG)'); return; }
  showProgress('كنحضّر الصور…', '', 0.1);
  try {
    let i = 0;
    for (const f of files) {
      i++;
      setProgress(`كنحضّر الصورة ${i} من ${files.length}`, '', i / files.length);
      const c = await blobToCanvas(f);
      const blob = await canvasToBlob(c);
      const p = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), n: ++seq, src: blob, thumb: makeThumb(c), filter: 'doc', text: '', conf: null, ocr: 'idle', ver: 0 };
      state.pages.push(p);
      persistPage(p);
      await sleep(0);
    }
    state.cur = state.pages.length - 1;
    state.tab = 'img';
  } catch (e) {
    console.error(e);
    toast('ما قدرتش نقرا هاد الصورة. جرّب وحدة أخرى.');
  } finally { hideProgress(); }
  renderAll();
}

async function deletePage() {
  const p = cur(); if (!p) return;
  if (!(await ask('نمسح هاد الصفحة؟', 'الصورة والنص ديالها غيتمسحو.', 'امسح'))) return;
  dropCaches(p); removePersisted(p.id);
  state.pages.splice(state.cur, 1);
  state.cur = clamp(state.cur, 0, state.pages.length - 1);
  renderAll();
}

async function newDoc() {
  if (!state.pages.length) return;
  if (!(await ask('مستند جديد؟', 'كاع الصفحات والنصوص الحالية غيتمسحو.', 'مسح وبدا من جديد'))) return;
  srcCache.clear(); procCache.clear();
  state.pages = []; state.cur = 0; await clearPersisted();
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
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'thumb'; b.style.backgroundImage = `url("${p.thumb}")`;
    b.setAttribute('aria-label', 'الصفحة ' + (i + 1));
    if (i === state.cur) b.setAttribute('aria-current', 'true');
    const n = document.createElement('span'); n.className = 'n'; n.textContent = i + 1; b.append(n);
    if (p.ocr === 'done') { const ok = document.createElement('span'); ok.className = 'ok'; ok.title = 'النص ممدود'; b.append(ok); }
    b.onclick = () => selectPage(i);
    el.append(b);
  });
  const add = document.createElement('button');
  add.type = 'button'; add.className = 'thumb'; add.setAttribute('aria-label', 'زيد صفحة');
  add.style.display = 'grid'; add.style.placeItems = 'center'; add.style.color = 'var(--accent)'; add.style.borderStyle = 'dashed';
  add.innerHTML = '<svg width="26" height="26"><use href="#i-plus"/></svg>';
  add.onclick = () => $('#inGal').click();
  el.append(add);
  $('#btnOcrAll').hidden = state.pages.length < 2;
}

function selectPage(i) {
  flushEditor();
  state.cur = i; renderStrip(); renderImage(); renderText(); saveSettings();
}

let renderToken = 0;
async function renderImage() {
  const p = cur(); if (!p) return;
  const token = ++renderToken;
  $$('#filters button').forEach(b => b.setAttribute('aria-pressed', b.dataset.f === p.filter));
  const c = await getProcessed(p);
  if (token !== renderToken) return;
  const cv = $('#preview');
  const k = Math.min(1, 1400 / Math.max(c.width, c.height));
  cv.width = Math.round(c.width * k); cv.height = Math.round(c.height * k);
  cv.getContext('2d').drawImage(c, 0, 0, cv.width, cv.height);
}

function renderText() {
  const p = cur(); if (!p) return;
  const ed = $('#editor');
  ed.value = p.text;
  ed.style.fontSize = state.fontSize + 'px';
  ed.dir = state.dir;
  $('#btnDir').textContent = '⇄ ' + ({ auto: 'تلقائي', rtl: 'يمين', ltr: 'يسار' })[state.dir];
  $('#ocrLabel').textContent = $('#ocrLabel2').textContent = p.ocr === 'done' ? 'أعد القراءة' : 'استخرج النص';
  updateStats();
}

function updateStats() {
  const p = cur(); if (!p) return;
  const words = (p.text.match(/\S+/g) || []).length;
  $('#stWords').textContent = words + ' كلمة';
  $('#stConf').textContent = p.conf != null ? 'دقة القراءة تقريباً ' + p.conf + '%' : '';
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
  $('#findCount').textContent = total ? total + ' نتيجة' : 'ما لقيت والو';
  if (i >= 0) { ed.focus(); ed.setSelectionRange(i, i + q.length); }
}
function replaceAll() {
  const q = $('#findIn').value, r = $('#repIn').value, ed = $('#editor');
  if (!q) return;
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const n = (ed.value.match(re) || []).length;
  if (!n) { $('#findCount').textContent = 'ما لقيت والو'; return; }
  setEditorText(ed.value.replace(re, () => r));
  $('#findCount').textContent = 'تبدّلو ' + n;
}

async function copyText() {
  const t = $('#editor').value;
  if (!t) { toast('ما كاين حتى نص باش ننسخو'); return; }
  try { await navigator.clipboard.writeText(t); toast('تنسخ النص'); }
  catch (e) {
    const ed = $('#editor'); ed.focus(); ed.select();
    try { document.execCommand('copy'); toast('تنسخ النص'); } catch (e2) { toast('ما قدرتش ننسخ. حدّد النص ونسخو بيدك.'); }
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
      } else if (/core/.test(m.status)) setProgress('كنحمّل محرك القراءة…', '', 0.05);
      else if (/language|traineddata/.test(m.status)) setProgress('كنحمّل اللغة…', '', 0.05 + 0.1 * (m.progress || 0));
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
    const ok = await ask('نعاود نقرا النص؟', 'النص الحالي (مع التعديلات ديالك) غيتعوّض بنص جديد.', 'عاود القراءة');
    if (!ok) return;
  }
  state.busy = true; setBusy(true);
  showProgress('كنحمّل محرك القراءة…', 'أول مرة كياخد شوية', 0.02);
  try {
    const w = await getWorker(state.lang);
    ocrCtx.n = targets.length;
    for (let k = 0; k < targets.length; k++) {
      const p = targets[k];
      ocrCtx.i = k;
      ocrCtx.label = targets.length > 1 ? `كنقرا الصفحة ${state.pages.indexOf(p) + 1} (${k + 1}/${targets.length})` : 'كنقرا النص…';
      setProgress(ocrCtx.label, '', k / targets.length);
      const c = await getProcessed(p);
      const { data } = await w.recognize(c);
      p.text = cleanOcr(data.text); p.conf = Math.round(data.confidence); p.ocr = 'done';
      persistPage(p);
      if (p === cur()) renderText();
    }
    renderStrip();
    if (targets.length === 1 && !targets[0].text) toast('ما لقيت حتى نص. جرّب فلتر آخر ولا لغة أخرى.', 4200);
    else { toast('تقرا النص. دابا تقدر تعدّلو.'); setTab('txt'); }
  } catch (e) {
    console.error(e);
    try { if (worker) await worker.terminate(); } catch (e2) { /* ignore */ }
    worker = null;
    toast('وقع مشكل فالقراءة: ' + (e && e.message ? e.message : e), 6000);
  } finally {
    state.busy = false; setBusy(false); hideProgress();
  }
}
function setBusy(b) { $$('#btnOcr, #btnOcr2, #btnOcrAll, #btnExport').forEach(x => x.disabled = b); }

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
    try { await downloadsCap.save({ filename: name, data: blob }); toast('تسجّل الملف: ' + name, 3500); return true; }
    catch (e) {
      if (e && e.code === 'declined') { toast('لغيتي التنزيل'); return false; }
      if (e && e.code === 'host_unavailable') { toast('هاد التطبيق ما كيقدرش يسجّل الملفات. حل الرابط فـ Chrome.', 6000); return false; }
      // otherwise fall through to the plain download
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  toast('تنزّل الملف: ' + name, 3500);
  return true;
}

const exp = { fmt: 'pdf-scan', scope: 'all' };
const EXT = { 'pdf-scan': 'pdf', 'pdf-text': 'pdf', docx: 'docx', xlsx: 'xlsx', txt: 'txt' };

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
  const needText = exp.fmt !== 'pdf-scan';
  const empty = needText ? list.filter(p => !p.text.trim()).map(p => state.pages.indexOf(p) + 1) : [];
  const w = $('#exWarn');
  if (empty.length) { w.hidden = false; w.textContent = 'الصفحة ' + empty.join('، ') + ' ما فيهاش نص. دير «استخرج النص» قبل.'; }
  else w.hidden = true;
}
const exportPages = () => exp.scope === 'cur' ? [cur()] : state.pages.slice();

async function buildScanPdf(pages) {
  const { jsPDF } = window.jspdf; let doc = null;
  for (let i = 0; i < pages.length; i++) {
    setProgress('كنصاوب PDF…', `الصفحة ${i + 1} من ${pages.length}`, i / pages.length);
    const c = await getProcessed(pages[i]);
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
    setProgress('كنصاوب PDF…', `الصفحة ${pi + 1} من ${pages.length}`, pi / pages.length);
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
  const body = pages.map((p, i) => (pages.length > 1 ? `--- صفحة ${state.pages.indexOf(p) + 1} ---\n` : '') + p.text).join('\n\n');
  return new Blob(['\ufeff' + body], { type: 'text/plain;charset=utf-8' });
}

async function doExport() {
  flushEditor();
  const pages = exportPages().filter(Boolean);
  if (!pages.length) return;
  const name = ($('#fname').value.trim().replace(/[\\/:*?"<>|]+/g, '-') || 'scan') + '.' + EXT[exp.fmt];
  $('#exportModal').hidden = true;
  state.busy = true; setBusy(true);
  showProgress('كنصاوب الملف…', '', 0.05);
  let blob;
  try {
    if (exp.fmt === 'pdf-scan') blob = await buildScanPdf(pages);
    else if (exp.fmt === 'pdf-text') blob = await buildTextPdf(pages);
    else if (exp.fmt === 'docx') blob = await buildDocx(pages);
    else if (exp.fmt === 'xlsx') blob = buildXlsx(pages);
    else blob = buildTxt(pages);
  } catch (e) {
    console.error(e); toast('ما قدرتش نصاوب الملف: ' + (e && e.message || e), 6000);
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
  $('#btnDel').onclick = deletePage;
  initCrop();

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
    setEditorText(joinLines(ed.value)); toast('تلمّو الأسطر. تقدر ترجع بـ Ctrl+Z', 3200);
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
    if (e.key === 'Escape') { for (const m of ['#exportModal', '#cropModal']) $(m).hidden = true; }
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
  state.pages = rows.map(r => ({ ...r, ver: 0 }));
  seq = Math.max(...rows.map(r => r.n), 0);
  try { state.cur = clamp(JSON.parse(localStorage.getItem('ds.settings') || '{}').cur | 0, 0, state.pages.length - 1); } catch (e) { state.cur = 0; }
  renderAll();
}

init();
