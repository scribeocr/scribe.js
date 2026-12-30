// Create, render, hit-test, and delete `type:'redact'` annotations.
// A mark is content slated for true removal at export: every export deletes the marked text, vector glyphs, and image pixels rather than covering them.
// In the viewer and `.scribe` saves the mark stays reviewable and deletable.
import scribe from '../../scribe.js';
import { bboxToPageSpace } from '../../js/addHighlights.js';

// The pin uses heavier strokes than the app's 24-grid 1.6px icon set, which turns to mush at this tab's 11px box.
const PIN_SVG = (filled) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"'
  + ' style="display:block;width:100%;height:100%" aria-hidden="true">'
  + `<path d="M14 3l7 7-3 1a2.6 2.6 0 0 0-1.7 1.7l-1 3-7-7 3-1A2.6 2.6 0 0 0 13 6z"${filled ? ' fill="currentColor"' : ''}/>`
  + '<path d="M8 16L3.2 20.8" stroke-width="2.6"/></svg>';

/**
 * Return the redaction marks on page n.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @returns {AnnotationRedact[]}
 */
export function pageRedactions(viewer, n) {
  return /** @type {AnnotationRedact[]} */ ((viewer.doc.annotations.pages[n] || []).filter((a) => a.type === 'redact'));
}

/**
 * Next free `rd-N` group id, numbered above every existing mark so ids stay unique even after a `.scribe` restore.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
function nextGroupId(viewer) {
  let groupN = 0;
  for (const pageAnnots of viewer.doc.annotations.pages) {
    for (const annot of pageAnnots || []) {
      if (annot.type !== 'redact') continue;
      const m = /^rd-(\d+)$/.exec(annot.groupId);
      if (m) groupN = Math.max(groupN, Number(m[1]) + 1);
    }
  }
  return `rd-${groupN}`;
}

/**
 * Whether an existing mark on page n already fully covers `b` (page space).
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @param {bbox} b
 */
function redactionCovers(viewer, n, b) {
  return pageRedactions(viewer, n).some((a) => a.bbox.left <= b.left && a.bbox.right >= b.right
    && a.bbox.top <= b.top && a.bbox.bottom >= b.bottom);
}

/**
 * Mark the given model words for redaction: one group per gesture, one rect per run of adjacent words on a line.
 * Words an existing mark already covers are skipped, so re-marking the same text never stacks duplicate rects.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {Array<OcrWord>} words
 * @param {boolean} [refreshPanels=true] - Refresh the comments panel and Redactions workspace.
 * @returns {{added: number, groupId: ?string}} Marks added, and the group they were staged under (null when nothing was added).
 */
export function redactWords(viewer, words, refreshPanels = true) {
  if (!words || words.length === 0) return { added: 0, groupId: null };
  const newWords = words.filter((word) => {
    const page = word.line.page;
    return !redactionCovers(viewer, page.n, bboxToPageSpace(word.bbox, word.line.orientation, page.dims));
  });
  if (newWords.length === 0) return { added: 0, groupId: null };
  const undoSnap = viewer.doc.docHistory.snapshotAnnots(viewer.doc.annotations, [...new Set(newWords.map((word) => word.line.page.n))]);
  const groupId = nextGroupId(viewer);
  const pages = new Set();
  let added = 0;
  /** @type {?{ line: OcrLine, lastIdx: number, bbox: bbox }} */
  let run = null;
  const flushRun = () => {
    if (!run) return;
    const page = run.line.page;
    if (!viewer.doc.annotations.pages[page.n]) viewer.doc.annotations.pages[page.n] = [];
    viewer.doc.annotations.pages[page.n].push({
      type: 'redact', bbox: bboxToPageSpace(run.bbox, run.line.orientation, page.dims), groupId,
    });
    pages.add(page.n);
    added++;
    run = null;
  };
  for (const word of newWords) {
    const idx = word.line.words.indexOf(word);
    if (run && word.line === run.line && idx === run.lastIdx + 1) {
      run.bbox.left = Math.min(run.bbox.left, word.bbox.left);
      run.bbox.top = Math.min(run.bbox.top, word.bbox.top);
      run.bbox.right = Math.max(run.bbox.right, word.bbox.right);
      run.bbox.bottom = Math.max(run.bbox.bottom, word.bbox.bottom);
      run.lastIdx = idx;
      continue;
    }
    flushRun();
    run = { line: word.line, lastIdx: idx, bbox: { ...word.bbox } };
  }
  flushRun();
  viewer.doc.docHistory.recordAnnots(undoSnap, 'Marked for redaction');
  for (const n of pages) {
    viewer.renderRedactions(n);
    viewer.annotationsEdited(n);
  }
  if (refreshPanels) {
    if (viewer._rebuildCommentsPanel) viewer._rebuildCommentsPanel();
    viewer._automatePanel?.refreshRedactions?.();
  }
  return { added, groupId };
}

/**
 * Mark a page region for redaction (box-draw or programmatic), clamped to the page.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 * @param {bbox} box - Page coords (top-left origin).
 * @returns {boolean} Whether a mark was added.
 */
export function redactRegion(viewer, n, box) {
  const dims = viewer.doc.pageMetrics[n]?.dims;
  const left = Math.max(0, Math.min(box.left, box.right));
  const top = Math.max(0, Math.min(box.top, box.bottom));
  const right = Math.min(dims ? dims.width : Infinity, Math.max(box.left, box.right));
  const bottom = Math.min(dims ? dims.height : Infinity, Math.max(box.top, box.bottom));
  if (!(right > left && bottom > top)) return false;
  // Skip a box an existing mark already covers; a new rect would only duplicate it.
  if (redactionCovers(viewer, n, {
    left, top, right, bottom,
  })) return false;
  if (!viewer.doc.annotations.pages[n]) viewer.doc.annotations.pages[n] = [];
  const undoSnap = viewer.doc.docHistory.snapshotAnnots(viewer.doc.annotations, [n]);
  viewer.doc.annotations.pages[n].push({
    type: 'redact',
    bbox: {
      left, top, right, bottom,
    },
    groupId: nextGroupId(viewer),
  });
  viewer.doc.docHistory.recordAnnots(undoSnap, 'Marked for redaction');
  viewer.renderRedactions(n);
  viewer.annotationsEdited(n);
  if (viewer._rebuildCommentsPanel) viewer._rebuildCommentsPanel();
  viewer._automatePanel?.refreshRedactions?.();
  return true;
}

/**
 * Remove one mark group everywhere it appears.
 * The whole group goes at once because a partially-deleted redaction is never wanted, whereas highlight groups delete per-page.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {string} groupId
 * @param {boolean} [refreshPanels=true] - Refresh the comments panel and Redactions workspace.
 */
export function removeRedactionGroup(viewer, groupId, refreshPanels = true) {
  let removed = false;
  const undoSnap = viewer.doc.docHistory.snapshotAnnots(viewer.doc.annotations, null);
  for (let n = 0; n < viewer.doc.annotations.pages.length; n++) {
    const pageAnnots = viewer.doc.annotations.pages[n];
    if (!pageAnnots || pageAnnots.length === 0) continue;
    const kept = pageAnnots.filter((a) => a.type !== 'redact' || a.groupId !== groupId);
    if (kept.length !== pageAnnots.length) {
      viewer.doc.annotations.pages[n] = kept;
      viewer.renderRedactions(n);
      viewer.annotationsEdited(n);
      removed = true;
    }
  }
  if (removed) viewer.doc.docHistory.recordAnnots(undoSnap, 'Removed redaction mark');
  if (removed && refreshPanels && viewer._rebuildCommentsPanel) viewer._rebuildCommentsPanel();
  if (removed && refreshPanels) viewer._automatePanel?.refreshRedactions?.();
  if (removed && viewer._redactTab && viewer._redactTab.groupId === groupId) hideRedactTabNow(viewer);
}

/**
 * The redaction mark under a client point, if any.
 * Uses only mark geometry, not the text index or word objects, so it works on image-only pages.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} clientX
 * @param {number} clientY
 * @returns {?{ n: number, groupId: string, annot: AnnotationRedact }}
 */
export function hitTestRedaction(viewer, clientX, clientY) {
  const { n, x, y } = viewer.clientToPage(clientX, clientY);
  if (!viewer.doc.pageMetrics[n]) return null;
  const pt = viewer.pageToLocal(n, 'scanned', x, y);
  for (const annot of pageRedactions(viewer, n)) {
    if (pt.x >= annot.bbox.left && pt.x <= annot.bbox.right && pt.y >= annot.bbox.top && pt.y <= annot.bbox.bottom) {
      return { n, groupId: annot.groupId, annot };
    }
  }
  return null;
}

/**
 * The run that last rendered each page's redaction layer.
 * @type {WeakMap<HTMLDivElement, object>}
 */
const tintRuns = new WeakMap();

/**
 * Render page n's redaction marks into its layer and asynchronously tint any extra characters they remove.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {number} n
 */
export function renderPageRedactions(viewer, n) {
  const group = viewer.getRedactionsGroup(n);
  if (!group) return;
  group.replaceChildren();
  const marks = pageRedactions(viewer, n);
  for (const annot of marks) {
    const mark = document.createElement('div');
    mark.className = 'scribe-redact-mark';
    mark.dataset.groupId = annot.groupId;
    mark.style.left = `${annot.bbox.left}px`;
    mark.style.top = `${annot.bbox.top}px`;
    mark.style.width = `${annot.bbox.right - annot.bbox.left}px`;
    mark.style.height = `${annot.bbox.bottom - annot.bbox.top}px`;
    group.appendChild(mark);
  }
  if (viewer._redactPreviewOn) syncRedactPreviews(viewer);
  // A render with no marks must also outdate a report still in flight.
  const run = {};
  tintRuns.set(group, run);
  if (marks.length === 0) return;
  const { doc } = viewer;
  doc.images.getRedactionReport(n).catch(() => null).then((report) => {
    if (viewer.doc !== doc || tintRuns.get(group) !== run || !report || !report.sameStream) return;
    const page = doc.pageStore.readOnlyPage(n, 'active', true);
    if (!page || page.textSource !== 'pdf') return;
    /** @type {Map<string, Array<import('../../js/pdf/pdfCore.js').PageRedactionWalk['words'][number]>>} */
    const reportWords = new Map();
    for (const rw of report.words) {
      if (rw.removed.length === 0) continue;
      const key = `${rw.bbox.left},${rw.bbox.top},${rw.bbox.right},${rw.bbox.bottom}`;
      const list = reportWords.get(key);
      if (list) list.push(rw);
      else reportWords.set(key, [rw]);
    }
    for (const line of page.lines) {
      for (const word of line.words) {
        const rw = reportWords.get(`${word.bbox.left},${word.bbox.top},${word.bbox.right},${word.bbox.bottom}`)?.shift();
        if (!rw) continue;
        const chars = word.chars && word.chars.length === rw.penX.length ? word.chars : null;
        for (const box of chars ? rw.removed.map((/** @type {number} */ i) => chars[i].bbox) : [word.bbox]) {
          const b = bboxToPageSpace(box, line.orientation, page.dims);
          if (marks.some((a) => a.bbox.left <= b.left && a.bbox.right >= b.right && a.bbox.top <= b.top && a.bbox.bottom >= b.bottom)) continue;
          const tint = document.createElement('div');
          tint.className = 'scribe-redact-tint';
          tint.style.left = `${b.left}px`;
          tint.style.top = `${b.top}px`;
          tint.style.width = `${b.right - b.left}px`;
          tint.style.height = `${b.bottom - b.top}px`;
          group.appendChild(tint);
        }
      }
    }
  });
}

/**
 * Rendered exported-PDF overlay state per page container while redaction preview is active.
 * @type {WeakMap<HTMLDivElement, { key: string, canvas: ?HTMLCanvasElement, notice: ?HTMLDivElement, busy: boolean }>}
 */
const exportPreviews = new WeakMap();

/**
 * Render or clear per-page exported-PDF overlays for visible redacted pages.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function syncRedactPreviews(viewer) {
  const view = viewer.scrollContainer.getBoundingClientRect();
  for (let n = 0; n < viewer.pageContainerArr.length; n++) {
    const pc = viewer.pageContainerArr[n];
    if (!pc) continue;
    const held = exportPreviews.get(pc);
    const marks = pageRedactions(viewer, n);
    const box = pc.getBoundingClientRect();
    if (!viewer._redactPreviewOn || marks.length === 0 || box.bottom <= view.top || box.top >= view.bottom || box.right <= view.left || box.left >= view.right) {
      if (held) {
        if (held.canvas) held.canvas.remove();
        if (held.notice) held.notice.remove();
        exportPreviews.delete(pc);
      }
      continue;
    }
    const key = JSON.stringify([marks.map((a) => a.bbox), viewer.doc.contentEdits.pages[n] || [], viewer.doc.pageMetrics[n].rotation || 0]);
    if (held && (held.key === key || held.busy)) continue;
    /** @type {{ key: string, canvas: ?HTMLCanvasElement, notice: ?HTMLDivElement, busy: boolean }} */
    const entry = {
      key, canvas: held ? held.canvas : null, notice: held ? held.notice : null, busy: true,
    };
    exportPreviews.set(pc, entry);
    const { doc } = viewer;
    (async () => {
      const bytes = /** @type {ArrayBuffer} */ (await doc.exportData('pdf', { displayMode: 'invis', addOverlay: true, pageArr: [n] }));
      const exported = await scribe.openDocument([new File([bytes], 'page.pdf', { type: 'application/pdf' })], { deferText: true, pdfWorkerN: 1 });
      const canvas = document.createElement('canvas');
      try {
        const raster = await exported.images.renderViewerRaster(0, viewer.imageCache._maxSrcWidth(n), 'background');
        const bitmap = raster.imageBitmap || await viewer.imageCache.bytesToBitmap(/** @type {Uint8Array} */ (raster.bytes));
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d')).drawImage(bitmap, 0, 0);
      } finally {
        exported.close().catch(() => {});
      }
      if (exportPreviews.get(pc) !== entry || viewer.doc !== doc) return;
      const disp = /** @type {dims} */ (viewer.getDisplayDims(n));
      // Deskewed PDF pages rotate their viewer raster by -angle, while overlay PDF export keeps the source page angle.
      const level = doc.inputData.pdfMode && scribe.ScribeDoc.defaults.autoRotate ? -(doc.pageMetrics[n].angle || 0) : 0;
      canvas.className = 'scribe-redact-export';
      Object.assign(canvas.style, {
        left: '0', top: '0', width: `${disp.width}px`, height: `${disp.height}px`, transform: level ? `rotate(${level}deg)` : '',
      });
      if (entry.canvas) entry.canvas.remove();
      if (entry.notice) entry.notice.remove();
      entry.canvas = canvas;
      entry.notice = null;
      pc.appendChild(canvas);
    })().catch((err) => {
      console.error('Redaction export preview failed:', err);
      if (exportPreviews.get(pc) !== entry || viewer.doc !== doc) return;
      if (entry.canvas) entry.canvas.remove();
      entry.canvas = null;
      if (!entry.notice) {
        entry.notice = document.createElement('div');
        entry.notice.className = 'scribe-redact-export-failed';
        entry.notice.textContent = 'The preview of this page could not be drawn.';
        pc.appendChild(entry.notice);
      }
    }).finally(() => {
      entry.busy = false;
      // Re-sync in case marks or edits changed while `entry.busy` skipped updates.
      if (exportPreviews.get(pc) === entry && viewer.doc === doc) syncRedactPreviews(viewer);
    });
  }
}

// Marks are pointer-transparent, so the Preview tab's hover uses a geometric hit test.
// TAB_FORGIVE_PX pads that hit test and TAB_LINGER_MS delays hiding, so a diagonal pointer path from mark to tab never loses the hover.
const TAB_FORGIVE_PX = 4;
const TAB_LINGER_MS = 350;

/**
 * Turn the export preview on or off.
 * Document-wide because it answers "what will the exported page look like", which only means something with every mark applied.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {boolean} on
 */
export function setRedactPreview(viewer, on) {
  viewer._redactPreviewOn = on;
  if (viewer._redactTab) viewer._redactTab.on = on;
  syncRedactPreviews(viewer);
}

/**
 * Hide the tab after the linger delay, unless it is re-hovered or pinned first.
 * @param {import('../viewer.js').ScribeViewer} viewer
 */
export function hideRedactTabSoon(viewer) {
  const st = viewer._redactTab;
  if (!st || st.pinned || !st.el.isConnected) return;
  clearTimeout(st.hideT);
  // Touch has no hover to keep the tab alive, so it must linger long enough for the next tap to reach it.
  const linger = viewer._lastPrimaryPointerType === 'touch' ? 2500 : TAB_LINGER_MS;
  st.hideT = setTimeout(() => {
    const s = viewer._redactTab;
    if (!s || s.pinned) return;
    if (s.on) setRedactPreview(viewer, false);
    s.el.remove();
  }, linger);
}

/** Hide the tab and clear any preview immediately. */
function hideRedactTabNow(viewer) {
  const st = viewer._redactTab;
  if (!st) return;
  clearTimeout(st.hideT);
  if (st.on) setRedactPreview(viewer, false);
  st.pinned = false;
  st.el.classList.remove('pinned');
  st.el.remove();
  st.groupId = '';
  st.n = -1;
}

/**
 * The mousemove handler on the scroll container: reveal the tab on the hovered mark, or start the linger toward hiding it.
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {MouseEvent} event
 */
export function updateRedactTab(viewer, event) {
  const st = viewer._redactTab;
  // Over the tab itself the DOM handlers own the state; just keep it alive.
  if (st && event.target instanceof Node && st.el.contains(event.target)) {
    clearTimeout(st.hideT);
    return;
  }
  const { n, x, y } = viewer.clientToPage(event.clientX, event.clientY);
  const pad = TAB_FORGIVE_PX / viewer.zoomLevel;
  let hit = null;
  if (viewer.doc.pageMetrics[n]) {
    const pt = viewer.pageToLocal(n, 'scanned', x, y);
    for (const annot of pageRedactions(viewer, n)) {
      if (pt.x >= annot.bbox.left - pad && pt.x <= annot.bbox.right + pad
        && pt.y >= annot.bbox.top - pad && pt.y <= annot.bbox.bottom + pad) { hit = annot; break; }
    }
  }
  if (!hit) {
    hideRedactTabSoon(viewer);
    return;
  }
  let state = st;
  if (!state) {
    const el = /** @type {HTMLSpanElement} */ (document.createElement('span'));
    el.className = 'scribe-redact-tab';
    const label = document.createElement('span');
    label.textContent = 'Preview';
    const pinIcon = document.createElement('span');
    pinIcon.className = 'scribe-redact-tab-pin';
    pinIcon.innerHTML = PIN_SVG(false);
    el.append(label, pinIcon);
    el.addEventListener('mouseenter', () => {
      const s = viewer._redactTab;
      if (!s) return;
      clearTimeout(s.hideT);
      setRedactPreview(viewer, true);
    });
    el.addEventListener('mouseleave', () => {
      const s = viewer._redactTab;
      if (!s || s.pinned) return;
      setRedactPreview(viewer, false);
      hideRedactTabSoon(viewer);
    });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const s = viewer._redactTab;
      if (!s) return;
      s.pinned = !s.pinned;
      el.classList.toggle('pinned', s.pinned);
      pinIcon.innerHTML = PIN_SVG(s.pinned);
      // The pointer is on the tab mid-click, so the hover preview stays on either way.
      setRedactPreview(viewer, true);
    });
    state = {
      el, n: -1, groupId: '', left: 0, top: 0, hideT: 0, pinned: false, on: false,
    };
    viewer._redactTab = state;
  }
  clearTimeout(state.hideT);
  // Anchor to the group's top rect, not the hovered one: otherwise the single tab would hop line to line as the pointer moves through a multi-line group's per-line rects.
  let anchor = hit;
  for (const annot of pageRedactions(viewer, n)) {
    if (annot.groupId !== hit.groupId) continue;
    if (annot.bbox.top < anchor.bbox.top
      || (annot.bbox.top === anchor.bbox.top && annot.bbox.left < anchor.bbox.left)) anchor = annot;
  }
  const moved = state.n !== n || state.groupId !== anchor.groupId
    || state.left !== anchor.bbox.left || state.top !== anchor.bbox.top;
  if (!moved && state.el.isConnected) return;
  state.n = n;
  state.groupId = anchor.groupId;
  state.left = anchor.bbox.left;
  state.top = anchor.bbox.top;
  // Position the tab flush against the mark's top-left corner (CSS lifts it to sit just above the top edge).
  state.el.style.left = `${anchor.bbox.left}px`;
  state.el.style.top = `${anchor.bbox.top}px`;
  const tabGroup = viewer.getRedactTabGroup(n);
  if (tabGroup && state.el.parentElement !== tabGroup) tabGroup.appendChild(state.el);
}
