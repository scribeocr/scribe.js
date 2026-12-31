import { InputData, opt } from './app.js';
import { DocFonts } from './fontContainer.js';
import { ImageStore } from './imageContainer.js';
import { scribeDocDefaults } from './scribeDocDefaults.js';
import { clearObjectProperties, getRandomAlphanum } from '../utils/miscUtils.js';
import {
  addHighlights as addHighlightsImpl, addFreeText as addFreeTextImpl, clearHighlights as clearHighlightsImpl,
  addShapes as addShapesImpl, clearShapes as clearShapesImpl, addTextAnnots as addTextAnnotsImpl, clearTextAnnots as clearTextAnnotsImpl,
  addRedactions as addRedactionsImpl, removeRedactions as removeRedactionsImpl,
  addLinks as addLinksImpl, removeLinks as removeLinksImpl,
} from '../addHighlights.js';
import { resolveCitation as resolveCitationImpl } from '../resolveCitation.js';
import { parseDocAddress, resolveDocAddress as resolveDocAddressImpl } from '../docAddress.js';
import { setType3GlyphMappings as setType3GlyphMappingsImpl } from '../type3GlyphMappings.js';
import { setFormValue as setFormValueImpl } from '../formFields.js';
import { removeCircularRefsRegions, removeCircularRefsDataTables } from '../objects/layoutObjects.js';
import {
  addInk as addInkImpl, addScribeFillSignImage as addScribeFillSignImageImpl, addFillText as addFillTextImpl, syncFillText as syncFillTextImpl,
  detectFillTargets as detectFillTargetsImpl,
} from '../fillSign.js';
import {
  deleteTextLines as deleteTextLinesImpl, replaceTextLine as replaceTextLineImpl, deleteImages as deleteImagesImpl, deleteGraphics as deleteGraphicsImpl, ContentEditHistory,
} from '../textEdits.js';
import { renderPageStatic as renderPageStaticImpl } from '../debug.js';
import { exportData as exportDataImpl, download as downloadImpl } from '../export/export.js';
import { subsetPdf, stripMetadataPdf } from '../export/pdf/subsetPdf.js';
import { defaultSanitizeOpts } from '../pdf/metadata/sanitizeMetadata.js';
import { getMetadataImpl } from '../pdf/metadata/metadataInspect.js';
import { getResourceInventoryImpl } from '../pdf/resourceInventory.js';
import { diffDocText } from '../textDiff.js';
import {
  addFont as addFontImpl, dropAdded, dropFromWorkers, enableOpt as enableFontOptImpl, syncAddedToWorkers,
} from '../fontContainerMain.js';
import {
  recognize as recognizeImpl,
  compareOCR as compareOCRImpl,
  recognizePageImp as recognizePageImpImpl,
  renderVis as renderVisImpl,
  evalOCRPage as evalOCRPageImpl,
  insertParsedPage as insertParsedPageImpl,
} from '../recognizeConvert.js';
import { assignLayerLineNums, importFiles as importFilesImpl, importFilesSupp as importFilesSuppImpl } from '../import/import.js';
import {
  remapOutline, cloneOutline, makeOutlineNode, findOutlineEntry, isOutlineDescendant, reassignOutlineIds,
} from '../objects/outlineObjects.js';
import { runOptimization as runOptimizationImpl } from '../fontEval.js';
import { estimateOcrLayerQuality as estimateOcrLayerQualityImpl } from '../ocrLayerQuality.js';
import { clonePage, reIdPage, writableWordsKey } from '../objects/ocrObjects.js';
import { PageStore, inflateRecord } from './pageStore.js';
import { decodePageRecord, decodeDetailRecord } from './pageRecord.js';

/**
 * Return the distinct layer arrays in `layers`.
 * @param {Object<string, Array<any>>} layers
 * @returns {Array<Array<any>>}
 */
function uniqueLayers(layers) {
  return [...new Set(Object.values(layers).filter(Array.isArray))];
}

/**
 * Plain backing array for each `extrasPages` proxy.
 * @type {WeakMap<object, Array<unknown>>}
 */
const looseOf = new WeakMap();

/**
 * Build a `{ pages }` proxy for per-page `nativeText` or `fillShapes` metadata.
 * Indexing `pages[n]` marks a `'pdf'`-layer page modified.
 * @template {'nativeText'|'fillShapes'} K
 * @param {ScribeDoc} doc
 * @param {K} key
 * @returns {{pages: Array<K extends 'nativeText' ? Record<string, NativeTextWord> : ?PageFillShapes>}}
 */
function extrasPages(doc, key) {
  /** @type {Array<Record<string, NativeTextWord>|?PageFillShapes>} */
  const loose = [];
  const view = new Proxy(loose, {
    get(target, prop, receiver) {
      if (prop === 'length') return Math.max(target.length, doc.pageStore.slotCount('pdf'));
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        const extras = doc.pageStore.extras(Number(prop), true);
        if (extras) {
          if (key === 'nativeText' && !extras.nativeText) extras.nativeText = {};
          return extras[key];
        }
      }
      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        const extras = doc.pageStore.extras(Number(prop), true);
        if (extras) {
          extras[key] = value;
          return true;
        }
      }
      return Reflect.set(target, prop, value, receiver);
    },
    has(target, prop) {
      return (typeof prop === 'string' && /^\d+$/.test(prop) && doc.pageStore.hasPage(Number(prop), 'pdf')) || Reflect.has(target, prop);
    },
  });
  looseOf.set(view, loose);
  return {
    get pages() { return /** @type {Array<K extends 'nativeText' ? Record<string, NativeTextWord> : ?PageFillShapes>} */ (view); },
    set pages(value) {
      const from = looseOf.get(value) || value;
      loose.length = 0;
      from.forEach((item, i) => {
        loose[i] = /** @type {Record<string, NativeTextWord>|?PageFillShapes} */ (item);
      });
    },
  };
}

/**
 * Return every per-page array on `doc` that page-order operations reorder directly.
 * @param {ScribeDoc} doc
 * @returns {Array<Array<unknown>>}
 */
function densePageArrays(doc) {
  /** @type {Array<Array<unknown>>} */
  const arrs = [...uniqueLayers(doc.ocrRaw)];
  arrs.push(doc.pageMetrics, doc.layoutRegions.pages, doc.layoutDataTables.pages, doc.annotations.pages, doc.contentEdits.pages);
  arrs.push(/** @type {Array<unknown>} */ (looseOf.get(doc.nativeText.pages)), /** @type {Array<unknown>} */ (looseOf.get(doc.fillShapes.pages)));
  arrs.push(doc.truth.pages, doc.hocrSource.pages, doc.ocrFileDims.pages, doc.stampSources.pages, doc.markupSources.pages, doc._liftedAnnotTypes.pages);
  if (Array.isArray(doc.vis)) arrs.push(doc.vis);
  if (Array.isArray(doc.ocrTiming)) arrs.push(doc.ocrTiming);
  if (Array.isArray(doc.convertPageWarn)) arrs.push(doc.convertPageWarn);
  arrs.push(doc.images.nativeSrc, doc.images.pdfDims300, doc.images.thumbnails);
  if (Array.isArray(doc.inputData.xmlMode)) arrs.push(doc.inputData.xmlMode);
  if (Array.isArray(doc.inputData.pageStats)) arrs.push(doc.inputData.pageStats);
  if (Array.isArray(doc.inputData.ocrApplied)) arrs.push(doc.inputData.ocrApplied);
  if (Array.isArray(doc.inputData.wordsEdited)) arrs.push(doc.inputData.wordsEdited);
  // A PDF has one name for all its pages, while each image page has its own.
  if (doc.inputData.imageMode) arrs.push(doc.inputData.inputFileNames);
  return [...new Set(arrs)];
}

/**
 * Drop the full-resolution render caches.
 * @param {ScribeDoc} doc
 */
function clearImageCaches(doc) {
  const { images } = doc;
  images.native.length = 0;
  images.binary.length = 0;
}

/**
 * Renumber the `.n` field on every per-page object whose identity carries its index.
 * @param {ScribeDoc} doc
 */
function renumberPages(doc) {
  const tag = (arr) => { for (let i = 0; i < arr.length; i++) if (arr[i]) arr[i].n = i; };
  tag(doc.layoutRegions.pages);
  tag(doc.layoutDataTables.pages);
}

/**
 * Give every page a concrete `sourcePageN`, so a later reorder/delete can carry the real source index
 * (the default `null` means "identity = my current index", valid only before any edit).
 * @param {ScribeDoc} doc
 */
function materializeSourcePages(doc) {
  for (let i = 0; i < doc.pageMetrics.length; i++) {
    const pm = doc.pageMetrics[i];
    if (pm && pm.sourcePageN == null) pm.sourcePageN = i;
  }
}

/**
 * Give every page a concrete `sourceId`, so a cross-document copy carries the real origin
 * (the default `null` means "this document's primary source", valid only within the source document).
 * Image-only documents have no PDF source, so nothing is materialized.
 * @param {ScribeDoc} doc
 */
function materializeSourceIds(doc) {
  const primaryId = doc.images.primarySourceId;
  if (primaryId == null) return;
  for (let i = 0; i < doc.pageMetrics.length; i++) {
    const pm = doc.pageMetrics[i];
    if (pm && pm.sourceId == null) pm.sourceId = primaryId;
  }
}

/**
 * Build an independent snapshot of every per-page array entry at index `i`, for later insertion via `insertPages`.
 * Call `materializeSourcePages(doc)` and `materializeSourceIds(doc)` first so the cloned `pageMetrics.sourcePageN`/`sourceId` are concrete.
 * @param {ScribeDoc} doc
 * @param {number} i - Source page index.
 */
function snapshotPage(doc, i) {
  const { active } = doc.pageStore;
  /** @type {Map<string, string>} */
  const wordIdMap = new Map();
  /** @type {Object<string, OcrPage>} */
  const copies = {};
  for (const name of active === null ? doc.pageStore.names : [active, ...doc.pageStore.names.filter((x) => x !== active)]) {
    const page = doc.pageStore.readOnlyPage(i, name, true);
    if (!page) continue;
    copies[name] = clonePage(page);
    for (const [oldId, newId] of reIdPage(copies[name])) if (!wordIdMap.has(oldId)) wordIdMap.set(oldId, newId);
  }
  /** @type {Object<string, string>} */
  const ocrRaw = {};
  for (const [engine, arr] of Object.entries(doc.ocrRaw)) {
    ocrRaw[engine] = Array.isArray(arr) && i < arr.length ? arr[i] : '';
  }
  const cloneAt = (arr) => (Array.isArray(arr) ? structuredClone(arr[i]) : undefined);
  const refAt = (arr) => (Array.isArray(arr) ? arr[i] : undefined);
  // Re-group the cloned highlight annotations so the copy's highlights form their own group.
  // Otherwise deleting the source's highlight (matched by group id) would also clear the copy's, and vice-versa.
  const annotations = cloneAt(doc.annotations.pages);
  const groupIdMap = new Map();
  if (Array.isArray(annotations)) {
    for (const annot of annotations) {
      if (!annot || annot.groupId == null) continue;
      if (!groupIdMap.has(annot.groupId)) groupIdMap.set(annot.groupId, getRandomAlphanum(10));
      annot.groupId = groupIdMap.get(annot.groupId);
    }
  }
  // Remap `markupSources` group ids alongside the cloned rows so untouched markups on the copied page still match.
  /** @type {?Array<{srcRef: number, row: AnnotationHighlight}>} */
  const markupSources = cloneAt(doc.markupSources.pages) ?? null;
  for (const source of markupSources || []) source.row.groupId = groupIdMap.get(source.row.groupId) ?? source.row.groupId;

  const contentEdits = cloneAt(doc.contentEdits.pages);
  if (Array.isArray(contentEdits)) {
    const editGroupIdMap = new Map();
    for (const rec of contentEdits) {
      if (!rec) continue;
      rec.id = getRandomAlphanum(10);
      // A record's font object numbers belong to the source document, and a composed export renumbers objects.
      // Keeping them would veto every glyph match on the pasted page, while unicode and origin still identify the text.
      if (rec.glyphs) for (const g of rec.glyphs) delete g.fontObjNum;
      if (rec.groupId == null) continue;
      if (!editGroupIdMap.has(rec.groupId)) editGroupIdMap.set(rec.groupId, getRandomAlphanum(10));
      rec.groupId = editGroupIdMap.get(rec.groupId);
    }
  }

  const held = doc.pageStore.extras(i, false);
  const nativeTextSrc = structuredClone(held ? held.nativeText : /** @type {Array<Record<string, NativeTextWord>>} */ (looseOf.get(doc.nativeText.pages))[i]);
  /** @type {Record<string, NativeTextWord>} */
  const nativeText = {};
  if (nativeTextSrc) {
    for (const [id, entry] of Object.entries(nativeTextSrc)) nativeText[wordIdMap.get(id) || id] = entry;
  }

  const fillShapes = structuredClone(held ? held.fillShapes : /** @type {Array<?PageFillShapes>} */ (looseOf.get(doc.fillShapes.pages))[i]);
  if (fillShapes?.glyphBoxes) {
    for (const g of fillShapes.glyphBoxes) g.id = wordIdMap.get(g.id) || g.id;
  }

  /** @type {Object<string, import('./pageStore.js').PageSnapshot>} */
  const slots = {};
  for (const [name, copy] of Object.entries(copies)) slots[name] = PageStore.snapshotOfPage(copy, name === 'pdf' ? { nativeText, fillShapes: fillShapes ?? null } : null);

  /** @type {?TruthPageRecord} */
  const truth = cloneAt(doc.truth.pages) ?? null;
  if (truth) {
    for (const key of /** @type {const} */ (['words', 'unresolved'])) {
      const src = truth[key];
      if (!src) continue;
      const remapped = {};
      for (const [id, entry] of Object.entries(src)) remapped[wordIdMap.get(id) || id] = entry;
      truth[key] = remapped;
    }
  }

  const layoutRegions = cloneAt(doc.layoutRegions.pages);
  if (layoutRegions) {
    const regions = Object.values(layoutRegions.boxes);
    layoutRegions.boxes = {};
    for (const region of regions) {
      region.id = getRandomAlphanum(10);
      layoutRegions.boxes[region.id] = region;
    }
  }
  const layoutDataTables = cloneAt(doc.layoutDataTables.pages);
  for (const table of layoutDataTables ? layoutDataTables.tables : []) {
    table.id = getRandomAlphanum(10);
    for (const column of table.boxes) column.id = getRandomAlphanum(10);
  }

  return {
    slots,
    active,
    ocrRaw,
    pageMetrics: structuredClone(doc.pageMetrics[i]),
    layoutRegions,
    layoutDataTables,
    annotations,
    contentEdits,
    nativeText: slots.pdf ? null : nativeText,
    fillShapes: slots.pdf ? null : (fillShapes ?? null),
    stampSources: cloneAt(doc.stampSources.pages) ?? null,
    markupSources,
    liftedAnnotTypes: refAt(doc._liftedAnnotTypes.pages) ?? null,
    truth,
    // A copy gets fresh line and paragraph ids, which the source markup's placeholders would no longer name.
    hocrSource: null,
    ocrFileDims: cloneAt(doc.ocrFileDims.pages) ?? null,
    srcDocId: doc.id,
    vis: cloneAt(doc.vis),
    ocrTiming: cloneAt(doc.ocrTiming),
    convertPageWarn: cloneAt(doc.convertPageWarn),
    pageStats: cloneAt(doc.inputData.pageStats),
    xmlMode: refAt(doc.inputData.xmlMode),
    ocrApplied: refAt(doc.inputData.ocrApplied),
    wordsEdited: refAt(doc.inputData.wordsEdited),
    fileName: doc.inputData.imageMode ? doc.inputData.inputFileNames[i] : undefined,
    nativeSrc: refAt(doc.images.nativeSrc),
    pdfDims300: refAt(doc.images.pdfDims300),
    // The origin's render pool (shared by reference), so a page pasted into another document rasters from its true source.
    // `null` for image-source pages, whose raster rides in `nativeSrc`.
    renderSource: doc.images.sources.get(doc.pageMetrics[i].sourceId) ?? null,
  };
}

/**
 * Replace `doc.outline`'s contents in place, keeping the array reference stable
 * so UI bindings and history snapshots hold a live handle across page/outline edits.
 * @param {ScribeDoc} doc
 * @param {Array<import('../objects/outlineObjects.js').OutlineNode>} nodes
 */
function setDocOutline(doc, nodes) {
  doc.outline.length = 0;
  for (const n of nodes) doc.outline.push(n);
}

/**
 * Remap the document outline after a page-order edit.
 * Bookmarks whose page was removed are dropped, and their surviving descendants promoted.
 * @param {ScribeDoc} doc
 * @param {Array<?number>} tags - `tags[newPos]` is the pre-edit index of the page now at `newPos`, or null for a freshly inserted page.
 */
function remapOutlineByTags(doc, tags) {
  if (!doc.outline.length) return;
  const newByOld = new Map();
  tags.forEach((old, newPos) => { if (old != null && !newByOld.has(old)) newByOld.set(old, newPos); });
  setDocOutline(doc, remapOutline(doc.outline, (old) => (newByOld.has(old) ? newByOld.get(old) : null)));
}

/**
 * Remap internal link destinations across `doc.annotations.pages` after a page-order edit.
 * Links to removed pages are dropped.
 * Does not mutate `doc.annotations.pages`.
 * @param {ScribeDoc} doc
 * @param {Array<?number>} tags - `tags[newPos]` is the pre-edit index of the page now at `newPos`, or null for a freshly inserted page.
 * @returns {Array<[number, Array<Annotation>]>} `[pageIndex, annotations]` pairs for changed pages.
 */
function remapAnnotationDestsByTags(doc, tags) {
  const { pages } = doc.annotations;
  /** @type {Array<[number, Array<Annotation>]>} */
  const changes = [];
  const newByOld = new Map();
  tags.forEach((old, newPos) => { if (old != null && !newByOld.has(old)) newByOld.set(old, newPos); });
  for (let i = 0; i < pages.length; i++) {
    const arr = pages[i];
    if (!arr || !arr.some((a) => a.type === 'link' && a.dest)) continue;
    let changed = false;
    /** @type {Array<Annotation>} */
    const next = [];
    for (const entry of arr) {
      if (entry.type !== 'link' || !entry.dest) { next.push(entry); continue; }
      const ni = newByOld.get(entry.dest.pageIndex);
      if (ni === undefined) { changed = true; continue; }
      if (ni === entry.dest.pageIndex) { next.push(entry); continue; }
      changed = true;
      next.push({ ...entry, dest: { ...entry.dest, pageIndex: ni } });
    }
    if (changed) changes.push([i, next]);
  }
  return changes;
}

/**
 * Re-align the document's FOREIGN render sources (the pools of pages copied in from other documents) with a restored page state,
 * so undo/redo of a cross-document paste tracks its source rather than leaking it.
 * A source the target references but the doc dropped is re-registered (redo of the paste).
 * A source the doc holds but the target does not is released (undo of the paste), terminating that source's worker pool once no live document still holds it.
 * The document's own primary source is never touched, since it is not part of any page op.
 * @param {ScribeDoc} doc
 * @param {?Map<number, import('./imageContainer.js').RenderSource>} target - Foreign sources captured with the snapshot.
 */
function reconcileForeignSources(doc, target) {
  if (!target) return;
  const { images } = doc;
  for (const [id, src] of target) {
    if (!images.sources.has(id)) { images.sources.set(id, src); src.refCount += 1; }
  }
  for (const [id, src] of [...images.sources]) {
    if (id === images.primarySourceId || target.has(id)) continue;
    images.sources.delete(id);
    src.refCount -= 1;
    if (src.refCount <= 0) src.terminate();
  }
}

/**
 * State of a single inserted or removed page across text layers and per-page arrays.
 * @typedef {Object} PageColumn
 * @property {Object<string, import('./pageStore.js').PageSnapshot>} slots - Snapshots keyed by text layer name.
 * @property {Map<Array<unknown>, unknown>} values - Entry for this page in each populated per-page array, keyed by the array.
 */

/**
 * A reorder of the document's pages.
 * @typedef {Object} PageRemap
 * @property {Array<?number>} tags - Per new page index, the previous page index or null for a newly inserted page.
 * @property {Map<number, PageColumn>} arriving - Per-page state for each newly inserted page index.
 * @property {?Array<[number, Array<Annotation>|undefined]>} annots - Explicit annotation lists to write at specific new page indices.
 *   When null, internal link destinations are remapped automatically from `tags`.
 */

/**
 * Reorder, insert, or remove pages across the document's text layers and per-page arrays.
 * @param {ScribeDoc} doc
 * @param {PageRemap} remap
 * @returns {PageRemap} Inverse remap that restores the previous page state.
 */
function remapPages(doc, { tags, arriving, annots }) {
  const oldLength = doc.pageMetrics.length;
  const kept = new Set(tags);
  const slotsLeft = doc.pageStore.remap(tags, oldLength, new Map([...arriving].map(([pos, column]) => [pos, column.slots])));
  /** @type {Map<number, PageColumn>} */
  const leaving = new Map();
  for (let old = 0; old < oldLength; old++) {
    if (!kept.has(old)) leaving.set(old, { slots: slotsLeft.get(old) || {}, values: new Map() });
  }
  for (const arr of densePageArrays(doc)) {
    const full = arr.length === oldLength;
    /** @type {Array<unknown>} */
    const next = [];
    tags.forEach((old, pos) => {
      if (old !== null) {
        if (old in arr) next[pos] = arr[old];
        return;
      }
      const values = arriving.get(pos)?.values;
      if (full || values?.has(arr)) next[pos] = values?.get(arr);
    });
    for (const [old, column] of leaving) if (old in arr) column.values.set(arr, arr[old]);
    arr.length = 0;
    next.forEach((value, pos) => { arr[pos] = value; });
    arr.length = full ? tags.length : next.length;
  }
  // pageStore.remap skips the angle sink because pageMetrics are still at their old indices until this loop finishes.
  doc.pageStore.syncAngles();
  /** @type {Array<[number, Array<Annotation>|undefined]>} */
  const annotsBack = [];
  for (const [pos, list] of annots || remapAnnotationDestsByTags(doc, tags)) {
    const old = tags[pos];
    if (old !== null) annotsBack.push([old, doc.annotations.pages[pos]]);
    doc.annotations.pages[pos] = list;
  }
  clearImageCaches(doc);
  renumberPages(doc);
  doc.inputData.pageCount = doc.pageMetrics.length;
  doc.images.pageCount = doc.pageMetrics.length;
  /** @type {Array<?number>} */
  const back = new Array(oldLength).fill(null);
  tags.forEach((old, pos) => { if (old !== null) back[old] = pos; });
  return { tags: back, arriving: leaving, annots: annotsBack };
}

/**
 * One step in a page undo or redo entry.
 * Exactly one property is set.
 * @typedef {Object} PageStep
 * @property {PageRemap} [remap]
 * @property {Array<[import('../objects/pageMetricsObjects.js').PageMetrics, number|undefined]>} [rotations]
 * @property {Array<import('../objects/pageMetricsObjects.js').PageMetrics>} [unsource] - Pages whose `sourcePageN` resets to `null`.
 * @property {Array<import('../objects/pageMetricsObjects.js').PageMetrics>} [resource] - Pages whose `sourcePageN` is materialized from their current index.
 */

/**
 * Undo or redo entry for a recorded page operation.
 * @typedef {Object} PageHistoryEntry
 * @property {Array<PageStep>} steps
 * @property {?Array<import('../objects/outlineObjects.js').OutlineNode>} outline - Saved outline to restore, or null when empty before and after.
 * @property {?Map<number, import('./imageContainer.js').RenderSource>} foreign - Foreign render sources to restore, or null when unchanged.
 */

/**
 * Bounded undo/redo history for a document's page and outline operations.
 */
class PageHistory {
  static LIMIT = 100;

  /** @param {ScribeDoc} doc */
  constructor(doc) {
    this.doc = doc;
    /** @type {Array<PageHistoryEntry>} */
    this.undoStack = [];
    /** @type {Array<PageHistoryEntry>} */
    this.redoStack = [];
    /**
     * Undo steps collected in execution order for the operation being recorded, or null when idle.
     * @type {?Array<PageStep>}
     */
    this.recording = null;
  }

  get canUndo() { return this.undoStack.length > 0; }

  get canRedo() { return this.redoStack.length > 0; }

  /**
   * Run a page or outline mutation `fn` and record it as one undoable step.
   * Outline and foreign render-source changes are captured automatically.
   * Page reorders in `fn` must go through `remap`, and other per-page edits through `note`.
   * @param {() => void} fn
   * @param {string} [label]
   */
  record(fn, label = 'Edited pages') {
    if (this.recording) { fn(); return; }
    const { doc } = this;
    const primaryId = doc.images.primarySourceId;
    const outline = cloneOutline(doc.outline);
    const foreign = new Map([...doc.images.sources].filter(([id]) => id !== primaryId));
    this.recording = [];
    /** @type {Array<PageStep>} */
    let steps;
    try {
      fn();
    } finally {
      steps = this.recording;
      this.recording = null;
    }
    const foreignNow = [...doc.images.sources.keys()].filter((id) => id !== primaryId);
    this.undoStack.push({
      steps: steps.reverse(),
      outline: outline.length || doc.outline.length ? outline : null,
      foreign: foreignNow.length !== foreign.size || foreignNow.some((id) => !foreign.has(id)) ? foreign : null,
    });
    if (this.undoStack.length > PageHistory.LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
    // The timeline entry delegates back to this stack rather than replacing it, so its depth stays a valid baseline for callers that unwind a group of page ops back to a saved depth.
    doc.docHistory.record({
      surface: 'page',
      label,
      undo: () => { this.undo(); },
      redo: () => { this.redo(); },
    });
  }

  /**
   * Append an undo step to the operation currently being recorded.
   * @param {PageStep} step
   */
  note(step) {
    /** @type {Array<PageStep>} */ (this.recording).push(step);
  }

  /**
   * Reorder, insert, or delete pages and update the outline within the operation currently being recorded.
   * @param {Array<?number>} tags - Per new page index, the previous page index or null for a newly inserted page.
   * @param {Map<number, PageColumn>} [arriving] - Per-page state for each newly inserted page index.
   */
  remap(tags, arriving = new Map()) {
    const { doc } = this;
    const unsourced = doc.pageMetrics.filter((pm) => pm && pm.sourcePageN == null);
    if (unsourced.length) {
      materializeSourcePages(doc);
      this.note({ unsource: unsourced });
    }
    this.note({ remap: remapPages(doc, { tags, arriving, annots: null }) });
    remapOutlineByTags(doc, tags);
  }

  /**
   * Apply a history entry to the document and return its inverse entry.
   * @param {PageHistoryEntry} entry
   * @returns {PageHistoryEntry}
   */
  #apply(entry) {
    const { doc } = this;
    const primaryId = doc.images.primarySourceId;
    /** @type {PageHistoryEntry} */
    const back = {
      steps: [],
      outline: entry.outline ? cloneOutline(doc.outline) : null,
      foreign: entry.foreign ? new Map([...doc.images.sources].filter(([id]) => id !== primaryId)) : null,
    };
    for (const step of entry.steps) {
      if (step.remap) back.steps.unshift({ remap: remapPages(doc, step.remap) });
      if (step.rotations) {
        back.steps.unshift({ rotations: step.rotations.map(([pm]) => [pm, pm.rotation]) });
        for (const [pm, rotation] of step.rotations) pm.rotation = rotation;
      }
      if (step.unsource) {
        for (const pm of step.unsource) pm.sourcePageN = null;
        back.steps.unshift({ resource: step.unsource });
      }
      if (step.resource) {
        materializeSourcePages(doc);
        back.steps.unshift({ unsource: step.resource });
      }
    }
    if (entry.outline) setDocOutline(doc, cloneOutline(entry.outline));
    reconcileForeignSources(doc, entry.foreign);
    return back;
  }

  /** Undo the last recorded page operation. @returns {boolean} whether anything was undone. */
  undo() {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.redoStack.push(this.#apply(entry));
    return true;
  }

  /** Redo the last undone page operation. @returns {boolean} whether anything was redone. */
  redo() {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.undoStack.push(this.#apply(entry));
    return true;
  }

  clear() {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }
}

/**
 * One step of the document's undo timeline.
 * @typedef {Object} DocHistoryEntry
 * @property {string} surface
 * @property {string} label
 * @property {() => any} undo
 * @property {() => any} redo
 * @property {Array<DocHistoryEntry>} [children] - The steps a group folds into one.
 * @property {{annotations: {pages: Array<Array<object>>}, list: Array<number>, before: Array<Array<object>>, after: Array<Array<object>>}} [annotStates]
 *   The two states an annotation step moves between, one pair per page of `list`.
 */

/**
 * The document's single undo/redo timeline, ordered across every editing surface.
 * Each surface keeps its own restore logic and registers one entry here per user action.
 */
export class DocHistory {
  static LIMIT = 100;

  constructor() {
    /** @type {Array<DocHistoryEntry>} */
    this.undoStack = [];
    /** @type {Array<DocHistoryEntry>} */
    this.redoStack = [];
    // Undo handlers re-enter the same mutation functions that record entries, so recording is suspended while one is restoring.
    this.suspended = false;
    /** @type {?Array<DocHistoryEntry>} */
    this._fold = null;
  }

  get canUndo() { return this.undoStack.length > 0; }

  get canRedo() { return this.redoStack.length > 0; }

  /** @param {DocHistoryEntry} entry */
  record(entry) {
    if (this.suspended) return;
    if (this._fold) { this._fold.push(entry); return; }
    this.undoStack.push(entry);
    if (this.undoStack.length > DocHistory.LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  /**
   * Run `fn` and fold every entry it records into one undoable step.
   * `fn` must be synchronous.
   * A group left open across an await would fold unrelated edits recorded in the gap into this step.
   * A group opened inside another group folds into the outer one.
   * @param {string} label - Description of the step for the undo timeline, e.g. "Marked for redaction".
   * @param {() => any} fn
   * @returns {any} `fn`'s return value.
   */
  group(label, fn) {
    if (this.suspended || this._fold) return fn();
    this._fold = [];
    let result;
    try {
      result = fn();
    } finally {
      const entries = this._fold;
      this._fold = null;
      if (entries.length === 1) this.record({ ...entries[0], label });
      if (entries.length > 1) {
        // A child that returns no page list forces a full rebuild for the whole step.
        const runAll = (list, dir) => {
          let pages = [];
          for (const e of list) {
            const res = e[dir]();
            if (pages && Array.isArray(res)) pages.push(...res);
            else pages = null;
          }
          return pages;
        };
        const reversed = entries.slice().reverse();
        this.record({
          surface: 'group',
          label,
          undo: () => runAll(reversed, 'undo'),
          redo: () => runAll(entries, 'redo'),
          // Kept so `prependAnnotRows` can reach the annotation states its steps hold.
          children: entries,
        });
      }
    }
    return result;
  }

  /**
   * Record a field-level edit to existing annotation rows as one undoable entry.
   * `recordAnnots` cannot see field edits, since it captures rows by reference, so field-editing callers use this instead.
   * @param {Array<object>} rows - The annotation rows `fn` may edit.
   * @param {Array<string>} fields - The property names `fn` may change.
   * @param {Array<number>} pages - The page indices the rows live on.
   * @param {string} label - Description of the edit for the undo timeline, e.g. "Edited comment".
   * @param {() => any} fn
   * @returns {any} `fn`'s return value.
   */
  recordAnnotFields(rows, fields, pages, label, fn) {
    if (this.suspended) return fn();
    // A null cell means the field was absent, so undo/redo restore absence with delete rather than writing undefined.
    const capture = () => rows.map((r) => fields.map((f) => (f in r ? { value: r[f] } : null)));
    const before = capture();
    const result = fn();
    const after = capture();
    const changed = before.some((row, i) => row.some((cell, j) => {
      const a = after[i][j];
      return (cell === null) !== (a === null) || (cell !== null && a !== null && cell.value !== a.value);
    }));
    if (!changed) return result;
    const apply = (snap) => () => {
      rows.forEach((r, i) => fields.forEach((f, j) => {
        const cell = snap[i][j];
        if (cell === null) delete r[f];
        else r[f] = cell.value;
      }));
      return pages.slice();
    };
    this.record({
      surface: 'annot', label, undo: apply(before), redo: apply(after),
    });
    return result;
  }

  /**
   * Undo the most recent action on any surface.
   * @returns {?{surface: string, label: string, pages: ?Array<number>}} What was undone, or null when the timeline is empty.
   *   `pages` lists the page indices the action touched, or is null when the caller should rebuild the whole view.
   */
  undo() {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.suspended = true;
    let pages = null;
    try {
      const res = entry.undo();
      if (Array.isArray(res)) pages = res;
    } finally {
      this.suspended = false;
    }
    this.redoStack.push(entry);
    return { surface: entry.surface, label: entry.label, pages };
  }

  /**
   * Re-apply the most recently undone action.
   * @returns {?{surface: string, label: string, pages: ?Array<number>}}
   */
  redo() {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.suspended = true;
    let pages = null;
    try {
      const res = entry.redo();
      if (Array.isArray(res)) pages = res;
    } finally {
      this.suspended = false;
    }
    this.undoStack.push(entry);
    return { surface: entry.surface, label: entry.label, pages };
  }

  /**
   * Capture the annotation rows an edit is about to touch, to pair with a `recordAnnots` call after the mutation.
   * @param {{ pages: Array<Array<object>> }} annotations - The document's annotation store.
   * @param {?Array<number>} ns - Page indices the edit may touch; null means every page.
   * @returns {{ annotations: object, list: Array<number>, before: Array<Array<object>> }}
   */
  // eslint-disable-next-line class-methods-use-this
  snapshotAnnots(annotations, ns) {
    const list = [...new Set(ns ?? annotations.pages.map((_, i) => i))]
      .filter((n) => n >= 0 && n < annotations.pages.length);
    // Rows are captured by reference, so code holding a row reference still matches it after an undo or redo.
    return { annotations, list, before: list.map((n) => (annotations.pages[n] || []).slice()) };
  }

  /**
   * Record the annotation edit performed since `snapshotAnnots` as one undoable entry.
   * @param {ReturnType<DocHistory['snapshotAnnots']>} snap
   * @param {string} label - Description of the edit for the undo timeline, e.g. "Added highlight".
   */
  recordAnnots(snap, label) {
    const { annotations, list, before } = snap;
    const after = list.map((n) => (annotations.pages[n] || []).slice());
    const changed = [];
    for (let i = 0; i < list.length; i++) {
      if (before[i].length !== after[i].length || before[i].some((row, j) => row !== after[i][j])) changed.push(i);
    }
    if (changed.length === 0) return;
    // Both directions install copies, so the captured arrays stay pristine across repeated undo and redo cycles.
    this.record({
      surface: 'annot',
      label,
      undo: () => { changed.forEach((i) => { annotations.pages[list[i]] = before[i].slice(); }); return changed.map((i) => list[i]); },
      redo: () => { changed.forEach((i) => { annotations.pages[list[i]] = after[i].slice(); }); return changed.map((i) => list[i]); },
      // `prependAnnotRows` edits these arrays in place, and the undo and redo closures read the same ones.
      annotStates: {
        annotations, list, before, after,
      },
    });
  }

  /**
   * Put `rows` at the start of every recorded state of page `n`'s annotations.
   * Call it for rows that reach a page without being an edit, such as the page's own annotations read from the PDF after the user had already annotated it.
   * Otherwise undoing the user's edit would restore a state from before the rows arrived, and remove them.
   * @param {{ pages: Array<Array<object>> }} annotations - The document's annotation store.
   * @param {number} n
   * @param {Array<object>} rows
   */
  prependAnnotRows(annotations, n, rows) {
    if (rows.length === 0) return;
    const pending = [...this.undoStack, ...this.redoStack];
    for (let k = 0; k < pending.length; k++) {
      const entry = pending[k];
      if (entry.children) pending.push(...entry.children);
      const states = entry.annotStates;
      if (!states || states.annotations !== annotations) continue;
      const i = states.list.indexOf(n);
      if (i < 0) continue;
      states.before[i] = [...rows, ...states.before[i]];
      states.after[i] = [...rows, ...states.after[i]];
    }
  }

  /**
   * Capture the layout regions and data tables an edit is about to touch, to pair with a `recordLayout` call after the mutation.
   * @param {ScribeDoc} doc
   * @param {?Array<number>} ns - Page indices the edit may touch; null means every page.
   */
  // eslint-disable-next-line class-methods-use-this
  snapshotLayout(doc, ns) {
    const list = [...new Set(ns ?? doc.layoutDataTables.pages.map((_, i) => i))]
      .filter((n) => n >= 0 && n < doc.layoutDataTables.pages.length);
    // Deep clones rather than reference captures: drags and splits mutate coords and back-references in place.
    const capture = (/** @type {number} */ n) => ({
      regions: removeCircularRefsRegions([doc.layoutRegions.pages[n]])[0],
      tables: removeCircularRefsDataTables([doc.layoutDataTables.pages[n]])[0],
    });
    return {
      doc, list, capture, before: list.map(capture),
    };
  }

  /**
   * Record the layout edit performed since `snapshotLayout` as one undoable entry.
   * Clears the `default` flag on a page's regions or tables, whichever changed, as part of the undoable entry.
   * @param {ReturnType<DocHistory['snapshotLayout']>} snap
   * @param {string} label - Description of the edit for the undo timeline, e.g. "Split column".
   */
  recordLayout(snap, label) {
    if (this.suspended) return;
    const {
      doc, list, capture, before,
    } = snap;
    /** @type {Array<number>} */
    const changed = [];
    for (let i = 0; i < list.length; i++) {
      const now = capture(list[i]);
      const regionsChanged = JSON.stringify(now.regions) !== JSON.stringify(before[i].regions);
      const tablesChanged = JSON.stringify(now.tables) !== JSON.stringify(before[i].tables);
      if (regionsChanged) doc.layoutRegions.pages[list[i]].default = false;
      if (tablesChanged) doc.layoutDataTables.pages[list[i]].default = false;
      if (regionsChanged || tablesChanged) changed.push(i);
    }
    if (changed.length === 0) return;
    const after = changed.map((i) => capture(list[i]));
    // Both directions install fresh clones into the live page wrappers, so page identity survives and the captured states stay pristine across repeated undo and redo cycles.
    const install = (/** @type {number} */ n, /** @type {ReturnType<typeof capture>} */ state) => {
      const clone = structuredClone(state);
      const regionsPage = doc.layoutRegions.pages[n];
      regionsPage.boxes = clone.regions.boxes;
      Object.values(regionsPage.boxes).forEach((box) => { box.page = regionsPage; });
      regionsPage.default = clone.regions.default;
      const tablesPage = doc.layoutDataTables.pages[n];
      tablesPage.tables.length = 0;
      clone.tables.tables.forEach((table) => {
        table.page = tablesPage;
        table.boxes.forEach((box) => { box.table = table; });
        tablesPage.tables.push(table);
      });
      tablesPage.default = clone.tables.default;
    };
    this.record({
      surface: 'layout',
      label,
      undo: () => { changed.forEach((i) => install(list[i], before[i])); return changed.map((i) => list[i]); },
      redo: () => { changed.forEach((i, k) => install(list[i], after[k])); return changed.map((i) => list[i]); },
    });
  }

  clear() {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }
}

let docIdCounter = 0;

/**
 * Every document created in this process.
 * `scribe.terminate()` closes these, so releasing the shared pool cannot strand a document's PDF workers.
 * A document stays listed after `close()`, because a closed document can import another file and spawn a new pool.
 * @type {Set<WeakRef<ScribeDoc>>}
 */
export const liveDocs = new Set();

const liveDocsFinalizer = new FinalizationRegistry((/** @type {WeakRef<ScribeDoc>} */ ref) => liveDocs.delete(ref));

let warnedDocTerminate = false;

/**
 * A single document being processed, holding its imported pages, OCR text, layout, and fonts.
 */
export class ScribeDoc {
  static defaults = scribeDocDefaults;

  constructor() {
    /**
     * Identifier for the document currently loaded into this object.
     */
    this.id = ++docIdCounter;

    const selfRef = new WeakRef(this);
    liveDocs.add(selfRef);
    liveDocsFinalizer.register(this, selfRef);

    /** Input modes and basic file metadata for this document. */
    this.inputData = new InputData();

    /** The document's text layers. */
    this.pageStore = new PageStore((n, angle) => { if (this.pageMetrics[n]) this.pageMetrics[n].angle = angle; });

    /** @type {Object<string, Array<string>>} */
    this.ocrRaw = { active: [] };

    /** @type {Array<PageMetrics>} */
    this.pageMetrics = [];

    /**
     * Per-page gzipped debug visualization instructions.
     * Populated when recognition runs with `debugVis` enabled.
     * Render to canvases on demand with `renderVis`.
     * @type {Array<Uint8Array>}
     */
    this.vis = [];

    /**
     * Per-page recognition cost by OCR layer name, milliseconds by timing code.
     * @type {Array<Record<string, OcrPageTiming>|undefined>}
     */
    this.ocrTiming = [];

    /** @type {Array<Object<string, string>>} */
    this.convertPageWarn = [];

    /** @type {{ debugImg: {[key: string]: Array<Array<CompDebug>> | undefined} }} */
    this.debug = { debugImg: {} };

    /** @type {{ pages: Array<LayoutPage> }} */
    this.layoutRegions = { pages: [] };

    /** @type {{ pages: Array<LayoutDataTablePage> }} */
    this.layoutDataTables = { pages: [] };

    /**
     * `restored` marks a `.scribe`-restored state, which a fresh parse must not overwrite.
     * Every mutation of these arrays must record on `docHistory` (`snapshotAnnots`/`recordAnnots`, or `recordAnnotFields` for field edits).
     * An unrecorded mutation is silently destroyed when a later undo restores its page's array.
     * @type {{ pages: Array<Array<Annotation>>, restored: boolean }}
     */
    this.annotations = { pages: [], restored: false };

    /**
     * PDF export applies these destructively to the content stream.
     * `.scribe` saves keep them unapplied.
     * @type {{ pages: Array<Array<ContentEdit>> }}
     */
    this.contentEdits = { pages: [] };

    /**
     * Per-page native-text metadata, keyed by word id.
     * Presence of an entry marks that word editable.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * @type {{pages: Array<Record<string, NativeTextWord>>}}
     */
    this.nativeText = extrasPages(this, 'nativeText');

    /**
     * Per-page ground-truth process records.
     * Serialized only into the `.scribe` session block, so a default export omits it.
     * @type {{pages: Array<?TruthPageRecord>}}
     */
    this.truth = { pages: [] };

    /**
     * Source hOCR markup for layers imported from hOCR.
     * `head` maps layer names to `ocr-*` `<meta>` tags.
     * `pages[n]` maps layer names to JSON-encoded `HocrSourcePage` objects.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * @type {{head: Record<string, Array<string>>, pages: Array<?Record<string, import('./pageStore.js').HeldRecord>>}}
     */
    this.hocrSource = { head: {}, pages: [] };

    /**
     * Per page and layer name, the `[width, height]` in pixels of the file or result that produced the layer's text.
     * Recorded only when that text was converted to the page-pixel frame, so hOCR and ALTO exports can write it back in those dimensions.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * @type {{pages: Array<?Record<string, [number, number]>>}}
     */
    this.ocrFileDims = { pages: [] };

    /**
     * Characters recorded against Type 3 glyph outlines, keyed by the glyph's path hash.
     * The parser's `type3GlyphMappings` option and the PDF export use the same key.
     * Written through `setType3GlyphMappings`, which applies each change to the words in place.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * @type {Map<string, string>}
     */
    this.type3GlyphMappings = new Map();

    /**
     * Per-page image/path placements and fill-detection shapes from the PDF parse, in the page-pixel frame.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * A restore beside the PDF runs no parse of its own, so the persisted copy is what keeps Edit Graphics working there.
     * @type {{pages: Array<?PageFillShapes>}}
     */
    this.fillShapes = extrasPages(this, 'fillShapes');

    /**
     * Per page, the stamp annotations the PDF parse lifted into `annotations`, each with its box as read.
     * A render or export compares a page's stamp annotation rows against this to tell an untouched annotation from a moved or deleted one.
     * @type {{pages: Array<?Array<{srcRef: number, bbox: bbox}>>}}
     */
    this.stampSources = { pages: [] };

    /**
     * Per page, the text markup the PDF parse lifted into `annotations`, each with its source object's number and its row as read.
     * A render or export leaves a row that still equals its entry to the source object, which holds more than the row does.
     * @type {{pages: Array<?Array<{srcRef: number, row: AnnotationHighlight}>>}}
     */
    this.markupSources = { pages: [] };

    /**
     * Per-page sets of annotation types lifted from the source PDF, or null for pages whose PDF annotations were not read.
     * Import lifts each type from a PDF once per page.
     * PDF export drops source annotations only for types present in the page's set.
     * Pages share Set instances, so replace a page's entry instead of mutating the set in place.
     * @type {{pages: Array<?Set<string>>}}
     */
    this._liftedAnnotTypes = { pages: [] };

    /**
     * Cross-page table links the automatic pass found plausible but would not make on its own.
     * In-memory only, recomputed at import and never serialized.
     * @type {Array<{n: number, prevN: number, tableId: string, prevTableId: string, reason: string}>}
     */
    this.tableLinkSuggestions = [];

    /**
     * Workbook export preferences, keyed by the id of a chain's head table.
     * `names` holds only the sheet names the user typed.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * @type {{excluded: Record<string, true>, names: Record<string, string>}}
     */
    this.tableExport = { excluded: {}, names: {} };

    /**
     * Assistant conversations, in creation order.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * @type {{chats: Array<AssistantChatRecord>}}
     */
    this.assistantChats = { chats: [] };

    /**
     * The Redactions workspace's term list.
     * The marks themselves are ordinary `redact` annotations, so this store only maps terms to them.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * @type {{terms: Array<RedactionTermRecord>, matchCase: boolean, scannedAt: ?string}}
     */
    this.redactions = { terms: [], matchCase: false, scannedAt: null };

    /**
     * When this document was last edited and last recognized, as epoch milliseconds.
     * Set by the app when it saves, never by edits or recognition.
     * Serialized only into the `.scribe` `session` block, so a default export omits it.
     * @type {{editedAt: ?number, recognizedAt: ?number}}
     */
    this.sessionMarks = { editedAt: null, recognizedAt: null };

    /**
     * Document outline (bookmarks) as an editable tree; destinations are zero-based page indices.
     * Empty when the document has no bookmarks. Populated from the PDF on open (`ImageStore.openMainPDF`).
     * @type {Array<import('../objects/outlineObjects.js').OutlineNode>}
     */
    this.outline = [];

    /**
     * Embedded files and, for a portfolio, the collection that presents them.
     * Derived from the PDF on every open and never serialized.
     * `files` is empty for a document with none.
     * @type {import('../pdf/parseAttachments.js').Attachments}
     */
    this.attachments = { collection: null, files: [] };

    /**
     * Resolves once this document's text extraction has completed and its PDF's own annotations are stored.
     * Already resolved except during a `deferText` import, where both continue in the background after `importFiles` returns.
     * Resolves rather than rejects on `terminate()`, so waiters cannot hang on a dead worker pool.
     * @type {Promise<?{type: ?('image'|'text'|'ocr')}>}
     */
    this.textReady = Promise.resolve(null);

    /**
     * Settles a pending deferred `textReady`.
     * Non-null exactly while a deferred extraction is in flight, so it doubles as the "text not ready yet" test.
     * @type {?() => void}
     */
    this._textReadySettle = null;

    /** Whether a deferred extraction is still waiting for the host's `textStart`, with nothing yet in flight. */
    this._textStartPending = false;

    /**
     * Saved-file page table held until the document's page records finish loading.
     * Per-page `flags` describe page graphics only for a `pdf` layer and are 0 for other layers.
     * @type {?{layer: ?string, pages: Array<?{flags: number, words: number, nativeWords: number, textSource: ?string}>}}
     */
    this._savedTable = null;

    /**
     * Baseline state from the last saved-file load or save, used to diff incremental saves.
     * @type {?{layer: ?string, keys: Array<?number|string>, keyOf: Map<import('./pageStore.js').HeldRecord, number|string>, baseBlocks: Record<string, unknown>, basePages: number}}
     */
    this._saved = null;

    /**
     * Saved PDF metadata for external render sources from the last saved-file load or save, keyed by `RenderSource.id`.
     * Each entry records the stored PDF's `key`, the `RenderSource` page indices in stored-PDF page order (`pages`), and each page's `[width, height]` at 300 DPI (`dims300`).
     * @type {Map<number, {key: string, pages: Array<number>, dims300: Array<[number, number]>}>}
     */
    this._savedOrigins = new Map();

    /**
     * Whether this document was opened from saved files whose page text is not loaded.
     * True while saved text loads, and remains true if text loading was skipped, the read failed, or `close()` aborted it.
     */
    this._textMissing = false;

    /**
     * FreeText annotations and form values edited before saved page text finished loading, queued to sync into `OcrPage` words once text arrives.
     * @type {{fillText: Map<AnnotationFreeText, {n: number, swept: Array<bbox>}>, formValues: Map<string, ?string>}}
     */
    this._liftsOwed = { fillText: new Map(), formValues: new Map() };

    this.fonts = new DocFonts();
    this.fonts.id = this.id;

    this.images = new ImageStore(this);

    /** Bounded undo/redo history for this document's page operations. */
    this.docHistory = new DocHistory();

    this.history = new PageHistory(this);

    this.contentEditHistory = new ContentEditHistory(this);

    /**
     * Per-document handlers consulted by emit sites during `recognize()` etc.
     * These should be set if documents require separate per-document reporting,
     * such as a client/server setup with multiple users.
     * Uses without the need for document-level reporting should use
     * `opt.progressHandler`/`opt.warningHandler`/`opt.errorHandler`,
     * which are used for all documents by default.
     * @type {(msg: any) => void}
     */
    this.progressHandler = (msg) => opt.progressHandler?.(msg);

    /** @type {(w: { message: string, page?: number }) => void} */
    this.warningHandler = ({ message }) => opt.warningHandler?.(message);

    /** @type {(e: { message: string, page?: number }) => void} */
    this.errorHandler = ({ message }) => opt.errorHandler?.(message);
  }

  /**
   * Delete a layout region from the page it belongs to.
   * @param {LayoutRegion} region - Region to delete.
   */
  deleteLayoutRegion(region) {
    const n = region.page.n;
    const snap = this.docHistory.snapshotLayout(this, [n]);
    for (const [key, value] of Object.entries(this.layoutRegions.pages[n].boxes)) {
      if (value.id === region.id) {
        delete this.layoutRegions.pages[n].boxes[key];
        break;
      }
    }
    this.docHistory.recordLayout(snap, 'Deleted layout region');
  }

  /**
   * Delete a layout data table from the page it belongs to.
   * @param {LayoutDataTable} table - Table to delete.
   */
  deleteLayoutDataTable(table) {
    const n = table.page.n;
    const idx = this.layoutDataTables.pages[n].tables.findIndex((t) => t.id === table.id);
    if (idx >= 0) {
      const snap = this.docHistory.snapshotLayout(this, [n]);
      this.layoutDataTables.pages[n].tables.splice(idx, 1);
      this.docHistory.recordLayout(snap, 'Deleted table');
    }
  }

  /**
   * Delete page `i` from this document's live page model.
   * @param {number} i - 0-based page index.
   */
  deletePage(i) {
    // Deferred text extraction (`importFiles` deferText) writes per-page results by import-time index,
    // so editing the page model while it is in flight corrupts the document.
    if (this._textReadySettle) { console.warn('Page edit ignored: text import is still in progress.'); return; }
    if (i < 0 || i >= this.pageMetrics.length) return;
    this.history.record(() => {
      const tags = this.pageMetrics.map((_, k) => k);
      tags.splice(i, 1);
      this.history.remap(tags);
    }, 'Deleted page');
  }

  /**
   * Move page `from` to index `to` (its final position in the new order) in this document's live page model.
   * @param {number} from
   * @param {number} to
   */
  movePage(from, to) {
    // See `deletePage`: no page-model restructuring while a deferred extraction is in flight.
    if (this._textReadySettle) { console.warn('Page edit ignored: text import is still in progress.'); return; }
    const len = this.pageMetrics.length;
    if (from < 0 || from >= len || to < 0 || to >= len || from === to) return;
    this.history.record(() => {
      const tags = this.pageMetrics.map((_, k) => k);
      tags.splice(to, 0, tags.splice(from, 1)[0]);
      this.history.remap(tags);
    }, 'Moved page');
  }

  /**
   * Delete several pages at once from this document's live page model.
   * @param {Array<number>} indices - 0-based page indices to remove.
   */
  deletePages(indices) {
    // See `deletePage`: no page-model restructuring while a deferred extraction is in flight.
    if (this._textReadySettle) { console.warn('Page edit ignored: text import is still in progress.'); return; }
    const sorted = [...new Set(indices)].filter((i) => i >= 0 && i < this.pageMetrics.length);
    if (sorted.length === 0) return;
    this.history.record(() => {
      this.history.remap(this.pageMetrics.map((_, k) => k).filter((k) => !sorted.includes(k)));
    }, `Deleted ${sorted.length === 1 ? 'page' : `${sorted.length} pages`}`);
  }

  /**
   * Move several pages to a single contiguous block in this document's live page model, keeping their relative order.
   * The pages are pulled out, then re-inserted starting at `to` (an index into the array after removal).
   * @param {Array<number>} indices - 0-based page indices to move.
   * @param {number} to - Block start position in the post-removal order.
   */
  movePages(indices, to) {
    // See `deletePage`: no page-model restructuring while a deferred extraction is in flight.
    if (this._textReadySettle) { console.warn('Page edit ignored: text import is still in progress.'); return; }
    const sorted = [...new Set(indices)].filter((i) => i >= 0 && i < this.pageMetrics.length).sort((a, b) => a - b);
    if (sorted.length === 0) return;
    this.history.record(() => {
      const tags = this.pageMetrics.map((_, k) => k).filter((k) => !sorted.includes(k));
      tags.splice(Math.max(0, Math.min(to, tags.length)), 0, ...sorted);
      this.history.remap(tags);
    }, `Moved ${sorted.length === 1 ? 'page' : `${sorted.length} pages`}`);
  }

  /**
   * Snapshot pages `indices` for a later `insertPages`.
   * Pure: the document is not mutated apart from materializing `sourcePageN`/`sourceId`.
   * Returned snapshots are fully detached, so the source pages may be edited or deleted before they are pasted.
   * @param {Array<number>} indices - 0-based page indices to clone, in any order.
   * @returns {Array<ReturnType<typeof snapshotPage>>} One snapshot per valid index, in ascending page order.
   */
  copyPages(indices) {
    // Copying while a deferred extraction is in flight would snapshot pages without their text,
    // silently degrading a later paste. Refused (empty clipboard), consistent with `deletePage`.
    if (this._textReadySettle) { console.warn('Page copy ignored: text import is still in progress.'); return []; }
    const sorted = [...new Set(indices)].filter((i) => i >= 0 && i < this.pageMetrics.length).sort((a, b) => a - b);
    if (sorted.length === 0) return [];
    materializeSourcePages(this);
    materializeSourceIds(this);
    return sorted.map((i) => snapshotPage(this, i));
  }

  /**
   * Return a refusal message if `snapshots` cannot be inserted into this document, or null if they can.
   * @param {Array<ReturnType<typeof snapshotPage>>} snapshots - Page snapshots from `copyPages`.
   * @returns {?string}
   */
  insertRefusal(snapshots) {
    const { pdf, image } = this.images.inputModes;
    if (!pdf && !image) return null;
    const undrawable = snapshots.find((b) => (pdf ? !b.renderSource : !b.nativeSrc));
    if (!undrawable) return null;
    if (pdf && undrawable.nativeSrc) return 'Pages copied from an image cannot be pasted into a PDF. Insert the image file instead.';
    return `${undrawable.renderSource ? 'A PDF\'s pages' : 'Pages with no page image'} cannot be added to ${pdf ? 'a PDF' : 'a document made of images'}.`;
  }

  /**
   * Insert page snapshots as a contiguous block starting at index `to`.
   * Do not insert the same snapshot more than once.
   * @param {Array<ReturnType<typeof snapshotPage>>} snapshots - Page snapshots from `copyPages`.
   * @param {number} to - Insertion index (0..pageMetrics.length).
   * @throws {Error} When `insertRefusal` gives a reason, with that reason as the message.
   */
  insertPages(snapshots, to) {
    // See `deletePage`: no page-model restructuring while a deferred extraction is in flight.
    if (this._textReadySettle) { console.warn('Page edit ignored: text import is still in progress.'); return; }
    if (!Array.isArray(snapshots) || snapshots.length === 0) return;
    const refusal = this.insertRefusal(snapshots);
    if (refusal) throw new Error(refusal);
    this.history.record(() => {
      const prevLen = this.pageMetrics.length;
      const at = Math.max(0, Math.min(to, prevLen));
      const tags = /** @type {Array<?number>} */ (this.pageMetrics.map((_, k) => k));
      tags.splice(at, 0, ...snapshots.map(() => null));
      const arrivingLayer = snapshots.find((b) => b.active !== null)?.active ?? null;
      if (this.pageStore.active === null && arrivingLayer !== null) {
        this.pageStore.add(arrivingLayer, prevLen);
        this.pageStore.active = arrivingLayer;
      }
      if (!this.inputData.wordsEdited && snapshots.some((b) => b.wordsEdited)) this.inputData.wordsEdited = Array(prevLen).fill(false);
      /** @type {Map<number, PageColumn>} */
      const arriving = new Map();
      snapshots.forEach((b, k) => {
        /** @type {Object<string, import('./pageStore.js').PageSnapshot>} */
        const slots = {};
        for (const name of this.pageStore.names) {
          const snap = name === this.pageStore.active ? b.slots[b.active] : b.slots[name];
          if (snap) slots[name] = snap;
        }
        // Mark `b.slots.pdf` borrowed when it lands outside `slots.pdf` so non-`pdf` layers do not load `nativeText` and `fillShapes` from its detail record.
        if (b.slots.pdf && slots.pdf !== b.slots.pdf) {
          const lent = { ...b.slots.pdf, borrowed: true };
          for (const name of Object.keys(slots)) if (slots[name] === b.slots.pdf) slots[name] = lent;
        }
        /** @type {Map<Array<unknown>, unknown>} */
        const values = new Map();
        for (const [engine, arr] of Object.entries(this.ocrRaw)) {
          if (Array.isArray(arr)) values.set(arr, b.ocrRaw[engine] ?? '');
        }
        values.set(this.pageMetrics, b.pageMetrics);
        values.set(this.layoutRegions.pages, b.layoutRegions);
        values.set(this.layoutDataTables.pages, b.layoutDataTables);
        // A cross-document paste drops internal links, whose page targets are meaningless in the destination document.
        values.set(this.annotations.pages, b.srcDocId === this.id || !Array.isArray(b.annotations) ? b.annotations : b.annotations.filter((a) => !(a.type === 'link' && a.dest)));
        values.set(this.contentEdits.pages, b.contentEdits ?? []);
        values.set(this.hocrSource.pages, b.hocrSource ?? null);
        /** @type {Record<string, [number, number]>} */
        const fileDims = {};
        for (const name of Object.keys(slots)) {
          const dims = b.ocrFileDims?.[name === this.pageStore.active ? b.active : name];
          if (dims) fileDims[name] = dims;
        }
        values.set(this.ocrFileDims.pages, Object.keys(fileDims).length > 0 ? fileDims : null);
        values.set(this.stampSources.pages, b.stampSources ?? null);
        values.set(this.markupSources.pages, b.markupSources ?? null);
        values.set(this._liftedAnnotTypes.pages, b.liftedAnnotTypes ?? null);
        values.set(this.truth.pages, b.truth ?? null);
        if (Array.isArray(this.vis)) values.set(this.vis, b.vis);
        if (Array.isArray(this.ocrTiming)) values.set(this.ocrTiming, b.ocrTiming);
        if (Array.isArray(this.convertPageWarn)) values.set(this.convertPageWarn, b.convertPageWarn);
        values.set(this.images.nativeSrc, b.nativeSrc);
        values.set(this.images.pdfDims300, b.pdfDims300);
        if (Array.isArray(this.inputData.xmlMode)) values.set(this.inputData.xmlMode, b.xmlMode);
        if (Array.isArray(this.inputData.pageStats)) values.set(this.inputData.pageStats, b.pageStats);
        if (Array.isArray(this.inputData.ocrApplied)) values.set(this.inputData.ocrApplied, b.ocrApplied);
        if (Array.isArray(this.inputData.wordsEdited)) values.set(this.inputData.wordsEdited, !!b.wordsEdited);
        if (this.inputData.imageMode) values.set(this.inputData.inputFileNames, b.fileName);
        arriving.set(at + k, { slots, values });
      });
      for (const arr of densePageArrays(this)) {
        if (arr.length !== prevLen) {
          for (const column of arriving.values()) column.values.delete(arr);
        }
      }
      this.history.remap(tags, arriving);
      snapshots.forEach((b, k) => {
        if (b.slots.pdf && /** @type {PageColumn} */ (arriving.get(at + k)).slots.pdf === b.slots.pdf) return;
        let held = { nativeText: b.nativeText, fillShapes: b.fillShapes };
        if (b.slots.pdf && b.slots.pdf.detail) {
          const { record, detail } = b.slots.pdf;
          held = decodeDetailRecord(detail.deflated ? inflateRecord(detail.bytes) : detail.bytes, decodePageRecord(record.deflated ? inflateRecord(record.bytes) : record.bytes));
        }
        this.nativeText.pages[at + k] = held.nativeText ?? {};
        this.fillShapes.pages[at + k] = held.fillShapes ?? null;
      });

      // Register a copied page's foreign render source so it keeps rendering and subsetting from its origin.
      for (const b of snapshots) {
        const src = b.renderSource;
        if (src && !this.images.sources.has(src.id)) {
          this.images.sources.set(src.id, src);
          src.refCount += 1;
        }
      }
    }, `Inserted ${snapshots.length === 1 ? 'page' : `${snapshots.length} pages`}`);
  }

  /**
   * Duplicate pages `indices`, inserting the copies as a contiguous block starting at `to`.
   * @param {Array<number>} indices - 0-based page indices to duplicate.
   * @param {number} to - Insertion index (0..pageMetrics.length).
   */
  duplicatePages(indices, to) {
    this.insertPages(this.copyPages(indices), to);
  }

  /**
   * Rotate pages `indices` by `deltaDeg` (a multiple of 90), composed onto each page's existing rotation.
   * Recorded as one undoable step. Rebuilding the display is the caller's responsibility.
   * @param {Array<number>} indices - 0-based page indices.
   * @param {number} deltaDeg - Clockwise degrees to add (e.g. 90, -90, 180).
   * @returns {boolean} Whether any page was rotated (so a caller can skip a redundant rebuild).
   */
  rotatePages(indices, deltaDeg) {
    const targets = [...new Set(indices)].filter((n) => this.pageMetrics[n]);
    if (targets.length === 0) return false;
    this.history.record(() => {
      this.history.note({ rotations: targets.map((n) => [this.pageMetrics[n], this.pageMetrics[n].rotation]) });
      for (const n of targets) {
        const pm = this.pageMetrics[n];
        pm.rotation = ((((pm.rotation || 0) + deltaDeg) % 360) + 360) % 360;
      }
    }, `Rotated ${targets.length === 1 ? 'page' : `${targets.length} pages`}`);
    return true;
  }

  /**
   * Add a bookmark to the document outline, recorded as one undoable step.
   * @param {{ title?: string, pageIndex?: ?number, parentId?: ?number, atIndex?: ?number }} [spec]
   *   `pageIndex` null makes a title-only (structural) node; `parentId` null adds at the top level;
   *   `atIndex` null appends.
   * @returns {number} The new node's id.
   */
  addBookmark({
    title = '', pageIndex = null, parentId = null, atIndex = null,
  } = {}) {
    const node = makeOutlineNode({ title, dest: pageIndex == null ? null : { pageIndex, view: ['Fit'] } });
    this.history.record(() => {
      const siblings = parentId == null ? this.outline : (findOutlineEntry(this.outline, parentId)?.node.children ?? this.outline);
      const at = atIndex == null ? siblings.length : Math.max(0, Math.min(atIndex, siblings.length));
      siblings.splice(at, 0, node);
    }, 'Added bookmark');
    return node.id;
  }

  /**
   * Rename a bookmark. Recorded as one undoable step. No-op if `id` is unknown.
   * @param {number} id
   * @param {string} title
   */
  renameBookmark(id, title) {
    if (!findOutlineEntry(this.outline, id)) return;
    this.history.record(() => { findOutlineEntry(this.outline, id).node.title = title; }, 'Renamed bookmark');
  }

  /**
   * Point a bookmark at a different page (or make it title-only with `null`). Recorded. No-op if `id` is unknown.
   * @param {number} id
   * @param {?number} pageIndex
   */
  setBookmarkDest(id, pageIndex) {
    if (!findOutlineEntry(this.outline, id)) return;
    this.history.record(() => {
      findOutlineEntry(this.outline, id).node.dest = pageIndex == null ? null : { pageIndex, view: ['Fit'] };
    }, 'Changed bookmark destination');
  }

  /**
   * Reparent/reorder a bookmark: detach it and insert under `parentId` (null = top level) at `atIndex` (null = append).
   * Recorded as one undoable step.
   * No-op if `id` is unknown or the move would nest the node inside its own subtree.
   * @param {number} id
   * @param {?number} parentId
   * @param {?number} atIndex
   */
  moveBookmark(id, parentId = null, atIndex = null) {
    const entry = findOutlineEntry(this.outline, id);
    if (!entry) return;
    if (parentId != null && isOutlineDescendant(entry.node, parentId)) return;
    this.history.record(() => {
      const e = findOutlineEntry(this.outline, id);
      e.siblings.splice(e.index, 1);
      const siblings = parentId == null ? this.outline : (findOutlineEntry(this.outline, parentId)?.node.children ?? this.outline);
      const at = atIndex == null ? siblings.length : Math.max(0, Math.min(atIndex, siblings.length));
      siblings.splice(at, 0, e.node);
    }, 'Moved bookmark');
  }

  /**
   * Replace the entire outline. Recorded as one undoable step.
   * Every node gets a fresh id, so callers may pass plain `{ title, dest, action, open, children }` trees.
   * @param {Array<import('../objects/outlineObjects.js').OutlineNode>} nodes
   * @returns {Array<import('../objects/outlineObjects.js').OutlineNode>} A clone of the outline being replaced.
   */
  replaceOutline(nodes) {
    const prev = cloneOutline(this.outline);
    reassignOutlineIds(nodes);
    this.history.record(() => { setDocOutline(this, nodes); }, 'Replaced bookmarks');
    return prev;
  }

  /**
   * Remove bookmarks by id (each with its whole subtree). Recorded as one undoable step.
   * @param {Array<number>} ids
   */
  removeBookmarks(ids) {
    if (!ids.some((id) => findOutlineEntry(this.outline, id))) return;
    this.history.record(() => {
      for (const id of ids) {
        const e = findOutlineEntry(this.outline, id);
        if (e) e.siblings.splice(e.index, 1);
      }
    }, 'Deleted bookmarks');
  }

  /**
   * Undo the most recent edit on any surface: page and outline operations, content edits, annotation changes, and form fills.
   * @returns {boolean} Whether anything was undone (so a caller can skip a redundant rebuild).
   */
  undo() { return !!this.docHistory.undo(); }

  /**
   * Re-apply the most recently undone edit.
   * @returns {boolean} Whether anything was redone.
   */
  redo() { return !!this.docHistory.redo(); }

  /** Whether there is an edit available to undo. */
  get canUndo() { return this.docHistory.canUndo; }

  /** Whether there is an undone edit available to redo. */
  get canRedo() { return this.docHistory.canRedo; }

  /** The number of pages in this document. */
  get pageCount() {
    return this.pageMetrics.length;
  }

  /**
   * The names of this document's text layers, in the order they were added.
   * @returns {Array<string>}
   */
  get layers() {
    return this.pageStore.names;
  }

  /**
   * The name of the layer that `getPage` and exports read by default, or null when no layer is active.
   * @type {?string}
   */
  get activeLayer() {
    return this.pageStore.active;
  }

  set activeLayer(name) {
    this.pageStore.active = name;
  }

  /**
   * Return one page of this document's text.
   * @param {number} n - 0-based page index.
   * @param {Object} [options]
   * @param {string} [options.layer] - Name of the text layer to read, or the active layer when omitted.
   * @param {boolean} [options.detail] - Also fill each word's character boxes.
   * @returns {?import('../objects/ocrObjects.js').OcrPage|undefined}
   */
  getPage(n, options = {}) {
    return this.pageStore.getPage(n, options.layer ?? 'active', options.detail ?? false);
  }

  /**
   * Reset this document's data except added fonts and assign a new id.
   * The returned promise waits only for workers to drop the previous fonts and receive the added fonts under the new id.
   */
  async clear() {
    // Settle any pending deferred extraction so its waiters resolve rather than hang.
    this._textReadySettle?.();
    this._textReadySettle = null;
    this.textReady = Promise.resolve(null);
    this._saved = null;
    this._savedTable = null;
    this._savedOrigins = new Map();
    this._textMissing = false;
    this._liftsOwed = { fillText: new Map(), formValues: new Map() };
    this.inputData.clear();
    this.pageStore.clear();
    clearObjectProperties(this.ocrRaw);
    this.ocrRaw.active = [];
    this.annotations.pages.length = 0;
    this.annotations.restored = false;
    this.contentEdits.pages.length = 0;
    this.nativeText.pages.length = 0;
    this.hocrSource.head = {};
    this.hocrSource.pages.length = 0;
    this.ocrFileDims.pages.length = 0;
    this.type3GlyphMappings.clear();
    this.fillShapes.pages.length = 0;
    this.stampSources.pages.length = 0;
    this.markupSources.pages.length = 0;
    this._liftedAnnotTypes.pages.length = 0;
    this.truth.pages.length = 0;
    this.assistantChats.chats.length = 0;
    this.redactions.terms.length = 0;
    this.redactions.matchCase = false;
    this.redactions.scannedAt = null;
    this.layoutRegions.pages.length = 0;
    this.layoutDataTables.pages.length = 0;
    this.tableExport.excluded = {};
    this.tableExport.names = {};
    this.pageMetrics.length = 0;
    this.outline.length = 0;
    this.attachments.collection = null;
    this.attachments.files.length = 0;
    this.convertPageWarn.length = 0;
    this.ocrTiming.length = 0;
    this.images.clear();
    this.fonts.clear();
    this.docHistory.clear();
    this.history.clear();
    this.contentEditHistory.clear();
    // `dropFromWorkers` drops the entry keyed by the current id, so it must run before the id changes.
    const dropped = dropFromWorkers(this.fonts).catch((err) => opt.warningHandler(`Could not drop the previous file's fonts from the workers: ${err}`));
    this.id = ++docIdCounter;
    this.fonts.id = this.id;
    await dropped;
    if (this.fonts.added) await syncAddedToWorkers(this.fonts).catch((err) => opt.warningHandler(`Could not send the added fonts to the workers: ${err}`));
  }

  /**
   * Release this document's resources.
   * Terminates its PDF worker pool, clears its image cache, and drops its optimized and added fonts from the main thread and the shared general-pool workers.
   * Does not touch the shared general/OCR pool or the process-wide built-in fonts.
   * The document remains usable, and a later `importFiles` spawns a fresh pool.
   */
  async close() {
    // In-flight extraction jobs die with the worker pool below and never settle `textReady`, so settle it now to let waiters proceed rather than hang.
    this._textReadySettle?.();
    this._textReadySettle = null;
    this._savedTable = null;
    await this.images.terminate();
    dropAdded(this.fonts);
    this.fonts.clear();
    this.pageStore.stopCounting();
    await dropFromWorkers(this.fonts);
  }

  /** @deprecated Use `doc.close()`. */
  async terminate() {
    if (!warnedDocTerminate) {
      warnedDocTerminate = true;
      opt.warningHandler('doc.terminate() is deprecated and will be removed in a future release. Use doc.close() instead.');
    }
    return this.close();
  }

  /**
   * Preload the PDF code and workers.
   * This is done automatically by `importFiles`, but pre-loading resources reduces the delay between upload and rendering the first page.
   */
  async preloadPdfWorkers() {
    await this.images.getPdfScheduler();
  }

  /**
   * Serialize the layout data tables as JSON, stripping circular references.
   */
  serializeLayoutDataTables() {
    const pages = structuredClone(this.layoutDataTables.pages);
    pages.forEach((page) => {
      page.tables.forEach((table) => {
        // @ts-ignore
        delete table.page;
        table.boxes.forEach((box) => {
          // @ts-ignore
          delete box.table;
        });
      });
    });
    return JSON.stringify(pages);
  }

  /**
   * Add highlight annotations using page:line references or page-level quote matching.
   * @param {Parameters<typeof addHighlightsImpl>[1]} highlights
   * @returns {ReturnType<typeof addHighlightsImpl>}
   */
  addHighlights(highlights) {
    return addHighlightsImpl(this, highlights);
  }

  /**
   * Resolve a citation against a text layer.
   * Edits to the returned lines may be lost.
   * @param {string} text - A citation such as "34", "34:14" or "¶ 12".
   * @param {Object} [options]
   * @param {string} [options.layer] - Name of the text layer to resolve on, or the active layer when omitted.
   * @returns {ReturnType<typeof resolveCitationImpl>} The spans in page order.
   */
  resolveCitation(text, options = {}) {
    return resolveCitationImpl(this.pageStore.pageList(options.layer ?? 'active'), text);
  }

  /**
   * Resolve a document address against a text layer.
   * Edits to the returned words may be lost.
   * @param {string} uri
   * @param {Object} [options]
   * @param {string} [options.layer] - Name of the text layer to resolve on, or the active layer when omitted.
   * @returns {?ReturnType<typeof resolveDocAddressImpl>} Null when `uri` is not an address.
   */
  resolveDocAddress(uri, options = {}) {
    const address = parseDocAddress(uri);
    return address ? resolveDocAddressImpl(this.pageStore.pageList(options.layer ?? 'active'), address) : null;
  }

  /**
   * Add FreeText (text label) annotations at fixed page positions.
   * @param {Parameters<typeof addFreeTextImpl>[1]} annotations
   * @returns {ReturnType<typeof addFreeTextImpl>}
   */
  addFreeText(annotations) {
    return addFreeTextImpl(this, annotations);
  }

  /**
   * Set a form field's value by its fully-qualified name.
   * Regenerates the field's lifted words in the page text.
   * @param {Parameters<typeof setFormValueImpl>[1]} name
   * @param {Parameters<typeof setFormValueImpl>[2]} value
   * @returns {ReturnType<typeof setFormValueImpl>}
   */
  setFormValue(name, value) {
    return setFormValueImpl(this, name, value);
  }

  /**
   * Place a drawn fill & sign item on page n.
   * @param {Parameters<typeof addInkImpl>[1]} n
   * @param {Parameters<typeof addInkImpl>[2]} item
   * @returns {ReturnType<typeof addInkImpl>}
   */
  addInk(n, item) {
    return addInkImpl(this, n, item);
  }

  /**
   * Place an image fill & sign item on page n.
   * @param {Parameters<typeof addScribeFillSignImageImpl>[1]} n
   * @param {Parameters<typeof addScribeFillSignImageImpl>[2]} item
   * @returns {ReturnType<typeof addScribeFillSignImageImpl>}
   */
  addScribeFillSignImage(n, item) {
    return addScribeFillSignImageImpl(this, n, item);
  }

  /**
   * Place a typed-text fill & sign item on page n.
   * PDF export flattens it into page content instead of writing a FreeText annotation.
   * @param {Parameters<typeof addFillTextImpl>[1]} n
   * @param {Parameters<typeof addFillTextImpl>[2]} item
   * @returns {ReturnType<typeof addFillTextImpl>}
   */
  addFillText(n, item) {
    return addFillTextImpl(this, n, item);
  }

  /**
   * Detect fillable areas (checkboxes, blank lines) on page n from the document's own content.
   * @param {Parameters<typeof detectFillTargetsImpl>[1]} n
   * @returns {ReturnType<typeof detectFillTargetsImpl>}
   */
  detectFillTargets(n) {
    return detectFillTargetsImpl(this, n);
  }

  /**
   * Regenerate a fill-text row's bbox and lifted words after its contents or position change.
   * @param {Parameters<typeof syncFillTextImpl>[1]} n
   * @param {Parameters<typeof syncFillTextImpl>[2]} row
   * @param {Parameters<typeof syncFillTextImpl>[3]} [prevBbox]
   */
  syncFillText(n, row, prevBbox) {
    syncFillTextImpl(this, n, row, prevBbox);
  }

  /**
   * Remove all highlights previously added by `addHighlights`.
   */
  clearHighlights() {
    clearHighlightsImpl(this);
  }

  /**
   * Add vector shape annotations at fixed page positions.
   * @param {Parameters<typeof addShapesImpl>[1]} shapes
   * @returns {ReturnType<typeof addShapesImpl>}
   */
  addShapes(shapes) {
    return addShapesImpl(this, shapes);
  }

  /**
   * Remove all shape annotations previously added by `addShapes`.
   */
  clearShapes() {
    clearShapesImpl(this);
  }

  /**
   * Add freestanding /Text annotations at fixed page positions.
   * @param {Parameters<typeof addTextAnnotsImpl>[1]} textAnnots
   * @returns {ReturnType<typeof addTextAnnotsImpl>}
   */
  addTextAnnots(textAnnots) {
    return addTextAnnotsImpl(this, textAnnots);
  }

  /**
   * Remove all freestanding /Text annotations previously added by `addTextAnnots`.
   */
  clearTextAnnots() {
    clearTextAnnotsImpl(this);
  }

  /**
   * Add redaction marks.
   * Marks stay reviewable/deletable (and persist in `.scribe` saves); every other export applies them by permanently removing the marked content.
   * @param {Parameters<typeof addRedactionsImpl>[1]} redactions
   * @returns {ReturnType<typeof addRedactionsImpl>}
   */
  addRedactions(redactions) {
    return addRedactionsImpl(this, redactions);
  }

  /**
   * Remove redaction marks (all of them, or one page's, or one group's).
   * @param {Parameters<typeof removeRedactionsImpl>[1]} [filter]
   */
  removeRedactions(filter) {
    removeRedactionsImpl(this, filter);
  }

  /**
   * Add link annotations (external URLs or internal page jumps) at fixed page positions.
   * @param {Parameters<typeof addLinksImpl>[1]} links
   * @returns {ReturnType<typeof addLinksImpl>}
   */
  addLinks(links) {
    return addLinksImpl(this, links);
  }

  /**
   * Remove link annotations (all of them, or one page's).
   * @param {Parameters<typeof removeLinksImpl>[1]} [filter]
   */
  removeLinks(filter) {
    removeLinksImpl(this, filter);
  }

  /**
   * Delete whole lines of visible native PDF text.
   * Records one undoable step in `contentEditHistory`.
   * A large delete mutates pages progressively, so await the result before reading them.
   * @param {Parameters<typeof deleteTextLinesImpl>[1]} lines
   * @param {Parameters<typeof deleteTextLinesImpl>[2]} [label]
   * @returns {ReturnType<typeof deleteTextLinesImpl>}
   */
  deleteTextLines(lines, label) {
    // Lines taken before the load are replaced by it, so the edit is refused rather than deferred until the load finishes.
    return deleteTextLinesImpl(this, lines, label);
  }

  /**
   * Replace a line of visible native PDF text with new text, optionally toggling bold/italic per word.
   * The raster, search, selection, and every export reflect the change.
   * Records one undoable step in `contentEditHistory`.
   * @param {Parameters<typeof replaceTextLineImpl>[1]} line
   * @param {Parameters<typeof replaceTextLineImpl>[2]} newText
   * @param {Parameters<typeof replaceTextLineImpl>[3]} [opts]
   * @returns {ReturnType<typeof replaceTextLineImpl>}
   */
  replaceTextLine(line, newText, opts) {
    // See `deleteTextLines`.
    return replaceTextLineImpl(this, line, newText, opts);
  }

  /**
   * Run `fn` to edit words or paragraph roles on `pages` in place and record one undo step.
   * Undo and redo replace the affected `OcrPage` instances, so callers must re-read those pages afterwards.
   * `fn` must be synchronous.
   * @template T
   * @param {Array<number|OcrPage>} pages - Zero-based page indices or live active-layer `OcrPage` objects.
   * @param {string} label - Undo history label.
   * @param {() => T} fn
   * @returns {T}
   */
  editWords(pages, label, fn) {
    const store = this.pageStore;
    const layer = /** @type {string} */ (store.active);
    return store.held(() => {
      /** @type {Array<number>} */
      const ns = [];
      for (const p of pages) {
        const n = typeof p === 'number' ? p : p.n;
        if (store.hasPage(n, layer) && !ns.includes(n)) ns.push(n);
      }
      const before = /** @type {Array<import('./pageStore.js').PageSnapshot>} */ (ns.map((n) => store.snapshot(n, layer)));
      for (const p of pages) {
        const n = typeof p === 'number' ? p : p.n;
        // Mark each page dirty and load `detail` up front so `PageStore` invalidates both cached records and re-encodes them from the mutated page.
        const current = this.getPage(n, { detail: true });
        if (typeof p !== 'number' && current && current !== p) throw new Error(`editWords: the page object handed in for page ${n} is no longer the document's; read the page again.`);
      }
      const { inputData } = this;
      const unmarked = ns.filter((n) => !inputData.wordsEdited?.[n]);
      const keys = unmarked.map((n) => writableWordsKey(/** @type {OcrPage} */ (store.readOnlyPage(n, layer))));
      const result = fn();
      const marked = unmarked.filter((n, i) => writableWordsKey(/** @type {OcrPage} */ (store.readOnlyPage(n, layer))) !== keys[i]);
      const created = marked.length > 0 && !inputData.wordsEdited;
      const mark = () => {
        if (marked.length === 0) return;
        if (!inputData.wordsEdited) inputData.wordsEdited = Array(this.pageMetrics.length).fill(false);
        for (const n of marked) inputData.wordsEdited[n] = true;
      };
      mark();
      /** @type {Array<import('./pageStore.js').PageSnapshot>} */
      let after = [];
      this.docHistory.record({
        surface: 'words',
        label,
        undo: () => {
          after = /** @type {Array<import('./pageStore.js').PageSnapshot>} */ (ns.map((n) => store.snapshot(n, layer)));
          ns.forEach((n, i) => store.restore(n, layer, before[i]));
          if (created) inputData.wordsEdited = null;
          else if (inputData.wordsEdited) for (const n of marked) inputData.wordsEdited[n] = false;
          return ns.slice();
        },
        redo: () => {
          ns.forEach((n, i) => store.restore(n, layer, after[i]));
          mark();
          return ns.slice();
        },
      });
      return result;
    });
  }

  /**
   * Delete the image placements matching the given extents, as one undoable step.
   * @param {Parameters<typeof deleteImagesImpl>[1]} items
   * @returns {ReturnType<typeof deleteImagesImpl>}
   */
  deleteImages(items) {
    return deleteImagesImpl(this, items);
  }

  /**
   * Delete the image and path placements matching the given extents, as one undoable step.
   * @param {Parameters<typeof deleteGraphicsImpl>[1]} items
   * @returns {ReturnType<typeof deleteGraphicsImpl>}
   */
  deleteGraphics(items) {
    return deleteGraphicsImpl(this, items);
  }

  /**
   * Render a page to a canvas, including the OCR text drawn over the page image.
   * @param {Parameters<typeof renderPageStaticImpl>[1]} page
   * @param {Parameters<typeof renderPageStaticImpl>[2]} [options]
   * @returns {ReturnType<typeof renderPageStaticImpl>}
   */
  renderPageStatic(page, options) {
    return renderPageStaticImpl(this, page, options);
  }

  /**
   * Render a PDF-backed page to a standalone image at a chosen resolution and encoding.
   * @param {Parameters<ImageStore['renderPageImage']>[0]} n
   * @param {Parameters<ImageStore['renderPageImage']>[1]} [options]
   * @returns {ReturnType<ImageStore['renderPageImage']>}
   */
  renderPageImage(n, options) {
    return this.images.renderPageImage(n, options);
  }

  /**
   * Export this document's OCR data to the specified format.
   * @param {Parameters<typeof exportDataImpl>[1]} [format]
   * @param {Parameters<typeof exportDataImpl>[2]} [options]
   * @returns {ReturnType<typeof exportDataImpl>}
   */
  exportData(format, options) {
    return exportDataImpl(this, format, options);
  }

  /**
   * Run `exportData` and save the result as a download (browser) or local file (Node.js).
   * @param {Parameters<typeof downloadImpl>[1]} format
   * @param {Parameters<typeof downloadImpl>[2]} fileName
   * @param {Parameters<typeof downloadImpl>[3]} [options]
   * @returns {ReturnType<typeof downloadImpl>}
   */
  download(format, fileName, options) {
    return downloadImpl(this, format, fileName, options);
  }

  /**
   * Record characters against Type 3 glyph outlines and apply them to every word drawn with those glyphs, in place, as one undoable step.
   * @param {Parameters<typeof setType3GlyphMappingsImpl>[1]} entries - `[pathHash, text]` pairs; a null or empty text removes the outline's character.
   * @param {Parameters<typeof setType3GlyphMappingsImpl>[2]} [options]
   * @returns {ReturnType<typeof setType3GlyphMappingsImpl>} The pages whose words changed.
   */
  setType3GlyphMappings(entries, options) {
    return setType3GlyphMappingsImpl(this, entries, options);
  }

  /**
   * Estimate the word accuracy of this document's existing OCR text layer, without running recognition.
   * @param {Parameters<typeof estimateOcrLayerQualityImpl>[1]} [options]
   * @returns {ReturnType<typeof estimateOcrLayerQualityImpl>}
   */
  estimateOcrLayerQuality(options) {
    return estimateOcrLayerQualityImpl(this, options);
  }

  /**
   * Recognize this document's pages with the OCR engine.
   * @param {Parameters<typeof recognizeImpl>[1]} [options]
   * @returns {Promise<void>}
   */
  async recognize(options) {
    await recognizeImpl(this, options);
    // The page:line pass runs once on the layer recognition leaves active, whichever internal exit produced it.
    await assignLayerLineNums(this.pageStore, 'active');
  }

  /**
   * Install a parsed `OcrPage` into this doc.
   * @param {Parameters<typeof insertParsedPageImpl>[1]} n
   * @param {Parameters<typeof insertParsedPageImpl>[2]} page
   * @param {Parameters<typeof insertParsedPageImpl>[3]} options
   */
  insertParsedPage(n, page, options) {
    return insertParsedPageImpl(this, n, page, options);
  }

  /**
   * Find the text changes between this document and another.
   * Curly quotes, dashes and hyphens always compare equal to their ASCII forms, and ligatures to their letters.
   * @param {ScribeDoc} other
   * @param {import('../textDiff.js').TextDiffOptions} [options]
   * @returns {Promise<import('../textDiff.js').TextDiff>}
   */
  async diffText(other, options) {
    await Promise.all([this.textReady, other.textReady]);
    if (this._textMissing || other._textMissing) throw new Error('A document could not be loaded, so the two were not compared.');
    return diffDocText(this.pageStore.pageList(), other.pageStore.pageList(), options);
  }

  /**
   * Compare two of this document's text layers, page by page.
   * @param {string} layerA - Name of a text layer, or `'active'`.
   * @param {string} layerB - Name of a text layer, or `'active'`.
   * @param {Parameters<typeof compareOCRImpl>[3]} [options]
   * @param {Parameters<typeof compareOCRImpl>[4]} [progressCallback]
   * @returns {ReturnType<typeof compareOCRImpl>}
   */
  compareOCR(layerA, layerB, options, progressCallback = null) {
    return compareOCRImpl(this, layerA, layerB, options, progressCallback);
  }

  /**
   * Recognize a single page (or sub-region) with the OCR engine.
   * @param {Parameters<typeof recognizePageImpImpl>[1]} n
   * @param {Parameters<typeof recognizePageImpImpl>[2]} legacy
   * @param {Parameters<typeof recognizePageImpImpl>[3]} lstm
   * @param {Parameters<typeof recognizePageImpImpl>[4]} areaMode
   * @param {Parameters<typeof recognizePageImpImpl>[5]} [tessOptions]
   * @param {Parameters<typeof recognizePageImpImpl>[6]} [debugVis]
   * @param {Parameters<typeof recognizePageImpImpl>[7]} [langs]
   * @param {Parameters<typeof recognizePageImpImpl>[8]} [vanillaMode]
   * @param {Parameters<typeof recognizePageImpImpl>[9]} [signal]
   * @returns {ReturnType<typeof recognizePageImpImpl>}
   */
  recognizePageImp(n, legacy, lstm, areaMode, tessOptions = {}, debugVis = false, langs = null, vanillaMode = false, signal = null) {
    return recognizePageImpImpl(this, n, legacy, lstm, areaMode, tessOptions, debugVis, langs, vanillaMode, signal);
  }

  /**
   * Render a page's stored debug visualizations to canvases.
   * @param {Parameters<typeof renderVisImpl>[1]} n
   * @returns {ReturnType<typeof renderVisImpl>}
   */
  renderVis(n) {
    return renderVisImpl(this, n);
  }

  /**
   * Evaluate the OCR accuracy of a single page or line.
   * @param {Parameters<typeof evalOCRPageImpl>[1]} params
   * @returns {ReturnType<typeof evalOCRPageImpl>}
   */
  evalOCRPage(params) {
    return evalOCRPageImpl(this, params);
  }

  /**
   * Import files for processing into this document.
   * @param {Parameters<typeof importFilesImpl>[1]} files
   * @param {Parameters<typeof importFilesImpl>[2]} [options]
   * @returns {ReturnType<typeof importFilesImpl>}
   */
  importFiles(files, options) {
    return importFilesImpl(this, files, options);
  }

  /**
   * Import supplemental OCR files into this document (e.g. an alternate OCR version or ground truth).
   * @param {Parameters<typeof importFilesSuppImpl>[1]} files
   * @param {Parameters<typeof importFilesSuppImpl>[2]} ocrName
   * @returns {ReturnType<typeof importFilesSuppImpl>}
   */
  importFilesSupp(files, ocrName) {
    return importFilesSuppImpl(this, files, ocrName);
  }

  /**
   * Run font optimization and validation for this document.
   * @param {string} [layer] - Name of the text layer to validate fonts against, defaulting to `'active'`.
   * @param {Parameters<typeof runOptimizationImpl>[3]} [pages] - 0-based page indices to score, defaulting to the first five pages.
   * @returns {ReturnType<typeof runOptimizationImpl>}
   */
  runOptimization(layer = 'active', pages = null) {
    return runOptimizationImpl(this, layer, true, pages);
  }

  /**
   * Enable or disable use of optimized fonts for this document, syncing the change to worker threads.
   * Optimized fonts must already exist (via `runOptimization`) for this to have an effect.
   * @param {Parameters<typeof enableFontOptImpl>[1]} enable
   * @param {Parameters<typeof enableFontOptImpl>[2]} [force]
   * @returns {ReturnType<typeof enableFontOptImpl>}
   */
  enableFontOpt(enable, force) {
    return enableFontOptImpl(this.fonts, enable, force);
  }

  /**
   * Add a font to this document from the bytes of a `.ttf`, `.otf` or `.woff` file.
   * @param {Parameters<typeof addFontImpl>[1]} src
   * @returns {ReturnType<typeof addFontImpl>}
   */
  addFont(src) {
    return addFontImpl(this.fonts, src);
  }

  /**
   * List the identifying-metadata categories present in this document's PDF source(s).
   * Returns null for an image-only document (no PDF source).
   * @returns {ReturnType<typeof getMetadataImpl>}
   */
  getMetadata() {
    return getMetadataImpl(this);
  }

  /**
   * Read the source PDF's annotations for page `n` without running a text parse.
   * Returned coordinates are in the PDF page's pixel space at the text-parse DPI, regardless of any OCR page dimensions.
   * Returns an empty array if the page is not backed by a PDF or if the document closes before the read finishes.
   * Does not store the annotations on this document.
   * @param {number} n
   * @returns {Promise<Array<Annotation>>}
   */
  async liftPdfAnnotations(n) {
    const dims = this.images.pdfDims300[n];
    const pm = this.pageMetrics[n];
    if (!dims || !pm) return [];
    const scheduler = await this.images.resolveSource(pm).getScheduler();
    const annotations = await scheduler.parsePdfPageAnnotations({ pageIndex: pm.sourcePageN ?? n, dpi: this.images.parseDpi(n) });
    // A closing scheduler resolves dropped jobs with a marker value instead of an array.
    return Array.isArray(annotations) ? annotations : [];
  }

  /**
   * The bytes of one embedded file (a portfolio member or a plain attachment), decoded by the PDF worker.
   * @param {string} key - The file's `key` in `doc.attachments.files`.
   * @returns {Promise<ArrayBuffer>} Rejects when no file has that key or its stream cannot be read.
   */
  async getAttachmentBytes(key) {
    const file = this.attachments.files.find((f) => f.key === key);
    if (!file) throw new Error(`No embedded file is keyed “${key}”.`);
    const scheduler = await this.images.getPdfScheduler();
    const res = await scheduler.getPdfEmbeddedFileBytes({ objNum: file.objNum });
    if (!res) throw new Error(`The embedded file “${key}” has no readable stream.`);
    return res.bytes;
  }

  /**
   * The byte inventory of this document's PDF source.
   * Lists every image, embedded font program, Form XObject and content stream with its on-disk size and the pages that use it, plus the file's remainder.
   * Returns null for an image-only document (no PDF source).
   * @returns {ReturnType<typeof getResourceInventoryImpl>}
   */
  getResourceInventory() {
    return getResourceInventoryImpl(this);
  }

  /**
   * Produce a privacy-cleaned copy of this document's PDF with identifying metadata removed.
   * The visible pages stay byte-faithful to the source, honoring page reorder/delete.
   * Removed: `/Info`, XMP, `/PieceInfo`, embedded files, image EXIF/GPS, actions/JavaScript, prior revisions, signatures, and filename-leaking layer names.
   * Accessibility tags, page labels, language, and viewer preferences are kept by default.
   * @param {import('../pdf/metadata/sanitizeMetadata.js').SanitizeOptions} [options]
   *   Overrides the balanced sanitization defaults (`stripStructTree`, `stripPageLabels`, `stripViewerPrefs`, `dropOCProperties`); see `defaultSanitizeOpts`.
   * @returns {Promise<Uint8Array>}
   */
  async stripMetadata(options = {}) {
    const { images } = this;
    if (!images || !images.pdfData) {
      throw new Error('stripMetadata requires a document with a PDF source (image-only imports carry no PDF metadata).');
    }
    const warningHandler = (/** @type {string} */ message) => this.warningHandler({ message });

    const primaryId = images.primarySourceId;
    const pageCount = this.inputData?.pageCount ?? 0;
    const sourceArr = [];
    let multiSource = false;
    let edited = false;
    for (let p = 0; p < pageCount; p++) {
      const pm = this.pageMetrics?.[p];
      const src = pm?.sourcePageN ?? p;
      if (src !== p) edited = true;
      if ((pm?.sourceId ?? primaryId) !== primaryId) multiSource = true;
      sourceArr.push(src);
    }
    if (multiSource) {
      throw new Error('stripMetadata does not yet support documents assembled from multiple PDF sources '
        + '(cross-document page copy); export the document to a single PDF first, then strip its metadata.');
    }

    // stripMetadataPdf enumerates every source page, so an unedited document cleans in full even when its in-memory page metrics are incomplete.
    if (!edited) return stripMetadataPdf(images.pdfData, options, warningHandler);

    // Page reorder/delete: subset the source to the current display order, sanitizing as it rebuilds.
    const sanitize = { opts: { ...defaultSanitizeOpts(), ...options } };
    const out = await subsetPdf(images.pdfData, sourceArr, { sanitize, warningHandler });
    return out instanceof Uint8Array ? out : new Uint8Array(out);
  }
}
