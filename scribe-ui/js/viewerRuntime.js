/* eslint-disable import/no-cycle */
import { UiDataColumn, UiRegion } from './viewerLayout.js';
import { handleKeyboardEvent } from './viewerShortcuts.js';
import { readingsListSync } from './viewerReadings.js';

/** Per-viewer transient UI state (page index, options). */
export class ScribeViewerState {
  constructor() {
    this.recognizeAllPromise = Promise.resolve();
    this.layoutMode = false;
    /**
     * The active table while the Extract Tables mode is on, which is the Preview Export sheet and the review list's selection.
     * The page view draws every table alike, and null means no table is singled out yet.
     * @type {?string}
     */
    this.activeTableId = null;
    /** Extract Tables "Preview export" view: the page rasters are off and the words stay pinned in place. */
    this.tablePreview = false;
    /** Whether the preview view renders non-exported words as grey ghosts (off = only exported text shows). */
    this.tablePreviewGhost = false;
    /** Mirror of the Extract Tables "Preserve source formatting" option, so the preview shows what the export will write. */
    this.tablePreviewFormatting = true;
    this.searchMode = false;
    /** @type {'color'|'binary'} */
    this.colorMode = 'color';
    /**
     * @type {'invis'|'ebook'|'eval'|'proof'|'annot'}
     */
    this.displayMode = 'invis';
    /** @type {1|2} */
    this.pagesPerRow = 1;
    /** In two-page view, lay out page 0 in a row of its own so scanned books show true facing pages. */
    this.coverAlone = false;
    /**
     * The navigation cursor: the page that navigation and page-scoped operations act on.
     * Scrolling moves it only when the viewport-center row changes, to that row's first page.
     */
    this.cp = { n: 0 };
  }
}

export class ScribeViewerOpts {
  constructor() {
    this.enableRecognition = true;
    /** Whether the page-thumbnails panel shows per-page edit controls (delete / drag-reorder). Editor-only. */
    this.enablePageEditing = false;
    this.enableXlsxExport = false;
    this.downloadFormat = 'pdf';
    /**
     * Run recognition on the unmodified Tesseract.js LSTM engine instead of the Scribe.js engine.
     */
    this.vanillaMode = false;
    /**
     * Ignore any existing PDF text when running recognition.
     */
    this.ignorePdfText = false;
    this.langs = ['eng'];
    /**
     * Recognition speed the viewer's recognition controls pass to `recognize()` as `mode`.
     * @type {'speed'|'quality'}
     */
    this.recognizeMode = 'speed';
    /** @type {'conf'|'data'} */
    this.combineMode = 'data';
    /**
     * Whether to show the intermediate, internal versions of OCR.
     * Useful for debugging.
     * Should not be enabled by default.
     */
    this.showInternalOCRVersions = false;
    this.outlineWords = false;
    this.outlineLines = false;
    this.outlinePars = false;
    /**
     * Scope of this viewer's document-level keyboard shortcuts.
     * - `'focused'` (default): handle a keystroke only when the event originates inside this viewer,
     *   or when this viewer is the active one and focus is on the bare document body.
     *   Safe for embedding beside host UI and for several independent viewers on one page.
     * - `'global'`: handle keystrokes anywhere on the page whenever this viewer is the active (or only) viewer.
     *   This is the full-screen single-viewer app behavior, for when the viewer owns the page.
     * - `'off'`: never handle document-level keystrokes.
     * @type {'focused'|'global'|'off'}
     */
    this.keyboardScope = 'focused';
    /**
     * Panning model.
     * - `false` (default): the document stays clamped so it fills or centers in the viewport,
     *   never scrolling past its own edges (a document-centric, word-processor feel). This is what the basic viewer wants.
     * - `true`: blank space is added around the document so a page can be dragged past the viewport edges,
     *   for the free canvas movement of an image editor. Editors embedding the viewer typically want this.
     */
    this.freePan = false;
    /**
     * Whether the middle mouse button drag-pans the document 1:1 in non-`invis` display modes.
     * When off, the middle button starts the browser-style autoscroll in every mode instead.
     */
    this.middleClickPan = true;
    /**
     * Called when a link annotation carrying a document address is activated, with the link and the index of its page.
     * The viewer itself follows no address.
     * @type {?((entry: Object, pageIndex: number) => void)}
     */
    this.onDocAddress = null;
    /**
     * Author name recorded on comments and notes created in this viewer (PDF `/T`).
     */
    this.commentAuthor = '';
    /**
     * Whether this viewer draws freestanding /Text (sticky-note) annotations.
     * When off, notes still import into the model and round-trip on export.
     */
    this.enableComments = false;
    /**
     * Whether form fields and placed items are interactive in this viewer.
     * When off, placed items and edited form values are still rendered read-only.
     */
    this.enableForms = false;
    this._enableReadingsList = true;
  }

  /**
   * Whether selecting a word that has other readings opens the list of them.
   * When off, the right-click menu still offers each one.
   * A change takes effect at once on the word selected now.
   */
  get enableReadingsList() { return this._enableReadingsList; }

  set enableReadingsList(v) {
    this._enableReadingsList = v;
    for (const viewer of _allViewers) if (viewer.opt === this) readingsListSync(viewer);
  }
}

/** Per-viewer canvas selection state (selected words, regions, data columns). */
export class CanvasSelection {
  /**
   * @param {import('../viewer.js').ScribeViewer} viewer
   */
  constructor(viewer) {
    this.viewer = viewer;
    /** @type {Array<import('./viewerWordObjects.js').UiOcrWord>} */
    this._selectedWordArr = [];
    /** @type {?import('./viewerWordObjects.js').UiOcrWord} */
    this.selectedWordFirst = null;
    /** @type {Array<UiRegion>} */
    this._selectedRegionArr = [];
    /** @type {Array<UiDataColumn>} */
    this._selectedDataColumnArr = [];
  }

  getUiWords() { return this._selectedWordArr; }

  getUiRegions() { return this._selectedRegionArr; }

  getUiDataColumns() { return this._selectedDataColumnArr; }

  getUiWordsCopy() { return this._selectedWordArr.slice(); }

  getUiRegionsCopy() { return this._selectedRegionArr.slice(); }

  getUiDataColumnsCopy() { return this._selectedDataColumnArr.slice(); }

  getUiLayoutBoxes() { return [...this._selectedRegionArr, ...this._selectedDataColumnArr]; }

  getDataTables() { return [...new Set(this._selectedDataColumnArr.map((x) => x.layoutBox.table))]; }

  getUiDataTables() { return [...new Set(this._selectedDataColumnArr.map((x) => x.uiTable))]; }

  /**
   * Add word or array of words to the current selection.
   * Ignores words that are already selected.
   * @param {import('./viewerWordObjects.js').UiOcrWord|Array<import('./viewerWordObjects.js').UiOcrWord>} words
   */
  addWords(words) {
    if (!Array.isArray(words)) words = [words];
    for (let i = 0; i < words.length; i++) {
      const wordI = words[i];
      if (i === 0 && this._selectedWordArr.length === 0) this.selectedWordFirst = wordI;
      if (!this._selectedWordArr.map((x) => x.word.id).includes(wordI.word.id)) {
        this._selectedWordArr.push(wordI);
      }
    }
  }

  /**
   * Add layout boxes, including both regions and data columns, to the current selection.
   * Ignores boxes that are already selected.
   * @param {Array<UiRegion|UiDataColumn>|UiRegion|UiDataColumn} uiLayoutBoxes
   */
  addUiLayoutBoxes(uiLayoutBoxes) {
    let uiLayoutBoxesArr;
    if (uiLayoutBoxes instanceof UiRegion || uiLayoutBoxes instanceof UiDataColumn) {
      uiLayoutBoxesArr = [uiLayoutBoxes];
    } else {
      uiLayoutBoxesArr = uiLayoutBoxes;
    }
    uiLayoutBoxesArr.forEach((uiLayoutBox) => {
      if (uiLayoutBox instanceof UiDataColumn) {
        if (!this._selectedDataColumnArr.map((x) => x.layoutBox.id).includes(uiLayoutBox.layoutBox.id)) {
          this._selectedDataColumnArr.push(uiLayoutBox);
        }
      } else if (!this._selectedRegionArr.map((x) => x.layoutBox.id).includes(uiLayoutBox.layoutBox.id)) {
        this._selectedRegionArr.push(uiLayoutBox);
      }
    });
    this._selectedDataColumnArr.sort((a, b) => a.layoutBox.coords.left - b.layoutBox.coords.left);
    this._selectedRegionArr.sort((a, b) => a.layoutBox.coords.left - b.layoutBox.coords.left);
  }

  /** @param {Array<string>} layoutBoxIdArr */
  selectLayoutBoxesById(layoutBoxIdArr) {
    const uiLayoutBoxes = this.viewer.getUiRegions().filter((x) => layoutBoxIdArr.includes(x.layoutBox.id));
    const uiDataColumns = this.viewer.getUiDataColumns().filter((x) => layoutBoxIdArr.includes(x.layoutBox.id));
    this.selectLayoutBoxes([...uiLayoutBoxes, ...uiDataColumns]);
  }

  /** @param {Array<UiRegion|UiDataColumn>} uiLayoutBoxes */
  selectLayoutBoxes(uiLayoutBoxes) {
    const selectedLayoutBoxes = this.getUiRegions();
    const selectedDataColumns = this.getUiDataColumns();

    this.addUiLayoutBoxes(uiLayoutBoxes);

    selectedDataColumns.forEach((shape) => (shape.select()));
    selectedLayoutBoxes.forEach((shape) => (shape.select()));
  }

  /** Get arrays of distinct font families and font sizes from the selected words. */
  getWordProperties() {
    const fontFamilyArr = Array.from(new Set(this._selectedWordArr.map((x) => (x.fontFamilyLookup))));
    const fontSizeArr = Array.from(new Set(this._selectedWordArr.map((x) => (x.fontSize))));
    return { fontFamilyArr, fontSizeArr };
  }

  /**
   * Get arrays of distinct layout box properties from the selected layout boxes.
   * Includes both layout boxes and data columns.
   */
  getLayoutBoxProperties() {
    const selectedWordsAll = this.getUiLayoutBoxes();
    const inclusionRuleArr = Array.from(new Set(selectedWordsAll.map((x) => (x.layoutBox.inclusionRule))));
    const inclusionLevelArr = Array.from(new Set(selectedWordsAll.map((x) => (x.layoutBox.inclusionLevel))));
    return { inclusionRuleArr, inclusionLevelArr };
  }

  /** @param {number} [n] */
  deselectAllWords(n) {
    for (let i = this._selectedWordArr.length - 1; i >= 0; i--) {
      if (n === null || n === undefined || this._selectedWordArr[i].word.line.page.n === n) {
        this._selectedWordArr[i].deselect();
        this._selectedWordArr.splice(i, 1);
      }
    }

    if (this.selectedWordFirst && (n === null || n === undefined)) {
      this.selectedWordFirst = null;
    } else if (this.selectedWordFirst && this.selectedWordFirst.word.line.page.n === n) {
      this.selectedWordFirst = this._selectedWordArr[0] || null;
    }
  }

  deselectAllRegions() {
    this._selectedRegionArr.forEach((shape) => (shape.deselect()));
    this._selectedRegionArr.length = 0;
  }

  deselectAllDataColumns() {
    this._selectedDataColumnArr.forEach((shape) => (shape.deselect()));
    this._selectedDataColumnArr.length = 0;
  }

  deselectAll() {
    this.deselectAllWords();
    this.deselectAllRegions();
    this.deselectAllDataColumns();
  }

  /** @param {string|Array<string>} ids */
  deselectDataColumnsByIds(ids) {
    if (!Array.isArray(ids)) ids = [ids];
    for (let j = 0; j < this._selectedDataColumnArr.length; j++) {
      if (ids.includes(this._selectedDataColumnArr[j].layoutBox.id)) {
        this._selectedDataColumnArr.splice(j, 1);
        j--;
      }
    }
  }
}

/** Registry of all live viewer instances. Used to route document-level events to the right viewer. */
const _allViewers = new Set();

// Tracks the most recently interacted-with viewer.
// Keyboard shortcuts fire at the document level (no spatial target), so they route to this viewer.
/** @type {?import('../viewer.js').ScribeViewer} */
let _activeViewer = null;

/** @type {?import('../viewer.js').ScribeViewer} */
let _defaultViewer = null;

/** @returns {Set<import('../viewer.js').ScribeViewer>} */
export const getAllViewers = () => _allViewers;

/** @returns {?import('../viewer.js').ScribeViewer} */
export const getActiveViewer = () => _activeViewer;

/** @param {?import('../viewer.js').ScribeViewer} v */
export const setActiveViewer = (v) => { _activeViewer = v; };

/** @returns {?import('../viewer.js').ScribeViewer} */
export const getDefaultViewer = () => _defaultViewer;

/** @param {?import('../viewer.js').ScribeViewer} v */
export const setDefaultViewer = (v) => { _defaultViewer = v; };

/**
 * Register a newly constructed viewer, making it the default if none exists yet.
 * @param {import('../viewer.js').ScribeViewer} v
 */
export const registerViewer = (v) => {
  _allViewers.add(v);
  if (!_defaultViewer) _defaultViewer = v;
};

/**
 * Remove a destroyed viewer from the registry, clearing it as the active/default viewer if it held either role.
 * @param {import('../viewer.js').ScribeViewer} v
 */
export const unregisterViewer = (v) => {
  _allViewers.delete(v);
  if (_defaultViewer === v) _defaultViewer = null;
  if (_activeViewer === v) _activeViewer = null;
};

/**
 * Find the viewer whose element contains the given DOM node.
 * Used by document-level event listeners to route events to the right viewer.
 * @param {Node} target
 * @returns {?import('../viewer.js').ScribeViewer}
 */
export function findViewerForTarget(target) {
  for (const v of _allViewers) {
    if (v.elem && v.elem.contains(target)) return v;
  }
  return null;
}

/**
 * Return whether a document-level keystroke belongs to `viewer`.
 * `rootElem` defaults to `viewer.elem` and can be widened to an outer container that includes the viewer's surrounding controls.
 * @param {?import('../viewer.js').ScribeViewer} viewer
 * @param {KeyboardEvent} event
 * @param {?Element} [rootElem]
 * @returns {boolean}
 */
export function viewerClaimsKeystroke(viewer, event, rootElem = viewer?.elem ?? null) {
  if (!viewer || viewer.opt.keyboardScope === 'off') return false;
  const target = event.target instanceof Node ? event.target : null;
  if (target && rootElem && rootElem.contains(target)) return true;
  if (viewer.opt.keyboardScope === 'global') return (_activeViewer || _defaultViewer) === viewer;
  if (target && target !== document.body && target !== document.documentElement) return false;
  return _activeViewer === viewer;
}

// Document-level event listeners.
// These fire at the document level (not per-viewer) because the canvas may be obscured by HTML
// overlay text. We dispatch each event to the viewer whose element contains the target.

document.addEventListener('mouseup', () => {
  for (const v of _allViewers) v.stopAutoScroll();
});

// Track the cursor at the document level while autoscrolling.
document.addEventListener('mousemove', (event) => {
  for (const v of _allViewers) {
    if (v.autoScroll.active) {
      v.autoScroll.pointerX = event.clientX;
      v.autoScroll.pointerY = event.clientY;
    }
  }
});

// If the window loses focus while the middle button is held, the mouseup never arrives.
window.addEventListener('blur', () => {
  for (const v of _allViewers) v.stopAutoScroll();
});

document.addEventListener('mouseover', (event) => {
  if (event.relatedTarget === null && !(event.buttons & 4)) {
    for (const v of _allViewers) v.stopAutoScroll();
  }
});

/**
 * Track-pad detection heuristic for wheel events.
 * @param {WheelEvent} event
 */
const checkTrackPad = (event) => {
  if ([100, 120].includes(event.deltaY)) return false;
  if ([100, 120].includes(Math.abs(Math.round(event.deltaY * window.devicePixelRatio * 1e5) / 1e5))) return false;
  if (Math.round(event.deltaY) === event.deltaY) return false;
  return true;
};

/**
 * Handle a wheel event for a specific viewer (zoom, pan, or scroll).
 * @param {import('../viewer.js').ScribeViewer} viewer
 * @param {WheelEvent} event
 */
const handleWheel = (viewer, event) => {
  event.preventDefault();
  event.stopPropagation();

  // A trackpad pinch arrives as a Ctrl+wheel event.
  if (event.ctrlKey || event.metaKey) {
    const trackPadMode = checkTrackPad(event);

    let delta = event.deltaY;
    if (event.deltaMode === 1) delta *= 10;

    if (trackPadMode) {
      delta *= 7;
      delta = Math.min(600, Math.max(-720, delta));
    }

    let scaleBy = 0.999 ** delta;
    if (scaleBy > 1.1) scaleBy = 1.1;
    if (scaleBy < 0.9) scaleBy = 0.9;

    viewer._zoomStage(scaleBy, { x: event.clientX, y: event.clientY });
    viewer.destroyControls();
  } else if (event.shiftKey) {
    viewer.destroyControls();
    const deltaX = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX * -1 : event.deltaY * -1;
    viewer.pan({ deltaX });
  } else {
    viewer.destroyControls();
    viewer.pan({ deltaY: event.deltaY * -1, deltaX: event.deltaX * -1 });
  }
};

document.addEventListener('wheel', (event) => {
  if (!(event.target instanceof Node)) return;
  const v = findViewerForTarget(event.target);
  if (v && v.doc.pageMetrics.length > 0) handleWheel(v, event);
}, { passive: false });

document.addEventListener('mousedown', (event) => {
  if (!(event.target instanceof Node)) return;
  const v = findViewerForTarget(event.target);
  if (v) {
    // Interacting with a viewer makes it the active one (the target of body-level keystrokes).
    _activeViewer = v;
    if (v.doc.pageMetrics.length > 0 && event.button === 1) {
      if (v.state.displayMode === 'invis' || !v.opt.middleClickPan) v.startAutoScroll(event);
      else v.startDrag(event);
    }
    return;
  }
  // The click landed outside every viewer canvas.
  // A `'focused'`-scope viewer stops claiming body-level keystrokes unless the click landed on its own controls (toolbar, etc.).
  // A `'global'`-scope viewer keeps the page, matching a full-screen app.
  if (_activeViewer && _activeViewer.opt.keyboardScope === 'focused') {
    const outer = _activeViewer.outerElem;
    if (!(outer instanceof HTMLElement && outer.contains(event.target))) _activeViewer = null;
  }
});

document.addEventListener('keydown', (event) => {
  if (!(event.target instanceof Node)) return;
  const targetViewer = findViewerForTarget(event.target);
  if (targetViewer) {
    // The keystroke originates inside a viewer: that viewer owns it (unless shortcuts are off).
    if (viewerClaimsKeystroke(targetViewer, event)) handleKeyboardEvent(targetViewer, event);
    return;
  }
  // The keystroke originates outside every viewer. A focused host control such as an input or button must never be hijacked,
  // so only the bare document body (meaning nothing in particular is focused) may route to a viewer.
  if (event.target !== document.body && event.target !== document.documentElement) return;
  const v = _activeViewer || _defaultViewer;
  if (viewerClaimsKeystroke(v, event)) handleKeyboardEvent(v, event);
});
