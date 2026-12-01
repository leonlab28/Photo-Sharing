'use strict';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

const $ = (sel) => document.querySelector(sel);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const uid = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

const INK = { blue: '#1d3c8f', black: '#16181d' };
const TEXT_PAD = 2;          // pt of padding inside a text box (same in browser and PDF)
const LINE_HEIGHT = 1.2;     // matches .annot.text line-height
const BASELINE = 0.947;      // baseline offset inside a 1.2 line box for Helvetica/Arial

const state = {
  pdf: null,          // pdf.js document
  bytes: null,        // original file bytes (for pdf-lib)
  fileName: '',
  pages: [],          // { page, vp, el, layer, canvas, renderedZoom, task }
  zoom: 1,
  fit: true,
  annots: [],
  selectedId: null,
  editingId: null,
  placing: null,      // { kind: 'signature', sig } | { kind: 'text' } | { kind: 'date' }
  signatures: [],
  textColor: 'black',
  dirty: false,
};

// ---------------------------------------------------------------------------
// Small helpers

let toastTimer = 0;
function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', !!isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 3200);
}

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error(path + ' answered ' + res.status);
  return res.json();
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return PDFLib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function todayString() {
  return new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function makeSwatches(container, colors, current, onPick) {
  container.innerHTML = '';
  for (const [name, hex] of Object.entries(colors)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch' + (name === current ? ' active' : '');
    b.style.background = hex;
    b.title = name[0].toUpperCase() + name.slice(1);
    b.addEventListener('click', () => {
      container.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s === b));
      onPick(name);
    });
    container.appendChild(b);
  }
}

// ---------------------------------------------------------------------------
// Saved signatures

async function loadSignatures() {
  try {
    const list = await api('/api/signatures');
    state.signatures = list.filter((s) => s && s.id && s.png).sort((a, b) => (a.created || 0) - (b.created || 0));
  } catch (e) {
    state.signatures = [];
    toast('Cannot reach the Sign Your PDF engine. Start it with "Start Sign Your PDF.bat".', true);
  }
  renderSignatureList();
}

function renderSignatureList() {
  const list = $('#sigList');
  list.innerHTML = '';
  if (!state.signatures.length) {
    const p = document.createElement('div');
    p.className = 'sig-empty';
    p.textContent = 'No signatures yet. Create one and it is stored here for next time.';
    list.appendChild(p);
    return;
  }
  for (const sig of state.signatures) {
    const card = document.createElement('div');
    card.className = 'sig-card';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.title = 'Click, then click on the page to place it';
    if (state.placing && state.placing.kind === 'signature' && state.placing.sig.id === sig.id) card.classList.add('active');
    const img = document.createElement('img');
    img.src = sig.png;
    img.alt = sig.name || 'Signature';
    const name = document.createElement('span');
    name.className = 'sig-name';
    name.textContent = sig.name || 'Signature';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'sig-del';
    del.title = 'Delete this saved signature';
    del.textContent = '×';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm('Delete the saved signature "' + (sig.name || 'Signature') + '"? Signatures already placed in the PDF stay.')) return;
      try {
        await api('/api/signatures/' + sig.id, { method: 'DELETE' });
        state.signatures = state.signatures.filter((s) => s.id !== sig.id);
        if (state.placing && state.placing.sig && state.placing.sig.id === sig.id) stopPlacing();
        renderSignatureList();
      } catch (err) { toast('Could not delete: ' + err.message, true); }
    });
    card.append(img, name, del);
    const pick = () => startPlacing({ kind: 'signature', sig });
    card.addEventListener('click', pick);
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    list.appendChild(card);
  }
}

// ---------------------------------------------------------------------------
// Opening and rendering a PDF

async function openFile(file) {
  if (!file) return;
  if (!(file.type === 'application/pdf' || /\.pdf$/i.test(file.name))) { toast('That is not a PDF file.', true); return; }
  if (state.dirty && !confirm('Discard the changes to "' + state.fileName + '"?')) return;
  let pdf;
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  } catch (e) {
    toast(e && e.name === 'PasswordException' ? 'This PDF is password protected.' : 'Could not open this PDF: ' + e.message, true);
    return;
  }
  if (state.pdf) state.pdf.destroy();
  stopPlacing();
  Object.assign(state, { pdf, bytes, fileName: file.name, pages: [], annots: [], selectedId: null, editingId: null, dirty: false, fit: true });

  const container = $('#pages');
  container.innerHTML = '';
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.index = String(i - 1);
    const canvas = document.createElement('canvas');
    const layer = document.createElement('div');
    layer.className = 'layer';
    const num = document.createElement('div');
    num.className = 'page-num';
    num.textContent = String(i);
    el.append(canvas, layer, num);
    container.appendChild(el);
    state.pages.push({ page, vp, el, layer, canvas, renderedZoom: 0, task: null });
    pageObserver.observe(el);
  }

  $('#emptyState').hidden = true;
  $('#toast').hidden = true;
  $('#zoomBox').hidden = false;
  $('#saveBtn').disabled = false;
  $('#fileName').textContent = file.name;
  document.title = file.name + ' – Sign Your PDF';
  $('#workspace').scrollTop = 0;
  applyZoom(fitZoom());
  updateSelectionPanel();
}

function fitZoom() {
  const ws = $('#workspace');
  const maxW = Math.max(...state.pages.map((p) => p.vp.width));
  return clamp((ws.clientWidth - 64 - 30) / maxW, 0.3, 2);
}

function applyZoom(z) {
  state.zoom = clamp(z, 0.3, 4);
  $('#zoomFit').textContent = Math.round(state.zoom * 100) + '%';
  for (const p of state.pages) {
    p.el.style.width = p.vp.width * state.zoom + 'px';
    p.el.style.height = p.vp.height * state.zoom + 'px';
    if (p.visible) renderPage(p);
  }
  for (const a of state.annots) positionAnnot(a);
}

const pageObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const p = state.pages[Number(entry.target.dataset.index)];
    if (!p) continue;
    p.visible = entry.isIntersecting;
    if (p.visible) renderPage(p);
  }
}, { root: document.getElementById('workspace'), rootMargin: '800px 0px' });

async function renderPage(p) {
  if (p.renderedZoom === state.zoom) return;
  const zoom = state.zoom;
  p.renderedZoom = zoom;
  if (p.task) { try { p.task.cancel(); } catch (e) { /* already done */ } }
  const dpr = window.devicePixelRatio || 1;
  const viewport = p.page.getViewport({ scale: zoom * dpr });
  const off = document.createElement('canvas');
  off.width = Math.floor(viewport.width);
  off.height = Math.floor(viewport.height);
  p.task = p.page.render({ canvasContext: off.getContext('2d'), viewport });
  try {
    await p.task.promise;
  } catch (e) {
    if (e && e.name === 'RenderingCancelledException') return;
    throw e;
  }
  if (p.renderedZoom !== zoom) return;
  // Swap in the finished bitmap at once so zooming never flashes white.
  p.canvas.width = off.width;
  p.canvas.height = off.height;
  p.canvas.getContext('2d').drawImage(off, 0, 0);
}

// ---------------------------------------------------------------------------
// Annotations

function annotById(id) { return state.annots.find((a) => a.id === id); }
function pageSize(i) { const vp = state.pages[i].vp; return { w: vp.width, h: vp.height }; }

function addAnnot(a) {
  state.annots.push(a);
  state.dirty = true;
  buildAnnotElement(a);
  positionAnnot(a);
  select(a.id);
  return a;
}

function removeAnnot(id) {
  const a = annotById(id);
  if (!a) return;
  if (a.el) a.el.remove();
  state.annots = state.annots.filter((x) => x.id !== id);
  if (state.selectedId === id) state.selectedId = null;
  if (state.editingId === id) state.editingId = null;
  state.dirty = true;
  updateSelectionPanel();
}

function buildAnnotElement(a) {
  const el = document.createElement('div');
  el.className = 'annot ' + (a.type === 'signature' ? 'sig' : 'text');
  el.dataset.id = a.id;
  if (a.type === 'signature') {
    const img = document.createElement('img');
    img.src = a.png;
    img.alt = '';
    img.draggable = false;
    el.appendChild(img);
  } else {
    const body = document.createElement('div');
    body.className = 'text-body';
    body.spellcheck = false;
    body.textContent = a.text;
    body.addEventListener('input', () => { a.text = body.innerText.replace(/\n$/, ''); measureText(a); state.dirty = true; });
    body.addEventListener('blur', () => finishEditing(a));
    body.addEventListener('paste', (e) => {
      e.preventDefault();
      document.execCommand('insertText', false, (e.clipboardData || window.clipboardData).getData('text/plain'));
    });
    body.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); body.blur(); } });
    el.appendChild(body);
  }
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'annot-del';
  del.title = 'Remove';
  del.textContent = '×';
  const handle = document.createElement('span');
  handle.className = 'annot-handle';
  handle.title = 'Drag to resize';
  el.append(del, handle);
  a.el = el;
  state.pages[a.page].layer.appendChild(el);
}

function positionAnnot(a) {
  if (!a.el) return;
  const z = state.zoom;
  a.el.style.left = a.x * z + 'px';
  a.el.style.top = a.y * z + 'px';
  if (a.type === 'signature') {
    a.el.style.width = a.w * z + 'px';
    a.el.style.height = a.h * z + 'px';
  } else {
    a.el.style.fontSize = a.size * z + 'px';
    a.el.style.padding = TEXT_PAD * z + 'px';
    a.el.style.color = INK[a.color] || INK.black;
    measureText(a);
  }
}

function measureText(a) {
  if (!a.el) return;
  a.w = a.el.offsetWidth / state.zoom;
  a.h = a.el.offsetHeight / state.zoom;
}

function select(id) {
  state.selectedId = id;
  for (const a of state.annots) if (a.el) a.el.classList.toggle('selected', a.id === id);
  updateSelectionPanel();
}

function startEditing(a) {
  if (a.type !== 'text') return;
  select(a.id);
  state.editingId = a.id;
  a.el.classList.add('editing');
  const body = a.el.querySelector('.text-body');
  try { body.contentEditable = 'plaintext-only'; } catch (e) { body.contentEditable = 'true'; }
  if (body.contentEditable !== 'plaintext-only') body.contentEditable = 'true';
  body.focus();
  const range = document.createRange();
  range.selectNodeContents(body);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function finishEditing(a) {
  if (state.editingId !== a.id) return;
  state.editingId = null;
  if (!a.el) return;
  a.el.classList.remove('editing');
  const body = a.el.querySelector('.text-body');
  body.contentEditable = 'false';
  a.text = body.innerText.replace(/\n$/, '');
  if (!a.text.trim()) { removeAnnot(a.id); return; }
  measureText(a);
}

function updateSelectionPanel() {
  const a = annotById(state.selectedId);
  $('#selPanel').hidden = !a;
  if (!a) return;
  $('#selText').hidden = a.type !== 'text';
  if (a.type === 'text') {
    $('#sizeValue').textContent = String(Math.round(a.size));
    makeSwatches($('#textColors'), INK, a.color, (c) => {
      a.color = c;
      state.textColor = c;
      state.dirty = true;
      positionAnnot(a);
    });
  }
}

function changeTextSize(delta) {
  const a = annotById(state.selectedId);
  if (!a || a.type !== 'text') return;
  a.size = clamp(Math.round(a.size + delta), 6, 96);
  state.dirty = true;
  positionAnnot(a);
  updateSelectionPanel();
}

// ---------------------------------------------------------------------------
// Placing new items

function startPlacing(placing) {
  if (!state.pdf) { toast('Open a PDF first.'); return; }
  stopPlacing();
  state.placing = placing;
  document.body.classList.add('placing');
  $('#placingBanner').hidden = false;
  $('#placingText').textContent = placing.kind === 'signature'
    ? 'Click on the page where the signature should go'
    : 'Click on the page where the ' + (placing.kind === 'date' ? 'date' : 'text') + ' should go';
  if (placing.kind === 'text') $('#addTextBtn').classList.add('active');
  if (placing.kind === 'date') $('#addDateBtn').classList.add('active');
  renderSignatureList();
}

function stopPlacing() {
  state.placing = null;
  document.body.classList.remove('placing');
  $('#placingBanner').hidden = true;
  $('#addTextBtn').classList.remove('active');
  $('#addDateBtn').classList.remove('active');
  const g = document.querySelector('.ghost');
  if (g) g.remove();
  if (state.signatures.length) renderSignatureList();
}

function defaultSigSize(sig, pageIndex) {
  const { w } = pageSize(pageIndex);
  const width = Math.min(170, w * 0.35);
  return { w: width, h: width * (sig.height / sig.width) };
}

function pointInPage(e, p) {
  const r = p.el.getBoundingClientRect();
  return { x: (e.clientX - r.left) / state.zoom, y: (e.clientY - r.top) / state.zoom };
}

function showGhost(e, p) {
  let g = document.querySelector('.ghost');
  const pl = state.placing;
  if (!g) {
    if (pl.kind === 'signature') {
      g = document.createElement('img');
      g.src = pl.sig.png;
    } else {
      g = document.createElement('div');
      g.classList.add('text-ghost');
      g.textContent = pl.kind === 'date' ? todayString() : 'Text';
    }
    g.classList.add('ghost');
  }
  if (g.parentNode !== p.layer) p.layer.appendChild(g);
  const pt = pointInPage(e, p);
  const z = state.zoom;
  if (pl.kind === 'signature') {
    const s = defaultSigSize(pl.sig, state.pages.indexOf(p));
    g.style.width = s.w * z + 'px';
    g.style.height = s.h * z + 'px';
    g.style.left = (pt.x - s.w / 2) * z + 'px';
    g.style.top = (pt.y - s.h / 2) * z + 'px';
  } else {
    g.style.fontSize = 12 * z + 'px';
    g.style.left = (pt.x - TEXT_PAD) * z + 'px';
    g.style.top = (pt.y - 12 * LINE_HEIGHT / 2 - TEXT_PAD) * z + 'px';
  }
}

function placeAt(e, p) {
  const pl = state.placing;
  const pageIndex = state.pages.indexOf(p);
  const { w: pw, h: ph } = pageSize(pageIndex);
  const pt = pointInPage(e, p);
  stopPlacing();
  if (pl.kind === 'signature') {
    const s = defaultSigSize(pl.sig, pageIndex);
    addAnnot({
      id: uid(), type: 'signature', page: pageIndex, png: pl.sig.png, aspect: pl.sig.width / pl.sig.height,
      x: clamp(pt.x - s.w / 2, 0, pw - s.w), y: clamp(pt.y - s.h / 2, 0, ph - s.h), w: s.w, h: s.h,
    });
  } else {
    const size = 12;
    const a = addAnnot({
      id: uid(), type: 'text', page: pageIndex, text: pl.kind === 'date' ? todayString() : '',
      size, color: state.textColor,
      x: clamp(pt.x - TEXT_PAD, 0, pw - 10), y: clamp(pt.y - size * LINE_HEIGHT / 2 - TEXT_PAD, 0, ph - size), w: 0, h: 0,
    });
    if (pl.kind === 'text') startEditing(a);
  }
}

// ---------------------------------------------------------------------------
// Mouse / touch interaction on the pages

let drag = null;

$('#pages').addEventListener('pointerdown', (e) => {
  const pageEl = e.target.closest('.page');
  if (!pageEl) return;
  const p = state.pages[Number(pageEl.dataset.index)];

  if (state.placing) {
    if (e.button !== 0) return;
    e.preventDefault();
    placeAt(e, p);
    return;
  }

  const annotEl = e.target.closest('.annot');
  if (!annotEl) {
    if (state.editingId) document.activeElement.blur();
    select(null);
    return;
  }
  const a = annotById(annotEl.dataset.id);
  if (!a) return;

  if (e.target.closest('.annot-del')) { e.preventDefault(); removeAnnot(a.id); return; }
  if (state.editingId === a.id) return; // let the caret work inside the text

  if (state.editingId) document.activeElement.blur();
  e.preventDefault();
  select(a.id);
  const resizing = !!e.target.closest('.annot-handle');
  drag = {
    a, resizing, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
    x: a.x, y: a.y, w: a.w, h: a.h, size: a.size, moved: false,
  };
  annotEl.setPointerCapture(e.pointerId);
  annotEl.classList.add('dragging');
});

$('#pages').addEventListener('pointermove', (e) => {
  if (state.placing) {
    const pageEl = e.target.closest('.page');
    if (pageEl) showGhost(e, state.pages[Number(pageEl.dataset.index)]);
    return;
  }
  if (!drag || e.pointerId !== drag.pointerId) return;
  const a = drag.a;
  const dx = (e.clientX - drag.startX) / state.zoom;
  const dy = (e.clientY - drag.startY) / state.zoom;
  if (Math.abs(dx) + Math.abs(dy) > 0.5) drag.moved = true;
  const { w: pw, h: ph } = pageSize(a.page);
  if (drag.resizing) {
    if (a.type === 'signature') {
      const w = clamp(drag.w + dx, 24, pw - a.x);
      a.w = Math.min(w, (ph - a.y) * a.aspect);
      a.h = a.w / a.aspect;
    } else {
      const scale = (drag.w + dx) / drag.w;
      a.size = clamp(drag.size * scale, 6, 96);
    }
  } else {
    a.x = clamp(drag.x + dx, 0, Math.max(0, pw - a.w));
    a.y = clamp(drag.y + dy, 0, Math.max(0, ph - a.h));
  }
  positionAnnot(a);
  if (drag.resizing && a.type === 'text') updateSelectionPanel();
});

function endDrag(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  if (drag.moved) state.dirty = true;
  drag.a.el.classList.remove('dragging');
  drag = null;
}
$('#pages').addEventListener('pointerup', endDrag);
$('#pages').addEventListener('pointercancel', endDrag);

$('#pages').addEventListener('dblclick', (e) => {
  const annotEl = e.target.closest('.annot.text');
  if (!annotEl) return;
  const a = annotById(annotEl.dataset.id);
  if (a && state.editingId !== a.id) startEditing(a);
});

$('#pages').addEventListener('pointerleave', () => {
  const g = document.querySelector('.ghost');
  if (g) g.remove();
});

// ---------------------------------------------------------------------------
// Saving the PDF

function winAnsiSafe(font, text) {
  let out = '';
  for (const ch of text.replace(/\t/g, '    ')) {
    try { font.encodeText(ch); out += ch; } catch (e) { out += '?'; }
  }
  return out;
}

async function buildPdf() {
  const doc = await PDFLib.PDFDocument.load(state.bytes, { ignoreEncryption: true });
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  const images = new Map();
  for (const a of state.annots) {
    if (a.type === 'text' && !a.text.trim()) continue;
    const page = doc.getPage(a.page);
    const vp = state.pages[a.page].vp;  // scale 1, includes the page's own rotation
    const rotate = PDFLib.degrees(vp.rotation);
    if (a.type === 'signature') {
      let img = images.get(a.png);
      if (!img) { img = await doc.embedPng(a.png); images.set(a.png, img); }
      // The image's bottom-left corner as seen on screen, in PDF user space.
      const [x, y] = vp.convertToPdfPoint(a.x, a.y + a.h);
      page.drawImage(img, { x, y, width: a.w, height: a.h, rotate });
    } else {
      const lines = a.text.split('\n');
      const lh = a.size * LINE_HEIGHT;
      lines.forEach((line, i) => {
        if (!line) return;
        const [x, y] = vp.convertToPdfPoint(a.x + TEXT_PAD, a.y + TEXT_PAD + i * lh + a.size * BASELINE);
        page.drawText(winAnsiSafe(font, line), { x, y, size: a.size, font, color: hexToRgb(INK[a.color] || INK.black), rotate });
      });
    }
  }
  return doc.save();
}

function outputName() {
  return state.fileName.replace(/\.pdf$/i, '') + ' (signed).pdf';
}

async function savePdf() {
  if (!state.pdf) return;
  if (state.editingId) document.activeElement.blur();
  const btn = $('#saveBtn');
  btn.disabled = true;
  try {
    const bytes = await buildPdf();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    if (window.showSaveFilePicker) {
      let handle;
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: outputName(),
          types: [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }],
        });
      } catch (e) {
        if (e.name === 'AbortError') return;
        handle = null;
      }
      if (handle) {
        const w = await handle.createWritable();
        await w.write(blob);
        await w.close();
        state.dirty = false;
        toast('Saved as "' + handle.name + '".');
        return;
      }
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = outputName();
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    state.dirty = false;
    toast('Saved to your Downloads folder as "' + outputName() + '".');
  } catch (e) {
    console.error(e);
    toast('Saving failed: ' + e.message, true);
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Signature pad

const pad = {
  open: false,
  mode: 'mouse',        // 'touchpad' | 'mouse'
  strokes: [],          // [{ pts: [{x, y, t}] }] in 0..1 coordinates
  current: null,
  color: 'blue',
  aspect: 2.2,
  touchpadAspect: null,
  status: null,
  source: null,         // EventSource for touchpad frames
  armed: false,
  lockFallback: false,
  contactId: null,
  prevIds: [],
  smooth: null,
  needsDraw: false,
  lastLockChange: 0,
};

const padCanvas = $('#padCanvas');
const padWrap = $('#padWrap');

async function openSignaturePad() {
  pad.open = true;
  pad.strokes = [];
  pad.current = null;
  $('#sigName').value = 'Signature ' + (state.signatures.length + 1);
  makeSwatches($('#inkColors'), INK, pad.color, (c) => { pad.color = c; requestDraw(); });
  $('#sigModal').hidden = false;
  updatePadButtons();

  try { pad.status = await api('/api/touchpad'); } catch (e) { pad.status = null; }
  const ok = pad.status && pad.status.listening;
  if (ok) pad.touchpadAspect = pad.status.aspect || 1.6;
  $('#tabTouchpad').disabled = !ok;
  setPadMode(ok ? 'touchpad' : 'mouse');
}

function closeSignaturePad() {
  pad.open = false;
  disarm();
  stopTouchpadStream();
  $('#sigModal').hidden = true;
}

function setPadMode(mode) {
  if (pad.mode !== mode && pad.strokes.length && !confirm('Switching clears the current drawing. Continue?')) return;
  pad.mode = mode;
  pad.strokes = [];
  pad.current = null;
  $('#tabTouchpad').classList.toggle('active', mode === 'touchpad');
  $('#tabMouse').classList.toggle('active', mode === 'mouse');
  padWrap.classList.toggle('mouse', mode === 'mouse');
  const note = $('#padNote');
  note.classList.remove('warn');
  if (mode === 'touchpad') {
    pad.aspect = pad.touchpadAspect || 1.6;
    note.textContent = 'The whole touchpad is mapped onto this sheet, so place your finger where you want the pen to start. Only the first finger draws.';
    startTouchpadStream();
  } else {
    disarm();
    stopTouchpadStream();
    pad.aspect = 2.6;
    if (pad.status && !pad.status.listening) {
      note.textContent = 'Touchpad signing is not available: ' + (pad.status.message || 'unknown reason') + ' You can still sign by holding the mouse/touchpad button, with a pen, or on a touchscreen.';
      note.classList.add('warn');
    } else if (!pad.status) {
      note.textContent = 'The engine is not reachable, so touchpad signing is off. Draw with the mouse, a pen or a touchscreen.';
      note.classList.add('warn');
    } else {
      note.textContent = 'Hold the mouse button and draw, or use a pen or touchscreen.';
    }
  }
  $('#padStart').hidden = mode !== 'touchpad';
  $('#padLive').hidden = true;
  resizePad();
  updatePadButtons();
}

function resizePad() {
  const width = padWrap.clientWidth || 800;
  const height = Math.round(clamp(width / pad.aspect, 180, window.innerHeight - 260));
  padWrap.style.height = height + 'px';
  const dpr = window.devicePixelRatio || 1;
  padCanvas.width = Math.round(width * dpr);
  padCanvas.height = Math.round(height * dpr);
  requestDraw();
}

function updatePadButtons() {
  const has = pad.strokes.length > 0;
  $('#padSave').disabled = !has;
  $('#padUndo').disabled = !has;
  $('#padClear').disabled = !has;
}

function requestDraw() {
  if (pad.needsDraw) return;
  pad.needsDraw = true;
  requestAnimationFrame(() => {
    pad.needsDraw = false;
    const ctx = padCanvas.getContext('2d');
    ctx.clearRect(0, 0, padCanvas.width, padCanvas.height);
    drawStrokes(ctx, pad.strokes, padCanvas.width, padCanvas.height, INK[pad.color]);
  });
}

// Pen-like rendering: smooth curves through midpoints, a bit thinner when moving fast.
function drawStrokes(ctx, strokes, W, H, color) {
  const base = W * 0.0042;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of strokes) {
    const pts = s.pts.map((p) => ({ x: p.x * W, y: p.y * H, t: p.t }));
    if (!pts.length) continue;
    const span = pts.reduce((m, p) => Math.max(m, Math.abs(p.x - pts[0].x) + Math.abs(p.y - pts[0].y)), 0);
    if (pts.length < 3 && span < base) {
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, base * 0.85, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    let width = base;
    let from = pts[0];
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const dt = Math.max(1, p1.t - p0.t);
      const speed = (dist / W) * 1000 / dt;               // sheet widths per second
      const target = base * clamp(1.3 - 0.32 * speed, 0.5, 1.3);
      width = width * 0.75 + target * 0.25;
      const mid = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.quadraticCurveTo(p0.x, p0.y, mid.x, mid.y);
      ctx.stroke();
      from = mid;
    }
    const last = pts[pts.length - 1];
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
  }
}

function beginStroke(x, y) {
  pad.current = { pts: [{ x, y, t: performance.now() }] };
  pad.strokes.push(pad.current);
  updatePadButtons();
  requestDraw();
}

function extendStroke(x, y, t) {
  if (!pad.current) return;
  pad.current.pts.push({ x, y, t: t || performance.now() });
  requestDraw();
}

function endStroke() {
  pad.current = null;
  pad.smooth = null;
}

function undoStroke() {
  endStroke();
  pad.strokes.pop();
  updatePadButtons();
  requestDraw();
}

function clearPad() {
  endStroke();
  pad.strokes = [];
  updatePadButtons();
  requestDraw();
}

// --- Touchpad mode: absolute finger positions from the engine ---

function startTouchpadStream() {
  if (pad.source) return;
  pad.source = new EventSource('/api/touchpad/stream');
  pad.source.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch (err) { return; }
    onTouchFrame(msg.c || []);
  };
  pad.source.addEventListener('status', (e) => {
    try {
      const s = JSON.parse(e.data);
      if (s.aspect && Math.abs(s.aspect - pad.aspect) > 0.01 && !pad.strokes.length && pad.mode === 'touchpad') {
        pad.touchpadAspect = s.aspect;
        pad.aspect = s.aspect;
        resizePad();
      }
    } catch (err) { /* ignore */ }
  });
}

function stopTouchpadStream() {
  if (pad.source) { pad.source.close(); pad.source = null; }
  $('#padDot').hidden = true;
}

function onTouchFrame(contacts) {
  const ids = contacts.map((c) => c[0]);
  const fresh = contacts.filter((c) => !pad.prevIds.includes(c[0]));
  pad.prevIds = ids;
  const dot = $('#padDot');

  if (!pad.armed) { dot.hidden = true; endStroke(); pad.contactId = null; return; }

  let c = pad.contactId !== null ? contacts.find((k) => k[0] === pad.contactId) : null;
  if (!c) {
    if (pad.current) endStroke();
    pad.contactId = null;
    // Only a finger that just landed may start a new stroke (a resting second finger never does).
    if (fresh.length) { c = fresh[0]; pad.contactId = c[0]; }
  }
  if (!c) { dot.hidden = true; return; }

  const x = c[1];
  const y = c[2];
  // Light smoothing against sensor jitter.
  if (!pad.smooth || !pad.current) pad.smooth = { x, y };
  else { pad.smooth.x += (x - pad.smooth.x) * 0.6; pad.smooth.y += (y - pad.smooth.y) * 0.6; }

  if (!pad.current) beginStroke(pad.smooth.x, pad.smooth.y);
  else extendStroke(pad.smooth.x, pad.smooth.y);

  dot.hidden = false;
  dot.style.left = pad.smooth.x * 100 + '%';
  dot.style.top = pad.smooth.y * 100 + '%';
}

function arm() {
  pad.armed = true;
  padWrap.classList.add('armed');
  $('#padStart').hidden = true;
  $('#padLive').hidden = false;
}

function disarm() {
  pad.armed = false;
  endStroke();
  pad.contactId = null;
  padWrap.classList.remove('armed');
  $('#padLive').hidden = true;
  $('#padDot').hidden = true;
  if (pad.mode === 'touchpad' && pad.open) {
    $('#padStart').hidden = false;
    $('.pad-start-title').textContent = pad.strokes.length ? 'Click to continue signing' : 'Click here to start';
  }
  if (document.pointerLockElement) document.exitPointerLock();
}

$('#padStart').addEventListener('click', async () => {
  // Pointer lock hides and freezes the cursor, so finger movement and taps
  // cannot click anything else while you sign.
  pad.lockFallback = false;
  try {
    const p = padWrap.requestPointerLock();
    if (p && p.then) await p;
  } catch (e) {
    pad.lockFallback = true;
    arm();
    $('#padNote').textContent = 'Your browser did not lock the cursor; avoid tapping while signing.';
  }
});

document.addEventListener('pointerlockchange', () => {
  pad.lastLockChange = performance.now();
  if (document.pointerLockElement === padWrap) arm();
  else if (pad.armed && !pad.lockFallback) disarm();
});

// --- Mouse / pen / touch mode ---

function padPoint(e) {
  const r = padCanvas.getBoundingClientRect();
  return { x: clamp((e.clientX - r.left) / r.width, 0, 1), y: clamp((e.clientY - r.top) / r.height, 0, 1) };
}

padWrap.addEventListener('pointerdown', (e) => {
  if (pad.mode !== 'mouse' || e.button !== 0) return;
  e.preventDefault();
  padWrap.setPointerCapture(e.pointerId);
  const p = padPoint(e);
  beginStroke(p.x, p.y);
});
padWrap.addEventListener('pointermove', (e) => {
  if (pad.mode !== 'mouse' || !pad.current) return;
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of (events.length ? events : [e])) {
    const p = padPoint(ev);
    extendStroke(p.x, p.y, ev.timeStamp);
  }
});
const endMouseStroke = () => { if (pad.mode === 'mouse') endStroke(); };
padWrap.addEventListener('pointerup', endMouseStroke);
padWrap.addEventListener('pointercancel', endMouseStroke);
padWrap.addEventListener('wheel', (e) => { if (pad.armed) e.preventDefault(); }, { passive: false });

// --- Export and save ---

function exportSignature() {
  const W = 1400;
  const H = W / pad.aspect;
  const base = W * 0.0042;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of pad.strokes) for (const p of s.pts) {
    minX = Math.min(minX, p.x * W); maxX = Math.max(maxX, p.x * W);
    minY = Math.min(minY, p.y * H); maxY = Math.max(maxY, p.y * H);
  }
  const m = base * 2;
  const x0 = Math.floor(minX - m), y0 = Math.floor(minY - m);
  const w = Math.max(8, Math.ceil(maxX + m) - x0), h = Math.max(8, Math.ceil(maxY + m) - y0);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.translate(-x0, -y0);
  drawStrokes(ctx, pad.strokes, W, H, INK[pad.color]);
  return { png: c.toDataURL('image/png'), width: w, height: h };
}

async function saveSignature() {
  if (!pad.strokes.length) return;
  const img = exportSignature();
  const sig = {
    id: uid(),
    name: ($('#sigName').value || '').trim() || 'Signature',
    created: Date.now(),
    color: pad.color,
    png: img.png,
    width: img.width,
    height: img.height,
  };
  try {
    await api('/api/signatures/' + sig.id, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sig),
    });
  } catch (e) {
    toast('Could not store the signature: ' + e.message, true);
    return;
  }
  state.signatures.push(sig);
  closeSignaturePad();
  renderSignatureList();
  if (state.pdf) startPlacing({ kind: 'signature', sig });
  else toast('Signature saved. Open a PDF to place it.');
}

$('#newSigBtn').addEventListener('click', openSignaturePad);
$('#padCancel').addEventListener('click', closeSignaturePad);
$('#padSave').addEventListener('click', saveSignature);
$('#padUndo').addEventListener('click', undoStroke);
$('#padClear').addEventListener('click', clearPad);
$('#tabTouchpad').addEventListener('click', () => { if (pad.mode !== 'touchpad') setPadMode('touchpad'); });
$('#tabMouse').addEventListener('click', () => { if (pad.mode !== 'mouse') setPadMode('mouse'); });
$('#sigModal').addEventListener('pointerdown', (e) => { if (e.target.id === 'sigModal' && !pad.strokes.length) closeSignaturePad(); });

// ---------------------------------------------------------------------------
// Global wiring

$('#openBtn').addEventListener('click', () => $('#fileInput').click());
$('#openLink').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
$('#saveBtn').addEventListener('click', savePdf);
$('#addTextBtn').addEventListener('click', () => startPlacing({ kind: 'text' }));
$('#addDateBtn').addEventListener('click', () => startPlacing({ kind: 'date' }));
$('#placingCancel').addEventListener('click', stopPlacing);
$('#deleteSelBtn').addEventListener('click', () => removeAnnot(state.selectedId));
$('#sizeDown').addEventListener('click', () => changeTextSize(-1));
$('#sizeUp').addEventListener('click', () => changeTextSize(1));
$('#zoomIn').addEventListener('click', () => { state.fit = false; applyZoom(state.zoom * 1.2); });
$('#zoomOut').addEventListener('click', () => { state.fit = false; applyZoom(state.zoom / 1.2); });
$('#zoomFit').addEventListener('click', () => { state.fit = true; applyZoom(fitZoom()); });

$('#quitBtn').addEventListener('click', async () => {
  if (!confirm(state.dirty ? 'You have unsaved changes. Quit anyway?' : 'Quit Sign Your PDF?')) return;
  state.dirty = false;
  try { await api('/api/quit', { method: 'POST' }); } catch (e) { /* already gone */ }
  document.body.innerHTML = '<div class="empty"><div class="empty-card"><p class="empty-title">Sign Your PDF has stopped.</p><p class="empty-sub">You can close this tab.</p></div></div>';
});

let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.pdf && state.fit) applyZoom(fitZoom());
    if (pad.open && !pad.strokes.length) resizePad();
    else if (pad.open) requestDraw();
  }, 120);
});

window.addEventListener('beforeunload', (e) => {
  if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
});

document.addEventListener('keydown', (e) => {
  const inField = e.target.closest && e.target.closest('input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]');

  if (pad.open) {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); saveSignature(); return; }
    if (inField) return;
    if (e.key === 'Backspace' || (e.key === 'z' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); undoStroke(); return; }
    if (e.key === 'Delete') { e.preventDefault(); clearPad(); return; }
    if (e.key === 'Escape') {
      // The Esc that ends pointer lock must not also close the dialog.
      if (pad.armed || performance.now() - pad.lastLockChange < 600) { disarm(); return; }
      if (!pad.strokes.length || confirm('Discard this signature?')) closeSignaturePad();
    }
    return;
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); savePdf(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); $('#fileInput').click(); return; }
  if (inField) return;
  if (e.key === 'Escape') { if (state.placing) stopPlacing(); else select(null); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId) { e.preventDefault(); removeAnnot(state.selectedId); return; }
  if (e.key === 'Enter' && state.selectedId) {
    const a = annotById(state.selectedId);
    if (a && a.type === 'text') { e.preventDefault(); startEditing(a); }
    return;
  }
  const a = annotById(state.selectedId);
  if (a && e.key.startsWith('Arrow')) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const { w: pw, h: ph } = pageSize(a.page);
    if (e.key === 'ArrowLeft') a.x = clamp(a.x - step, 0, pw - a.w);
    if (e.key === 'ArrowRight') a.x = clamp(a.x + step, 0, pw - a.w);
    if (e.key === 'ArrowUp') a.y = clamp(a.y - step, 0, ph - a.h);
    if (e.key === 'ArrowDown') a.y = clamp(a.y + step, 0, ph - a.h);
    state.dirty = true;
    positionAnnot(a);
  }
});

// Drag and drop a PDF anywhere on the window.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  $('#dropVeil').hidden = false;
});
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#dropVeil').hidden = true; });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dropVeil').hidden = true;
  const file = e.dataTransfer && e.dataTransfer.files[0];
  if (file) openFile(file);
});

loadSignatures();
