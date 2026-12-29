// Fill & Sign: rendering and editing of items placed on the page, the floating tool palette, the signature creation dialog, and the saved-signature store.
import { ensureGlyphSetForText } from '../../js/fontContainerMain.js';
import { isFillTextRow } from '../../js/fillSign.js';
import { modeClaimsKeystroke } from './viewerRegistry.js';

// Importing makeIconButton from toolbar.js would close an import cycle, since toolbar.js imports viewer.js and viewer.js imports this module.
const SIG_STORE_KEY = 'scribeSignatures';
const SIG_STORE_MAX_BYTES = 3_000_000;

const editIcon = (inner, w = 1.6) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

/**
 * Wrap SVG in a stroked icon for the palette's desktop buttons at the default toolbar height, where they are 28px.
 * One unit of its 28-unit grid is one pixel, so 2-unit strokes centered on whole units cover whole pixels.
 * @param {string} inner - Path/shape markup.
 * @returns {string} The SVG markup for the icon.
 */
// The svg carries no inline size, since one would override the phone layout's CSS sizing.
const paletteIcon = (inner) => `<svg viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

/**
 * A palette icon button with the app's toolbar-button classes.
 * @param {string} label - Accessible name and tooltip text.
 * @param {string} iconSvg - Inline SVG markup for the button icon.
 * @returns {HTMLSpanElement}
 */
function iconButton(label, iconSvg) {
  const btn = document.createElement('span');
  btn.className = 'cr-icon-button';
  btn.role = 'button';
  btn.tabIndex = 0;
  btn.dataset.tip = label;
  btn.ariaLabel = label;
  btn.innerHTML = iconSvg;
  return btn;
}
const ICON_TEXT = paletteIcon('<path d="M6 7h16M14 7v15"/>');
const ICON_CHECK = paletteIcon('<path d="M6 15l6 6L23 8"/>');
const ICON_CROSS = paletteIcon('<path d="M7 7l14 14M21 7 7 21"/>');
const ICON_SIGN = paletteIcon('<path d="M4 20c3.5-7.6 6.4-11.1 7.9-9.9 1.6 1.2-3.2 9.6-1.4 10.5 1.6.9 4.2-3.5 5.6-3 1.4.5.5 3 2.1 3 1.4 0 2.5-1.4 4.2-1.4"/>');
const ICON_PLUS = editIcon('<path d="M12 5v14M5 12h14"/>');
const ICON_GRIP = editIcon('<circle cx="9" cy="7" r="1.2"/><circle cx="15" cy="7" r="1.2"/><circle cx="9" cy="12" r="1.2"/>'
  + '<circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="17" r="1.2"/><circle cx="15" cy="17" r="1.2"/>', 0);
const ICON_UNDO = paletteIcon('<path d="M9 7 5 11l4 4"/><path d="M5 11h11a6 6 0 0 1 0 12h-5"/>');

// Check/cross mark strokes in a unit box, scaled to the placement box.
const CHECK_STROKES = [[[0.1, 0.55], [0.38, 0.85], [0.9, 0.15]]];
const CROSS_STROKES = [[[0.12, 0.12], [0.88, 0.88]], [[0.88, 0.12], [0.12, 0.88]]];

// Page pixels come from the import raster, whose scale varies by document (300 dpi default, capped at 3500 px wide).
// Placement sizes are therefore in PDF points, scaled to page pixels at draw time.
const CHECK_BOX_PT = 10.56;
const CHECK_STROKE_PT = 1.2;
const SIG_BOX_W_PT = 115.2;
const SIG_BOX_H_PT = 38.4;
const ITEM_MIN_PT = 2.88;

/**
 * Page pixels per PDF point for page `n`, falling back to the 300 dpi import default when the page size or rendered width is unavailable.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @returns {number}
 */
export function pxPerPt(viewer, n) {
  const pts = viewer.doc?.inputData?.pageStats?.[n]?.pageSize;
  const width = viewer.doc?.pageMetrics?.[n]?.dims?.width;
  if (!pts || !pts[0] || !width) return 300 / 72;
  return width / pts[0];
}

export const SIGNATURE_FONTS = [
  { name: 'Alex Brush', file: 'AlexBrush-Regular.woff2' },
  { name: 'Bad Script', file: 'BadScript-Regular.woff2' },
  { name: 'Ms Madi', file: 'MsMadi-Regular.woff2' },
  { name: 'Sacramento', file: 'Sacramento-Regular.woff2' },
];
let fontsLoaded = null;

/**
 * Load the built-in signature fonts once, registering them on the document for both the preview text and canvas rasterization.
 * @returns {Promise<void[]>} Resolves once every font has loaded or failed to load.
 */
function ensureSignatureFonts() {
  if (fontsLoaded) return fontsLoaded;
  fontsLoaded = Promise.all(SIGNATURE_FONTS.map(async (f) => {
    try {
      const buf = await fetch(new URL(`../../fonts/signature/${f.file}`, import.meta.url)).then((r) => r.arrayBuffer());
      const face = new FontFace(f.name, buf);
      await face.load();
      document.fonts.add(face);
    } catch { /* preview falls back to cursive */ }
  }));
  return fontsLoaded;
}

// Saved-signature store: signatures are a user asset, so they live in localStorage rather than in the .scribe file.

/**
 * A signature drawn by hand, saved as stroke polylines.
 * @typedef {Object} SignatureDrawn
 * @property {string} id
 * @property {'draw'} kind
 * @property {Array<Array<[number, number]>>} strokes - Polylines anchored at the origin.
 *   Placement rescales them to the target box, so only their proportions carry over.
 * @property {number} width - Stroke width in the same units as `strokes`.
 */

/**
 * A signature rasterized to a PNG, either typed in a script font or uploaded as an image.
 * `w` and `h` size the placement box, which need not match the PNG's pixel dimensions.
 * @typedef {Object} SignatureRaster
 * @property {string} id
 * @property {'type'|'image'} kind
 * @property {string} png - PNG data URL.
 * @property {number} w
 * @property {number} h
 * @property {string} [text] - The typed text, absent for an uploaded image.
 * @property {string} [font] - The signature font family, absent for an uploaded image.
 */

/**
 * A signature in the saved-signature store.
 * @typedef {SignatureDrawn | SignatureRaster} SignatureAsset
 */

/**
 * The saved signatures, oldest first.
 * @returns {SignatureAsset[]}
 */
export function loadSignatures() {
  try {
    const arr = JSON.parse(localStorage.getItem(SIG_STORE_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

/**
 * Add a signature to the saved-signature store, dropping the oldest entries to fit the size cap.
 * @param {SignatureAsset} sig
 * @returns {boolean} Whether the signature was saved.
 */
export function saveSignature(sig) {
  const arr = loadSignatures();
  arr.push(sig);
  let json = JSON.stringify(arr);
  for (let i = 0; i < 20 && json.length > SIG_STORE_MAX_BYTES && arr.length > 1; i++) {
    arr.shift();
    json = JSON.stringify(arr);
  }
  if (json.length > SIG_STORE_MAX_BYTES) return false;
  try { localStorage.setItem(SIG_STORE_KEY, json); return true; } catch { return false; }
}

export function deleteSignature(id) {
  const arr = loadSignatures().filter((s) => s.id !== id);
  try { localStorage.setItem(SIG_STORE_KEY, JSON.stringify(arr)); } catch { /* ignore */ }
}

// Live items layer and selection.

/**
 * A row the page's items layer shows as a placed item.
 * Either a fill & sign item (drawn ink, a placed image, or typed text) or a stamp annotation read from the PDF.
 * @typedef {AnnotationInk | AnnotationScribeFillSignImage | AnnotationStamp | AnnotationFreeText} FillItemRow
 */

/** @type {WeakMap<object, string | Promise<string>>} The picture of each stamp annotation row alone, as an object URL, or the render under way. */
const stampImageUrls = new WeakMap();

/**
 * The picture of a stamp annotation alone, rendered once per row from the page's source PDF.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @param {AnnotationStamp} row
 * @returns {Promise<string>} An object URL of a transparent PNG the size of the annotation.
 */
export function stampImageUrl(viewer, n, row) {
  const cached = stampImageUrls.get(row);
  if (cached) return Promise.resolve(cached);
  const pending = viewer.doc.images.renderAnnotationImage(n, row.srcRef).then((blob) => {
    const url = URL.createObjectURL(blob);
    stampImageUrls.set(row, url);
    return url;
  });
  stampImageUrls.set(row, pending);
  pending.catch(() => stampImageUrls.delete(row));
  return pending;
}

/** @type {WeakMap<object, {n: number, row: AnnotationStamp}>} Active stamp-annotation drag per viewer. */
const stampDragByViewer = new WeakMap();

/** @type {WeakMap<object, {n: number, row: FillItemRow}>} Selected item per viewer. */
const selectionByViewer = new WeakMap();
/** @type {WeakSet<object>} Viewers whose Fill & Sign palette is open. */
const fillSignOpenViewers = new WeakSet();

/** @type {WeakMap<Element, {n: number, row: FillItemRow}>} Rendered item element -> its row, for right-click targeting. */
const itemElems = new WeakMap();

/**
 * The armed item's placement ghost per viewer, where `n` is the page it currently hovers, or -1 when hidden.
 * @type {WeakMap<object, {el: HTMLDivElement, n: number}>}
 */
const ghostByViewer = new WeakMap();

// Detected fillable areas: printed blanks and empty checkboxes offered as click-to-fill spots while the Fill & Sign palette is open.

/**
 * Detected fill targets per viewer, by page, with the document they were found on.
 * @type {WeakMap<object, {doc: object, byPage: Map<number, Array<Object>>}>}
 */
const fdTargetsByViewer = new WeakMap();

/**
 * The one hover/snap overlay per viewer, registered like the ghost so item re-renders restore it.
 * @type {WeakMap<object, {el: HTMLDivElement, n: number}>}
 */
const fdOverlayByViewer = new WeakMap();

/** Detected fill targets for a page, computed on first use. */
function fdTargets(viewer, n) {
  let cache = fdTargetsByViewer.get(viewer);
  if (!cache || cache.doc !== viewer.doc) {
    const fresh = { doc: viewer.doc, byPage: new Map() };
    cache = fresh;
    fdTargetsByViewer.set(viewer, fresh);
    // Drop the cache when deferred text extraction finishes, since hovering a page before then caches an empty target list.
    // Only attach the callback while `_textReadySettle` is set, because an already-settled `textReady` runs it as a microtask and drops the cache after every pointer move.
    if (viewer.doc?._textReadySettle) viewer.doc.textReady.then(() => { if (fdTargetsByViewer.get(viewer) === fresh) fdTargetsByViewer.delete(viewer); });
  }
  if (!cache.byPage.has(n)) cache.byPage.set(n, viewer.doc?.detectFillTargets?.(n) || []);
  return cache.byPage.get(n);
}

/**
 * Drop cached fill targets for page `n`, or for all pages when `n` is omitted.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {?number} [n]
 */
export function invalidateFillTargets(viewer, n = null) {
  if (n == null) fdTargetsByViewer.delete(viewer);
  else fdTargetsByViewer.get(viewer)?.byPage.delete(n);
}

const FD_OCCUPYING = new Set(['ink', 'scribeFillSignImage', 'stamp', 'freetext', 'field']);

/**
 * Whether a detected target is covered by a placed fill item or a live form field, whose own interactions must win there.
 */
function fdSuppressed(viewer, n, t) {
  for (const row of viewer.doc.annotations.pages[n] || []) {
    const b = row.bbox;
    if (b && FD_OCCUPYING.has(row.type)
      && b.left < t.bbox.right && t.bbox.left < b.right && b.top < t.bbox.bottom && t.bbox.top < b.bottom) return true;
  }
  return false;
}

/**
 * The unsuppressed detected target at page point (x, y), or null.
 * Checkboxes get a generous pad, since a 9 pt box is a tiny pointer target at page zoom.
 */
function fdHitTarget(viewer, n, x, y) {
  const r = pxPerPt(viewer, n);
  for (const t of fdTargets(viewer, n)) {
    const pad = (t.kind === 'checkbox' ? 3 : 1) * r;
    if (x < t.bbox.left - pad || x > t.bbox.right + pad || y < t.bbox.top - pad || y > t.bbox.bottom + pad) continue;
    if (fdSuppressed(viewer, n, t)) continue;
    return t;
  }
  return null;
}

/**
 * Show the detected-spot overlay at a target bbox, or hide it when `spec` is null.
 * The overlay is a hover wash, or the armed ghost's landing ring when `spec.snap`.
 */
function setFdOverlay(viewer, spec) {
  let reg = fdOverlayByViewer.get(viewer);
  if (!spec) {
    if (reg) {
      reg.el.remove();
      reg.n = -1;
    }
    return;
  }
  if (!reg) {
    reg = { el: document.createElement('div'), n: -1 };
    fdOverlayByViewer.set(viewer, reg);
  }
  reg.el.className = spec.snap ? 'scribe-fd-snap' : 'scribe-fd-target';
  reg.el.style.left = `${spec.bbox.left}px`;
  reg.el.style.top = `${spec.bbox.top}px`;
  reg.el.style.width = `${spec.bbox.right - spec.bbox.left}px`;
  reg.el.style.height = `${spec.bbox.bottom - spec.bbox.top}px`;
  reg.n = spec.n;
  const group = viewer.getItemsGroup(spec.n);
  if (group && reg.el.parentNode !== group) group.appendChild(reg.el);
}

/**
 * Placed fill-and-sign item whose rendered element contains `target`, or null.
 * @param {?EventTarget} target
 * @returns {?{n: number, row: FillItemRow}}
 */
export function fillItemFromTarget(target) {
  const el = target instanceof Element ? target.closest('.scribe-item') : null;
  return (el && itemElems.get(el)) || null;
}

/**
 * Select one placed item, re-rendering the previously selected page along with this one.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @param {FillItemRow} row
 */
export function selectFillItem(viewer, n, row) {
  const prev = selectionByViewer.get(viewer);
  selectionByViewer.set(viewer, { n, row });
  viewer._modeSelectionChanged?.();
  if (prev && prev.n !== n) viewer.renderFillItems(prev.n);
  viewer.renderFillItems(n);
}

/**
 * Re-render page `n`'s placed items after they changed, and report the edit to the viewer.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @param {boolean} [wordsChanged=false] - Whether a typed-text item changed the page's words, triggering a refresh of word objects and the selection index.
 */
function refreshItems(viewer, n, wordsChanged = false) {
  viewer.renderFillItems(n);
  // A placed item can cover an unsigned signature field, whose sign-here affordance then drops.
  viewer.renderFormFields(n);
  if (wordsChanged) {
    invalidateFillTargets(viewer, n);
    // Skip `renderWords` for unrendered pages so they are not eagerly built and pinned.
    if (viewer.textGroupsRenderIndices.includes(n)) viewer.renderWords(n);
    else {
      viewer._wordObjs[n] = [];
      viewer._wordObjMaps[n] = null;
    }
    if (viewer.textSel) {
      viewer.textSel.invalidatePage(n);
      // Clear any selection on the page instead of redrawing it, since changing lifted words shifts character offsets onto different text.
      if (viewer.textSel.pages().has(n)) viewer.textSel.clear();
    }
    // Loading a wider glyph set re-runs `syncFillText` on typed items, leaving the rendered items and words above out of date.
    const { doc } = viewer;
    const typed = (doc.annotations.pages[n] || []).filter(isFillTextRow).map((row) => row.contents).join('');
    ensureGlyphSetForText(typed, doc).then((changed) => {
      if (changed && viewer.doc === doc) refreshItems(viewer, n, true);
    }, (err) => console.error(err));
  }
  if (viewer._rebuildCommentsPanel) viewer._rebuildCommentsPanel();
  viewer.annotationsEdited(n);
  if (viewer.onEditCallback) viewer.onEditCallback();
}

/**
 * The viewer's selected placed item, or null when nothing is selected.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @returns {?{n: number, row: FillItemRow}}
 */
export function selectedFillItem(viewer) {
  return selectionByViewer.get(viewer) || null;
}

/**
 * Clear the viewer's item selection, re-rendering the page that held it.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function deselectFillItem(viewer) {
  const sel = selectionByViewer.get(viewer);
  if (!sel) return;
  selectionByViewer.delete(viewer);
  viewer._modeSelectionChanged?.();
  viewer.renderFillItems(sel.n);
}

/**
 * Delete the viewer's selected item from the page's annotations.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @returns {boolean} Whether an item was selected to delete.
 */
export function deleteSelectedFillItem(viewer) {
  const sel = selectionByViewer.get(viewer);
  if (!sel) return false;
  const doc = viewer.doc;
  const isText = sel.row.type === 'freetext' && isFillTextRow(sel.row);
  const contents = sel.row.contents;
  // A typed-text item's lifted words go with it.
  if (isText) {
    sel.row.contents = '';
    doc.syncFillText(sel.n, sel.row);
  }
  const rows = doc.annotations.pages[sel.n] || [];
  const idx = rows.indexOf(sel.row);
  // The row that followed marks the place, since rows read from the PDF later go in ahead of it and shift every index.
  const follower = idx >= 0 ? rows[idx + 1] : undefined;
  if (idx >= 0) rows.splice(idx, 1);
  // An array snapshot cannot undo this: a typed-text row's lifted words only sweep and regenerate through the sync path.
  if (idx >= 0) {
    const { n, row } = sel;
    doc.docHistory.record({
      surface: 'annot',
      label: 'Deleted item',
      undo: () => {
        const cur = doc.annotations.pages[n] || [];
        const at = follower ? cur.indexOf(follower) : -1;
        cur.splice(at >= 0 ? at : cur.length, 0, row);
        if (isText) {
          row.contents = contents;
          doc.syncFillText(n, row);
        }
        return [n];
      },
      redo: () => {
        if (isText) {
          row.contents = '';
          doc.syncFillText(n, row);
        }
        const cur = doc.annotations.pages[n] || [];
        const i = cur.indexOf(row);
        if (i >= 0) cur.splice(i, 1);
        return [n];
      },
    });
  }
  selectionByViewer.delete(viewer);
  viewer._modeSelectionChanged?.();
  // The page raster paints a stamp annotation, so a deleted one leaves the page only through a render.
  if (sel.row.type === 'stamp') viewer.refreshPageRaster(sel.n);
  refreshItems(viewer, sel.n, isText);
  return true;
}

// Typed-text in-place editor.

const FILL_TEXT_PT = 11;

/** @typedef {import('../../js/containers/scribeDoc.js').DocHistoryEntry} DocHistoryEntry */

/** @type {WeakMap<object, {n: number, row: AnnotationFreeText, el: HTMLDivElement, onOutside: (e: Event) => void, added: ?DocHistoryEntry}>} Open editor per viewer. */
const editingByViewer = new WeakMap();

/**
 * Commit and close the open typed-text editor.
 * Deletes the row when the text is empty.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function closeFillTextEditor(viewer) {
  const editing = editingByViewer.get(viewer);
  if (!editing) return;
  editingByViewer.delete(viewer);
  document.removeEventListener('pointerdown', editing.onOutside, true);
  const contents = (editing.el.isConnected ? editing.el.innerText : editing.row.contents).replace(/\s+$/, '');
  editing.el.remove();
  const { n, row, added } = editing;
  const { doc } = viewer;
  const history = doc.docHistory;
  if (contents.trim().length === 0) {
    if (!added) {
      selectionByViewer.set(viewer, { n, row });
      deleteSelectedFillItem(viewer);
      return;
    }
    if (history.undoStack[history.undoStack.length - 1] === added) history.undoStack.pop();
    row.contents = '';
    doc.syncFillText(n, row);
    const rows = doc.annotations.pages[n] || [];
    const idx = rows.indexOf(row);
    if (idx >= 0) rows.splice(idx, 1);
    const sel = selectionByViewer.get(viewer);
    if (sel && sel.row === row) selectionByViewer.delete(viewer);
    viewer._modeSelectionChanged?.();
    refreshItems(viewer, n);
    return;
  }
  selectionByViewer.set(viewer, { n, row });
  viewer._modeSelectionChanged?.();
  if (contents === row.contents) {
    viewer.renderFillItems(n);
    return;
  }
  const prevContents = row.contents;
  const prevBbox = { ...row.bbox };
  row.contents = contents;
  doc.syncFillText(n, row, prevBbox);
  if (!added) {
    const nextBbox = { ...row.bbox };
    history.record({
      surface: 'annot',
      label: 'Edited text',
      undo: () => {
        const leaving = { ...row.bbox };
        row.contents = prevContents;
        row.bbox = { ...prevBbox };
        doc.syncFillText(n, row, leaving);
        return [n];
      },
      redo: () => {
        const leaving = { ...row.bbox };
        row.contents = contents;
        row.bbox = { ...nextBbox };
        doc.syncFillText(n, row, leaving);
        return [n];
      },
    });
  }
  refreshItems(viewer, n, true);
}

/**
 * Open the in-place editor over a typed-text row.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @param {AnnotationFreeText} row
 * @param {?DocHistoryEntry} [added] - Placement undo entry when `row` was just placed.
 */
export function openFillTextEditor(viewer, n, row, added = null) {
  closeFillTextEditor(viewer);
  const group = viewer.getItemsGroup(n);
  if (!group) return;
  selectionByViewer.delete(viewer);
  viewer._modeSelectionChanged?.();
  const ed = document.createElement('div');
  ed.className = 'scribe-item scribe-item-text scribe-item-text-editing';
  try {
    ed.contentEditable = 'plaintext-only';
  } catch {
    ed.contentEditable = 'true';
  }
  ed.style.left = `${row.bbox.left}px`;
  ed.style.top = `${row.bbox.top}px`;
  ed.style.fontSize = `${row.fontSize}px`;
  ed.style.minWidth = `${row.fontSize}px`;
  ed.style.minHeight = `${row.fontSize * 1.2}px`;
  ed.innerText = row.contents || '';
  ed.addEventListener('input', () => {
    ensureGlyphSetForText(ed.innerText, viewer.doc).catch((err) => console.error(err));
  });
  ed.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeFillTextEditor(viewer);
    }
  });
  // This capture-phase handler does not consume the press, so clicking another item mid-edit commits this editor first and selects that item second.
  const onOutside = (e) => {
    if (e.target instanceof Node && ed.contains(e.target)) return;
    closeFillTextEditor(viewer);
  };
  const editing = {
    n, row, el: ed, onOutside, added,
  };
  editingByViewer.set(viewer, editing);
  // renderPageFillItems replaces the layer's children, so the editor is appended after it.
  renderPageFillItems(viewer, n);
  group.appendChild(ed);
  document.addEventListener('pointerdown', onOutside, true);
  ed.focus();
  const range = document.createRange();
  range.selectNodeContents(ed);
  range.collapse(false);
  const domSel = window.getSelection();
  domSel?.removeAllRanges();
  domSel?.addRange(range);
}

/**
 * Render (or re-render) page n's fill & sign items and freetext/shape comment rows into the page's items layer.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 */
export function renderPageFillItems(viewer, n) {
  const editing = editingByViewer.get(viewer);
  // A redraw would take an open editor and its unsaved text off the page, and closing the editor redraws the items.
  if (editing?.n === n && editing.el.isConnected) return;
  const live = viewer.opt.enableForms;
  const drawn = document.createDocumentFragment();
  // Shapes and text boxes use as-scanned page coordinates, so rotate this container by the same deskew angle as the page raster.
  const marks = document.createElement('div');
  marks.style.cssText = 'position:absolute;inset:0';
  const skew = viewer.imageCache._displayRotation(n) - (viewer.doc.pageMetrics[n].rotation || 0);
  // Firefox shifts text by part of a pixel under any transform, `rotate(0deg)` included.
  if (skew) marks.style.transform = `rotate(${skew}deg)`;
  const rows = viewer.doc.annotations.pages[n] || [];
  const sel = selectionByViewer.get(viewer);
  const svgNS = 'http://www.w3.org/2000/svg';

  for (const row of rows) {
    // A typed-text row whose editor is open is represented by the editor, not the item.
    if (editing && editing.row === row) continue;
    // A PDF stamp annotation is already rendered in the page image, so it only needs an overlay element when interactive.
    if (row.type === 'stamp' && !live) continue;
    const isFillText = row.type === 'freetext' && isFillTextRow(row);
    if (row.type === 'ink' || row.type === 'scribeFillSignImage' || row.type === 'stamp' || isFillText) {
      const el = document.createElement('div');
      el.className = 'scribe-item';
      el.style.left = `${row.bbox.left}px`;
      el.style.top = `${row.bbox.top}px`;
      el.style.width = `${row.bbox.right - row.bbox.left}px`;
      el.style.height = `${row.bbox.bottom - row.bbox.top}px`;
      // The pad and selection frame read these to stop shrinking below their 26 screen px floor.
      el.style.setProperty('--scribe-item-w', `${row.bbox.right - row.bbox.left}px`);
      el.style.setProperty('--scribe-item-h', `${row.bbox.bottom - row.bbox.top}px`);
      if (isFillText) {
        el.classList.add('scribe-item-text');
        el.style.fontSize = `${row.fontSize}px`;
        el.textContent = row.contents || '';
      } else if (row.type === 'ink') {
        const w = row.bbox.right - row.bbox.left;
        const h = row.bbox.bottom - row.bbox.top;
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        svg.setAttribute('class', 'scribe-item-ink');
        for (const stroke of row.strokes) {
          const path = document.createElementNS(svgNS, 'path');
          let d = '';
          for (let p = 0; p < stroke.length; p++) {
            d += `${p === 0 ? 'M' : 'L'}${stroke[p][0] - row.bbox.left} ${stroke[p][1] - row.bbox.top}`;
          }
          if (stroke.length === 1) d += `L${stroke[0][0] - row.bbox.left} ${stroke[0][1] - row.bbox.top}`;
          path.setAttribute('d', d);
          path.setAttribute('stroke', row.color || '#000000');
          path.setAttribute('stroke-width', String(row.width));
          svg.appendChild(path);
        }
        el.appendChild(svg);
      } else if (row.type === 'scribeFillSignImage') {
        const img = document.createElement('img');
        img.className = 'scribe-item-img';
        img.src = row.imageData;
        img.draggable = false;
        el.appendChild(img);
      } else if (row.type === 'stamp') {
        // At rest the page raster paints the stamp annotation; mount its image only during an active drag while the raster omits it.
        const url = stampImageUrls.get(row);
        const dragged = stampDragByViewer.get(viewer)?.row === row;
        if (typeof url !== 'string') stampImageUrl(viewer, n, row).then(() => { if (stampDragByViewer.get(viewer)?.row === row) renderPageFillItems(viewer, n); }).catch(() => {});
        else if (dragged) {
          const img = document.createElement('img');
          img.className = 'scribe-item-img';
          img.src = url;
          img.draggable = false;
          el.appendChild(img);
        }
      }
      if (!live) {
        el.style.pointerEvents = 'none';
        drawn.appendChild(el);
        continue;
      }
      const pad = document.createElement('div');
      pad.className = 'scribe-item-pad';
      el.appendChild(pad);
      if (sel && sel.row === row) {
        el.classList.add('scribe-item-sel');
        const frame = document.createElement('div');
        frame.className = 'scribe-item-frame';
        for (const corner of ['nw', 'ne', 'sw', 'se']) {
          const dot = document.createElement('div');
          dot.className = `scribe-item-dot scribe-item-dot-${corner}`;
          dot.dataset.corner = corner;
          frame.appendChild(dot);
        }
        el.appendChild(frame);
      }
      wireItemPointer(viewer, n, row, el);
      itemElems.set(el, { n, row });
      drawn.appendChild(el);
      continue;
    }

    if (row.type === 'freetext') {
      const el = document.createElement('div');
      el.className = 'scribe-item-freetext';
      el.style.left = `${row.bbox.left}px`;
      el.style.top = `${row.bbox.top}px`;
      el.style.width = `${row.bbox.right - row.bbox.left}px`;
      el.style.minHeight = `${row.bbox.bottom - row.bbox.top}px`;
      el.style.fontSize = `${row.fontSize}px`;
      el.style.color = row.textColor || '#000000';
      if (row.fillColor) el.style.background = row.fillColor;
      el.style.opacity = String(row.opacity ?? 1);
      el.textContent = row.contents || '';
      marks.appendChild(el);
    } else if (row.type === 'square' || row.type === 'circle') {
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('class', 'scribe-item-shape');
      const w = row.bbox.right - row.bbox.left;
      const h = row.bbox.bottom - row.bbox.top;
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      svg.style.left = `${row.bbox.left}px`;
      svg.style.top = `${row.bbox.top}px`;
      svg.style.width = `${w}px`;
      svg.style.height = `${h}px`;
      const bw = row.borderWidth ?? 1;
      const shape = row.type === 'square'
        ? document.createElementNS(svgNS, 'rect')
        : document.createElementNS(svgNS, 'ellipse');
      if (row.type === 'square') {
        shape.setAttribute('x', String(bw / 2));
        shape.setAttribute('y', String(bw / 2));
        shape.setAttribute('width', String(Math.max(0, w - bw)));
        shape.setAttribute('height', String(Math.max(0, h - bw)));
      } else {
        shape.setAttribute('cx', String(w / 2));
        shape.setAttribute('cy', String(h / 2));
        shape.setAttribute('rx', String(Math.max(0, w / 2 - bw / 2)));
        shape.setAttribute('ry', String(Math.max(0, h / 2 - bw / 2)));
      }
      shape.setAttribute('stroke', row.borderColor || '#ff0000');
      shape.setAttribute('stroke-width', String(bw));
      shape.setAttribute('fill', row.fillColor || 'none');
      shape.setAttribute('opacity', String(row.opacity ?? 1));
      svg.appendChild(shape);
      marks.appendChild(svg);
    } else if (row.type === 'line' && Array.isArray(row.points)) {
      const [x1, y1, x2, y2] = row.points;
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const w = Math.max(1, Math.abs(x2 - x1));
      const h = Math.max(1, Math.abs(y2 - y1));
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('class', 'scribe-item-shape');
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      svg.style.left = `${left}px`;
      svg.style.top = `${top}px`;
      svg.style.width = `${w}px`;
      svg.style.height = `${h}px`;
      const line = document.createElementNS(svgNS, 'line');
      line.setAttribute('x1', String(x1 - left));
      line.setAttribute('y1', String(y1 - top));
      line.setAttribute('x2', String(x2 - left));
      line.setAttribute('y2', String(y2 - top));
      line.setAttribute('stroke', row.borderColor || '#ff0000');
      line.setAttribute('stroke-width', String(row.borderWidth ?? 1));
      line.setAttribute('opacity', String(row.opacity ?? 1));
      svg.appendChild(line);
      marks.appendChild(svg);
    } else if ((row.type === 'polygon' || row.type === 'polyline') && Array.isArray(row.vertices)) {
      const xs = row.vertices.filter((_, i) => i % 2 === 0);
      const ys = row.vertices.filter((_, i) => i % 2 === 1);
      const left = Math.min(...xs);
      const top = Math.min(...ys);
      const w = Math.max(1, Math.max(...xs) - left);
      const h = Math.max(1, Math.max(...ys) - top);
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('class', 'scribe-item-shape');
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      svg.style.left = `${left}px`;
      svg.style.top = `${top}px`;
      svg.style.width = `${w}px`;
      svg.style.height = `${h}px`;
      const poly = document.createElementNS(svgNS, row.type === 'polygon' ? 'polygon' : 'polyline');
      poly.setAttribute('points', xs.map((x, i) => `${x - left},${ys[i] - top}`).join(' '));
      poly.setAttribute('stroke', row.borderColor || '#ff0000');
      poly.setAttribute('stroke-width', String(row.borderWidth ?? 1));
      poly.setAttribute('fill', row.type === 'polygon' ? (row.fillColor || 'none') : 'none');
      poly.setAttribute('opacity', String(row.opacity ?? 1));
      svg.appendChild(poly);
      marks.appendChild(svg);
    }
  }

  if (marks.hasChildNodes()) drawn.prepend(marks);
  const ghost = ghostByViewer.get(viewer);
  if (ghost && ghost.n === n) drawn.appendChild(ghost.el);
  const fdOv = fdOverlayByViewer.get(viewer);
  if (fdOv && fdOv.n === n) drawn.appendChild(fdOv.el);
  if (drawn.hasChildNodes() || viewer._itemGroups[n]) viewer.getItemsGroup(n)?.replaceChildren(drawn);
}

/**
 * Wire pointer gestures on a placed item.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @param {FillItemRow} row
 * @param {HTMLDivElement} el
 */
function wireItemPointer(viewer, n, row, el) {
  el.addEventListener('pointerdown', (down) => {
    if (down.button !== 0) return;
    down.stopPropagation();
    const corner = down.target instanceof HTMLElement ? down.target.dataset.corner : null;
    const startX = down.clientX;
    const startY = down.clientY;
    const dragPx = down.pointerType === 'touch' ? 10 : 3;
    const startBbox = { ...row.bbox };
    const startFontSize = row.type === 'freetext' ? row.fontSize : 0;
    const startStrokes = row.type === 'ink' ? row.strokes.map((s) => s.map(([x, y]) => /** @type {[number, number]} */ ([x, y]))) : null;
    const rect = el.getBoundingClientRect();
    const pxPerClient = (startBbox.right - startBbox.left) / Math.max(1, rect.width);
    const pageDims = row.type === 'stamp' ? viewer.doc.pageMetrics[n]?.dims : null;
    let moved = false;

    const onMove = (mv) => {
      let dx = (mv.clientX - startX) * pxPerClient;
      let dy = (mv.clientY - startY) * pxPerClient;
      if (!moved && Math.hypot(mv.clientX - startX, mv.clientY - startY) < dragPx) return;
      if (!moved && row.type === 'stamp') {
        // Hide the stamp annotation only past the drag threshold so a plain click triggers no page re-render.
        stampDragByViewer.set(viewer, { n, row });
        viewer.doc.images.setHiddenStamps(n, [row.srcRef]);
        viewer.refreshPageRaster(n);
      }
      moved = true;
      if (selectionByViewer.get(viewer)?.row !== row) {
        selectionByViewer.set(viewer, { n, row });
        viewer._modeSelectionChanged?.();
      }
      if (!corner) {
        if (pageDims) {
          dx = Math.max(-startBbox.left, Math.min(pageDims.width - startBbox.right, dx));
          dy = Math.max(-startBbox.top, Math.min(pageDims.height - startBbox.bottom, dy));
        }
        // A fresh box each move, since the undo entry recorded at the drop holds the row's box by reference.
        row.bbox = {
          left: startBbox.left + dx, top: startBbox.top + dy, right: startBbox.right + dx, bottom: startBbox.bottom + dy,
        };
        if (row.type === 'ink' && startStrokes) row.strokes = startStrokes.map((s) => s.map(([x, y]) => [x + dx, y + dy]));
      } else {
        const minSize = ITEM_MIN_PT * pxPerPt(viewer, n);
        const startW = startBbox.right - startBbox.left;
        const startH = startBbox.bottom - startBbox.top;
        const anchorX = corner.includes('w') ? startBbox.right : startBbox.left;
        const anchorY = corner.includes('n') ? startBbox.bottom : startBbox.top;
        const movingX = (corner.includes('w') ? startBbox.left : startBbox.right) + dx;
        const movingY = (corner.includes('n') ? startBbox.top : startBbox.bottom) + dy;
        let s = Math.max(Math.abs(movingX - anchorX) / startW, Math.abs(movingY - anchorY) / startH);
        if (pageDims) {
          s = Math.min(s, (corner.includes('w') ? anchorX : pageDims.width - anchorX) / startW, (corner.includes('n') ? anchorY : pageDims.height - anchorY) / startH);
        }
        const newW = startW * s;
        const newH = startH * s;
        if (newW < minSize || newH < minSize) return;
        const newLeft = corner.includes('w') ? anchorX - newW : anchorX;
        const newTop = corner.includes('n') ? anchorY - newH : anchorY;
        row.bbox = {
          left: newLeft, top: newTop, right: newLeft + newW, bottom: newTop + newH,
        };
        if (row.type === 'ink' && startStrokes) {
          row.strokes = startStrokes.map((st) => st.map(([x, y]) => [
            newLeft + (x - startBbox.left) * s,
            newTop + (y - startBbox.top) * s,
          ]));
        }
        if (row.type === 'freetext') row.fontSize = startFontSize * s;
      }
      renderPageFillItems(viewer, n);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) {
        const isText = row.type === 'freetext' && isFillTextRow(row);
        if (isText) {
          // A typed-text item's lifted words move through the sync path, which a field-level undo entry would not replay.
          viewer.doc.syncFillText(n, row, startBbox);
          const endBbox = { ...row.bbox };
          const endFontSize = row.fontSize;
          viewer.doc.docHistory.record({
            surface: 'annot',
            label: 'Moved item',
            undo: () => {
              const leaving = { ...row.bbox };
              row.bbox = { ...startBbox };
              row.fontSize = startFontSize;
              viewer.doc.syncFillText(n, row, leaving);
              return [n];
            },
            redo: () => {
              const leaving = { ...row.bbox };
              row.bbox = { ...endBbox };
              row.fontSize = endFontSize;
              viewer.doc.syncFillText(n, row, leaving);
              return [n];
            },
          });
        } else {
          // Restore pre-drag geometry first so recordAnnotFields snapshots startBbox before applying the final geometry.
          const endBbox = row.bbox;
          const endStrokes = row.type === 'ink' ? row.strokes : null;
          row.bbox = { ...startBbox };
          if (row.type === 'ink' && startStrokes) row.strokes = startStrokes;
          viewer.doc.docHistory.recordAnnotFields([row], ['bbox', 'strokes'], [n], row.type === 'stamp' ? 'Moved stamp annotation' : 'Moved item', () => {
            row.bbox = { ...endBbox };
            if (row.type === 'ink' && endStrokes) row.strokes = endStrokes;
          });
        }
        if (row.type === 'stamp') {
          viewer.doc.images.setHiddenStamps(n, null);
          viewer.refreshPageRaster(n).then(() => {
            if (stampDragByViewer.get(viewer)?.row !== row) return;
            stampDragByViewer.delete(viewer);
            viewer.renderFillItems(n);
          });
        }
        refreshItems(viewer, n, isText);
      } else if (row.type === 'freetext' && isFillTextRow(row) && selectionByViewer.get(viewer)?.row === row
        && !(viewer._phoneUi && fillSignOpenViewers.has(viewer))) {
        // Clicking an already-selected typed-text item opens the editor without a double-click window, matching Edit Text.
        // In the phone UI with Fill & Sign open, the docked bar opens the editor, so tapping only selects.
        openFillTextEditor(viewer, n, row);
      } else {
        selectFillItem(viewer, n, row);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

// Placement.

/**
 * Fit a `w` by `h` box into `boxW` by `boxH`, preserving aspect ratio.
 * @param {number} w
 * @param {number} h
 * @param {number} boxW
 * @param {number} boxH
 * @returns {{w: number, h: number}}
 */
function fitInto(w, h, boxW, boxH) {
  const s = Math.min(boxW / Math.max(1, w), boxH / Math.max(1, h));
  return { w: w * s, h: h * s };
}

/**
 * Place a saved signature asset centered in a page rect, or at a default size centered on the rect's top-left when it spans zero area.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @param {SignatureAsset} asset
 * @param {bbox} rect - Target area in page coordinates.
 * @returns {AnnotationInk|AnnotationScribeFillSignImage} The created annotation row.
 */
export function placeSignatureAsset(viewer, n, asset, rect) {
  const natural = asset.kind === 'draw'
    ? {
      w: Math.max(...asset.strokes.flat().map((p) => p[0])) + asset.width,
      h: Math.max(...asset.strokes.flat().map((p) => p[1])) + asset.width,
    }
    : { w: asset.w, h: asset.h };
  const r = pxPerPt(viewer, n);
  const boxW = rect.right - rect.left || SIG_BOX_W_PT * r;
  const boxH = rect.bottom - rect.top || SIG_BOX_H_PT * r;
  const { w, h } = fitInto(natural.w, natural.h, boxW, boxH);
  const cx = (rect.left + rect.right) / 2 || rect.left;
  const cy = (rect.top + rect.bottom) / 2 || rect.top;
  const left = cx - w / 2;
  const top = cy - h / 2;
  let row;
  if (asset.kind === 'draw') {
    const s = w / natural.w;
    row = viewer.doc.addInk(n, {
      strokes: asset.strokes.map((st) => st.map(([x, y]) => [left + x * s, top + y * s])),
      width: Math.max(0.36 * r, asset.width * s),
      color: '#101010',
    });
  } else {
    row = viewer.doc.addScribeFillSignImage(n, {
      bbox: {
        left, top, right: left + w, bottom: top + h,
      },
      imageData: asset.png,
    });
  }
  selectionByViewer.set(viewer, { n, row });
  refreshItems(viewer, n);
  return row;
}

/**
 * Sign an unsigned signature field: place the most recently saved signature into its rect, or open the creation dialog first when none is saved yet.
 * @param {import('../basic-viewer/pdf-viewer.js').ScribePDFViewer} app
 * @param {number} n
 * @param {AnnotationField} fieldRow
 */
export function signIntoField(app, n, fieldRow) {
  const sigs = loadSignatures();
  const place = (asset) => placeSignatureAsset(app.scribe, n, asset, fieldRow.bbox);
  if (sigs.length > 0) place(sigs[sigs.length - 1]);
  else openSignatureDialog(app, place);
}

// Floating pill palette and arming.

/**
 * Build the Fill & Sign palette and its behaviors for one app instance.
 * @param {import('../basic-viewer/pdf-viewer.js').ScribePDFViewer} app
 * @returns {{ elem: HTMLDivElement, viewer: import('../viewer.js').ScribeViewer, show: () => void, hide: () => void, isOpen: () => boolean, destroy: () => void }}
 */
export function createFillSignPalette(app) {
  const viewer = app.scribe;
  const pal = document.createElement('div');
  pal.className = 'scribe-fs-pal';
  pal.style.display = 'none';

  const grip = document.createElement('span');
  grip.className = 'scribe-fs-grip';
  grip.innerHTML = ICON_GRIP;
  pal.appendChild(grip);

  const undoBtn = iconButton('Undo', ICON_UNDO);
  undoBtn.classList.add('scribe-fs-undo');
  undoBtn.addEventListener('click', () => {
    if (!undoBtn.classList.contains('disabled')) app._doUndo?.(false);
  });
  app._fsUndoBtn = undoBtn;
  const textBtn = iconButton('Add text', ICON_TEXT);
  const checkBtn = iconButton('Add a check mark', ICON_CHECK);
  const crossBtn = iconButton('Add a cross mark', ICON_CROSS);
  const signBtn = iconButton('Add your signature', ICON_SIGN);
  // The labels show only in the phone UI, where the palette is a docked tool bar.
  for (const [btn, lbl] of [[textBtn, 'Text'], [checkBtn, 'Check'], [crossBtn, 'Cross'], [signBtn, 'Sign']]) {
    const s = document.createElement('span');
    s.className = 'scribe-fs-lbl';
    s.textContent = lbl;
    btn.appendChild(s);
  }
  pal.append(undoBtn, textBtn, checkBtn, crossBtn, signBtn);

  /** @type {null | {kind: 'text'|'check'|'cross'} | {kind: 'sig', asset: SignatureAsset}} */
  let armed = null;
  // Placement ghost: the armed item previewed under the cursor at the size a click would place it.
  /** @type {?HTMLDivElement} */
  let ghostElem = null;
  /** @type {?{el: HTMLDivElement, n: number}} */
  let ghostReg = null;
  let ghostPtW = 0;
  let ghostPtH = 0;
  const syncArmed = () => {
    textBtn.classList.toggle('active', armed?.kind === 'text');
    checkBtn.classList.toggle('active', armed?.kind === 'check');
    crossBtn.classList.toggle('active', armed?.kind === 'cross');
    signBtn.classList.toggle('active', armed?.kind === 'sig');
    viewer.elem?.classList.toggle('scribe-fs-armed', !!armed);
    // The selection engine writes a hover-derived inline cursor that beats the stylesheet rule, so the armed crosshair also goes through its cursorOverride.
    if (viewer.textSel) {
      if (armed) viewer.textSel.cursorOverride = 'crosshair';
      else if (viewer.textSel.cursorOverride === 'crosshair') viewer.textSel.cursorOverride = null;
    }
    ghostElem?.remove();
    ghostElem = null;
    ghostReg = null;
    ghostByViewer.delete(viewer);
    if (!armed) return;
    ghostElem = document.createElement('div');
    ghostElem.className = 'scribe-item scribe-item-ghost';
    ghostReg = { el: ghostElem, n: -1 };
    ghostByViewer.set(viewer, ghostReg);
    if (armed.kind === 'text') {
      ghostPtW = FILL_TEXT_PT * 0.8;
      ghostPtH = FILL_TEXT_PT * 1.2;
      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('viewBox', `0 0 ${ghostPtW} ${ghostPtH}`);
      svg.setAttribute('class', 'scribe-item-ink');
      const path = document.createElementNS(svgNS, 'path');
      path.setAttribute('d', `M${ghostPtW / 2} 0.8V${ghostPtH - 0.8}`
        + `M${ghostPtW / 2 - 1.6} 0.8h3.2M${ghostPtW / 2 - 1.6} ${ghostPtH - 0.8}h3.2`);
      path.setAttribute('stroke', '#1c62d4');
      path.setAttribute('stroke-width', '0.9');
      svg.appendChild(path);
      ghostElem.appendChild(svg);
    } else if (armed.kind === 'sig' && armed.asset.kind !== 'draw') {
      ({ w: ghostPtW, h: ghostPtH } = fitInto(armed.asset.w, armed.asset.h, SIG_BOX_W_PT, SIG_BOX_H_PT));
      const img = document.createElement('img');
      img.className = 'scribe-item-img';
      img.src = armed.asset.png;
      img.draggable = false;
      ghostElem.appendChild(img);
    } else {
      let strokes;
      let width;
      let vbW;
      let vbH;
      if (armed.kind === 'sig' && armed.asset.kind === 'draw') {
        strokes = armed.asset.strokes;
        width = armed.asset.width;
        vbW = Math.max(...strokes.flat().map((p) => p[0])) + width;
        vbH = Math.max(...strokes.flat().map((p) => p[1])) + width;
        ({ w: ghostPtW, h: ghostPtH } = fitInto(vbW, vbH, SIG_BOX_W_PT, SIG_BOX_H_PT));
      } else {
        strokes = (armed.kind === 'check' ? CHECK_STROKES : CROSS_STROKES)
          .map((s) => s.map(([x, y]) => [x * CHECK_BOX_PT, y * CHECK_BOX_PT]));
        width = CHECK_STROKE_PT;
        vbW = CHECK_BOX_PT;
        vbH = CHECK_BOX_PT;
        ghostPtW = CHECK_BOX_PT;
        ghostPtH = CHECK_BOX_PT;
      }
      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('viewBox', `0 0 ${vbW} ${vbH}`);
      svg.setAttribute('class', 'scribe-item-ink');
      for (const s of strokes) {
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', s.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join(''));
        path.setAttribute('stroke', '#101010');
        path.setAttribute('stroke-width', String(width));
        svg.appendChild(path);
      }
      ghostElem.appendChild(svg);
    }
  };
  const disarm = () => { armed = null; syncArmed(); };

  textBtn.addEventListener('click', () => { armed = armed?.kind === 'text' ? null : { kind: 'text' }; syncArmed(); closeMenu(); });
  checkBtn.addEventListener('click', () => { armed = armed?.kind === 'check' ? null : { kind: 'check' }; syncArmed(); closeMenu(); });
  crossBtn.addEventListener('click', () => { armed = armed?.kind === 'cross' ? null : { kind: 'cross' }; syncArmed(); closeMenu(); });

  // Signature menu: saved signatures + create.
  let menu = null;
  const closeMenu = () => { menu?.remove(); menu = null; };
  const armSig = (sig) => { armed = { kind: 'sig', asset: sig }; syncArmed(); closeMenu(); };
  const openMenu = () => {
    closeMenu();
    menu = document.createElement('div');
    menu.className = 'scribe-fs-menu';
    const sigs = loadSignatures();
    for (const sig of sigs) {
      const it = document.createElement('div');
      it.className = 'scribe-fs-menu-item';
      const prev = document.createElement('span');
      prev.className = 'scribe-fs-menu-prev';
      if (sig.kind === 'draw') {
        const xs = sig.strokes.flat().map((p) => p[0]);
        const ys = sig.strokes.flat().map((p) => p[1]);
        const w = Math.max(...xs) + sig.width;
        const h = Math.max(...ys) + sig.width;
        prev.innerHTML = `<svg viewBox="0 0 ${w} ${h}">${sig.strokes.map((s) => `<path d="${s.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join('')}" fill="none" stroke="#101010" stroke-width="${sig.width}" stroke-linecap="round" stroke-linejoin="round"/>`).join('')}</svg>`;
      } else {
        prev.innerHTML = `<img src="${sig.png}" alt="">`;
      }
      it.appendChild(prev);
      const del = document.createElement('span');
      del.className = 'scribe-fs-menu-del';
      del.textContent = '×';
      del.dataset.tip = 'Delete this signature';
      del.ariaLabel = 'Delete this signature';
      del.addEventListener('click', (e) => { e.stopPropagation(); deleteSignature(sig.id); openMenu(); });
      it.appendChild(del);
      it.addEventListener('click', () => armSig(sig));
      menu.appendChild(it);
    }
    const add = document.createElement('div');
    add.className = 'scribe-fs-menu-item scribe-fs-menu-add';
    add.innerHTML = `<span class="scribe-fs-menu-ic">${ICON_PLUS}</span>Add signature…`;
    add.addEventListener('click', () => {
      closeMenu();
      openSignatureDialog(app, (sig) => { armed = { kind: 'sig', asset: sig }; syncArmed(); });
    });
    menu.appendChild(add);
    pal.appendChild(menu);
    if (pal.closest('.scribe-phone')) {
      const palR = pal.getBoundingClientRect();
      const sigR = signBtn.getBoundingClientRect();
      menu.style.right = `${Math.max(6, palR.right - sigR.right - 4)}px`;
    }
  };
  signBtn.addEventListener('click', () => {
    if (armed?.kind === 'sig') { disarm(); closeMenu(); return; }
    if (menu) closeMenu(); else openMenu();
  });

  /**
   * Add a check or cross mark scaled to fill a square placement box on page n.
   * @param {number} n
   * @param {'check'|'cross'} kind
   * @param {number} left Box left edge in page pixels.
   * @param {number} top Box top edge in page pixels.
   * @param {number} side Box side length in page pixels.
   */
  const placeMarkInSquare = (n, kind, left, top, side) => {
    const unit = kind === 'cross' ? CROSS_STROKES : CHECK_STROKES;
    viewer.doc.addInk(n, {
      strokes: unit.map((s) => s.map(([x, y]) => [left + x * side, top + y * side])),
      width: (CHECK_STROKE_PT / CHECK_BOX_PT) * side,
      color: '#101010',
    });
    refreshItems(viewer, n);
    // On the phone the mark lands under the finger, so a pulse ring is the visible receipt.
    // The pulse is appended after the re-render, which replaces the group's children.
    if (viewer._phoneUi) {
      const group = viewer.getItemsGroup(n);
      if (group) {
        const pulse = document.createElement('div');
        pulse.className = 'scribe-item-pulse';
        pulse.style.left = `${left + side / 2}px`;
        pulse.style.top = `${top + side / 2}px`;
        group.appendChild(pulse);
        setTimeout(() => pulse.remove(), 700);
      }
    }
  };

  /**
   * The nearest detected checkbox within snapping reach of page point (x, y), or null.
   * @param {number} n
   * @param {number} x
   * @param {number} y
   */
  const snapTargetNear = (n, x, y) => {
    let best = null;
    let bestD = Infinity;
    for (const t of fdTargets(viewer, n)) {
      if (t.kind !== 'checkbox' || fdSuppressed(viewer, n, t)) continue;
      const tw = t.bbox.right - t.bbox.left;
      const th = t.bbox.bottom - t.bbox.top;
      const d = Math.hypot(x - (t.bbox.left + tw / 2), y - (t.bbox.top + th / 2));
      if (d <= 1.5 * Math.max(tw, th) && d < bestD) {
        bestD = d;
        best = t;
      }
    }
    return best;
  };

  // The armed check/cross ghost's current snap onto a detected checkbox, or null when free.
  /** @type {?{n: number, left: number, top: number, side: number, bbox: Object}} */
  let snapState = null;

  /**
   * Place the armed item at client point (clientX, clientY).
   * @param {number} clientX
   * @param {number} clientY
   */
  const placeArmed = (clientX, clientY) => {
    if (!armed) return;
    const pt = viewer.clientToPage(clientX, clientY);
    if (pt == null || pt.n == null || pt.n < 0) return;
    const r = pxPerPt(viewer, pt.n);
    if (armed.kind === 'sig') {
      placeSignatureAsset(viewer, pt.n, armed.asset, {
        left: pt.x - (SIG_BOX_W_PT / 2) * r,
        top: pt.y - (SIG_BOX_H_PT / 2) * r,
        right: pt.x + (SIG_BOX_W_PT / 2) * r,
        bottom: pt.y + (SIG_BOX_H_PT / 2) * r,
      });
      disarm();
    } else if (armed.kind === 'text') {
      const fontSize = FILL_TEXT_PT * r;
      const history = viewer.doc.docHistory;
      const row = viewer.doc.addFillText(pt.n, {
        x: pt.x, y: pt.y - fontSize * 0.6, contents: '', fontSize,
      });
      disarm();
      openFillTextEditor(viewer, pt.n, row, history.undoStack[history.undoStack.length - 1]);
    } else {
      const t = snapTargetNear(pt.n, pt.x, pt.y);
      if (t) {
        const side = Math.min(t.bbox.right - t.bbox.left, t.bbox.bottom - t.bbox.top);
        placeMarkInSquare(pt.n, armed.kind, (t.bbox.left + t.bbox.right) / 2 - side / 2,
          (t.bbox.top + t.bbox.bottom) / 2 - side / 2, side);
      } else {
        const box = CHECK_BOX_PT * r;
        placeMarkInSquare(pt.n, armed.kind, pt.x - box / 2, pt.y - box / 2, box);
      }
      // Desktop keeps the tool armed after a mark, because a form needs many of them.
      if (viewer._phoneUi) disarm();
    }
  };

  /**
   * Fill the detected spot under an unarmed press.
   * @param {number} n
   * @param {Object} hit
   */
  const fillDetected = (n, hit) => {
    setFdOverlay(viewer, null);
    if (hit.kind === 'checkbox') {
      const side = Math.min(hit.bbox.right - hit.bbox.left, hit.bbox.bottom - hit.bbox.top);
      placeMarkInSquare(n, 'cross', (hit.bbox.left + hit.bbox.right) / 2 - side / 2,
        (hit.bbox.top + hit.bbox.bottom) / 2 - side / 2, side);
    } else {
      const r = pxPerPt(viewer, n);
      const fontSize = Math.min(FILL_TEXT_PT * r, hit.bbox.bottom - hit.bbox.top);
      // Anchored so the text baseline sits just above the blank's drawn line, where handwriting would go.
      const history = viewer.doc.docHistory;
      const row = viewer.doc.addFillText(n, {
        x: hit.bbox.left + 0.5 * r, y: hit.bbox.bottom - fontSize * 0.93, contents: '', fontSize,
      });
      openFillTextEditor(viewer, n, row, history.undoStack[history.undoStack.length - 1]);
    }
  };

  // The press is handled in the capture phase and stopped there, so text selection never sees it.
  const onScrollPress = (e) => {
    if (e.button !== 0) return;
    if (e.target instanceof Element && (pal.contains(e.target))) return;
    if (!armed && e.target instanceof Element && e.target.closest('.scribe-item, .scribe-field')) return;
    const pt = viewer.clientToPage(e.clientX, e.clientY);
    if (pt == null || pt.n == null || pt.n < 0) return;
    const hit = armed ? null : fdHitTarget(viewer, pt.n, pt.x, pt.y);
    if (!armed && !hit) return;
    e.preventDefault();
    e.stopPropagation();
    // A touch press places on a clean release, not on the press itself.
    // One finger pans the viewport natively, so a drag from here is a pan and the browser cancels the pointer.
    if (e.pointerType === 'touch') {
      const downX = e.clientX;
      const downY = e.clientY;
      const wasArmed = !!armed;
      const cleanup = () => {
        window.removeEventListener('pointermove', onTapMove);
        window.removeEventListener('pointerup', onTapUp);
        window.removeEventListener('pointercancel', cleanup);
      };
      const onTapMove = (mv) => {
        if (Math.hypot(mv.clientX - downX, mv.clientY - downY) > 8) cleanup();
      };
      const onTapUp = () => {
        cleanup();
        if (wasArmed) placeArmed(downX, downY);
        else fillDetected(pt.n, hit);
      };
      window.addEventListener('pointermove', onTapMove);
      window.addEventListener('pointerup', onTapUp);
      window.addEventListener('pointercancel', cleanup);
      return;
    }
    if (armed) placeArmed(e.clientX, e.clientY);
    else fillDetected(pt.n, hit);
  };

  const onScrollMove = (e) => {
    const pt = viewer.clientToPage(e.clientX, e.clientY);
    const onPage = pt != null && pt.n != null && pt.n >= 0;
    if (!armed) {
      // Hovering a detected spot reveals just that spot, so the page otherwise looks untouched.
      const hit = onPage ? fdHitTarget(viewer, pt.n, pt.x, pt.y) : null;
      setFdOverlay(viewer, hit ? { n: pt.n, bbox: hit.bbox } : null);
      if (viewer.textSel) {
        const want = hit ? (hit.kind === 'checkbox' ? 'pointer' : 'text') : null;
        if (want) viewer.textSel.cursorOverride = want;
        else if (viewer.textSel.cursorOverride === 'pointer' || viewer.textSel.cursorOverride === 'text') {
          viewer.textSel.cursorOverride = null;
        }
      }
      return;
    }
    if (!ghostElem) return;
    const group = onPage ? viewer.getItemsGroup(pt.n) : null;
    if (!group) {
      ghostElem.remove();
      if (ghostReg) ghostReg.n = -1;
      snapState = null;
      setFdOverlay(viewer, null);
      return;
    }
    if (ghostElem.parentNode !== group) group.appendChild(ghostElem);
    if (ghostReg) ghostReg.n = pt.n;
    const r = pxPerPt(viewer, pt.n);
    // Within reach of a detected checkbox, the check/cross ghost adopts the box's exact position and size, and the box shows the snap ring.
    snapState = null;
    if (armed.kind === 'check' || armed.kind === 'cross') {
      const best = snapTargetNear(pt.n, pt.x, pt.y);
      if (best) {
        const side = Math.min(best.bbox.right - best.bbox.left, best.bbox.bottom - best.bbox.top);
        snapState = {
          n: pt.n,
          left: (best.bbox.left + best.bbox.right) / 2 - side / 2,
          top: (best.bbox.top + best.bbox.bottom) / 2 - side / 2,
          side,
          bbox: best.bbox,
        };
      }
    }
    if (snapState) {
      ghostElem.style.width = `${snapState.side}px`;
      ghostElem.style.height = `${snapState.side}px`;
      ghostElem.style.left = `${snapState.left}px`;
      ghostElem.style.top = `${snapState.top}px`;
      setFdOverlay(viewer, { n: pt.n, bbox: snapState.bbox, snap: true });
      return;
    }
    setFdOverlay(viewer, null);
    const w = ghostPtW * r;
    const h = ghostPtH * r;
    ghostElem.style.width = `${w}px`;
    ghostElem.style.height = `${h}px`;
    ghostElem.style.left = `${pt.x - w / 2}px`;
    ghostElem.style.top = `${pt.y - h / 2}px`;
  };
  const onScrollLeave = () => {
    ghostElem?.remove();
    if (ghostReg) ghostReg.n = -1;
    snapState = null;
    setFdOverlay(viewer, null);
  };

  const onKey = (e) => {
    if (!modeClaimsKeystroke(viewer, e)) return;
    const t = document.activeElement;
    if (t instanceof HTMLElement && (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable)) return;
    if (e.key === 'Escape') {
      // Each consumed Escape is preventDefaulted, so the editor's mode-exit handler leaves Fill & Sign open.
      // A press with nothing left to close falls through to it and exits the mode.
      if (menu) { e.preventDefault(); closeMenu(); return; }
      if (armed) { e.preventDefault(); disarm(); return; }
      if (selectedFillItem(viewer)) {
        e.preventDefault();
        deselectFillItem(viewer);
      }
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedFillItem(viewer)) {
      e.preventDefault();
      deleteSelectedFillItem(viewer);
    }
  };

  let dragOff = null;
  pal.addEventListener('pointerdown', (down) => {
    if (pal.closest('.scribe-mode-banner, .scribe-phone')) return;
    if (down.target instanceof Element && down.target.closest('.cr-icon-button, .scribe-fs-menu')) return;
    const r = pal.getBoundingClientRect();
    dragOff = { x: down.clientX - r.left, y: down.clientY - r.top };
    const onMove = (mv) => {
      if (!dragOff) return;
      pal.style.left = `${mv.clientX - dragOff.x}px`;
      pal.style.top = `${mv.clientY - dragOff.y}px`;
      pal.style.bottom = 'auto';
      pal.style.transform = 'none';
    };
    const onUp = () => {
      dragOff = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  const show = () => {
    pal.style.display = '';
    fillSignOpenViewers.add(viewer);
    app._syncUndoState?.();
    // Registered in the capture phase because this palette is created after the mode-exit handler, and its Escape ladder must run first.
    document.addEventListener('keydown', onKey, true);
    viewer.scrollContainer?.addEventListener('pointerdown', onScrollPress, true);
    viewer.scrollContainer?.addEventListener('pointermove', onScrollMove);
    viewer.scrollContainer?.addEventListener('pointerleave', onScrollLeave);
  };
  const hide = () => {
    pal.style.display = 'none';
    fillSignOpenViewers.delete(viewer);
    disarm();
    closeMenu();
    closeFillTextEditor(viewer);
    deselectFillItem(viewer);
    fdTargetsByViewer.delete(viewer);
    setFdOverlay(viewer, null);
    snapState = null;
    if (viewer.textSel && (viewer.textSel.cursorOverride === 'pointer' || viewer.textSel.cursorOverride === 'text')) {
      viewer.textSel.cursorOverride = null;
    }
    document.removeEventListener('keydown', onKey, true);
    viewer.scrollContainer?.removeEventListener('pointerdown', onScrollPress, true);
    viewer.scrollContainer?.removeEventListener('pointermove', onScrollMove);
    viewer.scrollContainer?.removeEventListener('pointerleave', onScrollLeave);
  };
  return {
    elem: pal,
    viewer,
    show,
    hide,
    disarm,
    isOpen: () => pal.style.display !== 'none',
    destroy: () => {
      hide();
      pal.remove();
      if (app._fsUndoBtn) app._fsUndoBtn = null;
    },
  };
}

// Signature creation dialog (centered modal: draw / type / image).

/**
 * Opens the modal dialog for creating a signature by drawing, typing, or uploading an image, and passes the new signature to onSaved.
 * @param {import('../basic-viewer/pdf-viewer.js').ScribePDFViewer} app
 * @param {(sig: SignatureAsset) => void} onSaved
 */
export function openSignatureDialog(app, onSaved) {
  const host = app.pdfViewerElem || document.body;
  const scrim = document.createElement('div');
  scrim.className = 'scribe-fs-scrim';
  const dlg = document.createElement('div');
  dlg.className = 'scribe-fs-dialog';
  dlg.role = 'dialog';
  dlg.ariaModal = 'true';
  scrim.appendChild(dlg);

  const title = document.createElement('div');
  title.className = 'scribe-fs-dlg-title';
  title.textContent = 'Add signature';
  dlg.appendChild(title);

  const tabs = document.createElement('div');
  tabs.className = 'scribe-fs-tabs';
  const body = document.createElement('div');
  body.className = 'scribe-fs-dlg-body';
  dlg.append(tabs, body);

  const foot = document.createElement('div');
  foot.className = 'scribe-fs-dlg-foot';
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'scribe-fs-btn';
  cancelBtn.textContent = 'Cancel';
  const saveBtn = document.createElement('button');
  saveBtn.className = 'scribe-fs-btn scribe-fs-btn-primary';
  saveBtn.textContent = 'Save signature';
  foot.append(cancelBtn, saveBtn);
  dlg.appendChild(foot);

  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    drawSizeObs.disconnect();
    scrim.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  };
  document.addEventListener('keydown', onKey, true);
  scrim.addEventListener('pointerdown', (e) => { if (e.target === scrim) close(); });
  cancelBtn.addEventListener('click', close);

  // Draw tab
  const drawPane = document.createElement('div');
  const drawCanvas = document.createElement('canvas');
  drawCanvas.className = 'scribe-fs-draw';
  const dctx = /** @type {CanvasRenderingContext2D } */ (drawCanvas.getContext('2d'));
  const DRAW_OVERSAMPLE = 2;
  const DRAW_WIDTH = 4.5;
  /** @type {Array<Array<[number, number]>>} */
  let drawStrokes = [];
  /** @type {?Array<[number, number]>} */
  let curStroke = null;
  const redrawStrokes = () => {
    dctx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
    for (const s of drawStrokes) {
      dctx.beginPath();
      s.forEach(([x, y], i) => (i ? dctx.lineTo(x, y) : dctx.moveTo(x, y)));
      dctx.stroke();
    }
  };
  // A narrow dialog shrinks this canvas below its 560px width via `max-width`.
  // A fixed 560-wide backing store would then paint the ink left of the finger.
  const drawSizeObs = new ResizeObserver(() => {
    const w = Math.max(1, drawCanvas.clientWidth) * DRAW_OVERSAMPLE;
    const h = Math.max(1, drawCanvas.clientHeight) * DRAW_OVERSAMPLE;
    if (drawCanvas.width === w && drawCanvas.height === h) return;
    drawCanvas.width = w;
    drawCanvas.height = h;
    // Resizing the backing store resets the context, so the pen is set up again here.
    dctx.setTransform(DRAW_OVERSAMPLE, 0, 0, DRAW_OVERSAMPLE, 0, 0);
    dctx.lineWidth = DRAW_WIDTH;
    dctx.lineCap = 'round';
    dctx.lineJoin = 'round';
    dctx.strokeStyle = '#101010';
    redrawStrokes();
  });
  drawSizeObs.observe(drawCanvas);
  /**
   * The pointer position in the canvas content box, which is the space stroke points live in.
   * @param {PointerEvent} e
   * @returns {[number, number]}
   */
  const drawPoint = (e) => {
    const r = drawCanvas.getBoundingClientRect();
    const zoom = r.width / drawCanvas.offsetWidth || 1;
    return [(e.clientX - r.left) / zoom - drawCanvas.clientLeft, (e.clientY - r.top) / zoom - drawCanvas.clientTop];
  };
  drawCanvas.addEventListener('pointerdown', (e) => {
    curStroke = [drawPoint(e)];
    drawStrokes.push(curStroke);
    try { drawCanvas.setPointerCapture(e.pointerId); } catch { /* setPointerCapture throws for synthetic pointer events */ }
  });
  drawCanvas.addEventListener('pointermove', (e) => {
    if (!curStroke) return;
    curStroke.push(drawPoint(e));
    redrawStrokes();
  });
  drawCanvas.addEventListener('pointerup', () => { curStroke = null; });
  const drawClear = document.createElement('button');
  drawClear.className = 'scribe-fs-btn';
  drawClear.textContent = 'Clear';
  drawClear.addEventListener('click', () => { drawStrokes = []; curStroke = null; redrawStrokes(); });
  drawPane.append(drawCanvas, drawClear);

  // Type tab
  const typePane = document.createElement('div');
  const typeInput = document.createElement('input');
  typeInput.className = 'scribe-fs-type-input';
  typeInput.placeholder = 'Type your name';
  typeInput.maxLength = 60;
  const fontRow = document.createElement('div');
  fontRow.className = 'scribe-fs-fonts';
  let typeFont = SIGNATURE_FONTS[0].name;
  const fontBtns = SIGNATURE_FONTS.map((f) => {
    const b = document.createElement('button');
    b.className = 'scribe-fs-font';
    b.style.fontFamily = `'${f.name}', cursive`;
    b.textContent = f.name;
    b.addEventListener('click', () => {
      typeFont = f.name;
      for (const other of fontBtns) other.classList.toggle('active', other === b);
      renderTypePreview();
    });
    fontRow.appendChild(b);
    return b;
  });
  fontBtns[0].classList.add('active');
  const typePreview = document.createElement('div');
  typePreview.className = 'scribe-fs-type-preview';
  const renderTypePreview = () => {
    typePreview.style.fontFamily = `'${typeFont}', cursive`;
    typePreview.textContent = typeInput.value || 'John Hancock';
  };
  typeInput.addEventListener('input', renderTypePreview);
  ensureSignatureFonts().then(renderTypePreview);
  renderTypePreview();
  typePane.append(typeInput, fontRow, typePreview);

  // Image tab
  const imagePane = document.createElement('div');
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/png,image/jpeg';
  fileInput.className = 'scribe-fs-file';
  const bgToggleLabel = document.createElement('label');
  bgToggleLabel.className = 'scribe-fs-bgtoggle';
  const bgToggle = document.createElement('input');
  bgToggle.type = 'checkbox';
  bgToggle.checked = true;
  bgToggleLabel.append(bgToggle, document.createTextNode(' Remove white background'));
  const imgPreview = document.createElement('canvas');
  imgPreview.className = 'scribe-fs-img-preview';
  /** @type {?HTMLImageElement} */
  let uploadedImg = null;
  const renderImagePreview = () => {
    const ctx2 = /** @type {CanvasRenderingContext2D } */ (imgPreview.getContext('2d'));
    ctx2.clearRect(0, 0, imgPreview.width, imgPreview.height);
    if (!uploadedImg) return;
    const scale = Math.min(1, 560 / uploadedImg.naturalWidth, 180 / uploadedImg.naturalHeight);
    imgPreview.width = Math.max(1, Math.round(uploadedImg.naturalWidth * scale));
    imgPreview.height = Math.max(1, Math.round(uploadedImg.naturalHeight * scale));
    ctx2.drawImage(uploadedImg, 0, 0, imgPreview.width, imgPreview.height);
    if (bgToggle.checked) {
      const data = ctx2.getImageData(0, 0, imgPreview.width, imgPreview.height);
      for (let p = 0; p < data.data.length; p += 4) {
        if (data.data[p] > 228 && data.data[p + 1] > 228 && data.data[p + 2] > 228) data.data[p + 3] = 0;
      }
      ctx2.putImageData(data, 0, 0);
    }
  };
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => { uploadedImg = img; renderImagePreview(); };
    img.src = URL.createObjectURL(file);
  });
  bgToggle.addEventListener('change', renderImagePreview);
  imagePane.append(fileInput, bgToggleLabel, imgPreview);

  const panes = { Draw: drawPane, Type: typePane, Image: imagePane };
  let activeTab = 'Draw';
  // All three panes stay mounted, stacked in one grid cell, so the dialog height does not change when the tab switches.
  const showPane = (name) => {
    for (const [key, pane] of Object.entries(panes)) pane.classList.toggle('scribe-fs-pane-off', key !== name);
  };
  const tabBtns = Object.keys(panes).map((name) => {
    const b = document.createElement('button');
    b.className = 'scribe-fs-tab';
    b.textContent = name;
    b.addEventListener('click', () => {
      activeTab = name;
      for (const other of tabBtns) other.classList.toggle('active', other.textContent === name);
      showPane(name);
      if (name === 'Type') ensureSignatureFonts().then(renderTypePreview);
    });
    tabs.appendChild(b);
    return b;
  });
  tabBtns[0].classList.add('active');
  body.append(drawPane, typePane, imagePane);
  showPane('Draw');

  saveBtn.addEventListener('click', async () => {
    const id = `sig-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    /** @type {?SignatureAsset} */
    let sig = null;
    if (activeTab === 'Draw') {
      if (drawStrokes.length === 0) return;
      const pts = drawStrokes.flat();
      const minX = Math.min(...pts.map((p) => p[0]));
      const minY = Math.min(...pts.map((p) => p[1]));
      sig = {
        id,
        kind: 'draw',
        strokes: drawStrokes.map((s) => s.map(([x, y]) => [Math.round((x - minX) * 10) / 10, Math.round((y - minY) * 10) / 10])),
        width: DRAW_WIDTH,
      };
    } else if (activeTab === 'Type') {
      const text = typeInput.value.trim();
      if (!text) return;
      await ensureSignatureFonts();
      // Rasterize at 4x so the placed image stays crisp when scaled up.
      const fontPx = 64;
      const scale = 4;
      const meas = document.createElement('canvas').getContext('2d');
      meas.font = `${fontPx}px '${typeFont}', cursive`;
      const m = meas.measureText(text);
      const pad = fontPx * 0.25;
      const ascent = m.actualBoundingBoxAscent || fontPx * 0.8;
      const descent = m.actualBoundingBoxDescent || fontPx * 0.3;
      const cw = Math.ceil(m.width + pad * 2);
      const ch = Math.ceil(ascent + descent + pad * 2);
      const cnv = document.createElement('canvas');
      cnv.width = cw * scale;
      cnv.height = ch * scale;
      const c2 = /** @type {CanvasRenderingContext2D } */ (cnv.getContext('2d'));
      c2.scale(scale, scale);
      c2.font = `${fontPx}px '${typeFont}', cursive`;
      c2.fillStyle = '#101010';
      c2.fillText(text, pad, pad + ascent);
      sig = {
        id, kind: 'type', png: cnv.toDataURL('image/png'), w: cw, h: ch, text, font: typeFont,
      };
    } else {
      if (!uploadedImg) return;
      renderImagePreview();
      sig = {
        id, kind: 'image', png: imgPreview.toDataURL('image/png'), w: imgPreview.width, h: imgPreview.height,
      };
    }
    if (!saveSignature(sig)) {
      title.textContent = 'Add signature — too large to save; it will be usable this session only';
    }
    close();
    onSaved(sig);
  });

  host.appendChild(scrim);
  typeInput.focus({ preventScroll: true });
}
