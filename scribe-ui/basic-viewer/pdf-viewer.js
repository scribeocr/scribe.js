import scribe from '../../scribe.js';
import { fillShapeFlags } from '../../js/containers/pageStore.js';
import { IMAGE_EXTENSIONS, IMAGE_MIME_TYPES } from '../../js/import/import.js';
import { gs } from '../../js/generalWorkerMain.js';
import { ScribeViewer } from '../viewer.js';
import {
  BODY_MOUNTED_SELECTOR, appClaimsKeystroke, modeClaimsKeystroke, getActiveViewer, setActiveViewer,
} from '../js/viewerRegistry.js';
// Both engines are imported so `ScribeViewer.customSelection` can toggle between them at runtime.
// Import only one for a slimmer build.
import '../js/selection/customSelectionEngine.js';
import '../js/selection/domSelectionEngine.js';
import { applyHighlight } from '../js/viewerHighlights.js';
import {
  goToCitation as goToCitationImpl, showCitedWords, clearCitation, syncDocRuns,
} from '../js/viewerSearch.js';
import { resolveDocAddress } from '../../js/docAddress.js';
import { isFillTextRow } from '../../js/fillSign.js';
import { getHighlightFields, setHighlightFields, docHasFormFields } from '../js/viewerFormFields.js';
import {
  signIntoField, selectedFillItem, deleteSelectedFillItem, deselectFillItem, openFillTextEditor,
} from '../js/viewerFillSign.js';
import {
  destroyContextMenu, graphicsDeleteLabel, CM_COPY_SVG, CM_EDIT_SVG, CM_BOLD_SVG, CM_ITALIC_SVG, CM_TRASH_SVG,
} from '../js/viewerCanvasInteraction.js';
import {
  addControlStyles, makeToolbarShell, makeSeparator, makeIconButton, createPageNav, createZoomControls, createRotateControls, createPrintControls, createOpenControls, createTabStrip, createSearchBar,
  createAppMenu, dim, OPEN_SVG, PRINT_SVG, RECENT_SVG,
} from '../js/controls/toolbar.js';
import { barIcon, slotIcon } from '../js/controls/icons.js';
import { createRecents } from '../js/controls/recents.js';
import { MENU_PLATE_CSS } from '../js/controls/menuStyles.js';
import { createDropdown } from '../js/controls/dropdown.js';
import { installTooltips } from '../js/controls/tooltip.js';
import { createThumbnailPanel, createScrollbars } from '../js/controls/panels.js';
import { createCompanionStrip } from '../js/controls/companionStrip.js';
import { createPagesMorph } from '../js/controls/pagesMorph.js';
import { createBookmarksPanel, BOOKMARK_SVG } from '../js/controls/bookmarksPanel.js';
import {
  createColorPicker, docInkGroup, inkName, STANDARD_INKS, TEXT_COLOR_SVG, FONT_SVG, FACE_FAMILIES, faceCssFamily, setDocFontFace,
} from '../js/editTextStyle.js';
import { createCommentsPanel, COMMENT_SVG } from '../js/controls/commentsPanel.js';
import {
  createHighlightTool, createDropZone, openDocumentFromFile, pdfFromImages, filesNamedForPdf, layerTrustedOf, recognitionTextPolicy, createRedactTool, createEditTextTool,
  createGraphicsEditTool, createFillSignTool, createEditPagesTool, createRecognizeTextTool, createExtractTablesTool, createInspectDocumentTool,
  createProofreadTextTool, createCompareVersionsTool, docProofreadable, knownPageCounts, DOCUMENT_IMPORT_SOURCES,
} from '../js/controls/tools.js';
import { createExportTool, docHasWords } from '../js/controls/exportTool.js';
import { createModeController } from '../js/controls/modes.js';
import { longestChain } from '../../js/textDiff.js';
import {
  diffMarksFor, applyDiffMarks, setDiffCurrent, goToChange, diffRunsFor,
} from '../js/viewerDiff.js';
import { wordsToCheck, selectNextToCheck } from '../js/viewerShortcuts.js';
import { filesFromDropEvent } from '../js/dragAndDrop.js';
import { IOS_WEBKIT } from '../js/viewerImageCache.js';
import { IS_MAC, shortcutLabel } from '../js/platform.js';
import { STRUCT_TREE_REMOVED_WARNING } from '../../js/export/pdf/subsetPdf.js';
import { readingsListDestroy } from '../js/viewerReadings.js';
import { outlineSplitSegments } from '../../js/objects/outlineObjects.js';
import { selectOcrPages } from '../../js/pdf/ocrPageSelection.js';
import { DEBUG_MENU, DARK_MODE } from '../devFlags.js';

/**
 * The view-switch strip of a sidebar: one tab per view the sidebar offers.
 * @param {(key: 'thumbnails'|'bookmarks'|'comments') => ?Object} panelFor
 * @param {(key: 'thumbnails'|'bookmarks'|'comments') => void} onPick
 * @returns {{tabs: HTMLDivElement, tabElems: Object<string, HTMLSpanElement>}}
 */
function buildSidebarTabs(panelFor, onPick) {
  const tabs = document.createElement('div');
  tabs.className = 'scribe-sbtabs';
  tabs.style.display = 'none';
  const track = document.createElement('div');
  track.className = 'scribe-sbtabs-track';
  tabs.appendChild(track);
  /** @type {Object<string, HTMLSpanElement>} */
  const tabElems = {};
  /** @type {Array<['thumbnails'|'bookmarks'|'comments', string, string]>} */
  const views = [
    ['thumbnails', 'Page thumbnails', SIDEBAR_PAGES_SVG],
    ['bookmarks', 'Bookmarks', BOOKMARK_SVG],
    ['comments', 'Comments', COMMENT_SVG],
  ];
  for (const [key, label, svg] of views) {
    if (!panelFor(key)) continue;
    const tab = document.createElement('span');
    tab.className = 'scribe-sbtab';
    tab.title = label;
    tab.role = 'button';
    tab.tabIndex = 0;
    tab.ariaLabel = label;
    tab.innerHTML = svg;
    tab.addEventListener('click', () => onPick(key));
    tabElems[key] = tab;
    track.appendChild(tab);
  }
  return { tabs, tabElems };
}

/**
 * @param {GroupSidebar} side
 * @param {'thumbnails'|'bookmarks'|'comments'|null} key
 */
function groupPanelFor(side, key) {
  if (key === 'thumbnails') return side.thumbnails;
  if (key === 'bookmarks') return side.bookmarks;
  if (key === 'comments') return side.comments;
  return null;
}

/**
 * Place the right group's sidebar in the group's body and size the group's viewer beside it.
 * @param {{side: GroupSidebar, viewer: ScribeViewer, bars?: ReturnType<typeof createScrollbars>}} group
 * @param {number} groupW
 * @param {number} bodyH
 */
function layoutGroupSidebar(group, groupW, bodyH) {
  const s = group.side;
  s.width = groupW;
  s.bodyH = bodyH;
  const stripH = s.tabsElem ? SIDEBAR_TABS_HEIGHT : 0;
  if (s.tabsElem) s.tabsElem.style.top = '0px';
  for (const key of SIDEBAR_VIEW_KEYS) {
    const panel = groupPanelFor(s, key);
    if (!panel) continue;
    panel.panelElem.style.top = `${stripH}px`;
    panel.panelElem.style.height = `${bodyH - stripH}px`;
  }
  // A sidebar animation owns the inset and the viewer's size on its own clock.
  if (s.anim) return;
  const panel = groupPanelFor(s, s.active);
  const panelW = panel ? (parseFloat(panel.panelElem.style.width) || 0) : 0;
  if (s.tabsElem && panel) {
    s.tabsElem.style.width = `${panelW}px`;
    const tabs = Object.values(s.tabElems).filter((t) => t.style.display !== 'none');
    const inner = panelW - 12 - 1 - 4 - 2 * (tabs.length - 1);
    const tabW = Math.max(0, Math.floor(inner / Math.max(1, tabs.length) / 2) * 2);
    for (const t of tabs) t.style.flex = `0 0 ${tabW}px`;
  }
  const inset = Math.min(panelW, Math.max(0, groupW - 80));
  group.viewer.scrollContainer.style.marginLeft = `${inset}px`;
  group.viewer.resize(groupW - 1 - inset, bodyH);
  group.bars?.updateScrollbars();
}

/** Root class used to scope this app's control styles. */
const ROOT_CLASS = 'scribe-pdf-viewer';

/**
 * The right group's own sidebar.
 * `width` and `bodyH` are the group's width and its body's height, which the slide's inset reads.
 * @typedef {Object} GroupSidebar
 * @property {?ReturnType<typeof createThumbnailPanel>} thumbnails
 * @property {?ReturnType<typeof createBookmarksPanel>} bookmarks
 * @property {?ReturnType<typeof createCommentsPanel>} comments
 * @property {?HTMLDivElement} tabsElem
 * @property {Object<string, HTMLSpanElement>} tabElems
 * @property {'thumbnails'|'bookmarks'|'comments'|null} active
 * @property {'thumbnails'|'bookmarks'|'comments'} last
 * @property {?{raf: number}} anim
 * @property {?{min: number, max: number}} resizeBounds
 * @property {number} width
 * @property {number} bodyH
 */

/**
 * One sidebar's panels, strip and document inset, as the sidebar slide drives them.
 * @typedef {Object} SidebarDrive
 * @property {(key: 'thumbnails'|'bookmarks'|'comments'|null) => ?{panelElem: HTMLDivElement, toggleElem: HTMLSpanElement, setVisible: (v: boolean) => void}} panelFor
 * @property {?{panelElem: HTMLDivElement}} thumbnails
 * @property {?HTMLDivElement} strip
 * @property {?{raf: number}} anim
 * @property {(inset: number) => void} setInset
 * @property {() => void} relayout
 */

// Toolbar height bounds (px).
const TOOLBAR_HEIGHT_DEFAULT = 40;
const TOOLBAR_HEIGHT_MIN = 24;
const TOOLBAR_HEIGHT_MAX = 80;

const TAB_STRIP_HEIGHT = 30;
const GROUP_NOTICE_HEIGHT = 32;
const GROUP_MIN_WIDTH = 240;
/** Minimum width in px for the lane when it shows its own mode banner in a narrow split. */
const LANE_BANNER_MIN_WIDTH = 185;
/** The least width the right group keeps while the lane holds its own minimum. */
const GROUP_NARROW_MIN_WIDTH = 110;

/**
 * Mirror scroll and zoom between two viewers of one document, both ways, until the returned function is called.
 * @param {ScribeViewer} a
 * @param {ScribeViewer} b
 * @returns {() => void}
 */
function linkViewers(a, b) {
  /** @type {WeakMap<ScribeViewer, {top: number, left: number}>} */
  const expected = new WeakMap();
  let zooming = false;
  const margin = (/** @type {ScribeViewer} */ v) => parseFloat(v.contentSizer?.style.marginLeft || '0') || 0;
  const follow = (/** @type {ScribeViewer} */ from, /** @type {ScribeViewer} */ to) => () => {
    const fs = from.scrollContainer;
    const ts = to.scrollContainer;
    // Following the echo of a write into `from` would drag `to` back, since the echo arrives a frame late and can be clamped.
    const echo = expected.get(from);
    if (echo && Math.abs(fs.scrollTop - echo.top) < 0.5 && Math.abs(fs.scrollLeft - echo.left) < 0.5) {
      expected.delete(from);
      return;
    }
    const top = fs.scrollTop;
    const left = fs.scrollLeft - margin(from) + margin(to);
    if (Math.abs(ts.scrollTop - top) < 0.5 && Math.abs(ts.scrollLeft - left) < 0.5) return;
    const was = { top: ts.scrollTop, left: ts.scrollLeft };
    ts.scrollTop = top;
    ts.scrollLeft = left;
    // A write clamped to where the target already was fires no scroll event, so it leaves no echo to ignore.
    if (ts.scrollTop !== was.top || ts.scrollLeft !== was.left) expected.set(to, { top: ts.scrollTop, left: ts.scrollLeft });
  };
  const zoomFollow = (/** @type {ScribeViewer} */ from, /** @type {ScribeViewer} */ to) => (/** @type {number} */ level) => {
    if (zooming || Math.abs(to.zoomLevel - level) < 1e-6) return;
    zooming = true;
    try { to.zoom(level / to.zoomLevel, to.getViewportCenter()); } finally { zooming = false; }
  };
  const ab = follow(a, b);
  const ba = follow(b, a);
  a.scrollContainer.addEventListener('scroll', ab, { passive: true });
  b.scrollContainer.addEventListener('scroll', ba, { passive: true });
  a.onZoomChange = zoomFollow(a, b);
  b.onZoomChange = zoomFollow(b, a);
  return () => {
    a.scrollContainer.removeEventListener('scroll', ab);
    b.scrollContainer.removeEventListener('scroll', ba);
    a.onZoomChange = null;
    b.onZoomChange = null;
  };
}

const SHEET_PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 6v12M6 12h12"/></svg>';
const SHEET_BACK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 6l-6 6 6 6"/></svg>';
const DOCK_PANELS_SVG = '<svg viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"'
  + ' stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%" aria-hidden="true">'
  + '<path d="M15.5 10.5h21M15.5 21.5h21M15.5 32.5h13M7.5 10.5h2M7.5 21.5h2M7.5 32.5h2"/></svg>';
// Broken selection corners, for the verb bar's Deselect.
const DOCK_DESELECT_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"'
  + ' stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%" aria-hidden="true">'
  + '<path d="M5 8V6.5A1.5 1.5 0 0 1 6.5 5H8M16 5h1.5A1.5 1.5 0 0 1 19 6.5V8M19 16v1.5a1.5 1.5 0 0 1-1.5 1.5H16M8 19H6.5A1.5 1.5 0 0 1 5 17.5V16"/>'
  + '<path d="M9.6 9.6l4.8 4.8M14.4 9.6l-4.8 4.8"/></svg>';
// Lines with a pencil, for the dock's Edit slot.
const DOCK_EDIT_SVG = '<svg viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"'
  + ' stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%" aria-hidden="true">'
  + '<path d="M6.5 9.5h31M6.5 17.5h18M6.5 25.5h10"/><path d="M32.5 17.5l5 5-13 13h-5v-5z"/></svg>';

/** Contact-sheet grid for the sidebar's thumbnails tab. */
const SIDEBAR_PAGES_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">'
  + '<rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/>'
  + '<rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>';

/** Height of the sidebar's view-switch strip, in px, matching its CSS. */
const SIDEBAR_TABS_HEIGHT = 36;
/** The highest zoom the automatic fit may choose for a PDF, in CSS pixels per PDF point. */
const AUTO_FIT_MAX_SCALE = 1.25;
/** The widest raster, in device pixels, the automatic fit zooms to. */
const AUTO_FIT_MAX_RASTER_PX = 3500;
/** The gap, in CSS pixels, the automatic fit keeps on each side of the page when the lane's width limits it. */
const FIT_SIDE_MARGIN = 16;
/** Default drop hint shown when an open document has no pages. */
const EMPTY_DOC_HINT = 'or drop PDFs or images here';

/**
 * Height of the mode bar in px.
 * Must match its CSS height and SIDEBAR_TABS_HEIGHT.
 * In Edit Pages the mode bar takes the view-switch strip's slot above the thumbnail rail, so a taller bar covers the first row of thumbnails.
 */
const MODE_BANNER_HEIGHT = 36;
/**
 * Minimum width in px for the mode bar's hint before it is hidden.
 * Applies only when the hint text is at least this wide.
 */
const MODE_BANNER_HINT_MIN_WIDTH = 120;
/** The `?` on the mode bar's help button. */
const MODE_BANNER_HELP_SVG = '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<circle cx="7" cy="7" r="5.6"/><path d="M5.45 5.45a1.55 1.55 0 1 1 2.25 1.38c-.52.26-.7.55-.7 1.12"/><circle cx="7" cy="10.2" r=".55" fill="currentColor" stroke="none"/></svg>';
/** The three dots on the mode bar's Tools button. */
const MODE_BANNER_FOLD_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';
/**
 * Viewer-only hooks attached to a `ScribeDoc` by `openProvisional`.
 * @typedef {Object} ProvisionalDocHooks
 * @property {boolean} [_textArriving] - Whether saved text is still loading.
 * @property {boolean} [_loadFailed] - Whether saved text failed to load.
 * @property {(query: string) => Promise<Array<{pageN: number, wordIds: Array<string>}>>} [findMatches]
 * @property {(n: number) => Promise<?ImageBitmap>} [storedRaster] - Cached raster for 0-based page `n`, or `null` when unavailable.
 * @property {(n: number, bitmap: ImageBitmap) => void} [rasterRendered]
 */

/**
 * Document and optional preview and search hooks for opening a tab while saved text loads in the background.
 * @typedef {Object} ProvisionalSeed
 * @property {import('../../js/containers/scribeDoc.js').ScribeDoc} doc - Document opened with the `saved` option of `openDocument`.
 * @property {number} [initialPage=0]
 * @property {(n: number) => ?Promise<?Blob|ImageBitmap|string>} [raster] - Cached raster for 0-based page `n`, or `null` when unavailable.
 *   A string is fetched as a URL.
 *   Any returned `ImageBitmap` is closed by the viewer.
 * @property {(n: number, bitmap: ImageBitmap) => void} [rendered] - Called after rendering 0-based page `n`.
 *   The bitmap may be closed once this callback returns.
 * @property {(query: string) => Promise<Array<{pageN: number, wordIds: Array<string>}>>} [find] - Return search matches for `query` in page order.
 * @property {Promise<unknown>} [failed] - Resolves with the error if saved text fails to load.
 *   Stays pending when loading succeeds.
 * @property {string} [name] - Display name for the tab.
 */

/** Air required to keep the rotate pair in the centered viewing cluster. */
const ROTATE_MIN_AIR = 80;

// The up/down pair is the macOS marker for a pop-up showing the current choice, where a single chevron would mean a pull-down menu of actions.
const TRACK_MENU_SVG = '<svg viewBox="0 0 17 17" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round"'
  + ' stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%" aria-hidden="true">'
  + '<path d="M6.5 6.5l2-2 2 2M6.5 10.5l2 2 2-2"/></svg>';

/** Pointer glyph for the mode drop-down's View item. */
// Its tail steps along the pixel grid in 45-degree and vertical runs, because a straight edge at the tail's slope blurs every other row.
const TRACK_VIEW_SVG = '<svg viewBox="0 0 17 17" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round"'
  + ' stroke-linejoin="miter" style="pointer-events:none;display:block;width:100%;height:100%" aria-hidden="true">'
  + '<path d="M5.5 2.5v10l2-2 1 1v1l1 1v1h1l1-1-1-1v-1l-1-1v-1h3z"/></svg>';

/** Height of the dismissible message banner, in px, matching its CSS. */
const MESSAGE_BANNER_HEIGHT = 36;

/** Close glyph for the message banner's dismiss button. */
const BANNER_CLOSE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

/**
 * File extensions the viewer can open.
 * `gz` is for gzipped OCR files such as Archive.org's `_abbyy.gz`.
 */
const SUPPORTED_OPEN_EXT = new Set(['pdf', ...IMAGE_EXTENSIONS, 'hocr', 'xml', 'html', 'htm', 'stext', 'gz', 'json', 'scribe']);

/**
 * `accept` attribute value for file pickers that insert pages.
 * Includes MIME types alongside extensions for pickers that filter by type.
 */
const INSERT_ACCEPT = ['application/pdf', '.pdf', ...IMAGE_MIME_TYPES, ...IMAGE_EXTENSIONS.map((ext) => `.${ext}`)].join(',');

/**
 * The lowercase extension of a file, without the dot, or '' when it has none.
 * @param {File} f
 */
const extOf = (f) => ((f.name || '').match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();

/**
 * Duration (ms) of the left-sidebar open/close/switch animation.
 * Matches the thumbnail panel's own slide (`SLIDE_MS` in panels.js) so both views animate identically.
 */
const SIDEBAR_ANIM_MS = 180;
const SIDEBAR_VIEW_KEYS = /** @type {const} */ (['thumbnails', 'bookmarks', 'comments']);

/** localStorage key for the persisted theme setting ('system' | 'light' | 'dark'). */
const THEME_STORAGE_KEY = 'scribe-theme';

/** localStorage key for the page-layout preference: 'single' | 'double', with an optional '-cover' suffix remembering book pairing. */
const PAGE_LAYOUT_STORAGE_KEY = 'scribe-page-layout';

/** localStorage key for the assistant's user-pasted API key, deliberately persisted until the key card's Forget action clears it. */
const ASSISTANT_KEY_STORAGE_KEY = 'scribe-assistant-api-key';

/** localStorage key for the assistant's chosen model, holding the provider's model id rather than its display label. */
const ASSISTANT_MODEL_STORAGE_KEY = 'scribe-assistant-model';

/** Chevron-down for the Recognize Text mode's pickers. */
const CARET_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M7 10l5 5 5-5z" fill="currentColor"/></svg>';
/** The verb bar's back chevron for the swatch row. */
// eslint-disable-next-line max-len
const VBAR_BACK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';

/**
 * Wrap SVG path markup in a stroked icon drawn on a 24-unit grid.
 * @param {string} inner - Inner SVG markup (paths, shapes) placed inside the icon.
 * @param {number} [w] - Stroke width.
 * @returns {string}
 */
const editIcon = (inner, w = 1.6) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
/** Ringed stop square, the cancel control for a recognition run. */
const STOP_SVG = editIcon('<circle cx="12" cy="12" r="8.5"/><rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor" stroke="none"/>');
const PROOF_PREV_SVG = editIcon('<path d="M15 6l-6 6 6 6"/>');
const PROOF_NEXT_SVG = editIcon('<path d="M9 6l6 6-6 6"/>');
const RECOGNIZE_LANGS = [['eng', 'English'], ['deu', 'German'], ['fra', 'French'], ['spa', 'Spanish'], ['ita', 'Italian']];
/** Recognize Text banner hints for queued document library recognition runs, keyed by wait reason. */
const WAITING_HINTS = {
  index: 'Waiting: this document is being indexed first.',
  other: 'Waiting: another document is being recognized.',
  queue: 'Waiting: queued for recognition.',
};
/**
 * Wrap SVG in a stroked icon for the app menu's 16px slots.
 * One unit of its 16-unit grid is one pixel, so 1-unit strokes centered on half units cover whole pixels.
 * @param {string} inner - Path/shape markup.
 * @returns {string} The SVG markup for the icon.
 */
const appMenuIcon = (inner) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;display:block;width:100%;height:100%;" aria-hidden="true">${inner}</svg>`;
const ICON_EXPORT = appMenuIcon('<path d="M7.5 2.5v7m-3-3 3 3 3-3M3.5 12.5h8"/>');
const ICON_SESSION = appMenuIcon('<path d="M9.5 2.5h-5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-7z"/><path d="M9.5 2.5v3h3M5.5 9.5h5M5.5 11.5h3"/>');
const ICON_SPLIT = appMenuIcon('<circle cx="4" cy="4" r="1.5"/><circle cx="4" cy="12" r="1.5"/><path d="M5.5 5.5l7 7M5.5 10.5l7-7"/>');
/** Crescent moon for the app menu's Dark mode toggle. */
const ICON_DARK = slotIcon('moon16');
const ICON_FIELDS = appMenuIcon('<rect x="2.5" y="5.5" width="11" height="6" rx="1"/><path d="M4.5 8.5h3"/>');
/** Facing-page pair for the app menu's cover-page row. */
const ICON_COVER_ALONE = appMenuIcon('<rect x="2.5" y="3.5" width="5" height="9"/><rect x="9.5" y="3.5" width="5" height="9"/>');
const ICON_AUTOMATE = appMenuIcon('<path d="M3.5 4.5l3 3-3 3z"/><path d="M9.5 4.5h4M9.5 7.5h4M9.5 10.5h2"/>');
const ICON_INSPECT = appMenuIcon('<circle cx="8" cy="8" r="5.5"/><path d="M8.5 7.5v3M8.5 5.5v.01"/>');
const ICON_COMPARE = appMenuIcon('<path d="M6 5.5V3h7.5v7.5H11"/><rect x="2.5" y="5.5" width="7.5" height="7.5" rx="1"/><path d="M4.5 8h3.5M4.5 10.5h3.5"/>');
const COMPARE_PREV_SVG = editIcon('<path d="M6 15l6-6 6 6"/>');
const COMPARE_NEXT_SVG = editIcon('<path d="M6 9l6 6 6-6"/>');
const COMPARE_LIST_SVG = editIcon('<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M14.5 5.5v13M16.5 9h2M16.5 12h2"/>');
const COMPARE_LINK_SVG = editIcon('<path d="M10 14a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1 1"/><path d="M14 10a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1-1"/>');
// The bar's rotate glyphs, redrawn for the menu's 16px slots.
// A stroked arrowhead stays legible at this size, where a filled one blurs.
const ICON_ROTATE_LEFT = appMenuIcon('<path d="M3.2 6A5 5 0 1 0 7.5 3.5H5.5M7.5 1.5l-2 2 2 2"/>');
const ICON_ROTATE_RIGHT = appMenuIcon('<path d="M11.8 6A5 5 0 1 1 7.5 3.5h2M7.5 1.5l2 2-2 2"/>');
const ICON_FIT_WIDTH = appMenuIcon('<path d="M2.5 3.5v10M13.5 3.5v10M4.5 8.5h7M6.5 6.5l-2 2 2 2M9.5 6.5l2 2-2 2"/>');
const ICON_FIT_PAGE = appMenuIcon('<path d="M3.5 5.5v-3h3M9.5 2.5h3v3M12.5 10.5v3h-3M6.5 13.5h-3v-3"/>');
const ICON_RESET_ZOOM = appMenuIcon('<circle cx="7.5" cy="7.5" r="5"/><path d="M11 11l2.5 2.5M6.5 6l1-1v5"/>');

/**
 * @typedef {object} FitResult
 * @property {number} zoom
 * @property {number} [x]
 * @property {number} [y]
 */

/**
 * @typedef {'auto' | 'width' | 'height' | 'page' | ((imgDims: {width: number, height: number}, viewerDims: {width: number, height: number}) => FitResult)} FitMode
 */

/**
 * Where a tab's document was left in a viewer.
 * @typedef {Object} TabView
 * @property {number} n - 0-based page index.
 * @property {?number} pageY - Distance from that page's top edge to the viewer's top edge in page pixels, or null to skip restoring it.
 * @property {?number} zoom - The zoom when it was set by hand, else null.
 * @property {?('fill-width'|'whole-page')} fit - Active Fit Width or Fit Page mode, or null.
 * @property {number} cx - The viewer center's horizontal offset from the document's center, in page pixels.
 */

/**
 * The menu state a desktop shell mirrors in its native menus and window controls.
 * @typedef {{docOpen: boolean, split: boolean,
 *   coverEnabled: boolean, coverChecked: boolean, darkChecked: boolean,
 *   fieldsEnabled: boolean, fieldsChecked: boolean, library: boolean, libraryConnected: boolean, closeFolderLabel: string,
 *   indexing: 'running'|'paused'|'idle', closeTab: boolean, folderId: ?string, recentFolderRows: Array<{label: string, dir: string, id: string}>,
 *   recognition: {state: 'running'|'paused'|'none'|'idle', docs: number, pages: number}, recognizeAuto: ?boolean}} MenuState
 *   `recognition` reports the state of the menu item that recognizes the whole document library and the counts it would queue when idle.
 *   `recognizeAuto` is whether documents are recognized as they arrive, or null where that is not offered.
 */

// A release still travelling down this fast, in px/ms, closes the panel.
const FLICK_SPEED = 0.45;
const FLICK_WINDOW_MS = 100;
const FLICK_MIN_TRAVEL = 24;
// Two samples a fraction of a millisecond apart divide out to any speed at all, so a release measured over less than a frame cannot be read as a flick.
const FLICK_MIN_INTERVAL_MS = 8;
// The .scribe-sheet-full height in toolbar.js hard-codes the same 44px.
const SHEET_FULL_GAP = 44;

/**
 * The release decision shared by the phone's pull-down panels.
 * A quick flick closes a panel just as a long deliberate pull does.
 */
function createPullDismiss() {
  let startY = 0;
  /** @type {Array<{t: number, y: number}>} */
  const samples = [];
  return {
    begin(y) {
      startY = y;
      samples.length = 0;
    },
    /**
     * Record a move.
     * Chrome reports a cancel at (0, 0), so only real moves may be fed here.
     */
    track(y) {
      const t = performance.now();
      samples.push({ t, y });
      // Two samples always remain, because a speed needs a delta to measure.
      // A stale one is safe, since it only lengthens the interval that speed is measured over.
      while (samples.length > 2 && t - samples[0].t > FLICK_WINDOW_MS) samples.shift();
    },
    /**
     * Whether letting go here closes the panel.
     * @param {number} down - How far the panel rode down, in px.
     * @param {number} travel - The panel's full travel, in px.
     */
    dismisses(down, travel) {
      if (down > Math.min(140, travel * 0.25)) return true;
      return this.flick() === 1;
    },
    /**
     * The direction the release was flicked in.
     * @returns {-1|0|1} 1 down, -1 up, 0 when the release was not a flick.
     */
    flick() {
      const last = samples[samples.length - 1];
      if (!last || performance.now() - last.t > FLICK_WINDOW_MS) return 0;
      const dt = last.t - samples[0].t;
      if (dt < FLICK_MIN_INTERVAL_MS) return 0;
      const speed = (last.y - samples[0].y) / dt;
      if (last.y - startY >= FLICK_MIN_TRAVEL && speed >= FLICK_SPEED) return 1;
      if (startY - last.y >= FLICK_MIN_TRAVEL && -speed >= FLICK_SPEED) return -1;
      return 0;
    },
  };
}

/**
 * Make a bottom sheet's header its drag handle.
 * @param {HTMLElement} sheet
 * @param {HTMLElement} handle - The sheet's header, whose whole box is the drag surface.
 * @param {object} opts
 * @param {HTMLElement} opts.host - Element the resize is measured against.
 * @param {boolean} opts.resizable - Whether the pull resizes the sheet as it goes, or only dismisses it.
 * @param {() => void} opts.onDismiss - Close the sheet. The dragged height and transform are left for it to clear.
 * @param {HTMLElement} [opts.body] - The sheet's content box, pinned at its rest height while a resize drag runs, unless the sheet offers a full height.
 * @param {() => void} [opts.onEngage] - Runs once per drag, as it passes the slop.
 * @param {() => void} [opts.onSettle] - Runs on the release of a drag that kept the sheet open.
 * @param {() => ?number} [opts.fullHeight] - The sheet's full height in px while it offers one, or null while it keeps to half.
 *   A drag can then reach it, and its release settles on one of the two heights.
 * @param {(full: boolean) => void} [opts.onHeight] - Apply the height a drag settled on.
 * @param {() => void} [opts.onTap] - Runs on a press of the header that neither moved nor started on a button.
 */
function attachSheetDrag(sheet, handle, {
  host, resizable, onDismiss, body, onEngage, onSettle, fullHeight, onHeight, onTap,
}) {
  let dragActive = false;
  let dragStartY = 0;
  let dragStartH = 0;
  let dragOver = 0;
  let dragMoved = false;
  let dragFromButton = false;
  /** @type {?number} */
  let dragFullH = null;
  let pinned = false;
  /** @type {?ReturnType<typeof setTimeout>} */
  let unpinT = null;
  const pull = createPullDismiss();
  handle.addEventListener('pointerdown', (e) => {
    // A second concurrent touch must not re-base the gesture mid-drag.
    if (dragActive) return;
    dragActive = true;
    if (unpinT) { clearTimeout(unpinT); unpinT = null; }
    pull.begin(e.clientY);
    dragStartY = e.clientY;
    dragStartH = sheet.getBoundingClientRect().height;
    dragFullH = resizable && fullHeight ? fullHeight() : null;
    dragOver = 0;
    dragMoved = false;
    dragFromButton = !!(e.target instanceof Element && e.target.closest('button'));
    // An immediate capture under a header button retargets that button's click to the handle, so a press starting on one captures only once the drag passes the slop.
    if (!dragFromButton) {
      try { handle.setPointerCapture(e.pointerId); } catch { /* untrusted event: move/up still arrive by bubbling */ }
    }
  });
  handle.addEventListener('pointermove', (e) => {
    if (!dragActive) return;
    pull.track(e.clientY);
    const dy = dragStartY - e.clientY;
    if (!dragMoved && Math.abs(dy) < 6) return;
    if (!dragMoved && dragFromButton) {
      try { handle.setPointerCapture(e.pointerId); } catch { /* see above */ }
    }
    if (!dragMoved && onEngage) onEngage();
    // Without the pin, centered content re-centers as the box shrinks and slides within the card.
    // Measure before flex: none collapses the body to its content height.
    if (!dragMoved && resizable && body && dragFullH == null) {
      const restH = body.getBoundingClientRect().height;
      body.style.flex = 'none';
      body.style.height = `${restH}px`;
      sheet.style.overflow = 'hidden';
      pinned = true;
    }
    dragMoved = true;
    sheet.classList.add('dragging');
    if (resizable) {
      const avail = host.clientHeight;
      const targetH = dragStartH + dy;
      // The resize floor doubles as the release-to-close threshold, so the bottom edge detaching announces that letting go dismisses.
      const floorH = Math.max(140, avail * 0.28);
      sheet.style.height = `${Math.min(dragFullH ?? Math.round(avail * 0.5), Math.max(floorH, targetH))}px`;
      dragOver = Math.max(0, floorH - targetH);
    } else {
      dragOver = Math.max(0, -dy);
    }
    sheet.style.transform = dragOver ? `translateY(${dragOver}px)` : '';
  });
  /** Settle a finished drag from a release or a cancel, snapping the sheet back to its rest position or dismissing it. */
  const settleDrag = () => {
    sheet.getBoundingClientRect();
    sheet.classList.remove('dragging');
    // The pin outlasts the release, since the snap back to rest height re-centers the contents just as the drag did.
    if (pinned) {
      pinned = false;
      unpinT = setTimeout(() => {
        unpinT = null;
        body.style.flex = '';
        body.style.height = '';
        sheet.style.overflow = '';
      }, 300);
    }
    // A flick down from full lands on half instead of dismissing.
    if (dragFullH != null) {
      const halfH = Math.round(host.clientHeight * 0.5);
      const h = sheet.getBoundingClientRect().height;
      const flick = pull.flick();
      const fromFull = dragStartH > halfH + 40 && h > halfH - 20;
      if (dragOver > 0 || (flick === 1 && !fromFull)) {
        onDismiss();
        return;
      }
      sheet.style.height = '';
      sheet.style.transform = '';
      onHeight?.(flick === -1 || (flick === 0 && h > (halfH + dragFullH) / 2));
      if (onSettle) onSettle();
      return;
    }
    // A resize only overshoots after crossing its floor, so any overshoot at all commits the dismissal.
    // The zero travel passed for a resize is what drops that threshold to nothing.
    // A sheet that hugs its content has no floor to cross, so its ride down must clear a quarter of the card.
    if (pull.dismisses(dragOver, resizable ? 0 : dragStartH)) {
      onDismiss();
      return;
    }
    if (resizable) sheet.style.height = '';
    sheet.style.transform = '';
    if (onSettle) onSettle();
  };
  handle.addEventListener('pointerup', () => {
    if (!dragActive) return;
    dragActive = false;
    if (!dragMoved) {
      sheet.classList.remove('dragging');
      if (onTap && !dragFromButton) onTap();
      return;
    }
    settleDrag();
  });
  // A cancelled pointer (browser takeover, palm) must settle like a release, or the sheet strands mid-ride with transitions off.
  // Settle from the tracked geometry, never the event's coordinates: Chrome reports pointercancel at (0,0).
  handle.addEventListener('pointercancel', () => {
    if (!dragActive) return;
    dragActive = false;
    if (dragMoved) settleDrag();
    // No click composes after a cancel, so clear the flag here or the swallow guard below would eat the next real tap.
    dragMoved = false;
  });
  // A drag that began on a button still composes a click on release (the capture retargets it here), so swallow it or the drag would also fire that button.
  handle.addEventListener('click', (e) => {
    if (dragMoved) {
      e.stopPropagation();
      e.preventDefault();
      dragMoved = false;
    }
  }, true);
}

/**
 * Common fields of an item in `_tabs`.
 * @typedef {Object} ViewerTabFields
 * @property {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
 * @property {string} name
 * @property {number} lastPage - 0-based page index the tab was left on.
 * @property {number} lastUse - Monotonic use counter from the tab's last activation.
 * @property {?{kind: 'danger'|'warn', lead: string, text: string}} notice - Dismissible load message shown in a banner when the tab is active.
 * @property {0|1} group - 0 for the left lane, 1 for the right group.
 * @property {boolean} preview - Replaced by the next preview tab opened in the same group.
 * @property {boolean} [anchored] - Pinned tab that redirects document library and citation opens to the other split group when that group has no pinned tab.
 * @property {?TabView} [lastView] - Where the tab's document was left, restored the next time either group shows it.
 * @property {?string} [openAddress] - Document address to jump to when first shown in the right group.
 * @property {boolean} [placedByAddress] - Whether activation already scrolled to `openAddress`.
 * @property {string} [icon] - SVG markup shown before a Side by side item's name.
 * @property {string} [sub] - Left-lane document name shown after a Side by side item's name.
 * @property {boolean} [unsaved] - Whether the tab's mode session had unsaved edits when the tab strip last rendered.
 * @property {?string} [mode] - Active or suspended tool-mode key.
 * @property {?import('../js/controls/modes.js').ModeSession} [session]
 * @property {?import('../../js/containers/scribeDoc.js').ScribeDoc} [modePair] - Second document compared against `doc` in Compare Versions.
 * @property {string} [filePath] - Absolute path of the file on disk, set by a desktop shell when opening the tab from disk.
 * @property {number} [libraryOwner] - Instance id of the document library or portfolio that owns the tab.
 * @property {string} [libraryRelPath] - Path relative to the owning store's root.
 * @property {string} [libraryHash] - Content hash in the owning store.
 * @property {boolean} [libraryDirty] - Whether the tab has edits not yet written to its sidecar.
 * @property {?Promise<void>} [librarySaving] - In-flight sidecar save.
 * @property {boolean} [libraryRecognized] - Whether recognition results are waiting to be written to the sidecar.
 * @property {string} [librarySaveFailed] - Error message from a failed sidecar save, cleared once a save succeeds.
 * @property {number} [draftOwner] - Instance id of the document library where this new PDF will be saved, cleared once saved.
 * @property {string} [draftDir] - Destination subfolder path for this new PDF, or `''` for the document library root.
 */

/**
 * A Side by side item in the right group.
 * @typedef {ViewerTabFields & {view: SideView}} SideViewTab
 */

/**
 * A tab in either editor group, showing an open document or a Side by side view of one.
 * @typedef {(ViewerTabFields & {view?: undefined}) | SideViewTab} ViewerTab
 */

/**
 * A second view of a document shown as a Side by side item in the right group.
 * @typedef {Object} SideView
 * @property {string} label - Item name in the tab strip.
 * @property {string} icon - Mode icon SVG markup.
 * @property {(viewer: ScribeViewer) => (void|Promise<void>)} configure - Applies the view to the right group's viewer once the document is shown.
 * @property {(viewer: ScribeViewer) => void} release - Tears down the view when the right group's viewer leaves it.
 * @property {(reason?: 'user'|'app') => void} [onClose] - Called when the item closes (`'user'` or `'app'`), or with no argument if it cannot open.
 * @property {(doc: import('../../js/containers/scribeDoc.js').ScribeDoc) => boolean} [retarget] - Whether the view still applies when the left lane switches to `doc`.
 * @property {boolean} [proofText] - Marks Proofread Text's Text only view.
 * @property {boolean} [pane] - Mounts a custom element over the right group's viewer in `configure`, removes it in `release`, and manages its own scrolling.
 * @property {(n: number) => void} [goToPage] - Scrolls a `pane` view to 0-based page `n` from the group sidebar's thumbnails.
 * @property {import('../../js/containers/scribeDoc.js').ScribeDoc} [doc] - View-owned document displayed and disposed of in place of the left lane's document.
 */

/**
 * Active Side by side state in the right group.
 * @typedef {{tab: SideViewTab, link: ?(() => void), replaced: ?SideViewSlot}} SideViewSlot
 */

class ScribePDFViewer {
  static _coreErrorsWired = false;

  /**
   * @param {HTMLElement} container - Element the viewer mounts into and fills.
   * @param {object} [options]
   * @param {number | 'auto'} [options.width='auto'] - Initial viewer width in px, or 'auto' to fill the container's current clientWidth.
   * @param {number | 'auto'} [options.height='auto'] - Initial viewer height in px, or 'auto' to fill the container's current clientHeight.
   * @param {boolean | { colors: string[], defaultColor?: string }} [options.highlight=true] - Controls the highlight toolbar.
   *   `true` renders the toggle and all built-in colors.
   *   `false` removes the toggle and color picker from the toolbar entirely.
   *   An object restricts the picker to the given hex colors.
   *   Disabling the toolbar does not block programmatic `applyHighlight` calls.
   * @param {boolean} [options.showToolbar=true] - Render the toolbar (page nav, zoom, highlight controls).
   *   When false the viewer fills the container with the canvas only.
   * @param {number} [options.toolbarHeight=40] - Height of the toolbar in px, clamped to [24, 80].
   * @param {boolean} [options.showDropZone=true] - Render the drag-and-drop file upload zone.
   *   When false, consumers must load documents via `importFile` or `attachDocument`.
   * @param {boolean} [options.showScrollbars=true] - Render scrollbars.
   * @param {boolean} [options.showSidebar=true] - Render the collapsible sidebar and its toolbar toggle.
   *   The sidebar holds page thumbnails, bookmarks, and (with `comments`) comments.
   *   Thumbnails render lazily: only on-screen rows, at low DPI.
   * @param {FitMode} [options.fit='auto'] - How to size the page when a document opens.
   *   `'auto'` (default) fits the page's width, up to 1.25 CSS pixels per PDF point and never above an image's own pixels.
   *   In two-page view it fits the whole spread.
   *   It refits whenever the viewer is resized, until the user zooms.
   *   `'width'` fits page width, `'height'` fits page height, and `'page'` fits the whole page.
   *   A function receives the page and viewer dimensions and returns `{zoom, x?, y?}`.
   *   Custom fit functions bypass the auto-fit raster cap.
   * @param {boolean} [options.autoResize=true] - Install a ResizeObserver on `container` and resize the viewer to match its dimensions whenever they change.
   * @param {'focused'|'global'|'off'} [options.keyboardScope='focused'] - How far this viewer's keyboard shortcuts reach.
   *   `'focused'` (default) handles keystrokes only when interaction is inside this viewer, safe beside host UI and for multiple viewers on one page.
   *   `'global'` handles them anywhere on the page when this is the active viewer, for a full-screen single-viewer app.
   *   `'off'` disables them.
   * @param {'auto'|'contain'} [options.overscrollBehavior='auto'] - CSS `overscroll-behavior` on the scroll container.
   *   `'auto'` (default) lets edge scrolls chain to a scrollable host page.
   *   Pass `'contain'` in a full-viewport standalone shell to stop them from chaining to ancestor scrollers or triggering pull-to-refresh.
   * @param {boolean | ((doc: import('../../js/containers/scribeDoc.js').ScribeDoc) => boolean)} [options.beforeUnload=false] - Prompt before leaving the page with unsaved edits.
   *   `false` (default) registers no `beforeunload` listener.
   *   `true` prompts for any document with unsaved edits.
   *   A function receives each document with unsaved edits and returns whether to prompt for it.
   *   Ignored when `edit` is false.
   * @param {boolean} [options.comments=false] - Enable the note tool, comments side panel, and rendering of imported /Text note annotations.
   *   The note tool also needs `highlight` enabled.
   * @param {boolean} [options.coarsePointer] - Size controls for a touch-primary device.
   *   Defaults to the `(pointer: coarse)` media query.
   *   Pass explicitly to override.
   * @param {boolean} [options.edit=true] - Enable editing: page ops (reorder/delete/rotate/insert), text recognition, redaction, and the Export/Split app-menu actions.
   *   Pass `false` for a lean read-only viewer.
   * @param {boolean} [options.redact=edit] - Enable redaction marks, reached through the context menu's "Redact".
   *   Defaults to `edit`.
   *   Pass `false` to keep editing on with redaction off.
   *   Ignored when `edit` is false.
   * @param {boolean} [options.editText=edit] - Enable the Edit Text tool and its toolbar button.
   *   Defaults to `edit`.
   *   Pass `false` to keep editing on with text editing off.
   * @param {boolean} [options.recognition=edit] - Enable the Recognize Text tool and its toolbar button.
   *   Defaults to `edit`.
   *   Pass `false` to keep editing on with recognition off, for a host that ships no OCR engine.
   * @param {boolean} [options.automate=false] - Enable the Automate right-docked panel for running document automations.
   *   It adds a toolbar opener, an app-menu row, and hand-off rows in the selection menu.
   *   Requires `edit`.
   *   Under construction.
   * @param {?import('../js/assistant/assistant.js').AssistantAdapter} [options.assistantAdapter=null] - LLM connection for the Automate panel's assistant.
   *   Injected by hosts that hold their own credentials.
   *   Without it, the panel offers in-app key entry and constructs the Anthropic adapter from the pasted key.
   *   An adapter that exposes a `models` roster gets the composer's model picker.
   * @param {boolean|{settings?: Object}} [options.library=false] - Enable the document library.
   *   Silently ignored in browsers without the File System Access API, which only Chromium has.
   *   `settings` overrides the document library's search engine defaults, `ENGINE_DEFAULTS` in searchEngine.js.
   * @param {number} [options.docMemoryBudgetMB] - Device memory budget for open documents, beyond which opening is refused.
   *   Defaults to 600 on iOS-class WebKit and unlimited elsewhere.
   * @param {ScribeViewer} [options.scribe] - Attach to an existing `ScribeViewer` instance instead of creating a new one.
   *   Use to share state with an already-instantiated viewer.
   */
  constructor(container, options = {}) {
    const {
      width = 'auto',
      height = 'auto',
      highlight = true,
      showToolbar = true,
      toolbarHeight = TOOLBAR_HEIGHT_DEFAULT,
      showDropZone = true,
      showScrollbars = true,
      showSidebar = true,
      fit = 'auto',
      autoResize = true,
      keyboardScope = 'focused',
      overscrollBehavior = 'auto',
      beforeUnload = false,
      comments = false,
      edit = true,
      redact = edit,
      editText = edit,
      recognition = edit,
      automate = false,
      assistantAdapter = null,
      library = false,
    } = options;

    // Warm the built-in fonts now, since the word layer of a fast first open (a library seed, a deferText import) otherwise waits on them.
    // Through `init` rather than a bare font load, because fonts that finish loading before any worker pool has started never reach the workers.
    scribe.init({ font: true }).catch(() => {});

    this.container = container;
    this.showToolbar = showToolbar;
    this.showDropZone = showDropZone;
    this.showScrollbars = showScrollbars;
    this.showSidebar = showSidebar;
    this._editEnabled = edit;
    /** @type {?import('../../js/containers/scribeDoc.js').ScribeDoc} */
    this.doc = null;
    /**
     * Whether the doc should be terminated with the viewer.
     * @type {boolean}
     */
    this._ownsDoc = false;

    /**
     * Open documents, one per tab.
     * The app owns these docs and terminates them on tab close and on `destroy`.
     * `asleep` marks a document whose worker pools are suspended while its main-thread state is kept.
     * `waking` marks one respawning its pools during activation.
     * @type {Array<{ doc: import('../../js/containers/scribeDoc.js').ScribeDoc, name: string, lastPage: number, lastUse: number,
     *   asleep: boolean, waking: boolean }>}
     */
    this._tabs = [];
    /** Index of the active tab in `_tabs`, or -1 when none is open. */
    this._activeTab = -1;
    /**
     * The second editor group, to the right of the document's lane, or null while the window is not split.
     * `active` is the group's shown tab, or null while the group is empty.
     * @type {?{el: HTMLDivElement, sash: HTMLDivElement, strip: ReturnType<typeof createTabStrip>, body: HTMLDivElement, empty: HTMLDivElement,
     *   notice: HTMLDivElement, noticeText: HTMLSpanElement, viewer: ScribeViewer, active: ?Object, side: GroupSidebar}}
     */
    this._rightGroup = null;
    this._rightGroupFrac = 0.5;
    this._groupW = 0;
    /**
     * The second view of the lane's document that the lane's mode shows as an item of the right group (Side by side), or null.
     * @type {?{tab: Object, link: ?(() => void)}}
     */
    this._sideView = null;
    /** The controller of the tool modes. */
    this._modes = createModeController(this);
    /** Whether a full-pane library or portfolio view covers the document pane. */
    this._modesCovered = false;
    /** Whether `openDocAddress` is currently opening or activating a cited document. */
    this._addressOpening = false;
    /** How far the mode bar has shed to fit its row, from 0 for nothing to 6 with the key hints gone. */
    this._modeBannerShed = 0;
    /** @type {?{btn: HTMLButtonElement, menu: HTMLDivElement, close: () => void}} The mode bar's Tools button and the popover its folded tools move into. */
    this._modeBannerFold = null;
    /** @type {?HTMLDivElement} The bubble the mode bar's `?` button opens. */
    this._modeHelpTip = null;
    /** The active mode's help note, empty for a mode without one. */
    this._modeHelpText = '';
    /** Whether the help bubble is pinned open by a click. */
    this._modeHelpPinned = false;
    /** @type {?() => void} Removes the listeners that dismiss a pinned help bubble. */
    this._modeHelpUnpin = null;
    /** @type {?HTMLDivElement} The question over the document while a session's exit waits for an answer. */
    this._askScrim = null;
    /** @type {?HTMLSpanElement} The Mode control's "Left" tag while the right half is active. */
    this._modeTrackSideTag = null;
    /** @type {'scan'|'text'|'beside'} Proofread Text's view. */
    this._proofView = 'scan';
    /** The group the toolbar, the page box and the keys act on: 0 for the document's lane, 1 for the group to the right. */
    this._activeGroup = 0;
    /** @type {?HTMLDivElement} */
    this._dropOverlay = null;
    /** @type {?Animation} */
    this._dropFade = null;
    /** @type {?HTMLDivElement} */
    this._dragChip = null;
    /** @type {?HTMLDivElement} */
    this._dropIns = null;
    /** @type {HTMLElement[]} */
    this._splitBtns = [];
    /** @type {?{left: number, top: number, width: number, height: number}} The lane's document area, in the root's coordinates. */
    this._laneBox = null;
    this._groupPressWired = false;
    /** @type {?string} */
    this._announcedDocName = null;
    /** Whether the tab strip currently occupies layout space. */
    this._tabStripVisible = false;
    this._modeTrackOpen = false;
    /** @type {?HTMLElement} */
    this._modeTrackWrap = null;
    /** @type {?HTMLElement} */
    this._modeTrackEl = null;
    /** @type {?HTMLElement} */
    this._modeTrackRow1 = null;
    /** @type {?HTMLElement} */
    this._modeTrackMore = null;
    /** @type {?HTMLElement} */
    this._modeTrackChev = null;
    /** @type {?HTMLElement} */
    this._modeTrackViewBtn = null;
    /** Monotonic counter for tab `lastUse` order. */
    this._tabUseCounter = 0;
    /**
     * Device memory budget for open documents, in bytes. Opening past it is refused with a toast.
     * Finite by default only on iOS-class WebKit, where jetsam kills the page well before desktop-scale memory use.
     * @type {number}
     */
    this._docBudgetBytes = (options.docMemoryBudgetMB ?? (IOS_WEBKIT ? 600 : Infinity)) * 1024 * 1024;
    /** @type {?{doc: Object}} The one document in the active tier, holding several workers while the reader moves around in it. */
    this._lease = null;
    /** @type {WeakMap<Object, {page: number, railTop: ?number, railMoved: number}>} Where each document landed when it came to the front, which a non-trivial move is measured from. */
    this._landing = new WeakMap();
    /** Idle window after which the active document falls back to one worker, in ms. */
    this._tierIdleMs = 20000;
    /** @type {?ReturnType<typeof setTimeout>} */
    this._tierIdleTimer = null;

    /**
     * The `ScribeViewer` instance backing this viewer. Each `ScribePDFViewer` owns its own
     * `ScribeViewer`, so multiple `ScribePDFViewer` instances can coexist on the page without
     * sharing state. Pass `options.scribe` to attach to an existing instance.
     * @type {ScribeViewer}
     */
    this.scribe = options.scribe || new ScribeViewer();
    this.scribe.opt.keyboardScope = keyboardScope;
    this.scribe.opt.overscrollBehavior = overscrollBehavior;
    if (this.scribe.scrollContainer) this.scribe.scrollContainer.style.overscrollBehavior = overscrollBehavior;
    // This app uses no pan-style navigation in any view mode, so the middle button autoscrolls everywhere.
    this.scribe.opt.middleClickPan = false;
    this.scribe.opt.enableComments = comments;
    this.scribe.opt.enableForms = true;
    this.scribe.opt.onDocAddress = (entry) => {
      this.openDocAddress(entry.uri, { from: this.scribe }).catch((err) => console.error('Failed to open the cited passage.', err));
    };
    if (edit) {
      this.scribe.opt.enablePageEditing = true;
      this.scribe.opt.enableRecognition = true;
    }

    /**
     * Persisted page-layout preference.
     * The `-cover` suffix survives single-page mode, so re-entering two-page view restores book pairing.
     * @type {'single'|'double'|'single-cover'|'double-cover'}
     */
    this._pageLayoutSetting = this._readPageLayoutSetting();
    this._applyPageLayoutPref();

    /** @type {WeakSet<object>} */
    this._textLandingWatched = new WeakSet();
    /** @type {WeakSet<object>} */
    this._groupTextLandingWatched = new WeakSet();

    const initWidth = width === 'auto' ? (container.clientWidth || 800) : width;
    const initHeight = height === 'auto' ? (container.clientHeight || 1000) : height;
    // Current viewer pixel size, kept in sync by `resize` so `_relayout` can recompute canvas height when the tab strip shows/hides.
    this._width = initWidth;
    this._height = initHeight;

    this.scribe.enableHTMLOverlay = true;
    this.scribe.state.displayMode = 'invis';

    let highlightColors = null;
    let defaultHighlightColor;
    if (highlight === false) {
      highlightColors = null;
    } else if (highlight === true) {
      highlightColors = ['#ffe93b', '#4dd0e1', '#81c784', '#ffb74d'];
      defaultHighlightColor = '#ffe93b';
    } else if (typeof highlight === 'object' && highlight !== null) {
      if (!Array.isArray(highlight.colors) || highlight.colors.length === 0) {
        throw new Error('options.highlight.colors must be a non-empty array. Use highlight: false to disable highlighting entirely.');
      }
      highlightColors = highlight.colors;
      defaultHighlightColor = highlight.defaultColor ?? highlight.colors[0];
      if (!highlightColors.includes(defaultHighlightColor)) {
        throw new Error('options.highlight.defaultColor must be one of options.highlight.colors.');
      }
    } else {
      throw new Error('options.highlight must be true, false, or an object with a colors array.');
    }

    this._coarsePointer = options.coarsePointer
      ?? !!(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

    /** True while the phone layout is active: the top toolbar is replaced by the bottom dock and the side panels by the bottom sheet. */
    this._phoneUi = false;
    /** @type {?HTMLElement} Toolbar undo button, absent from read-only builds. */
    this._undoBtnElem = null;
    /** @type {?HTMLElement} Toolbar redo button, absent from read-only builds. */
    this._redoBtnElem = null;
    /** @type {?HTMLDivElement} The phone bottom dock, built on first phone-mode entry. */
    this._dockElem = null;
    /** @type {?ReturnType<typeof createCompanionStrip>} Persistent phone thumbnail bar above the dock. */
    this._companionStrip = null;
    /** The session's tucked-bar choice, kept across documents but not across launches. */
    this._stripTucked = false;
    /** Strip tuck/reveal drag in progress: the document lays out full-height so the moving bar rides over live pages. */
    this._stripDragLayout = false;
    /** @type {?ReturnType<typeof setTimeout>} Timer restoring the strip inset once a reveal's glide lands. */
    this._stripRelayoutT = null;
    /** @type {?HTMLSpanElement} The dock's Panels button (opens the bottom sheet). */
    this._sheetPanelsBtn = null;
    /** @type {?HTMLSpanElement} The dock's Edit slot, which raises the mode sheet and lights while a mode runs. */
    this._dockEditBtn = null;
    /** @type {?HTMLDivElement} The sheet listing the tool modes, mirrored from their toolbar buttons. */
    this._modeSheetElem = null;
    this._phoneColorRow = false;
    /** @type {?HTMLDivElement} */
    this._colorSheetElem = null;
    /** @type {?HTMLDivElement} */
    this._colorSheetHost = null;
    /** @type {?HTMLDivElement} */
    this._fontSheetElem = null;
    /** @type {?HTMLDivElement} The dock's mode bar, shown in place of the navigation row while a mode runs. */
    this._dockModeRow = null;
    /** @type {?{ic: HTMLSpanElement, nm: HTMLSpanElement, status: HTMLSpanElement, save: HTMLButtonElement, discard: HTMLButtonElement, done: HTMLButtonElement}} */
    this._dockModeParts = null;
    /**
     * @type {?{ic: HTMLSpanElement, name: HTMLSpanElement, help: HTMLButtonElement, dot: HTMLSpanElement, hint: HTMLSpanElement, gap: HTMLSpanElement,
     *   done: HTMLButtonElement, save: HTMLButtonElement, discard: HTMLButtonElement, exit: HTMLSpanElement}}
     */
    this._modeBannerParts = null;
    /** @type {?HTMLDivElement} Prompt banner that offers recognition for the lane's document or shows status for a recognition run. */
    this._recognizePrompt = null;
    /** Whether the recognition prompt banner is currently shown. */
    this._recognizePromptOn = false;
    /** Whether the highlighter was armed at the last prompt sync. */
    this._recognizePromptArmed = false;
    /** @type {WeakSet<object>} Documents eligible for the recognition prompt after a user search, selection, or highlight attempt. */
    this._recognizePrompted = new WeakSet();
    /** @type {WeakMap<object, boolean>} Whether each document outside a document library keeps its existing OCR layer. */
    this._layerTrusted = new WeakMap();
    /** @type {WeakMap<object, Promise<boolean>>} Cached OCR layer quality estimate promise per document. */
    this._layerEstimates = new WeakMap();
    /** @type {WeakSet<object>} Documents opened outside a document library with a user-supplied OCR file. */
    this._textFileDocs = new WeakSet();
    /** @type {?Object} The running comparison of the Compare Versions mode, or null. */
    this._compare = null;
    /** @type {?HTMLSpanElement} */
    this._compareExtras = null;
    this._compareCountElem = null;
    this._compareListBtn = null;
    /**
     * Whether the user wants the comparison's list shown.
     * The panel's own close button leaves it unchanged.
     */
    this._compareListOpen = true;
    /** @type {WeakMap<object, string>} Documents recognized this session, keyed to the run's language signature, and never exported. */
    this._recognizeRuns = new WeakMap();
    /**
     * Active viewer-initiated recognition run for a document outside any document library.
     * @type {?{doc: import('../../js/containers/scribeDoc.js').ScribeDoc, cancel: () => void, ended?: Promise<unknown>,
     *   phase: 'running'|'canceling'|'finishing', done: number, total: number, mode: 'speed'|'quality', statusWidth: number}}
     */
    this._recognizeRun = null;
    /**
     * Active document-library recognition run for a document open in a tab.
     * @type {ScribePDFViewer['_recognizeRun']}
     */
    this._queueRun = null;
    /** The document whose last run did not finish, so the row can say so until the next Start. */
    this._recognizeFailedDoc = null;
    /**
     * The language whose data could not be loaded, when that is what ended the run on `_recognizeFailedDoc`.
     * @type {?string}
     */
    this._recognizeFailedLang = null;
    /**
     * Pending language selection in the Recognize Text controls while its data loads.
     * @type {?{code: string, slow: boolean, loaded: Promise<boolean>}}
     */
    this._recognizeLangPick = null;
    /**
     * Error message shown when data for a picked language fails to load.
     * @type {?string}
     */
    this._recognizeLangPickFailure = null;
    /** @type {?HTMLDivElement} The docked verb bar for the picked line or placement. */
    this._vbarElem = null;
    this._fsBarOn = false;
    /** @type {?HTMLElement} The Fill & Sign palette's phone undo button. */
    this._fsUndoBtn = null;
    /**
     * @type {?{undo: HTMLButtonElement, redo: HTMLButtonElement, edit: HTMLButtonElement, bold: HTMLButtonElement, italic: HTMLButtonElement,
     *   color: HTMLButtonElement, copy: HTMLButtonElement, font: HTMLButtonElement, sep: HTMLSpanElement, del: HTMLButtonElement,
     *   deselect: HTMLButtonElement, hint: HTMLSpanElement, done: HTMLButtonElement, back: HTMLButtonElement, strip: HTMLSpanElement,
     *   custom: HTMLButtonElement, rowDone: HTMLButtonElement}}
     */
    this._vbarParts = null;
    this._phoneLineEditing = false;
    /** @type {?{zoom: number, left: number, top: number}} The reading position a line edit's zoom must restore. */
    this._phoneEditRestore = null;
    /** The software keyboard's current overlap with this component's bottom edge, in px. */
    this._kbInset = 0;
    /** @type {?HTMLDivElement} */
    this._sheetElem = null;
    /** @type {?HTMLDivElement} */
    this._sheetScrimElem = null;
    /** @type {?HTMLDivElement} Sheet body that hosts the re-homed bookmarks/comments panels while the phone layout is active. */
    this._sheetContentElem = null;
    /** @type {Partial<Record<'bookmarks'|'comments', HTMLButtonElement>>} Sheet segmented-control buttons by view. */
    this._sheetSegBtns = {};
    this._sheetOpen = false;
    this._sheetFull = false;
    /** @type {'bookmarks'|'comments'} The sheet view last shown (restored on reopen). */
    this._sheetView = 'bookmarks';
    /** @type {?HTMLElement} The Inspect Document workspace's home in the bottom sheet, built on the phone on first use. */
    this._inspectSheetElem = null;
    /** @type {?ReturnType<import('../js/automations/inspectDocument.js').buildInspectWorkspace>} */
    this._inspectSheetHandle = null;
    /** @type {?HTMLElement} The app-menu row that enters the Inspect Document mode. */
    this._inspectMenuRow = null;
    /** @type {?HTMLButtonElement} The sheet header's action button (+): add bookmark / new note, following the active view. */
    this._sheetActBtn = null;
    /** @type {?(() => void)} Detaches the visual-viewport listeners of an active composer keyboard lift. */
    this._composeLiftOff = null;
    /** Sheet header drag in progress (or its snap still settling): the document lays out full-height behind the sheet. */
    this._sheetDragLayout = false;
    /** @type {?ReturnType<typeof setTimeout>} Timer restoring the sheet inset once the release snap lands. */
    this._sheetRelayoutT = null;
    /** @type {?HTMLDivElement} Full-height Pages room the companion strip expands into, above the dock. */
    this._pagesRoomElem = null;
    /** @type {?HTMLDivElement} Pages-room body that hosts the re-homed thumbnail panel while the phone layout is active. */
    this._roomBodyElem = null;
    /** @type {?HTMLSpanElement} */
    this._roomCountElem = null;
    this._roomOpen = false;
    /** @type {?ReturnType<typeof setTimeout>} Timer releasing the room's grid once its slide-down behind the dock lands. */
    this._roomSlideT = null;
    this._roomEditing = false;
    /** @type {?HTMLButtonElement} Edit/Save mode toggle in the room header. */
    this._roomEditBtn = null;
    /** @type {?HTMLButtonElement} The room-closing Done, hidden while editing (Save and Discard exit the mode). */
    this._roomDoneBtn = null;
    /** @type {?HTMLButtonElement} Discard-the-session button beside Save, shown only while editing. */
    this._roomRevertBtn = null;
    /** Undo-stack depth at Edit entry (-1 outside Edit): Discard unwinds page ops back to exactly this depth. */
    this._roomEditBaseline = -1;
    /** @type {?ReturnType<typeof import('../js/controls/pagesMorph.js').createPagesMorph>} Strip-to-room pull-up morph. */
    this._pagesMorph = null;

    addControlStyles(ROOT_CLASS);

    this.pdfViewerElem = document.createElement('div');
    this.pdfViewerElem.className = ROOT_CLASS;
    // State class, not a media query, so the coarse CSS follows the same override/test hook as the JS sizing.
    if (this._coarsePointer) this.pdfViewerElem.classList.add('scribe-coarse');
    // The component's outer element (toolbar + canvas).
    // Lets the viewer treat a click on its own controls as "still inside the viewer" when deciding whether to relinquish keyboard focus.
    this.scribe.outerElem = this.pdfViewerElem;
    const onUse = (/** @type {Event} */ e) => {
      const active = getActiveViewer();
      if (active !== this.scribe && active !== this._rightGroup?.viewer) setActiveViewer(this._activeViewer());
      // The toolbar's buttons cancel their mousedown, which would leave the focus in another viewer or a field of the host page.
      const held = document.activeElement;
      if (e.type === 'mousedown' && this.scribe.opt.keyboardScope === 'focused' && held && held !== document.body
        && !this.pdfViewerElem.contains(held) && !held.closest(BODY_MOUNTED_SELECTOR)) {
        this._activeViewer().scrollContainer?.focus({ preventScroll: true });
      }
    };
    for (const type of ['pointerdown', 'mousedown', 'focusin']) this.pdfViewerElem.addEventListener(type, onUse, true);
    this.pdfViewerElem.style.width = `${initWidth}px`;
    this.pdfViewerElem.style.height = `${initHeight}px`;
    // The px size above can momentarily exceed the container, so cap it to the content box.
    // Otherwise overflow toggles the scrollbars, which shrink the measured size and oscillate into a layout-shift loop.
    this.pdfViewerElem.style.maxWidth = '100%';
    this.pdfViewerElem.style.maxHeight = '100%';
    this.pdfViewerElem.style.boxSizing = 'border-box';
    // `position: relative` anchors absolutely positioned children to the component when embedded and lets `overflow: clip` clip them to the component box.
    // `overflow: hidden` is still a programmatic scroll container, so `focus()` or `scrollIntoView()` on a child parked below the box scrolls the toolbar out of view.
    this.pdfViewerElem.style.position = 'relative';
    this.pdfViewerElem.style.overflow = 'clip';
    this.pdfViewerElem.style.backgroundColor = 'var(--scribe-canvas)';
    this.pdfViewerElem.style.fontFamily = '-apple-system, system-ui, \'Segoe UI\', sans-serif';

    const toolbarHeightNum = Number(toolbarHeight);
    let toolbarHeightResolved = Number.isFinite(toolbarHeightNum)
      ? Math.min(TOOLBAR_HEIGHT_MAX, Math.max(TOOLBAR_HEIGHT_MIN, toolbarHeightNum))
      : TOOLBAR_HEIGHT_DEFAULT;
    // 44px touch targets need a 56px bar (icons are sized bar - 12).
    if (this._coarsePointer) toolbarHeightResolved = Math.max(toolbarHeightResolved, 56);
    this.toolbarHeight = showToolbar ? toolbarHeightResolved : 0;
    // Icons/page-input/text are sized 12px shorter than the bar (~6px of vertical air above and below), clamped to [16, 32] ([16, 44] on coarse pointers).
    const toolbarIconSize = Math.max(16, Math.min(this._coarsePointer ? 44 : 32, this.toolbarHeight - 12));

    // The highlight subsystem is created whenever highlighting is enabled, independent of the toolbar,
    // so selection-driven highlighting still works with `showToolbar: false`.
    /** @type {?ReturnType<typeof createHighlightTool>} */
    this._highlightTool = highlightColors
      ? createHighlightTool(this.scribe, this.pdfViewerElem, {
        colors: highlightColors, defaultColor: defaultHighlightColor ?? highlightColors[0], rootClass: ROOT_CLASS,
      })
      : null;
    this._highlightTool?.highlightElem.addEventListener('click', () => this._syncRecognizePrompt());
    this.scribe.onTextlessDrag = (n, textless) => {
      if (this.doc && (textless || this._recognizeMask(this.doc)?.[n])) this._promptRecognize();
    };

    /** @type {?ReturnType<typeof createSearchBar>} */
    this._searchBar = null;
    /** @type {?import('../library/libraryView.js').LibraryInstance} */
    this._library = null;
    this._destroyed = false;
    /**
     * The library-style surfaces mounted on this viewer: the document library and every open PDF portfolio.
     * Tab lifecycle events go to all of them, so each can checkpoint-save the `.scribe` sidecars of the tabs it opened.
     * @type {Array<import('../library/libraryView.js').LibraryInstance>}
     */
    this._libraryInstances = [];
    /** @type {?import('../library/libraryView.js').LibraryInstance} The surface shown most recently, which an emptied tab strip returns to. */
    this._returnSurface = null;
    /** @type {?('focused'|'global'|'off')} The keyboard scope a surface covering the document displaced, restored when it leaves. */
    this._keyboardScopeBehindSurface = null;
    /**
     * Whether this viewer's window is the one a relaunch resumes.
     * Only a desktop shell with several windows ever turns it off.
     */
    this._resumeOwner = true;
    /** @type {string[]} The registry ids of the root folders a desktop shell's other windows have open. */
    this._foldersOpenElsewhere = [];
    this._recents = createRecents();
    /**
     * Fired when a document's assistant history changes, so the embedder can mark that document's session dirty.
     * The document is passed rather than assumed active, because a turn can settle after the user switches tabs.
     * @type {?(doc: Object) => void}
     */
    this.onAssistantHistoryEdited = null;
    /** @type {?ReturnType<typeof createPrintControls>} */
    this._print = null;
    /** @type {?ReturnType<typeof createOpenControls>} */
    this._open = null;
    const openFileDialog = /** @type {Window & {electronAPI?: {openFileDialog?: () => void}}} */ (window).electronAPI?.openFileDialog;
    /** @type {?(() => void)} */
    this._openPicker = typeof openFileDialog === 'function' ? () => openFileDialog() : null;
    /** @type {?ReturnType<typeof createAppMenu>} */
    this._appMenu = null;
    /** @type {?ReturnType<typeof createTabStrip>} */
    this._tabStrip = null;
    /** @type {?HTMLDivElement} */
    this._tabStripElem = null;

    /** @type {?ReturnType<typeof createThumbnailPanel>} */
    this._thumbnailPanel = showSidebar
      ? createThumbnailPanel(this.scribe, {
        onSelect: (n) => this.scribe.displayPage(n, true, false),
        // Browse-mode double-tap: navigate, then close the room that covers the viewer.
        // The await matters: the close morph must anchor its collapse on the new active page, which displayPage updates asynchronously.
        onPageOpen: async (n) => { await this.scribe.displayPage(n, true, false); this._closePagesRoom(); },
        onExtract: (pageIndices) => this.newDocumentFromPages(pageIndices),
        onInsertFromFile: (index) => this._pickFilesToInsert(index),
        onPasteRefused: (reason) => this._showToast(reason),
        // The panel's width (or hiding it) changed, so re-inset the document into the area beside it.
        onResize: (_width, phase) => {
          if (!this.scribe.scrollContainer) return;
          if (phase === 'start') { this._beginSidebarResize(); return; }
          if (phase === 'end') { this._endSidebarResize(); return; }
          this._relayout();
        },
        onScrolled: (top, viewportH, own) => this._tierRailMoved(this.scribe.doc, top, viewportH, own),
        onGridChange: (cols) => this._tierGridOpened(this.scribe.doc, cols),
      })
      : null;
    /**
     * Which of the left sidebar's three mutually-exclusive views is open, or null when it is closed.
     * @type {'thumbnails'|'bookmarks'|'comments'|null}
     */
    this._activeSidebar = null;
    /**
     * The view the rail reopens on when a document arrives in the empty viewer.
     * @type {'thumbnails'|'bookmarks'|'comments'|null}
     */
    this._sidebarWhenLoaded = showSidebar ? 'thumbnails' : null;
    // The empty viewer has no pages to list, so the rail starts closed rather than drawing its edge across the drop zone.
    if (this._thumbnailPanel) this._thumbnailPanel.setVisible(false);
    /** @type {?{raf: number}} In-flight sidebar open/close/switch transition (its live rAF handle), or null. */
    this._sidebarAnim = null;
    /** @type {?{min: number, max: number}} Rail width bounds cached for the duration of a bookmarks/comments-view resize drag. */
    this._sidebarResizeBounds = null;
    /** True while a panel resize drag (any sidebar view, or the Automate panel) is in flight, so `_relayout` skips the scrollbar refresh per move. */
    this._sidebarDragActive = false;
    /**
     * The last view that was open, which the sidebar toggle reopens.
     * @type {'thumbnails'|'bookmarks'|'comments'}
     */
    this._lastSidebarView = 'thumbnails';
    /** @type {?HTMLSpanElement} The toolbar's sidebar toggle, or null without a toolbar or sidebar. */
    this._sidebarToggleElem = null;
    /** @type {?HTMLDivElement} The sidebar's view-switch strip, pinned above the open view. */
    this._sidebarTabsElem = null;
    /** @type {Object<string, HTMLSpanElement>} The strip's tabs by view key. */
    this._sidebarTabElems = {};
    /** @type {?ReturnType<typeof import('../js/controls/automatePanel.js').createAutomatePanel>} The Automate panel (right dock), or null until its module loads. */
    this._automatePanel = null;
    /**
     * Whether the automation content is on: the catalog and composer, their toolbar opener, the "Automate" app-menu row, and the selection-menu hand-offs.
     * The right panel itself ships with every editor, since the mode workspaces live in it.
     */
    this._automateEnabled = edit && automate;
    /** @type {?import('../js/assistant/assistant.js').AssistantAdapter} The injected or key-constructed LLM connection. */
    this._assistantAdapter = assistantAdapter;
    /** True when the adapter came from the host, so forgetting a stored key never discards it. */
    this._assistantAdapterInjected = !!assistantAdapter;
    /** @type {?Promise<void>} Resolves once the panel exists, so the app-menu row works during the module's load. */
    this._automateReady = null;

    /** @type {?ReturnType<typeof createBookmarksPanel>} */
    this._bookmarksPanel = showSidebar
      ? createBookmarksPanel(this.scribe, {
        // The whole destination, not just the page: goToOutlineDest honors a within-page position when one exists.
        onNavigate: (dest) => this.scribe.goToOutlineDest(dest),
        // Resizing from the bookmarks view drives the shared sidebar width (see `_resizeSidebar`).
        onResize: (w, phase) => this._resizeSidebar(w, phase),
        onRenameFocus: (focused) => { if (this._phoneUi) this._sheetComposeLift(focused); },
        // The Move session swaps the sheet header for a "Moving bookmarks" bar with Done.
        onMoveSession: (active) => { if (this._sheetElem) this._sheetElem.classList.toggle('scribe-sheet-moving', active); },
      })
      : null;

    /** @type {?ReturnType<typeof createCommentsPanel>} */
    this._commentsPanel = (showSidebar && comments)
      ? createCommentsPanel(this.scribe, {
        onNavigate: (dest) => this.scribe.goToOutlineDest(dest),
        onResize: (w, phase) => this._resizeSidebar(w, phase),
        onComposeFocus: (focused) => this._sheetComposeLift(focused),
      })
      : null;

    if (showToolbar) {
      // The shared CSS sizes `.cr-icon`/`.cr-icon-button` from this var, scoped to this instance's root.
      this.pdfViewerElem.style.setProperty('--scribe-icon-size', `${toolbarIconSize}px`);

      const {
        toolbarElem, toolbarElemStart, center, toolbarElemEnd,
      } = makeToolbarShell(ROOT_CLASS, this.toolbarHeight, toolbarIconSize);

      const toolbarButtons = document.createElement('div');
      toolbarButtons.className = 'col-md order-2 my-auto';
      // Wrapped buttons would spill out of the fixed-height bar and over the document, so this cluster never breaks to a second line.
      // Horizontal overflow is handled in `_syncModeOverflow` instead.
      toolbarButtons.style.whiteSpace = 'nowrap';
      // As an inline line box, the strut's font metrics would push these middle-aligned controls fractions of a pixel off the bar's center line.
      toolbarButtons.style.display = 'flex';
      toolbarButtons.style.alignItems = 'center';

      // The page, zoom and rotate controls act on whichever group is active.
      const barViewer = this._barViewer();
      const pageNav = createPageNav(barViewer);
      const zoom = createZoomControls(barViewer);
      const rotate = createRotateControls(barViewer);
      const print = createPrintControls(this.scribe);
      this._print = print;
      const open = createOpenControls(this.scribe, (files) => this.openFiles(files), this._openPicker);
      this._open = open;

      // The hidden Open and Print controls stay in the DOM so their file input, Ctrl/Cmd+O and +P shortcuts, and busy state keep working.
      const appMenu = createAppMenu(ROOT_CLASS);
      this._appMenu = appMenu;
      open.openControls.style.display = 'none';
      print.printControls.style.display = 'none';
      appMenu.menuWrap.append(open.openControls, print.printControls);
      /**
       * The app's command handlers by id, shared between the in-window app menu and a desktop shell's native menus.
       * The document commands refuse while a surface covers the document, since a shell's menu state lags a surface change by a message.
       * @type {Object<string, () => (void | Promise<void>)>}
       */
      this._menuCommands = {
        open: () => open.openElem.click(),
        print: () => { if (!this._frontSurface()) print.printElem.click(); },
        'rotate-left': () => { const v = this._activeViewer(); if (!this._frontSurface()) v.rotatePage(v.state.cp.n, -90); },
        'rotate-right': () => { const v = this._activeViewer(); if (!this._frontSurface()) v.rotatePage(v.state.cp.n, 90); },
        'zoom-in': () => { const v = this._activeViewer(); if (!this._frontSurface() && v.doc?.pageMetrics?.length > 0) v.zoom(1.1, v.getViewportCenter()); },
        'zoom-out': () => { const v = this._activeViewer(); if (!this._frontSurface() && v.doc?.pageMetrics?.length > 0) v.zoom(0.9, v.getViewportCenter()); },
        'zoom-reset': () => this._setFit(null),
        'fit-width': () => this._setFit('fill-width'),
        'fit-page': () => this._setFit('whole-page'),
        undo: () => { if (this._fieldOwnsUndo()) document.execCommand('undo'); else if (!this._frontSurface()) this._doUndo(false); },
        redo: () => { if (this._fieldOwnsUndo()) document.execCommand('redo'); else if (!this._frontSurface()) this._doUndo(true); },
        find: () => {
          const front = this._frontSurface();
          if (front) front.focusSearch(); else this._searchBar?.openSearch();
        },
        'find-next': () => { if (!this._frontSurface()) this._searchBar?.stepMatch(false); },
        'find-prev': () => { if (!this._frontSurface()) this._searchBar?.stepMatch(true); },
        'open-folder': () => this._library?.openFolder?.(),
        'close-folder': () => this._library?.closeFolder?.(),
        'pause-indexing': () => this._library?.toggleIndexingPause?.(),
        'recognize-all': () => this._library?.runRecognitionRow?.(),
        'recognize-auto': () => this._library?.toggleAutoRecognize?.(),
        'library-storage': () => this._library?.openStorage?.(),
        'clear-recent': () => this._recents.clear(),
      };
      appMenu.addAction('Open file…', OPEN_SVG, this._menuCommands.open, shortcutLabel('O'));
      this._recentsSubmenu = appMenu.addSubmenu('Open recent', RECENT_SVG);
      this._recents.onChange(() => {
        /** @type {Array<'sep' | {label: string, onClick: () => void, onRemove?: () => void}>} */
        const rows = this._recents.list().map((e) => ({ label: e.label, onClick: e.open, onRemove: e.remove }));
        if (rows.length) rows.push('sep', { label: 'Clear list', onClick: () => this._recents.clear() });
        this._recentsSubmenu.setItems(rows);
        this._notifyMenuState();
      });
      this._printMenuRow = appMenu.addAction('Print…', PRINT_SVG, this._menuCommands.print, shortcutLabel('P'));
      this._menuCommands.inspect = () => this._enterInspectFromMenu();
      this._inspectMenuRow = appMenu.addAction('Inspect Document', ICON_INSPECT, this._menuCommands.inspect);
      this._menuCommands.compare = () => { if (!this._frontSurface()) this._compareTool?.toolbarElem.click(); };
      this._compareMenuRow = appMenu.addAction('Compare Versions', ICON_COMPARE, this._menuCommands.compare);
      // Touch-only rows re-homing the controls the touch layouts drop from the bar.
      this._rotateRows = [
        appMenu.addAction('Rotate left', ICON_ROTATE_LEFT, this._menuCommands['rotate-left']),
        appMenu.addAction('Rotate right', ICON_ROTATE_RIGHT, this._menuCommands['rotate-right']),
      ];
      for (const row of this._rotateRows) row.classList.add('scribe-touch-row');
      if (DEBUG_MENU) {
        import('../js/controls/debugMenu.js')
          .then(({ installDebugMenu }) => installDebugMenu(appMenu, this.scribe, (files) => this.openFiles(files), this))
          .catch((err) => console.error('Failed to load the debug menu:', err));
      }
      // Style the otherwise-empty start zone as a left-aligned flex row, with an 8px inset mirroring the end zone's, so the menu button sits at the left edge.
      toolbarElemStart.style.display = 'flex';
      toolbarElemStart.style.alignItems = 'center';
      toolbarElemStart.style.paddingLeft = '8px';
      toolbarElemStart.appendChild(appMenu.menuWrap);

      if (this._thumbnailPanel) {
        const startSeparator = makeSeparator();
        // Marker class lets the shells' hidden-menu mode hide the separator by CSS.
        startSeparator.classList.add('scribe-menu-sep');
        toolbarElemStart.appendChild(startSeparator);
        // The panels' own toggle elements never mount, but their `style.display` still says whether a view is offered.
        // That drives the strip's tabs and the phone sheet's buttons.
        const toggle = makeIconButton('Show sidebar', barIcon('sidebar'));
        // The marker class sits the toggle out of the library home's swapped bar alongside the other document controls.
        toggle.classList.add('scribe-sidebar-toggle');
        toggle.addEventListener('click', () => {
          if (toggle.classList.contains('disabled')) return;
          const g = this._rightGroup;
          if (this._activeGroup === 1 && g) {
            const s = g.side;
            const last = groupPanelFor(s, s.last);
            this._requestGroupSidebar(s.active || ((last && last.toggleElem.style.display !== 'none') ? s.last : 'thumbnails'));
            return;
          }
          if (this._activeSidebar) {
            this._requestSidebar(this._activeSidebar);
            return;
          }
          const last = this._panelFor(this._lastSidebarView);
          this._requestSidebar((last && last.toggleElem.style.display !== 'none') ? this._lastSidebarView : 'thumbnails');
        });
        this._sidebarToggleElem = toggle;
        toolbarElemStart.appendChild(toggle);

        const built = buildSidebarTabs((key) => this._panelFor(key), (key) => { if (key !== this._activeSidebar) this._requestSidebar(key); });
        this._sidebarTabElems = built.tabElems;
        this._sidebarTabsElem = built.tabs;
        this.pdfViewerElem.appendChild(built.tabs);
      }

      if (this._editEnabled) {
        const undoBtn = makeIconButton('Undo', barIcon('undo'));
        undoBtn.dataset.tipKey = shortcutLabel('Z');
        undoBtn.classList.add('disabled');
        undoBtn.addEventListener('click', () => { if (!undoBtn.classList.contains('disabled')) this._doUndo(false); });
        const redoBtn = makeIconButton('Redo', barIcon('redo'));
        redoBtn.dataset.tipKey = IS_MAC ? shortcutLabel('Z', { shift: true }) : shortcutLabel('Y');
        redoBtn.classList.add('disabled');
        redoBtn.addEventListener('click', () => { if (!redoBtn.classList.contains('disabled')) this._doUndo(true); });
        this._undoBtnElem = undoBtn;
        this._redoBtnElem = redoBtn;
        toolbarElemStart.append(undoBtn, redoBtn);
      }

      toolbarButtons.appendChild(pageNav.prevElem);
      toolbarButtons.appendChild(pageNav.nextElem);
      toolbarButtons.appendChild(pageNav.pageInputGroup);
      // On touch, zoom lives in the pinch and double-tap gestures and rotate is rare enough for the app menu, so both clusters and their separators leave the bar.
      const sepBeforeRotate = makeSeparator();
      sepBeforeRotate.classList.add('scribe-touch-hide');
      rotate.rotateControls.classList.add('scribe-touch-hide');
      const sepBeforeZoom = makeSeparator();
      sepBeforeZoom.classList.add('scribe-touch-hide');
      zoom.zoomControls.classList.add('scribe-touch-hide');
      toolbarButtons.appendChild(sepBeforeRotate);
      toolbarButtons.appendChild(rotate.rotateControls);
      toolbarButtons.appendChild(sepBeforeZoom);
      toolbarButtons.appendChild(zoom.zoomControls);
      // Hidden only by the phone layout, which forces single-page view.
      // Tablets keep it, since no gesture covers a layout switch the way pinch covers zoom.
      const twoPageBtn = makeIconButton('Two page view', barIcon('book'));
      twoPageBtn.classList.add('scribe-phone-hide');
      twoPageBtn.addEventListener('click', () => this._togglePageLayout());
      toolbarButtons.appendChild(twoPageBtn);
      this._twoPageBtn = twoPageBtn;
      this._rotateControls = rotate.rotateControls;
      this._sepBeforeRotate = sepBeforeRotate;
      if (this._highlightTool) {
        toolbarButtons.appendChild(makeSeparator());
        toolbarButtons.appendChild(this._highlightTool.toolbarElem);
      }
      this._toolbarButtonsElem = toolbarButtons;

      // Find / search controls (right-aligned).
      this._searchBar = createSearchBar(this.scribe, () => this._promptRecognize());
      // The find bar floats (absolute) under the toolbar, so it must hang off `toolbarElem` (the positioned ancestor) rather than the right-zone flex row.
      // Otherwise showing it would reflow the other controls.
      toolbarElem.appendChild(this._searchBar.findGroupElem);
      toolbarElemEnd.appendChild(this._searchBar.searchElem);

      center.appendChild(toolbarButtons);
      this.pdfViewerElem.appendChild(toolbarElem);
      // A centered cluster can land on a fractional pixel, which blurs every glyph in it.
      if (typeof ResizeObserver !== 'undefined') {
        this._clusterObserver = new ResizeObserver(() => {
          toolbarButtons.style.left = '';
          const x = toolbarButtons.getBoundingClientRect().left - toolbarElem.getBoundingClientRect().left;
          const frac = x - Math.round(x);
          toolbarButtons.style.position = 'relative';
          toolbarButtons.style.left = Math.abs(frac) > 0.01 ? `${-frac}px` : '';
        });
        this._clusterObserver.observe(toolbarButtons);
        this._clusterObserver.observe(toolbarElem);
      }

      // Tab strip sits in normal flow directly below the toolbar (so the canvas flows beneath it).
      // It starts hidden and only takes layout space once a second document is opened.
      const tabStrip = createTabStrip(this._stripConfig(0));
      this._tabStrip = tabStrip;
      this._tabStripElem = tabStrip.tabStripElem;
      this._tabStripElem.style.height = `${TAB_STRIP_HEIGHT}px`;
      this._tabStripElem.style.display = 'none';
      this.pdfViewerElem.appendChild(this._tabStripElem);

      this.toolbarElem = toolbarElem;
      this.toolbarElemStart = toolbarElemStart;
      this.toolbarElemEnd = toolbarElemEnd;
      this.pageNumElem = pageNav.pageNumElem;
      this.pageCountElem = pageNav.pageCountElem;
      // A two-page range is not a typeable value, so focus swaps in the plain cursor page and blur restores the range.
      this.pageNumElem.addEventListener('focus', () => {
        if (this.doc) this.pageNumElem.value = (this.doc.pageMetrics.length === 0 ? 0 : this.scribe.state.cp.n + 1).toString();
        this.pageNumElem.select();
      });
      this.pageNumElem.addEventListener('blur', () => this._syncPageNumDisplay());
      this.prevElem = pageNav.prevElem;
      this.nextElem = pageNav.nextElem;
      // Retained because the phone dock borrows the group (`_setPhoneUi`) and must return it beside `nextElem`.
      this._pageInputGroup = pageNav.pageInputGroup;
      this.pageNumElem.addEventListener('input', () => this._syncDockPageNumWidth());
    }

    this.viewerContainer = document.createElement('div');
    this.viewerContainer.style.position = 'relative';
    this.viewerContainer.style.overflow = 'hidden';

    const viewer = document.createElement('div');
    viewer.style.position = 'relative';
    viewer.style.overflow = 'hidden';

    this.viewerContainer.appendChild(viewer);
    this.pdfViewerElem.appendChild(this.viewerContainer);

    if (showDropZone) {
      const { dropZone, openFileInputElem } = createDropZone({
        width: initWidth - 6,
        height: initHeight - this.toolbarHeight,
        top: this.toolbarHeight,
        onFiles: (files) => this.openFiles(files),
        openPicker: this._openPicker,
      });
      this.pdfViewerElem.appendChild(dropZone);
      this.dropZone = dropZone;
      this.openFileInputElem = openFileInputElem;
    }

    /**
     * Placeholder shown in the page area when the open document has no pages.
     * @type {?HTMLDivElement}
     */
    this._emptyDocZone = null;
    /** Whether the document-gated controls were last set for a document with no pages. */
    this._gatedNoPages = false;

    if (this._thumbnailPanel) {
      const panel = this._thumbnailPanel.panelElem;
      panel.style.top = `${this.toolbarHeight}px`;
      panel.style.height = `${initHeight - this.toolbarHeight}px`;
      this.pdfViewerElem.appendChild(panel);
    }

    if (this._bookmarksPanel) {
      const bpanel = this._bookmarksPanel.panelElem;
      bpanel.style.top = `${this.toolbarHeight}px`;
      bpanel.style.height = `${initHeight - this.toolbarHeight}px`;
      this.pdfViewerElem.appendChild(bpanel);
    }

    if (this._commentsPanel) {
      const cpanel = this._commentsPanel.panelElem;
      cpanel.style.top = `${this.toolbarHeight}px`;
      cpanel.style.height = `${initHeight - this.toolbarHeight}px`;
      this.pdfViewerElem.appendChild(cpanel);
    }

    // Phone layout: the component's own size decides, so a narrow embed in a wide window behaves like a phone.
    // The coarse-pointer height test keeps landscape phones in the phone layout: one-handed reach is about the device, not the orientation.
    this._setPhoneUi(initWidth <= 480 || (this._coarsePointer && initHeight <= 480));
    // _setPhoneUi above early-returns when the layout does not change, so a desktop boot applies the empty-state dimming here.
    this._syncDocGatedControls();
    this._syncMenuCap();

    /** @type {FitMode} The fit both viewers run until Fit Width or Fit Page replaces it. */
    this._fitMode = fit;
    this._installFit(this.scribe);

    this.scribe.init(this.viewerContainer, initWidth, initHeight - this._topBarsHeight() - this._bottomBarsHeight());

    /** @type {?(() => void)} */
    this._updateScrollbars = null;
    if (this.showScrollbars) {
      const bars = createScrollbars(this.scribe, this.viewerContainer);
      this._updateScrollbars = bars.updateScrollbars;
      this._vScrollTrack = bars.vTrack;
      this._vScrollThumb = bars.vThumb;
      this._hScrollTrack = bars.hTrack;
      this._hScrollThumb = bars.hThumb;
    }

    // Document-level listeners, retained so `destroy()` can remove them.
    /** @type {Array<() => void>} */
    this._teardownCallbacks = [];
    /** @type {Array<{tool: {installBehaviors: (viewer?: ScribeViewer) => (() => void)}, teardown: () => void}>} */
    this._toolBindings = [];
    this._teardownCallbacks.push(() => { for (const b of this._toolBindings) b.teardown(); });

    // A resolution query matches one density only, so each change subscribes to a query for the new one.
    if (window.matchMedia) {
      /** @type {?MediaQueryList} */
      let densityQuery = null;
      const onDensityChange = () => {
        for (const sv of [this.scribe, this._rightGroup?.viewer]) {
          if (!sv?.scrollContainer || !sv.doc?.pageMetrics?.length) continue;
          // Both page-position snapping and the auto-fit raster cap depend on devicePixelRatio.
          sv._updateContentSize();
          this._refitAuto(sv);
          sv._scheduleReraster();
        }
        watchDensity();
      };
      const watchDensity = () => {
        densityQuery?.removeEventListener('change', onDensityChange);
        densityQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        densityQuery.addEventListener('change', onDensityChange);
      };
      watchDensity();
      this._teardownCallbacks.push(() => densityQuery?.removeEventListener('change', onDensityChange));
    }

    // The app menu's outside-click listener is document-level, so retire it on destroy.
    if (this._appMenu) this._teardownCallbacks.push(() => this._appMenu.destroy());

    this._teardownCallbacks.push(installTooltips(this.pdfViewerElem));

    // The on-screen keyboard shrinks the visual viewport but not the layout viewport, so bottom-anchored bars (the phone find bar) would sit underneath it.
    // --scribe-kb-inset publishes the keyboard's overlap with this component's bottom edge; the phone CSS lifts the find bar by it.
    if (window.visualViewport) {
      const vv = window.visualViewport;
      const updateKbInset = () => {
        const kbTop = vv.offsetTop + vv.height;
        const inset = Math.max(0, Math.round(this.pdfViewerElem.getBoundingClientRect().bottom - kbTop));
        const changed = inset !== this._kbInset;
        this._kbInset = inset;
        this.pdfViewerElem.style.setProperty('--scribe-kb-inset', `${inset}px`);
        // The keyboard rises after the editor takes focus, so an open line edit re-insets and re-scrolls here.
        if (changed && this._phoneLineEditing) {
          this._relayout();
          this._phoneEditEnsureVisible();
        }
      };
      vv.addEventListener('resize', updateKbInset);
      vv.addEventListener('scroll', updateKbInset);
      this._teardownCallbacks.push(() => {
        vv.removeEventListener('resize', updateKbInset);
        vv.removeEventListener('scroll', updateKbInset);
      });
    }

    // Selection-driven highlighting + comment marks (needs `scribe.elem`, so wired after init).
    if (this._highlightTool) this._bindTool(this._highlightTool, { follows: true });

    // Backup mouseup listener on the document to clear selection state if mouseup happens outside the scroll container.
    const selectionResetMouseupHandler = () => {
      if (this.scribe.selecting) {
        this.scribe.selecting = false;
        if (this.scribe.selectingRectangle) this.scribe.selectingRectangle.style.display = 'none';
      }
    };
    document.addEventListener('mouseup', selectionResetMouseupHandler);
    this._teardownCallbacks.push(() => document.removeEventListener('mouseup', selectionResetMouseupHandler));

    // Ctrl/Cmd+F opens the find bar (scoped by keyboardScope).
    if (this._searchBar) {
      this._teardownCallbacks.push(this._searchBar.installFindShortcut());
    }

    const onGroupKey = (/** @type {KeyboardEvent} */ e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.defaultPrevented || this._phoneUi || !this._tabStrip) return;
      if (!appClaimsKeystroke(this.scribe, e)) return;
      if (e.key === '\\') {
        e.preventDefault();
        // With nothing open the library fills the window, and a group under it would be out of sight.
        if (this._frontSurface()) return;
        if (this._rightGroup) this._setActiveGroup(1);
        else this._openGroup();
      } else if (e.key === '1' || (e.key === '2' && this._rightGroup)) {
        e.preventDefault();
        this._setActiveGroup(e.key === '2' ? 1 : 0);
      }
    };
    document.addEventListener('keydown', onGroupKey);
    this._teardownCallbacks.push(() => document.removeEventListener('keydown', onGroupKey));

    // Fallback undo/redo shortcut when focus is on the thumbnail rail, its pill, or another viewer control outside the document.
    // The runtime, Edit Text, and Edit Graphics listeners run first and call preventDefault(), so this listener does not undo a second time.
    const onUndoKey = (/** @type {KeyboardEvent} */ e) => {
      const key = typeof e.key === 'string' ? e.key.toLowerCase() : '';
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey || (key !== 'z' && key !== 'y')) return;
      if (!appClaimsKeystroke(this.scribe, e)) return;
      const t = e.target;
      if (t instanceof Node && this._libraryInstances.some((inst) => inst.containsNode?.(t))) return;
      if (this._fieldOwnsUndo() || this._frontSurface()) return;
      const sv = this._activeViewer();
      const history = sv.doc?.docHistory;
      if (!(sv.opt.enablePageEditing || (history && (history.canUndo || history.canRedo)))) return;
      e.preventDefault();
      this._doUndo(key === 'y' || e.shiftKey);
    };
    document.addEventListener('keydown', onUndoKey);
    this._teardownCallbacks.push(() => document.removeEventListener('keydown', onUndoKey));

    // Fallback zoom shortcuts when focus is on a viewer control outside the document area, which the runtime listener ignores.
    // The runtime listener runs first and calls preventDefault() when it handles a key, so this does not zoom a second time.
    const onZoomKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const zoomIn = ['+', '=', '×'].includes(e.key);
      if (!zoomIn && !['-', '_', '–', '0'].includes(e.key)) return;
      // The input of an open Edit Text line sits under <body>, so a line opened from code can hold the focus before anything makes this viewer active.
      const fromEditLine = this.scribe.opt.keyboardScope !== 'off' && !!this.scribe._editTextLineEditor?.ownsInput(e.target);
      if (!fromEditLine && !appClaimsKeystroke(this.scribe, e)) return;
      const sv = fromEditLine ? this.scribe : this._activeViewer();
      if (this._frontSurface() || !(sv.doc?.pageMetrics?.length > 0)) return;
      e.preventDefault();
      if (e.key === '0') this._setFit(null, sv);
      else sv.zoom(zoomIn ? 1.1 : 0.9, sv.getViewportCenter());
    };
    document.addEventListener('keydown', onZoomKey);
    this._teardownCallbacks.push(() => document.removeEventListener('keydown', onZoomKey));

    // Ctrl/Cmd+P prints (scoped by keyboardScope), replacing the browser's print-the-page default.
    if (this._print) {
      this._teardownCallbacks.push(this._print.installPrintShortcut());
    }

    // Control-click is the Mac's right-click.
    // It also arrives as a button-0 press, which every primary-button handler would take for a left click.
    if (IS_MAC) {
      /** @param {PointerEvent | MouseEvent} event */
      const swallowControlPress = (event) => { if (event.button === 0 && event.ctrlKey) event.stopPropagation(); };
      this.pdfViewerElem.addEventListener('pointerdown', swallowControlPress, true);
      this.pdfViewerElem.addEventListener('mousedown', swallowControlPress, true);
      this._teardownCallbacks.push(() => {
        this.pdfViewerElem.removeEventListener('pointerdown', swallowControlPress, true);
        this.pdfViewerElem.removeEventListener('mousedown', swallowControlPress, true);
      });
    }

    // Ctrl/Cmd+O opens the file picker (scoped by keyboardScope), replacing the browser's open default.
    if (this._open) {
      this._teardownCallbacks.push(this._open.installOpenShortcut());
    }

    const onStorage = (/** @type {StorageEvent} */ e) => {
      if (e.key === THEME_STORAGE_KEY && this._themeSetting) {
        this._themeSetting = this._readThemeSetting();
        this._applyTheme();
      } else if (e.key === PAGE_LAYOUT_STORAGE_KEY) {
        this._pageLayoutSetting = this._readPageLayoutSetting();
        this._applyPageLayoutPref();
      }
    };
    window.addEventListener('storage', onStorage);
    this._teardownCallbacks.push(() => window.removeEventListener('storage', onStorage));

    if (showDropZone) {
      // `types` includes 'Files' only for external file drags, so this ignores internal text-selection drags.
      // (`dataTransfer.files` is empty until `drop`, so we must check `types` instead.)
      /** @param {DragEvent} event */
      const isFileDrag = (event) => !!(event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files'));
      // A file dragged over the (visible, editable) thumbnail rail drops into the document at the hovered gap rather than opening a new tab.
      /** @param {number} clientX @param {number} clientY @returns {boolean} */
      const overThumbnailRail = (clientX, clientY) => {
        if (this._activeSidebar !== 'thumbnails' || !this._thumbnailPanel || !this.scribe.opt.enablePageEditing) return false;
        // A surface in front covers the rail, and a drop on that surface must not reach the document behind it.
        if (this._frontSurface()) return false;
        const r = this._thumbnailPanel.panelElem.getBoundingClientRect();
        return r.width > 0 && clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom;
      };
      /**
       * What a file dropped at the event's point would do, and the target that shows it.
       * The drop handler acts on the same answer, so a drop always does what its target said.
       * The empty-state drop zone highlights itself and takes its drop with a listener of its own.
       * @param {DragEvent} event
       * @returns {{kind: 'dropZone', target: null} | {kind: 'rail', target: null}
       *   | {kind: 'library', inst: import('../library/libraryView.js').LibraryInstance, target: {kind: 'body', rect: DOMRect, text: string, icon: string}}
       *   | {kind: 'open', target: {kind: 'split'|'body', group: 0|1, rect: {left: number, top: number, width: number, height: number}, text?: string}}}
       */
      const fileDropAt = (event) => {
        if (event.target instanceof Node && (this.dropZone?.contains(event.target) || this._emptyDocZone?.contains(event.target))) return { kind: 'dropZone', target: null };
        for (const inst of this._libraryInstances) {
          const copy = inst.fileDropTarget(event);
          if (copy) {
            return {
              kind: 'library',
              inst,
              target: {
                kind: 'body', rect: copy.rect, text: copy.text, icon: barIcon('folder'),
              },
            };
          }
        }
        if (overThumbnailRail(event.clientX, event.clientY)) return { kind: 'rail', target: null };
        const root = this.pdfViewerElem.getBoundingClientRect();
        const top = this._topBarsHeight();
        // A surface in front covers the lane and gives way to the opened file, so the whole document area stands for the lane.
        const shownLane = this._frontSurface() ? null : this._laneBox;
        const lane = shownLane ?? {
          left: 0, top, width: root.width, height: root.height - top,
        };
        const laneRect = {
          left: root.left + lane.left, top: root.top + lane.top, width: lane.width, height: lane.height,
        };
        const at = this._dropTargetAt(event.clientX, event.clientY, null, 'card');
        if (!at) {
          return {
            kind: 'open',
            target: {
              kind: 'body', group: 0, rect: laneRect, text: !shownLane || this._tabs.length === 0 ? 'Drop to open' : undefined,
            },
          };
        }
        // A dropped file opens after its group's last tab, so over a strip it shows the group and not a place among the tabs.
        if (at.kind === 'strip') {
          return { kind: 'open', target: { kind: 'body', group: at.group, rect: at.group === 1 && this._rightGroup ? this._rightGroup.body.getBoundingClientRect() : laneRect } };
        }
        return { kind: 'open', target: { kind: at.kind, group: at.group, rect: at.rect } };
      };
      /** @type {?EventTarget} */
      let dragOverElem = null;
      /** @param {boolean} [fade] */
      const endFileDrag = (fade = false) => {
        dragOverElem = null;
        this._hideDropTarget(fade);
        if (this._thumbnailPanel) this._thumbnailPanel.dropIndicator.hide();
      };
      /** @param {DragEvent} event */
      const showFileDrop = (event) => {
        dragOverElem = event.target;
        const { kind, target } = fileDropAt(event);
        if (this._thumbnailPanel) {
          if (kind === 'rail') this._thumbnailPanel.dropIndicator.show(event.clientX, event.clientY);
          else this._thumbnailPanel.dropIndicator.hide();
        }
        this._showDropTarget(target, '', event.clientX, event.clientY, 'card');
      };
      /** @param {DragEvent} event */
      const onDragEnter = (event) => {
        if (isFileDrag(event)) showFileDrop(event);
      };
      /** @param {DragEvent} event */
      const onDragOver = (event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault(); // allow the drop (otherwise the browser navigates to the dropped file)
        // The place a drop would land can change with no element boundary crossed, as between the lane's two halves, so the target is resolved on every dragover.
        showFileDrop(event);
      };
      // A drag enters the next element before it leaves the last, so a leave from the element it is still over means it has left the app.
      /** @param {DragEvent} event */
      const onDragLeave = (event) => {
        if (isFileDrag(event) && event.target === dragOverElem) endFileDrag();
      };
      // A drop fires no matching `dragleave`, so the visuals clean up on the drop itself, in the capture phase.
      // A descendant that claims the drop with stopPropagation would otherwise leave its target lit.
      // Running before the bubble handler is safe because gapAt reads grid geometry, not the indicator visuals.
      /** @param {DragEvent} event */
      const onDropCapture = (event) => {
        if (isFileDrag(event)) endFileDrag(true);
      };
      // The targets are `pointer-events:none`, so the drop lands on the element under them and bubbles to this root listener.
      /** @param {DragEvent} event */
      const onDrop = async (event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        const drop = fileDropAt(event);
        if (drop.kind === 'dropZone') return;
        if (drop.kind === 'library') {
          await drop.inst.takeFileDrop(event);
          return;
        }
        const gap = drop.kind === 'rail' && this._thumbnailPanel ? this._thumbnailPanel.dropIndicator.gapAt(event.clientX, event.clientY) : -1;
        const files = await filesFromDropEvent(event);
        if (files.length === 0) return;
        if (drop.kind === 'rail') {
          await this.insertPagesFromFiles(files, gap);
          return;
        }
        const { group } = drop.target;
        const rest = await this._library?.openDroppedFromFolder?.(files, { group, move: true }) ?? files;
        if (rest.length) await this.openFiles(rest, { group });
      };
      // No press can happen during a drag, so one arriving with a target still lit means the drag ended with no leave or drop reaching the app.
      const onPressAfterDrag = () => {
        if (dragOverElem) endFileDrag();
      };
      // Listen on the viewer's own root, never `window`/`document`, so the embedded component adds no global side effects.
      this.pdfViewerElem.addEventListener('dragenter', onDragEnter);
      this.pdfViewerElem.addEventListener('dragover', onDragOver);
      this.pdfViewerElem.addEventListener('dragleave', onDragLeave);
      this.pdfViewerElem.addEventListener('drop', onDropCapture, true);
      this.pdfViewerElem.addEventListener('drop', onDrop);
      this.pdfViewerElem.addEventListener('pointerdown', onPressAfterDrag, true);
      this._teardownCallbacks.push(() => {
        this.pdfViewerElem.removeEventListener('dragenter', onDragEnter);
        this.pdfViewerElem.removeEventListener('dragover', onDragOver);
        this.pdfViewerElem.removeEventListener('dragleave', onDragLeave);
        this.pdfViewerElem.removeEventListener('drop', onDropCapture, true);
        this.pdfViewerElem.removeEventListener('drop', onDrop);
        this.pdfViewerElem.removeEventListener('pointerdown', onPressAfterDrag, true);
      });
    }

    const origCallback = this.scribe.displayPageCallback;
    this.scribe.displayPageCallback = () => {
      if (origCallback) origCallback();
      this._tierPageMoved(this.scribe.doc, this.scribe.state.cp.n);
      // Every op that changes the page count (paste, insert, delete, move, undo/redo) ends in displayPage, so the count refreshes here.
      this._syncPageBox();
      if ((!!this.doc && this.doc.pageMetrics.length === 0 && !this._frontSurface()) !== this._gatedNoPages) this._syncDocGatedControls();
      this._syncDockPageNumWidth();
      if (this._updateScrollbars) this._updateScrollbars();
      if (this._thumbnailPanel) this._thumbnailPanel.setActive(this.scribe.state.cp.n);
      if (this._bookmarksPanel) this._bookmarksPanel.setActive();
      if (this._commentsPanel) this._commentsPanel.setActive(this.scribe.state.cp.n);
      if (this._companionStrip) this._companionStrip.setActive(this.scribe.state.cp.n);
      if (this.scribe.onTablesPageChanged) this.scribe.onTablesPageChanged(this.scribe.state.cp.n);
    };

    // The thumbnail panel must fully rebuild after an undo/redo, or stale rows send a later click or delete to the wrong page.
    // Undo/redo only: for ops the panel itself initiates it updates in place, and a rebuild mid-gesture would tear the reorder's DOM out from under the drop animation.
    const origEditCallback = this.scribe.onEditCallback;
    this.scribe.onEditCallback = () => {
      if (origEditCallback) origEditCallback();
      if (this._thumbnailPanel) {
        const len = this.scribe.doc ? this.scribe.doc.pageMetrics.length : 1;
        // The edit invalidated the page indices a pending cut captured, so cancel it.
        this._thumbnailPanel.cancelCut();
        this._thumbnailPanel.rebuild(Math.max(0, Math.min(this.scribe.state.cp.n, len - 1)));
      }
      // An undo or redo changes recorded characters without passing through the Inspect Document view.
      (this._phoneUi ? this._inspectSheetHandle : this._automatePanel?.inspectWorkspace?.())?.docEdited?.();
      this._syncUndoState();
    };
    // Word edits committed by blur or teardown have no following key or pointer release, so sync the undo controls and proofreading count here.
    this.scribe.onWordTextChange = () => this._syncUndoState();

    // Every page-structure or rotation edit must refresh the passive mirrors that render pages by index, or the thumbnail bar and the bookmarks/comments panels keep showing the pre-edit pages.
    this.scribe.onPageEditCallback = (kind) => {
      this._refitAuto(this.scribe);
      // Rotation can originate outside the rail (the page context menu, the touch menu rows), and its thumbs would keep the old aspect.
      // A structural edit's refresh would restyle rows mid-slide, and the rail already updates itself in place for those.
      if (kind === 'rotate' && this._thumbnailPanel) this._thumbnailPanel.refit();
      if (this._bookmarksPanel) this._bookmarksPanel.rebuild();
      if (this._commentsPanel) this._commentsPanel.rebuild();
      if (this._companionStrip) this._companionStrip.rebuild(this.scribe.state.cp.n);
      // Edits change the counts the sheet and room headers show.
      if (this._sheetOpen) this._syncSheetHeader();
      if (this._roomOpen) this._syncRoomHeader();
      // A page op can land with no pointer release or key after it, from a click handler or the API, so the undo controls and the Save button re-read the history here.
      this._syncUndoState();
      // A bookmark edit can change the top-level bookmark count, so refresh the Split action.
      if (this._editEnabled) this._updateSplitButton();
    };

    // The viewer's right-click "Add bookmark" routes here.
    if (this._bookmarksPanel) {
      this.scribe._addBookmark = (pageIndex) => {
        if (this._phoneUi) {
          this._openSheet();
          this._showSheetView('bookmarks');
        } else if (this._activeSidebar !== 'bookmarks') this._requestSidebar('bookmarks');
        this._bookmarksPanel.addAtPage(pageIndex);
      };
    }

    // The phone's undo pair lives in the verb bar, which exists only inside a mode, so a browse-time delete keeps the toast as its one way back.
    this.scribe._onDestructiveAction = (message, undo) => {
      if (this._phoneUi) {
        this._showToast(message, { actionLabel: 'Undo', onAction: undo });
        return;
      }
      this._pulseUndoButton();
    };

    // The history stacks have no change event, so the undo controls re-read them after every pointer release and key.
    const onHistorySettle = () => queueMicrotask(() => this._syncUndoState());
    window.addEventListener('pointerup', onHistorySettle);
    window.addEventListener('keyup', onHistorySettle);
    this._teardownCallbacks.push(() => {
      window.removeEventListener('pointerup', onHistorySettle);
      window.removeEventListener('keyup', onHistorySettle);
    });

    this.scribe._modeSelectionChanged = () => this._syncPhoneVerbBar();
    this.scribe._modeStatus = (text) => { if (this._dockModeParts) this._dockModeParts.status.textContent = text; };
    this.scribe._editTextEditorOpenChanged = (open) => {
      this._onPhoneLineEditorOpen(open);
      this._syncUndoState();
    };
    this.scribe._editTextPendingChanged = () => this._syncUndoState();
    this.scribe._editTextCommitLanded = () => this._renderTabs();

    // First viewer wins, so embedded pane viewers never steal the app-level error handler.
    if (!ScribePDFViewer._coreErrorsWired) {
      ScribePDFViewer._coreErrorsWired = true;
      let lastCoreToast = '';
      let lastCoreToastAt = 0;
      scribe.opt.errorHandler = (err) => {
        console.error(err);
        const message = typeof err === 'string' ? err : String((err && /** @type {any} */ (err).message) || 'Something went wrong in the document engine.');
        // A broken document can fail once per page, so identical messages collapse into one toast.
        if (message === lastCoreToast && Date.now() - lastCoreToastAt < 10000) return;
        lastCoreToast = message;
        lastCoreToastAt = Date.now();
        this._showToast(message);
      };
    }

    // The comment card's "show in comments panel" verb routes here.
    if (this._commentsPanel) {
      this.scribe._revealCommentInPanel = /** @param {import('../js/viewerWordObjects.js').UiOcrWord | AnnotationText} target */ (target) => {
        if (this._phoneUi) {
          this._openSheet();
          this._showSheetView('comments');
        } else if (this._activeSidebar !== 'comments') this._requestSidebar('comments');
        this._commentsPanel.reveal(target);
      };
      // A quiet rebuild after a comment/note is edited elsewhere (mini toolbar, note card), so an open panel reflects it at once.
      this.scribe._rebuildCommentsPanel = () => this._commentsPanel.rebuild();
    }

    container.appendChild(this.pdfViewerElem);

    if (autoResize && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        const w = container.clientWidth;
        const h = container.clientHeight;
        if (w > 0 && h > 0) this.resize(w, h);
      });
      this.resizeObserver.observe(container);
    }

    // Apply the initial document inset for the visible panel.
    if (this._thumbnailPanel) this._relayout();

    // Escape exits the active tool mode, once every closer surface (find bar, editors, menus, selections) has passed on the press.
    // Each of those consumers marks a used Escape with preventDefault, so an unconsumed press is the mode's to take.
    /** @param {KeyboardEvent} e */
    const onEscape = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const t = e.target;
      if (t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (!modeClaimsKeystroke(this.scribe, e)) return;
      if (this._modes.current()) {
        e.preventDefault();
        this._modes.leave().catch(() => {});
      } else if (this._highlightTool?.isArmed() || this._redactTool?.isArmed()) {
        e.preventDefault();
        // Disarmed directly, because a click on either button first applies the tool to a standing selection.
        this._disarmMarkers();
      }
    };
    this._teardownCallbacks.push(() => document.removeEventListener('keydown', onEscape));

    // Built last: the editing UI extends hooks (app menu, toolbar end zone, find bar, scroll container) that must already exist.
    if (edit) {
      ScribePDFViewer._addEditorStyles();
      this._initTheme();
      if (showToolbar) this._buildEditToolbar();

      /** @type {?ReturnType<typeof createRedactTool>} */
      this._redactTool = null;
      if (redact) {
        // Apply-at-export is the one non-obvious rule, so say it once, at the first mark.
        let redactCueShown = false;
        const onMark = () => {
          if (redactCueShown) return;
          redactCueShown = true;
          this._showToast('Marked for redaction — the content is removed when you export.');
        };
        this._redactTool = createRedactTool(this.scribe, this.pdfViewerElem, { onMark });
        this.scribe._onRedactMark = onMark;
        this._bindTool(this._redactTool, { follows: true });
      }

      // The right panel hosts the mode workspaces, so every editor gets it and only the automation content mounts behind the flag.
      // Dynamically imported so read-only viewers never fetch its code or styles.
      if (this._editEnabled) {
        this._automateReady = import('../js/controls/automatePanel.js')
          .then(({ createAutomatePanel }) => {
            if (this._destroyed) return;
            this._automatePanel = createAutomatePanel(this, ROOT_CLASS, {
              onLayoutChange: () => this._relayout(),
              onResize: (w, phase) => this._resizeAutomate(w, phase),
              assistantTrace: DEBUG_MENU,
              automations: this._automateEnabled,
            });
            // The context menu reads the panel off the viewer, like the other editor-installed hooks.
            this.scribe._automatePanel = this._automatePanel;
            this.pdfViewerElem.appendChild(this._automatePanel.panelElem);
            if (this.toolbarElemStart && this._automateEnabled) {
              const automateSep = makeSeparator();
              // Marker class so the library home's swapped bar hides the separator along with the opener.
              automateSep.classList.add('scribe-automate-sep');
              this.toolbarElemStart.appendChild(automateSep);
              this.toolbarElemStart.appendChild(this._automatePanel.toggleElem);
            }
            // The bar's centered cluster is measured against the start zone, which just grew.
            this._syncModeOverflow();
            this._teardownCallbacks.push(() => this._automatePanel?.destroy());
          })
          .catch((err) => console.error('Failed to load the Automate panel.', err));
      }

      // The exclusive tool modes live in a compact drop-down, composed by `_syncModeTrackValue`.
      // The active mode shows in the bar, or View while none is on, and the other modes list one per row beneath it.
      if (this.toolbarElemEnd && this._searchBar) {
        const wrap = document.createElement('span');
        wrap.className = 'scribe-mode-track-wrap';
        const track = document.createElement('span');
        track.className = 'scribe-mode-track-el';
        const row1 = document.createElement('span');
        row1.className = 'scribe-mode-track-row1';
        const more = document.createElement('div');
        more.className = 'scribe-mode-track-more';
        const chev = makeIconButton('Show more tools', TRACK_MENU_SVG);
        chev.classList.add('scribe-mode-track-chev');
        chev.addEventListener('click', () => this._setModeTrackOpen(!this._modeTrackOpen));
        row1.appendChild(chev);
        track.append(row1, more);
        wrap.appendChild(track);
        this._modeTrackWrap = wrap;
        this._modeTrackEl = track;
        this._modeTrackRow1 = row1;
        this._modeTrackMore = more;
        this._modeTrackChev = chev;
        const view = makeIconButton('View', TRACK_VIEW_SVG);
        view.classList.add('cr-labeled-button');
        const viewLabel = document.createElement('span');
        viewLabel.className = 'cr-btn-label';
        viewLabel.textContent = 'View';
        view.appendChild(viewLabel);
        // In the list, View is the exit pick.
        // In the bar it is the resting value, and the capture handler below owns its clicks.
        view.addEventListener('click', () => {
          if (!more.contains(view)) return;
          this._setModeTrackOpen(false);
          this._modes.leave().catch(() => {});
        });
        this._modeTrackViewBtn = view;
        // A user click anywhere on the bar control (the value or the chevron) toggles the list instead of triggering the value button's own action.
        // Only trusted events are taken, so the app's own programmatic clicks (mode exits, exclusivity, Escape) still reach the buttons.
        const onValueClick = /** @param {MouseEvent} e */ (e) => {
          if (!e.isTrusted || chev.classList.contains('disabled') || !row1.contains(/** @type {Node} */ (e.target))) return;
          e.stopPropagation();
          e.preventDefault();
          this._setModeTrackOpen(!this._modeTrackOpen);
        };
        wrap.addEventListener('click', onValueClick, true);
        const onDocClick = /** @param {MouseEvent} e */ (e) => {
          if (!this._modeTrackOpen || wrap.contains(/** @type {Node} */ (e.target))) return;
          this._setModeTrackOpen(false);
        };
        document.addEventListener('click', onDocClick);
        this._teardownCallbacks.push(() => document.removeEventListener('click', onDocClick));
        // The capture phase consumes the press before the global mode-exit Escape, so closing the list never also exits the active mode.
        const onKey = (e) => {
          if (e.key !== 'Escape' || e.defaultPrevented || !this._modeTrackOpen) return;
          e.preventDefault();
          this._setModeTrackOpen(false);
        };
        document.addEventListener('keydown', onKey, true);
        this._teardownCallbacks.push(() => document.removeEventListener('keydown', onKey, true));
        // A phone-layout boot has already re-homed the search control into the dock, so only anchor on it while it is still in the end zone.
        const searchAnchor = this._searchBar.searchElem.parentElement === this.toolbarElemEnd ? this._searchBar.searchElem : null;
        this.toolbarElemEnd.insertBefore(wrap, searchAnchor);
        this.toolbarElemEnd.insertBefore(makeSeparator(), searchAnchor);
      }

      /** @type {?ReturnType<typeof createEditTextTool>} */
      this._editTextTool = null;
      if (editText) {
        this._editTextTool = createEditTextTool(this.scribe);
        if (this._modeTrackRow1) this._modeTrackRow1.insertBefore(this._editTextTool.toolbarElem, this._modeTrackChev);
        this._bindTool(this._editTextTool);
      }

      /** @type {?ReturnType<typeof createGraphicsEditTool>} */
      this._graphicsEditTool = null;
      if (editText) {
        this._graphicsEditTool = createGraphicsEditTool(this.scribe);
        if (this._modeTrackRow1) this._modeTrackRow1.insertBefore(this._graphicsEditTool.toolbarElem, this._modeTrackChev);
        this._bindTool(this._graphicsEditTool);
      }

      this._fillSignTool = createFillSignTool(this);
      if (this._modeTrackRow1) this._modeTrackRow1.insertBefore(this._fillSignTool.toolbarElem, this._modeTrackChev);
      this._teardownCallbacks.push(this._fillSignTool.installBehaviors());

      /** @type {?ReturnType<typeof createEditPagesTool>} */
      this._editPagesTool = null;
      if (this._modeTrackRow1 && this._thumbnailPanel) {
        this._editPagesTool = createEditPagesTool(this);
        this._modeTrackRow1.insertBefore(this._editPagesTool.toolbarElem, this._modeTrackChev);
      }

      /** @type {?ReturnType<typeof createRecognizeTextTool>} */
      this._recognizeTool = null;
      if (this._modeTrackRow1 && recognition) {
        this._recognizeTool = createRecognizeTextTool();
        this._modeTrackRow1.insertBefore(this._recognizeTool.toolbarElem, this._modeTrackChev);
      }

      // Listed right after Recognize Text, since the mode checks recognized text; beside Edit Text it read as native-text editing.
      /** @type {?ReturnType<typeof createProofreadTextTool>} */
      this._proofreadTool = null;
      /** Whether Proofread Text's "Zoom to each word" switch is on. */
      this._proofFollow = false;
      /** @type {?HTMLSpanElement} */
      this._proofFollowElem = null;
      /** @type {?HTMLButtonElement[]} The Scan + text, Text only and Side by side buttons, in that order. */
      this._proofSegBtns = null;
      /** @type {?HTMLSpanElement} Container for Proofread Text's view-switch buttons. */
      this._proofSegElem = null;
      /** The widest count reading pinned so far. */
      this._proofreadCountWidest = '';
      if (this._modeTrackRow1) {
        this._proofreadTool = createProofreadTextTool(this);
        this._modeTrackRow1.insertBefore(this._proofreadTool.toolbarElem, this._modeTrackChev);
      }

      /** @type {?ReturnType<typeof createExtractTablesTool>} */
      this._extractTablesTool = null;
      // The mode's workspace lives in the right panel, which every editor has.
      if (this._modeTrackRow1) {
        this._extractTablesTool = createExtractTablesTool(this);
        this._modeTrackRow1.insertBefore(this._extractTablesTool.toolbarElem, this._modeTrackChev);
      }

      /** @type {?ReturnType<typeof createInspectDocumentTool>} */
      this._inspectTool = null;
      // Its workspace lives in the right panel, or the bottom sheet on the phone.
      if (this._modeTrackRow1) {
        this._inspectTool = createInspectDocumentTool(this);
        this._modeTrackRow1.insertBefore(this._inspectTool.toolbarElem, this._modeTrackChev);
      }
      if (this._inspectMenuRow && !this._inspectTool) this._inspectMenuRow.style.display = 'none';

      /** @type {?ReturnType<typeof createCompareVersionsTool>} */
      this._compareTool = null;
      if (this._modeTrackRow1) {
        this._compareTool = createCompareVersionsTool(this);
        this._modeTrackRow1.insertBefore(this._compareTool.toolbarElem, this._modeTrackChev);
      }
      if (this._compareMenuRow && !this._compareTool) this._compareMenuRow.style.display = 'none';
      this._compareMenuRow?.classList.add('scribe-phone-hide');

      /** @type {?ReturnType<typeof createExportTool>} */
      this._exportTool = null;
      if (this._modeTrackRow1) {
        this._exportTool = createExportTool(this);
        this._modeTrackRow1.insertBefore(this._exportTool.toolbarElem, this._modeTrackChev);
      }

      if (this._editTextTool) this._editTextTool.toolbarElem.dataset.modeHelp = 'Edit visible PDF text. Use \'Proofread Text\' to edit invisible text layer.';
      if (this._proofreadTool) this._proofreadTool.toolbarElem.dataset.modeHelp = 'View and edit invisible text layer. Use \'Edit Text\' to edit visible PDF text.';

      // Registered in the order the Mode control lists them.
      if (this._editTextTool) {
        this._modes.register('editText', {
          tool: this._editTextTool, kind: 'edit', waits: true, saves: true,
        });
      }
      if (this._graphicsEditTool) {
        this._modes.register('graphicsEdit', {
          tool: this._graphicsEditTool, kind: 'edit', waits: true, saves: true,
        });
      }
      this._modes.register('fillSign', { tool: this._fillSignTool, kind: 'edit' });
      if (this._editPagesTool) {
        this._modes.register('editPages', {
          tool: this._editPagesTool, kind: 'edit', saves: true, emptyOk: true,
        });
      }
      if (this._recognizeTool) this._modes.register('recognize', { tool: this._recognizeTool, kind: 'stay' });
      if (this._proofreadTool) this._modes.register('proofread', { tool: this._proofreadTool, kind: 'stay', waits: true });
      if (this._extractTablesTool) this._modes.register('extractTables', { tool: this._extractTablesTool, kind: 'stay' });
      if (this._inspectTool) this._modes.register('inspect', { tool: this._inspectTool, kind: 'stay' });
      if (this._compareTool) {
        this._modes.register('compare', {
          tool: this._compareTool, kind: 'stay', waits: true, waitDocs: () => this._compareDocs(),
        });
      }
      if (this._exportTool) this._modes.register('export', { tool: this._exportTool, kind: 'stay' });

      // Registered here, after the tools' own Escape listeners, which take the press first.
      document.addEventListener('keydown', onEscape);

      this.scribe.onSignatureFieldClick = (n, row) => signIntoField(this, n, row);
      // The boot-time sync ran before these tools existed, so apply the empty-viewer gating to them now.
      this._syncDocGatedControls();
      this._syncModeOverflow();
      // A phone boot builds the dock before these tools exist, so the mode controls join it here.
      if (this._phoneUi && this._dockElem) {
        this._buildPhoneModeUi();
        if (this._dockEditBtn) this._dockElem.insertBefore(this._dockEditBtn, this._sheetPanelsBtn || null);
        this._syncDocGatedControls();
      }
    } else {
      // A read-only viewer has no modes, so the listener serves its highlighter alone.
      document.addEventListener('keydown', onEscape);
    }
    if (beforeUnload && edit) {
      const onBeforeUnload = (/** @type {BeforeUnloadEvent} */ e) => {
        if (!this._modes.dirtyTabs().some((t) => beforeUnload === true || beforeUnload(t.doc))) return;
        e.preventDefault();
        e.returnValue = '';
      };
      window.addEventListener('beforeunload', onBeforeUnload);
      this._teardownCallbacks.push(() => window.removeEventListener('beforeunload', onBeforeUnload));
    }

    // The library is Chromium-only (File System Access API) and dynamically imported so disabled or unsupported viewers never fetch its code or styles.
    if (library && typeof window !== 'undefined' && 'showDirectoryPicker' in window) {
      const settings = typeof library === 'object' && library.settings && typeof library.settings === 'object' ? library.settings : null;
      import('../library/libraryView.js')
        .then(({ installLibrary }) => {
          if (this._destroyed) return;
          this._library = installLibrary(this, { settings });
          this._notifyMenuState();
        })
        .catch((err) => console.error('Failed to load the document library.', err));
    }
  }

  /** Currently displayed page index (0-based). */
  get currentPage() {
    return this.scribe.state.cp.n;
  }

  /** Number of pages in the currently loaded document, or 0 if none is loaded. */
  get pageCount() {
    return this.doc?.inputData?.pageCount ?? 0;
  }

  /** The find-bar container element (hidden until search is opened), or undefined when there is no toolbar. */
  get findGroupElem() {
    return this._searchBar?.findGroupElem;
  }

  /** The find-bar text input element, or undefined when there is no toolbar. */
  get searchInputElem() {
    return this._searchBar?.searchInputElem;
  }

  /** The find-bar "current/total" counter element, or undefined when there is no toolbar. */
  get searchCounterElem() {
    return this._searchBar?.searchCounterElem;
  }

  /** Reposition and show/hide the overlay scrollbars for the current scroll position (no-op if disabled). */
  updateScrollbars() {
    if (this._updateScrollbars) this._updateScrollbars();
  }

  /**
   * Navigate to a page by 0-based index.
   * @param {number} n
   */
  async goToPage(n) {
    await this.scribe.displayPage(n, true, false);
  }

  /**
   * Navigate to a citation.
   * @param {string} text - A citation such as "34", "34:14" or "¶ 12", or an empty string to clear the previous citation's highlight.
   * @param {object} [options]
   * @param {boolean} [options.highlight=true] - Light the cited lines.
   * @returns {Promise<ReturnType<import('../../js/containers/scribeDoc.js').ScribeDoc['resolveCitation']>>}
   */
  goToCitation(text, options) {
    return goToCitationImpl(this.scribe, text, options);
  }

  /**
   * Set the canvas to an absolute zoom level. A scale of `1` means 1 PDF point = 1 CSS pixel.
   * @param {number} scale
   */
  zoomTo(scale) {
    if (!this.scribe.scrollContainer) return;
    const current = this.scribe.zoomLevel || 1;
    this.scribe.zoom(scale / current, this.scribe.getViewportCenter());
  }

  /**
   * Attach an existing `ScribeDoc` to the viewer for display.
   * The viewer does **not** take ownership. The document remains the caller's to terminate.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @param {number} [initialPage=0]
   * @param {object} [options]
   * @param {boolean} [options.terminatePrevious] - Force-terminate (`true`) or force-retain (`false`) the outgoing document,
   *   overriding the default (terminate only a document the viewer created).
   * @returns {Promise<?import('../../js/containers/scribeDoc.js').ScribeDoc>} The displaced document, or `null` if there was none.
   */
  async attachDocument(doc, initialPage = 0, { terminatePrevious } = {}) {
    return this._setDoc(doc, initialPage, false, terminatePrevious);
  }

  /**
   * Display name of the focused document tab.
   * Falls back to the lane's active tab when the right group is empty or shows a side view.
   * @returns {?string}
   */
  _shownName() {
    const g = this._rightGroup;
    if (this._activeGroup === 1 && g?.active && !g.active.view) return g.active.name;
    if (this._activeTab >= 0) return this._tabs[this._activeTab]?.name ?? null;
    return null;
  }

  /**
   * Import a document into the viewer.
   * The viewer creates and **owns** the resulting document, so it is terminated automatically on the next import, on `detachDoc`, or on `destroy`.
   * Raw byte inputs (`ArrayBuffer`, `Uint8Array`, non-File `Blob`) are treated as PDFs.
   * @param {File | Blob | ArrayBuffer | Uint8Array | string} file - A filesystem path string is Node only.
   * @param {number} [initialPage=0]
   * @param {object} [options]
   * @param {boolean} [options.terminatePrevious] - Force-terminate (`true`) or force-retain (`false`) the outgoing document, overriding the default (terminate only a document the viewer created).
   * @returns {Promise<?import('../../js/containers/scribeDoc.js').ScribeDoc>} The displaced document, or `null` if there was none.
   */
  async importFile(file, initialPage = 0, { terminatePrevious } = {}) {
    // The trailing `await doc.textReady` keeps a resolved promise meaning fully loaded, since `deferText` lets the UI paint before extraction finishes.
    let startText = () => {};
    const textStart = new Promise((resolve) => { startText = resolve; });
    const doc = await openDocumentFromFile(file, { deferText: true, textStart, pdfWorkerN: 1 });
    let displaced;
    try {
      displaced = await this._setDoc(doc, initialPage, true, terminatePrevious);
    } finally {
      // The first screen has asked for its pages, so extraction may start behind it; a failed attach must not leave it waiting forever.
      startText();
    }
    await doc.textReady;
    return displaced;
  }

  /**
   * Replace the displayed document with a new version of its bytes, keeping the page and zoom.
   * @param {File | Blob | ArrayBuffer | Uint8Array} file
   * @returns {Promise<boolean>} Whether the document was replaced.
   * @throws {Error} Named `PdfPasswordError` when the new version needs a password.
   */
  async replaceActiveDoc(file) {
    const prev = this.doc;
    if (!prev) return false;
    const page = this.scribe.state.cp.n;
    const zoom = this.scribe.zoomLevel;
    let startText = () => {};
    const textStart = new Promise((resolve) => { startText = resolve; });
    let doc = null;
    try {
      doc = await openDocumentFromFile(file, { deferText: true, textStart, pdfWorkerN: 1 });
      if (!doc || doc.inputData.pageCount === 0) throw new Error('no pages');
    } catch (err) {
      console.error('Failed to reload the document:', err);
      if (doc) await doc.close().catch(() => {});
      if (err instanceof Error && err.name === 'PdfPasswordError') throw err;
      return false;
    }
    // A tab's document is the tab's to close, as in `_closeTab`.
    // A document opened with `importFile` is the viewer's, which `_setDoc` closes.
    const tab = this._activeTab >= 0 ? this._tabs[this._activeTab] : null;
    if (tab) {
      tab.doc = doc;
      this._modes.rebase(tab);
    }
    try {
      await this._setDoc(doc, Math.min(page, doc.inputData.pageCount - 1), !tab, tab ? false : undefined);
    } finally {
      // The first screen has asked for its pages, so extraction may start behind it.
      startText();
    }
    if (tab) prev.close().catch(() => {});
    this.zoomTo(zoom);
    await doc.textReady;
    return true;
  }

  /**
   * Open a provisional document from `seed` as a tab.
   * Resolves once the initial page displays, or once the tab is created when `activate` is `false`.
   * @param {ProvisionalSeed} seed
   * @param {{activate?: boolean, group?: 0|1, preview?: boolean, program?: boolean, openAddress?: string, [field: string]: any}} [opts] - Extra fields are copied onto the tab.
   * @returns {Promise<Object>} The created tab.
   */
  async openProvisional(seed, {
    activate = true, group = 0, preview = false, program = false, openAddress = null, ...fields
  } = {}) {
    const doc = this._hookProvisional(seed);
    return this._openDocAsTab(doc, seed.name || 'Document', {
      ...fields, lastPage: seed.initialPage ?? 0, activate, group, preview, program, openAddress,
    });
  }

  /**
   * Replace `tab`'s document in place with `seed`, keeping its strip position, page, and zoom.
   * @param {{doc: import('../../js/containers/scribeDoc.js').ScribeDoc, lastPage: number}} tab
   * @param {ProvisionalSeed} seed
   */
  async _replaceTabDoc(tab, seed) {
    const prev = tab.doc;
    const shown = this._viewerShowing(prev);
    if (shown) this._recordTabView(tab, shown);
    const doc = this._hookProvisional(seed);
    const page = Math.min(seed.initialPage ?? tab.lastPage ?? 0, Math.max(0, doc.inputData.pageCount - 1));
    tab.doc = doc;
    tab.lastPage = page;
    this._modes.rebase(tab);
    const g = this._rightGroup;
    if (this.doc === prev) {
      await this._setDoc(doc, page, false, false, { keepSurface: true, view: this._tabViewAt(tab, page) });
    } else if (g && g.viewer.doc === prev) {
      g.active = null;
      await this._activateGroupTab(tab);
    } else {
      this._renderTabs();
    }
    prev.close().catch(() => {});
    this._applyTabResourcePolicy();
  }

  /**
   * Wire a provisional seed's preview and search hooks onto its document.
   * @param {ProvisionalSeed} seed
   * @returns {import('../../js/containers/scribeDoc.js').ScribeDoc}
   */
  _hookProvisional(seed) {
    const { doc } = seed;
    // Fonts back the word-object layer (search marks, carets).
    // The call is memoized process-wide, so it is not awaited here.
    scribe.init({ font: true }).catch(() => {});

    const hooks = /** @type {typeof doc & ProvisionalDocHooks} */ (doc);
    if (seed.find) hooks.findMatches = seed.find;
    if (seed.rendered) hooks.rasterRendered = seed.rendered;
    hooks._textArriving = !!doc._textReadySettle;
    // Attach before `_openDocAsTab` so `_textArriving` clears before the viewer's `textReady` listeners run.
    doc.textReady.then(() => { hooks._textArriving = false; });
    // The image cache closes the bitmaps it is served, so stored rasters are kept as blobs.
    /** @type {Map<number, Promise<?Blob>>} */
    const blobs = new Map();
    const seedRaster = seed.raster;
    if (seedRaster) {
      // A stored raster is kept by the place its page had in the document when the document was opened.
      const openedPages = doc.pageMetrics.slice();
      hooks.storedRaster = async (/** @type {number} */ n) => {
        if (doc.pageMetrics[n] !== openedPages[n]) return null;
        let p = blobs.get(n);
        if (!p) {
          p = Promise.resolve(seedRaster(n)).then(async (r) => {
            if (!r) return null;
            if (r instanceof Blob) return r;
            if (typeof ImageBitmap !== 'undefined' && r instanceof ImageBitmap) {
              const canvas = new OffscreenCanvas(r.width, r.height);
              /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d')).drawImage(r, 0, 0);
              r.close();
              return canvas.convertToBlob({ type: 'image/png' });
            }
            return (await fetch(/** @type {string} */ (r))).blob();
          }).catch(() => null);
          blobs.set(n, p);
          // A page with no stored raster is asked again next time, in case one has been stored since.
          const asked = p;
          asked.then((blob) => { if (!blob && blobs.get(n) === asked) blobs.delete(n); });
        }
        const blob = await p;
        return blob ? createImageBitmap(blob).catch(() => null) : null;
      };
    }
    seed.failed?.then((err) => {
      console.error('The document could not be loaded:', err);
      hooks._loadFailed = true;
      this._showToast(`Couldn't load “${seed.name || 'this document'}” — the preview stays available.`);
      this._modes.laneTextSettled(doc);
    });
    return doc;
  }

  /**
   * Wire `doc` into the viewer and display `initialPage`, deciding the outgoing document's fate.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @param {number} initialPage
   * @param {boolean} owns - Whether the viewer created `doc`.
   * @param {boolean | undefined} terminatePrevious - Explicit override of the outgoing-doc terminate.
   * @param {{preview?: boolean, keepSurface?: boolean, view?: ?TabView}} [options] - `preview` marks the document as a document library preview.
   *   `keepSurface` keeps the document library view open in front of the tab's document.
   *   `view` overrides the automatic fit with a saved zoom and scroll position.
   * @returns {Promise<?import('../../js/containers/scribeDoc.js').ScribeDoc>} The displaced document.
   */
  async _setDoc(doc, initialPage, owns, terminatePrevious, { keepSurface = false, view = null } = {}) {
    const prev = this.doc;
    const displaced = prev && prev !== doc ? prev : null;
    const terminatePrev = terminatePrevious ?? this._ownsDoc;

    // Before the swap, so a content-editing mode commits into the document its edits were typed in.
    if (prev !== doc) this._modes.laneDocChanging();
    if (prev !== doc && this._activeGroup !== 1) this._disarmMarkers();
    this.doc = doc;
    this._ownsDoc = owns;
    this.scribe.doc = doc;
    this.resetSearch();
    for (const inst of this._libraryInstances) inst.docOpened({ keepSurface });

    for (let i = 0; i < doc.inputData.pageCount; i++) {
      if (!doc.annotations.pages[i]) doc.annotations.pages[i] = [];
    }

    if (this._activeGroup !== 1 || !this._rightGroup) {
      if (this.pageCountElem) this.pageCountElem.textContent = doc.inputData.pageCount.toString();
      if (this.pageNumElem) this.pageNumElem.value = (initialPage + 1).toString();
    }
    if (this._companionStrip) {
      this._companionStrip.rebuild(initialPage);
      this._companionStrip.setVisible(this._phoneUi);
      this._companionStrip.setTucked(this._stripTucked, false);
      // Showing the strip changes the document's bottom inset.
      if (this._phoneUi && this.scribe.scrollContainer) this._relayout();
    }
    if (this._bookmarksPanel && this._thumbnailPanel) {
      this._bookmarksPanel.rebuild();
      // Hide the toggle for a document with no bookmarks unless editing (where the user can add them).
      const hasOutline = !!(doc.outline && doc.outline.length);
      this._bookmarksPanel.toggleElem.style.display = (hasOutline || this.scribe.opt.enablePageEditing) ? '' : 'none';
      // A load is not a user toggle: if the new document hides the bookmarks toggle while bookmarks is the open view,
      // fall back to thumbnails immediately (no slide) so the sidebar never shows a view whose toggle is gone.
      if (this._activeSidebar === 'bookmarks' && this._bookmarksPanel.toggleElem.style.display === 'none') {
        this._activeSidebar = 'thumbnails';
        const tEl = this._thumbnailPanel.panelElem;
        tEl.style.transition = 'none';
        this._thumbnailPanel.setVisible(true);
        this._thumbnailPanel.toggleElem.classList.add('active');
        this._bookmarksPanel.setVisible(false);
        this._bookmarksPanel.toggleElem.classList.remove('active');
        requestAnimationFrame(() => { tEl.style.transition = ''; });
      }
    }

    if (this._commentsPanel && this._thumbnailPanel) {
      this._commentsPanel.rebuild();
      // Hide the toggle for a document with no comments unless editing (where the user can add them).
      const hasComments = ((doc.annotations && doc.annotations.pages) || []).some((p) => (p || []).some((a) => a.comment || a.type === 'text'));
      this._commentsPanel.toggleElem.style.display = (hasComments || this.scribe.opt.enablePageEditing) ? '' : 'none';
      // As with bookmarks: if a load hides the comments toggle while comments is the open view, fall back to thumbnails.
      if (this._activeSidebar === 'comments' && this._commentsPanel.toggleElem.style.display === 'none') {
        this._activeSidebar = 'thumbnails';
        const tEl = this._thumbnailPanel.panelElem;
        tEl.style.transition = 'none';
        this._thumbnailPanel.setVisible(true);
        this._thumbnailPanel.toggleElem.classList.add('active');
        this._commentsPanel.setVisible(false);
        this._commentsPanel.toggleElem.classList.remove('active');
        requestAnimationFrame(() => { tEl.style.transition = ''; });
      }
    }
    // The panel toggles above also decide the phone sheet's tabs.
    this._syncDockPanelsBtn();
    this._syncDocGatedControls();
    // Deferred text extraction can add the first visible native words after load.
    const loadedDoc = this.doc;
    loadedDoc?.textReady?.then(async () => {
      // Documents owned by a document library are estimated during indexing.
      const tab = this._tabs.find((t) => t.doc === loadedDoc);
      if (tab?.libraryOwner == null && !loadedDoc._textMissing) await this._estimateLayer(loadedDoc);
      if (this.doc !== loadedDoc) return;
      this._syncDocGatedControls();
      this._syncModeBanner();
    }).catch(() => {});

    // A load is not a user toggle, so the reopened rail lands instantly rather than sliding in.
    if (!prev && !this._phoneUi && this._sidebarWhenLoaded && !this._activeSidebar) {
      const wanted = this._panelFor(this._sidebarWhenLoaded);
      this.showSidebarNow(wanted && wanted.toggleElem.style.display !== 'none' ? this._sidebarWhenLoaded : 'thumbnails');
    }
    // Loads can change the sidebar's open view and which views a document offers, so the sidebar toggle and strip resync here.
    this._syncSidebarControls();

    // Off the critical path: the displaced document's workers die asynchronously while the new page renders.
    // Safe because each document's workers and fonts are namespaced by a unique docId.
    if (terminatePrev && displaced) displaced.close().catch(() => {});

    // Before the first display, so it renders the warm window.
    this._tierFront(doc, initialPage);
    this.scribe.runSetInitial = true;
    // displayPage consumes _restoreView before its first await, so clearing it immediately prevents a later document load from reading it.
    this.scribe._restoreView = view;
    const firstDisplay = this.scribe.displayPage(initialPage, initialPage > 0 && view?.pageY == null);
    this.scribe._restoreView = null;
    // Rebuilt after the display call but before awaiting it, so the thumbnails of the pages on screen are cut from the renders it staged.
    if (this._thumbnailPanel) this._thumbnailPanel.rebuild(initialPage);
    try {
      await firstDisplay;
    } catch (err) {
      // A failed first paint must not abort the switch, since the side view and the modes below still have to follow the new document.
      console.error('The first display of the document failed:', err);
    }

    await this._syncSideViewDoc(doc);
    this._modes.laneDocChanged();

    // Registered once per import, since a document can be attached many times before its deferred text lands.
    if (doc._textReadySettle && !this._textLandingWatched.has(doc.textReady)) {
      this._textLandingWatched.add(doc.textReady);
      doc.textReady.then(() => {
        if (!(/** @type {typeof doc & ProvisionalDocHooks} */ (doc)).findMatches) syncDocRuns(doc).catch(() => {});
        if (this.doc !== doc) return;
        this.scribe.displayPage(this.scribe.state.cp.n, false, true);
        this._modes.laneTextSettled(doc);
        // The desktop shell's menu state reads the document, so it refreshes once extraction lands.
        this._notifyMenuState();
        if (this._commentsPanel && this._thumbnailPanel) {
          this._commentsPanel.rebuild();
          const hasCommentsNow = ((doc.annotations && doc.annotations.pages) || []).some((p) => (p || []).some((a) => a.comment || a.type === 'text'));
          // Extraction can only reveal comments, never remove them, so no sidebar fallback is needed here.
          this._commentsPanel.toggleElem.style.display = (hasCommentsNow || this.scribe.opt.enablePageEditing) ? '' : 'none';
          this._syncDockPanelsBtn();
          this._syncSidebarControls();
        }
      });
    }

    if (this.dropZone) this.dropZone.style.display = 'none';
    this._hidePaneMessage();

    if (this._editEnabled) this._updateSplitButton();

    return displaced;
  }

  /**
   * Stop displaying the current document and return the viewer to its empty state (drop zone shown), without destroying the viewer.
   * Terminates the detached document only if the viewer owns it (created it via `importFile`) or `terminate` forces the choice.
   * @param {object} [options]
   * @param {boolean} [options.terminate] - Force-terminate (`true`) or force-retain (`false`) the detached document,
   *   overriding the default (terminate only a document the viewer created).
   * @param {boolean} [options.keepSidebar] - Leave the sidebar and the view it reopens with untouched, for a library clearing its preview.
   * @returns {?import('../../js/containers/scribeDoc.js').ScribeDoc} The detached document (for the caller to cache or terminate),
   *   or `null` if no document was attached.
   */
  detachDoc({ terminate, keepSidebar = false } = {}) {
    const prev = this.doc;
    if (!prev) return null;
    const terminatePrev = terminate ?? this._ownsDoc;

    // Before the viewer lets go, so a content-editing mode commits into the document its edits were typed in.
    this._modes.laneDocChanging();
    if (this._sideView) this._closeSideView();
    this.scribe.doc = new scribe.ScribeDoc(); // empty doc -> setter fires clear(): view cleared
    this.doc = null;
    this._ownsDoc = false;
    this.resetSearch();

    if (this.pageCountElem) this.pageCountElem.textContent = '';
    if (this.pageNumElem) this.pageNumElem.value = '';
    this._syncDockPageNumWidth();
    if (this.dropZone) this.dropZone.style.display = '';
    if (this._thumbnailPanel) this._thumbnailPanel.rebuild();
    if (this._bookmarksPanel) this._bookmarksPanel.rebuild();
    if (this._commentsPanel) this._commentsPanel.rebuild();
    if (this._companionStrip) {
      this._companionStrip.rebuild();
      this._companionStrip.setVisible(false);
      // Hiding the strip changes the document's bottom inset.
      if (this._phoneUi && this.scribe.scrollContainer) this._relayout();
    }
    if (!this._phoneUi && !keepSidebar) {
      this._sidebarWhenLoaded = this._activeSidebar;
      const open = this._panelFor(this._activeSidebar);
      this._activeSidebar = null;
      if (open) {
        const el = open.panelElem;
        el.style.transition = 'none';
        open.setVisible(false);
        requestAnimationFrame(() => { el.style.transition = ''; });
      }
      if (this.scribe.scrollContainer) this._relayout();
    }
    this._syncSidebarControls();
    this._syncDocGatedControls();

    if (terminatePrev) prev.close().catch(() => {});

    if (this._editEnabled) this._updateSplitButton();
    // The now-empty viewer disables the desktop shell's document commands.
    this._notifyMenuState();

    return prev;
  }

  /**
   * Open one or more files as tabs.
   * Each PDF becomes its own document/tab.
   * All non-PDF files (images, OCR, `.scribe`) are opened together into a single document/tab, the way the core import combines them.
   * The last opened tab becomes active.
   * @param {File[] | FileList} files
   * @param {{group?: 0|1, onOpenFailed?: (name: string, err: unknown) => void, initialPage?: number,
   *   onOutcome?: (outcome: {opened: Array<{file: ?File, tab: ?ViewerTab}>, failed: File[]}) => void}} [options] - `group` is the editor group the tabs open in, which becomes the active group.
   *   The tabs open in the lane without it, and the active group stays as it is.
   *   `onOpenFailed` is called in place of the viewer's toast, with the name of a file whose bytes could not be opened and the error.
   *   `initialPage` is the 0-based starting page index for each opened document, clamped to its page range and defaulting to 0.
   *   `onOutcome` is called once after all files finish opening and tabs are created, before deferred text extraction completes.
   *   Each `opened` entry has the source `file` (the PDF, the sole non-PDF file, or null for a multi-file group) and its `tab` (null for a portfolio).
   *   `failed` lists every file whose document could not be loaded.
   * @returns {Promise<ViewerTab[]>} The tabs opened, in file order.
   *   Files that could not be opened add no tab.
   *   A PDF portfolio opens in the document library view instead of creating a tab.
   */
  async openFiles(files, {
    group, onOpenFailed, initialPage, onOutcome,
  } = {}) {
    const list = Array.from(files || []);
    if (list.length === 0) return [];

    /** @param {File} f */
    const isPdf = (f) => extOf(f) === 'pdf';
    // Check extensions only because sortInputFiles classifies files by extension, so a MIME-type fallback admits files that import rejects.
    /** @param {File} f */
    const isSupported = (f) => SUPPORTED_OPEN_EXT.has(extOf(f));

    // Reject unsupported types up front so a `.py`/`.docx`/... does not open as an empty tab.
    for (const f of list.filter((x) => !isSupported(x))) {
      this._showToast(`Can't open “${f.name || 'this file'}”: only PDFs, PNG, JPEG or WebP images, and scanned-text files can be opened.`);
    }
    const supported = list.filter(isSupported);
    const pdfs = supported.filter(isPdf);
    let others = supported.filter((f) => !isPdf(f));
    /** @type {Map<File, {ocrFiles: File[], scribeFiles: File[]}>} */
    const filesByPdf = new Map();
    for (const pdf of pdfs) {
      const { ocrFiles, scribeFiles } = filesNamedForPdf(pdf.name || '', others.map((f) => f.name || ''));
      if (ocrFiles.length > 1) console.info(`Opening ${pdf.name} with ${ocrFiles[0]}; not using ${ocrFiles.slice(1).join(', ')}.`);
      // Only the first OCR file goes along, since the core reads several OCR files as one page per file.
      filesByPdf.set(pdf, {
        ocrFiles: others.filter((f) => f.name === ocrFiles[0]),
        scribeFiles: others.filter((f) => scribeFiles.includes(f.name || '')),
      });
      const taken = new Set([...scribeFiles, ...ocrFiles]);
      others = others.filter((f) => !taken.has(f.name || ''));
    }

    /** @type {Array<{ doc: import('../../js/containers/scribeDoc.js').ScribeDoc, name: string, file: ?File, notice?: ?{kind: 'danger'|'warn', lead: string, text: string} }>} */
    const opened = [];
    /** @type {File[]} The files whose document could not be loaded. */
    const failed = [];
    /** @type {File[]} The PDFs that opened as portfolios, which get no tab here. */
    const portfolios = [];
    /** @param {number} n */
    const pages = (n) => `${n} page${n === 1 ? '' : 's'}`;
    for (const pdf of pdfs) {
      if (!this._roomForAnotherDoc(pdf.size || 0, opened)) {
        const openN = this._tabs.length + opened.length;
        this._showToast(`Couldn’t open “${pdf.name || 'this file'}” — ${openN} ${openN === 1 ? 'document is' : 'documents are'} already open on this device.`);
        continue;
      }
      let doc = null;
      try {
        const named = filesByPdf.get(pdf) || { ocrFiles: [], scribeFiles: [] };
        // The notice says what the import did to the document, not the core's error message.
        /** @type {?{kind: 'danger'|'warn', lead: string, text: string}} */
        let notice = null;
        // deferText: the tab displays immediately. Extraction continues behind `doc.textReady`, and starts once the tab has asked for its first screen.
        let startText = () => {};
        const textStart = new Promise((resolve) => { startText = resolve; });
        let textFileUsed = named.ocrFiles.length > 0;
        doc = await openDocumentFromFile(pdf, {
          deferText: true,
          textStart,
          pdfWorkerN: 1,
          ocrFiles: named.ocrFiles,
          scribeFiles: named.scribeFiles,
          onOcrFileRejected: (err) => {
            textFileUsed = false;
            const text = err.name === 'OcrPageMismatchError'
              ? `PDF has ${pages(err.pageCount ?? 0)}, text data has ${pages(err.ocrPages ?? 0)}. Text data could not be aligned with PDF.`
              : `${named.ocrFiles[0].name} could not be read as text data.`;
            notice = { kind: 'danger', lead: 'Text data not used', text };
          },
        });
        // A readable PDF yields pages, so zero pages means the bytes were unusable and the open failed.
        if (!doc || doc.inputData.pageCount === 0) throw new Error('no pages');
        if (doc.attachments.collection) {
          // A portfolio's page is only its cover sheet, so the files inside are what opens.
          startText();
          await this._openPortfolio(doc, pdf.name || 'Portfolio');
          portfolios.push(pdf);
          continue;
        }
        if (textFileUsed) this._textFileDocs.add(doc);
        const match = doc.inputData.ocrPageMatch;
        if (match) notice = { kind: 'warn', lead: 'Text misalignment repaired', text: `PDF has ${pages(doc.inputData.pageCount)}, text data has ${pages(match.ocrPages)}. Text data auto-aligned with PDF.` };
        opened.push({
          doc, name: pdf.name || 'Document', file: pdf, notice, startText,
        });
      } catch (err) {
        // The cause is unknown here (a read error like NotFound, unusable bytes, an internal format we don't handle, ...), so the message stays generic.
        console.error(`Failed to open ${pdf.name}:`, err);
        if (doc) await doc.close().catch(() => {});
        failed.push(pdf);
        if (onOpenFailed) onOpenFailed(pdf.name || '', err);
        else this._showToast(`Couldn't open “${pdf.name}” — ${err instanceof Error && err.name === 'PdfPasswordError' ? 'it needs a password' : 'the file couldn\'t be loaded'}.`);
      }
    }
    // Images/OCR/.scribe are opened together into one document, the way the core import combines them.
    if (others.length > 0 && !this._roomForAnotherDoc(others.reduce((a, f) => a + (f.size || 0), 0), opened)) {
      const openN = this._tabs.length + opened.length;
      const label = others.length === 1 ? `“${others[0].name}”` : 'the selected files';
      this._showToast(`Couldn’t open ${label} — ${openN} ${openN === 1 ? 'document is' : 'documents are'} already open on this device.`);
    } else if (others.length > 0) {
      let doc = null;
      try {
        doc = await scribe.openDocument(others);
        if (!doc || doc.inputData.pageCount === 0) throw new Error('no pages');
        if (others.some((f) => !IMAGE_EXTENSIONS.includes(extOf(f)) && extOf(f) !== 'scribe')) this._textFileDocs.add(doc);
        const name = others.length === 1 ? others[0].name : `${others[0].name} +${others.length - 1}`;
        opened.push({ doc, name, file: others.length === 1 ? others[0] : null });
      } catch (err) {
        console.error('Failed to open files:', err);
        if (doc) await doc.close().catch(() => {});
        failed.push(...others);
        const single = others.length === 1;
        const label = single ? `“${others[0].name}”` : 'the selected files';
        if (onOpenFailed) onOpenFailed(single ? others[0].name || '' : label, err);
        else this._showToast(`Couldn't open ${label} — ${single ? 'the file' : 'they'} couldn't be loaded.`);
      }
    }
    if (opened.length === 0) {
      if (onOutcome) onOutcome({ opened: portfolios.map((file) => ({ file, tab: null })), failed });
      return [];
    }

    const tabGroup = group === 1 && !this._phoneUi && this._tabStrip ? 1 : 0;
    if (tabGroup === 1 && !this._rightGroup) this._openGroup({ program: true });
    const startPage = initialPage !== undefined && Number.isFinite(initialPage) && initialPage > 0 ? Math.floor(initialPage) : 0;
    /** @type {ViewerTab[]} */
    const tabs = opened.map((t) => ({
      ...this._newTab(t.doc, t.name), notice: t.notice || null, group: tabGroup, lastPage: Math.min(startPage, Math.max(0, t.doc.inputData.pageCount - 1)),
    }));
    this._tabs.push(...tabs);
    // Fire before awaiting `doc.textReady`, which can take minutes on large scans, so callers recording opened files do not stall on text extraction.
    if (onOutcome) onOutcome({ opened: [...portfolios.map((file) => ({ file, tab: null })), ...opened.map((t, i) => ({ file: t.file, tab: tabs[i] }))], failed });
    await this._activateTab(this._tabs.length - 1);
    if (group !== undefined) this._setActiveGroup(tabGroup);
    // The active tab has asked for its first screen, so the parse pumps may start behind it.
    for (const t of opened) if (t.startText) t.startText();
    // The active tab already painted. This await keeps the "openFiles resolved means all documents fully loaded" contract for callers.
    await Promise.all(opened.map((t) => t.doc.textReady));
    // Bulk-opened documents were skipped by the demotion policy while their text extraction was in flight; now it can run.
    this._applyTabResourcePolicy();
    return tabs;
  }

  /**
   * Create a tab record for `doc`.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @param {string} name
   */
  _newTab(doc, name) {
    return {
      doc, name, lastPage: 0, lastUse: ++this._tabUseCounter, notice: null, group: 0, preview: false,
    };
  }

  /**
   * Attach an externally opened document as a new tab and activate it.
   * The viewer takes ownership and closes the document when the tab closes.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @param {string} name
   * @param {Object} [extra] - Additional fields carried on the tab (e.g. the library's `libraryHash`).
   *   `activate: false` adds the tab without switching to it.
   *   `openAddress` is a document address whose passage the tab opens at in the group to the right.
   * @returns {Promise<Object>} The created tab.
   */
  async _openDocAsTab(doc, name, extra = {}) {
    // A portfolio's files are listed on a pinned surface, which needs the tab strip, so a viewer without one opens the cover sheet as an ordinary tab.
    if (doc.attachments?.collection && this.toolbarElem && this._tabStrip) {
      const { libraryHash, libraryRelPath, libraryOwner } = extra;
      return this._openPortfolio(doc, name, { libraryHash, libraryRelPath, libraryOwner });
    }
    const {
      activate = true, group = 0, preview = false, program = false, openAddress = null, ...fields
    } = extra;
    const tab = {
      ...this._newTab(doc, name), ...fields, group: group === 1 && !this._phoneUi && this._tabStrip ? 1 : 0, preview: !!preview,
    };
    if (tab.group === 1 && !this._rightGroup) this._openGroup({ program: true });
    if (openAddress && tab.group === 1) tab.openAddress = openAddress;
    const prev = preview ? this._groupTabs(tab.group).find((t) => t.preview) : null;
    if (prev) this._modes.carry(prev, tab);
    const act = this._activeTab >= 0 ? this._tabs[this._activeTab] : null;
    if (prev) this._tabs.splice(this._tabs.indexOf(prev), 0, tab);
    else this._tabs.push(tab);
    this._activeTab = act && act !== prev ? this._tabs.indexOf(act) : -1;
    if (prev) this._closeTab(this._tabs.indexOf(prev));
    if (activate) {
      await this._activateTab(this._tabs.indexOf(tab));
    } else {
      this._renderTabs();
      this._applyTabResourcePolicy();
    }
    if (activate && !program) this._setActiveGroup(tab.group);
    return tab;
  }

  /**
   * Open a PDF portfolio as a pinned tab listing its embedded files.
   * One already open comes forward instead.
   * The library code loads on demand here in every browser, unlike the library itself, which needs the File System Access API.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc - The portfolio document; the surface owns it from here on.
   * @param {string} name
   * @param {{libraryHash?: string, libraryRelPath?: string, libraryOwner?: number}} [fields] - Where it came from, when a library entry opened it.
   * @returns {Promise<?Object>} The surface, or the tab when the document turns out not to be a portfolio.
   */
  async _openPortfolio(doc, name, fields = {}) {
    if (!doc.attachments.collection) return this._openDocAsTab(doc, name, fields);
    const { openPortfolio } = await import('../library/libraryView.js');
    if (this._destroyed) {
      await doc.close().catch(() => {});
      return null;
    }
    return openPortfolio(this, doc, name, fields);
  }

  /**
   * Whether another document fits under the device memory budget.
   * @param {number} fileSize - Size of the file about to be opened, in bytes.
   * @param {Array<{ doc: import('../../js/containers/scribeDoc.js').ScribeDoc }>} pending - Documents opened this batch but not yet in `_tabs`.
   */
  _roomForAnotherDoc(fileSize, pending) {
    if (!Number.isFinite(this._docBudgetBytes)) return true;
    let est = 0;
    for (const { doc } of [...this._tabs, ...pending]) {
      est += (doc.images.pdfData?.byteLength || 0) + doc.pageMetrics.length * 300_000 + 8_000_000;
    }
    return est + fileSize * 2 + 16_000_000 <= this._docBudgetBytes;
  }

  /**
   * Suspend the worker pools of documents outside the warm set of most recently used tabs.
   * A suspended document keeps its main-thread state (text, edits, undo, thumbnails), and its next render respawns the pool.
   */
  _applyTabResourcePolicy() {
    const warmN = this._phoneUi ? 1 : 3;
    const warm = new Set([...this._tabs].sort((a, b) => b.lastUse - a.lastUse).slice(0, warmN));
    // A document on screen in either group stays warm whatever its use count says.
    if (this._rightGroup?.active) warm.add(this._rightGroup.active);
    if (this._activeTab >= 0 && this._tabs[this._activeTab]) warm.add(this._tabs[this._activeTab]);
    // Cross-document page copies share image sources, so a cold tab's source can still feed a warm document's renders.
    const warmSources = new Set();
    for (const tab of warm) for (const src of tab.doc.images.sources.values()) warmSources.add(src);
    for (const tab of this._tabs) {
      // Pool teardown would kill an in-flight text extraction, so still-extracting documents stay warm.
      if (tab.view || warm.has(tab) || tab.doc._textReadySettle) continue;
      for (const src of tab.doc.images.sources.values()) {
        if (warmSources.has(src) || !src.scheduler) continue;
        if (!src.scheduler.busy) {
          src.suspend().catch(() => {});
        } else if (!src.sleepWhenIdle) {
          // Suspending a source drops its running renders, so a busy one sleeps once they settle.
          // Nothing will look at its staged renders meanwhile, and the policy comes back on the idle callback.
          src.sleepWhenIdle = true;
          src.scheduler.dropLanes(['display', 'preview', 'prefetch', 'store']);
          src.scheduler.onIdle(() => {
            src.sleepWhenIdle = false;
            if (!this._destroyed) this._applyTabResourcePolicy();
          });
        }
      }
    }
  }

  /** Workers the active tier holds on this machine: three on twelve or more hardware threads, else two, and one on the phone. */
  _activeTierN() {
    if (this._phoneUi || IOS_WEBKIT) return 1;
    const threads = navigator.hardwareConcurrency || 4;
    let n = threads >= 12 ? 3 : 2;
    if (scribe.opt.workerN) n = Math.min(n, scribe.opt.workerN);
    return n;
  }

  /**
   * `doc` came to the front at `page`. It holds one worker and renders the warm window, whichever document held the active lease loses it, and a later move is measured from `page`.
   * @param {?Object} doc
   * @param {number} page
   */
  _tierFront(doc, page) {
    if (!doc) return;
    // The document's own lease shrinks without dropping its staged renders, which its first display may already have requested.
    if (this._lease) this._demote(this._lease.doc !== doc);
    this._landing.set(doc, { page, railTop: null, railMoved: 0 });
    const v = this._viewerShowing(doc);
    if (v) v.imageCache.tier = 'warm';
    if (doc === this.doc) this._thumbnailPanel?.setPrefetch(false);
  }

  /**
   * The viewer showing `doc` is on page `cp`. Two pages or more from the landing page promotes the document.
   * @param {?Object} doc
   * @param {number} cp
   */
  _tierPageMoved(doc, cp) {
    if (!doc) return;
    const landing = this._landing.get(doc);
    if (!landing) {
      this._landing.set(doc, { page: cp, railTop: null, railMoved: 0 });
      return;
    }
    if (this._lease?.doc === doc) {
      this._armTierIdle();
      return;
    }
    if (Math.abs(cp - landing.page) >= 2) this._promote(doc);
  }

  /**
   * The rail of `doc` scrolled to `top`. A viewport's worth of the reader's travel since the landing promotes the document.
   * @param {?Object} doc
   * @param {number} top
   * @param {number} viewportH
   * @param {boolean} own - The rail moved itself, so the travel re-anchors on it.
   */
  _tierRailMoved(doc, top, viewportH, own) {
    if (!doc) return;
    const landing = this._landing.get(doc);
    if (!landing) return;
    if (own || landing.railTop === null) {
      landing.railTop = top;
      return;
    }
    landing.railMoved = Math.max(landing.railMoved, Math.abs(top - landing.railTop));
    if (this._lease?.doc === doc) {
      this._armTierIdle();
      return;
    }
    if (viewportH > 0 && landing.railMoved >= viewportH) this._promote(doc);
  }

  /**
   * The rail of `doc` became a grid of `cols` columns. The grid over more than eight pages promotes the document.
   * @param {?Object} doc
   * @param {number} cols
   */
  _tierGridOpened(doc, cols) {
    if (doc && cols > 1 && doc.inputData.pageCount > 8) this._promote(doc);
  }

  /**
   * Give `doc` the active lease: the previous holder falls back first, so one document at a time holds several workers and the wide render window.
   * @param {Object} doc
   */
  _promote(doc) {
    if (this._lease?.doc === doc) {
      this._armTierIdle();
      return;
    }
    if (this._lease) this._demote(true);
    this._lease = { doc };
    doc.images.setPinned?.(true);
    if (this._activeTierN() > 1) Promise.resolve(doc.images.setWorkerTarget?.(this._activeTierN())).catch(() => {});
    const v = this._viewerShowing(doc);
    if (v) {
      v.imageCache.tier = 'active';
      // The move that promoted the document rendered the warm window; the rows beyond it are requested now.
      if (doc.inputData.pdfMode || doc.inputData.imageMode) v.imageCache.renderAheadBehindBrowser(v.state.cp.n).catch(() => {});
    }
    if (doc === this.doc) this._thumbnailPanel?.setPrefetch(true);
    this._armTierIdle();
  }

  /**
   * The active document falls back to one worker.
   * @param {boolean} leftFront - Another document took the front, so the staged renders of this one are dropped too. An idle demotion keeps them.
   */
  _demote(leftFront) {
    const lease = this._lease;
    if (!lease) return;
    this._lease = null;
    if (this._tierIdleTimer) {
      clearTimeout(this._tierIdleTimer);
      this._tierIdleTimer = null;
    }
    const { doc } = lease;
    doc.images.setPinned?.(false);
    if (leftFront) doc.images.pdfScheduler?.dropLanes?.(['display', 'preview', 'prefetch', 'store']);
    Promise.resolve(doc.images.setWorkerTarget?.(1)).catch(() => {});
    const v = this._viewerShowing(doc);
    if (v) v.imageCache.tier = 'warm';
    if (doc === this.doc) this._thumbnailPanel?.setPrefetch(false);
    this._landing.set(doc, { page: v ? v.state.cp.n : 0, railTop: null, railMoved: 0 });
  }

  /** Restart the idle window of the active lease. */
  _armTierIdle() {
    if (this._tierIdleTimer) clearTimeout(this._tierIdleTimer);
    this._tierIdleTimer = setTimeout(() => {
      this._tierIdleTimer = null;
      this._demote(false);
    }, this._tierIdleMs);
  }

  /**
   * Open a new document (tab) built from `pageIndices` of a group's document, in that group.
   * @param {Array<number>} pageIndices - 0-based page indices to extract.
   * @param {0|1} [group=0] - The editor group whose document the pages come from.
   * @returns {Promise<void>}
   */
  async newDocumentFromPages(pageIndices, group = 0) {
    const g = group === 1 ? this._rightGroup : null;
    const srcDoc = g ? g.viewer.doc : this.scribe.doc;
    if (!srcDoc) return;
    const pageArr = [...new Set(pageIndices)].filter((n) => n >= 0 && n < srcDoc.pageMetrics.length).sort((a, b) => a - b);
    if (pageArr.length === 0) return;
    try {
      const bytes = await srcDoc.exportData('pdf', { displayMode: 'invis', addOverlay: true, pageArr });
      const doc = await openDocumentFromFile(new Blob([bytes], { type: 'application/pdf' }), { pdfWorkerN: 1 });
      const baseName = (g ? g.active?.name : (this._activeTab >= 0 ? this._tabs[this._activeTab]?.name : null)) || 'Document';
      const name = `${baseName.replace(/\.pdf$/i, '')} (extract).pdf`;
      await this._openDocAsTab(doc, name, { group });
    } catch (err) {
      console.error('Failed to create a document from the selected pages:', err);
    }
  }

  /**
   * Split the active document at its top-level bookmarks, opening each segment as a new tab named after its bookmark.
   * The original document stays open.
   * A no-op unless the split would yield 2+ documents.
   * @returns {Promise<void>}
   */
  async splitAtBookmarks() {
    const srcDoc = this.scribe.doc;
    if (!srcDoc) return;
    const laneName = this._activeTab >= 0 ? this._tabs[this._activeTab]?.name : null;
    const leadTitle = `${(laneName || 'Document').replace(/\.pdf$/i, '')} (front matter)`;
    const segments = outlineSplitSegments(srcDoc.outline || [], srcDoc.pageMetrics.length, leadTitle);
    if (segments.length < 2) return;
    // Build every piece before touching the tab list, so a mid-split failure leaves no partial tabs behind.
    /** @type {Array<{ doc: import('../../js/containers/scribeDoc.js').ScribeDoc, name: string }>} */
    const pieces = [];
    try {
      for (const seg of segments) {
        const bytes = await srcDoc.exportData('pdf', { displayMode: 'invis', addOverlay: true, pageArr: seg.pageArr });
        const doc = await openDocumentFromFile(new Blob([bytes], { type: 'application/pdf' }), { pdfWorkerN: 1 });
        pieces.push({ doc, name: `${seg.title}.pdf` });
      }
    } catch (err) {
      console.error('Failed to split the document at its bookmarks:', err);
      await Promise.all(pieces.map((p) => p.doc.close().catch(() => {})));
      return;
    }
    const firstNewTab = this._tabs.length;
    for (const p of pieces) this._tabs.push(this._newTab(p.doc, p.name));
    await this._activateTab(firstNewTab);
  }

  /**
   * Open a file picker and insert the chosen PDF/image pages into a group's document at `index`.
   * @param {number} index - Insertion index in the document (0..pageCount).
   * @param {0|1} [group=0] - The editor group whose document takes the pages.
   */
  _pickFilesToInsert(index, group = 0) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = INSERT_ACCEPT;
    input.multiple = true;
    input.style.display = 'none';
    input.addEventListener('change', async () => {
      const picked = input.files;
      input.remove();
      if (picked && picked.length) await this.insertPagesFromFiles(picked, index, group);
    });
    document.body.appendChild(input);
    input.click();
  }

  /**
   * Insert the pages of one or more files (PDFs and/or images) into a group's document at `index`, in place.
   * @param {FileList|Array<File>} files
   * @param {number} index - Insertion index in the document (0..pageCount).
   * @param {0|1} [group=0] - The editor group whose document takes the pages.
   * @returns {Promise<void>}
   */
  async insertPagesFromFiles(files, index, group = 0) {
    const list = Array.from(files || []);
    if (list.length === 0) return;
    /** @param {File} f */
    const isPdf = (f) => extOf(f) === 'pdf';
    for (const f of list.filter((x) => !isPdf(x) && !IMAGE_EXTENSIONS.includes(extOf(x)))) {
      this._showToast(`Can't insert “${f.name || 'this file'}”: only PDFs and PNG, JPEG or WebP images can be inserted.`);
    }
    const pdfs = list.filter(isPdf);
    const images = list.filter((f) => IMAGE_EXTENSIONS.includes(extOf(f)));
    if (pdfs.length === 0 && images.length === 0) return;
    const g = group === 1 ? this._rightGroup : null;
    const viewer = g ? g.viewer : this.scribe;
    if (!(await viewer._awaitPageEditable())) return;
    const targetDoc = viewer.doc;
    const at0 = Math.max(0, Math.min(index, targetDoc.pageMetrics.length));
    let at = at0;
    /** @type {Array<import('../../js/containers/scribeDoc.js').ScribeDoc>} */
    const temps = [];
    try {
      for (const pdf of pdfs) temps.push(await openDocumentFromFile(pdf, { pdfWorkerN: 1 }));
      if (images.length > 0) temps.push(targetDoc.images.inputModes.image ? await scribe.openDocument(images) : await openDocumentFromFile(await pdfFromImages(images), { pdfWorkerN: 1 }));
      let landingCp = viewer.state.cp.n;
      for (const temp of temps) {
        const bundles = temp.copyPages(temp.pageMetrics.map((_, i) => i));
        if (bundles.length === 0) continue;
        const refusal = targetDoc.insertRefusal(bundles);
        if (refusal) {
          this._showToast(refusal);
          continue;
        }
        // Inserting must not yank the reader to the new pages: keep the page they were viewing (it shifts down if the block lands at or before it).
        // Mirrors delete/reorder, which also keep the current page.
        const range = viewer.pastePages(bundles, at, { keepCurrentPage: true });
        if (range) landingCp = range.cp;
        at += bundles.length;
      }
      const rail = g ? g.side.thumbnails : this._thumbnailPanel;
      if (at > at0 && rail) rail.insertPagesAt(at0, at - at0, landingCp);
    } catch (err) {
      console.error('Failed to insert pages from file:', err);
      this._showToast(`Couldn’t insert the file — it ${err instanceof Error && err.name === 'PdfPasswordError' ? 'needs a password' : 'couldn’t be loaded'}.`);
    } finally {
      // Safe because the inserted pages render and export from each throwaway's refcounted source, which outlives this close.
      await Promise.all(temps.map((d) => d.close().catch(() => {})));
    }
  }

  /**
   * Make tab `i` the active document, first saving the outgoing tab's current page so returning to it restores position.
   * Retains the outgoing document (tabs stay loaded until closed).
   * @param {number} i
   * @param {{keepSurface?: boolean}} [options] - `keepSurface` leaves a lit library in front of the tab's document.
   * @returns {Promise<void>}
   */
  async _activateTab(i, { keepSurface = false } = {}) {
    if (i < 0 || i >= this._tabs.length) return;
    if (this._tabs[i].group === 1) {
      await this._activateGroupTab(this._tabs[i]);
      return;
    }
    if (this._activeTab >= 0 && this._activeTab < this._tabs.length) {
      this._recordTabView(this._tabs[this._activeTab], this.scribe);
      // The outgoing tab's sidecar saves in the background, and its document stays alive across the switch.
      const outgoing = this._tabs[this._activeTab];
      Promise.all(this._libraryInstances.map((inst) => inst.saveTabIfDirty(outgoing))).catch(() => {});
    }
    const tab = this._tabs[i];
    this._activeTab = i;
    tab.lastUse = ++this._tabUseCounter;
    if (tab.doc === this.doc) {
      this._renderTabs();
      this._syncTabNotice();
      for (const inst of this._libraryInstances) inst.docOpened({ keepSurface });
      this._applyTabResourcePolicy();
      return;
    }
    this._renderTabs();
    this._syncTabNotice();
    await this._setDoc(tab.doc, tab.lastPage, false, false, { keepSurface, view: this._tabViewAt(tab, tab.lastPage) });
    this._applyTabResourcePolicy();
  }

  /**
   * Close tab `i`: terminate its document and, if it was active, activate the next tab
   * (or return to the empty drop-zone state when none remain).
   * A session with unsaved edits is asked about first, unless `force` says the answer is already given.
   * @param {number} i
   * @param {{force?: boolean}} [options]
   * @returns {Promise<boolean>} Whether the tab closed.
   */
  async _closeTab(i, { force = false } = {}) {
    if (i < 0 || i >= this._tabs.length) return false;
    let removed = this._tabs[i];
    if (removed.group === 1) {
      this._closeGroupTab(removed);
      return true;
    }
    if (!force && this._modes.dirty(removed)) {
      const answer = await this._askSession([removed], 'close');
      if (answer === 'cancel' || !(await this._modes.settleTab(removed, answer))) return false;
      i = this._tabs.indexOf(removed);
      if (i < 0) return false;
      removed = this._tabs[i];
    } else if (removed.mode) {
      this._modes.endTab(removed);
    }
    const wasActive = i === this._activeTab;
    const pos = this._groupTabs(0).indexOf(removed);
    this._tabs.splice(i, 1);
    this._closeTabDoc(removed);

    const lane = this._groupTabs(0);
    if (lane.length === 0) {
      this._activeTab = -1;
      this._renderTabs();
      this._syncTabNotice();
      if (wasActive || this.doc === removed.doc) this.detachDoc({ terminate: false });
      if (this._rightGroup) {
        if (this._groupTabs(1).length) this._adoptGroupTabs().catch(() => {});
        else this._closeGroup();
        if (this._tabs.length) return true;
      }
      this._modes.laneEmptied();
      (this._returnSurface && this._libraryInstances.includes(this._returnSurface) ? this._returnSurface : this._libraryInstances[0])?.emptied();
      return true;
    }
    if (wasActive) {
      // The removed tab is gone. Clear the active marker so `_activateTab` doesn't save a page into it.
      // A tab closing is no request to see the next one, so a lit library stays in front.
      this._activeTab = -1;
      this._activateTab(this._tabs.indexOf(lane[Math.min(pos, lane.length - 1)]), { keepSurface: true });
    } else {
      if (i < this._activeTab) this._activeTab -= 1;
      this._renderTabs();
    }
    return true;
  }

  /**
   * Close the document of a tab that has left the strip.
   * @param {ViewerTab} tab
   */
  _closeTabDoc(tab) {
    const own = this._recognizeRun?.doc === tab.doc ? this._recognizeRun : null;
    own?.cancel();
    this._libraryRunEnded(tab.doc, false);
    const saved = Promise.all(this._libraryInstances.map((inst) => inst.saveTabIfDirty(tab))).catch(() => {});
    const kept = this._libraryInstances.some((inst) => inst.keepRecognizing?.(tab, saved));
    saved.then(() => own?.ended).then(() => { if (!kept) tab.doc.close().catch(() => {}); });
  }

  /**
   * Close several lane tabs, asking once for every session with unsaved edits among them.
   * @param {Array<Object>} tabs - In closing order.
   * @returns {Promise<boolean>} Whether the tabs closed.
   */
  async _closeTabs(tabs) {
    const dirty = tabs.filter((t) => this._modes.dirty(t));
    if (dirty.length) {
      const answer = await this._askSession(dirty, 'close');
      if (answer === 'cancel' || !(await this._settleClose(dirty, answer))) return false;
    }
    for (const t of tabs) {
      const i = this._tabs.indexOf(t);
      if (i >= 0) await this._closeTab(i, { force: true });
    }
    return true;
  }

  /**
   * Show the passage a document address names beside the citing document.
   * @param {string} uri
   * @param {{from?: ?ScribeViewer}} [options] - `from` is the viewer holding the link.
   */
  async openDocAddress(uri, { from = null } = {}) {
    const address = scribe.utils.parseDocAddress(uri);
    if (!address) return;
    const label = scribe.utils.docAddressLabel(address);
    const citing = from ? this.heldDoc(from) : null;
    if (from && citing && citing.hash === address.hash) {
      const target = resolveDocAddress(from.doc.pageStore.pageList(), address);
      await showCitedWords(from, Math.min(target.pageIndex, from.doc.inputData.pageCount - 1), target.words, { wholePage: target.state !== 'ok' });
      return;
    }
    const fromGroup = from && this._rightGroup && from === this._rightGroup.viewer ? 1 : 0;
    const g = this._rightGroup || this._openGroup({ program: true });
    let to = g ? this._openTarget(1 - fromGroup, { views: false }) : 0;
    this._setGroupNotice(null);
    let tab = this._tabs.find((t) => (t.group || 0) === to && t.libraryHash === address.hash) || null;
    let changed = false;
    const notice = (/** @type {string} */ text, title = '') => { if (to === 1) this._setGroupNotice(text, title); else this._showToast(title || text); };
    this._addressOpening = true;
    try {
      if (!tab) {
        const across = this._tabs.find((t) => t.libraryHash === address.hash) || null;
        if (across && this._viewerShowing(across.doc)) {
          to = across.group || 0;
          tab = across;
        } else if (across) {
          await this._moveTabToGroup(across, to, Infinity, { program: true });
          tab = across;
        }
      }
      if (!tab) {
        for (const inst of this._libraryInstances) {
          const got = inst.openByHash ? await inst.openByHash(address.hash, address.path, {
            group: to, preview: true, program: true, pageN: address.pageIndex, openAddress: uri,
          }) : null;
          if (got) {
            tab = got.tab;
            changed = got.changed;
            break;
          }
        }
      }
      if (this._rightGroup !== g) return;
      if (!tab) {
        notice(`${label} · not open and not in the folder`);
        return;
      }
      if (to === 1) {
        tab.openAddress = uri;
        await this._activateGroupTab(tab);
      } else {
        await this._activateTab(this._tabs.indexOf(tab));
      }
    } finally {
      this._addressOpening = false;
    }
    const toViewer = to === 1 ? g.viewer : this.scribe;
    const { doc } = tab;
    await doc.textReady;
    if (this._rightGroup !== g || toViewer.doc !== doc) return;
    const target = resolveDocAddress(doc.pageStore.pageList(), address);
    const pageIndex = Math.min(target.pageIndex, doc.inputData.pageCount - 1);
    // A view the activation placed at the passage stays put while the document loads, so the loaded words are marked where they are.
    const placed = tab.placedByAddress === true;
    delete tab.placedByAddress;
    await showCitedWords(toViewer, pageIndex, target.words, { wholePage: target.state !== 'ok', scroll: !placed || target.state !== 'ok' });
    tab.lastPage = pageIndex;
    if (target.state === 'changed') notice(`${label} · passage not found`, `${label}: the cited passage is not in this document as it stands, so the page opens with nothing marked.`);
    else if (changed) notice(`${label} · file changed`, `${label}: the file at this path is not the one the link was made from, so the passage may have moved.`);
  }

  /**
   * The library identity of the document `viewer` shows, in either group.
   * @param {ScribeViewer} viewer
   * @returns {?{hash: string, title: string, path: ?string}} Null for a document opened outside a folder.
   */
  heldDoc(viewer) {
    const g = this._rightGroup;
    let tab = null;
    if (g && viewer === g.viewer) tab = g.active;
    else if (viewer === this.scribe && this._activeTab >= 0) tab = this._tabs[this._activeTab];
    return tab && tab.libraryHash && tab.doc === viewer.doc ? { hash: tab.libraryHash, title: tab.name, path: tab.libraryRelPath || null } : null;
  }

  /**
   * Split the window by opening the second editor group, empty, to the right of the document's lane.
   * The reader's split makes the new group the active one; the program's leaves the focus where it was.
   * @param {{program?: boolean}} [opts]
   * @returns {ScribePDFViewer['_rightGroup']} Null on the phone, which has one group.
   */
  _openGroup({ program = false } = {}) {
    if (this._rightGroup) return this._rightGroup;
    if (this._phoneUi || !this._tabStrip) return null;
    const el = document.createElement('div');
    el.className = 'scribe-right-group';
    const strip = createTabStrip(this._stripConfig(1));
    strip.tabStripElem.style.height = `${TAB_STRIP_HEIGHT}px`;
    const notice = document.createElement('div');
    notice.className = 'scribe-group-notice';
    notice.style.display = 'none';
    const noticeText = document.createElement('span');
    noticeText.className = 't';
    notice.appendChild(noticeText);
    const body = document.createElement('div');
    body.className = 'scribe-right-group-body';
    const empty = document.createElement('div');
    empty.className = 'scribe-group-empty';
    empty.textContent = 'Nothing open here. Drag a tab or a document card into this half, or use Open on the Right in the Library.';
    el.append(strip.tabStripElem, notice, body);
    const sash = document.createElement('div');
    sash.className = 'scribe-group-sash';
    sash.setAttribute('role', 'separator');
    sash.setAttribute('aria-orientation', 'vertical');
    sash.setAttribute('aria-label', 'Resize the groups');
    sash.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const startX = e.clientX;
      const startFrac = this._rightGroupFrac;
      const areaW = this._rightGroupAreaW || this._width;
      sash.classList.add('drag');
      this.pdfViewerElem.classList.add('scribe-group-drag');
      const onMove = (/** @type {PointerEvent} */ ev) => {
        this._rightGroupFrac = Math.max(0.2, Math.min(0.8, startFrac - (ev.clientX - startX) / areaW));
        this._relayout();
      };
      const onUp = () => {
        sash.classList.remove('drag');
        this.pdfViewerElem.classList.remove('scribe-group-drag');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
    sash.addEventListener('dblclick', () => { this._rightGroupFrac = 0.5; this._relayout(); });
    this.pdfViewerElem.append(sash, el);
    const viewer = new ScribeViewer();
    viewer.outerElem = this.pdfViewerElem;
    viewer._overlayHost = body;
    viewer.enableHTMLOverlay = true;
    viewer.opt.keyboardScope = this._keyboardScopeBehindSurface ?? this.scribe.opt.keyboardScope;
    viewer.opt.overscrollBehavior = this.scribe.opt.overscrollBehavior;
    viewer.opt.middleClickPan = false;
    // The toolbar's tools follow the active group, so the group's viewer takes the lane's tool options other than forms.
    viewer.opt.enableComments = this.scribe.opt.enableComments;
    viewer.opt.enableForms = false;
    viewer.opt.enablePageEditing = this.scribe.opt.enablePageEditing;
    viewer.opt.enableRecognition = this.scribe.opt.enableRecognition;
    viewer.opt.enableReadingsList = this.scribe.opt.enableReadingsList;
    viewer._editPagesGate = this.scribe._editPagesGate;
    viewer.opt.onDocAddress = (entry) => {
      this.openDocAddress(entry.uri, { from: viewer }).catch((err) => console.error('Failed to open the cited passage.', err));
    };
    viewer.init(body, 10, 10);
    this._installFit(viewer);
    body.appendChild(empty);
    const bars = createScrollbars(viewer, body);
    viewer.scrollContainer.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      clearCitation(viewer);
      // stopPropagation() keeps Escape from reaching the rail's own listener, so cancel any pending cut here.
      side.thumbnails?.cancelCut();
    });
    viewer.displayPageCallback = () => {
      if (this._activeGroup === 1) this._syncPageBox();
      this._tierPageMoved(viewer.doc, viewer.state.cp.n);
      side.thumbnails?.setActive(viewer.state.cp.n);
    };
    const side = this._buildGroupSidebar(viewer, body);
    this._rightGroup = {
      bars, el, sash, strip, body, empty, notice, noticeText, viewer, active: null, side,
    };
    viewer.onEditCallback = () => {
      if (side.thumbnails) {
        side.thumbnails.cancelCut();
        side.thumbnails.rebuild(Math.max(0, Math.min(viewer.state.cp.n, (viewer.doc ? viewer.doc.pageMetrics.length : 1) - 1)));
      }
      this._syncUndoState();
    };
    viewer.onWordTextChange = () => this._syncUndoState();
    viewer.onPageEditCallback = (kind) => {
      this._refitAuto(viewer);
      if (kind === 'rotate' && side.thumbnails) side.thumbnails.refit();
      if (side.bookmarks) side.bookmarks.rebuild();
      if (side.comments) side.comments.rebuild();
      this._syncUndoState();
    };
    viewer._onDestructiveAction = this.scribe._onDestructiveAction;
    if (side.bookmarks) {
      viewer._addBookmark = (pageIndex) => {
        if (side.active !== 'bookmarks') this._requestGroupSidebar('bookmarks');
        side.bookmarks.addAtPage(pageIndex);
      };
    }
    if (!this._groupPressWired) {
      this._groupPressWired = true;
      this.pdfViewerElem.addEventListener('pointerdown', (e) => {
        const g = this._rightGroup;
        const t = e.target;
        if (!g || !(t instanceof Node)) return;
        if (g.el.contains(t) || g.sash.contains(t)) {
          this._setActiveGroup(1);
          return;
        }
        // The toolbar, the Automate panel and the library belong to neither group, so a press there leaves the active group as it is.
        if ((this.toolbarElem && this.toolbarElem.contains(t)) || this._automatePanel?.panelElem.contains(t)) return;
        if (this._libraryInstances.some((inst) => inst.containsNode?.(t))) return;
        this._setActiveGroup(0);
      }, true);
    }
    this._relayout();
    this._renderTabs();
    this._setActiveGroup(program ? this._activeGroup : 1);
    return this._rightGroup;
  }

  /**
   * Make the right group's documents the lane's and take the group down.
   */
  async _adoptGroupTabs() {
    const g = this._rightGroup;
    if (!g) return;
    const side = this._groupTabs(1);
    const shown = g.active && !g.active.view ? g.active : null;
    if (shown && g.viewer.doc === shown.doc) this._recordTabView(shown, g.viewer);
    const docs = [];
    for (const tab of side) {
      if (tab.view) { this._removeTab(tab); this._dropSideView(tab); continue; }
      tab.group = 0;
      docs.push(tab);
    }
    g.active = null;
    this._closeGroup();
    const next = shown || docs[0];
    if (next) await this._activateTab(this._tabs.indexOf(next));
  }

  /** Take the group to the right down with its tabs. */
  _closeGroup() {
    const g = this._rightGroup;
    if (!g) return;
    // The toolbar's tools and any mode leave the group before its viewer goes.
    if (this._activeGroup === 1) this._setActiveGroup(0);
    this._sideViewAppClose = true;
    for (const tab of this._groupTabs(1)) {
      this._removeTab(tab);
      // A view item shows the lane's document, which stays open with the lane.
      if (tab.view) { this._dropSideView(tab); continue; }
      Promise.all(this._libraryInstances.map((inst) => inst.saveTabIfDirty(tab))).catch(() => {})
        .then(() => tab.doc.close().catch(() => {}));
    }
    this._sideViewAppClose = false;
    this._rightGroup = null;
    for (const inst of this._libraryInstances) inst.showingChanged();
    this._modes.rightGroupClosed();
    if (g.side.anim) cancelAnimationFrame(g.side.anim.raf);
    for (const key of SIDEBAR_VIEW_KEYS) groupPanelFor(g.side, key)?.destroy();
    g.viewer.destroy();
    g.el.remove();
    g.sash.remove();
    this._hideDropTarget();
    this._setActiveGroup(0);
    this._relayout();
    this._renderTabs();
  }

  /**
   * Show a second view of the lane's document, or of a document the view owns, as an item of the right group (Side by side).
   * @param {Object} view
   * @param {string} view.label - The item's name in the strip.
   * @param {string} view.icon - The mode's icon markup.
   * @param {(viewer: ScribeViewer) => (void|Promise<void>)} view.configure - Puts the group viewer in the second view once the document shows there.
   * @param {(viewer: ScribeViewer) => void} view.release - Undoes it whenever the group viewer leaves the second view.
   * @param {(reason: 'user'|'app') => void} [view.onClose] - Told once the item is gone, or at once when the view cannot open.
   *   A reader's close of the item is 'user'.
   * @param {(doc: import('../../js/containers/scribeDoc.js').ScribeDoc) => boolean} [view.retarget] - Whether the view holds for a document the lane switched to.
   * @param {boolean} [view.proofText] - The view is Proofread Text's Text only view.
   * @param {boolean} [view.pane] - The view shows its own element over the group viewer instead of the group viewer itself.
   *    Such a view mounts the element in `configure`, takes it down in `release`, and links its own scrolling.
   * @param {(n: number) => void} [view.goToPage] - Shows page `n` in a pane view, for the group sidebar's thumbnails.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} [view.doc] - A document the view owns and disposes of, shown in place of the lane's.
   * @returns {Promise<?Object>} The item, or null when the view cannot open.
   */
  async _openSideView(view) {
    if (!this.doc || this._phoneUi || !this._tabStrip) {
      if (this._sideView) this._closeSideView();
      view.onClose?.();
      return null;
    }
    const prev = this._sideView;
    // Pinned, so a click in the document library opens in the mode's group and leaves the view in front.
    const tab = {
      ...this._newTab(view.doc || this.doc, view.label), group: 1, icon: view.icon, view, anchored: true,
    };
    // Registered before the group opens, since opening it syncs the banner, and a mode's sync opens the view when it finds none.
    this._sideView = { tab, link: null, replaced: null };
    const g = this._rightGroup || this._openGroup({ program: true });
    if (!g) {
      this._sideView = prev;
      this._closeSideView();
      view.onClose?.();
      return null;
    }
    // A view already open is replaced in place instead of closed, so the group never empties and the layout holds.
    // A pane stays over the group viewer until the new view shows, which hides the document swap under it.
    if (prev) {
      const shown = g.viewer.doc === prev.tab.doc;
      if (shown && prev.tab.view.pane) {
        this._sideView.replaced = prev;
      } else {
        if (prev.link) { prev.link(); prev.link = null; }
        if (shown) prev.tab.view.release(g.viewer);
      }
      this._tabs.push(tab);
      this._removeTab(prev.tab);
      if (g.active === prev.tab) g.active = null;
      prev.tab.view.onClose?.('app');
    } else {
      this._tabs.push(tab);
    }
    await this._activateGroupTab(tab);
    return tab;
  }

  /** Let go of the item the second view replaced, once the new view shows or the group viewer leaves it. */
  _releaseReplaced() {
    const sv = this._sideView;
    const g = this._rightGroup;
    if (!sv?.replaced || !g) return;
    const old = sv.replaced;
    sv.replaced = null;
    if (old.link) { old.link(); old.link = null; }
    old.tab.view.release(g.viewer);
  }

  /** Bring the second view forward when another tab of the right group covers it. */
  _raiseSideView() {
    const sv = this._sideView;
    const g = this._rightGroup;
    if (sv && g && g.active !== sv.tab) this._activateGroupTab(sv.tab).catch(() => {});
  }

  /** Close the second view. */
  _closeSideView() {
    const sv = this._sideView;
    if (!sv) return;
    this._sideViewAppClose = true;
    try {
      if (this._tabs.includes(sv.tab)) this._closeGroupTab(sv.tab);
      else this._dropSideView(sv.tab);
    } finally {
      this._sideViewAppClose = false;
    }
  }

  /**
   * Put the group viewer into the second view, then mirror the lane's zoom and scroll and link the two.
   * @param {Object} tab
   */
  async _showSideView(tab) {
    const g = this._rightGroup;
    const sv = this._sideView;
    if (!g || !sv || sv.tab !== tab || g.viewer.doc !== tab.doc) return;
    this._releaseReplaced();
    const lane = this.scribe;
    const v = g.viewer;
    await tab.view.configure(v);
    if (this._rightGroup !== g || g.active !== tab || this._sideView !== sv) return;
    if (tab.view.pane) {
      if (this._modeBannerOn) this._relayout(); else this._positionBanners();
      return;
    }
    if (Math.abs(v.zoomLevel - lane.zoomLevel) > 1e-6) v.zoom(lane.zoomLevel / v.zoomLevel, v.getViewportCenter());
    const margin = (/** @type {ScribeViewer} */ x) => parseFloat(x.contentSizer?.style.marginLeft || '0') || 0;
    v.scrollContainer.scrollTop = lane.scrollContainer.scrollTop;
    v.scrollContainer.scrollLeft = lane.scrollContainer.scrollLeft - margin(lane) + margin(v);
    sv.link = linkViewers(lane, v);
    if (this._modeBannerOn) this._relayout(); else this._positionBanners();
  }

  /** Take the group viewer out of the second view. */
  _hideSideView() {
    const sv = this._sideView;
    const g = this._rightGroup;
    if (!sv || !g) return;
    this._releaseReplaced();
    if (sv.link) { sv.link(); sv.link = null; }
    if (g.viewer.doc === sv.tab.doc) sv.tab.view.release(g.viewer);
    if (this._modeBannerOn) this._relayout(); else this._positionBanners();
  }

  /**
   * End the second view once its item has left the tab list.
   * @param {Object} tab
   */
  _dropSideView(tab) {
    const sv = this._sideView;
    if (!sv || sv.tab !== tab) return;
    this._hideSideView();
    this._sideView = null;
    tab.view.onClose?.(this._sideViewAppClose ? 'app' : 'user');
  }

  /**
   * Show another document in the second view, for a view that owns the document it shows.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   */
  async _retargetSideView(doc) {
    const sv = this._sideView;
    if (!sv || sv.tab.doc === doc) return;
    const g = this._rightGroup;
    const shown = !!g && g.active === sv.tab;
    if (shown) this._hideSideView();
    sv.tab.doc = doc;
    if (shown && g) {
      g.active = null;
      await this._activateGroupTab(sv.tab);
    } else {
      this._renderTabs();
    }
  }

  /**
   * Move the second view to the lane's new document, or close it when the view does not hold for that document.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   */
  async _syncSideViewDoc(doc) {
    const sv = this._sideView;
    if (!sv || sv.tab.doc === doc) return;
    // A view that owns its document, the PDF export preview, is its mode's to rebuild for the new document.
    if (sv.tab.view.doc) return;
    if (!sv.tab.view.retarget?.(doc)) { this._closeSideView(); return; }
    const g = this._rightGroup;
    const shown = !!g && g.active === sv.tab;
    if (shown) this._hideSideView();
    sv.tab.doc = doc;
    if (shown && g) {
      g.active = null;
      await this._activateGroupTab(sv.tab);
    } else {
      this._renderTabs();
    }
  }

  /**
   * Build the right group's sidebar, closed to start.
   * @param {ScribeViewer} viewer
   * @param {HTMLDivElement} body
   * @returns {GroupSidebar}
   */
  _buildGroupSidebar(viewer, body) {
    /** @type {GroupSidebar} */
    const side = {
      thumbnails: null, bookmarks: null, comments: null, tabsElem: null, tabElems: {}, active: null, last: 'thumbnails', anim: null, resizeBounds: null, width: 0, bodyH: 0,
    };
    if (!this._thumbnailPanel) return side;
    side.thumbnails = createThumbnailPanel(viewer, {
      onSelect: (n) => {
        const item = this._rightGroup?.active;
        if (item?.view?.pane && item.view.goToPage) item.view.goToPage(n);
        else viewer.displayPage(n, true, false);
      },
      onExtract: (pageIndices) => this.newDocumentFromPages(pageIndices, 1),
      onInsertFromFile: (index) => this._pickFilesToInsert(index, 1),
      onPasteRefused: (reason) => this._showToast(reason),
      onResize: (_width, phase) => {
        if (phase === 'start') {
          this._sidebarDragActive = true;
          viewer.startInteractionTextHide();
          return;
        }
        if (phase === 'end') {
          this._sidebarDragActive = false;
          this._relayout();
          viewer.endInteractionTextHide();
          return;
        }
        this._relayout();
      },
    });
    side.thumbnails.setVisible(false);
    if (this._bookmarksPanel) {
      side.bookmarks = createBookmarksPanel(viewer, {
        onNavigate: (dest) => viewer.goToOutlineDest(dest),
        onResize: (w, phase) => this._resizeGroupSidebar(side, w, phase),
        onRenameFocus: () => {},
        onMoveSession: () => {},
      });
      side.bookmarks.setVisible(false);
    }
    if (this._commentsPanel) {
      side.comments = createCommentsPanel(viewer, {
        onNavigate: (dest) => viewer.goToOutlineDest(dest),
        onResize: (w, phase) => this._resizeGroupSidebar(side, w, phase),
        onComposeFocus: () => {},
      });
      side.comments.setVisible(false);
    }
    const built = buildSidebarTabs((key) => groupPanelFor(side, key), (key) => { if (key !== side.active) this._requestGroupSidebar(key); });
    side.tabsElem = built.tabs;
    side.tabElems = built.tabElems;
    body.append(built.tabs);
    for (const key of SIDEBAR_VIEW_KEYS) {
      const panel = groupPanelFor(side, key);
      if (panel) body.append(panel.panelElem);
    }
    return side;
  }

  /**
   * Open, switch or close a view of the right group's sidebar.
   * @param {'thumbnails'|'bookmarks'|'comments'} key
   */
  _requestGroupSidebar(key) {
    const g = this._rightGroup;
    if (!g || !g.active || !groupPanelFor(g.side, key)) return;
    const s = g.side;
    const prev = s.active;
    const next = prev === key ? null : key;
    if (next === prev) return;
    s.active = next;
    if (next) s.last = next;
    this._transitionSidebar(prev, next, this._groupSide(g));
    this._syncSidebarControls();
  }

  /**
   * Apply a resize dragged from the right group's bookmarks or comments view, keeping its views one shared width.
   * @param {GroupSidebar} side
   * @param {number} desiredWidth
   * @param {'start'|'move'|'end'} phase
   */
  _resizeGroupSidebar(side, desiredWidth, phase) {
    if (!side.thumbnails || !side.bookmarks) return;
    if (phase === 'start') {
      side.resizeBounds = side.thumbnails.getResizeBounds();
      this._sidebarDragActive = true;
      return;
    }
    if (phase === 'end') {
      const applied = side.thumbnails.setWidth(desiredWidth);
      side.bookmarks.panelElem.style.width = `${applied}px`;
      if (side.comments) side.comments.panelElem.style.width = `${applied}px`;
      side.resizeBounds = null;
      this._sidebarDragActive = false;
      this._relayout();
      return;
    }
    const b = side.resizeBounds;
    const applied = b ? Math.max(b.min, Math.min(b.max, desiredWidth)) : desiredWidth;
    side.bookmarks.panelElem.style.width = `${applied}px`;
    if (side.comments) side.comments.panelElem.style.width = `${applied}px`;
    this._relayout();
  }

  /**
   * Rebuild the right group's sidebar views for the document the group now shows, hiding the views the document has nothing for.
   * @param {NonNullable<ScribePDFViewer['_rightGroup']>} g
   * @param {number} pageIndex
   */
  _syncGroupSidebarDoc(g, pageIndex) {
    const s = g.side;
    if (!s.thumbnails) return;
    const { doc } = g.viewer;
    s.thumbnails.rebuild(pageIndex);
    if (s.bookmarks) {
      s.bookmarks.rebuild();
      s.bookmarks.toggleElem.style.display = (doc && doc.outline && doc.outline.length) ? '' : 'none';
    }
    if (s.comments) {
      s.comments.rebuild();
      const hasComments = !!doc && ((doc.annotations && doc.annotations.pages) || []).some((p) => (p || []).some((a) => a.comment || a.type === 'text'));
      s.comments.toggleElem.style.display = hasComments ? '' : 'none';
    }
    const open = groupPanelFor(s, s.active);
    if (open && open.toggleElem.style.display === 'none' && s.thumbnails) {
      open.setVisible(false);
      s.active = 'thumbnails';
      s.thumbnails.setVisible(true);
      this._relayout();
    }
    this._syncSidebarControls();
  }

  /**
   * @returns {SidebarDrive}
   */
  _laneSide() {
    const self = this;
    return {
      panelFor: (key) => this._panelFor(key),
      thumbnails: this._thumbnailPanel,
      strip: this._phoneUi ? null : this._sidebarTabsElem,
      get anim() { return self._sidebarAnim; },
      set anim(v) { self._sidebarAnim = v; },
      // Each frame runs `_relayout` at that frame's inset, so the group to the right moves with the slide.
      setInset: (raw) => this._relayout({ inset: raw }),
      relayout: () => this._relayout(),
    };
  }

  /**
   * @param {NonNullable<ScribePDFViewer['_rightGroup']>} g
   * @returns {SidebarDrive}
   */
  _groupSide(g) {
    const s = g.side;
    return {
      panelFor: (key) => groupPanelFor(s, key),
      thumbnails: s.thumbnails,
      strip: s.tabsElem,
      get anim() { return s.anim; },
      set anim(v) { s.anim = v; },
      setInset: (raw) => {
        const inset = Math.min(Math.max(0, raw), Math.max(0, s.width - 80));
        const gsc = g.viewer.scrollContainer;
        const scrollBefore = gsc.scrollTop;
        gsc.style.marginLeft = `${inset}px`;
        g.viewer.resize(s.width - 1 - inset, s.bodyH);
        this._refitAuto(g.viewer, scrollBefore);
      },
      relayout: () => this._relayout(),
    };
  }

  /**
   * Show a warning over the group to the right, or clear it.
   * @param {?string} text
   * @param {string} [title] - The full account, for the strip's tooltip.
   */
  _setGroupNotice(text, title = '') {
    const g = this._rightGroup;
    if (!g) return;
    g.noticeText.textContent = text || '';
    g.notice.title = title;
    g.notice.style.display = text ? '' : 'none';
    this._relayout();
  }

  /**
   * @param {0|1} n
   */
  _setActiveGroup(n) {
    const g = this._rightGroup;
    const next = n === 1 && g ? 1 : 0;
    const changed = next !== this._activeGroup;
    this._activeGroup = next;
    this._tabStripElem?.classList.toggle('scribe-group-inactive', next === 1);
    if (g) g.strip.tabStripElem.classList.toggle('scribe-group-inactive', next === 0);
    if (changed) {
      this._rebindTools();
      this._searchBar?.rebind(this._activeViewer()).catch(() => {});
      this._syncUndoState();
      // A key pressed with nothing focused goes to the runtime's active viewer.
      // Clicking a rail or menu outside both viewers does not update it, so without this the key would go to the previous group.
      const keyViewer = getActiveViewer();
      if (keyViewer && (keyViewer === this.scribe || keyViewer === g?.viewer)) setActiveViewer(this._activeViewer());
    }
    this._syncFrontSurface();
    this._syncPageBox();
    this._syncDocGatedControls();
    this._syncSidebarControls();
    this._announceActiveDoc();
    if (changed) {
      const sc = next === 1 ? g?.viewer.scrollContainer : (this.doc ? this.scribe.scrollContainer : null);
      if (sc && !sc.contains(document.activeElement)) sc.focus({ preventScroll: true });
    }
  }

  _activeViewer() {
    return this._activeGroup === 1 && this._rightGroup ? this._rightGroup.viewer : this.scribe;
  }

  /**
   * @param {{installBehaviors: (viewer?: ScribeViewer) => (() => void)}} tool
   */
  _bindTool(tool, { follows = false } = {}) {
    this._toolBindings.push({ tool, follows, teardown: tool.installBehaviors(this._activeViewer()) });
  }

  /** Rebind tools marked `follows` to the active viewer. */
  _rebindTools() {
    const viewer = this._activeViewer();
    for (const b of this._toolBindings) {
      if (!b.follows) continue;
      b.teardown();
      b.teardown = b.tool.installBehaviors(viewer);
    }
  }

  /**
   * A stand-in for the active group's viewer, for controls built once.
   * Each call and each read goes to that group's viewer at that moment.
   * @returns {ScribeViewer}
   */
  _barViewer() {
    const proxy = new Proxy({}, {
      get: (_, prop) => {
        const v = /** @type {any} */ (this._activeViewer());
        const val = v[prop];
        return typeof val === 'function' ? val.bind(v) : val;
      },
    });
    return /** @type {ScribeViewer} */ (/** @type {unknown} */ (proxy));
  }

  /**
   * The group an open aimed at `g` lands in.
   * It is the other group while `g` holds a pinned tab and the other does not, since a pinned tab keeps its group's view.
   * A content-editing mode under way on the lane's active tab counts as a pin, and a mode's second view does unless `views` is false.
   * @param {number} g
   * @param {{views?: boolean}} [opts]
   * @returns {number}
   */
  _openTarget(g, { views = true } = {}) {
    if (!this._rightGroup) return 0;
    const active = this._activeTab >= 0 ? this._tabs[this._activeTab] : null;
    const editing = !!active?.mode && this._modes.edits(active.mode) && this._modes.current() === active.mode;
    const anchoredIn = (n) => this._tabs.some((t) => (t.group || 0) === n && (t.anchored || (editing && t === active)) && (views || !t.view));
    return anchoredIn(g) && !anchoredIn(1 - g) ? 1 - g : g;
  }

  /**
   * @param {Object} doc
   * @returns {?ScribeViewer}
   */
  _viewerShowing(doc) {
    if (this.doc === doc) return this.scribe;
    const g = this._rightGroup;
    return g && g.viewer.doc === doc ? g.viewer : null;
  }

  /** Fill the page box and the count from the active group's document. */
  _syncPageBox() {
    if (!this.pageNumElem || !this.pageCountElem) return;
    const g = this._rightGroup;
    // A pane view shows the lane's document at the lane's place, so the box reads the lane.
    if (this._activeGroup === 1 && g && !g.active?.view?.pane) {
      const doc = g.active ? g.viewer.doc : null;
      if (document.activeElement !== this.pageNumElem) this.pageNumElem.value = doc ? String(doc.pageMetrics.length === 0 ? 0 : g.viewer.state.cp.n + 1) : '';
      this.pageCountElem.textContent = doc ? String(doc.inputData.pageCount) : '';
      return;
    }
    this._syncPageNumDisplay();
    this.pageCountElem.textContent = this.doc ? String(this.doc.inputData.pageCount) : '';
  }

  /**
   * @param {0|1} group
   * @returns {Array<Object>}
   */
  _groupTabs(group) {
    return this._tabs.filter((t) => (t.group || 0) === group);
  }

  /**
   * The index in `_tabs` of a group's strip index `i`, or -1.
   * @param {0|1} group
   * @param {number} i
   */
  _tabIndex(group, i) {
    const t = this._groupTabs(group)[i];
    return t ? this._tabs.indexOf(t) : -1;
  }

  /**
   * @param {Object} tab
   */
  _stripIndex(tab) {
    return this._groupTabs(tab.group || 0).indexOf(tab);
  }

  /**
   * Show `tab` in the group to the right, at the page it was left on.
   * @param {Object} tab
   */
  async _activateGroupTab(tab) {
    const g = this._rightGroup;
    if (!g || tab.group !== 1 || !this._tabs.includes(tab)) return;
    const prev = g.active;
    if (prev && prev !== tab) {
      if (g.viewer.doc === prev.doc) this._recordTabView(prev, g.viewer);
      // A view item is hidden even when its document has not shown yet, since it can still hold the item it replaced.
      if (prev.view) this._hideSideView();
      else if (g.viewer.doc === prev.doc) Promise.all(this._libraryInstances.map((inst) => inst.saveTabIfDirty(prev))).catch(() => {});
    }
    g.active = tab;
    if (tab.view) tab.lastPage = this.scribe.state.cp.n;
    tab.lastUse = ++this._tabUseCounter;
    this._setGroupNotice(null);
    if (g.viewer.doc === tab.doc) {
      // The document is the one shown, so an address is left for the caller to scroll to.
      // A stale placement must not stop that scroll.
      delete tab.openAddress;
      tab.placedByAddress = false;
      this._renderTabs();
      this._applyTabResourcePolicy();
      // A second view replacing one of the same document finds it shown already, and still has to put the viewer in the view.
      if (tab.view && prev !== tab) await this._showSideView(tab);
      return;
    }
    this._renderTabs();
    g.viewer.doc = tab.doc;
    for (const inst of this._libraryInstances) inst.showingChanged();
    if (this._activeGroup === 1) this._disarmMarkers();
    const pageIndex = Math.min(tab.lastPage || 0, Math.max(0, tab.doc.inputData.pageCount - 1));
    const view = tab.view ? null : this._tabViewAt(tab, pageIndex);
    this._syncGroupSidebarDoc(g, pageIndex);
    // Before the first display, so it renders the warm window.
    this._tierFront(tab.doc, pageIndex);
    // An address places the first display at its passage, so the view never shows the page's top first and then moves.
    const address = tab.openAddress ? scribe.utils.parseDocAddress(tab.openAddress) : null;
    delete tab.openAddress;
    let placed = false;
    if (address) {
      const target = resolveDocAddress(tab.doc.pageStore.pageList(), address);
      if (target.state === 'ok' && target.words.length && this._rightGroup === g && g.viewer.doc === tab.doc) {
        // The address chose this page, so later moves are measured from it.
        this._tierFront(tab.doc, target.pageIndex);
        g.viewer.runSetInitial = true;
        g.viewer._restoreView = view && { ...view, pageY: null };
        const shown = showCitedWords(g.viewer, target.pageIndex, target.words);
        g.viewer._restoreView = null;
        await shown;
        placed = true;
      }
    }
    tab.placedByAddress = placed;
    if (!placed) {
      g.viewer.runSetInitial = true;
      g.viewer._restoreView = view;
      const shown = g.viewer.displayPage(pageIndex, view?.pageY == null, false);
      g.viewer._restoreView = null;
      await shown;
    }
    if (tab.view) {
      await this._showSideView(tab);
      // A second view is not announced to the modes.
      // A view that owns its document still puts a new one in the group viewer, so the gate reads it.
      this._syncDocGatedControls();
      tab.doc.textReady?.then(() => { if (this._rightGroup === g && g.viewer.doc === tab.doc) this._syncDocGatedControls(); }).catch(() => {});
    } else {
      this._groupDocChanged(g, tab.doc);
    }
    this._applyTabResourcePolicy();
    if (this._activeGroup === 1) this._syncPageBox();
    this._announceActiveDoc();
  }

  /**
   * Tell the gate and the modes that the right group's viewer shows `doc`.
   * @param {NonNullable<ScribePDFViewer['_rightGroup']>} g
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   */
  _groupDocChanged(g, doc) {
    this._syncDocGatedControls();
    // An edit mode's selection belongs to the viewer it is installed on, whichever group the mode runs in.
    this._editTextTool?.docChanged?.(g.viewer);
    this._graphicsEditTool?.docChanged?.(g.viewer);
    this._modes.pairChanged().catch(() => {});
    // Deferred text extraction can reveal comments and tables after the load.
    if (doc._textReadySettle && !this._groupTextLandingWatched.has(doc.textReady)) {
      this._groupTextLandingWatched.add(doc.textReady);
      doc.textReady.then(() => {
        if (!(/** @type {typeof doc & ProvisionalDocHooks} */ (doc)).findMatches) syncDocRuns(doc).catch(() => {});
        const shown = this._rightGroup;
        if (!shown || shown.viewer.doc !== doc) return;
        this._syncGroupSidebarDoc(shown, shown.viewer.state.cp.n);
        this._groupDocChanged(shown, doc);
      }).catch(() => {});
    }
  }

  /**
   * Close a tab of the group to the right.
   * The group closes with its last tab.
   * @param {Object} tab
   */
  _closeGroupTab(tab) {
    const g = /** @type {NonNullable<ScribePDFViewer['_rightGroup']>} */ (this._rightGroup);
    const pos = this._groupTabs(1).indexOf(tab);
    this._removeTab(tab);
    // A view item shows the lane's document, which stays open with the lane.
    if (tab.view) this._dropSideView(tab);
    else this._closeTabDoc(tab);
    const rest = this._groupTabs(1);
    if (!rest.length) {
      this._closeGroup();
      return;
    }
    if (g.active === tab) {
      g.active = null;
      this._activateGroupTab(rest[Math.min(pos, rest.length - 1)]).catch(() => {});
    } else {
      this._renderTabs();
    }
  }

  /**
   * Take `tab` out of the tab list, keeping the active tab the same tab at its new index.
   * @param {Object} tab
   */
  _removeTab(tab) {
    const act = this._activeTab >= 0 ? this._tabs[this._activeTab] : null;
    this._tabs.splice(this._tabs.indexOf(tab), 1);
    this._activeTab = act && act !== tab ? this._tabs.indexOf(act) : -1;
  }

  /**
   * Put `tab` into group `group` at strip index `index` of that group, keeping every other tab's order.
   * The lane's active tab stays the active one at its new index; a tab moved out of the lane leaves none active.
   * @param {Object} tab
   * @param {0|1} group
   * @param {number} index - The end of the group when past its last tab.
   */
  _placeInGroup(tab, group, index) {
    const act = this._activeTab >= 0 ? this._tabs[this._activeTab] : null;
    const cur = this._tabs.indexOf(tab);
    if (cur >= 0) this._tabs.splice(cur, 1);
    tab.group = group;
    const list = this._groupTabs(group);
    const before = list[Math.max(0, Math.min(index, list.length))] ?? null;
    if (before) {
      this._tabs.splice(this._tabs.indexOf(before), 0, tab);
    } else {
      const last = list[list.length - 1];
      this._tabs.splice(last ? this._tabs.indexOf(last) + 1 : this._tabs.length, 0, tab);
    }
    this._activeTab = act && (act.group || 0) === 0 ? this._tabs.indexOf(act) : -1;
  }

  /**
   * Reorder a tab within a group's strip.
   * The tab at `from` moves to index `to` of the strip's list without it.
   * @param {0|1} group
   * @param {number} from
   * @param {number} to
   */
  _moveTabWithin(group, from, to) {
    const tab = this._groupTabs(group)[from];
    if (!tab || from === to) return;
    this._placeInGroup(tab, group, to);
    this._renderTabs();
  }

  /**
   * Move `tab` into group `group`, at `index` of that group's strip, and show it there.
   * The group it leaves shows its next tab, else the library or nothing; a group to the right left with no tab closes.
   * @param {Object} tab
   * @param {0|1} group
   * @param {number} [index]
   * @param {{program?: boolean}} [opts] - The program's move leaves the active group as it is.
   */
  async _moveTabToGroup(tab, group, index = Infinity, { program = false } = {}) {
    const to = group === 1 ? 1 : 0;
    if (!this._tabs.includes(tab) || tab.view) return;
    // The lane's only document moved to the right would empty the lane, which closes and takes the document back, so there is nothing to do.
    if (to === 1 && tab.group !== 1 && this._groupTabs(0).length === 1) return;
    if (to === 1 && !this._rightGroup && !this._openGroup({ program })) return;
    if (to === 1 && tab.group !== 1 && tab.mode) {
      if (this._modes.dirty(tab)) {
        const answer = await this._askSession([tab], 'leave');
        if (answer === 'cancel' || !(await this._modes.settleTab(tab, answer))) return;
      } else {
        this._modes.endTab(tab);
      }
      if (!this._tabs.includes(tab)) return;
    }
    const g = this._rightGroup;
    if (tab.group === to) {
      this._moveTabWithin(to, this._groupTabs(to).indexOf(tab), index);
      if (!program) this._setActiveGroup(to);
      return;
    }
    if (to === 1) {
      const lane = this._groupTabs(0);
      const pos = lane.indexOf(tab);
      const wasActive = this._activeTab >= 0 && this._tabs[this._activeTab] === tab;
      if (wasActive) this._recordTabView(tab, this.scribe);
      this._placeInGroup(tab, 1, index);
      if (wasActive) {
        const rest = this._groupTabs(0);
        if (rest.length) {
          await this._activateTab(this._tabs.indexOf(rest[Math.min(pos, rest.length - 1)]), { keepSurface: true });
        } else {
          this.detachDoc({ terminate: false });
          this._modes.laneEmptied();
          (this._returnSurface && this._libraryInstances.includes(this._returnSurface) ? this._returnSurface : this._libraryInstances[0])?.emptied();
        }
      }
      await this._activateGroupTab(tab);
    } else {
      const side = this._groupTabs(1);
      const pos = side.indexOf(tab);
      const wasActive = !!g && g.active === tab;
      if (wasActive && g) {
        this._recordTabView(tab, g.viewer);
        g.active = null;
      }
      this._placeInGroup(tab, 0, index);
      const rest = this._groupTabs(1);
      if (!rest.length) this._closeGroup();
      else if (wasActive) await this._activateGroupTab(rest[Math.min(pos, rest.length - 1)]);
      await this._activateTab(this._tabs.indexOf(tab));
    }
    if (!program) this._setActiveGroup(to);
    this._renderTabs();
  }

  /**
   * The tab strip's callbacks for one group.
   * @param {0|1} group
   */
  _stripConfig(group) {
    // The strip counts its own tabs, so every index is mapped to the group's tab before the shared list is touched.
    const tabAt = (/** @type {number} */ i) => this._groupTabs(group)[i] ?? null;
    const indexOf = (/** @type {Object} */ tab) => this._tabs.indexOf(tab);
    const activeOf = () => (group === 0 ? (this._activeTab >= 0 ? this._tabs[this._activeTab] : null) : (this._rightGroup ? this._rightGroup.active : null));
    return {
      onSelect: (/** @type {number} */ i) => { const t = tabAt(i); if (t) this._activateTab(indexOf(t)); },
      onClose: (/** @type {number} */ i) => { const t = tabAt(i); if (t) this._closeTab(indexOf(t)); },
      onCloseOthers: async (/** @type {number} */ i) => {
        const kept = tabAt(i);
        if (!kept) return;
        // Activate the survivor first, so closing the active tab never loads a document about to be closed too.
        const active = activeOf();
        if (active && active !== kept) await this._activateTab(indexOf(kept), { keepSurface: true });
        this._closeTabs(this._groupTabs(group).reverse().filter((t) => t !== kept)).catch(() => {});
      },
      onCloseAll: () => {
        // The active tab closes last, so closing it never attaches the next tab's document only to close it in turn.
        const active = activeOf();
        const rest = this._groupTabs(group).reverse().filter((t) => t !== active);
        this._closeTabs(active ? [...rest, active] : rest).catch(() => {});
      },
      onMove: (/** @type {number} */ from, /** @type {number} */ to) => this._moveTabWithin(group, from, to),
      onCopyInto: (/** @type {number} */ from, /** @type {number} */ to) => { const t = tabAt(from); if (t) this._library?.copyTabIntoFolder?.(t, this._tabIndex(group, to)); },
      extraMenuItems: (/** @type {number} */ i) => { const t = tabAt(i); return t ? this._tabMenuExtras(t) : []; },
      onKeep: (/** @type {number} */ i) => { const t = tabAt(i); if (t && t.preview) { t.preview = false; this._renderTabs(); } },
      actions: this._stripActions(group),
      onDragOutside: (/** @type {'move'|'drop'|'cancel'} */ phase, /** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ i) => this._tabDragOutside(group, phase, x, y, i),
    };
  }

  /**
   * @param {0|1} group
   * @returns {HTMLElement[]}
   */
  _stripActions(group) {
    /**
     * @param {string} svg
     * @param {string} label
     * @param {() => void} onClick
     */
    const action = (svg, label, onClick) => {
      const btn = document.createElement('span');
      btn.className = 'scribe-tab-action';
      btn.innerHTML = `<span class="scribe-tab-icon">${svg}</span>`;
      btn.role = 'button';
      btn.tabIndex = 0;
      btn.title = label;
      btn.ariaLabel = label;
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => { if (!btn.classList.contains('disabled')) onClick(); });
      btn.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        btn.click();
      });
      return btn;
    };
    if (group === 1) return [action(barIcon('close'), 'Close this group and its tabs', () => this._closeGroup())];
    const split = action(barIcon('split'), `Split view (${shortcutLabel('\\')})`, () => this._openGroup());
    this._splitBtns.push(split);
    return [split];
  }

  /**
   * The rows after the standard ones in a tab's context menu.
   * @param {Object} tab
   * @returns {Array<{label?: string, onPick?: () => void, disabled?: boolean, sep?: boolean}>}
   */
  _tabMenuExtras(tab) {
    /** @type {Array<{label?: string, onPick?: () => void, disabled?: boolean, sep?: boolean}>} */
    const rows = [];
    if (tab.view) return rows;
    const stuck = tab.group !== 1 && this._groupTabs(0).length === 1;
    if (!this._phoneUi) rows.push({ label: tab.anchored ? 'Unpin' : 'Pin: keep it in view', onPick: () => { tab.anchored = !tab.anchored; this._renderTabs(); } });
    if (this._phoneUi) {
      // The phone has one group.
    } else if (this._rightGroup) {
      rows.push({ label: tab.group === 1 ? 'Move to the Left' : 'Move to the Right', disabled: stuck, onPick: () => { this._moveTabToGroup(tab, tab.group === 1 ? 0 : 1).catch(() => {}); } });
    } else {
      rows.push({ label: 'Move to the Right', disabled: stuck, onPick: () => { this._moveTabToGroup(tab, 1).catch(() => {}); } });
    }
    if (tab.preview) rows.push({ label: 'Keep Open', onPick: () => { tab.preview = false; this._renderTabs(); } });
    const lib = this._library;
    if (lib?.connected?.()) {
      if (lib.ownsTab?.(tab)) {
        if (lib.showTab) rows.push({ sep: true }, { label: 'Show in Folder', onPick: () => lib.showTab?.(tab) });
        const fileManagerRow = lib.fileManagerRow?.(tab);
        if (fileManagerRow) rows.push(fileManagerRow);
      } else if (lib.copyTabIntoFolder && tab.draftOwner == null) {
        rows.push({ sep: true }, { label: `Copy into ${lib.folderName?.() || 'Folder'}`, onPick: () => lib.copyTabIntoFolder?.(tab, null) });
      }
    }
    return rows;
  }

  /**
   * Where a drop at a client point would land.
   * A tab lands on the other group's strip or its body; a card lands on either group.
   * With one group, the right half of the lane splits the window, unless the lane is too narrow to hold two groups.
   * The lane's only document has no place on the right.
   * @param {number} x
   * @param {number} y
   * @param {?Object} tab - The dragged tab, or the tab a dragged card's document is open in, if any.
   * @param {'tab'|'card'} what - A card over a library that fills the window is the library's to place.
   * @returns {?{kind: 'split'|'strip'|'body', group: 0|1, index: number, ix?: number, rect: {left: number, top: number, width: number, height: number, right: number, bottom: number}}}
   */
  _dropTargetAt(x, y, tab, what) {
    const g = this._rightGroup;
    if (what === 'card' && this._frontSurface()) return null;
    const root = this.pdfViewerElem.getBoundingClientRect();
    /** @param {{left: number, top: number, width: number, height: number}} b */
    const box = (b) => ({
      left: root.left + b.left, top: root.top + b.top, width: b.width, height: b.height, right: root.left + b.left + b.width, bottom: root.top + b.top + b.height,
    });
    /** @param {{left: number, top: number, right: number, bottom: number}} r */
    const inRect = (r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    const lane = this._laneBox ? box(this._laneBox) : null;
    const stuck = !!tab && tab.group !== 1 && this._groupTabs(0).length === 1;
    if (!g) {
      if (!lane || this._phoneUi || !inRect(lane)) return null;
      if (!stuck && lane.width >= 2 * GROUP_MIN_WIDTH && x > lane.left + lane.width / 2) {
        const half = {
          left: this._laneBox.left + this._laneBox.width / 2, top: this._laneBox.top, width: this._laneBox.width / 2, height: this._laneBox.height,
        };
        return {
          kind: 'split', group: 1, index: 0, rect: box(half),
        };
      }
      return what === 'card' ? {
        kind: 'body', group: 0, index: Infinity, rect: lane,
      } : null;
    }
    /** @type {Array<0|1>} */
    const targets = what === 'card' ? [1, 0] : [tab?.group === 1 ? 0 : 1];
    for (const target of targets) {
      if (target === 1 && stuck) continue;
      const stripEl = target === 1 ? g.strip.tabStripElem : this._tabStripElem;
      if (stripEl) {
        const sr = stripEl.getBoundingClientRect();
        if (inRect(sr)) {
          const tabs = /** @type {HTMLElement[]} */ ([...stripEl.querySelectorAll('.scribe-tab-lane .scribe-tab')]);
          let index = tabs.length;
          let ix = tabs.length ? tabs[tabs.length - 1].getBoundingClientRect().right : (stripEl.querySelector('.scribe-tab-lane')?.getBoundingClientRect().left ?? x);
          for (let k = 0; k < tabs.length; k++) {
            const r = tabs[k].getBoundingClientRect();
            if (x < r.left + r.width / 2) {
              index = k;
              ix = r.left;
              break;
            }
          }
          return {
            kind: 'strip', group: target, index, ix, rect: sr,
          };
        }
      }
      const bodyRect = target === 1 ? g.body.getBoundingClientRect() : lane;
      if (bodyRect && inRect(bodyRect)) {
        return {
          kind: 'body', group: target, index: Infinity, rect: bodyRect,
        };
      }
    }
    return null;
  }

  /**
   * Handle a tab of group `fromGroup` dragged past its strip.
   * @param {0|1} fromGroup
   * @param {'move'|'drop'|'cancel'} phase
   * @param {number} x
   * @param {number} y
   * @param {number} i - The strip index of the dragged tab.
   * @returns {boolean} Whether the point is a target of the app's; a `drop` answered true is applied here.
   */
  _tabDragOutside(fromGroup, phase, x, y, i) {
    if (phase === 'cancel') {
      this._hideDropTarget();
      return false;
    }
    const tab = this._groupTabs(fromGroup)[i];
    const target = tab ? this._dropTargetAt(x, y, tab, 'tab') : null;
    if (phase === 'move') {
      this._showDropTarget(target, tab ? tab.name : '', x, y, 'tab');
      return !!target;
    }
    this._hideDropTarget();
    if (!target || !tab) return false;
    this._moveTabToGroup(tab, target.group, target.index).catch(() => {});
    return true;
  }

  /**
   * Handle a library card dragged out of the folder.
   * @param {'move'|'drop'|'cancel'} phase
   * @param {number} x
   * @param {number} y
   * @param {string} label
   * @param {?Object} tab - The tab the card's document is open in, if any.
   * @returns {?{group: 0|1, rect: {left: number, top: number, width: number, height: number}}} The target on a move or a drop, for the document library to act on.
   */
  _cardDragTarget(phase, x, y, label, tab) {
    if (phase === 'cancel') {
      this._hideDropTarget();
      return null;
    }
    const target = this._dropTargetAt(x, y, tab, 'card');
    if (phase === 'move') this._showDropTarget(target, label, x, y, 'card');
    else this._hideDropTarget(!!target);
    return target ? { group: target.group, rect: target.rect } : null;
  }

  /**
   * Draw the drop target for a drag.
   * @param {?{kind: 'split'|'strip'|'body', ix?: number, rect: {left: number, top: number, width: number, height: number}, text?: string, icon?: string}} target
   *   `text` and `icon`, when given, are the area's label and its glyph's SVG markup.
   * @param {string} label
   * @param {number} x
   * @param {number} y
   * @param {'tab'|'card'} kind - A dragged file is drawn as a card.
   */
  _showDropTarget(target, label, x, y, kind) {
    if (!target) {
      this._hideDropTarget();
      return;
    }
    const root = this.pdfViewerElem.getBoundingClientRect();
    // A drag that starts while the last drop's target is still fading out takes the target back at full strength.
    this._dropFade?.cancel();
    this._dropFade = null;
    if (!this._dropOverlay) {
      const ov = document.createElement('div');
      ov.className = 'scribe-group-drop';
      ov.innerHTML = '<div class="scribe-drag-frame"></div><div class="scribe-drag-pill"><span class="scribe-tab-icon"></span><span></span></div>';
      const ins = document.createElement('div');
      ins.className = 'scribe-group-drop-ins';
      const chip = document.createElement('div');
      chip.className = 'scribe-tab-ghost';
      chip.innerHTML = `<span class="scribe-tab-icon">${barIcon('book')}</span><span class="scribe-tab-name"></span>`;
      this.pdfViewerElem.append(ov, ins, chip);
      this._dropOverlay = ov;
      this._dropIns = ins;
      this._dragChip = chip;
    }
    const ov = this._dropOverlay;
    const ins = /** @type {HTMLDivElement} */ (this._dropIns);
    const chip = /** @type {HTMLDivElement} */ (this._dragChip);
    if (target.kind === 'strip') {
      ov.style.display = 'none';
      Object.assign(ins.style, {
        display: '', left: `${(target.ix ?? x) - root.left - 1}px`, top: `${target.rect.top - root.top + 4}px`, height: `${target.rect.height - 8}px`,
      });
    } else {
      ins.style.display = 'none';
      const r = target.rect;
      Object.assign(ov.style, {
        display: '', left: `${r.left - root.left}px`, top: `${r.top - root.top}px`, width: `${r.width}px`, height: `${r.height}px`,
      });
      const split = target.kind === 'split';
      let text;
      if (target.text) ({ text } = target);
      else if (split) text = kind === 'tab' ? 'Split right' : 'Open to the right';
      else text = kind === 'tab' ? 'Move here' : 'Open here';
      /** @type {HTMLElement} */ (ov.querySelector('.scribe-drag-pill span:last-child')).textContent = text;
      /** @type {HTMLElement} */ (ov.querySelector('.scribe-drag-pill .scribe-tab-icon')).innerHTML = target.icon ?? (split ? barIcon('split') : barIcon('book'));
    }
    if (kind === 'tab') {
      /** @type {HTMLElement} */ (chip.querySelector('.scribe-tab-name')).textContent = label;
      Object.assign(chip.style, { display: '', left: `${x + 12}px`, top: `${y + 10}px` });
    } else {
      chip.style.display = 'none';
    }
  }

  /**
   * Take the drop target off the screen.
   * @param {boolean} [fade] - Fade the area's wash, frame and label out.
   */
  _hideDropTarget(fade = false) {
    for (const el of [this._dropIns, this._dragChip]) if (el) el.style.display = 'none';
    const ov = this._dropOverlay;
    if (!ov) return;
    this._dropFade?.cancel();
    this._dropFade = null;
    if (!fade || ov.style.display === 'none' || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      ov.style.display = 'none';
      return;
    }
    const anim = ov.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, easing: 'ease-out' });
    this._dropFade = anim;
    anim.finished.then(() => {
      if (this._dropFade !== anim) return;
      this._dropFade = null;
      ov.style.display = 'none';
    }, () => {});
  }

  /**
   * Move tab `from` to index `to` of the list without it.
   * The active document stays active.
   * @param {number} from
   * @param {number} to
   */
  _moveTab(from, to) {
    if (from < 0 || from >= this._tabs.length || from === to) return;
    const active = this._activeTab >= 0 ? this._tabs[this._activeTab] : null;
    const [tab] = this._tabs.splice(from, 1);
    this._tabs.splice(Math.max(0, Math.min(to, this._tabs.length)), 0, tab);
    if (active) this._activeTab = this._tabs.indexOf(active);
    this._renderTabs();
  }

  /** Re-render both tab strips and toggle the lane strip's visibility. */
  _renderTabs() {
    const g = this._rightGroup;
    // The phone shows the strip from the second document; the desktop strip carries the Split view button, so it shows from the first.
    const minTabs = this._phoneUi ? 2 : 1;
    this._setTabStripVisible(!!g || this._tabs.length >= minTabs);
    const folder = this._library?.connected?.() ? this._library : null;
    const lane = this._groupTabs(0);
    const activeTab = this._activeTab >= 0 ? this._tabs[this._activeTab] : null;
    const active = activeTab ? lane.indexOf(activeTab) : -1;
    for (const t of lane) t.unsaved = this._modes.dirty(t);
    if (this._tabStrip) this._tabStrip.render(lane, active, { grouped: !!folder, inGroup: (t) => !!folder?.ownsTab?.(t) });
    if (g) {
      const side = this._groupTabs(1);
      const laneName = (this._activeTab >= 0 ? this._tabs[this._activeTab]?.name : null) || '';
      for (const t of side) if (t.view) t.sub = laneName;
      const lone = side.length === 1 && !!side[0].view;
      const closeAction = g.strip.tabStripElem.querySelector('.scribe-tab-action');
      if (closeAction) {
        closeAction.title = lone ? 'Close this view' : 'Close this group and its tabs';
        closeAction.ariaLabel = closeAction.title;
      }
      g.strip.render(side, g.active ? side.indexOf(g.active) : -1, { grouped: false, inGroup: () => false });
      g.empty.style.display = g.active ? 'none' : '';
    }
    for (const btn of this._splitBtns) btn.style.display = (g || this._phoneUi) ? 'none' : '';
    if (this._editEnabled) this._updateSplitButton();
    // Every tab mutation passes through here, so this is where the embedding page learns which document is active.
    this._announceActiveDoc();
    // The Close Folder commands count the folder's open documents in their labels, so a desktop shell relearns the count on every strip change.
    this._notifyMenuState();
  }

  /** Tell the embedding page which document is active. */
  _announceActiveDoc() {
    const activeName = this._frontSurface() ? null : this._shownName();
    if (activeName === this._announcedDocName) return;
    this._announcedDocName = activeName;
    this.container.dispatchEvent(new CustomEvent('scribe-active-doc-change', { detail: { name: activeName } }));
  }

  /**
   * Show or hide the tab strip, relaying out the canvas so the strip never overlaps page content.
   * @param {boolean} visible
   */
  _setTabStripVisible(visible) {
    if (this._tabStripVisible === visible || !this._tabStripElem) return;
    this._tabStripVisible = visible;
    this._tabStripElem.style.display = visible ? '' : 'none';
    this._relayout();
  }

  /**
   * Fit the bar to its width, preserving the centered viewing cluster's separation from the edge clusters.
   * The rotate pair sheds when the air runs out.
   */
  _syncModeOverflow() {
    // The phone layout hides the bar, so nothing overflows.
    if (this._phoneUi || !this.toolbarElem) return;
    // The air a truly centered viewing cluster would keep from the nearer edge cluster.
    // The edge zones stretch to fill the bar, so their contents are measured rather than their boxes.
    const air = () => {
      const bar = this.toolbarElem.clientWidth;
      const center = this._toolbarButtonsElem ? this._toolbarButtonsElem.offsetWidth : 0;
      const sLast = this.toolbarElemStart.lastElementChild;
      const startW = sLast ? sLast.getBoundingClientRect().right - this.toolbarElemStart.getBoundingClientRect().left : 0;
      const eFirst = this.toolbarElemEnd.firstElementChild;
      const endW = eFirst ? this.toolbarElemEnd.getBoundingClientRect().right - eFirst.getBoundingClientRect().left : 0;
      return (bar - center) / 2 - Math.max(startW, endW);
    };
    if (this._rotateControls) {
      this._rotateControls.style.display = '';
      if (this._sepBeforeRotate) this._sepBeforeRotate.style.display = '';
      if (air() < ROTATE_MIN_AIR) {
        this._rotateControls.style.display = 'none';
        if (this._sepBeforeRotate) this._sepBeforeRotate.style.display = 'none';
      }
    }
    // The mode drop-down keeps one fixed width at every bar width, so the overflow fit leaves it alone.
    // The exception: a control composed while the library view hid the bar measured zero and is unpinned, so the first sync that sees it laid out re-measures it.
    if (this._modeTrackWrap && this._modeTrackEl && !this._modeTrackEl.style.width && this._modeTrackWrap.offsetWidth) {
      this._syncModeTrackValue();
    }
  }

  /**
   * Height of the fixed top bars (the toolbar and the tab strip when visible), in px.
   * Both banners are excluded: the message banner floats over the document area, and the mode banner's band is reserved by the document's own top inset in `_relayout`.
   * @returns {number}
   */
  _topBarsHeight() {
    // The strip's bottom border lies outside its band, so the document starts a pixel lower than the band's height says.
    return (this._phoneUi ? 0 : this.toolbarHeight)
      + (this._tabStripVisible ? TAB_STRIP_HEIGHT + 1 : 0);
  }

  /**
   * Viewport rects of the visible top bars, banners, sidebar tab strip, and open panel headers.
   * @returns {DOMRect[]}
   */
  _barRects() {
    const root = this.pdfViewerElem.getBoundingClientRect();
    const rects = [new DOMRect(root.left, root.top, root.width, this._topBarsHeight())];
    const bars = [this._sidebarTabsElem, this._modeBanner, this._recognizePrompt, this._banner,
      ...this.pdfViewerElem.querySelectorAll('.scribe-am-hd, .scribe-am-strip, .scribe-bm-hd, .scribe-cm-hd')];
    for (const el of bars) {
      const r = el?.getBoundingClientRect();
      if (r && r.width > 0 && r.height > 0) rects.push(r);
    }
    return rects;
  }

  /** The width of the Library column at the window's left edge, 0 while it is not shown. */
  _columnWidth() {
    if (this._phoneUi) return 0;
    for (const inst of this._libraryInstances) {
      const w = inst.columnWidth?.();
      if (w) return w;
    }
    return 0;
  }

  /** Stack the mode banner, recognition prompt, and message banner across the top of the document area. */
  _positionBanners() {
    const top = this._topBarsHeight();
    const phone = this._phoneUi;
    const am = this._automatePanel;
    const panelOpen = !phone && !!am?.isOpen();
    const panelW = panelOpen ? am.width : 0;
    const g = this._rightGroup;
    const colW = this._columnWidth();
    const modeShown = !!this._modeBanner && this._modeBanner.style.display !== 'none';
    const modeH = modeShown ? MODE_BANNER_HEIGHT : 0;
    const promptH = this._recognizePromptOn ? MODE_BANNER_HEIGHT : 0;
    const messageH = (this._banner && this._banner.style.display !== 'none') ? MESSAGE_BANNER_HEIGHT : 0;
    const laneLeft = phone ? 0 : (this._laneBox ? this._laneBox.left : colW);
    const modeLeft = !phone && this._editPagesTool?.isActive() ? colW : laneLeft;
    // One bar cannot reach a mode-owned panel across a reference document the mode leaves uncovered, so the panel keeps its own header then.
    const coversGroup = !g || this._bannerCoversGroup();
    const unified = modeShown && panelOpen && am.ownedView() !== null && coversGroup;
    const groupW = g ? this._groupW : 0;
    const modeRight = (unified ? 0 : panelW) + (coversGroup ? 0 : groupW);
    const promptRight = panelW + groupW;
    // Match the right edge of the banner directly above so the message banner never extends over a pane that banner left uncovered.
    const messageRight = this._recognizePromptOn ? promptRight : (modeShown ? modeRight : panelW);
    if (this._modeBanner) Object.assign(this._modeBanner.style, { top: `${top}px`, right: `${modeRight}px`, left: `${modeLeft}px` });
    if (this._recognizePrompt) Object.assign(this._recognizePrompt.style, { top: `${top + modeH}px`, right: `${promptRight}px`, left: `${laneLeft}px` });
    if (this._banner) Object.assign(this._banner.style, { top: `${top + modeH + promptH}px`, right: `${messageRight}px`, left: `${laneLeft}px` });
    const bandsH = modeH + promptH + messageH;
    if (this._searchBar) this._searchBar.findGroupElem.style.top = (bandsH && !phone) ? `calc(100% + ${(top - this.toolbarHeight) + bandsH + 6}px)` : '';
    if (am && !phone) {
      am.setUnified(unified);
      const shift = unified ? modeH + (messageH && !this._recognizePromptOn ? messageH : 0) : 0;
      am.panelElem.style.top = `${top + shift}px`;
      am.panelElem.style.height = `${this._height - top - shift}px`;
    }
    this._shedModeBanner();
  }

  /** Whether the mode banner also covers the right group. */
  _bannerCoversGroup() {
    const g = this._rightGroup;
    if (!g) return false;
    const key = this._modes.current() || this._modes.activeRecord()?.mode || null;
    return key === 'compare' || !!g.active?.view;
  }

  /**
   * Height of the fixed bottom bars (the phone dock plus the visible companion strip), in px, 0 outside the phone layout.
   * @returns {number}
   */
  _bottomBarsHeight() {
    if (!this._phoneUi || !this._dockElem) return 0;
    // Before the component is attached the dock has no layout yet; 56 is its safe-area-free height.
    const dock = this._dockElem.offsetHeight || 56;
    const vbar = this._vbarElem && this._vbarElem.classList.contains('on') && !this._phoneLineEditing
      ? this._vbarElem.offsetHeight : 0;
    // The companion strip sits above the dock while visible, so the document insets above it too.
    // It stands down entirely during a line edit, where the keyboard owns the bottom of the screen.
    // The verb bar takes over the palette's slot while a Fill & Sign item is picked, so only one of the two counts.
    const fsPal = this._fsBarOn && this._fillSignTool && !vbar ? this._fillSignTool.paletteElem() : null;
    const fsBar = fsPal ? fsPal.offsetHeight || 52 : 0;
    const cs = this._companionStrip;
    const strip = cs && cs.stripElem.classList.contains('on') && !cs.isTucked() && !this._stripDragLayout
      && !this._phoneLineEditing
      ? cs.stripElem.offsetHeight : 0;
    return dock + vbar + fsBar + strip;
  }

  /**
   * Bottom inset for the document area, in px: the fixed bottom bars, grown to the open sheet's top edge in the phone layout.
   * @returns {number}
   */
  _docBottomInset() {
    // While a line edit is open the editing bar rides the keyboard's top edge, and the document keeps clear of both.
    if (this._phoneUi && this._phoneLineEditing && this._dockElem) {
      const barH = this._vbarElem ? this._vbarElem.offsetHeight || 52 : 52;
      return Math.max(this._bottomBarsHeight(), (this._kbInset || 0) + barH);
    }
    if (this._phoneUi && this._sheetOpen && this._sheetElem && this._dockElem) {
      if (this._sheetDragLayout) return this._bottomBarsHeight();
      const dockH = this._dockElem.offsetHeight || 56;
      // Capped at half the viewport so a full-height sheet tucks the page behind it rather than squeezing it to nothing.
      const sheetH = Math.min(this._sheetElem.getBoundingClientRect().height, Math.round(this._height * 0.5));
      return dockH + sheetH;
    }
    return this._bottomBarsHeight();
  }

  /**
   * Lazily build the message layer inside the viewer root: a bottom toast stack and a top banner strip.
   */
  _ensureMessageLayer() {
    if (this._toastStack) return;
    const stack = document.createElement('div');
    stack.className = 'scribe-toast-stack';
    this.pdfViewerElem.appendChild(stack);
    this._toastStack = stack;

    const banner = document.createElement('div');
    banner.className = 'scribe-banner';
    banner.style.display = 'none';
    this.pdfViewerElem.appendChild(banner);
    this._banner = banner;
  }

  /**
   * Show a transient toast.
   * Use when the user is looking and the failure is self-evident (a file didn't open, an export didn't download): the message only adds context, so it auto-dismisses and never blocks.
   * Never a modal.
   * @param {string} message
   * @param {object} [options]
   * @param {string} [options.actionLabel] - Label for an inline action button.
   * @param {() => void} [options.onAction] - Runs when the action button is pressed; the toast then dismisses.
   */
  _showToast(message, { actionLabel, onAction } = {}) {
    this._ensureMessageLayer();
    const toast = document.createElement('div');
    toast.className = 'scribe-toast';
    toast.setAttribute('role', 'status');
    toast.textContent = message;
    let gone = false;
    const dismiss = () => {
      if (gone) return;
      gone = true;
      toast.classList.add('leaving');
      setTimeout(() => toast.remove(), 200);
    };
    if (actionLabel && onAction) {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'scribe-toast-action';
      actionBtn.textContent = actionLabel;
      actionBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onAction();
        dismiss();
      });
      toast.appendChild(actionBtn);
    }
    toast.addEventListener('click', dismiss);
    this._toastStack.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('shown'));
    setTimeout(dismiss, actionLabel ? 8000 : 6000);
  }

  /**
   * Show a persistent, dismissible banner over the top of the document area.
   * Use when the user may be away from the screen or the failure is not self-evident (e.g. recognition failed while they stepped away): it waits to be acknowledged rather than auto-dismissing.
   * Only one banner shows at a time, so a new message replaces the current one.
   * @param {string} message
   * @param {Object} [options]
   * @param {'danger'|'warn'} [options.kind] - Red for a failure (the default), yellow for something done to the document that the user should know about.
   * @param {string} [options.lead] - Bold lead-in before the message.
   * @param {Object} [options.owner] - The tab this banner belongs to, when it is that tab's notice rather than a viewer-wide message.
   * @param {Array<{label: string, onClick: () => void}>} [options.actions] - Action buttons placed before Dismiss, without auto-dismissing the banner on click.
   */
  _showBanner(message, {
    kind = 'danger', lead = '', owner = null, actions = [],
  } = {}) {
    this._ensureMessageLayer();
    this._banner.textContent = '';
    this._banner.classList.toggle('warn', kind === 'warn');
    this._bannerOwner = owner;
    const text = document.createElement('span');
    text.className = 'scribe-banner-text';
    if (lead) {
      const b = document.createElement('b');
      b.textContent = lead;
      text.append(b, ` — ${message}`);
    } else {
      text.textContent = message;
    }
    const close = document.createElement('button');
    close.className = 'scribe-banner-close';
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss');
    close.innerHTML = BANNER_CLOSE_SVG;
    close.addEventListener('click', () => this._hideBanner());
    this._banner.append(text, ...actions.map(({ label, onClick }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'scribe-banner-action';
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      return btn;
    }), close);
    this._banner.style.display = 'flex';
    this._positionBanners();
  }

  /**
   * Hide the message banner and give back the space the banner stack reserved for it.
   * A tab's notice dismissed this way does not come back when the tab is next activated.
   */
  _hideBanner() {
    if (!this._banner) return;
    if (this._bannerOwner) this._bannerOwner.notice = null;
    this._bannerOwner = null;
    this._banner.style.display = 'none';
    this._positionBanners();
  }

  /**
   * Show a message in the document area in place of a document, or replace the one showing.
   * Use when nothing is open and the explanation is the only content the area can hold, as for a host bound to one file that could not be opened.
   * It stays until a document opens or `_hidePaneMessage` runs.
   * @param {object} [options]
   * @param {string} [options.title] - Bold first line.
   * @param {string} [options.text] - The reason, under the title.
   * @param {string} [options.hint] - What happens next, under the reason.
   * @param {string} [options.actionLabel] - Label for an inline action button.
   * @param {() => void} [options.onAction] - Runs when the action button is pressed.
   * @param {boolean} [options.busy] - Show the Opening spinner with `text` as its label instead of a message.
   */
  _showPaneMessage({
    title = '', text = '', hint = '', actionLabel, onAction, busy = false,
  } = {}) {
    if (!this._paneMsg) {
      const el = document.createElement('div');
      el.className = 'scribe-pane-msg';
      el.setAttribute('role', 'status');
      this.pdfViewerElem.appendChild(el);
      this._paneMsg = el;
    }
    const el = this._paneMsg;
    el.textContent = '';
    const body = document.createElement('div');
    body.className = busy ? 'scribe-pane-msg-body scribe-pane-msg-busy' : 'scribe-pane-msg-body';
    if (busy) {
      const spinner = document.createElement('div');
      spinner.className = 'scribe-drop-spinner';
      const label = document.createElement('div');
      label.className = 'scribe-drop-loading-text';
      label.textContent = text;
      body.append(spinner, label);
    } else {
      for (const [cls, value] of [['title', title], ['text', text], ['hint', hint]]) {
        if (!value) continue;
        const line = document.createElement('div');
        line.className = `scribe-pane-msg-${cls}`;
        line.textContent = value;
        body.appendChild(line);
      }
      if (actionLabel && onAction) {
        const actions = document.createElement('div');
        actions.className = 'scribe-pane-msg-actions';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'scribe-pane-msg-action';
        btn.textContent = actionLabel;
        btn.addEventListener('click', onAction);
        actions.appendChild(btn);
        body.appendChild(actions);
      }
    }
    el.appendChild(body);
    el.style.display = '';
    if (this.dropZone) this.dropZone.style.display = 'none';
    this._relayout();
  }

  /** Take down the pane message. */
  _hidePaneMessage() {
    if (this._paneMsg) this._paneMsg.style.display = 'none';
  }

  /**
   * Show the active tab's notice in the banner, or take down the banner if it was showing another tab's notice.
   * A viewer-wide banner (one with no owning tab) stays up unless the active tab has a notice to show.
   */
  _syncTabNotice() {
    const tab = this._activeTab >= 0 ? this._tabs[this._activeTab] : null;
    if (tab?.notice) {
      this._showBanner(tab.notice.text, { kind: tab.notice.kind, lead: tab.notice.lead, owner: tab });
    } else if (this._bannerOwner) {
      this._bannerOwner = null;
      this._banner.style.display = 'none';
      this._positionBanners();
    }
  }

  /**
   * Offer text recognition for the lane's document.
   * Call after the user performs an action that requires searchable text.
   */
  _promptRecognize() {
    if (!this.doc || this._activeViewer() !== this.scribe) return;
    this._recognizePrompted.add(this.doc);
    this._syncRecognizePrompt();
  }

  /**
   * Update the recognition prompt banner for the lane's document.
   * Shows active progress, queued status, or an offer to recognize the document.
   */
  _syncRecognizePrompt() {
    const { doc } = this;
    const mode = this._modes.current();
    // An empty viewer still holds a document object, so a document counts as open only when it has pages.
    const open = !!this._recognizeTool && !this._phoneUi && !!doc && doc.pageMetrics.length > 0 && !this._frontSurface();
    // Offer recognition only when the highlighter becomes armed so a dismissed prompt stays closed until the highlighter is armed again.
    const armed = open && !!this._highlightTool?.isArmed();
    if (armed && !this._recognizePromptArmed) this._recognizePrompted.add(doc);
    this._recognizePromptArmed = armed;
    /** @type {?{text: string, action: string, act: () => void, disabled?: boolean, closable?: boolean}} */
    let line = null;
    if (open && mode !== 'recognize') {
      const run = this._runOn(doc);
      const held = this._libraryRecognition(doc);
      if (run && run.phase !== 'canceling') {
        line = {
          text: `Recognizing ${run.done} of ${run.total} page${run.total === 1 ? '' : 's'}…`,
          action: 'Cancel',
          act: () => this._cancelRun(run),
          // An Accurate run's last pass cannot be interrupted.
          disabled: run.phase !== 'running',
        };
      } else if (held?.waiting) {
        line = { text: WAITING_HINTS[held.waitingOn ?? 'queue'], action: 'Cancel', act: () => held.inst.cancelRecognize?.(held.tab) };
      } else if (!mode && this._recognizePrompted.has(doc)) {
        // Hold the banner unchanged while initial text loading settles, since unsearchable pages cannot be counted yet.
        if (doc._textReadySettle) return;
        const offer = this._recognizeOffer(doc);
        if (offer.pages > 0) {
          const pages = `${offer.pages} page${offer.pages === 1 ? '' : 's'}`;
          const text = offer.trusted && offer.pages >= doc.pageMetrics.length
            ? `Searchable text is missing or incomplete (${pages}).` : `Searchable text looks incomplete or low-quality (${pages}).`;
          line = {
            text, action: 'Recognize Text', act: () => this._startRecognition(), closable: true,
          };
        }
      }
    }
    if (line && !this._recognizePrompt) {
      const prompt = document.createElement('div');
      prompt.className = 'scribe-hl-prompt';
      prompt.setAttribute('role', 'status');
      prompt.style.display = 'none';
      const text = document.createElement('span');
      text.className = 'scribe-hl-prompt-text';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'scribe-mode-banner-run';
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'scribe-banner-close';
      close.setAttribute('aria-label', 'Dismiss');
      close.innerHTML = BANNER_CLOSE_SVG;
      close.addEventListener('click', () => {
        if (this.doc) this._recognizePrompted.delete(this.doc);
        this._syncRecognizePrompt();
      });
      prompt.append(text, button, close);
      this.pdfViewerElem.appendChild(prompt);
      this._recognizePrompt = prompt;
    }
    const prompt = this._recognizePrompt;
    if (!prompt) return;
    if (line) {
      const button = /** @type {HTMLButtonElement} */ (prompt.querySelector('.scribe-mode-banner-run'));
      /** @type {HTMLElement} */ (prompt.firstElementChild).textContent = line.text;
      button.textContent = line.action;
      button.disabled = !!line.disabled;
      button.onclick = line.act;
      /** @type {HTMLElement} */ (prompt.querySelector('.scribe-banner-close')).style.display = line.closable ? '' : 'none';
    }
    if (!!line === this._recognizePromptOn) return;
    this._recognizePromptOn = !!line;
    prompt.style.display = line ? 'flex' : 'none';
    if (this.scribe.scrollContainer) this._relayout();
    else this._positionBanners();
  }

  /**
   * Reflect the active tool mode in the banner across the top of the document area: its name, hint, and Done.
   * The banner is hidden while no mode is on.
   */
  _syncModeBanner() {
    // _syncModeBanner runs on every mode and document change, so the recognition prompt relies on this call for both.
    this._syncRecognizePrompt();
    const activeBtn = this._modes.activeBtn();
    if (this._automatePanel) this._automatePanel.syncMode(activeBtn ? activeBtn.ariaLabel : null);
    // The root class lets the stylesheet lift the companion strip above the Fill & Sign bar.
    // That bar changes the bottom inset, so the document lays out again when it comes or goes.
    const fsBarOn = this._phoneUi && !!this._fillSignTool && activeBtn === this._fillSignTool.toolbarElem;
    this.pdfViewerElem.classList.toggle('scribe-fsbar-on', fsBarOn);
    this.pdfViewerElem.classList.toggle('scribe-edit-pages-on', !this._phoneUi && !!this._editPagesTool?.isActive());
    // Keep the mode banner's band reserved while a full-pane view covers an active mode so toggling that view does not relayout pages.
    const heldUnder = !activeBtn && this._modesCovered && !!this._modes.activeRecord()?.mode;
    const modeBannerOn = (!!activeBtn || heldUnder) && !(this._phoneUi && this._dockModeRow);
    const bannerMask = (modeBannerOn ? 3 : 0) | (modeBannerOn && this._bannerCoversGroup() ? 4 : 0);
    const needRelayout = fsBarOn !== !!this._fsBarOn || bannerMask !== (this._modeBannerMask || 0);
    this._fsBarOn = fsBarOn;
    this._modeBannerOn = modeBannerOn;
    this._modeBannerMask = bannerMask;
    if (this._dockEditBtn) this._dockEditBtn.classList.toggle('active', !!activeBtn);
    if (!activeBtn) {
      if (this._modeBanner) this._modeBanner.style.display = 'none';
      if (this._dockElem) this._dockElem.classList.remove('scribe-mode-on');
      if (this._recognizeExtras) this._recognizeExtras.remove();
      this._recognizeDockUi?.remove();
      this._proofreadExtras?.remove();
      this._proofSegElem?.remove();
      this._compareExtras?.remove();
      this.scribe.proofFollow = null;
      this._applyProofView('scan');
      this._proofreadHandoffElem?.remove();
      this._closeRecognizeSheet();
      // The palette returns to its floating home so the closed bar holds nothing.
      const idlePal = this._fillSignTool?.paletteElem();
      if (idlePal && idlePal.parentElement !== this.pdfViewerElem) this.pdfViewerElem.appendChild(idlePal);
      this._modeBannerBtn = null;
      this._hideModeHelpTip();
      this._syncModeExitButtons();
      if (this._modeTrackWrap) this._syncModeTrackValue();
      this._syncPhoneVerbBar();
      if (needRelayout && this.scribe.scrollContainer) this._relayout();
      else this._positionBanners();
      return;
    }
    // On the phone the dock is the mode's bar, so the top banner stays hidden.
    // A banner would put Done in the top-right corner, out of one-handed reach.
    if (this._phoneUi && this._dockModeRow) {
      if (this._modeBanner) this._modeBanner.style.display = 'none';
      // Crossing from the desktop layout can leave the palette mounted in the now-hidden mode banner.
      const phonePal = this._fillSignTool?.paletteElem();
      if (phonePal && phonePal.parentElement !== this.pdfViewerElem) this.pdfViewerElem.appendChild(phonePal);
      this._modeBannerBtn = activeBtn;
      this._dockElem.classList.add('scribe-mode-on');
      this._dockModeParts.ic.innerHTML = activeBtn.querySelector('.cr-icon')?.innerHTML || '';
      this._dockModeParts.nm.textContent = activeBtn.ariaLabel;
      // The Recognize row hides the mode's name, so a later sync for another mode puts it back.
      this._dockModeParts.nm.style.display = '';
      const recogMode = !!this._recognizeTool && activeBtn === this._recognizeTool.toolbarElem;
      this._dockModeRow.classList.toggle('scribe-mode-recognize', recogMode);
      if (recogMode) {
        this._ensureRecognizeExtras();
        this._recognizeExtras.remove();
        this._dockModeParts.nm.style.display = 'none';
        if (this._recognizeDockUi.parentElement !== this._dockModeRow) this._dockModeRow.insertBefore(this._recognizeDockUi, this._dockModeParts.status);
        if (this._recognizeRunBtn.parentElement !== this._recognizeDockUi) this._recognizeDockUi.appendChild(this._recognizeRunBtn);
        this._syncRecognizeSpeedPicker();
        this._syncRecognizeRow({ fit: false });
      } else {
        this._recognizeExtras?.remove();
        this._recognizeDockUi?.remove();
        this._closeRecognizeSheet();
      }
      this._syncModeExitButtons();
      if (this._modeTrackWrap) this._syncModeTrackValue();
      this._syncPhoneVerbBar();
      if (needRelayout && this.scribe.scrollContainer) this._relayout();
      else this._positionBanners();
      return;
    }
    if (needRelayout && this.scribe.scrollContainer) this._relayout();
    if (this._dockElem) this._dockElem.classList.remove('scribe-mode-on');
    if (!this._modeBanner || !this._modeBannerParts) {
      const banner = document.createElement('div');
      banner.className = 'scribe-mode-banner';
      const ic = document.createElement('span');
      ic.className = 'scribe-mode-banner-ic';
      const name = document.createElement('span');
      name.className = 'scribe-mode-banner-name';
      const help = document.createElement('button');
      help.type = 'button';
      help.className = 'scribe-mode-banner-help';
      help.innerHTML = MODE_BANNER_HELP_SVG;
      help.style.display = 'none';
      help.addEventListener('mouseenter', () => this._showModeHelpTip());
      help.addEventListener('mouseleave', () => { if (!this._modeHelpPinned) this._modeHelpTip?.classList.remove('on'); });
      help.addEventListener('focus', () => { if (help.matches(':focus-visible')) this._showModeHelpTip(); });
      help.addEventListener('blur', () => { if (!this._modeHelpPinned) this._modeHelpTip?.classList.remove('on'); });
      help.addEventListener('click', () => this._setModeHelpPinned(!this._modeHelpPinned));
      this._teardownCallbacks.push(() => this._setModeHelpPinned(false));
      const dot = document.createElement('span');
      dot.className = 'scribe-mode-banner-dot';
      dot.textContent = '·';
      const hint = document.createElement('span');
      hint.className = 'scribe-mode-banner-hint';
      const gap = document.createElement('span');
      gap.className = 'scribe-mode-banner-gap';
      const done = document.createElement('button');
      done.type = 'button';
      done.className = 'scribe-mode-banner-done';
      done.append('Done', Object.assign(document.createElement('kbd'), { textContent: 'Esc' }));
      done.addEventListener('click', () => { this._modes.leave().catch(() => {}); });
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'scribe-mode-banner-done scribe-mode-banner-save';
      save.textContent = 'Save';
      save.addEventListener('click', () => { if (!save.disabled) this._modes.save().catch(() => {}); });
      const discard = document.createElement('button');
      discard.type = 'button';
      discard.className = 'scribe-mode-banner-done scribe-mode-banner-discard';
      discard.textContent = 'Discard';
      discard.addEventListener('click', () => { this._modes.discard().catch(() => {}); });
      const exit = document.createElement('span');
      exit.className = 'scribe-mode-banner-exit';
      exit.append(save, discard, done);
      banner.append(ic, name, help, dot, hint, gap, exit);
      this.pdfViewerElem.appendChild(banner);
      this._modeBanner = banner;
      this._modeBannerParts = {
        ic, name, help, dot, hint, gap, done, save, discard, exit,
      };
    }
    if (this._modeBannerBtn !== activeBtn) this._hideModeHelpTip();
    this._modeBannerBtn = activeBtn;
    this._modeBannerParts.ic.innerHTML = activeBtn.querySelector('.cr-icon')?.innerHTML || '';
    this._modeBannerParts.name.textContent = activeBtn.ariaLabel;
    this._modeHelpText = activeBtn.dataset.modeHelp || '';
    this._modeBannerParts.help.style.display = this._modeHelpText ? '' : 'none';
    this._modeBannerParts.help.ariaLabel = `${activeBtn.ariaLabel} help`;
    this._modeBannerParts.hint.textContent = activeBtn.dataset.modeNote ?? '';
    this._modeBannerParts.hint.classList.remove('scribe-mode-banner-hint-armed', 'scribe-mode-banner-hint-failed');

    // The lines above just wrote the mode's own hint, so an armed tool's instruction has to be put back.
    if (this._inspectTool && activeBtn === this._inspectTool.toolbarElem) this._setToolHint(this._inspectTool);
    if (this._extractTablesTool && activeBtn === this._extractTablesTool.toolbarElem) this._setToolHint(this._extractTablesTool);
    const proofNote = this._proofreadTool && activeBtn === this._proofreadTool.toolbarElem ? this._proofreadTool.hintText() : null;
    if (proofNote) this._modeBannerParts.hint.textContent = proofNote;

    // Fill & Sign's placement palette belongs to the bar: it mounts before Done while its mode is active.
    // The phone layout has no bar, so there the palette keeps its floating pill above the dock.
    const fsPal = this._fillSignTool ? this._fillSignTool.paletteElem() : null;
    if (fsPal) {
      const inBar = activeBtn === this._fillSignTool.toolbarElem && !this._phoneUi;
      if (inBar) {
        if (fsPal.parentElement !== this._modeBanner) this._modeBanner.insertBefore(fsPal, this._modeBannerParts.exit);
      } else if (fsPal.parentElement !== this.pdfViewerElem) {
        this.pdfViewerElem.appendChild(fsPal);
      }
    }

    // Edit Text's style cluster (bold, italic, text color) mounts before Save / Discard while its mode runs on the desktop; the phone's verb bar carries the same.
    const tsTools = this._editTextTool ? this.scribe._editTextBannerTools : null;
    if (tsTools) {
      if (activeBtn === this._editTextTool.toolbarElem && !this._phoneUi) {
        if (tsTools.parentElement !== this._modeBanner) this._modeBanner.insertBefore(tsTools, this._modeBannerParts.exit);
      } else {
        tsTools.remove();
      }
    }

    const xtSeg = this._extractTablesTool ? this._extractTablesTool.viewSegElem() : null;
    if (xtSeg) {
      if (activeBtn === this._extractTablesTool.toolbarElem) {
        if (xtSeg.parentElement !== this._modeBanner) this._modeBanner.insertBefore(xtSeg, this._modeBannerParts.dot);
      } else {
        xtSeg.remove();
      }
    }

    if (this._exportTool) {
      const xSeg = this._exportTool.viewSegElem();
      const xTools = this._exportTool.toolsElem();
      if (activeBtn === this._exportTool.toolbarElem) {
        if (xSeg.parentElement !== this._modeBanner) this._modeBanner.insertBefore(xSeg, this._modeBannerParts.dot);
        if (xTools.parentElement !== this._modeBanner) this._modeBanner.insertBefore(xTools, this._modeBannerParts.exit);
      } else {
        xSeg.remove();
        xTools.remove();
      }
    }

    // The Recognize Text mode runs from its banner, so the language and Start controls mount while it is the active mode.
    const recogMode = !!this._recognizeTool && activeBtn === this._recognizeTool.toolbarElem;
    this._modeBanner.classList.toggle('scribe-mode-recognize', recogMode);
    this._proofreadHandoffElem?.remove();
    if (recogMode) {
      this._recognizeDockUi?.remove();
      this._closeRecognizeSheet();
      if (this._recognizeAlreadyRan()) {
        this._recognizeExtras?.remove();
        this._modeBannerParts.hint.textContent = `✓ Recognized${this.scribe.opt.vanillaMode ? ' with Tesseract' : ''}${this.scribe.opt.ignorePdfText ? ', PDF text ignored' : ''} — text is selectable and searchable`;
        if (this._proofreadTool && !this._proofreadTool.toolbarElem.classList.contains('disabled')) {
          this._ensureProofreadHandoff();
          this._modeBanner.insertBefore(this._proofreadHandoffElem, this._modeBannerParts.exit);
        }
      } else {
        this._ensureRecognizeExtras();
        this._syncRecognizeSpeedPicker();
        if (this._recognizeExtras.parentElement !== this._modeBanner) this._modeBanner.insertBefore(this._recognizeExtras, this._modeBannerParts.exit);
        this._syncRecognizeRow({ fit: false });
      }
    } else if (this._recognizeExtras) {
      this._recognizeExtras.remove();
    }

    if (this._proofreadTool && activeBtn === this._proofreadTool.toolbarElem && !proofNote) {
      this._ensureProofreadExtras();
      if (this._proofSegElem.parentElement !== this._modeBanner) this._modeBanner.insertBefore(this._proofSegElem, this._modeBannerParts.dot);
      const freshMount = this._proofreadExtras.parentElement !== this._modeBanner;
      if (freshMount) this._modeBanner.insertBefore(this._proofreadExtras, this._modeBannerParts.exit);
      this._syncProofreadRow({ freshMount });
      // The switch keeps its state across exits, but the stepping hook is armed only while the mode is on.
      this._setProofFollow(this._proofFollow);
      this._applyProofView(this._proofView);
    } else {
      this._proofreadExtras?.remove();
      this._proofSegElem?.remove();
      this.scribe.proofFollow = null;
      this._applyProofView('scan');
    }

    if (this._compareTool && activeBtn === this._compareTool.toolbarElem) {
      this._ensureCompareExtras();
      if (this._compareExtras.parentElement !== this._modeBanner) this._modeBanner.insertBefore(this._compareExtras, this._modeBannerParts.exit);
      this._syncCompareRow();
    } else {
      this._compareExtras?.remove();
    }

    this._modeBanner.style.display = 'flex';
    this._syncModeExitButtons();
    if (this._modeTrackWrap) this._syncModeTrackValue();
    this._syncPhoneVerbBar();
    this._positionBanners();
  }

  /**
   * The two documents a comparison would take: the lane's and the right group's.
   * @returns {[?Object, ?Object]}
   */
  _compareDocs() {
    return [this.doc || null, this._rightGroup?.active?.doc || null];
  }

  async _startCompare() {
    const [docA, docB] = this._compareDocs();
    const g = this._rightGroup;
    if (!docA || !docB || !g) { this._modes.endActive('compare'); return; }
    /**
     * @type {{docA: Object, docB: Object, diff: ?import('../../js/textDiff.js').TextDiff, cur: number, link: boolean, suspendLink: boolean,
     *   chip: ?HTMLElement, unlink: ?(() => void), marksA: ?Map<number, Object>, marksB: ?Map<number, Object>, expectScroll: ?((pane: 0|1, top: number) => void)}}
     */
    const state = {
      docA, docB, diff: null, cur: 0, link: true, suspendLink: false, chip: null, unlink: null, marksA: null, marksB: null, expectScroll: null,
    };
    this._compare = state;
    this._syncModeBanner();
    this._installCompareLink(state);
    // A frame callback runs before that frame paints, so the diff waits for the task after it and the banner is on screen first.
    await new Promise((resolve) => { requestAnimationFrame(() => setTimeout(resolve, 0)); });
    if (this._compare !== state) return;
    const diff = await docA.diffText(docB).catch((err) => { console.error('Compare Versions failed:', err); return null; });
    if (this._compare !== state) return;
    if (!diff) { this._modes.endActive('compare'); return; }
    state.diff = diff;
    const style = getComputedStyle(this.pdfViewerElem);
    const colors = { removed: style.getPropertyValue('--scribe-diff-removed').trim() || '#d1493d', added: style.getPropertyValue('--scribe-diff-added').trim() || '#2e8b57' };
    state.marksA = diffMarksFor(diff, 'a');
    state.marksB = diffMarksFor(diff, 'b');
    applyDiffMarks(this.scribe, state.marksA);
    applyDiffMarks(g.viewer, state.marksB);
    this.scribe.diffRuns = diffRunsFor(docA, diff, 'a', colors);
    g.viewer.diffRuns = diffRunsFor(docB, diff, 'b', colors);
    this._compareRailsRestyle();
    const recognized = (doc) => doc.pageMetrics.some((pm, n) => {
      const source = doc.pageStore.pageCounts(n)?.textSource;
      return !!source && source !== 'pdf' && !DOCUMENT_IMPORT_SOURCES.has(source);
    });
    if (recognized(docA) || recognized(docB)) this._setGroupNotice('A draft’s text comes from recognition, so some differences may be reading errors.');
    this._setCompareList(this._compareListOpen ?? true);
    if (diff.changes.length) await this._compareGoTo(1);
    else this._syncCompareRow();
  }

  _endCompare() {
    const state = this._compare;
    if (!state) return;
    this._compare = null;
    const g = this._rightGroup;
    applyDiffMarks(this.scribe, null);
    if (g) applyDiffMarks(g.viewer, null);
    this.scribe.diffRuns = null;
    if (g) g.viewer.diffRuns = null;
    this._compareRailsRestyle();
    state.unlink?.();
    state.chip?.remove();
    this._automatePanel?.closeCompareWorkspace();
    this._setGroupNotice(null);
    this._syncModeBanner();
  }

  _compareRailsRestyle() {
    this._thumbnailPanel?.restyleRows();
    this._rightGroup?.side?.thumbnails?.restyleRows();
  }

  /**
   * Link the two groups' scrolling for the comparison, and put the link chip on the sash.
   * @param {NonNullable<ScribePDFViewer['_compare']>} state
   */
  _installCompareLink(state) {
    const g = this._rightGroup;
    if (!g) return;
    const viewers = [this.scribe, g.viewer];
    const panes = viewers.map((v) => v.scrollContainer);
    const docs = [state.docA, state.docB];
    const linked = [NaN, NaN];
    // Mark scroll shifts from banner height changes as echoes so the left pane's shift does not re-scroll the right pane.
    state.expectScroll = (pane, top) => { linked[pane] = top; };
    /** @type {?Array<Map<string, {orientation: number, left: number, top: number}>>} Per draft, map from diff-referenced word ID to its line's orientation and top-left position. */
    let lineOf = null;
    /** @type {?{key: string, pairs: Array<[number, number]>}} */
    let anchors = null;
    /** The tops of the lines both drafts hold, in each pane's scroll space. */
    const pairsFor = () => {
      const key = `${state.diff ? 'd' : '-'}|${viewers.map((v) => `${v.zoomLevel}:${v.scrollContainer.scrollHeight}`).join('|')}`;
      if (anchors && anchors.key === key) return anchors.pairs;
      /** @type {Array<[number, number]>} */
      const pairs = [];
      if (state.diff) {
        if (!lineOf) {
          const diffLines = state.diff.lines;
          lineOf = docs.map((doc, i) => {
            /** @type {Map<number, Set<string>>} */
            const wanted = new Map();
            for (const l of diffLines) {
              const ref = i === 0 ? l.a : l.b;
              const ids = wanted.get(ref.pageN);
              if (ids) ids.add(ref.wordId);
              else wanted.set(ref.pageN, new Set([ref.wordId]));
            }
            /** @type {Map<string, {orientation: number, left: number, top: number}>} */
            const m = new Map();
            for (const [pageN, ids] of wanted) {
              const p = doc.pageStore.readOnlyPage(pageN);
              if (!p) continue;
              for (const l of p.lines) {
                for (const w of l.words) {
                  if (ids.has(w.id)) m.set(w.id, { orientation: l.orientation, left: l.bbox.left, top: l.bbox.top });
                }
              }
            }
            return m;
          });
        }
        const lines = lineOf;
        const zooms = viewers.map((v) => v.zoomLevel || 1);
        /** @param {number} i @param {{pageN: number, wordId: string}} ref */
        const top = (i, ref) => {
          const line = lines[i].get(ref.wordId);
          return line ? viewers[i].localToContent(ref.pageN, line.orientation, line.left, line.top).y * zooms[i] : null;
        };
        /** @type {Array<[number, number, number, number]>} */
        const lineTops = [];
        for (const l of state.diff.lines) {
          const ya = top(0, l.a);
          const yb = top(1, l.b);
          if (ya != null && yb != null) lineTops.push([ya, yb, l.a.pageN, l.b.pageN]);
        }
        lineTops.sort((p, q) => p[0] - q[0]);
        const chain = /** @type {Array<[number, number, number, number]>} */ (longestChain(lineTops)).filter((p, i, arr) => i === 0 || p[0] > arr[i - 1][0]);
        for (let i = 0; i < chain.length; i++) {
          const p = chain[i];
          const q = chain[i + 1];
          pairs.push([p[0], p[1]]);
          // Pairing the page ends and next page tops keeps a heading one draft adds at a page's top facing the other draft's page top rather than the blank foot of the page before.
          if (!q || q[2] <= p[2] || q[3] <= p[3]) continue;
          const endA = viewers[0].getPageStop(p[2], false) * zooms[0];
          const endB = viewers[1].getPageStop(p[3], false) * zooms[1];
          const topA = viewers[0].getPageStop(q[2]) * zooms[0];
          const topB = viewers[1].getPageStop(q[3]) * zooms[1];
          if (endA > p[0] && endB > p[1] && topA > endA && topB > endB && topA < q[0] && topB < q[1]) pairs.push([endA, endB], [topA, topB]);
        }
      }
      anchors = { key, pairs };
      return pairs;
    };
    /**
     * Where a point of pane `from`'s scroll space falls in the other pane.
     * @param {number} from
     * @param {number} y
     */
    const mapY = (from, y) => {
      const to = 1 - from;
      const pairs = pairsFor();
      const k = (viewers[to].zoomLevel || 1) / (viewers[from].zoomLevel || 1);
      if (!pairs.length) return y * k;
      if (y <= pairs[0][from]) return pairs[0][to] - (pairs[0][from] - y) * k;
      const last = pairs[pairs.length - 1];
      if (y >= last[from]) return last[to] + (y - last[from]) * k;
      let lo = 0;
      let hi = pairs.length - 1;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (pairs[mid][from] <= y) lo = mid;
        else hi = mid;
      }
      const p0 = pairs[lo];
      const p1 = pairs[hi];
      const sF = p1[from] - p0[from];
      const sT = p1[to] - p0[to];
      const d = y - p0[from];
      if (sF <= 0) return p0[to];
      const m = sT - sF * k;
      // Where the other pane has less far to go, it holds until both are equally far from the next shared line, then keeps pace.
      if (m < 0) return p0[to] + Math.max(0, d - (sF - sT / k)) * k;
      // Otherwise the other pane keeps this pane's pace near each shared line and covers its extra distance in the middle half.
      const a = sF / 4;
      const u = Math.min(1, Math.max(0, (d - a) / (sF - 2 * a)));
      return p0[to] + d * k + m * u;
    };
    /** @param {number} from */
    const follow = (from) => {
      const to = 1 - from;
      panes[to].scrollTop = Math.max(0, mapY(from, panes[from].scrollTop));
      linked[to] = panes[to].scrollTop;
    };
    const onScroll = [0, 1].map((from) => () => {
      const echo = Math.abs(panes[from].scrollTop - linked[from]) <= 1;
      linked[from] = NaN;
      if (echo || !state.link || state.suspendLink) return;
      follow(from);
    });
    for (const i of [0, 1]) panes[i].addEventListener('scroll', onScroll[i]);
    state.unlink = () => { for (const i of [0, 1]) panes[i].removeEventListener('scroll', onScroll[i]); };
    const link = document.createElement('span');
    link.className = 'scribe-compare-chip on';
    link.role = 'button';
    link.tabIndex = 0;
    link.title = 'Scroll both drafts together';
    link.ariaLabel = link.title;
    link.innerHTML = COMPARE_LINK_SVG;
    // The sash's own press starts a resize, which the chip's press must not.
    link.addEventListener('pointerdown', (e) => { e.stopPropagation(); e.preventDefault(); });
    link.addEventListener('dblclick', (e) => e.stopPropagation());
    link.addEventListener('click', () => {
      state.link = !state.link;
      link.classList.toggle('on', state.link);
      link.title = state.link ? 'Scroll both drafts together' : 'Scroll each draft on its own';
      link.ariaLabel = link.title;
      if (state.link) follow(0);
    });
    g.sash.append(link);
    state.chip = link;
  }

  /** @param {number} n */
  async _compareGoTo(n) {
    const state = this._compare;
    const g = this._rightGroup;
    if (!state?.diff || !g || !state.marksA || !state.marksB) return;
    const total = state.diff.changes.length;
    if (!total) return;
    const next = Math.max(1, Math.min(total, n));
    state.cur = next;
    setDiffCurrent(this.scribe, state.marksA, state.diff, 'a', next);
    setDiffCurrent(g.viewer, state.marksB, state.diff, 'b', next);
    // Both groups scroll to their own side of the change, so the link stands aside until both have landed.
    state.suspendLink = true;
    await Promise.all([goToChange(this.scribe, state.diff, 'a', next), goToChange(g.viewer, state.diff, 'b', next)]);
    requestAnimationFrame(() => { state.suspendLink = false; });
    this._automatePanel?.compareWorkspace()?.setCurrent(next);
    this._syncCompareRow();
  }

  /** @param {1|-1} dir */
  _compareStep(dir) {
    const state = this._compare;
    if (!state?.diff?.changes.length) return;
    this._compareGoTo((state.cur || (dir > 0 ? 0 : state.diff.changes.length + 1)) + dir);
  }

  /** @param {boolean} open */
  _setCompareList(open) {
    this._compareListOpen = open;
    const state = this._compare;
    if (!open || !state?.diff) { this._automatePanel?.closeCompareWorkspace(); this._syncCompareRow(); return; }
    const nameOf = (/** @type {Object} */ doc) => this._tabs.find((t) => t.doc === doc)?.name || 'draft';
    const names = /** @type {[string, string]} */ ([nameOf(state.docA), nameOf(state.docB)]);
    Promise.resolve(this._automateReady).then(async () => {
      if (this._compare !== state || !this._compareListOpen) return;
      await this._automatePanel?.openCompareWorkspace({
        diff: state.diff, docs: [state.docA, state.docB], names, onGo: (n) => this._compareGoTo(n), current: state.cur,
      });
      if (this._compare !== state) return;
      this._automatePanel?.compareWorkspace()?.setCurrent(state.cur);
      this._syncCompareRow();
    });
  }

  _ensureCompareExtras() {
    if (this._compareExtras) return;
    const tools = document.createElement('span');
    tools.className = 'scribe-mode-banner-tools scribe-compare-tools';
    /**
     * @param {string} title
     * @param {string} svg
     * @param {() => void} act
     */
    const button = (title, svg, act) => {
      const btn = document.createElement('span');
      btn.className = 'cr-icon-button scribe-proof-step';
      btn.role = 'button';
      btn.tabIndex = 0;
      btn.title = title;
      btn.ariaLabel = title;
      btn.innerHTML = svg;
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', act);
      btn.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        act();
      });
      return btn;
    };
    const count = document.createElement('span');
    count.className = 'scribe-compare-count';
    count.tabIndex = 0;
    count.title = 'Enter: next change · Shift+Enter: previous change';
    count.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      this._compareStep(e.shiftKey ? -1 : 1);
    });
    const list = button('Show the list of changes', COMPARE_LIST_SVG, () => {
      const shown = !!this._automatePanel?.isOpen() && !!this._automatePanel?.compareWorkspace();
      this._setCompareList(!shown);
    });
    list.classList.add('scribe-compare-list');
    list.classList.remove('scribe-proof-step');
    tools.append(button('Previous change', COMPARE_PREV_SVG, () => this._compareStep(-1)), count, button('Next change', COMPARE_NEXT_SVG, () => this._compareStep(1)), list);
    this._compareExtras = tools;
    this._compareCountElem = count;
    this._compareListBtn = list;
  }

  _syncCompareRow() {
    const state = this._compare;
    if (!this._compareExtras || !this._compareExtras.isConnected) return;
    const count = this._compareCountElem;
    const total = state?.diff ? state.diff.changes.length : null;
    let text = 'Comparing…';
    if (total != null) text = state && state.cur ? `${state.cur} of ${total}` : `${total}${this._modeBannerShed >= 2 ? '' : ` change${total === 1 ? '' : 's'}`}`;
    if (count) count.textContent = text;
    const steps = this._compareExtras.querySelectorAll('.scribe-proof-step');
    const none = !total;
    for (const el of steps) {
      el.classList.toggle('disabled', none);
      el.ariaDisabled = String(none);
      el.tabIndex = none ? -1 : 0;
    }
    const shown = !!this._automatePanel?.isOpen() && !!this._automatePanel?.compareWorkspace();
    const list = this._compareListBtn;
    if (list) {
      list.classList.toggle('active', shown);
      list.title = shown ? 'Hide the list of changes' : 'Show the list of changes';
      list.ariaLabel = list.title;
    }
  }

  /** Build the Proofread Text mode's banner tools once. */
  _ensureProofreadExtras() {
    if (this._proofreadExtras) return;
    const tools = document.createElement('span');
    tools.className = 'scribe-mode-banner-tools scribe-proof-tools';
    /**
     * @param {string} title
     * @param {string} svg
     * @param {1|-1} dir
     */
    const stepButton = (title, svg, dir) => {
      const btn = document.createElement('span');
      btn.className = 'cr-icon-button scribe-proof-step';
      btn.role = 'button';
      btn.tabIndex = 0;
      btn.title = title;
      btn.ariaLabel = title;
      btn.innerHTML = svg;
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      const step = () => selectNextToCheck(this.scribe, dir).then(() => this._syncProofreadRow());
      btn.addEventListener('click', step);
      btn.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        step();
      });
      return btn;
    };
    const count = document.createElement('span');
    count.className = 'scribe-proof-count';
    const follow = document.createElement('span');
    follow.className = 'scribe-proof-follow';
    follow.role = 'switch';
    follow.tabIndex = 0;
    follow.ariaChecked = 'false';
    follow.title = 'Each step zooms in on the word and centers it';
    const followSwitch = document.createElement('span');
    followSwitch.className = 'scribe-app-menu-switch';
    const followLabel = document.createElement('span');
    followLabel.textContent = 'Zoom to each word';
    followLabel.dataset.long = 'Zoom to each word';
    followLabel.dataset.short = '';
    follow.append(followSwitch, followLabel);
    follow.addEventListener('mousedown', (e) => e.preventDefault());
    follow.addEventListener('click', () => this._setProofFollow(!this._proofFollow));
    follow.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      this._setProofFollow(!this._proofFollow);
    });
    const seg = document.createElement('span');
    seg.className = 'scribe-proof-viewseg';
    /**
     * @param {string} label
     * @param {'scan'|'text'|'beside'} key
     * @param {string} short - The label when the bar's row does not fit.
     */
    const segButton = (label, key, short) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'scribe-proof-viewbtn';
      b.textContent = label;
      b.dataset.long = label;
      b.dataset.short = short;
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => {
        if (key === 'beside' && this._proofView === 'beside') this._raiseSideView();
        else this._setProofView(key);
      });
      seg.appendChild(b);
      return b;
    };
    this._proofSegBtns = [segButton('Scan + text', 'scan', 'Scan'), segButton('Text only', 'text', 'Text'), segButton('Side by side', 'beside', 'Beside')];
    this._proofSegElem = seg;
    this._proofFollowElem = follow;
    tools.append(follow, stepButton('Previous word to check', PROOF_PREV_SVG, -1), count, stepButton('Next word to check', PROOF_NEXT_SVG, 1));
    this._proofreadExtras = tools;
    this._proofreadCountElem = count;
  }

  /** Draw the Proofread Text count from the words still to check and the selected word's place among them. */
  _syncProofreadRow({ freshMount = false } = {}) {
    if (!this._proofreadExtras || !this._proofreadExtras.isConnected || !this.doc) return;
    const count = this._proofreadCountElem;
    if (!count) return;
    if (this.doc._textReadySettle) {
      if (freshMount) count.textContent = '…';
      return;
    }
    const lists = wordsToCheck(this.doc);
    const total = lists.reduce((sum, list) => sum + list.length, 0);
    const selected = this.scribe.CanvasSelection.getUiWords();
    let pos = 0;
    if (selected.length === 1) {
      const { word } = selected[0];
      const { page } = word.line;
      const at = (lists[page.n] || []).indexOf(page.lines.indexOf(word.line) * 65536 + word.line.words.indexOf(word));
      if (at >= 0) pos = lists.slice(0, page.n).reduce((sum, list) => sum + list.length, at + 1);
    }
    const short = this._modeBannerShed >= 2;
    const suffix = short ? '' : ' to check';
    // The widest reading for this many digits, pinned as the box's width, so the chevrons and the switch hold still as the text changes.
    // The pin only grows: a count falling below a power of ten would otherwise shift the row once.
    const widest = `${total} of ${total}${suffix}`;
    if (widest !== this._proofreadCountWidest) {
      if (short !== this._proofreadCountShort) count.style.minWidth = '';
      this._proofreadCountShort = short;
      this._proofreadCountWidest = widest;
      count.textContent = widest;
      const w = Math.ceil(count.getBoundingClientRect().width);
      const pinned = parseFloat(count.style.minWidth) || 0;
      if (w > pinned) count.style.minWidth = `${w}px`;
    }
    count.textContent = pos > 0 ? `${pos} of ${total}${suffix}` : `${total}${suffix}`;
  }

  /**
   * Turn Proofread Text's "Zoom to each word" on or off.
   * Turning it on while the mode is on brings the selected word in at once.
   * @param {boolean} on
   */
  _setProofFollow(on) {
    this._proofFollow = !!on;
    if (this._proofFollowElem) {
      this._proofFollowElem.classList.toggle('on', this._proofFollow);
      this._proofFollowElem.ariaChecked = this._proofFollow ? 'true' : 'false';
    }
    const inMode = !!this._proofreadTool?.isActive();
    const sv = this.scribe;
    sv.proofFollow = this._proofFollow && inMode ? (kw, travel) => this._followProofWord(kw, travel) : null;
    if (!this._proofFollow || !inMode) return;
    const selected = sv.CanvasSelection.getUiWords();
    if (selected.length === 1) this._followProofWord(selected[0], 0);
  }

  /**
   * Zoom to fit width, then center a word unless that would scroll against the way the selection moved.
   * @param {import('../js/viewerWordObjects.js').UiOcrWord} kw
   * @param {number} travel - The way the selection moved: 1 down, -1 up, 0 none.
   */
  _followProofWord(kw, travel) {
    const sv = this.scribe;
    const sc = sv.scrollContainer;
    if (!sc) return;
    const fit = sv._contentWidth > 0 ? sc.clientWidth / sv._contentWidth : sv.zoomLevel;
    if (Math.abs(sv.zoomLevel - fit) > 1e-3) this.zoomTo(fit);
    // The zoom keeps the word objects, but a rebuilt page would have replaced this one.
    const live = kw._destroyed ? sv.getUiWords().find((x) => x.word === kw.word) : kw;
    if (live) sv.scrollToWord(live, { glide: true, travel });
  }

  /**
   * Switch Proofread Text between Scan + text, Text only and Side by side.
   * Text only hides the scan and shows the layered text alone in ink, with the doubtful words underlined.
   * Side by side keeps the mode's own viewer on Scan + text and shows Text only beside it, as an item of the group to the right.
   * @param {'scan'|'text'|'beside'} next
   */
  _setProofView(next) {
    if (next === 'beside' && this._phoneUi) return;
    this._proofView = next;
    this._applyProofView(next);
  }

  /**
   * Put the page in a Proofread Text view without recording it as the reader's choice.
   * @param {'scan'|'text'|'beside'} next
   */
  _applyProofView(next) {
    const sv = this.scribe;
    if (!sv.elem) return;
    if (next !== 'beside' && this._sideView?.tab.view.proofText) this._closeSideView();
    const textOnly = next === 'text';
    sv.elem.classList.toggle('scribe-proof-textonly', textOnly);
    sv.proofTextOnly = textOnly;
    if (next === 'beside' && !this._sideView) {
      const icon = this._proofreadTool?.toolbarElem.querySelector('.cr-icon')?.innerHTML || '';
      const mirror = (/** @type {ScribeViewer} */ to) => (/** @type {?Array<number>} */ pages) => {
        const ns = Array.isArray(pages) ? pages : to.textGroupsRenderIndices.slice();
        for (const n of ns) if (to.textGroupsRenderIndices.includes(n)) to.renderWords(n);
      };
      /** @type {?(() => void)} */
      let restore = null;
      this._openSideView({
        label: 'Text only',
        icon,
        proofText: true,
        configure: async (v) => {
          v.state.displayMode = 'proof';
          v.proofTextOnly = true;
          v.elem.classList.add('scribe-proof-textonly');
          const laneEdit = sv.onEditCallback;
          const laneWord = sv.onWordTextChange;
          const paneEdit = v.onEditCallback;
          const paneWord = v.onWordTextChange;
          const toPane = mirror(v);
          const toLane = mirror(sv);
          sv.onEditCallback = (pages) => { if (laneEdit) laneEdit(pages); toPane(pages); };
          sv.onWordTextChange = (obj) => { if (laneWord) laneWord(obj); toPane([obj.word.line.page.n]); };
          v.onEditCallback = (pages) => { if (paneEdit) paneEdit(pages); toLane(pages); this._syncUndoState(); };
          v.onWordTextChange = (obj) => { if (paneWord) paneWord(obj); toLane([obj.word.line.page.n]); };
          restore = () => {
            sv.onEditCallback = laneEdit;
            sv.onWordTextChange = laneWord;
            v.onEditCallback = paneEdit;
            v.onWordTextChange = paneWord;
            restore = null;
          };
          v.destroyText(false);
          await v.displayPage(v.state.cp.n, false, true);
        },
        release: (v) => {
          if (restore) restore();
          v.state.displayMode = 'invis';
          v.proofTextOnly = false;
          v.elem.classList.remove('scribe-proof-textonly');
        },
        onClose: (reason) => {
          if (reason !== 'user' || this._proofView !== 'beside') return;
          this._proofView = 'scan';
          this._syncProofSeg();
        },
        retarget: (doc) => docProofreadable(doc),
      });
    }
    this._syncProofSeg();
  }

  /** Light the Proofread Text view switch's position in force. */
  _syncProofSeg() {
    if (!this._proofSegBtns) return;
    const keys = ['scan', 'text', 'beside'];
    const canBeside = !this._phoneUi;
    this._proofSegBtns.forEach((b, i) => {
      b.classList.toggle('on', keys[i] === this._proofView);
      if (i !== 2) return;
      b.style.display = this._phoneUi ? 'none' : '';
      b.disabled = !canBeside;
    });
  }

  /** Build the Recognize Text receipt's hand-off button once. */
  _ensureProofreadHandoff() {
    if (this._proofreadHandoffElem) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'scribe-mode-banner-run scribe-proof-handoff';
    btn.textContent = 'Proofread Text';
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => {
      if (!this._proofreadTool?.toolbarElem.classList.contains('disabled')) this._modes.pick('proofread').catch(() => {});
    });
    this._proofreadHandoffElem = btn;
  }

  /** Build the Recognize Text mode's working controls once. */
  _ensureRecognizeExtras() {
    if (this._recognizeExtras) return;
    const opt = this.scribe.opt;
    /**
     * @param {string} name - Class-name stem: the button gets `scribe-mode-banner-<name>`, its wrap `scribe-mode-banner-<name>wrap`.
     * @param {string} title
     * @param {Array<[string, string]>} options - [value, label] pairs, in menu order.
     * @param {string} current
     * @param {(value: string) => void} onPick
     * @returns {{ wrap: HTMLSpanElement, show: (value: string) => void }} The picker and a setter for the value it displays.
     */
    const buildPicker = (name, title, options, current, onPick) => {
      const wrap = document.createElement('span');
      wrap.className = `scribe-mode-banner-pickwrap scribe-mode-banner-${name}wrap`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `scribe-mode-banner-pick scribe-mode-banner-${name}`;
      btn.title = title;
      // The button keeps its widest option's width, so nothing beside it moves when the pick changes.
      const label = document.createElement('span');
      label.className = 'scribe-mode-banner-pick-label';
      const menu = document.createElement('div');
      menu.className = 'scribe-edit-menu';
      menu.style.display = 'none';
      const dropdown = this._wireDropdown(btn, menu);
      /** @type {Array<{value: string, labelElem: HTMLSpanElement, item: ?HTMLDivElement}>} */
      const entries = [];
      const show = (value) => {
        for (const entry of entries) {
          entry.labelElem.classList.toggle('on', entry.value === value);
          entry.item?.classList.toggle('selected', entry.value === value);
        }
      };
      // A current value the options list lacks, such as a language set by code, shows as its own code with no menu row.
      const listed = options.some(([value]) => value === current);
      for (const [value, text] of listed ? options : [...options, [current, current]]) {
        const labelElem = document.createElement('span');
        labelElem.textContent = text;
        label.appendChild(labelElem);
        let item = null;
        if (value !== current || listed) {
          item = document.createElement('div');
          item.className = 'scribe-edit-menu-item';
          item.textContent = text;
          item.addEventListener('mousedown', (e) => e.preventDefault());
          item.addEventListener('click', () => {
            dropdown.close();
            onPick(value);
            show(value);
          });
          menu.appendChild(item);
        }
        entries.push({ value, labelElem, item });
      }
      show(current);
      const caret = document.createElement('span');
      caret.innerHTML = CARET_SVG;
      btn.append(label, caret);
      wrap.append(btn, menu);
      return { wrap, show };
    };
    const lang = buildPicker('lang', 'Recognition language', RECOGNIZE_LANGS,
      opt.langs?.[0] || 'eng', (code) => this._pickRecognizeLang(code));
    const speed = buildPicker('speed', 'Recognition speed', [['speed', 'Fast'], ['quality', 'Accurate']], opt.recognizeMode, (mode) => {
      opt.recognizeMode = /** @type {'speed'|'quality'} */ (mode);
    });
    const settings = document.createElement('span');
    settings.className = 'scribe-mode-banner-settings';
    settings.append(lang.wrap, speed.wrap);
    const tools = document.createElement('span');
    tools.className = 'scribe-mode-banner-tools scribe-recog-tools';
    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'scribe-mode-banner-run';
    runBtn.textContent = 'Start';
    runBtn.addEventListener('click', () => {
      if (runBtn.classList.contains('busy') || runBtn.disabled) return;
      this._startRecognition({ again: this._recognizeOffer().again, picked: true });
    });
    const cancelRun = () => {
      const run = this.doc ? this._runOn(this.doc) : null;
      if (run) {
        this._cancelRun(run);
        return;
      }
      const held = this.doc ? this._libraryRecognition(this.doc) : null;
      if (held?.waiting) held.inst.cancelRecognize?.(held.tab);
    };
    const deskWrap = document.createElement('span');
    deskWrap.className = 'scribe-recog-desk';
    const deskCancel = document.createElement('span');
    deskCancel.className = 'cr-icon-button';
    deskCancel.role = 'button';
    deskCancel.tabIndex = 0;
    deskCancel.title = 'Cancel';
    deskCancel.ariaLabel = 'Cancel';
    deskCancel.innerHTML = STOP_SVG;
    deskCancel.addEventListener('mousedown', (e) => e.preventDefault());
    deskCancel.addEventListener('click', cancelRun);
    deskCancel.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      cancelRun();
    });
    const deskStatus = document.createElement('span');
    deskStatus.className = 'scribe-recog-status';
    deskWrap.append(deskCancel, deskStatus);
    this._recognizeDeskParts = { wrap: deskWrap, cancel: deskCancel, status: deskStatus };
    tools.append(settings, deskWrap, runBtn);
    this._recognizeRunBtn = runBtn;
    this._recognizeSettings = settings;
    this._recognizeSpeedWrap = speed.wrap;
    this._recognizeSpeedShow = speed.show;
    this._recognizeLangShow = lang.show;
    this._recognizeExtras = tools;

    // Start is the banner's own button, re-homed here while the phone UI is up.
    const dockUi = document.createElement('span');
    dockUi.className = 'scribe-recog-dock';
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'scribe-recog-chip';
    chip.title = 'Recognition settings';
    const chipLang = document.createElement('b');
    const chipSpeed = document.createElement('span');
    const chipCaret = document.createElement('span');
    chipCaret.innerHTML = CARET_SVG;
    chip.append(chipLang, chipSpeed, chipCaret);
    chip.addEventListener('click', () => {
      if (this._recognizeSheetElem?.classList.contains('open')) this._closeRecognizeSheet();
      else this._openRecognizeSheet();
    });
    const two = document.createElement('button');
    two.type = 'button';
    two.className = 'scribe-recog-two';
    two.title = 'Recognition settings';
    const twoLead = document.createElement('span');
    twoLead.className = 'scribe-recog-two-a';
    const twoSum = document.createElement('span');
    twoSum.className = 'scribe-recog-two-b';
    const twoSumText = document.createTextNode('');
    const twoCaret = document.createElement('span');
    twoCaret.innerHTML = CARET_SVG;
    twoSum.append(twoSumText, twoCaret);
    two.append(twoLead, twoSum);
    two.addEventListener('click', () => {
      if (this._recognizeSheetElem?.classList.contains('open')) this._closeRecognizeSheet();
      else this._openRecognizeSheet();
    });
    const prog = document.createElement('div');
    prog.className = 'scribe-recog-prog';
    const progRow = document.createElement('div');
    progRow.className = 'scribe-recog-prog-row';
    const progLabel = document.createElement('span');
    progRow.appendChild(progLabel);
    const progTrack = document.createElement('div');
    progTrack.className = 'scribe-recog-track';
    const progFill = document.createElement('i');
    progTrack.appendChild(progFill);
    prog.append(progRow, progTrack);
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'scribe-recog-cancel';
    cancel.title = 'Cancel';
    cancel.setAttribute('aria-label', 'Cancel');
    cancel.innerHTML = STOP_SVG;
    cancel.addEventListener('click', cancelRun);
    dockUi.append(chip, two, prog, cancel);
    this._recognizeDockUi = dockUi;
    this._recognizeDockParts = {
      chip, chipLang, chipSpeed, two, twoLead, twoSumText, prog, progLabel, progTrack, progFill, cancel,
    };
    this._recognizeSettingsBtn = chip;
    this._recognizeCancelBtn = cancel;

    // The sheet reuses the mode sheet's shell, so those rules style it too.
    const sheet = document.createElement('div');
    sheet.className = 'scribe-mode-sheet scribe-recog-sheet';
    const sheetHd = document.createElement('div');
    sheetHd.className = 'scribe-mode-sheet-hd';
    const sheetPill = document.createElement('div');
    sheetPill.className = 'scribe-sheet-pill';
    sheetHd.appendChild(sheetPill);
    const langRow = document.createElement('div');
    langRow.className = 'scribe-recog-row';
    const langNm = document.createElement('span');
    langNm.className = 'scribe-recog-row-nm';
    langNm.textContent = 'Language';
    const selWrap = document.createElement('span');
    selWrap.className = 'scribe-recog-selwrap';
    // A native select, so the phone's own picker opens on a tap.
    const select = document.createElement('select');
    select.className = 'scribe-recog-select';
    select.setAttribute('aria-label', 'Language');
    for (const [code, name] of RECOGNIZE_LANGS) select.add(new Option(name, code));
    select.addEventListener('change', () => {
      this._pickRecognizeLang(select.value);
      // A changed setting decides whether the row shows the receipt or Start.
      this._syncModeBanner();
    });
    const selCaret = document.createElement('span');
    selCaret.innerHTML = CARET_SVG;
    selWrap.append(select, selCaret);
    langRow.append(langNm, selWrap);
    const speedRow = document.createElement('div');
    speedRow.className = 'scribe-recog-row';
    const speedNm = document.createElement('span');
    speedNm.className = 'scribe-recog-row-nm';
    speedNm.textContent = 'Speed';
    const seg = document.createElement('span');
    seg.className = 'scribe-sheet-seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Speed');
    const segBtn = (mode, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', () => {
        if (b.disabled) return;
        opt.recognizeMode = mode;
        speed.show(mode);
        this._syncModeBanner();
      });
      seg.appendChild(b);
      return b;
    };
    const segFast = segBtn('speed', 'Fast');
    const segAccurate = segBtn('quality', 'Accurate');
    speedRow.append(speedNm, seg);
    sheet.append(sheetHd, langRow, speedRow);
    this.pdfViewerElem.appendChild(sheet);
    sheet.inert = true;
    attachSheetDrag(sheet, sheetHd, { host: this.pdfViewerElem, resizable: false, onDismiss: () => this._closeRecognizeSheet() });
    const onSheetDocClick = (e) => {
      if (!sheet.classList.contains('open')) return;
      const t = /** @type {Node} */ (e.target);
      if (sheet.contains(t) || chip.contains(t) || two.contains(t)) return;
      this._closeRecognizeSheet();
    };
    document.addEventListener('click', onSheetDocClick);
    this._teardownCallbacks.push(() => document.removeEventListener('click', onSheetDocClick));
    // Capture plus preventDefault, so closing the sheet never also exits the mode.
    const onSheetKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !sheet.classList.contains('open')) return;
      e.preventDefault();
      this._closeRecognizeSheet();
    };
    document.addEventListener('keydown', onSheetKey, true);
    this._teardownCallbacks.push(() => document.removeEventListener('keydown', onSheetKey, true));
    this._recognizeSheetElem = sheet;
    const langNote = document.createElement('div');
    langNote.className = 'scribe-recog-note';
    langNote.setAttribute('role', 'status');
    langRow.after(langNote);
    this._recognizeSheetParts = {
      select, segFast, segAccurate, langNote,
    };
    // Clearing `_recognizeLangPick` makes any in-flight `_pickRecognizeLang` continuation and timer return early after teardown.
    this._teardownCallbacks.push(() => { this._recognizeLangPick = null; });
  }

  /**
   * Draw the Recognize Text controls from the run's state.
   * The phone's dock row, the desktop banner's Start and the settings sheet all read the same run.
   */
  _syncRecognizeRow({ fit = true } = {}) {
    if (!this._recognizeExtras) return;
    const { doc } = this;
    const opt = this.scribe.opt;
    const run = doc ? this._runOn(doc) : null;
    const held = doc ? this._libraryRecognition(doc) : null;
    const waiting = !run && !!held?.waiting;
    const ui = this._recognizeDockParts;
    const runBtn = this._recognizeRunBtn;
    const onPhone = runBtn.parentElement === this._recognizeDockUi;
    const offer = this._recognizeOffer();
    const shape = () => [
      this._modeBannerParts?.hint.textContent, runBtn.textContent, runBtn.disabled, runBtn.style.display, this._recognizeSettings.style.display, this._recognizeDeskParts.wrap.style.display,
    ].join('|');
    const before = fit ? shape() : null;
    runBtn.classList.toggle('busy', !!run || waiting);
    runBtn.textContent = run ? 'Recognizing…' : waiting ? 'Waiting…' : offer.pages === 0 && offer.again ? 'Recognize again' : 'Start';
    runBtn.disabled = !run && !waiting && (!!this._recognizeRun || !!this._recognizeLangPick || (offer.pages === 0 && !offer.again));
    this._recognizeSettings.style.display = run || waiting ? 'none' : '';
    const receipt = !run && !waiting && this._recognizeAlreadyRan();
    const failed = !run && !waiting && !!doc && this._recognizeFailedDoc === doc;
    const langCode = this._recognizeLangPick?.code ?? (opt.langs?.[0] || 'eng');
    const langName = this._recognizeLangName(langCode);
    const pickNote = this._recognizeLangPickFailure || (this._recognizeLangPick?.slow ? `Loading ${langName}…` : '');
    const fast = !!opt.vanillaMode || opt.recognizeMode === 'speed';
    const speedName = fast ? 'Fast' : 'Accurate';
    ui.chipLang.textContent = langName;
    ui.chipSpeed.textContent = ` · ${speedName}`;
    ui.twoLead.textContent = !receipt ? (this._recognizeFailedLang ? `Couldn’t load ${this._recognizeLangName(this._recognizeFailedLang)} — nothing changed` : 'Didn’t finish — nothing changed')
      : opt.vanillaMode || opt.ignorePdfText ? `✓ Recognized${opt.vanillaMode ? ' with Tesseract' : ''}${opt.ignorePdfText ? ', PDF text ignored' : ''}`
        : '✓ Recognized — text is selectable';
    ui.twoSumText.textContent = `${langName} · ${speedName}`;
    ui.chip.style.display = !run && !waiting && !receipt && !failed ? '' : 'none';
    ui.two.style.display = !run && !waiting && (receipt || failed) ? '' : 'none';
    ui.prog.style.display = run || waiting ? '' : 'none';
    ui.cancel.style.display = run || waiting ? '' : 'none';
    const dk = this._recognizeDeskParts;
    dk.wrap.style.display = (run || waiting) && !onPhone ? '' : 'none';
    runBtn.style.display = run || waiting || (onPhone && receipt) ? 'none' : '';
    // After a run the banner shows its receipt in the hint, which a queue event must not replace with the offer.
    if (!receipt && this._modeBannerParts && this._recognizeTool && this._modeBannerBtn === this._recognizeTool.toolbarElem) {
      const { hint } = this._modeBannerParts;
      if (run) hint.textContent = '';
      else if (waiting) hint.textContent = WAITING_HINTS[held?.waitingOn ?? 'queue'];
      else if (pickNote) hint.textContent = pickNote;
      else if (offer.pages === 0) hint.textContent = offer.again ? 'Text is already searchable. Recognize again to replace it.' : 'Text is already selectable on every page';
      else if (!offer.trusted) hint.textContent = 'Searchable text looks incomplete or low-quality. Recognize text to replace it.';
      else hint.textContent = '';
      hint.classList.toggle('scribe-mode-banner-hint-failed', !run && !waiting && !!this._recognizeLangPickFailure);
    }
    if (waiting) {
      ui.progLabel.textContent = 'Waiting…';
      ui.progFill.style.width = '0%';
      ui.progTrack.classList.remove('alive');
      ui.cancel.disabled = false;
      dk.cancel.classList.remove('disabled');
      dk.cancel.setAttribute('aria-disabled', 'false');
      dk.status.style.minWidth = '';
      dk.status.textContent = 'Waiting…';
    }
    if (run) {
      const n = run.done;
      const label = run.phase === 'canceling' ? 'Canceling…' : run.phase === 'finishing' ? 'Finishing…' : n === 0 ? 'Starting…' : `${n} of ${run.total} pages`;
      ui.progLabel.textContent = label;
      // An Accurate run ends with a pass that cannot be canceled, so its pages fill the first nine tenths of the bar.
      const span = run.mode === 'quality' ? 90 : 100;
      ui.progFill.style.width = `${run.total > 0 ? Math.round((n / run.total) * span) : 0}%`;
      ui.progTrack.classList.toggle('alive', n === 0 || run.phase !== 'running');
      ui.cancel.disabled = run.phase !== 'running';
      dk.cancel.classList.toggle('disabled', run.phase !== 'running');
      dk.cancel.setAttribute('aria-disabled', String(run.phase !== 'running'));
      // The count keeps the width of its longest wording, so the glyph beside it never moves mid-run.
      if (!run.statusWidth && !onPhone && dk.wrap.isConnected) {
        for (const text of ['Starting…', 'Canceling…', 'Finishing…', `${run.total} of ${run.total} pages`]) {
          dk.status.textContent = text;
          run.statusWidth = Math.max(run.statusWidth, Math.ceil(dk.status.getBoundingClientRect().width));
        }
      }
      dk.status.style.minWidth = run.statusWidth ? `${run.statusWidth}px` : '';
      dk.status.textContent = label;
    }
    // A language set by code is not in the list, so it is added as its own code rather than shown as another language.
    const sp = this._recognizeSheetParts;
    if (![...sp.select.options].some((o) => o.value === langCode)) sp.select.add(new Option(langCode, langCode));
    sp.select.value = langCode;
    sp.langNote.textContent = pickNote;
    sp.langNote.classList.toggle('failed', !!this._recognizeLangPickFailure);
    sp.segFast.classList.toggle('on', fast);
    sp.segFast.setAttribute('aria-pressed', String(fast));
    sp.segAccurate.classList.toggle('on', !fast);
    sp.segAccurate.setAttribute('aria-pressed', String(!fast));
    sp.segFast.disabled = !!opt.vanillaMode;
    sp.segAccurate.disabled = !!opt.vanillaMode;
    if (fit && before !== shape() && this._recognizeExtras.parentElement === this._modeBanner) this._shedModeBanner();
  }

  /** The Recognize Text row's subtitle in the phone's tools sheet. */
  _recognizeSheetSubtitle() {
    const run = this.doc ? this._runOn(this.doc) : null;
    if (run) {
      const n = run.done;
      return run.phase === 'canceling' ? 'Canceling…' : run.phase === 'finishing' ? 'Finishing…' : n === 0 ? 'Recognizing…' : `Recognizing — ${n} of ${run.total} pages`;
    }
    if (this.doc && this._libraryRecognition(this.doc)?.waiting) return 'Waiting…';
    return this._recognizeAlreadyRan() ? 'Recognized' : 'Make scanned pages selectable';
  }

  /**
   * Move keyboard focus out of a container before it becomes inert.
   * Focuses the first rendered, non-inert element in `openers`, falling back to the document's scroll container and finally blurring the active control.
   * Visibility is tested with `getClientRects()` because exiting the phone UI hides phone openers by stylesheet `display: none` before close handlers run while `style.display` stays empty.
   * @param {HTMLElement} surface
   * @param {Array<HTMLElement | null | undefined>} openers
   */
  _releaseFocus(surface, openers) {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !surface.contains(active)) return;
    for (const el of [...openers, this.scribe.scrollContainer]) {
      if (!el || !el.isConnected || el.getClientRects().length === 0 || el.closest('[inert]')) continue;
      el.focus({ preventScroll: true });
      if (document.activeElement === el) return;
    }
    active.blur();
  }

  /** Open the settings sheet, closing the tools sheet if it was open. */
  _openRecognizeSheet() {
    if (!this._recognizeSheetElem) return;
    this._closeModeSheet();
    this._syncRecognizeRow();
    this._recognizeSheetElem.inert = false;
    this._recognizeSheetElem.classList.add('open');
  }

  _closeRecognizeSheet() {
    const sheet = this._recognizeSheetElem;
    if (!sheet) return;
    const ui = this._recognizeDockParts;
    this._releaseFocus(sheet, ui ? [ui.chip, ui.two] : []);
    sheet.inert = true;
    sheet.classList.remove('open', 'dragging');
    // An inline offset outranks the class transform, so the one a dismissing drag leaves must not survive to the next open.
    sheet.style.transform = '';
  }

  /**
   * Reflect the running mode's target in the phone's docked verb bar.
   * The bar shows the picked lines' editing verbs, the picked placement's delete, or the open line session's toggles.
   * It stays hidden outside the phone layout and outside a mode.
   */
  _syncPhoneVerbBar() {
    const bar = this._vbarElem;
    const p = this._vbarParts;
    if (!bar || !p) return;
    const sv = this.scribe;
    const editing = !!sv._editTextLineEditor?.isOpen();
    const kind = !this._phoneUi ? null
      : (editing || sv._editTextActive) ? 'text'
        : sv._graphicsEditActive ? 'graphics'
          : this._fillSignTool?.isOpen() && selectedFillItem(sv) ? 'fill' : null;
    const was = bar.classList.contains('on');
    bar.classList.toggle('on', !!kind);
    this.pdfViewerElem.classList.toggle('scribe-vbar-on', !!kind);
    if (kind) {
      const sessionOn = kind === 'text' && editing;
      p.undo.style.display = '';
      p.redo.style.display = '';
      const fillSel = kind === 'fill' ? selectedFillItem(sv) : null;
      const fillText = !!fillSel && fillSel.row.type === 'freetext' && isFillTextRow(fillSel.row);
      p.edit.style.display = (kind === 'text' && !sessionOn) || fillText ? '' : 'none';
      p.bold.style.display = kind === 'text' ? '' : 'none';
      p.italic.style.display = kind === 'text' ? '' : 'none';
      p.copy.style.display = kind === 'text' && !sessionOn ? '' : 'none';
      p.font.style.display = kind === 'text' ? '' : 'none';
      p.sep.style.display = '';
      const sepAnchor = sessionOn ? p.hint : kind !== 'text' ? p.deselect : p.del;
      if (p.sep.nextSibling !== sepAnchor) bar.insertBefore(p.sep, sepAnchor);
      p.del.style.display = !sessionOn ? '' : 'none';
      p.deselect.style.display = kind !== 'text' ? '' : 'none';
      p.hint.style.display = sessionOn ? '' : 'none';
      p.done.style.display = sessionOn ? '' : 'none';
      if (kind === 'fill') {
        // The bar only appears for a picked item, so its verbs are always live.
        p.edit.disabled = false;
        p.del.disabled = false;
        p.deselect.disabled = false;
        p.del.title = 'Delete';
      } else if (kind === 'graphics') {
        const counts = sv._graphicsEditSelectedCounts?.() || { count: 0, images: 0, paths: 0 };
        const has = counts.count > 0;
        p.del.disabled = !has;
        p.deselect.disabled = !has;
        p.del.title = has ? graphicsDeleteLabel(counts) : 'Delete';
      } else if (sessionOn) {
        const line = sv._editTextLineEditor.lineOpen();
        const i = line && line.page ? line.page.lines.indexOf(line) : -1;
        p.hint.textContent = i >= 0 ? `Editing line ${i + 1}` : 'Editing line';
        p.bold.disabled = false;
        p.italic.disabled = false;
        p.bold.classList.remove('active');
        p.italic.classList.remove('active');
      } else {
        const lines = sv._editTextSelectedLines?.() || [];
        const has = lines.length > 0;
        p.edit.disabled = lines.length !== 1;
        p.copy.disabled = !has;
        p.del.disabled = !has;
        p.del.title = 'Delete';
        for (const [prop, btn] of /** @type {Array<['bold'|'italic', HTMLButtonElement]>} */ ([['bold', p.bold], ['italic', p.italic]])) {
          const s = has && sv._editTextStyleState ? sv._editTextStyleState(prop) : null;
          btn.disabled = !s || !s.present || s.locked;
          btn.classList.toggle('active', !!s && s.on);
        }
      }
      const targetLines = kind === 'text' ? (sv._editTextSelectedLines?.() || []) : [];
      p.color.style.display = kind === 'text' ? '' : 'none';
      p.color.disabled = !(sessionOn || targetLines.length > 0);
      p.font.disabled = p.color.disabled;
      p.color.style.setProperty('--scribe-text-ink', sv._editTextInkState?.().cur || '#000000');
      const colorRow = kind === 'text' && !!this._phoneColorRow && !p.color.disabled;
      this._phoneColorRow = colorRow;
      p.color.classList.toggle('active', colorRow);
      for (const el of [p.back, p.strip, p.custom, p.rowDone]) el.style.display = colorRow ? '' : 'none';
      if (colorRow) {
        for (const el of [p.undo, p.redo, p.edit, p.bold, p.italic, p.color, p.font, p.copy, p.sep, p.del, p.deselect, p.hint, p.done]) el.style.display = 'none';
        this._fillPhoneColorStrip();
      } else if (this._colorSheetElem?.classList.contains('open')) {
        this._closePhoneColorSheet(true);
      }
      if (colorRow || kind !== 'text') this._closePhoneFontSheet();
    } else {
      this._phoneColorRow = false;
      if (this._colorSheetElem?.classList.contains('open')) this._closePhoneColorSheet(true);
      this._closePhoneFontSheet();
    }
    this._syncUndoState();
    if (was !== !!kind && this.scribe.scrollContainer) this._relayout();
  }

  /** Open or close the phone verb bar's swatch row (the text-color verb, Back and Done). */
  _togglePhoneColorRow() {
    this._phoneColorRow = !this._phoneColorRow;
    if (!this._phoneColorRow) this._closePhoneColorSheet(true);
    this._syncPhoneVerbBar();
  }

  /** Fill the swatch row: the document's inks (this session's first), a divider, then the standard set; the target's ink ringed. */
  _fillPhoneColorStrip() {
    const p = this._vbarParts;
    const sv = this.scribe;
    const cs = sv._editTextColorState?.() || { present: false, color: null, mixed: false };
    const cur = cs.mixed ? null : cs.color;
    const inks = docInkGroup(sv, sv._editTextInkState?.().applied || []);
    p.strip.replaceChildren();
    /**
     * @param {string} hex
     * @param {string} title
     */
    const sw = (hex, title) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'scribe-tc-sw';
      b.style.setProperty('--c', hex);
      b.title = title;
      b.setAttribute('aria-label', title);
      if (hex === cur) b.classList.add('active');
      b.addEventListener('click', () => sv._editTextSetColor?.(hex));
      return b;
    };
    for (const i of inks) p.strip.appendChild(sw(i.hex, `${inkName(i.hex)} · ${i.count} word${i.count === 1 ? '' : 's'}`));
    if (inks.length > 0) {
      const sep = document.createElement('span');
      sep.className = 'scribe-vstrip-sep';
      p.strip.appendChild(sep);
    }
    for (const [hex, name] of STANDARD_INKS) if (!inks.some((i) => i.hex === hex)) p.strip.appendChild(sw(hex, name));
  }

  /** The picker page as a sheet above the verb bar; no scrim, so the line under it shows the preview. */
  _openPhoneColorSheet() {
    const sv = this.scribe;
    if (!this._colorSheetElem) {
      const sheet = document.createElement('div');
      sheet.className = 'scribe-sheet scribe-tc-sheet scribe-edit-text-tools';
      const hd = document.createElement('div');
      hd.className = 'scribe-sheet-hd';
      const pill = document.createElement('div');
      pill.className = 'scribe-sheet-pill';
      hd.appendChild(pill);
      const host = document.createElement('div');
      sheet.append(hd, host);
      this.pdfViewerElem.appendChild(sheet);
      sheet.inert = true;
      attachSheetDrag(sheet, hd, { host: this.pdfViewerElem, resizable: false, onDismiss: () => this._closePhoneColorSheet(true) });
      this._colorSheetElem = sheet;
      this._colorSheetHost = host;
    }
    const cs = sv._editTextColorState?.() || { color: null, mixed: false };
    const start = (!cs.mixed && cs.color) || sv._editTextInkState?.().cur || '#000000';
    createColorPicker(/** @type {HTMLDivElement} */ (this._colorSheetHost), {
      preview: (hex) => sv._editTextPreviewColor?.(hex),
      apply: (hex) => { this._closePhoneColorSheet(false); sv._editTextSetColor?.(hex); },
      cancel: () => this._closePhoneColorSheet(true),
      sample: (onPick, onMove, onCancel) => sv._editTextSample?.(onPick, { onMove, onCancel }),
    }, start, { sampler: true, noFocus: true });
    this._colorSheetElem.inert = false;
    this._colorSheetElem.classList.add('open');
  }

  /** @param {boolean} revert - Lift the preview the picker left on the line. */
  _closePhoneColorSheet(revert) {
    if (revert) this.scribe._editTextPreviewColor?.(null);
    const sheet = this._colorSheetElem;
    if (!sheet) return;
    this._releaseFocus(sheet, [this._vbarParts?.custom]);
    sheet.inert = true;
    sheet.classList.remove('open', 'dragging');
    sheet.style.transform = '';
  }

  _openPhoneFontSheet() {
    const sv = this.scribe;
    if (!this._fontSheetElem) {
      const sheet = document.createElement('div');
      sheet.className = 'scribe-sheet scribe-font-sheet scribe-edit-text-tools';
      const hd = document.createElement('div');
      hd.className = 'scribe-sheet-hd';
      const pill = document.createElement('div');
      pill.className = 'scribe-sheet-pill';
      hd.appendChild(pill);
      const host = document.createElement('div');
      sheet.append(hd, host);
      this.pdfViewerElem.appendChild(sheet);
      sheet.inert = true;
      attachSheetDrag(sheet, hd, { host: this.pdfViewerElem, resizable: false, onDismiss: () => this._closePhoneFontSheet() });
      this._fontSheetElem = sheet;
    }
    const sheet = this._fontSheetElem;
    const host = /** @type {HTMLDivElement} */ (sheet.lastElementChild);
    host.replaceChildren();
    const title = document.createElement('div');
    title.className = 'scribe-tc-pkhd';
    title.textContent = 'Font';
    host.appendChild(title);
    const fs = sv._editTextFontState?.() || { present: false, fontId: null, mixed: false };
    const cur = fs.mixed ? null : (fs.fontId || null);
    /** @type {Array<HTMLDivElement>} */
    const rows = [];
    /**
     * @param {string} id
     * @param {string} name
     * @param {?string} css
     * @param {?number} count
     */
    const mkRow = (id, name, css, count) => {
      const row = document.createElement('div');
      row.className = `scribe-tc-font-row${id === cur ? ' active' : ''}`;
      row.setAttribute('role', 'option');
      row.dataset.family = id;
      const chk = document.createElement('span');
      chk.className = 'scribe-tc-font-chk';
      chk.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
        + ' style="display:block;width:100%;height:100%;" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>';
      const nm = document.createElement('span');
      nm.className = 'scribe-tc-font-nm';
      nm.textContent = name;
      if (css && count !== null) setDocFontFace(nm, css, 17, 24);
      else if (css) nm.style.fontFamily = css;
      row.append(chk, nm);
      if (count !== null) {
        const ct = document.createElement('span');
        ct.className = 'scribe-tc-font-ct';
        ct.textContent = `${count} line${count === 1 ? '' : 's'}`;
        row.appendChild(ct);
      }
      row.addEventListener('click', () => {
        if (row.classList.contains('disabled')) return;
        this._closePhoneFontSheet();
        sv._editTextSetFont?.(id);
      });
      rows.push(row);
      return row;
    };
    const builtInHd = document.createElement('div');
    builtInHd.className = 'scribe-tc-hd';
    builtInHd.textContent = 'Built-in';
    builtInHd.style.display = 'none';
    host.appendChild(builtInHd);
    for (const f of FACE_FAMILIES) host.appendChild(mkRow(f.id, f.name, faceCssFamily(f.id), null));
    sheet.inert = false;
    sheet.classList.add('open');
    /** @type {?Record<string, {fits: boolean, reason?: string}>} */
    let fits = null;
    const applyFits = () => {
      if (!fits) return;
      for (const row of rows) {
        const r = fits[/** @type {string} */ (row.dataset.family)];
        if (r && !r.fits) { row.classList.add('disabled'); row.title = r.reason || ''; }
      }
    };
    sv._editTextFontFits?.().then((result) => {
      if (!sheet.classList.contains('open') || !result) return;
      fits = result;
      applyFits();
    }).catch(() => {});
    sv._editTextDocFonts?.().then((docs) => {
      if (!sheet.classList.contains('open') || !docs || docs.length === 0) return;
      const dhd = document.createElement('div');
      dhd.className = 'scribe-tc-hd';
      dhd.textContent = 'In this document';
      const frag = document.createDocumentFragment();
      frag.appendChild(dhd);
      for (const d of docs) frag.appendChild(mkRow(d.id, d.name, d.css, d.lines));
      host.insertBefore(frag, builtInHd);
      builtInHd.style.display = '';
      applyFits();
    }).catch(() => {});
  }

  _closePhoneFontSheet() {
    const sheet = this._fontSheetElem;
    if (!sheet) return;
    this._releaseFocus(sheet, [this._vbarParts?.font]);
    sheet.inert = true;
    sheet.classList.remove('open', 'dragging');
    sheet.style.transform = '';
  }

  /**
   * Whether the focused element is a text field with an undo of its own.
   * @returns {boolean}
   */
  _fieldOwnsUndo() {
    if (this.scribe._editTextLineEditor?.isOpen()) return false;
    const el = document.activeElement;
    return el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA)$/.test(el.tagName));
  }

  /**
   * Undo or redo one step from the UI controls.
   * @param {boolean} redo
   */
  _doUndo(redo) {
    const sv = this._activeViewer();
    const ed = sv._editTextLineEditor;
    if (ed?.isOpen()) {
      if (redo) ed.redo(); else ed.undo();
    } else if (redo) sv.redo();
    else sv.undo();
    this._syncUndoState();
  }

  /**
   * Reflect the undo/redo stacks and the mode session's dirty state in every undo control.
   * The history has no change event, so call this after anything that can move the stacks.
   */
  _syncUndoState() {
    const sv = this._activeViewer();
    const { doc } = sv;
    const ed = sv._editTextLineEditor;
    const session = !!ed?.isOpen();
    const canUndo = session ? ed.canUndo() : !!(doc && doc.docHistory.undoStack.length > sv.undoFloor);
    const canRedo = session ? ed.canRedo() : !!(doc && doc.canRedo);
    if (this._undoBtnElem) this._undoBtnElem.classList.toggle('disabled', !canUndo);
    if (this._redoBtnElem) this._redoBtnElem.classList.toggle('disabled', !canRedo);
    if (this._vbarParts) {
      this._vbarParts.undo.disabled = !canUndo;
      this._vbarParts.redo.disabled = !canRedo;
    }
    if (this._fsUndoBtn) this._fsUndoBtn.classList.toggle('disabled', !canUndo);
    const record = this._modes.activeRecord();
    const dirty = this._modes.dirty(record);
    const savable = dirty && !(record?.draftOwner != null && record.doc.pageMetrics.length === 0);
    if (this._dockModeParts?.save) this._dockModeParts.save.disabled = !savable;
    if (this._modeBannerParts?.save) this._modeBannerParts.save.disabled = !savable;
    if (record && this._tabs.includes(record) && !!record.unsaved !== dirty) this._renderTabs();
    // Every edit and selection change passes through here, so the proofreading count follows them.
    this._syncProofreadRow();
  }

  /** Acknowledge a destructive action with one soft swell of the toolbar undo button. */
  _pulseUndoButton() {
    this._syncUndoState();
    const btn = this._undoBtnElem;
    if (!btn) return;
    if (this._undoSwellT) clearTimeout(this._undoSwellT);
    btn.classList.remove('scribe-undo-swell');
    // Re-adding on the next frame restarts the animation when actions land back to back.
    requestAnimationFrame(() => {
      btn.classList.add('scribe-undo-swell');
      this._undoSwellT = setTimeout(() => {
        this._undoSwellT = null;
        btn.classList.remove('scribe-undo-swell');
      }, 800);
    });
  }

  /** Swap the mode row and banner's exit buttons between Done and Save/Discard. */
  _syncModeExitButtons() {
    const sessionExit = this._modes.sessionSaves();
    for (const parts of [this._dockModeParts, this._modeBannerParts]) {
      if (!parts || !parts.save) continue;
      parts.save.style.display = sessionExit ? '' : 'none';
      parts.discard.style.display = sessionExit ? '' : 'none';
      parts.done.style.display = sessionExit ? 'none' : '';
    }
    this._syncUndoState();
  }

  /** Disarm the highlight marker and Redact, whose armed state belongs to the document they were armed over. */
  _disarmMarkers() {
    if (!this._highlightTool?.isArmed() && !this._redactTool?.isArmed()) return;
    this._highlightTool?.setArmed(false);
    this._redactTool?.setArmed(false);
    this._syncRecognizePrompt();
  }

  /**
   * Build the mode bar's Tools button and the popover the tools move into when the row cannot fit them.
   * @returns {NonNullable<ScribePDFViewer['_modeBannerFold']>}
   */
  _ensureModeBannerFold() {
    if (this._modeBannerFold) return this._modeBannerFold;
    const banner = /** @type {HTMLDivElement} */ (this._modeBanner);
    const parts = /** @type {NonNullable<ScribePDFViewer['_modeBannerParts']>} */ (this._modeBannerParts);
    const btn = document.createElement('button');
    btn.type = 'button';
    // The line editor's press rule ignores the class, so a press here does not commit the open line.
    btn.className = 'scribe-mode-banner-fold scribe-edit-text-tools';
    btn.title = 'Tools';
    btn.style.display = 'none';
    const ic = document.createElement('span');
    ic.innerHTML = MODE_BANNER_FOLD_SVG;
    const label = document.createElement('span');
    label.className = 'scribe-mode-banner-fold-label';
    label.textContent = 'Tools';
    btn.append(ic, label);
    const menu = document.createElement('div');
    menu.className = 'scribe-mode-banner-fold-menu scribe-edit-text-tools';
    menu.hidden = true;
    const onPress = (/** @type {PointerEvent} */ e) => {
      if (e.target instanceof Node && (menu.contains(e.target) || btn.contains(e.target))) return;
      close();
    };
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    const close = () => {
      if (menu.hidden) return;
      menu.hidden = true;
      btn.classList.remove('active');
      document.removeEventListener('pointerdown', onPress, true);
      document.removeEventListener('keydown', onKey, true);
    };
    btn.addEventListener('click', () => {
      if (!menu.hidden) { close(); return; }
      menu.hidden = false;
      btn.classList.add('active');
      document.addEventListener('pointerdown', onPress, true);
      document.addEventListener('keydown', onKey, true);
    });
    banner.insertBefore(btn, parts.exit);
    banner.appendChild(menu);
    this._teardownCallbacks.push(close);
    this._modeBannerFold = { btn, menu, close };
    return this._modeBannerFold;
  }

  /** Show the active mode's help note under the banner's `?` button. */
  _showModeHelpTip() {
    const parts = this._modeBannerParts;
    if (!parts || !this._modeHelpText || !this._modeBanner) return;
    if (!this._modeHelpTip) {
      const tip = document.createElement('div');
      tip.className = 'scribe-tip scribe-mode-help-tip';
      tip.setAttribute('role', 'tooltip');
      this.pdfViewerElem.appendChild(tip);
      this._modeHelpTip = tip;
    }
    const tip = this._modeHelpTip;
    tip.textContent = this._modeHelpText;
    const root = this.pdfViewerElem.getBoundingClientRect();
    const a = parts.help.getBoundingClientRect();
    const b = this._modeBanner.getBoundingClientRect();
    tip.style.left = `${Math.round(Math.max(6, Math.min(a.left - root.left - 6, root.width - tip.offsetWidth - 6)))}px`;
    tip.style.top = `${Math.round(b.bottom - root.top + 5)}px`;
    tip.classList.add('on');
  }

  /** Hide and unpin the mode help note. */
  _hideModeHelpTip() {
    this._setModeHelpPinned(false);
    this._modeHelpTip?.classList.remove('on');
  }

  /**
   * Pin or unpin the mode help note.
   * While pinned, the note stays open across pointer and focus changes until Escape, another click on `?`, or a press elsewhere.
   * @param {boolean} on
   */
  _setModeHelpPinned(on) {
    if (this._modeHelpPinned === on) return;
    this._modeHelpPinned = on;
    this._modeBannerParts?.help.classList.toggle('on', on);
    if (!on) {
      this._modeHelpUnpin?.();
      this._modeHelpUnpin = null;
      this._modeHelpTip?.classList.remove('on');
      return;
    }
    const onPress = (/** @type {PointerEvent} */ e) => {
      if (e.target instanceof Node && this._modeBannerParts?.help.contains(e.target)) return;
      this._setModeHelpPinned(false);
    };
    // Listen in the capture phase so Escape closes the note before the viewer's Escape handler exits the mode.
    const onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      this._setModeHelpPinned(false);
    };
    document.addEventListener('pointerdown', onPress, true);
    document.addEventListener('keydown', onKey, true);
    this._modeHelpUnpin = () => {
      document.removeEventListener('pointerdown', onPress, true);
      document.removeEventListener('keydown', onKey, true);
    };
    this._showModeHelpTip();
  }

  /** Progressive-fit pass that sheds mode-banner items until the row fits its width. */
  _shedModeBanner() {
    const banner = this._modeBanner;
    const parts = this._modeBannerParts;
    if (!banner || !parts || banner.style.display === 'none') { this._modeBannerShed = 0; return; }
    const fold = this._ensureModeBannerFold();
    const fixed = new Set([parts.ic, parts.name, parts.help, parts.dot, parts.hint, parts.gap, parts.exit, fold.btn, fold.menu]);
    // Check the DOM labels instead of `this._modeBannerShed` because a tool cluster remounted after a document switch keeps its prior labels.
    const wasShort = [...banner.querySelectorAll('[data-short]')].some((el) => el.dataset.short !== el.dataset.long && el.textContent === el.dataset.short);
    fold.close();
    for (const el of /** @type {HTMLElement[]} */ ([...fold.menu.children])) {
      banner.insertBefore(el, el.dataset.bannerSlot === 'head' ? parts.dot : parts.exit);
      delete el.dataset.bannerSlot;
    }
    fold.btn.style.display = 'none';
    fold.btn.classList.remove('icon-only');
    banner.classList.remove('scribe-mode-banner-nokbd', 'scribe-mode-banner-compact');
    parts.name.style.display = '';
    parts.ic.style.display = '';
    const hasHint = !!parts.hint.textContent;
    const showHint = (/** @type {boolean} */ on) => {
      parts.hint.style.display = on && hasHint ? '' : 'none';
      parts.dot.style.display = on && hasHint ? '' : 'none';
    };
    const setLabels = (/** @type {boolean} */ short) => {
      for (const el of /** @type {NodeListOf<HTMLElement>} */ (banner.querySelectorAll('[data-short]'))) {
        const text = short ? el.dataset.short : el.dataset.long;
        el.textContent = text ?? '';
        if (el.dataset.short === '') el.style.display = text ? '' : 'none';
      }
      this._modeBannerShed = short ? 2 : 0;
      this._syncProofreadRow();
      this._syncCompareRow();
    };
    showHint(true);
    if (wasShort) setLabels(false);
    this._modeBannerShed = 0;
    const fits = () => banner.scrollWidth <= banner.clientWidth + 0.5;
    if (fits() && (!hasHint || parts.hint.clientWidth >= Math.min(MODE_BANNER_HINT_MIN_WIDTH, parts.hint.scrollWidth))) return;
    showHint(false);
    this._modeBannerShed = 1;
    if (fits()) return;
    setLabels(true);
    if (fits()) return;
    const tools = /** @type {HTMLElement[]} */ ([...banner.children]).filter((el) => !fixed.has(el));
    for (const el of tools) {
      el.dataset.bannerSlot = el.compareDocumentPosition(parts.dot) & Node.DOCUMENT_POSITION_FOLLOWING ? 'head' : 'tail';
      fold.menu.appendChild(el);
    }
    fold.btn.style.display = tools.length ? '' : 'none';
    this._modeBannerShed = 3;
    if (fits()) return;
    fold.btn.classList.add('icon-only');
    this._modeBannerShed = 4;
    if (fits()) return;
    banner.classList.add('scribe-mode-banner-nokbd');
    this._modeBannerShed = 5;
    if (fits()) return;
    parts.name.style.display = 'none';
    this._modeBannerShed = 6;
    if (fits()) return;
    parts.ic.style.display = 'none';
    banner.classList.add('scribe-mode-banner-compact');
    this._modeBannerShed = 7;
  }

  /**
   * Track the line editor's open state in the phone layout.
   * Opening reserves space above the software keyboard and zooms the line's column to the screen so the caret is placeable.
   * Closing restores the previous zoom and scroll.
   * @param {boolean} open
   */
  _onPhoneLineEditorOpen(open) {
    if (!this._phoneUi) {
      this._syncPhoneVerbBar();
      return;
    }
    const sv = this.scribe;
    if (open) {
      this._phoneLineEditing = true;
      this.pdfViewerElem.classList.add('scribe-line-editing');
      if (!this._phoneEditRestore) {
        this._phoneEditRestore = {
          zoom: sv.zoomLevel, left: sv.scrollContainer.scrollLeft, top: sv.scrollContainer.scrollTop,
        };
      }
      const line = sv._editTextLineEditor?.lineOpen();
      const canvas = this.pdfViewerElem.querySelector('.scribe-edit-text-editor');
      if (line && line.page && canvas && this.scribe._contentWidth > 0) {
        // The zoom anchors on the editor canvas, so the line holds still instead of drifting with the viewport center.
        const colBox = line.par?.bbox || line.bbox;
        const fitZoom = sv.scrollContainer.clientWidth / this.scribe._contentWidth;
        let target = (sv.scrollContainer.clientWidth - 32) / Math.max(40, colBox.right - colBox.left);
        target = Math.max(fitZoom, Math.min(target, fitZoom * 2.6));
        const r = canvas.getBoundingClientRect();
        sv.zoom(target / sv.zoomLevel, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
      }
      this._relayout();
      this._phoneEditEnsureVisible();
    } else {
      this._phoneLineEditing = false;
      this.pdfViewerElem.classList.remove('scribe-line-editing');
      const r = this._phoneEditRestore;
      this._phoneEditRestore = null;
      this._relayout();
      // The reading position must land exactly where the edit began, or the zoom out loses the user's place.
      if (r && sv.scrollContainer) {
        if (sv.zoomLevel !== r.zoom) sv.zoom(r.zoom / sv.zoomLevel);
        sv.scrollContainer.scrollLeft = r.left;
        sv.scrollContainer.scrollTop = r.top;
      }
    }
    this._syncPhoneVerbBar();
  }

  /**
   * Scroll the open line edit clear of the keyboard and the editing bar.
   * Runs on open and again whenever the keyboard inset changes, since the keyboard rises after the focus.
   */
  _phoneEditEnsureVisible() {
    if (!this._phoneLineEditing) return;
    const sv = this.scribe;
    const canvas = this.pdfViewerElem.querySelector('.scribe-edit-text-editor');
    const cont = sv.scrollContainer;
    if (!canvas || !cont) return;
    const r = canvas.getBoundingClientRect();
    const cr = cont.getBoundingClientRect();
    const dy = (r.top + r.height / 2) - (cr.top + cr.height * 0.4);
    if (Math.abs(dy) > 4) cont.scrollTop += dy;
    const line = sv._editTextLineEditor?.lineOpen();
    if (line && line.page) {
      const colLeft = (line.par?.bbox || line.bbox).left;
      const client = sv.contentToClient(line.page.n, { x: colLeft, y: 0 });
      if (Math.abs(client.x - (cr.left + 16)) > 4) cont.scrollLeft += client.x - (cr.left + 16);
    }
  }

  /** Cap the app menu's height to the available vertical space in the viewer. */
  _syncMenuCap() {
    const cap = this._phoneUi && this._dockElem ? Math.max(120, this._height - this._bottomBarsHeight() - 24) : this._height - this.toolbarHeight - 8;
    this.pdfViewerElem.style.setProperty('--scribe-menu-max', `${cap}px`);
  }

  /** Re-apply the drop zone, canvas and thumbnail-panel sizing from the current dimensions and bar heights. */
  _relayout({ inset: tweenInset = null } = {}) {
    const top = this._topBarsHeight();
    // The empty-state drop zone starts under the tab strip, or its clear top band takes the tabs' clicks.
    if (this.dropZone) {
      this.dropZone.style.top = `${top}px`;
      this.dropZone.style.width = `${this._width - 6}px`;
      this.dropZone.style.height = `${this._height - top - this._bottomBarsHeight()}px`;
    }
    if (this._paneMsg) {
      this._paneMsg.style.top = `${top}px`;
      this._paneMsg.style.height = `${this._height - top - this._bottomBarsHeight()}px`;
    }
    if (!this.scribe.scrollContainer) return;
    this._syncMenuCap();
    // The view-switch strip owns a band under the toolbar, and every view starts below it.
    const stripH = (this._sidebarTabsElem && !this._phoneUi) ? SIDEBAR_TABS_HEIGHT : 0;
    const panelTop = top + stripH;
    if (this._sidebarTabsElem) this._sidebarTabsElem.style.top = `${top}px`;
    if (this._thumbnailPanel) {
      this._thumbnailPanel.panelElem.style.top = `${panelTop}px`;
      this._thumbnailPanel.panelElem.style.height = `${this._height - panelTop}px`;
    }
    if (this._bookmarksPanel) {
      this._bookmarksPanel.panelElem.style.top = `${panelTop}px`;
      this._bookmarksPanel.panelElem.style.height = `${this._height - panelTop}px`;
    }
    if (this._commentsPanel) {
      this._commentsPanel.panelElem.style.top = `${panelTop}px`;
      this._commentsPanel.panelElem.style.height = `${this._height - panelTop}px`;
    }
    if (this._phoneUi && this._automatePanel?.isOpen()) this._automatePanel.close();
    // A sidebar animation owns the document inset on its own clock, so only the tween's own calls, which pass the frame's inset, run past here.
    // The panel top/height set above are still safe to keep in sync every frame.
    if (this._sidebarAnim && tweenInset === null) return;
    // Inset the document by the open view's width so it centers in the area beside the sidebar, not under it.
    // Keep at least a sliver of document even if the panel is wider than the viewport.
    const activePanel = this._panelFor(this._activeSidebar);
    const panelW = activePanel ? (parseFloat(activePanel.panelElem.style.width) || 0) : 0;
    if (this._sidebarTabsElem && activePanel) {
      this._sidebarTabsElem.style.width = `${panelW}px`;
      // Equal shares of the track would center the tabs' glyphs on fractional pixels, so each tab gets an even whole width.
      // The pixels subtracted are the strip's side padding and right border and the track's padding and gaps, as its CSS sets them.
      const tabs = Object.values(this._sidebarTabElems).filter((t) => t.style.display !== 'none');
      const inner = panelW - 12 - 1 - 4 - 2 * (tabs.length - 1);
      const tabW = Math.max(0, Math.floor(inner / Math.max(1, tabs.length) / 2) * 2);
      for (const t of tabs) t.style.flex = `0 0 ${tabW}px`;
    }
    const colW = this._columnWidth();
    const inset = Math.min(tweenInset === null ? panelW : Math.max(0, tweenInset), Math.max(0, this._width - colW - 80));
    const rightW = (this._automatePanel && this._automatePanel.isOpen())
      ? Math.min(this._automatePanel.width, Math.max(0, this._width - colW - inset - 80)) : 0;
    const areaW = this._width - colW - inset - rightW;
    const areaH = this._height - top - this._docBottomInset();
    const group = this._rightGroup;
    const coversGroup = !!group && this._modeBannerOn && this._bannerCoversGroup();
    let groupW = 0;
    if (group && this._modeBannerOn && !coversGroup && areaW < 2 * GROUP_MIN_WIDTH) {
      groupW = Math.round(Math.max(GROUP_NARROW_MIN_WIDTH, Math.min(areaW - LANE_BANNER_MIN_WIDTH, areaW * this._rightGroupFrac)));
    } else if (group) {
      groupW = Math.round(Math.max(GROUP_MIN_WIDTH, Math.min(areaW - GROUP_MIN_WIDTH, areaW * this._rightGroupFrac)));
    }
    this._rightGroupAreaW = areaW;
    this._groupW = groupW;
    if (this._sidebarTabsElem) this._sidebarTabsElem.style.left = `${colW}px`;
    for (const key of SIDEBAR_VIEW_KEYS) {
      const panel = this._panelFor(key);
      if (panel && !this._phoneUi) panel.panelElem.style.left = `${colW}px`;
    }
    // Both overlay tracks are positioned against the full-width container, so each is moved to the document's edge by hand.
    const modeInset = this._modeBannerOn ? MODE_BANNER_HEIGHT : 0;
    const topInset = modeInset + (this._recognizePromptOn ? MODE_BANNER_HEIGHT : 0);
    const groupTopInset = coversGroup ? MODE_BANNER_HEIGHT : 0;
    this._modeBannerMask = (this._modeBannerOn ? 1 : 0) | (modeInset ? 2 : 0) | (groupTopInset ? 4 : 0);
    if (this._vScrollTrack) {
      this._vScrollTrack.style.right = `${rightW + groupW}px`;
      this._vScrollTrack.style.top = `${topInset}px`;
    }
    if (this._hScrollTrack) this._hScrollTrack.style.left = `${colW + inset}px`;
    const sc = this.scribe.scrollContainer;
    const laneScroll = sc.scrollTop;
    const laneDelta = topInset - (parseFloat(sc.style.marginTop) || 0);
    sc.style.marginLeft = `${colW + inset}px`;
    sc.style.marginTop = `${topInset}px`;
    this.scribe.resize(areaW - groupW, areaH - topInset);
    const laneShift = laneScroll > 0 ? laneDelta : 0;
    if (laneShift) sc.scrollTop = laneScroll + laneShift;
    this._refitAuto(this.scribe, laneScroll, laneShift);
    if (laneShift) this._compare?.expectScroll?.(0, sc.scrollTop);
    if (this._tabStripElem) {
      this._tabStripElem.style.marginLeft = colW ? `${colW}px` : '';
      this._tabStripElem.style.width = group ? `${inset + areaW - groupW}px` : (colW ? `${this._width - colW}px` : '');
    }
    this._laneBox = {
      left: colW + inset, top, width: areaW - groupW, height: areaH,
    };
    this._positionBanners();
    if (this._emptyDocZone) {
      Object.assign(this._emptyDocZone.style, {
        left: `${colW + inset}px`, top: `${top + topInset}px`, width: `${areaW - groupW}px`, height: `${areaH - topInset}px`,
      });
    }
    if (group) {
      const left = colW + inset + areaW - groupW;
      const band = this._tabStripVisible ? TAB_STRIP_HEIGHT + 1 : 0;
      const groupTop = top - band;
      const noticeH = group.notice.style.display === 'none' ? 0 : GROUP_NOTICE_HEIGHT;
      const gsc = group.viewer.scrollContainer;
      const groupScroll = gsc.scrollTop;
      const groupDelta = groupTopInset - (parseFloat(group.strip.tabStripElem.style.marginBottom) || 0);
      group.strip.tabStripElem.style.marginBottom = groupTopInset ? `${groupTopInset}px` : '';
      Object.assign(group.el.style, {
        left: `${left}px`, top: `${groupTop}px`, width: `${groupW}px`, height: `${areaH + band}px`,
      });
      Object.assign(group.sash.style, { left: `${left}px`, top: `${groupTop}px`, height: `${areaH + band}px` });
      layoutGroupSidebar(group, groupW, Math.max(1, areaH + band - TAB_STRIP_HEIGHT - 1 - groupTopInset - noticeH));
      const groupShift = groupScroll > 0 ? groupDelta : 0;
      if (groupShift) gsc.scrollTop = groupScroll + groupShift;
      this._refitAuto(group.viewer, groupScroll, groupShift);
      if (groupShift) this._compare?.expectScroll?.(1, gsc.scrollTop);
    }
    for (const inst of this._libraryInstances) inst.positionSurface?.();
    if (this.dropZone && group) this.dropZone.style.width = `${colW + inset + areaW - groupW - 6}px`;
    // The scrollbar refresh rereads the scroll metrics the resize above just invalidated, forcing a synchronous reflow.
    if (this._updateScrollbars && !this._sidebarDragActive) this._updateScrollbars();
  }

  /**
   * The panel handle backing a sidebar view, or null.
   * @param {'thumbnails'|'bookmarks'|'comments'|null} key
   * @returns {?ReturnType<typeof createThumbnailPanel> | ?ReturnType<typeof createBookmarksPanel> | ?ReturnType<typeof createCommentsPanel>}
   */
  _panelFor(key) {
    if (key === 'thumbnails') return this._thumbnailPanel;
    if (key === 'bookmarks') return this._bookmarksPanel;
    if (key === 'comments') return this._commentsPanel;
    return null;
  }

  /**
   * Handle a click on a sidebar view's toolbar icon (the radio group with deselect): open the sidebar to `key`,
   * switch to it in place when the other view is open, or close the sidebar when `key` is already the open view.
   * @param {'thumbnails'|'bookmarks'|'comments'} key
   */
  async _requestSidebar(key) {
    if (!this._panelFor(key)) return;
    const prev = this._activeSidebar;
    const next = prev === key ? null : key; // clicking the open view closes the sidebar
    if (next === prev) return;
    if (prev === 'thumbnails' && this._editPagesTool?.isActive() && !(await this._modes.leave())) return;
    if (this._activeSidebar !== prev) return;
    this._activeSidebar = next;
    for (const k of SIDEBAR_VIEW_KEYS) this._panelFor(k)?.toggleElem.classList.toggle('active', next === k);
    this._transitionSidebar(prev, next);
    this._syncSidebarControls();
    if (this._automatePanel) this._automatePanel.syncSidebar();
  }

  /**
   * Apply a sidebar resize dragged from the bookmarks or comments view, keeping every view one shared width.
   * @param {number} desiredWidth
   * @param {'start'|'move'|'end'} phase
   */
  _resizeSidebar(desiredWidth, phase) {
    if (!this._thumbnailPanel || !this._bookmarksPanel) return;
    if (phase === 'start') {
      // One layout read here lets every move clamp with pure arithmetic.
      this._sidebarResizeBounds = this._thumbnailPanel.getResizeBounds();
      this._beginSidebarResize();
      return;
    }
    if (phase === 'end') {
      const applied = this._thumbnailPanel.setWidth(desiredWidth);
      this._bookmarksPanel.panelElem.style.width = `${applied}px`;
      if (this._commentsPanel) this._commentsPanel.panelElem.style.width = `${applied}px`;
      this._sidebarResizeBounds = null;
      this._endSidebarResize();
      return;
    }
    const b = this._sidebarResizeBounds;
    const applied = b ? Math.max(b.min, Math.min(b.max, desiredWidth)) : desiredWidth;
    this._bookmarksPanel.panelElem.style.width = `${applied}px`;
    if (this._commentsPanel) this._commentsPanel.panelElem.style.width = `${applied}px`;
    this._relayout();
  }

  /**
   * Open sidebar view `key` without the slide.
   * @param {'thumbnails'|'bookmarks'|'comments'} key
   */
  showSidebarNow(key) {
    const panel = this._panelFor(key);
    if (!panel) return;
    this._activeSidebar = key;
    for (const k of SIDEBAR_VIEW_KEYS) this._panelFor(k)?.toggleElem.classList.toggle('active', key === k);
    const el = panel.panelElem;
    el.style.transition = 'none';
    panel.setVisible(true);
    requestAnimationFrame(() => { el.style.transition = ''; });
    // setVisible re-insets the document only for the thumbnail view, so the other views need this relayout.
    if (this.scribe.scrollContainer) this._relayout();
    this._syncSidebarControls();
  }

  /** Close the open sidebar view without the slide, remembering it for the next load. */
  hideSidebarNow() {
    const open = this._panelFor(this._activeSidebar);
    if (!open) return;
    this._sidebarWhenLoaded = this._activeSidebar;
    this._activeSidebar = null;
    open.toggleElem.classList.remove('active');
    const el = open.panelElem;
    el.style.transition = 'none';
    open.setVisible(false);
    requestAnimationFrame(() => { el.style.transition = ''; });
    if (this.scribe.scrollContainer) this._relayout();
    this._syncSidebarControls();
  }

  /**
   * Apply an Automate-panel resize dragged from its left edge.
   * @param {number} desiredWidth
   * @param {'start'|'move'|'end'} phase
   */
  _resizeAutomate(desiredWidth, phase) {
    if (!this._automatePanel) return;
    if (phase === 'start') {
      this._beginSidebarResize();
      return;
    }
    this._automatePanel.setWidth(desiredWidth);
    if (phase === 'end') {
      this._endSidebarResize();
      return;
    }
    this._relayout();
  }

  /** Enter a sidebar resize drag; paired with `_endSidebarResize` at release. */
  _beginSidebarResize() {
    this._sidebarDragActive = true;
    this.scribe.startInteractionTextHide();
  }

  /** End a sidebar resize drag: settle the document area, then restore the text layers. */
  _endSidebarResize() {
    this._sidebarDragActive = false;
    // Settle while the layers are still hidden so the scrollbar refresh's forced reflow stays cheap.
    this._relayout();
    this.scribe.endInteractionTextHide();
  }

  /**
   * Animate the left sidebar between its states as one coherent motion: open and close slide the view in/out from the dock edge,
   * and a switch crossfades the two views in place.
   * The document inset is tweened from the outgoing width to the incoming width on the same clock, so the page never snaps.
   * @param {'thumbnails'|'bookmarks'|'comments'|null} prevKey - The view that was open (null if the sidebar was closed).
   * @param {'thumbnails'|'bookmarks'|'comments'|null} nextKey - The view to show (null to close the sidebar).
   */
  _transitionSidebar(prevKey, nextKey, side = this._laneSide()) {
    if (!this.scribe.scrollContainer) return;
    // Interrupt any in-flight transition by stopping its clock.
    // The new setup overwrites the inline styles it was driving, and its transition settles the panels' shown/hidden state.
    if (side.anim) { cancelAnimationFrame(side.anim.raf); side.anim = null; }

    const fromPanel = side.panelFor(prevKey);
    const toPanel = side.panelFor(nextKey);
    // A non-thumbnails view adopts the thumbnail view's current width before measuring, so all share one edge.
    if (toPanel && toPanel !== side.thumbnails && side.thumbnails) {
      toPanel.panelElem.style.width = side.thumbnails.panelElem.style.width;
    }
    const fromEl = fromPanel ? fromPanel.panelElem : null;
    const toEl = toPanel ? toPanel.panelElem : null;
    const fromW = fromEl ? (parseFloat(fromEl.style.width) || 0) : 0;
    const toW = toEl ? (parseFloat(toEl.style.width) || 0) : 0;
    const isSwitch = !!fromPanel && !!toPanel;
    // The strip rides the sidebar: it slides with the view on open/close and holds still through a switch's crossfade.
    const { strip, setInset } = side;

    const cleanup = () => {
      side.anim = null;
      // Settle the incoming view at rest (shown, no inline transform/opacity), then hide and tear down the outgoing view.
      // Both snaps run under transition:none so no stray CSS transition fires.
      // Restore transitions next frame, once the resting styles have committed.
      if (toEl) { toEl.style.transition = 'none'; toEl.style.transform = ''; toEl.style.opacity = ''; }
      if (fromPanel && fromEl) {
        fromEl.style.transition = 'none';
        fromPanel.setVisible(false); // releases focus, unmounts thumbnails after its own slide window, snaps off-screen
        fromEl.style.opacity = '';
      }
      if (strip) {
        strip.style.transform = '';
        strip.style.display = toEl ? '' : 'none';
      }
      requestAnimationFrame(() => {
        if (toEl) toEl.style.transition = '';
        if (fromEl) fromEl.style.transition = '';
      });
      side.relayout();
    };
    // Mark the transition in flight before mounting the incoming view: its `setVisible` fires an onResize -> _relayout
    // that must yield the inset to this tween rather than snapping it.
    const anim = { raf: 0 };
    side.anim = anim;

    if (toPanel) toPanel.setVisible(true); // mount + render the incoming view before it fades/slides in
    // Own transform + opacity for the duration; CSS transitions off so the JS clock is the sole driver.
    if (toEl) {
      toEl.style.transition = 'none';
      toEl.style.opacity = isSwitch ? '0' : '1';
      toEl.style.transform = isSwitch ? 'translateX(0)' : `translateX(-${toW}px)`;
    }
    if (fromEl) {
      fromEl.style.transition = 'none';
      fromEl.style.opacity = '1';
      fromEl.style.transform = 'translateX(0)';
    }
    if (strip) {
      if (toEl) strip.style.width = `${toW}px`;
      if (!isSwitch) {
        strip.style.display = '';
        strip.style.transform = toEl ? `translateX(-${toW}px)` : 'translateX(0)';
      }
    }
    setInset(fromW); // start at the outgoing width (0 when opening from closed)

    /** @type {?number} */
    let startTs = null;
    const frame = (/** @type {number} */ ts) => {
      if (startTs === null) startTs = ts;
      const p = Math.min(1, (ts - startTs) / SIDEBAR_ANIM_MS);
      const e = 1 - (1 - p) ** 3; // ease-out, ~matching the panel's CSS `ease`
      // A closing rail can still be gliding narrower when an Edit Pages exit undoes its widening, so the slide-out follows its live width.
      const outW = (!isSwitch && !toEl && fromEl) ? (parseFloat(fromEl.style.width) || fromW) : fromW;
      if (isSwitch) {
        if (toEl) toEl.style.opacity = String(e);
        if (fromEl) fromEl.style.opacity = String(1 - e);
      } else if (toEl) {
        toEl.style.transform = `translateX(-${toW * (1 - e)}px)`; // slide the incoming view in
        if (strip) strip.style.transform = toEl.style.transform;
      } else if (fromEl) {
        fromEl.style.transform = `translateX(-${outW * e}px)`; // slide the outgoing view out
        if (strip) { strip.style.width = `${outW}px`; strip.style.transform = fromEl.style.transform; }
      }
      setInset(outW + (toW - outW) * e);
      // Keep looping only while this transition is still the current one; an interrupt/destroy replaces or nulls it.
      if (p < 1) { if (side.anim === anim) anim.raf = requestAnimationFrame(frame); } else cleanup();
    };
    anim.raf = requestAnimationFrame(frame);
  }

  /**
   * Reflect the sidebars' state on the toolbar's toggle and on each sidebar's view-switch strip.
   * The toggle shows the active group's sidebar.
   */
  _syncSidebarControls() {
    if (!this._sidebarToggleElem) return;
    if (this._activeSidebar) this._lastSidebarView = this._activeSidebar;
    const g = this._rightGroup;
    const open = this._activeGroup === 1 && g ? g.side.active !== null : this._activeSidebar !== null;
    this._sidebarToggleElem.classList.toggle('active', open);
    this._sidebarToggleElem.dataset.tip = open ? 'Hide sidebar' : 'Show sidebar';
    this._sidebarToggleElem.ariaLabel = this._sidebarToggleElem.dataset.tip;
    for (const [key, tab] of Object.entries(this._sidebarTabElems)) {
      tab.classList.toggle('on', key === this._activeSidebar);
      const panel = this._panelFor(/** @type {'thumbnails'|'bookmarks'|'comments'} */ (key));
      tab.style.display = (panel && panel.toggleElem.style.display !== 'none') ? '' : 'none';
    }
    // A running transition owns the strip's visibility, so only the resting state is set here.
    if (this._sidebarTabsElem && !this._sidebarAnim) {
      this._sidebarTabsElem.style.display = (this._activeSidebar !== null && !this._phoneUi) ? '' : 'none';
    }
    if (g) {
      const s = g.side;
      for (const [key, tab] of Object.entries(s.tabElems)) {
        tab.classList.toggle('on', key === s.active);
        const panel = groupPanelFor(s, /** @type {'thumbnails'|'bookmarks'|'comments'} */ (key));
        tab.style.display = (panel && panel.toggleElem.style.display !== 'none') ? '' : 'none';
      }
      if (s.tabsElem && !s.anim) s.tabsElem.style.display = s.active !== null ? '' : 'none';
    }
  }

  /**
   * Show or hide the in-window app menu button (a desktop shell hides it after moving its commands into native menus).
   * @param {boolean} visible
   */
  setMenuButtonVisible(visible) {
    this.pdfViewerElem.classList.toggle('scribe-menu-button-hidden', !visible);
  }

  /**
   * Hand the viewer the files a desktop shell can reopen by path, for the Recent list.
   * @param {Array<{label: string, dir?: string, open: () => void, remove: () => void}>} files
   * @param {() => void} [onClear] - Empties the shell's list.
   */
  setRecentFiles(files, onClear) {
    this._recents.setFiles(files.map((f) => ({
      kind: 'file', label: f.label, dir: f.dir ?? '', open: f.open, remove: f.remove,
    })), onClear);
  }

  /**
   * Tell the viewer whether its window is the one a relaunch resumes, for a desktop shell with several windows.
   * @param {boolean} on
   */
  setResumeOwner(on) {
    this._resumeOwner = on;
    if (on) this._library?.syncResume?.();
  }

  /**
   * Tell the viewer which root folders other windows of a desktop shell have open.
   * @param {string[]} ids - Their registry ids.
   */
  setFoldersOpenElsewhere(ids) {
    this._foldersOpenElsewhere = ids;
    this._library?.syncFoldersOpenElsewhere?.();
  }

  /**
   * Close the active document tab or foreground PDF portfolio.
   * Returns false when the document library view is in front, or when closing the sole tab has no document library or portfolio to return to.
   * @returns {boolean} Whether something was closed.
   */
  closeActiveDocument() {
    const front = this._frontSurface();
    if (front) {
      if (!front.close) return false;
      front.close();
      return true;
    }
    if (this._activeTab < 0 || (!this._libraryInstances.length && this._tabs.length < 2)) return false;
    this._closeTab(this._activeTab);
    return true;
  }

  /**
   * Open or close the drop-down's list.
   * Closing never changes which mode is on.
   * @param {boolean} on
   */
  _setModeTrackOpen(on) {
    const track = this._modeTrackEl;
    const chev = this._modeTrackChev;
    if (!track || !chev || this._modeTrackOpen === on) return;
    if (on && chev.classList.contains('disabled')) return;
    this._modeTrackOpen = on;
    track.classList.toggle('open', on);
    chev.dataset.tip = on ? 'Hide extra tools' : 'Show more tools';
    chev.ariaLabel = chev.dataset.tip;
  }

  /**
   * Compose the mode drop-down's value and list, and pin its width.
   * The control is sized to its widest possible value, so neither opening nor a new selection changes its width.
   */
  _syncModeTrackValue() {
    const wrap = this._modeTrackWrap;
    const track = this._modeTrackEl;
    const row1 = this._modeTrackRow1;
    const more = this._modeTrackMore;
    const chev = this._modeTrackChev;
    const view = this._modeTrackViewBtn;
    if (!wrap || !track || !row1 || !more || !chev || !view) return;
    this._setModeTrackOpen(false);
    const btns = this._modes.buttons().filter((b) => b.isConnected);
    const active = btns.find((b) => b.classList.contains('active')) || null;
    // Pull everything back to row one before wiping the old rows, so no button node is discarded with them.
    for (const b of btns) row1.insertBefore(b, chev);
    row1.insertBefore(view, chev);
    more.textContent = '';
    if (!this._modeTrackSideTag) {
      const tag = document.createElement('span');
      tag.className = 'scribe-mode-track-side';
      tag.textContent = 'Left';
      this._modeTrackSideTag = tag;
    }
    const sideTag = this._modeTrackSideTag;
    sideTag.remove();
    // Picking a mode from the list switches to the lane's document even from View or Compare Versions.
    const g = this._rightGroup;
    const otherFocused = this._activeGroup === 1 && !!g?.active && !g.active.view;
    const tagLeft = otherFocused && !!active && !(this._compareTool && active === this._compareTool.toolbarElem);
    // Measure every candidate as the lone value, out of flow so a tight bar cannot squeeze the sample.
    const candidates = [view, ...btns];
    wrap.style.width = '';
    wrap.style.height = '';
    track.style.width = '';
    track.style.position = 'fixed';
    track.style.visibility = 'hidden';
    for (const b of candidates) b.style.display = 'none';
    let width = 0;
    for (const b of candidates) {
      b.style.display = '';
      width = Math.max(width, Math.ceil(track.getBoundingClientRect().width));
      b.style.display = 'none';
    }
    for (const b of candidates) b.style.display = '';
    if (g) {
      row1.insertBefore(sideTag, chev);
      width += Math.ceil(sideTag.getBoundingClientRect().width) + 4;
      sideTag.remove();
    }
    const height = track.offsetHeight;
    track.style.position = '';
    track.style.visibility = '';
    // A bar hidden by the library view measures zero, so the control stays unpinned and the first overflow sync that sees it laid out re-measures.
    if (width > 0) {
      track.style.width = `${width}px`;
      wrap.style.width = `${width}px`;
      wrap.style.height = `${height}px`;
    }
    const listRow = (el) => {
      const rowDiv = document.createElement('div');
      rowDiv.className = 'scribe-mode-track-row';
      rowDiv.appendChild(el);
      more.appendChild(rowDiv);
    };
    if (tagLeft && active) active.after(sideTag);
    if (otherFocused) {
      const note = document.createElement('div');
      note.className = 'scribe-mode-track-note';
      note.textContent = 'Modes act on the left document';
      more.appendChild(note);
    }
    if (active) listRow(view);
    for (const b of btns) {
      if (b !== active) listRow(b);
    }
  }

  /**
   * Run one of the app's menu commands by id, for a desktop shell routing its native menu items here.
   * `recent-folder-<n>` opens row n of the menu state's `recentFolderRows`.
   * Ids unknown or unavailable in this viewer configuration are ignored.
   * @param {string} id
   * @returns {void | Promise<void>}
   */
  runMenuCommand(id) {
    const recentFolder = /^recent-folder-(\d+)$/.exec(id);
    if (recentFolder) return this._recents.list().filter((e) => e.kind === 'folder')[Number(recentFolder[1])]?.open();
    const fn = this._menuCommands?.[id];
    if (fn) return fn();
    return undefined;
  }

  /**
   * The state a desktop shell needs to enable and check its native menu items and tint its window controls.
   * With a surface covering the document, the document items read as having no document.
   * `closeTab` says whether a close-tab command would close a tab or surface, or should fall to closing the window.
   * @returns {MenuState}
   */
  getMenuState() {
    const front = this._frontSurface();
    const doc = front ? null : this.doc;
    return {
      docOpen: !!doc,
      split: !!doc && outlineSplitSegments(doc.outline || [], doc.pageMetrics.length).length >= 2,
      coverEnabled: this._coverApplies(),
      coverChecked: !!this.scribe.state.coverAlone,
      darkChecked: this._effectiveTheme() === 'dark',
      fieldsEnabled: !!doc && docHasFormFields(doc),
      fieldsChecked: !!getHighlightFields(),
      library: !!this._library,
      libraryConnected: !!this._library?.connected?.(),
      closeFolderLabel: this._library?.closeFolderLabel?.() ?? 'Close Folder',
      indexing: this._library?.indexingState?.() ?? 'idle',
      recognition: this._library?.recognitionMenu?.() ?? { state: 'none', docs: 0, pages: 0 },
      recognizeAuto: this._library?.autoRecognize?.() ?? null,
      // Mirrors closeActiveDocument's refusals.
      closeTab: front ? !!front.close : this._activeTab >= 0 && (this._libraryInstances.length > 0 || this._tabs.length >= 2),
      // Lets a shell with several windows find the one that has a folder open.
      folderId: this._library?.folderId?.() || null,
      recentFolderRows: this._recents.list().filter((e) => e.kind === 'folder').map((e) => ({ label: e.label, dir: e.dir, id: e.id ?? '' })),
    };
  }

  /** Broadcast the current menu state so a listening desktop shell can refresh its native menus. */
  _notifyMenuState() {
    if (!this._menuCommands) return;
    this.pdfViewerElem.dispatchEvent(new CustomEvent('scribe-menu-state-change', { detail: this.getMenuState(), bubbles: true }));
  }

  /**
   * The surface covering the document, if any.
   * That is the document library with nothing open, or a lit portfolio.
   * @returns {?import('../library/libraryView.js').LibraryInstance}
   */
  _frontSurface() {
    if (this._activeGroup === 1 && this._rightGroup?.active) return null;
    return this._libraryInstances.find((inst) => inst.covering()) ?? null;
  }

  /** React to a surface covering the document or leaving it. */
  _syncFrontSurface() {
    const front = !!this._frontSurface();
    if (front !== this._modesCovered) {
      this._modesCovered = front;
      this._modes.covered(front);
    }
    if (front) {
      if (this._keyboardScopeBehindSurface === null) this._keyboardScopeBehindSurface = this.scribe.opt.keyboardScope;
      this.scribe.opt.keyboardScope = 'off';
    } else if (this._keyboardScopeBehindSurface !== null) {
      this.scribe.opt.keyboardScope = this._keyboardScopeBehindSurface;
      this._keyboardScopeBehindSurface = null;
    }
    this._syncDocGatedControls();
    if (this._editEnabled) this._updateSplitButton();
    this._announceActiveDoc();
  }

  /**
   * The assistant's LLM connection, or null when one cannot be constructed.
   * @returns {Promise<?import('../js/assistant/assistant.js').AssistantAdapter>}
   */
  async getAssistantAdapter() {
    if (this._assistantAdapter) return this._assistantAdapter;
    const key = this.getStoredAssistantKey();
    if (!key) return null;
    try {
      this._assistantAdapter = await this._assistantAdapterFromKey(key);
    } catch (err) {
      console.error('Failed to construct the assistant adapter:', err);
      return null;
    }
    return this._assistantAdapter;
  }

  /** @returns {?string} */
  // eslint-disable-next-line class-methods-use-this
  getStoredAssistantKey() {
    try {
      return window.localStorage.getItem(ASSISTANT_KEY_STORAGE_KEY);
    } catch {
      return null;
    }
  }

  /**
   * Store a user-pasted assistant API key on this device and construct the adapter from it.
   * The key's validity is only proven by the first real call; construction succeeds regardless.
   * @param {string} key
   */
  async setAssistantKey(key) {
    const adapter = await this._assistantAdapterFromKey(key);
    try {
      window.localStorage.setItem(ASSISTANT_KEY_STORAGE_KEY, key);
    } catch { /* localStorage unavailable */ }
    this._assistantAdapter = adapter;
    this._assistantAdapterInjected = false;
  }

  forgetAssistantKey() {
    try {
      window.localStorage.removeItem(ASSISTANT_KEY_STORAGE_KEY);
    } catch { /* localStorage unavailable */ }
    if (!this._assistantAdapterInjected) this._assistantAdapter = null;
  }

  /** @returns {?string} */
  // eslint-disable-next-line class-methods-use-this
  getStoredAssistantModel() {
    try {
      return window.localStorage.getItem(ASSISTANT_MODEL_STORAGE_KEY);
    } catch {
      return null;
    }
  }

  /**
   * Persist the assistant's model choice on this device and apply it to the live adapter.
   * The adapter picks it up on its next send, so switching rebuilds neither the adapter nor the conversation.
   * @param {string} id
   */
  setAssistantModel(id) {
    try {
      window.localStorage.setItem(ASSISTANT_MODEL_STORAGE_KEY, id);
    } catch { /* localStorage unavailable */ }
    if (this._assistantAdapter) this._assistantAdapter.model = id;
  }

  /**
   * Construct the vendor adapter from a key.
   * @param {string} key
   * @returns {Promise<import('../js/assistant/assistant.js').AssistantAdapter>}
   */
  async _assistantAdapterFromKey(key) {
    // Imported on use, so a session that never sets a key never downloads the vendor code.
    const { AssistantAdapterAnthropic } = await import('../../cloud-adapters/anthropic-assistant/AssistantAdapterAnthropic.js');
    const stored = this.getStoredAssistantModel();
    const model = stored && AssistantAdapterAnthropic.MODELS.some((m) => m.id === stored) ? stored : undefined;
    return new AssistantAdapterAnthropic({ apiKey: key, model });
  }

  /** Open the find bar, enable search highlighting, and focus the input. */
  openSearch() {
    this._searchBar?.openSearch();
  }

  /** Close the find bar and clear the query (which drops all match highlights). */
  closeSearch() {
    this._searchBar?.closeSearch();
  }

  /**
   * Run a query in the find bar.
   * Highlights all matches across the document and jumps to the first one at or after the page in view.
   * Does nothing while the find bar is closed, so call `openSearch` first.
   * @param {string} query
   * @returns {Promise<void>}
   */
  runSearch(query) {
    return this._searchBar ? this._searchBar.runSearch(query) : Promise.resolve();
  }

  /** Refresh the "current/total" match counter from the viewer's search state. */
  updateSearchCounter() {
    this._searchBar?.updateSearchCounter();
  }

  /** Close the find bar and clear its input. */
  resetSearch() {
    this._searchBar?.resetSearch();
  }

  /**
   * Resize the viewer to new pixel dimensions.
   * @param {number} width
   * @param {number} height
   */
  resize(width, height) {
    this._width = width;
    this._height = height;
    this.pdfViewerElem.style.width = `${width}px`;
    this.pdfViewerElem.style.height = `${height}px`;
    this._appMenu?.closeFlyout();
    // Crossing the phone threshold switches the layout before the canvas is re-measured.
    this._setPhoneUi(width <= 480 || (this._coarsePointer && height <= 480));
    this._syncModeOverflow();
    // _relayout places the drop zone, sizes the canvas and panel (its width is user-owned) and insets the document by the panel's width.
    this._relayout();
  }

  /**
   * The highest zoom a fit may choose for the document `sv` shows.
   * @param {ScribeViewer} sv
   * @param {number} docW - Width of the document's widest row, in page pixels.
   * @returns {number}
   */
  // eslint-disable-next-line class-methods-use-this
  _autoFitCap(sv, docW) {
    const raster = docW > 0 ? AUTO_FIT_MAX_RASTER_PX / (docW * (window.devicePixelRatio || 1)) : Infinity;
    const pages = sv.doc?.pageMetrics || [];
    if (sv.doc?.inputData?.pdfMode) {
      // A page's stored width is not always its 300 dpi width: an OCR file or a saved session replaces it, and a wide page is stored smaller.
      let pxPerPt = 0;
      for (let n = 0; n < pages.length; n++) {
        const width300 = sv.doc.images?.pdfDims300?.[n]?.width;
        const stored = pages[n].dims?.width;
        pxPerPt = Math.max(pxPerPt, width300 > 0 && stored > 0 ? (300 / 72) * (stored / width300) : 300 / 72);
      }
      return Math.min(raster, AUTO_FIT_MAX_SCALE / (pxPerPt || 300 / 72));
    }
    let shortSide = 0;
    for (const page of pages) shortSide = Math.max(shortSide, Math.min(page.dims.width, page.dims.height));
    return Math.min(raster, shortSide > 0 ? Math.min(1, (AUTO_FIT_MAX_SCALE * 612) / shortSide) : Infinity);
  }

  /**
   * Recompute the automatic fit for `sv` unless the user has zoomed manually.
   * @param {ScribeViewer} sv
   * @param {?number} [scrollBefore=null] - `sv.scrollContainer.scrollTop` before the caller resized or shifted it.
   * @param {number} [shift=0] - Vertical scroll adjustment already applied by the caller when a top banner appears or hides.
   */
  _refitAuto(sv, scrollBefore = null, shift = 0) {
    const af = sv._autoFit;
    const sc = sv.scrollContainer;
    if (!af || af.doc !== sv.doc || !sc || !sv.doc?.pageMetrics?.length || !(sv.zoomLevel > 0)) return;
    const mode = af.mode || this._fitMode;
    if (mode !== 'auto' && mode !== 'fill-width' && mode !== 'whole-page') return;
    if (!(af.zoom > 0) || Math.abs(sv.zoomLevel - af.zoom) > 1e-6 * af.zoom) return;
    if (sv === this._rightGroup?.viewer && this._sideView?.link) return;
    // Pin the zoom anchor to one window y-coordinate as bars open and close until the user scrolls, so toggling a bar restores the same view.
    if (!(scrollBefore > 0) || af.pinAt === null || Math.abs(af.pinAt - scrollBefore) >= 1) {
      af.pinDown = 0;
      af.pinY = null;
    }
    af.pinDown -= shift;
    af.pinAt = scrollBefore === null ? null : scrollBefore + shift;
    // The size `ScribeViewer.resize` wrote is read from the style, so a call that does not zoom forces no reflow.
    const laneW = parseFloat(sc.style.width) || sc.clientWidth;
    const laneH = parseFloat(sc.style.height) || sc.clientHeight;
    const target = this._fitFor(sv, af.mode, af.rowDims, laneW, laneH).zoom;
    if (!(target > 0) || Math.abs(target - sv.zoomLevel) * (sv._contentWidth || af.rowDims.width) < 0.5) return;
    // Start the y anchor at the top edge instead of the vertical center, because zooming out around the center near the top clamps scrollTop to 0, so zooming back in cannot restore the view.
    const rect = sc.getBoundingClientRect();
    if (af.pinY === null) af.pinY = (sc.scrollTop + af.pinDown) / sv.zoomLevel;
    sv.zoom(target / sv.zoomLevel, { x: rect.left + rect.width / 2, y: rect.top + af.pinDown });
    // Recompute scrollTop from pinY because sv.zoom updates it incrementally, which accumulates rounding error and cannot undo clamping at the end of the scroll range.
    sc.scrollTop = af.pinY * sv.zoomLevel - af.pinDown;
    af.zoom = sv.zoomLevel;
    af.pinAt = sc.scrollTop;
  }

  /**
   * Size the page-number input to its value in the dock (a fixed width leaves a lopsided gap beside the right-aligned number); the desktop toolbar keeps its fixed box.
   */
  _syncDockPageNumWidth() {
    if (!this.pageNumElem) return;
    if (this._phoneUi) this.pageNumElem.style.width = `${Math.max(1, this.pageNumElem.value.length) + 0.4}ch`;
    // A whole-pixel width, or every control after the page box in the centered cluster lands on a fraction.
    else this.pageNumElem.style.width = '44px';
  }

  /**
   * Enter or leave the phone layout: controls move between the toolbar and the bottom dock, and the panels between the side rail and the sheet / Pages room.
   * @param {boolean} phone
   */
  _setPhoneUi(phone) {
    if (phone === this._phoneUi) return;
    this._appMenu?.close();
    this._phoneUi = phone;
    // Mirrored onto the viewer because the tool modes read it to pick their touch behavior.
    this.scribe._phoneUi = phone;
    // The phone layout forces single-page view, and leaving it restores the persisted preference.
    this._applyPageLayoutPref();
    this.pdfViewerElem.classList.toggle('scribe-phone', phone);
    // Restore the toolbar before entering the phone UI so re-homed controls do not carry swapped-out display state into the dock.
    if (phone) for (const inst of this._libraryInstances) inst.phoneUiChanged();
    if (this.toolbarElem && this._appMenu && this._searchBar) {
      if (phone) {
        this._buildPhoneUi();
        // Close the rail instantly: this runs mid-resize, where a slide would fight the relayout.
        if (this._sidebarAnim) { cancelAnimationFrame(this._sidebarAnim.raf); this._sidebarAnim = null; }
        if (this._activeSidebar) {
          const openPanel = this._panelFor(this._activeSidebar);
          this._activeSidebar = null;
          if (openPanel) openPanel.setVisible(false);
          if (this.scribe.scrollContainer) this.scribe.scrollContainer.style.marginLeft = '0px';
        }
        if (this._thumbnailPanel) this._thumbnailPanel.toggleElem.classList.remove('active');
        if (this._bookmarksPanel) this._bookmarksPanel.toggleElem.classList.remove('active');
        if (this._commentsPanel) this._commentsPanel.toggleElem.classList.remove('active');
        this.toolbarElem.style.display = 'none';
        this._dockElem.appendChild(this._appMenu.menuWrap);
        this._dockElem.appendChild(this._searchBar.searchElem);
        if (this._pageInputGroup) this._dockElem.appendChild(this._pageInputGroup);
        if (this._dockEditBtn) this._dockElem.appendChild(this._dockEditBtn);
        if (this._sheetPanelsBtn) this._dockElem.appendChild(this._sheetPanelsBtn);
        // Re-anchor the find bar from the hidden toolbar to the root, where the phone CSS pins it full-width to the top edge.
        this.pdfViewerElem.appendChild(this._searchBar.findGroupElem);
        // The recognition progress line rides the dock's top edge instead of the toolbar's bottom.
        if (this._ocrProgress) this._dockElem.appendChild(this._ocrProgress);
        if (this._sheetContentElem) {
          for (const p of [this._bookmarksPanel, this._commentsPanel]) {
            if (!p) continue;
            this._sheetContentElem.appendChild(p.panelElem);
            p.panelElem.style.display = 'none';
          }
        }
        // The Pages panel lives in the strip's expanded room, not the sheet.
        if (this._roomBodyElem && this._thumbnailPanel) {
          this._roomBodyElem.appendChild(this._thumbnailPanel.panelElem);
          this._thumbnailPanel.panelElem.style.display = 'none';
        }
        // Compact cells so the room's full width fits several columns (the desktop rail keeps the larger thumbnails).
        // The room opens read-only: mutation waits for Edit.
        if (this._thumbnailPanel) {
          this._thumbnailPanel.setCompact(true);
          this._thumbnailPanel.setRoomMode('browse');
        }
        if (this._commentsPanel) this._commentsPanel.setCompact(true);
        if (this._bookmarksPanel) this._bookmarksPanel.setPhoneMode(true);
        this._syncDockPanelsBtn();
        // Gate on this.doc, not scribe.doc: the latter is a truthy empty ScribeDoc from construction, which would show a blank bar before anything is opened.
        if (this._companionStrip) {
          this._companionStrip.setVisible(!!this.doc);
          if (this.doc) this._companionStrip.rebuild(this.scribe.state.cp.n);
          this._companionStrip.setTucked(this._stripTucked, false);
        }
      } else {
        if (this._companionStrip) this._companionStrip.setVisible(false);
        this._closeSheet(true);
        this._closePagesRoom(true);
        this.toolbarElem.style.display = 'flex';
        this.toolbarElemStart.insertBefore(this._appMenu.menuWrap, this.toolbarElemStart.firstChild);
        if (this._toolbarButtonsElem && this.nextElem && this._pageInputGroup) {
          this._toolbarButtonsElem.insertBefore(this._pageInputGroup, this.nextElem.nextSibling);
        }
        // A desktop shell may have appended its window controls to the end zone, and the search control re-enters before them.
        this.toolbarElemEnd.insertBefore(this._searchBar.searchElem, this.toolbarElemEnd.querySelector('.scribe-shell-corner'));
        this.toolbarElem.appendChild(this._searchBar.findGroupElem);
        if (this._ocrProgress) this.toolbarElem.appendChild(this._ocrProgress);
        // The rail hides the thumbnail panel by transform and the other two by display, so only thumbnails get a visible display back.
        for (const p of [this._thumbnailPanel, this._bookmarksPanel, this._commentsPanel]) {
          if (!p) continue;
          this.pdfViewerElem.appendChild(p.panelElem);
          p.panelElem.style.display = p === this._thumbnailPanel ? '' : 'none';
        }
        if (this._thumbnailPanel) {
          this._thumbnailPanel.setCompact(false);
          this._thumbnailPanel.setRoomMode(null);
        }
        if (this._commentsPanel) this._commentsPanel.setCompact(false);
        if (this._bookmarksPanel) this._bookmarksPanel.setPhoneMode(false);
      }
    }
    this._syncDockPageNumWidth();
    this._syncSidebarControls();
    this._syncDocGatedControls();
    this._closeModeSheet();
    // The Inspect Document mode's workspace is still in the old layout's panel, so it is rebuilt in the new layout's.
    if (this._inspectTool?.isActive()) {
      if (phone) this._automatePanel?.closeInspectWorkspace();
      else this._closeInspectSheet();
      this._inspectTool.docChanged();
    }
    // The marker tools have no control in the phone UI, so they disarm with the switch.
    if (phone) this._disarmMarkers();
    this._modes.phoneUiChanged(phone);
    // A mode can be running through the flip, so its bar moves between the banner and the dock.
    this._syncModeBanner();
    this.scribe._editTextRefreshFrames?.();
    // Wait until the toolbar is visible and repopulated before swapping the document library controls back into it.
    if (!phone) for (const inst of this._libraryInstances) inst.phoneUiChanged();
    if (this.scribe.scrollContainer) this._relayout();
  }

  /**
   * Build the phone's editing-mode controls.
   * These are the dock's Edit slot and its mode sheet, the dock's mode bar, and the docked verb bar.
   * The dock and the tool modes can be built in either order, so this runs from both paths and returns early once done.
   */
  _buildPhoneModeUi() {
    if (this._dockEditBtn || !this._dockElem) return;
    if (![this._editTextTool, this._graphicsEditTool, this._fillSignTool, this._editPagesTool, this._recognizeTool, this._inspectTool].some((t) => !!t)) return;
    const dock = this._dockElem;
    // Each row mirrors its toolbar button and drives it with a programmatic click, so mode exclusivity, Escape, and the doc gating keep their one implementation.
    const editBtn = makeIconButton('Edit', DOCK_EDIT_SVG, 'Editing tools');
    this._dockEditBtn = editBtn;
    const sheet = document.createElement('div');
    sheet.className = 'scribe-mode-sheet';
    this._modeSheetElem = sheet;
    const sheetHd = document.createElement('div');
    sheetHd.className = 'scribe-mode-sheet-hd';
    const sheetPill = document.createElement('div');
    sheetPill.className = 'scribe-sheet-pill';
    sheetHd.appendChild(sheetPill);
    const sheetList = document.createElement('div');
    sheetList.className = 'scribe-mode-sheet-list';
    sheet.append(sheetHd, sheetList);
    this.pdfViewerElem.appendChild(sheet);
    sheet.inert = true;
    attachSheetDrag(sheet, sheetHd, {
      host: this.pdfViewerElem,
      resizable: false,
      onDismiss: () => this._closeModeSheet(),
    });
    editBtn.addEventListener('click', () => {
      if (editBtn.classList.contains('disabled')) return;
      if (sheet.classList.contains('open')) { this._closeModeSheet(); return; }
      sheetList.replaceChildren();
      // Pages are edited in the Pages room on the phone, so that row opens the room's Edit session instead of the desktop rail mode.
      const rows = [
        [this._editTextTool?.toolbarElem, 'Change or remove lines of text', null],
        [this._graphicsEditTool?.toolbarElem, 'Remove pictures and shapes', null],
        [this._fillSignTool?.toolbarElem, 'Place checks, crosses and signatures', null],
        [this._editPagesTool?.toolbarElem, 'Reorder or delete pages', () => {
          if (!this.doc) return;
          if (!this._roomOpen) this._pagesRoomGesture('tap', 0);
          this._setRoomEditing(true);
        }],
        [this._recognizeTool?.toolbarElem, this._recognizeSheetSubtitle(), null],
        [this._inspectTool?.toolbarElem, 'Metadata, fonts, images and size', null],
      ];
      for (const [btn, sub, act] of rows) {
        if (!btn) continue;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'scribe-mode-sheet-row';
        if (btn.classList.contains('active')) row.classList.add('on');
        if (btn.classList.contains('disabled')) row.disabled = true;
        const ic = document.createElement('span');
        ic.className = 'scribe-mode-sheet-ic';
        ic.innerHTML = btn.querySelector('.cr-icon')?.innerHTML || '';
        const txt = document.createElement('span');
        txt.className = 'scribe-mode-sheet-txt';
        const nm = document.createElement('span');
        nm.className = 'scribe-mode-sheet-nm';
        nm.textContent = btn.ariaLabel;
        const sb = document.createElement('span');
        sb.className = 'scribe-mode-sheet-sub';
        sb.textContent = sub;
        txt.append(nm, sb);
        row.append(ic, txt);
        row.addEventListener('click', () => {
          this._closeModeSheet();
          if (act) act();
          else btn.click();
        });
        sheetList.appendChild(row);
      }
      sheet.inert = false;
      sheet.classList.add('open');
    });
    const onModeSheetDocClick = (e) => {
      if (!sheet.classList.contains('open')) return;
      const t = /** @type {Node} */ (e.target);
      if (sheet.contains(t) || editBtn.contains(t)) return;
      this._closeModeSheet();
    };
    document.addEventListener('click', onModeSheetDocClick);
    this._teardownCallbacks.push(() => document.removeEventListener('click', onModeSheetDocClick));
    // Capture plus preventDefault, so closing the sheet never also exits an active mode.
    const onModeSheetKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !sheet.classList.contains('open')) return;
      e.preventDefault();
      this._closeModeSheet();
    };
    document.addEventListener('keydown', onModeSheetKey, true);
    this._teardownCallbacks.push(() => document.removeEventListener('keydown', onModeSheetKey, true));

    const modeRow = document.createElement('div');
    modeRow.className = 'scribe-dock-mode';
    const mic = document.createElement('span');
    mic.className = 'scribe-dock-mode-ic';
    const mnm = document.createElement('span');
    mnm.className = 'scribe-dock-mode-nm';
    const mstatus = document.createElement('span');
    mstatus.className = 'scribe-dock-mode-status';
    const mdone = document.createElement('button');
    mdone.type = 'button';
    mdone.className = 'scribe-dock-mode-done';
    mdone.textContent = 'Done';
    mdone.addEventListener('click', () => { this._modes.leave().catch(() => {}); });
    const msave = document.createElement('button');
    msave.type = 'button';
    msave.className = 'scribe-dock-mode-save';
    msave.textContent = 'Save';
    msave.addEventListener('click', () => { if (!msave.disabled) this._modes.save().catch(() => {}); });
    const mdiscard = document.createElement('button');
    mdiscard.type = 'button';
    mdiscard.className = 'scribe-dock-mode-discard';
    mdiscard.textContent = 'Discard';
    mdiscard.addEventListener('click', () => { this._modes.discard().catch(() => {}); });
    modeRow.append(mic, mnm, mstatus, msave, mdiscard, mdone);
    dock.appendChild(modeRow);
    this._dockModeRow = modeRow;
    this._dockModeParts = {
      ic: mic, nm: mnm, status: mstatus, save: msave, discard: mdiscard, done: mdone,
    };

    // The scribe-edit-text-tools class marks the bar for the line editor, whose click-away commit must ignore its presses.
    const vbar = document.createElement('div');
    vbar.className = 'scribe-vbar scribe-edit-text-tools';
    // preventDefault keeps the press from moving focus, which would dismiss the software keyboard mid-edit.
    vbar.addEventListener('pointerdown', (e) => e.preventDefault());
    const vb = (label, svg, extraClass) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `scribe-vbtn${extraClass ? ` ${extraClass}` : ''}`;
      if (svg) {
        const s = document.createElement('span');
        s.className = 'scribe-vbtn-ic';
        s.innerHTML = svg;
        b.appendChild(s);
      }
      const lbl = document.createElement('span');
      lbl.className = 'scribe-vbtn-lbl';
      lbl.textContent = label;
      if (label) b.appendChild(lbl);
      return b;
    };
    const vUndo = vb('', barIcon('undo'));
    vUndo.title = 'Undo';
    const vRedo = vb('', barIcon('redo'));
    vRedo.title = 'Redo';
    const vEdit = vb('Edit', CM_EDIT_SVG);
    const vBold = vb('', CM_BOLD_SVG);
    vBold.title = 'Bold';
    const vItalic = vb('', CM_ITALIC_SVG);
    vItalic.title = 'Italic';
    const vColor = vb('', TEXT_COLOR_SVG);
    vColor.title = 'Text color';
    // The swatch row that takes the verbs' place while it is open.
    const vBack = vb('', VBAR_BACK_SVG);
    vBack.title = 'Back';
    const vStrip = document.createElement('span');
    vStrip.className = 'scribe-vstrip';
    const vCustom = document.createElement('button');
    vCustom.type = 'button';
    vCustom.className = 'scribe-tc-sw scribe-tc-custom';
    vCustom.title = 'Custom…';
    vCustom.setAttribute('aria-label', 'Custom color');
    const vRowDone = vb('Done', null, 'accent');
    vColor.addEventListener('click', () => this._togglePhoneColorRow());
    vBack.addEventListener('click', () => this._togglePhoneColorRow());
    vRowDone.addEventListener('click', () => this._togglePhoneColorRow());
    vCustom.addEventListener('click', () => this._openPhoneColorSheet());
    const vCopy = vb('', CM_COPY_SVG);
    vCopy.title = 'Copy';
    const vFont = vb('', FONT_SVG);
    vFont.title = 'Font';
    vFont.addEventListener('click', () => this._openPhoneFontSheet());
    const vSep = document.createElement('span');
    vSep.className = 'scribe-vbar-sep';
    const vDel = vb('', CM_TRASH_SVG, 'danger');
    vDel.title = 'Delete';
    const vDeselect = vb('Deselect', DOCK_DESELECT_SVG);
    const vHint = document.createElement('span');
    vHint.className = 'scribe-vbar-hint';
    const vDone = vb('Done', null, 'accent');
    vUndo.addEventListener('click', () => this._doUndo(false));
    vRedo.addEventListener('click', () => this._doUndo(true));
    vEdit.addEventListener('click', () => {
      const sel = this._fillSignTool?.isOpen() ? selectedFillItem(this.scribe) : null;
      if (sel && sel.row.type === 'freetext' && isFillTextRow(sel.row)) {
        openFillTextEditor(this.scribe, sel.n, sel.row);
        this._syncUndoState();
        this._syncPhoneVerbBar();
        return;
      }
      this.scribe._editTextOpenSelected?.();
    });
    vBold.addEventListener('click', () => {
      if (this.scribe._editTextLineEditor?.isOpen()) this.scribe._editTextLineEditor.toggleStyle('bold');
      else this.scribe._editTextToggleStyle?.('bold');
    });
    vItalic.addEventListener('click', () => {
      if (this.scribe._editTextLineEditor?.isOpen()) this.scribe._editTextLineEditor.toggleStyle('italic');
      else this.scribe._editTextToggleStyle?.('italic');
    });
    vCopy.addEventListener('click', () => this.scribe._editTextCopySelection?.());
    // Deleting stays silent because Save and Discard on the mode row already report whether the session changed anything.
    vDel.addEventListener('click', () => {
      if (this._fillSignTool?.isOpen() && selectedFillItem(this.scribe)) {
        if (!deleteSelectedFillItem(this.scribe)) return;
        this._syncUndoState();
        this._syncPhoneVerbBar();
        return;
      }
      if (this.scribe._graphicsEditActive) {
        const counts = this.scribe._graphicsEditSelectedCounts?.() || { count: 0 };
        if (counts.count === 0 || !this.scribe._graphicsEditDeleteSelection?.()) return;
        this._syncUndoState();
        return;
      }
      const n = this.scribe._editTextSelectedLines?.().length || 0;
      if (n === 0 || !this.scribe._editTextDeleteSelection?.()) return;
      this._syncUndoState();
    });
    vDeselect.addEventListener('click', () => {
      if (this._fillSignTool?.isOpen() && selectedFillItem(this.scribe)) {
        deselectFillItem(this.scribe);
        this._syncPhoneVerbBar();
        return;
      }
      this.scribe._graphicsEditClearSelection?.();
    });
    vDone.addEventListener('click', () => {
      this.scribe._editTextLineEditor?.commit().catch((e) => console.error('Edit Text: commit failed:', e));
    });
    vbar.append(vUndo, vRedo, vEdit, vBold, vItalic, vColor, vCopy, vFont, vSep, vDel, vDeselect, vHint, vDone, vBack, vStrip, vCustom, vRowDone);
    this.pdfViewerElem.appendChild(vbar);
    this._vbarElem = vbar;
    this._vbarParts = {
      undo: vUndo,
      redo: vRedo,
      edit: vEdit,
      bold: vBold,
      italic: vItalic,
      color: vColor,
      copy: vCopy,
      font: vFont,
      sep: vSep,
      del: vDel,
      deselect: vDeselect,
      hint: vHint,
      done: vDone,
      back: vBack,
      strip: vStrip,
      custom: vCustom,
      rowDone: vRowDone,
    };
    // The selection engine has no change seam, so the bar re-reads its target after every release while a mode runs.
    const onVbarSettle = () => {
      if (!this._phoneUi || !this._modeBannerBtn) return;
      queueMicrotask(() => this._syncPhoneVerbBar());
    };
    window.addEventListener('pointerup', onVbarSettle);
    this._teardownCallbacks.push(() => window.removeEventListener('pointerup', onVbarSettle));
  }

  /** Lower the mode sheet. */
  _closeModeSheet() {
    const sheet = this._modeSheetElem;
    if (!sheet) return;
    this._releaseFocus(sheet, [this._dockEditBtn]);
    sheet.inert = true;
    sheet.classList.remove('open', 'dragging');
    // An inline offset outranks the class transform, so the one a dismissing drag leaves must not survive to the next open.
    sheet.style.transform = '';
  }

  /**
   * Build the phone UI (dock, companion strip, Pages room, bottom sheet) on first phone-mode entry, so desktop-only viewers never pay for it.
   */
  _buildPhoneUi() {
    if (this._dockElem) return;
    const dock = document.createElement('div');
    dock.className = 'scribe-dock';
    this._dockElem = dock;
    this.pdfViewerElem.appendChild(dock);

    this._buildPhoneModeUi();

    if (!this._thumbnailPanel) return;

    // The companion strip is the phone's whole Pages surface: a tap on its pull tab or an upward drag expands it into the Pages room.
    this._companionStrip = createCompanionStrip(this.scribe, {
      onExpand: (phase, dy) => this._pagesRoomGesture(phase, dy),
      tuckPullSurface: dock,
      onTuckLayout: () => {
        if (this._stripRelayoutT) { clearTimeout(this._stripRelayoutT); this._stripRelayoutT = null; }
        this._stripDragLayout = true;
        this._relayout();
      },
      onTuckChange: (t) => {
        this._stripTucked = t;
        this._stripDragLayout = false;
        if (this._stripRelayoutT) { clearTimeout(this._stripRelayoutT); this._stripRelayoutT = null; }
        // A tucked bar keeps the full-height layout it already has.
        // A revealed bar re-insets only after its glide, so the settling strip covers live pages instead of a void.
        if (t) this._relayout();
        else this._stripRelayoutT = setTimeout(() => { this._stripRelayoutT = null; this._relayout(); }, 260);
      },
    });
    this.pdfViewerElem.appendChild(this._companionStrip.stripElem);

    // The full-height Pages room slides up from behind the dock and covers the document while pages are organized.
    const room = document.createElement('div');
    room.className = 'scribe-pages-room';
    const roomHd = document.createElement('div');
    roomHd.className = 'scribe-room-hd';
    roomHd.inert = true;
    const roomTitle = document.createElement('span');
    roomTitle.className = 'scribe-room-title';
    roomTitle.textContent = 'Pages';
    const roomCount = document.createElement('span');
    roomCount.className = 'scribe-room-count';
    const roomEdit = document.createElement('button');
    roomEdit.type = 'button';
    roomEdit.className = 'scribe-room-edit';
    roomEdit.textContent = 'Edit';
    roomEdit.addEventListener('click', () => this._setRoomEditing(!this._roomEditing));
    this._roomEditBtn = roomEdit;
    // Discard unwinds everything this Edit session did and leaves Edit mode.
    const roomRevert = document.createElement('button');
    roomRevert.type = 'button';
    roomRevert.className = 'scribe-room-revert';
    roomRevert.textContent = 'Discard';
    roomRevert.addEventListener('click', () => {
      const doc = this.scribe.doc;
      if (!this._roomEditing || !doc || this._roomEditBaseline < 0) return;
      const baseline = this._roomEditBaseline;
      // Leave Edit before the unwind, so the badges lose their selected colour and disappear in one style recalc.
      this._setRoomEditing(false);
      // Captured after leaving Edit, so the slide starts in the same layout the rebuilt grid lands in.
      const playSlide = this._thumbnailPanel ? this._thumbnailPanel.beginStructureSlide() : null;
      // Model-level undo for all but the last step, then one viewer-level undo so the view rebuilds and the refresh callbacks fire once.
      while (doc.history.undoStack.length > baseline + 1) {
        if (!doc.undo()) break;
      }
      if (doc.history.undoStack.length > baseline) this.scribe.undo();
      if (playSlide) playSlide();
    });
    this._roomRevertBtn = roomRevert;
    const roomDone = document.createElement('button');
    roomDone.type = 'button';
    roomDone.className = 'scribe-room-done';
    roomDone.textContent = 'Done';
    roomDone.addEventListener('click', () => this._closePagesRoom());
    this._roomDoneBtn = roomDone;
    roomHd.append(roomTitle, roomCount, roomEdit, roomRevert, roomDone);
    const roomBody = document.createElement('div');
    roomBody.className = 'scribe-room-body';
    roomBody.inert = true;
    room.append(roomHd, roomBody);
    this._pagesRoomElem = room;
    this._roomBodyElem = roomBody;
    this._roomCountElem = roomCount;

    // The pull morphs the strip's thumbnails into the room's grid rather than sliding the room over them as a separate panel.
    this._pagesMorph = createPagesMorph(this.scribe, {
      roomElem: room, roomHdElem: roomHd, stripElem: this._companionStrip.stripElem, panel: this._thumbnailPanel,
    });

    // Drag-down on the room header is the pull-up's reverse: the open room rides the finger back down into the strip along the same morph.
    // The gesture engages only on a decisively vertical downward pull, so a clean tap still reaches the header's buttons.
    /** @type {?{id: number, y0: number, x0: number, base: number, active: boolean, down: number, travel: number, morph: boolean}} */
    let hdPull = null;
    let hdSwallowClick = false;
    const hdPullDismiss = createPullDismiss();
    /** @param {PointerEvent} e */
    const hdPullMove = (e) => {
      if (!hdPull || e.pointerId !== hdPull.id) return;
      const p = hdPull;
      hdPullDismiss.track(e.clientY);
      const down = e.clientY - p.y0;
      const dx = Math.abs(e.clientX - p.x0);
      if (!p.active) {
        if (!(down > 12 && down > 2 * dx)) return;
        if (!this._roomOpen || (this._pagesMorph && this._pagesMorph.isActive())) return;
        if (this._companionStrip) this._companionStrip.park();
        const morph = this._pagesMorph;
        const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        if (morph && !reduceMotion && morph.beginClose()) {
          p.morph = true;
          p.travel = morph.dyFull();
        } else {
          p.travel = room.offsetHeight || 1;
          room.classList.add('dragging');
        }
        p.active = true;
        p.base = down;
        hdSwallowClick = true;
        return;
      }
      p.down = Math.max(0, down - p.base);
      if (!p.morph) { room.style.transform = `translateY(${Math.min(p.travel, p.down)}px)`; return; }
      if (this._pagesMorph) this._pagesMorph.frame(p.travel - p.down);
    };
    /** @param {PointerEvent} e */
    const hdPullEnd = (e) => {
      if (!hdPull || e.pointerId !== hdPull.id) return;
      const p = hdPull;
      hdPull = null;
      window.removeEventListener('pointermove', hdPullMove);
      window.removeEventListener('pointerup', hdPullEnd);
      window.removeEventListener('pointercancel', hdPullEnd);
      if (!p.active) return;
      // On a cancel Chrome reports coordinates as (0, 0), so end at the last travel a real move reported instead.
      const down = e.type === 'pointercancel' ? p.down : Math.max(0, e.clientY - p.y0 - p.base);
      const commit = hdPullDismiss.dismisses(down, p.travel);
      if (p.morph) {
        const morph = this._pagesMorph;
        // The close may have flipped the covered strip to the browsed rows, and a parked strip does not glide back on its own.
        if (morph) {
          morph.settle(!commit, (stillOpen) => {
            if (stillOpen) return;
            this._setRoomOpen(false);
            if (this._companionStrip) this._companionStrip.settle();
          });
        }
        return;
      }
      // Plain-slide release: flush the dragged position so the snap animates from the finger's release point.
      room.getBoundingClientRect();
      room.classList.remove('dragging');
      if (commit) {
        this._setRoomOpen(false);
        room.classList.remove('open');
      }
      room.style.transform = '';
      if (!commit) return;
      if (this._thumbnailPanel) {
        this._thumbnailPanel.setVisible(false);
        this._thumbnailPanel.panelElem.style.display = 'none';
      }
    };
    roomHd.addEventListener('pointerdown', (e) => {
      hdSwallowClick = false; // a stale flag from a clickless touch drag must not eat this press's tap
      if (hdPull || !this._roomOpen || this._roomEditing) return; // editing exits only through Save or Discard
      if (this._pagesMorph && this._pagesMorph.isActive()) return; // a live scene (an open still settling) owns the room
      hdPullDismiss.begin(e.clientY);
      hdPull = {
        id: e.pointerId, y0: e.clientY, x0: e.clientX, base: 0, active: false, down: 0, travel: 1, morph: false,
      };
      window.addEventListener('pointermove', hdPullMove);
      window.addEventListener('pointerup', hdPullEnd);
      window.addEventListener('pointercancel', hdPullEnd);
    });
    // Swallow the click an engaged drag can land on a header button (Done firing over the settle would close twice).
    roomHd.addEventListener('click', (e) => {
      if (!hdSwallowClick) return;
      hdSwallowClick = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);

    const panelsBtn = makeIconButton('Panels', DOCK_PANELS_SVG, 'Bookmarks and comments');
    panelsBtn.addEventListener('click', () => { if (this._sheetOpen) this._closeSheet(); else this._openSheet(); });
    this._sheetPanelsBtn = panelsBtn;

    const scrim = document.createElement('div');
    scrim.className = 'scribe-sheet-scrim';
    scrim.addEventListener('click', () => this._closeSheet());
    this._sheetScrimElem = scrim;

    const sheet = document.createElement('div');
    sheet.className = 'scribe-sheet';
    // One-row sheet header: the hidden desktop title bars' actions move into its right slot.
    const hd = document.createElement('div');
    hd.className = 'scribe-sheet-hd';
    const pill = document.createElement('div');
    pill.className = 'scribe-sheet-pill';
    const seg = document.createElement('div');
    seg.className = 'scribe-sheet-seg';
    for (const [key, label, panel] of /** @type {Array<['bookmarks'|'comments', string, any]>} */ ([
      ['bookmarks', 'Bookmarks', this._bookmarksPanel],
      ['comments', 'Comments', this._commentsPanel],
    ])) {
      if (!panel) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.addEventListener('click', () => this._showSheetView(key));
      seg.appendChild(btn);
      this._sheetSegBtns[key] = btn;
    }
    const acts = document.createElement('div');
    acts.className = 'scribe-sheet-acts';
    const actBtn = document.createElement('button');
    actBtn.type = 'button';
    actBtn.className = 'scribe-sheet-act';
    actBtn.innerHTML = SHEET_PLUS_SVG;
    actBtn.addEventListener('click', () => {
      if (this._sheetView === 'bookmarks' && this._bookmarksPanel) this._bookmarksPanel.addAtPage();
      else if (this._commentsPanel) this._commentsPanel.newNote();
    });
    this._sheetActBtn = actBtn;
    acts.append(actBtn);
    // Shown in place of the tabs and action slot while a bookmarks Move session is on.
    const movehd = document.createElement('div');
    movehd.className = 'scribe-sheet-movehd';
    const movingTitle = document.createElement('span');
    movingTitle.className = 'scribe-sheet-moving-title';
    movingTitle.textContent = 'Moving bookmarks';
    const movingDone = document.createElement('button');
    movingDone.type = 'button';
    movingDone.className = 'scribe-sheet-moving-done';
    movingDone.textContent = 'Done';
    movingDone.addEventListener('click', () => { if (this._bookmarksPanel) this._bookmarksPanel.endMoveSession(); });
    movehd.append(movingTitle, movingDone);
    hd.append(pill, seg, movehd, acts);
    const content = document.createElement('div');
    content.className = 'scribe-sheet-content';
    this._sheetContentElem = content;
    sheet.append(hd, content);
    sheet.inert = true;
    this._sheetElem = sheet;
    this.pdfViewerElem.append(scrim, sheet, room);

    attachSheetDrag(sheet, hd, {
      host: this.pdfViewerElem,
      resizable: true,
      body: content,
      onEngage: () => {
        // For the gesture's lifetime the document lays out full-height behind the sheet, so a descending sheet reveals live pages instead of the void its inset left.
        if (this._sheetRelayoutT) { clearTimeout(this._sheetRelayoutT); this._sheetRelayoutT = null; }
        this._sheetDragLayout = true;
        this._relayout();
      },
      // While a mode is on, the dock hides the Panels button, so a dismissed inspector could not be reopened.
      onDismiss: () => {
        if (this._inspectTool?.isActive()) this._modes.leave().catch(() => {});
        this._closeSheet();
      },
      onSettle: () => {
        this._sheetRelayoutT = setTimeout(() => {
          this._sheetRelayoutT = null;
          this._sheetDragLayout = false;
          this._relayout();
        }, 300);
      },
      fullHeight: () => (this._sheetView === 'inspect' ? this.pdfViewerElem.clientHeight - (this._dockElem?.offsetHeight || 56) - SHEET_FULL_GAP : null),
      onHeight: (full) => this._setSheetFull(full),
      onTap: () => { if (this._sheetView === 'inspect') this._setSheetFull(!this._sheetFull); },
    });
  }

  /**
   * Put the sheet at full height or back at half.
   * @param {boolean} full
   */
  _setSheetFull(full) {
    this._sheetFull = full;
    this._sheetElem?.classList.toggle('scribe-sheet-full', full);
  }

  /** Bring a full-height inspector sheet down to half. */
  _lowerInspectSheet() {
    if (!this._sheetOpen || this._sheetView !== 'inspect' || !this._sheetFull) return;
    const sheet = this._sheetElem;
    const body = this._inspectSheetElem?.querySelector('.scribe-am-ins');
    const top0 = body ? body.scrollTop : 0;
    const h0 = sheet.getBoundingClientRect().height;
    this._setSheetFull(false);
    if (!body) return;
    // The list holds still against the bottom edge while the top edge slides down, so the pressed control stays put.
    const t0 = performance.now();
    const follow = () => {
      body.scrollTop = top0 + h0 - sheet.getBoundingClientRect().height;
      // The height transition runs 0.26s.
      if (performance.now() - t0 < 320) requestAnimationFrame(follow);
    };
    follow();
  }

  /** Open the bottom sheet on the last-shown view. */
  _openSheet() {
    if (!this._sheetElem || this._sheetOpen) return;
    this._sheetElem.inert = false;
    // Switching from an open Pages view, the sheet is placed at rest beneath the room with no transition, and the room's slide-down is what uncovers it.
    const uncover = this._roomOpen;
    if (uncover) this._beginRoomSink();
    else this._closePagesRoom(true);
    this._sheetOpen = true;
    if (this._sheetElem.style.height || this._sheetFull) {
      this._sheetElem.style.transition = 'none';
      this._sheetElem.style.height = '';
      this._setSheetFull(false);
      this._sheetElem.getBoundingClientRect();
      this._sheetElem.style.transition = '';
    }
    // No scrim: the sheet coexists with a lit, interactive document reflowed above it.
    if (uncover) {
      this._sheetElem.style.transition = 'none';
      this._sheetElem.classList.add('open');
      this._sheetElem.getBoundingClientRect();
      requestAnimationFrame(() => { if (this._sheetElem) this._sheetElem.style.transition = ''; });
    } else {
      this._sheetElem.classList.add('open');
    }
    if (this._sheetPanelsBtn) this._sheetPanelsBtn.classList.add('active');
    this._relayout();
    // The desktop toggles own per-document visibility, so the tabs mirror them, falling back when the remembered view is unavailable.
    for (const [key, btn] of Object.entries(this._sheetSegBtns)) {
      const panel = this._panelFor(/** @type {'bookmarks'|'comments'} */ (key));
      btn.style.display = panel && panel.toggleElem.style.display === 'none' ? 'none' : '';
    }
    const viewBtn = this._sheetSegBtns[this._sheetView];
    // The inspector's view outlasts its mode only while the sheet slides out, so opening the sheet after the mode ends falls back as for a hidden tab.
    const staleInspect = this._sheetView === 'inspect' && !this._inspectTool?.isActive();
    if (staleInspect && this._inspectSheetElem) this._inspectSheetElem.textContent = '';
    if (staleInspect || (this._sheetView !== 'inspect' && (!viewBtn || viewBtn.style.display === 'none'))) {
      const bm = this._sheetSegBtns.bookmarks;
      this._sheetView = (bm && bm.style.display !== 'none') ? 'bookmarks' : 'comments';
    }
    this._showSheetView(this._sheetView);
  }

  /**
   * Close the bottom sheet (no-op when closed).
   * @param {boolean} [instant=false] - Skip the slide-out, for mode flips mid-resize.
   */
  _closeSheet(instant = false) {
    if (!this._sheetElem || !this._sheetOpen) return;
    this._sheetOpen = false;
    this._releaseFocus(this._sheetElem, [this._sheetPanelsBtn]);
    this._sheetElem.inert = true;
    if (instant) {
      this._sheetElem.style.transition = 'none';
      this._sheetScrimElem.style.transition = 'none';
      requestAnimationFrame(() => {
        if (this._sheetElem) this._sheetElem.style.transition = '';
        if (this._sheetScrimElem) this._sheetScrimElem.style.transition = '';
      });
    }
    // Closed layout equals the drag's overlay layout, so clearing these here never shifts the document.
    if (this._sheetRelayoutT) { clearTimeout(this._sheetRelayoutT); this._sheetRelayoutT = null; }
    this._sheetDragLayout = false;
    this._sheetScrimElem.classList.remove('open');
    this._sheetElem.classList.remove('open');
    // A keyboard lift's inline translate would hold the closed sheet on screen.
    this._sheetComposeLift(false);
    if (this._sheetPanelsBtn) this._sheetPanelsBtn.classList.remove('active');
    const panel = this._panelFor(this._sheetView);
    if (panel) panel.setVisible(false);
    this._relayout();
  }

  /**
   * Show one view in the open sheet and point the header's action slot at it.
   * @param {'bookmarks'|'comments'} key
   */
  _showSheetView(key) {
    this._sheetView = key;
    for (const [k, btn] of Object.entries(this._sheetSegBtns)) btn.classList.toggle('on', k === key);
    for (const [k, panel] of /** @type {Array<['bookmarks'|'comments', any]>} */ ([
      ['bookmarks', this._bookmarksPanel],
      ['comments', this._commentsPanel],
    ])) {
      if (!panel) continue;
      const on = k === key;
      panel.panelElem.style.display = on ? '' : 'none';
      panel.setVisible(on);
    }
    // The inspector borrows the sheet from the two panels: their tabs and + give way to its title while it is up.
    const inspect = key === 'inspect';
    if (this._inspectSheetElem) this._inspectSheetElem.style.display = inspect ? '' : 'none';
    const hd = this._sheetElem?.querySelector('.scribe-sheet-hd');
    if (hd) {
      const seg = hd.querySelector('.scribe-sheet-seg');
      if (seg) seg.style.display = inspect ? 'none' : '';
      let title = hd.querySelector('.scribe-sheet-title');
      if (inspect && !title) {
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'scribe-sheet-act scribe-sheet-back';
        back.title = 'Back to the fonts list';
        back.setAttribute('aria-label', 'Back to the fonts list');
        back.innerHTML = SHEET_BACK_SVG;
        back.style.display = 'none';
        back.addEventListener('click', () => this._inspectSheetHandle?.back());
        title = document.createElement('span');
        title.className = 'scribe-sheet-title';
        hd.insertBefore(back, seg || hd.querySelector('.scribe-sheet-acts'));
        hd.insertBefore(title, seg || hd.querySelector('.scribe-sheet-acts'));
      }
      if (title) title.style.display = inspect ? '' : 'none';
      // A subview's title outlasts the teardown that ends it, so the top-level title is restored here.
      const sub = inspect && !!this._inspectSheetHandle?.inSubview();
      if (title && inspect && !sub) title.textContent = 'Inspect Document';
      const back = hd.querySelector('.scribe-sheet-back');
      if (back) back.style.display = sub ? '' : 'none';
    }
    this._syncSheetHeader();
  }

  /** Open the bottom sheet on the Inspect Document workspace, building it on first use and refreshing it after. */
  async _openInspectSheet() {
    if (!this._sheetElem || !this._sheetContentElem) return;
    if (!this._inspectSheetElem) {
      const elem = document.createElement('div');
      elem.className = 'scribe-am-inswrap';
      elem.style.display = 'none';
      this._sheetContentElem.appendChild(elem);
      this._inspectSheetElem = elem;
    }
    this._sheetView = 'inspect';
    if (this._sheetOpen) this._showSheetView('inspect');
    else this._openSheet();
    if (this._inspectSheetHandle) { this._inspectSheetHandle.refresh(); return; }
    const { buildInspectWorkspace } = await import('../js/automations/inspectDocument.js');
    // The mode may have exited, or the layout left the phone, during the await.
    if (!this._inspectTool?.isActive() || this._inspectSheetHandle || !this._phoneUi) return;
    this._inspectSheetHandle = buildInspectWorkspace({ app: this, viewer: this.scribe }, this._inspectSheetElem, {
      setSubview: (title) => {
        // The teardown's reset waits for `_showSheetView` on the next open, so a sheet sliding out after the mode ends keeps its header.
        if (!this._inspectTool?.isActive()) return;
        const hd = this._sheetElem?.querySelector('.scribe-sheet-hd');
        const titleElem = hd?.querySelector('.scribe-sheet-title');
        const back = hd?.querySelector('.scribe-sheet-back');
        if (titleElem) titleElem.textContent = title || 'Inspect Document';
        if (back) back.style.display = title ? '' : 'none';
      },
    });
  }

  /** Tear the inspector's sheet workspace down, closing the sheet when it shows the inspector. */
  _closeInspectSheet() {
    if (this._inspectSheetHandle) { this._inspectSheetHandle.teardown(); this._inspectSheetHandle = null; }
    // The sheet slides out still showing the inspector, which the next `_openSheet` swaps back for the panels.
    if (this._sheetView === 'inspect') this._closeSheet();
    else if (this._inspectSheetElem) this._inspectSheetElem.textContent = '';
  }

  /**
   * Show the tool's arming instruction in the mode banner while it is armed, and the mode's own hint otherwise.
   * @param {?{toolbarElem: HTMLElement, hintText: () => ?string}} tool
   */
  _setToolHint(tool) {
    if (!tool || !this._modeBannerParts || this._modeBannerBtn !== tool.toolbarElem) return;
    const armed = tool.hintText();
    this._modeBannerParts.hint.textContent = armed ?? tool.toolbarElem.dataset.modeNote ?? '';
    this._modeBannerParts.hint.classList.toggle('scribe-mode-banner-hint-armed', !!armed);
    this._shedModeBanner();
  }

  /** The app-menu row's act: enter the mode as the drop-down would, then flash the control that took the change. */
  _enterInspectFromMenu() {
    const tool = this._inspectTool;
    if (!tool || tool.toolbarElem.classList.contains('disabled')) return;
    tool.open();
    this._flashModeTrack();
  }

  /** Pulse the mode control's ring, or the dock's mode name on the phone, after a mode is entered from somewhere else. */
  _flashModeTrack() {
    const target = this._phoneUi ? this._dockModeParts?.nm : this._inspectTool?.toolbarElem;
    const cls = this._phoneUi ? 'scribe-dock-mode-flash' : 'scribe-mode-track-flash';
    if (!target) return;
    target.classList.remove(cls);
    // Restart the animation when the row is used twice in a row.
    target.getBoundingClientRect();
    target.classList.add(cls);
    target.addEventListener('animationend', () => target.classList.remove(cls), { once: true });
  }

  /**
   * Keep the sheet's composer clear of the on-screen keyboard while it has focus.
   * @param {boolean} focused
   */
  _sheetComposeLift(focused) {
    const sheet = this._sheetElem;
    if (!sheet) return;
    if (this._composeLiftOff) {
      this._composeLiftOff();
      this._composeLiftOff = null;
    }
    if (!focused || !this._phoneUi) {
      sheet.style.transform = '';
      return;
    }
    const vv = window.visualViewport;
    let lift = 0;
    const apply = () => {
      const rect = sheet.getBoundingClientRect();
      const restTop = rect.top + lift;
      const restBottom = rect.bottom + lift;
      const keyboardTop = vv ? (vv.offsetTop + vv.height) : window.innerHeight;
      let next = Math.max(0, restBottom - keyboardTop + 10);
      next = Math.min(next, Math.max(0, restTop - 8));
      if (next === lift) return;
      lift = next;
      sheet.style.transform = lift ? `translateY(${-lift}px)` : '';
    };
    apply();
    if (vv) {
      vv.addEventListener('resize', apply);
      vv.addEventListener('scroll', apply);
      this._composeLiftOff = () => {
        vv.removeEventListener('resize', apply);
        vv.removeEventListener('scroll', apply);
      };
    }
  }

  /** Refresh the sheet header's action slot: the +'s target and visibility. */
  _syncSheetHeader() {
    if (this._sheetActBtn) {
      // Creation is an editing act, so the + hides in a read-only viewer; the inspector's view has nothing to add.
      this._sheetActBtn.style.display = this.scribe.opt.enablePageEditing && this._sheetView !== 'inspect' ? '' : 'none';
      const label = this._sheetView === 'bookmarks' ? 'Add bookmark at current page' : 'New note on this page';
      this._sheetActBtn.title = label;
      this._sheetActBtn.setAttribute('aria-label', label);
    }
  }

  /**
   * Record whether the Pages room is open and keep its header and grid inert while closed.
   * The room element itself never turns inert, because taps pass through an inert element and would reach the page beneath while the room slides out.
   * @param {boolean} open
   */
  _setRoomOpen(open) {
    this._roomOpen = open;
    const room = this._pagesRoomElem;
    if (!room) return;
    if (!open) this._releaseFocus(room, [this._companionStrip?.tabElem, this._dockEditBtn]);
    for (const region of room.children) /** @type {HTMLElement} */ (region).inert = !open;
  }

  /** Open the full-height Pages room, sliding it up from behind the dock. */
  _openPagesRoom() {
    if (!this._pagesRoomElem || this._roomOpen || !this._phoneUi) return;
    this._cancelRoomSink();
    this._closeSheet(true);
    this._setRoomOpen(true);
    this._showPagesRoomContent();
    // Clear any residue of an interrupted drag: a leftover inline transform (or the transition-suppressing drag class) would park the room off-position.
    this._pagesRoomElem.classList.remove('dragging');
    this._pagesRoomElem.style.transform = '';
    this._pagesRoomElem.classList.add('open');
    // The grid's columns derive from the room's full width, so refit once the slide settles.
    setTimeout(() => { if (this._roomOpen && this._thumbnailPanel) this._thumbnailPanel.refit(); }, 300);
  }

  /** Reveal the room's thumbnail grid and set the header count (shared by the tap open and the live drag). */
  _showPagesRoomContent() {
    this._syncRoomHeader();
    if (this._thumbnailPanel) {
      this._thumbnailPanel.panelElem.style.display = '';
      this._thumbnailPanel.setVisible(true);
      this._thumbnailPanel.refit();
    }
  }

  /** Keep the room header's mode-dependent parts current. */
  _syncRoomHeader() {
    const count = this.scribe.doc ? this.scribe.doc.inputData.pageCount : 0;
    if (this._roomCountElem) {
      this._roomCountElem.textContent = this._roomEditing ? 'editing' : (count ? `${count} pages` : '');
    }
    if (this._roomEditBtn) {
      const canEdit = !!(this.scribe.opt && this.scribe.opt.enablePageEditing) && count > 0;
      this._roomEditBtn.style.display = (this._roomEditing || canEdit) ? '' : 'none';
      const doc = this.scribe.doc;
      this._roomEditBtn.disabled = this._roomEditing
        && !(doc && this._roomEditBaseline >= 0 && doc.history.undoStack.length > this._roomEditBaseline);
    }
    if (this._roomRevertBtn) {
      this._roomRevertBtn.disabled = !this._roomEditing;
    }
  }

  /**
   * Enter or leave the room's Edit mode: browse is read-only and Edit carries every page mutation.
   * @param {boolean} on
   */
  _setRoomEditing(on) {
    if (!this._pagesRoomElem || this._roomEditing === on) return;
    this._roomEditing = on;
    this._roomEditBaseline = on && this.scribe.doc ? this.scribe.doc.history.undoStack.length : -1;
    this._pagesRoomElem.classList.toggle('editing', on);
    if (this._roomEditBtn) this._roomEditBtn.textContent = on ? 'Save' : 'Edit';
    if (this._roomDoneBtn) this._roomDoneBtn.style.display = on ? 'none' : '';
    this._syncRoomHeader();
    if (this._thumbnailPanel) this._thumbnailPanel.setRoomMode(on ? 'edit' : 'browse');
  }

  /** Exit the open Pages room by sliding it down behind the dock, uncovering whatever sits beneath it. */
  _beginRoomSink() {
    const room = this._pagesRoomElem;
    if (!room || !this._roomOpen) return;
    if (this._pagesMorph) this._pagesMorph.abort();
    this._setRoomEditing(false);
    this._setRoomOpen(false);
    if (this._companionStrip) this._companionStrip.park();
    room.classList.add('sinking');
    room.classList.remove('open');
    this._roomSlideT = setTimeout(() => {
      this._roomSlideT = null;
      room.classList.remove('sinking');
      if (this._thumbnailPanel) {
        this._thumbnailPanel.setVisible(false);
        this._thumbnailPanel.panelElem.style.display = 'none';
      }
    }, 320);
  }

  /** Finish an in-flight sink instantly so a reopen (or mode flip) starts from the room's rest state. */
  _cancelRoomSink() {
    if (this._roomSlideT) { clearTimeout(this._roomSlideT); this._roomSlideT = null; }
    const room = this._pagesRoomElem;
    if (!room || !room.classList.contains('sinking')) return;
    room.classList.remove('sinking');
    room.style.transition = 'none';
    requestAnimationFrame(() => { if (this._pagesRoomElem) this._pagesRoomElem.style.transition = ''; });
    if (this._thumbnailPanel) {
      this._thumbnailPanel.setVisible(false);
      this._thumbnailPanel.panelElem.style.display = 'none';
    }
  }

  /**
   * Close the Pages room (no-op when closed).
   * @param {boolean} [instant=false] - Skip the slide-out, for mode flips mid-resize.
   */
  _closePagesRoom(instant = false) {
    if (!instant && this._pagesMorph && this._pagesMorph.isActive()) {
      this._setRoomEditing(false);
      this._setRoomOpen(false);
      this._pagesMorph.settle(false);
      return;
    }
    // Abort before the open-guard below: a close during a live pull arrives with `_roomOpen` still false and would otherwise leave the morph standing.
    if (this._pagesMorph) this._pagesMorph.abort();
    this._cancelRoomSink();
    this._setRoomEditing(false);
    if (!this._pagesRoomElem || !this._roomOpen) return;
    this._setRoomOpen(false);
    // Park the covered strip on the active page first: the close must reveal it at rest, not still gliding after an in-room navigation.
    if (this._companionStrip) this._companionStrip.park();
    if (!instant && this._pagesMorph
      && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      && this._pagesMorph.beginClose()) {
      this._pagesMorph.settle(false, () => { if (this._companionStrip) this._companionStrip.settle(); });
      return;
    }
    if (instant) {
      this._pagesRoomElem.style.transition = 'none';
      requestAnimationFrame(() => { if (this._pagesRoomElem) this._pagesRoomElem.style.transition = ''; });
    }
    this._pagesRoomElem.classList.remove('open', 'dragging');
    this._pagesRoomElem.style.transform = '';
    // Release the grid's resources (thumbnails unmount their rows on hide).
    if (this._thumbnailPanel) {
      this._thumbnailPanel.setVisible(false);
      this._thumbnailPanel.panelElem.style.display = 'none';
    }
  }

  /**
   * The companion strip's pull-up gesture: `tap` (the pull tab) toggles the room, and a drag streams `start`/`move`/`end` with its upward travel.
   * @param {'tap'|'start'|'move'|'end'} phase
   * @param {number} dy - Upward travel in px (positive = up).
   */
  _pagesRoomGesture(phase, dy) {
    const room = this._pagesRoomElem;
    if (!room || !this._phoneUi) return;
    const morph = this._pagesMorph;
    const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const travel = room.offsetHeight || 1;
    // A live morph owns the room exclusively: only its own move/end steer it, and everything else is ignored rather than allowed to fall through to the plain-slide path and clobber the scene.
    if (morph && morph.isActive()) {
      if (phase === 'move' && !morph.settling()) { morph.frame(dy); return; }
      if (phase === 'end' && !morph.settling()) {
        morph.settle(dy > Math.min(140, travel * 0.25), (committed) => { if (committed) this._setRoomOpen(true); });
      }
      return;
    }
    if (phase === 'tap') {
      if (this._roomOpen) { this._closePagesRoom(); return; }
      // From a tucked bar the room opens as a plain slide, since the morph would have to measure a bar that is not on screen.
      // The bar reveals invisibly beneath the open room, so closing the room lands on the bar rather than back at the tucked state.
      if (this._companionStrip && this._companionStrip.isTucked()) {
        this._openPagesRoom();
        setTimeout(() => {
          if (!this._roomOpen || !this._companionStrip) return;
          this._companionStrip.setTucked(false, false);
          this._stripTucked = false;
          this._relayout();
        }, 320);
        return;
      }
      this._cancelRoomSink();
      if (morph && !reduceMotion) {
        this._showPagesRoomContent();
        if (morph.begin()) {
          morph.frame(0);
          morph.settle(true, (committed) => {
            // The sheet closes only once the grown room covers it, so its relayout does not reflow the document mid-climb.
            if (committed) { this._setRoomOpen(true); this._closeSheet(true); }
          });
          return;
        }
      }
      this._openPagesRoom();
      return;
    }
    if (this._roomOpen) return; // drags only open the room
    if (phase === 'start') {
      this._closeSheet(true);
      this._showPagesRoomContent();
      if (morph && !reduceMotion && morph.begin()) {
        morph.frame(dy);
        return;
      }
      room.classList.add('dragging', 'open');
      room.style.transform = `translateY(${Math.max(0, travel - dy)}px)`;
      return;
    }
    if (phase === 'move') {
      // Only a drag this handler started may keep moving the room: a pull whose morph was aborted mid-gesture must not resurrect it through the plain path.
      if (room.classList.contains('dragging')) room.style.transform = `translateY(${Math.max(0, travel - dy)}px)`;
      return;
    }
    // Release.
    const commit = dy > Math.min(140, travel * 0.25);
    if (!room.classList.contains('dragging')) return;
    // Plain-slide path: flush the dragged position so the snap animates from the finger's release point.
    room.getBoundingClientRect();
    room.classList.remove('dragging');
    room.style.transform = '';
    if (commit) {
      this._setRoomOpen(true);
      setTimeout(() => { if (this._roomOpen && this._thumbnailPanel) this._thumbnailPanel.refit(); }, 300);
    } else {
      room.classList.remove('open');
      if (this._thumbnailPanel) {
        this._thumbnailPanel.setVisible(false);
        this._thumbnailPanel.panelElem.style.display = 'none';
      }
    }
  }

  /**
   * Persist a mode session's edits by writing the tab's sidecar or saving a new PDF into the document library.
   * @param {import('../js/controls/modes.js').ModeTabRecord} tab
   * @returns {Promise<boolean>} False if saving a new PDF into the document library failed.
   */
  async _flushSession(tab) {
    await Promise.all(this._libraryInstances.map((inst) => inst.saveTabIfDirty(tab, { lift: true })));
    return tab.draftOwner == null;
  }

  /**
   * Return whether saving `tab`'s session writes to the document library.
   * @param {import('../js/controls/modes.js').ModeTabRecord} tab
   * @returns {boolean} True for document-library tabs and new-PDF drafts with at least one page.
   */
  _savesIntoFolder(tab) {
    if (tab.draftOwner != null) return tab.doc.pageMetrics.length > 0;
    return this._libraryInstances.some((inst) => inst.ownsTab?.(tab));
  }

  /** Close every new PDF whose Edit Pages session ended without a save. */
  _closeEndedDrafts() {
    for (const tab of this._tabs.filter((t) => t.draftOwner != null && !t.mode)) this._closeTab(this._tabs.indexOf(tab), { force: true });
  }

  /**
   * Ask before the window closes while sessions hold unsaved edits.
   * @returns {Promise<boolean>} Whether the close may go on.
   */
  async confirmClose() {
    const dirty = this._modes.dirtyTabs();
    if (!dirty.length) return true;
    const answer = await this._askSession(dirty, 'close');
    if (answer === 'cancel') return false;
    return this._settleClose(dirty, answer);
  }

  /**
   * Apply a close's answer to several sessions.
   * @param {Array<import('../js/controls/modes.js').ModeTabRecord>} tabs
   * @param {'save'|'discard'} answer
   * @returns {Promise<boolean>} Whether every session ended, so the close may go on.
   */
  async _settleClose(tabs, answer) {
    for (const t of tabs) {
      if (!(await this._modes.settleTab(t, answer === 'save' && !this._savesIntoFolder(t) ? 'discard' : answer))) return false;
    }
    return true;
  }

  /**
   * Prompt for what to do with unsaved session edits before leaving a mode, closing tabs, or running a bulk document-library operation.
   * @param {Array<import('../js/controls/modes.js').ModeTabRecord>} allTabs - The lane tabs whose sessions are dirty.
   * @param {'leave'|'close'} kind - Whether the documents stay open afterward.
   * @returns {Promise<'save'|'discard'|'cancel'>} Chosen action (`'save'` keeps in-memory edits when the tab has no backing store).
   */
  _askSession(allTabs, kind) {
    if (!allTabs.length) return Promise.resolve('save');
    const tabs = allTabs.filter((t) => t.draftOwner == null || t.doc.pageMetrics.length > 0);
    if (!tabs.length) return Promise.resolve('discard');
    if (this._askScrim) return Promise.resolve('cancel');
    return new Promise((resolve) => {
      const inFolder = (/** @type {import('../js/controls/modes.js').ModeTabRecord} */ t) => this._savesIntoFolder(t);
      const allInFolder = tabs.every(inFolder);
      const label = (/** @type {import('../js/controls/modes.js').ModeTabRecord} */ t) => this._modes.labelOf(t.mode);
      const edits = (/** @type {import('../js/controls/modes.js').ModeTabRecord} */ t) => { const n = this._modes.editsOf(t); return `${n} edit${n === 1 ? '' : 's'}`; };
      const el = (/** @type {string} */ tag, /** @type {string} */ cls, /** @type {string} */ text = '') => {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text) e.textContent = text;
        return e;
      };
      const opener = /** @type {?HTMLElement} */ (document.activeElement);
      const scrim = /** @type {HTMLDivElement} */ (el('div', 'scribe-ask-scrim'));
      const dlg = el('div', 'scribe-ask');
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      const ttl = el('div', 'scribe-ask-ttl');
      ttl.id = 'scribe-ask-title';
      dlg.setAttribute('aria-labelledby', ttl.id);
      const body = el('div', '');
      const note = el('div', 'scribe-ask-note');
      const foot = el('div', 'scribe-ask-foot');
      /** @param {import('../js/controls/modes.js').ModeTabRecord} t */
      const identity = (t) => {
        const row = el('div', 'scribe-ask-id');
        const url = this._libraryInstances.find((inst) => inst.ownsTab?.(t))?.coverUrlFor?.(t.libraryHash);
        if (url) {
          const img = /** @type {HTMLImageElement} */ (el('img', ''));
          img.src = url;
          img.alt = '';
          row.appendChild(img);
        } else {
          const glyph = el('span', 'scribe-ask-glyph');
          glyph.innerHTML = '<svg viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
            + '<path d="M5.5 2.5h7l4 4v13h-11z"/><path d="M12.5 2.5v4h4M8 11h6M8 14.5h6"/></svg>';
          row.appendChild(glyph);
        }
        const text = el('div', '');
        text.append(el('div', 'n', t.name), el('div', 'm', `${label(t)} \u00b7 ${edits(t)} since you began`));
        row.appendChild(text);
        return row;
      };
      /** @type {Array<{act: 'save'|'discard'|'cancel', text: string, cls: string, focus?: boolean}>} */
      let buttons;
      const destructiveClose = kind === 'close' && !allInFolder;
      if (tabs.length === 1) {
        const t = tabs[0];
        if (destructiveClose) {
          ttl.textContent = 'Close without keeping your changes?';
          body.textContent = `This document is not in a folder, so closing it discards the ${edits(t)} you made in ${label(t)}. Export it first to keep them.`;
          buttons = [
            {
              act: 'cancel', text: 'Cancel', cls: '', focus: true,
            },
            { act: 'discard', text: 'Close and discard', cls: '' },
          ];
        } else if (allInFolder) {
          ttl.textContent = t.draftOwner != null ? 'Save this new PDF?' : 'Save your changes?';
          body.append(identity(t), el('div', '', t.draftOwner != null
            ? 'Save writes it into your folder. Discard closes it without saving.'
            : 'Save keeps the edits in your folder. Discard returns the document to its saved copy.'));
          note.textContent = kind === 'close' ? 'Cancel keeps the document open.' : 'Cancel keeps editing.';
          buttons = [
            { act: 'discard', text: 'Discard', cls: 'quiet' },
            { act: 'cancel', text: 'Cancel', cls: '' },
            {
              act: 'save', text: 'Save', cls: 'primary', focus: true,
            },
          ];
        } else {
          ttl.textContent = 'Keep your changes?';
          body.append(identity(t), el('div', '', `Keep leaves the edits in the open document. Discard undoes the ${edits(t)} you made in ${label(t)}.`));
          note.textContent = 'Cancel keeps editing.';
          buttons = [
            { act: 'discard', text: 'Discard', cls: 'quiet' },
            { act: 'cancel', text: 'Cancel', cls: '' },
            {
              act: 'save', text: 'Keep', cls: 'primary', focus: true,
            },
          ];
        }
      } else {
        const mixed = destructiveClose && tabs.some(inFolder);
        if (mixed) ttl.textContent = `Close ${tabs.length} documents with unsaved changes?`;
        else ttl.textContent = destructiveClose ? 'Close without keeping your changes?' : `Save changes to ${tabs.length} documents?`;
        body.appendChild(el('div', '', 'These documents have edits that are not saved:'));
        const list = el('ul', '');
        for (const t of tabs) {
          const li = el('li', '', `${t.name} `);
          let tail = `\u00b7 ${label(t)} \u00b7 ${edits(t)}`;
          if (mixed) tail += inFolder(t) ? ' \u00b7 Save and close keeps it in your folder' : ' \u00b7 not in a folder, so its edits are lost';
          else if (!inFolder(t)) tail += ' \u00b7 not in a folder';
          li.appendChild(el('span', 'm', tail));
          list.appendChild(li);
        }
        body.appendChild(list);
        if (mixed) {
          note.textContent = 'Cancel and export the documents outside a folder first to keep their edits.';
          buttons = [
            { act: 'discard', text: 'Close and discard', cls: 'quiet' },
            { act: 'cancel', text: 'Cancel', cls: '' },
            {
              act: 'save', text: 'Save and close', cls: 'primary', focus: true,
            },
          ];
        } else if (destructiveClose) {
          note.textContent = 'Documents outside a folder keep their edits only through Export. Cancel to export them first.';
          buttons = [
            {
              act: 'cancel', text: 'Cancel', cls: '', focus: true,
            },
            { act: 'discard', text: 'Close and discard', cls: '' },
          ];
        } else {
          note.textContent = 'Discard all returns each document to its saved copy. Cancel keeps everything open.';
          buttons = [
            { act: 'discard', text: 'Discard all', cls: 'quiet' },
            { act: 'cancel', text: 'Cancel', cls: '' },
            {
              act: 'save', text: 'Save all', cls: 'primary', focus: true,
            },
          ];
        }
      }
      /** @type {HTMLButtonElement[]} */
      const btns = [];
      /** @type {?HTMLButtonElement} */
      let first = null;
      /** @param {'save'|'discard'|'cancel'} answer */
      const close = (answer) => {
        if (this._askScrim !== scrim) return;
        this._askScrim = null;
        scrim.remove();
        document.removeEventListener('keydown', onKey, true);
        if (answer === 'cancel' && opener?.isConnected) opener.focus({ preventScroll: true });
        resolve(answer);
      };
      const onKey = (/** @type {KeyboardEvent} */ e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close('cancel');
        } else if (e.key === 'Tab') {
          e.preventDefault();
          const at = btns.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
          btns[(at + (e.shiftKey ? -1 : 1) + btns.length) % btns.length]?.focus();
        }
      };
      for (const b of buttons) {
        const btn = /** @type {HTMLButtonElement} */ (el('button', b.cls, b.text));
        btn.type = 'button';
        btn.addEventListener('click', () => close(b.act));
        if (b.act === 'discard' && buttons.length === 3) foot.append(btn, el('span', 'gap'));
        else foot.appendChild(btn);
        btns.push(btn);
        if (b.focus) first = btn;
      }
      dlg.append(ttl, body);
      if (note.textContent) dlg.appendChild(note);
      dlg.appendChild(foot);
      scrim.appendChild(dlg);
      this.pdfViewerElem.appendChild(scrim);
      this._askScrim = scrim;
      document.addEventListener('keydown', onKey, true);
      scrim.addEventListener('pointerdown', (e) => { if (e.target === scrim) close('cancel'); });
      (first || btns[0]).focus();
    });
  }

  /** Dim controls that require an open document when none is loaded or a covering view is in front. */
  _syncDocGatedControls() {
    const { doc } = this;
    const activeDoc = this._activeViewer().doc;
    const front = !!this._frontSurface();
    const closed = !doc || front;
    const noPages = !closed && doc.pageMetrics.length === 0;
    const disabled = closed || noPages;
    const activeDisabled = !activeDoc || activeDoc.pageMetrics.length === 0 || front;
    const running = this._modes.activeBtn();
    const g = this._rightGroup;
    dim(this._sidebarToggleElem, this._activeGroup === 1 && g ? !g.active : closed);
    dim(this._searchBar?.searchElem ?? null, activeDisabled);
    for (const el of [...(this._fitRows || []), ...(this._rotateRows || [])]) dim(el, activeDisabled);
    for (const el of [
      this._twoPageBtn,
      this._bookmarksPanel?.toggleElem,
      this._commentsPanel?.toggleElem,
      this._sheetPanelsBtn,
      this._fillSignTool?.toolbarElem,
      this._recognizeTool?.toolbarElem,
      this._extractTablesTool?.toolbarElem,
      this._inspectTool?.toolbarElem,
      this._inspectMenuRow,
      this._printMenuRow,
      this._exportItem,
      this._exportAsItem,
    ]) dim(el ?? null, disabled && el !== running);
    for (const el of [
      this._thumbnailPanel?.toggleElem,
      this._dockEditBtn,
      this._editPagesTool?.toolbarElem,
      this._saveSessionItem,
      this._modeTrackViewBtn,
      this._modeTrackChev,
    ]) dim(el ?? null, closed && el !== running);
    for (const el of [this._printMenuRow, this._exportItem]) {
      if (!el) continue;
      if (noPages) el.dataset.why = 'No pages';
      else delete el.dataset.why;
    }

    dim(this._coverToggleItem, !this._coverApplies());
    dim(this._fieldsToggleItem, disabled || !docHasFormFields(doc));

    const arriving = !!doc && !!(/** @type {typeof doc & ProvisionalDocHooks} */ (doc))._textArriving;
    const table = doc ? doc._savedTable : null;
    const guess = arriving && !table;
    const editBtn = this._editTextTool?.toolbarElem;
    if (editBtn) {
      const editable = !disabled && (guess || doc.pageMetrics.some((pm, n) => {
        const counts = knownPageCounts(doc, n);
        return !!counts && counts.textSource === 'pdf' && counts.nativeWords > 0;
      }));
      dim(editBtn, !editable && editBtn !== running);
    }
    const proofBtn = this._proofreadTool?.toolbarElem;
    if (proofBtn) dim(proofBtn, (disabled || !docProofreadable(doc)) && proofBtn !== running);
    const cmpBtn = this._compareTool?.toolbarElem;
    if (cmpBtn) {
      const [docA, docB] = this._compareDocs();
      const sideShown = !!(this._sideView && this._rightGroup && this._rightGroup.active === this._sideView.tab);
      const comparable = !front && !this._phoneUi && !!this._rightGroup && !sideShown && (docHasWords(docA) ?? true) && (docHasWords(docB) ?? true);
      cmpBtn.dataset.tip = comparable ? 'Compare Versions' : !this._rightGroup || !docB || sideShown ? 'Open the other draft on the right to compare' : 'Both drafts need text to compare';
      dim(cmpBtn, !comparable && cmpBtn !== running);
      dim(this._compareMenuRow, !comparable);
    }
    const exportBtn = this._exportTool?.toolbarElem;
    if (exportBtn) dim(exportBtn, (disabled || this._phoneUi) && exportBtn !== running);
    const graphicsBtn = this._graphicsEditTool?.toolbarElem;
    if (graphicsBtn) {
      // The area cap matches the tool's picker, so near-full-page graphics, which it never selects, do not enable the button.
      let pathsIneligibleSomewhere = false;
      // Saved tables record shape flags only for the `pdf` layer and 0 for other layers.
      const tableFlags = table && table.layer === 'pdf' ? table.pages : null;
      const hasGraphics = !disabled && ((arriving && !tableFlags) || doc.pageMetrics.some((pm, n) => {
        const flags = doc.pageStore.shapeFlags(n) ?? tableFlags?.[n]?.flags ?? fillShapeFlags({ dims: pm.dims }, doc.fillShapes.pages[n] ?? null);
        if (flags & 2) pathsIneligibleSomewhere = true;
        return (flags & 1) !== 0;
      }));
      if (!disabled && pathsIneligibleSomewhere) graphicsBtn.dataset.modeNote = 'Some pages have too many shapes to edit';
      else delete graphicsBtn.dataset.modeNote;
      dim(graphicsBtn, !hasGraphics && graphicsBtn !== running);
    }
    this._gatedNoPages = noPages;
    // Built on first need, since a host can turn page editing on after the viewer is built.
    if (noPages && !this._emptyDocZone && this.scribe.opt.enablePageEditing) {
      const zone = createDropZone({
        width: 0,
        height: 0,
        top: 0,
        onFiles: (files) => this.insertPagesFromFiles(files, 0),
        title: 'This document has no pages',
        titleTouch: 'This document has no pages',
        buttonLabel: 'Add pages',
        hint: EMPTY_DOC_HINT,
        loadingLabel: 'Adding…',
      });
      zone.openFileInputElem.accept = INSERT_ACCEPT;
      this.pdfViewerElem.appendChild(zone.dropZone);
      this._emptyDocZone = zone.dropZone;
      this._relayout();
    }
    if (this._emptyDocZone) this._emptyDocZone.style.display = noPages ? '' : 'none';
    this._syncModeBanner();
    this._notifyMenuState();
  }

  /** Hide the dock's Panels button when the sheet would have no tabs to show. */
  _syncDockPanelsBtn() {
    if (!this._sheetPanelsBtn) return;
    const any = ['bookmarks', 'comments'].some((k) => {
      const panel = this._panelFor(/** @type {'bookmarks'|'comments'} */ (k));
      return panel && panel.toggleElem.style.display !== 'none';
    });
    this._sheetPanelsBtn.style.display = any ? '' : 'none';
    if (!any && this._sheetOpen) this._closeSheet(true);
  }

  /**
   * Tear down the viewer, disconnect observers, terminate the document if the viewer owns it, and remove the DOM.
   * @param {object} [options]
   * @param {boolean} [options.terminateDoc] - Force-terminate (`true`) or force-retain (`false`) the attached document,
   *   overriding the default (terminate only a document the viewer created).
   * @param {boolean} [options.resume=true] - Whether this viewer's window is the one a relaunch resumes.
   */
  async destroy({ terminateDoc, resume = true } = {}) {
    if (this._tierIdleTimer) {
      clearTimeout(this._tierIdleTimer);
      this._tierIdleTimer = null;
    }
    this._lease = null;
    this._destroyed = true;
    for (const inst of this._libraryInstances) {
      // Flush unsaved library sidecars while the docs are still alive.
      try { await inst.saveAllDirty({ resume }); } catch { /* Best effort; teardown continues. */ }
    }
    if (this._library) {
      this._library.destroy();
      this._library = null;
    }
    for (const inst of [...this._libraryInstances]) inst.destroy();
    if (this.resizeObserver) this.resizeObserver.disconnect();
    if (this._clusterObserver) this._clusterObserver.disconnect();
    if (this._sidebarAnim) { cancelAnimationFrame(this._sidebarAnim.raf); this._sidebarAnim = null; }
    if (this._roomSlideT) { clearTimeout(this._roomSlideT); this._roomSlideT = null; }
    if (this._stripRelayoutT) { clearTimeout(this._stripRelayoutT); this._stripRelayoutT = null; }
    if (this._pagesMorph) this._pagesMorph.abort(); // cancels the settle rAF and revokes morph-owned thumbnail URLs
    if (this._thumbnailPanel) this._thumbnailPanel.destroy();
    if (this._bookmarksPanel) this._bookmarksPanel.destroy();
    if (this._commentsPanel) this._commentsPanel.destroy();
    // Teardown callbacks remove the document-level listeners and the highlight tool's observer/tooltip/cursor style.
    for (const cb of this._teardownCallbacks) cb();
    this._teardownCallbacks = [];
    if (this._rightGroup) {
      this._rightGroup.viewer.destroy();
      this._rightGroup.el.remove();
      this._rightGroup.sash.remove();
      this._rightGroup = null;
    }
    // The app owns every tab's document (opened via attachDocument with owns=false), so close them all here.
    for (const tab of this._tabs) {
      try { await tab.doc.close(); } catch { /* ignore */ }
    }
    this._tabs = [];
    this._activeTab = -1;
    if (this.doc) {
      if (terminateDoc ?? this._ownsDoc) {
        try { await this.doc.close(); } catch { /* ignore */ }
      }
      this.doc = null;
    }
    // Remove the underlying viewer from the global registry and tear it down.
    // Once the last viewer is gone, drop the shared context menu so nothing of ours remains in the host.
    this.scribe.destroy();
    if (ScribeViewer.getAllViewers().size === 0) { destroyContextMenu(); readingsListDestroy(); }
    if (this.pdfViewerElem.parentNode) this.pdfViewerElem.parentNode.removeChild(this.pdfViewerElem);
  }

  /**
   * Install the app's `setInitialPositionZoom` and `resetZoom` handlers on `sv`.
   * When `sv._restoreView` is set, `setInitialPositionZoom` restores its position and any saved zoom or fit mode, using the configured fit when neither is saved.
   * @param {ScribeViewer} sv
   */
  _installFit(sv) {
    sv.resetZoom = () => this._setFit(null, sv);
    sv.setInitialPositionZoom = (rowDims) => {
      sv.runSetInitial = false;
      const sc = sv.scrollContainer;
      const view = sv._restoreView;
      sv._restoreView = null;
      // Only `calcPageLayout` computes `_contentWidth`, and on a first load nothing has needed the page layout yet.
      sv.calcPageLayout();
      const mode = view?.fit ?? null;
      const fit = this._fitFor(sv, mode, rowDims, sc.clientWidth, sc.clientHeight);
      const byHand = !!view && view.zoom > 0;
      const zoom = byHand ? view.zoom : fit.zoom;
      sv.zoomLevel = zoom;
      sv._applyZoomTransform(zoom);
      sv._updateContentSize();
      const stop = view && view.pageY != null ? sv.getPageStop(view.n) : null;
      sc.scrollTop = Math.max(0, stop != null ? (stop + view.pageY) * zoom : (sv.getPageStop(0) ?? 0) * zoom - fit.y);
      sc.scrollLeft = Math.max(0, (sv._contentWidth * zoom - sc.clientWidth) / 2 + (byHand ? view.cx * zoom : 0));
      // Store null when a restored manual zoom matches `fit.zoom`, because later fit checks treat a matching `af.zoom` as an active auto-fit.
      sv._autoFit = {
        doc: sv.doc, mode, zoom: byHand && Math.abs(zoom - fit.zoom) <= 1e-6 * fit.zoom ? null : fit.zoom, rowDims, pinDown: 0, pinAt: null, pinY: null,
      };
      // A linked second viewer follows the zoom through this hook.
      sv.onZoomChange?.(zoom);
    };
  }

  /**
   * Compute the fit zoom and top gap above the first page for `sv` in a `laneW` by `laneH` lane.
   * @param {ScribeViewer} sv
   * @param {?('fill-width'|'whole-page')} mode - Fit Width, Fit Page, or null for the configured fit.
   * @param {{width: number, height: number}} rowDims - Dimensions of the reference row, used by preset and custom function fits.
   * @param {number} laneW
   * @param {number} laneH
   * @returns {{zoom: number, y: number}} `y` is the gap in screen px.
   */
  _fitFor(sv, mode, rowDims, laneW, laneH) {
    const m = mode || this._fitMode;
    if (typeof m === 'function') {
      const r = m(rowDims, { width: laneW, height: laneH });
      return { zoom: r.zoom, y: r.y ?? 30 };
    }
    const docW = sv._contentWidth || rowDims.width;
    const cap = this._autoFitCap(sv, docW);
    const widthZoom = (laneW - 2 * (this._phoneUi ? 0 : FIT_SIDE_MARGIN)) / docW;
    const rowZoom = (laneH - 60) / (sv._maxRowHeight || rowDims.height);
    if (m === 'auto') return { zoom: Math.min(cap, widthZoom, sv.state.pagesPerRow === 2 ? rowZoom : Infinity), y: 30 };
    if (m === 'fill-width') return { zoom: widthZoom, y: 30 };
    if (m === 'whole-page') return { zoom: Math.min(widthZoom, rowZoom), y: 30 };
    let zoom;
    let y;
    if (m === 'width') {
      zoom = laneW / docW;
      y = 30;
    } else if (m === 'page') {
      zoom = Math.min(laneW / rowDims.width, (laneH - 60) / rowDims.height);
      y = Math.max(30, (laneH - rowDims.height * zoom) / 2);
    } else {
      zoom = (laneH - 150) / rowDims.height;
      y = 100;
    }
    if (zoom > cap) {
      zoom = cap;
      if (m === 'page') y = Math.max(30, (laneH - rowDims.height * zoom) / 2);
    }
    return { zoom, y };
  }

  /**
   * Run `sv`'s fit again as `mode`, keeping the page the reader is on.
   * @param {?('fill-width'|'whole-page')} mode - Fit Width, Fit Page, or null for the configured fit.
   * @param {ScribeViewer} [sv] - Defaults to the active group's viewer.
   */
  _setFit(mode, sv = this._activeViewer()) {
    const sc = sv.scrollContainer;
    if (!sc || !sv.doc?.pageMetrics?.length || this._frontSurface()) return;
    const n = sv.state.cp.n;
    const row = sv.rowOfPage(n);
    const rowDims = (row === null ? null : sv.rowDisplayDims(row)) || sv.doc.pageMetrics[n].dims;
    let pageY = sc.scrollTop / sv.zoomLevel - sv.getPageStop(n);
    if (mode === 'whole-page') {
      const z = this._fitFor(sv, mode, rowDims, sc.clientWidth, sc.clientHeight).zoom;
      pageY = -Math.max(30, (sc.clientHeight - rowDims.height * z) / 2) / z;
    }
    sv._restoreView = {
      n, pageY, fit: mode, zoom: null, cx: 0,
    };
    sv.runSetInitial = true;
    sv.displayPage(n, false, false);
    sv._restoreView = null;
    sv._scheduleReraster();
  }

  /**
   * Record the current page and restorable view from `sv` on `tab`.
   * @param {{doc: import('../../js/containers/scribeDoc.js').ScribeDoc, lastPage: number, lastView?: ?TabView}} tab
   * @param {ScribeViewer} sv
   */
  // eslint-disable-next-line class-methods-use-this
  _recordTabView(tab, sv) {
    tab.lastPage = sv.state.cp.n;
    const af = sv._autoFit;
    const sc = sv.scrollContainer;
    const z = sv.zoomLevel;
    // Until its first fit of a document, a viewer still holds the zoom and scroll of the one before.
    if (sv.doc !== tab.doc || af?.doc !== tab.doc || !sc || !(z > 0)) return;
    const stop = sv.getPageStop(tab.lastPage);
    if (stop == null) return;
    const byHand = !(af.zoom > 0) || Math.abs(z - af.zoom) > 1e-6 * af.zoom;
    const margin = Math.max(0, (sc.clientWidth - sv._contentWidth * z) / 2);
    tab.lastView = {
      n: tab.lastPage,
      pageY: sc.scrollTop / z - stop,
      zoom: byHand ? z : null,
      fit: af.mode,
      cx: byHand ? (sc.scrollLeft + sc.clientWidth / 2 - margin) / z - sv._contentWidth / 2 : 0,
    };
  }

  /**
   * Return the saved view for `tab` targeting `pageIndex`, or null if none was recorded.
   * Preserves the vertical offset only when `pageIndex` matches the page `tab` was left on.
   * @param {{lastView?: ?TabView}} tab
   * @param {number} pageIndex
   * @returns {?TabView}
   */
  // eslint-disable-next-line class-methods-use-this
  _tabViewAt(tab, pageIndex) {
    const v = tab.lastView;
    return v ? { ...v, n: pageIndex, pageY: v.n === pageIndex ? v.pageY : null } : null;
  }

  /**
   * Make `toggleEl` open `menuEl` as a dropdown.
   * @param {HTMLElement} toggleEl
   * @param {HTMLElement} menuEl
   * @returns {ReturnType<typeof createDropdown>}
   */
  _wireDropdown(toggleEl, menuEl) {
    const dropdown = createDropdown({
      show: () => {
        menuEl.style.display = 'block';
        toggleEl.classList.add('active');
        return menuEl;
      },
      hide: () => {
        menuEl.style.display = 'none';
        toggleEl.classList.remove('active');
      },
      rows: '.scribe-edit-menu-item',
    });
    dropdown.attachTrigger(toggleEl);
    this._teardownCallbacks.push(() => dropdown.destroy());
    return dropdown;
  }

  /**
   * Build the edit toolbar's document actions and the recognition progress line.
   */
  _buildEditToolbar() {
    const appMenu = this._appMenu;
    if (appMenu) {
      this._menuCommands['export-pdf'] = async () => {
        // No-op at 0 pages (e.g. every page removed) rather than throwing deep in the PDF writer.
        if (this._frontSurface() || !this.doc || this.doc.pageMetrics.length === 0) return;
        if (this._exportTool && !this._phoneUi && !this._exportTool.toolbarElem.classList.contains('disabled')) {
          this._exportTool.open('pdf');
          this._flashModeTrack();
          return;
        }
        exportItem.classList.add('busy');
        const { doc } = this;
        const priorWarningHandler = doc.warningHandler;
        let tagsRemoved = false;
        doc.warningHandler = (warning) => {
          if (warning.message === STRUCT_TREE_REMOVED_WARNING) tagsRemoved = true;
          priorWarningHandler(warning);
        };
        try {
          const redactGroups = new Set();
          for (const pageAnnots of doc.annotations.pages) {
            for (const a of pageAnnots || []) if (a.type === 'redact') redactGroups.add(a.groupId);
          }
          await doc.download('pdf', this._baseName(), { displayMode: 'invis', addOverlay: true });
          if (redactGroups.size > 0) {
            this._showToast(`Applied ${redactGroups.size} redaction${redactGroups.size === 1 ? '' : 's'} — the marked content is removed from the exported PDF.${
              tagsRemoved ? ' Its accessibility tags are removed too, since they can hold page text.' : ''}`);
          }
        } catch (err) {
          console.error('Export failed:', err);
          this._showToast(err instanceof Error && err.name === 'RedactionOffPageError' ? err.message : 'Couldn’t export the PDF. Please try again.');
        } finally {
          doc.warningHandler = priorWarningHandler;
          exportItem.classList.remove('busy');
        }
      };
      const exportItem = appMenu.addAction('Export PDF…', ICON_EXPORT, this._menuCommands['export-pdf']);
      this._exportItem = exportItem;

      /**
       * @param {'docx'|'xlsx'|'html'|'txt'|'md'|'hocr'|'alto'|'scribe'} format
       * @param {string} label - What the failure toast calls the file.
       */
      const exportAs = (format, label) => async () => {
        if (this._frontSurface() || !this.doc || (this.doc.pageMetrics.length === 0 && format !== 'scribe')) return;
        if (format !== 'scribe' && this._exportTool && !this._phoneUi && !this._exportTool.toolbarElem.classList.contains('disabled')) {
          this._exportTool.open(format);
          this._flashModeTrack();
          return;
        }
        /** @type {import('../../js/export/export.js').ExportOptions} */
        const options = {};
        // This export requests no page image, so the searchable-PDF default of hidden text would produce a blank file.
        if (format === 'html') options.displayMode = 'ebook';
        if (format === 'scribe') options.scribeSession = true;
        try {
          await this.doc.download(format, this._baseName(), options);
        } catch (err) {
          console.error(`Export to ${format} failed:`, err);
          this._showToast(err instanceof Error && err.name === 'RedactionOffPageError' ? err.message : `Couldn’t export ${label}. Please try again.`);
        }
      };
      /** @type {Array<['docx'|'xlsx'|'html'|'txt'|'md'|'hocr'|'alto', string]>} */
      const exportFormats = [
        ['docx', 'Word (.docx)'], ['xlsx', 'Excel (.xlsx)'], ['html', 'HTML (.html)'], ['txt', 'Text (.txt)'],
        ['md', 'Markdown (.md)'], ['hocr', 'hOCR (.hocr)'], ['alto', 'ALTO XML (.xml)'],
      ];
      for (const [format, label] of exportFormats) this._menuCommands[`export-${format}`] = exportAs(format, label);
      this._menuCommands['save-session'] = exportAs('scribe', 'the session');
      const exportAsMenu = appMenu.addSubmenu('Export as', ICON_EXPORT);
      exportAsMenu.setItems(exportFormats.map(([format, label]) => ({ label: `${label}…`, onClick: this._menuCommands[`export-${format}`] })));
      this._exportAsItem = exportAsMenu.row;
      const savesWithDialog = Boolean(/** @type {Window & {electronAPI?: unknown, acquireVsCodeApi?: unknown}} */ (window).electronAPI
        || /** @type {Window & {acquireVsCodeApi?: unknown}} */ (window).acquireVsCodeApi
        || scribe.opt.saveAs);
      this._saveSessionItem = appMenu.addAction(savesWithDialog ? 'Save session (.scribe)…' : 'Save session (.scribe)', ICON_SESSION, this._menuCommands['save-session']);

      appMenu.addSeparator();

      this._menuCommands.split = async () => {
        const doc = this._frontSurface() ? null : this.doc;
        if (!doc) return;
        const count = outlineSplitSegments(doc.outline || [], doc.pageMetrics.length).length;
        if (count < 2) return;
        // eslint-disable-next-line no-alert
        if (count > 10 && !window.confirm(`Split into ${count} separate documents (one per bookmark)? Each opens as a new tab.`)) return;
        splitItem.classList.add('busy');
        try {
          await this.splitAtBookmarks();
        } finally {
          splitItem.classList.remove('busy');
        }
      };
      const splitItem = appMenu.addAction('Split at bookmarks', ICON_SPLIT, this._menuCommands.split);
      splitItem.dataset.action = 'split';
      this._splitItem = splitItem;

      // The automation surface's single opener; individual automations never get menu rows of their own.
      // Awaiting the load lets a click land during the panel module's fetch.
      if (this._automateEnabled) {
        this._menuCommands.automate = async () => {
          await this._automateReady;
          this._automatePanel?.open();
        };
        appMenu.addAction('Automate', ICON_AUTOMATE, this._menuCommands.automate);
      }

      // Flipping the toggle sets an explicit light/dark preference that overrides the system default.
      // The switch reflects the theme in effect each time the menu opens.
      appMenu.addSeparator();
      /** App menu items for Fit width, Fit page, and Reset zoom. */
      this._fitRows = [
        appMenu.addAction('Fit width', ICON_FIT_WIDTH, this._menuCommands['fit-width']),
        appMenu.addAction('Fit page', ICON_FIT_PAGE, this._menuCommands['fit-page']),
        appMenu.addAction('Reset zoom', ICON_RESET_ZOOM, this._menuCommands['zoom-reset'], shortcutLabel('0')),
      ];
      for (const row of this._fitRows) row.classList.add('scribe-fit-row');
      this._menuCommands['cover-alone'] = () => { if (this._coverApplies()) this._toggleCoverAlone(); };
      if (DARK_MODE) this._menuCommands['dark-mode'] = () => this._toggleDarkMode();
      this._menuCommands['highlight-fields'] = () => {
        if (this._fieldsToggleItem?.classList.contains('disabled')) return;
        setHighlightFields(this.scribe, !getHighlightFields());
        this._notifyMenuState();
      };
      const coverToggle = appMenu.addToggle('Separate cover page', ICON_COVER_ALONE, () => this.scribe.state.coverAlone, this._menuCommands['cover-alone']);
      this._coverToggleItem = coverToggle.item;
      coverToggle.item.classList.add('scribe-phone-hide');
      this._syncPageLayoutControls();
      if (DARK_MODE) appMenu.addToggle('Dark mode', ICON_DARK, () => this._effectiveTheme() === 'dark', this._menuCommands['dark-mode']);
      const fieldsToggle = appMenu.addToggle('Highlight fields', ICON_FIELDS, () => getHighlightFields(), this._menuCommands['highlight-fields']);
      this._fieldsToggleItem = fieldsToggle.item;
    }

    // A subtle recognition progress line along the toolbar's bottom edge, hidden until OCR runs.
    // In the phone layout it rides the dock's top edge instead (and `_setPhoneUi` moves it on flips).
    const progressBar = document.createElement('div');
    progressBar.className = 'scribe-ocr-progress';
    this._ocrProgress = progressBar;
    const progressHost = (this._phoneUi && this._dockElem) ? this._dockElem : this.toolbarElemEnd?.parentElement;
    progressHost?.appendChild(progressBar);

    this._updateSplitButton();
  }

  /**
   * Look up the document library recognition state for `doc`.
   * Returns the state merged with the matching tab and document library instance, or null if `doc` is not in a document library.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   */
  _libraryRecognition(doc) {
    const tab = this._tabs.find((t) => t.doc === doc);
    if (!tab || tab.libraryOwner == null) return null;
    for (const inst of this._libraryInstances) {
      const held = inst.recognitionOf?.(tab);
      if (held) return { ...held, tab, inst };
    }
    return null;
  }

  /**
   * Estimate whether to trust a document's existing OCR layer.
   * Caches the result per document.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc - Its text must be loaded.
   * @returns {Promise<boolean>}
   */
  _estimateLayer(doc) {
    let estimate = this._layerEstimates.get(doc);
    if (!estimate) {
      estimate = layerTrustedOf(doc).then((trusted) => {
        this._layerTrusted.set(doc, trusted);
        return trusted;
      });
      this._layerEstimates.set(doc, estimate);
    }
    return estimate;
  }

  /**
   * Return whether `doc` has non-PDF text loaded from an OCR file or saved recognition results.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   */
  // eslint-disable-next-line class-methods-use-this
  _holdsOtherText(doc) {
    const table = doc._savedTable;
    if (table) return table.layer === 'User Upload' && table.pages.some((row) => row && row.words > 0 && row.textSource !== 'pdf');
    return doc.layers.includes('User Upload') && (doc.layers.includes('pdf') || doc.pageMetrics.some((pm, n) => {
      const counts = doc.pageStore.pageCounts(n, 'User Upload');
      return !!counts && counts.words > 0 && counts.textSource !== 'pdf';
    }));
  }

  /**
   * Return the number of pages a recognition run would send to the engine.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} [doc] - The lane's document when omitted.
   * @returns {number}
   */
  _pagesToRecognize(doc = this.doc) {
    if (!doc || doc.pageMetrics.length === 0) return 0;
    const held = this._libraryRecognition(doc);
    if (held && held.pages !== null) return held.pages;
    const mask = this._recognizeMask(doc);
    return mask ? mask.filter(Boolean).length : 0;
  }

  /**
   * Return a per-page mask of pages a recognition run would send to the engine.
   * May return null when no pages would be sent, or while a deferred extraction has yet to produce the page statistics, though a returned array can still be all false.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @returns {?boolean[]}
   */
  _recognizeMask(doc) {
    if (doc.pageMetrics.length === 0) return null;
    const held = this._libraryRecognition(doc);
    if (held && held.pages === 0) return null;
    const { pageStats, pageCount, pdfType } = doc.inputData;
    if (this.scribe.opt.ignorePdfText) return Array(pageCount).fill(true);
    // In-session recognition does not add a `User Upload` layer or update `pageStats`, so check `_recognizeRuns` for completed runs.
    if (!held && (this._recognizeRuns.has(doc) || this._holdsOtherText(doc))) return null;
    if (pageStats && pageStats.length === pageCount) {
      return selectOcrPages(pageStats, pdfType, 'autoShallow', recognitionTextPolicy(held ? held.layerTrusted : this._layerTrusted.get(doc) ?? true));
    }
    if (doc._textReadySettle) return null;
    return Array(pageCount).fill(true);
  }

  /**
   * Describe what recognition actions apply to a document.
   * `pages` is the number of pages a run would send to the engine, or null while text is still loading and the count is not yet known.
   * `trusted` is whether the document's existing OCR layer is trusted.
   * `again` is whether the Recognize Text bar should offer to re-recognize when `pages` is 0.
   * @param {?import('../../js/containers/scribeDoc.js').ScribeDoc} [doc] - The lane's document when omitted.
   * @returns {{pages: ?number, trusted: boolean, again: boolean}}
   */
  _recognizeOffer(doc = this.doc) {
    if (!doc || doc.pageMetrics.length === 0) return { pages: 0, trusted: true, again: false };
    const held = this._libraryRecognition(doc);
    const trusted = held ? held.layerTrusted : this._layerTrusted.get(doc) ?? true;
    if (doc._textReadySettle && !doc.inputData.pageStats && !(held && held.pages !== null)) return { pages: null, trusted, again: false };
    const pages = this._pagesToRecognize(doc);
    let again = false;
    if (pages === 0 && !(held ? held.textFile : this._textFileDocs.has(doc))) {
      const { pageStats, pageCount, pdfType } = doc.inputData;
      const selected = pageStats && pageStats.length === pageCount
        ? selectOcrPages(pageStats, pdfType, 'autoShallow', recognitionTextPolicy(false)).filter(Boolean).length : pageCount;
      // Re-recognizing a document with saved recognition runs on every page, so only offer it when every page is selected for OCR.
      again = (held ? held.recognized : this._holdsOtherText(doc)) ? selected === pageCount : selected > 0;
    }
    return { pages, trusted, again };
  }

  /**
   * The recognition run under way on `doc`, whether the viewer's own or a document library's.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   */
  _runOn(doc) {
    if (this._recognizeRun?.doc === doc) return this._recognizeRun;
    return this._queueRun?.doc === doc ? this._queueRun : null;
  }

  /**
   * Cancel a recognition run.
   * Pages already on a worker finish before the run ends.
   * @param {NonNullable<ScribePDFViewer['_recognizeRun']>} run
   */
  _cancelRun(run) {
    if (run.phase !== 'running') return;
    run.phase = 'canceling';
    run.cancel();
    this._syncRecognizeRow();
    this._syncRecognizePrompt();
  }

  /**
   * Start recognizing the lane's document.
   * Files from a document library are queued there ahead of any batch.
   * Other documents run directly in the viewer.
   * @param {{again?: boolean, picked?: boolean}} [how] - `again` also recognizes pages with a kept OCR layer.
   *   `picked` uses the speed and engine settings from the Recognize Text bar instead of the queue's Fast default.
   * @returns {Promise<boolean>} Whether a viewer run recognized pages without aborting or failing, or true once a document-library run is queued.
   */
  async _startRecognition({ again = false, picked = false } = {}) {
    let { doc } = this;
    const pick = this._recognizeLangPick;
    if (pick) {
      const tab = this._tabs.find((t) => t.doc === doc);
      // `_pickRecognizeLang` adopts the language and clears `_recognizeLangPick` when `pick.loaded` settles, so a non-null value afterward means a newer pick replaced it.
      if (!(await pick.loaded) || this._recognizeLangPick) return false;
      if (tab ? !this._tabs.includes(tab) : doc !== this.doc) return false;
      // A tab's document can be replaced in place while its tab stays open.
      if (tab) doc = tab.doc;
    }
    const held = doc ? this._libraryRecognition(doc) : null;
    if (!held) return this._recognizeAll(again, doc);
    if (held.tab.preview) {
      held.tab.preview = false;
      this._renderTabs();
    }
    const opt = this.scribe.opt;
    held.inst.requestRecognize?.(held.tab, picked ? { mode: opt.vanillaMode ? 'speed' : opt.recognizeMode, vanillaMode: !!opt.vanillaMode, again } : { again });
    return true;
  }

  /**
   * Set `code` as the recognition language for the viewer and all open document libraries.
   * Does not load language data.
   * @param {string} code
   */
  _setRecognizeLang(code) {
    this.scribe.opt.langs = [code];
    this._recognizeLangShow?.(code);
    for (const inst of this._libraryInstances) inst.setRecognizeLangs?.([code]);
    this._syncRecognizeRow();
  }

  /**
   * Load language data for `code` and adopt it as the recognition language once loaded.
   * Failed loads leave the current language unchanged.
   * @param {string} code
   */
  async _pickRecognizeLang(code) {
    this._recognizeLangPickFailure = null;
    if (code === (this.scribe.opt.langs?.[0] || 'eng')) {
      this._recognizeLangPick = null;
      this._recognizeLangShow?.(code);
      this._syncRecognizeRow();
      return;
    }
    const pick = {
      code,
      slow: false,
      loaded: gs.loadLangData([code]).then(() => true, (err) => {
        console.error(`Recognition language ${code} could not be loaded:`, err);
        return false;
      }),
    };
    this._recognizeLangPick = pick;
    this._recognizeLangShow?.(code);
    this._syncRecognizeRow();
    setTimeout(() => {
      if (this._recognizeLangPick !== pick) return;
      pick.slow = true;
      this._syncRecognizeRow();
    }, 300);
    const loaded = await pick.loaded;
    if (this._recognizeLangPick !== pick) return;
    this._recognizeLangPick = null;
    if (loaded) {
      this._setRecognizeLang(code);
      return;
    }
    // The advice to check the connection is for a language fetched from the CDN, which `langPath` being unset means.
    const failure = `Couldn’t load ${this._recognizeLangName(code)}.${scribe.opt.langPath === null ? ' Check your internet connection and try again.' : ''}`;
    this._recognizeLangPickFailure = failure;
    this._recognizeLangShow?.(this.scribe.opt.langs?.[0] || 'eng');
    this._syncRecognizeRow();
    // Fall back to a toast when _shedModeBanner hides the hint to fit the bar or the user closed the phone settings sheet during the load.
    const hint = this._modeBannerParts?.hint;
    const said = (hint?.textContent === failure && hint.getClientRects().length > 0) || !!this._recognizeSheetElem?.classList.contains('open');
    if (!said) this._showToast(failure);
  }

  /**
   * Return the display name shown in the Recognize Text controls for a language code.
   * Falls back to `code` if the language is not in the menu.
   * @param {string} code
   * @returns {string}
   */
  // eslint-disable-next-line class-methods-use-this
  _recognizeLangName(code) {
    return (RECOGNIZE_LANGS.find(([listed]) => listed === code) || [code, code])[1];
  }

  /**
   * True when this session already recognized the current document with the current settings.
   * @returns {boolean}
   */
  _recognizeAlreadyRan() {
    const { doc } = this;
    return !!doc && doc.pageMetrics.length > 0 && this._recognizeRuns.get(doc) === this._recognizeRunSig();
  }

  /**
   * Build the settings key for a Recognize Text run.
   * @param {'speed'|'quality'} [mode] - Recognition speed mode, defaulting to the current setting.
   */
  _recognizeRunSig(mode = this.scribe.opt.recognizeMode) {
    const opt = this.scribe.opt;
    return `${(opt.langs || ['eng']).join('+')}|${mode}${opt.vanillaMode ? '|vanilla' : ''}${opt.ignorePdfText ? '|nopdf' : ''}`;
  }

  /**
   * Hard-code speed picker at 'speed' when Tesseract.js engine is used.
   * There is only 1 mode for the Tesseract.js engine, so this avoids confusion.
   */
  _syncRecognizeSpeedPicker() {
    const speedBtn = this._recognizeSpeedWrap?.querySelector('button');
    if (!speedBtn) return;
    speedBtn.disabled = !!this.scribe.opt.vanillaMode;
    speedBtn.title = this.scribe.opt.vanillaMode ? 'Tesseract runs its LSTM engine only' : 'Recognition speed';
    this._recognizeSpeedShow(this.scribe.opt.vanillaMode ? 'speed' : this.scribe.opt.recognizeMode);
  }

  /** Dim the Split menu item unless the active document's top-level bookmarks would yield 2+ files. */
  _updateSplitButton() {
    if (this._splitItem) {
      const doc = this._frontSurface() ? null : this.doc;
      const count = doc ? outlineSplitSegments(doc.outline || [], doc.pageMetrics.length).length : 0;
      dim(this._splitItem, count < 2);
    }
    this._notifyMenuState();
  }

  /**
   * Source filename for naming downloads of the lane's document.
   * Keeps the tab's existing extension when present, which `doc.download` replaces for the target format.
   * @returns {string}
   */
  _baseName() {
    // Every export reads the lane's document, even while the right group is active.
    return (this._activeTab >= 0 ? this._tabs[this._activeTab]?.name : null)
      || this.doc?.inputData?.defaultDownloadFileName
      || 'document';
  }

  /**
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   */
  async _redrawRecognized(doc) {
    // Side by side shows one document in both groups.
    for (const shown of [this.scribe, this._rightGroup?.viewer]) {
      if (!shown || shown.doc !== doc) continue;
      shown.destroyText(false);
      await shown.displayPage(shown.state.cp.n, false, true);
    }
  }

  /**
   * Update the viewer UI when a recognition run starts.
   * @param {NonNullable<ScribePDFViewer['_recognizeRun']>} run
   */
  _showRunBegun(run) {
    if (this._recognizeFailedDoc === run.doc) this._recognizeFailedDoc = null;
    this._recognizeLangPickFailure = null;
    this._closeRecognizeSheet();
    this.pdfViewerElem.classList.add('scribe-recog-alive');
    // The desktop toolbar line runs from a 0.04 sliver to 0.9, reserving the last tenth for the compare/optimize tail (no page index), which the snap-to-full fills on success.
    // The phone's dock row draws its own bar, so the line stays idle there.
    const bar = this._phoneUi ? null : this._ocrProgress;
    if (bar) {
      bar.style.transition = 'none';
      bar.style.transform = 'scaleX(0.04)';
      bar.style.opacity = '1';
      bar.getBoundingClientRect();
      bar.style.transition = '';
    }
    this._syncRecognizeRow();
    this._syncRecognizePrompt();
  }

  /**
   * Show a run's progress after a page has landed.
   * @param {NonNullable<ScribePDFViewer['_recognizeRun']>} run
   */
  _showRunProgress(run) {
    const bar = this._phoneUi ? null : this._ocrProgress;
    if (bar && run.total > 0) bar.style.transform = `scaleX(${Math.max(0.04, 0.9 * Math.min(1, run.done / run.total))})`;
    if (run.done > 0 && run.total > 1) {
      this.pdfViewerElem.classList.remove('scribe-recog-alive');
      if (this.doc === run.doc) this._companionStrip?.setRecognition(Math.min(1, run.done / run.total));
    }
    // After the last page finishes, quality mode performs font optimization and a compare pass that cannot be canceled.
    if (run.phase === 'running' && run.mode === 'quality' && run.total > 0 && run.done >= run.total) run.phase = 'finishing';
    this._syncRecognizeRow();
    this._syncRecognizePrompt();
  }

  /**
   * Update the viewer UI after a recognition run ends.
   * @param {NonNullable<ScribePDFViewer['_recognizeRun']>} run
   * @param {boolean} ok - Whether the run succeeded.
   */
  async _showRunEnded(run, ok) {
    this.pdfViewerElem.classList.remove('scribe-recog-alive');
    const bar = this._phoneUi ? null : this._ocrProgress;
    if (bar) {
      if (ok) bar.style.transform = 'scaleX(1)';
      setTimeout(() => { bar.style.opacity = '0'; }, ok ? 250 : 0);
      setTimeout(() => { bar.style.transform = 'scaleX(0)'; }, 600);
    }
    if (this._companionStrip && this.doc === run.doc) {
      if (ok && run.total > 1) this._companionStrip.finishRecognition();
      else this._companionStrip.setRecognition(null);
    }
    this._syncModeBanner();
    this._syncDocGatedControls();
    // runSearch writes its query argument back to the input, so pass rawQuery untrimmed to preserve a trailing space.
    if (ok && this._searchBar && this.scribe.state.searchMode && this.doc === run.doc) {
      const rawQuery = this._searchBar.searchInputElem.value;
      if (rawQuery.trim()) await this._searchBar.runSearch(rawQuery, undefined, this.scribe._searchState.matchList.length === 0);
    }
  }

  /**
   * Update viewer progress UI for a document library recognition run on an open document.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @param {{done: number, total: number, mode: 'speed'|'quality', cancel: () => void}} progress
   */
  _libraryRunProgress(doc, {
    done, total, mode, cancel,
  }) {
    let run = this._queueRun;
    if (!run || run.doc !== doc) {
      run = {
        doc, cancel, phase: 'running', done, total, mode, statusWidth: 0,
      };
      this._queueRun = run;
      this._showRunBegun(run);
    }
    run.done = done;
    run.total = total;
    this._showRunProgress(run);
  }

  /**
   * Update the viewer UI after a document library recognition run ends on `doc`.
   * @param {import('../../js/containers/scribeDoc.js').ScribeDoc} doc
   * @param {boolean} ok
   */
  async _libraryRunEnded(doc, ok) {
    const run = this._queueRun;
    if (!run || run.doc !== doc) return;
    this._queueRun = null;
    if (ok) {
      this._recognizeRuns.set(doc, this._recognizeRunSig(run.mode));
      await this._redrawRecognized(doc);
    }
    await this._showRunEnded(run, ok);
  }

  /**
   * Run text recognition on a standalone document open in this viewer.
   * Documents belonging to a document library go through the document library queue instead.
   * @param {boolean} [again] - Re-recognize pages that already have a kept OCR layer.
   * @param {?import('../../js/containers/scribeDoc.js').ScribeDoc} [doc] - The lane's document when omitted.
   * @returns {Promise<boolean>} Whether pages were recognized without aborting or failing.
   */
  async _recognizeAll(again = false, doc = this.doc) {
    if (!doc || doc.pageMetrics.length === 0 || this._recognizeRun) return false;
    const opt = this.scribe.opt;
    const runSig = this._recognizeRunSig();
    const controller = new AbortController();
    let settle = () => {};
    /** @type {NonNullable<ScribePDFViewer['_recognizeRun']>} */
    const run = {
      doc,
      cancel: () => controller.abort(),
      ended: new Promise((resolve) => { settle = () => resolve(undefined); }),
      phase: 'running',
      done: 0,
      total: this._pagesToRecognize(doc),
      mode: opt.vanillaMode ? 'speed' : opt.recognizeMode,
      statusWidth: 0,
    };
    this._recognizeRun = run;
    this._showRunBegun(run);

    // Key progress strictly on `convert` events (deduped by page index) so the faster pre-render `render` events do not inflate it.
    const seen = new Set();
    const prevProgress = doc.progressHandler;
    doc.progressHandler = (msg) => {
      prevProgress?.(msg);
      if (msg && msg.type === 'convert' && typeof msg.n === 'number') seen.add(msg.n);
      run.done = seen.size;
      this._showRunProgress(run);
    };

    let ok = false;
    try {
      if (doc._textReadySettle) await doc.textReady;
      const usePDFText = recognitionTextPolicy(!again && await this._estimateLayer(doc));
      // Replacement runs use combineMode 'none' because 'data' keeps existing text as the base in quality mode and only proofreads it.
      /** @type {Parameters<typeof doc.recognize>[0]} */
      const recognizeOptions = {
        langs: opt.langs, mode: opt.recognizeMode, vanillaMode: !!opt.vanillaMode, ocrPages: 'autoShallow', usePDFText, combineMode: again ? 'none' : 'data', signal: controller.signal,
      };
      if (opt.ignorePdfText) {
        recognizeOptions.ocrPages = 'all';
        recognizeOptions.usePDFText = { native: { supp: false, main: false }, ocr: { supp: false, main: false } };
      }
      const { pageStats, pageCount, pdfType } = doc.inputData;
      if (!again) run.total = this._pagesToRecognize(doc);
      else run.total = pageStats && pageStats.length === pageCount && !this._holdsOtherText(doc) ? selectOcrPages(pageStats, pdfType, 'autoShallow', usePDFText).filter(Boolean).length : pageCount;
      run.statusWidth = 0;
      // With no page to recognize the run ends here, so no receipt claims a recognition that did not happen.
      if (run.total > 0) {
        await doc.recognize(recognizeOptions);
        ok = true;
        this._recognizeRuns.set(doc, runSig);
        await this._redrawRecognized(doc);
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        // The library put the document back. The page is drawn again from the restored text, and nothing is recorded or announced.
        await this._redrawRecognized(doc);
      } else {
        console.error('OCR failed:', err);
        this._recognizeFailedDoc = doc;
        this._recognizeFailedLang = err?.name === 'LanguageLoadError' ? (err.langs?.[0] ?? (opt.langs?.[0] || 'eng')) : null;
        // A banner, since recognition is a long async job the user may have stepped away from, except while the phone's row can carry the failure itself.
        const inRow = this._phoneUi && this.doc === doc && !!this._recognizeTool && this._modeBannerBtn === this._recognizeTool.toolbarElem;
        if (!inRow) {
          this._showBanner(this._recognizeFailedLang
            ? `Text recognition couldn’t start because ${this._recognizeLangName(this._recognizeFailedLang)} couldn’t be loaded.${scribe.opt.langPath === null ? ' Check your internet connection and try again.' : ''}`
            : 'Text recognition didn’t finish. The document was left unchanged.');
        }
      }
    } finally {
      doc.progressHandler = prevProgress;
      this._recognizeRun = null;
      settle();
    }
    await this._showRunEnded(run, ok);
    return ok;
  }

  /**
   * Read the persisted page-layout preference.
   * @returns {'single'|'double'|'single-cover'|'double-cover'}
   */
  // eslint-disable-next-line class-methods-use-this
  _readPageLayoutSetting() {
    try {
      const v = window.localStorage.getItem(PAGE_LAYOUT_STORAGE_KEY);
      if (v === 'single' || v === 'double' || v === 'single-cover' || v === 'double-cover') return v;
    } catch { /* localStorage unavailable (private mode / sandbox). Fall through to default. */ }
    return 'single';
  }

  /** Persist the current page-layout preference. */
  _writePageLayoutSetting() {
    try { window.localStorage.setItem(PAGE_LAYOUT_STORAGE_KEY, this._pageLayoutSetting); } catch { /* localStorage unavailable. The choice just won't persist. */ }
  }

  /** Push the persisted layout preference into the viewer, except that the phone layout always forces single-page. */
  _applyPageLayoutPref() {
    const two = !this._phoneUi && this._pageLayoutSetting.startsWith('double');
    this.scribe.setPagesPerRow(two ? 2 : 1, this._pageLayoutSetting.endsWith('-cover'));
    this._syncPageLayoutControls();
  }

  /** Flip single/two-page view from the toolbar toggle and persist the choice. */
  _togglePageLayout() {
    if (this._twoPageBtn?.classList.contains('disabled')) return;
    const two = this.scribe.state.pagesPerRow !== 2;
    const cover = this._pageLayoutSetting.endsWith('-cover');
    this._pageLayoutSetting = two ? (cover ? 'double-cover' : 'double') : (cover ? 'single-cover' : 'single');
    this._writePageLayoutSetting();
    this._setPageLayout(two ? 2 : 1, cover);
  }

  /**
   * Whether the Separate cover page toggle applies to the current view.
   * @returns {boolean}
   */
  _coverApplies() {
    const doc = this._frontSurface() ? null : this.doc;
    return !!doc && doc.pageMetrics.length > 0 && this.scribe.state.pagesPerRow === 2;
  }

  /** Toggle and persist the separate cover page setting for two-page view. */
  _toggleCoverAlone() {
    const cover = !this._pageLayoutSetting.endsWith('-cover');
    this._pageLayoutSetting = cover ? 'double-cover' : 'double';
    this._writePageLayoutSetting();
    this._setPageLayout(2, cover);
  }

  /**
   * Apply a page-layout change, refitting the zoom only while the user is still at the automatic fit.
   * A manual zoom survives the switch, with just the cursor's row kept in view.
   * @param {1|2} pagesPerRow
   * @param {boolean} coverAlone
   */
  _setPageLayout(pagesPerRow, coverAlone) {
    const s = this.scribe;
    const af = s._autoFit;
    const atAutoFit = !!(af && af.zoom > 0 && s.scrollContainer && s.zoomLevel > 0
      && Math.abs(s.zoomLevel - af.zoom) <= 1e-6 * af.zoom);
    if (atAutoFit && this.doc) {
      s.runSetInitial = true;
      s._restoreView = {
        n: 0, pageY: null, zoom: null, fit: af.mode, cx: 0,
      };
    }
    s.setPagesPerRow(pagesPerRow, coverAlone);
    s._restoreView = null;
    this._syncPageLayoutControls();
  }

  /** Reflect the current page layout in its controls. */
  _syncPageLayoutControls() {
    const two = this.scribe.state.pagesPerRow === 2;
    if (this._twoPageBtn) this._twoPageBtn.classList.toggle('active', two);
    if (this._coverToggleItem) dim(this._coverToggleItem, !this._coverApplies());
    this._syncPageNumDisplay();
    this._notifyMenuState();
  }

  /**
   * Fill the page box with the visible row's page range in two-page view, or with the cursor page otherwise.
   * A focused box is left alone, since focus swaps in the plain cursor number for editing.
   */
  _syncPageNumDisplay() {
    if (!this.pageNumElem) return;
    if (document.activeElement === this.pageNumElem) return;
    if (!this.doc) { this.pageNumElem.value = ''; return; }
    const s = this.scribe;
    const cp = s.state.cp.n;
    let text = this.doc.pageMetrics.length === 0 ? '0' : (cp + 1).toString();
    if (s.state.pagesPerRow === 2) {
      const row = s.rowOfPage(cp);
      const pages = row === null ? [] : s.rowPages(row);
      if (pages.length > 1) text = `${pages[0] + 1}–${pages[pages.length - 1] + 1}`;
    }
    this.pageNumElem.value = text;
  }

  /**
   * Read the persisted theme setting.
   * Light is the default even when the OS prefers dark, since the document pages are never themed and dark bars would frame a white page.
   * @returns {'system' | 'light' | 'dark'} The stored theme, or 'light' when nothing is persisted.
   */
  // eslint-disable-next-line class-methods-use-this
  _readThemeSetting() {
    try {
      const v = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (v === 'system' || v === 'light' || v === 'dark') return v;
    } catch { /* localStorage unavailable (private mode / sandbox). Fall through to default. */ }
    return 'light';
  }

  /** Resolve the setting + OS preference, apply `data-theme` to the root, and start tracking OS changes. */
  _initTheme() {
    this._themeSetting = this._readThemeSetting();
    this._osDarkQuery = (typeof window !== 'undefined' && window.matchMedia)
      ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    this._applyTheme();
    if (this._osDarkQuery && this._osDarkQuery.addEventListener) {
      // Reflect live OS light/dark switches, but only while the user's setting defers to the system.
      const onChange = () => { if (this._themeSetting === 'system') this._applyTheme(); };
      this._osDarkQuery.addEventListener('change', onChange);
      this._teardownCallbacks.push(() => this._osDarkQuery.removeEventListener('change', onChange));
    }
  }

  /**
   * Return the theme currently in effect.
   * @returns {'light' | 'dark'}
   */
  _effectiveTheme() {
    if (!DARK_MODE) return 'light';
    if (this._themeSetting === 'system') return (this._osDarkQuery && this._osDarkQuery.matches) ? 'dark' : 'light';
    return this._themeSetting;
  }

  /** Apply the effective theme to the root. Light is the default (no attribute). Dark sets `data-theme="dark"`. */
  _applyTheme() {
    if (this._effectiveTheme() === 'dark') this.pdfViewerElem.setAttribute('data-theme', 'dark');
    else this.pdfViewerElem.removeAttribute('data-theme');
    this._notifyMenuState();
  }

  /**
   * Set the theme and persist the choice for the next session.
   * The viewer stays light whatever the choice while the `DARK_MODE` flag is off.
   * @param {'system' | 'light' | 'dark'} value
   */
  setTheme(value) {
    this._themeSetting = value;
    try { window.localStorage.setItem(THEME_STORAGE_KEY, value); } catch { /* localStorage unavailable. The choice just won't persist. */ }
    this._applyTheme();
  }

  /** Toggle Dark mode, persisting the result as an explicit preference. */
  _toggleDarkMode() {
    this.setTheme(this._effectiveTheme() === 'dark' ? 'light' : 'dark');
  }

  static _editStyleAdded = false;

  /** Inject the editor-only control styles once (base control styles come from `addControlStyles`). */
  static _addEditorStyles() {
    if (ScribePDFViewer._editStyleAdded) return;
    ScribePDFViewer._editStyleAdded = true;
    const style = document.createElement('style');
    style.appendChild(document.createTextNode(`
      /* Language menu under the Recognize Text mode's language button. */
      .scribe-pdf-viewer .scribe-edit-menu {
        position: absolute; top: calc(100% + 6px); right: 0; min-width: 150px; z-index: 30;
        ${MENU_PLATE_CSS}
      }
      .scribe-pdf-viewer .scribe-edit-menu-item {
        position: relative; display: flex; align-items: center; padding: 4px 10px 4px 26px;
        border-radius: 4px; cursor: pointer; white-space: nowrap;
      }
      .scribe-pdf-viewer .scribe-edit-menu-item:hover, .scribe-pdf-viewer .scribe-edit-menu-item:focus { background: var(--scribe-hover); outline: none; }
      .scribe-pdf-viewer .scribe-edit-menu-item.selected::before {
        content: ''; position: absolute; left: 10px; top: 50%; width: 5px; height: 9px;
        border: solid var(--scribe-accent); border-width: 0 2px 2px 0; transform: translate(0, -60%) rotate(45deg);
      }

      /* Subtle recognition progress line: a 3px accent fill along the toolbar's bottom edge, scaled by progress. */
      .scribe-pdf-viewer .scribe-ocr-progress {
        position: absolute; left: 0; bottom: 0; width: 100%; height: 3px;
        background: var(--scribe-accent); transform: scaleX(0); transform-origin: left;
        opacity: 0; pointer-events: none; z-index: 25;
        transition: transform .2s ease, opacity .3s ease;
      }
      /* The phone draws recognition progress on the companion strip's wind bar just above the dock, so the dock's own line stays hidden. */
      .scribe-pdf-viewer .scribe-dock .scribe-ocr-progress { display: none; }

      /* Signs of life while a run has no page fraction to draw, on a single-page document or before the first page lands. */
      .scribe-pdf-viewer.scribe-recog-alive .scribe-dock-mode.scribe-mode-recognize .scribe-dock-mode-ic,
      .scribe-pdf-viewer.scribe-recog-alive .scribe-mode-banner.scribe-mode-recognize .scribe-mode-banner-ic { position: relative; }
      .scribe-pdf-viewer.scribe-recog-alive .scribe-dock-mode.scribe-mode-recognize .scribe-dock-mode-ic::after,
      .scribe-pdf-viewer.scribe-recog-alive .scribe-mode-banner.scribe-mode-recognize .scribe-mode-banner-ic::after {
        content: ''; position: absolute; left: 3px; right: 3px; top: 0; height: 2px; border-radius: 1px;
        background: var(--scribe-accent); opacity: .85;
        animation: scribe-recog-scan 1.6s ease-in-out infinite alternate;
      }
      @keyframes scribe-recog-scan { from { transform: translateY(3px); } to { transform: translateY(15px); } }
      .scribe-pdf-viewer.scribe-recog-alive .scribe-mode-banner-run.busy { position: relative; overflow: hidden; }
      .scribe-pdf-viewer.scribe-recog-alive .scribe-mode-banner-run.busy::after {
        content: ''; position: absolute; top: 0; bottom: 0; width: 42%; left: 0;
        background: linear-gradient(100deg, transparent, var(--scribe-accent-soft), transparent);
        animation: scribe-recog-sheen 1.8s ease-in-out infinite;
      }
      @keyframes scribe-recog-sheen { from { transform: translateX(-110%); } to { transform: translateX(340%); } }
      @media (prefers-reduced-motion: reduce) {
        .scribe-pdf-viewer.scribe-recog-alive .scribe-dock-mode.scribe-mode-recognize .scribe-dock-mode-ic::after,
        .scribe-pdf-viewer.scribe-recog-alive .scribe-mode-banner.scribe-mode-recognize .scribe-mode-banner-ic::after,
        .scribe-pdf-viewer.scribe-recog-alive .scribe-mode-banner-run.busy::after { content: none; }
      }

    `));
    document.head.appendChild(style);
  }

  /** Adds the required CSS styles to the document. Retained for backward compatibility. */
  static addIconButtonStyles = () => addControlStyles(ROOT_CLASS);
}

export {
  scribe, ScribeViewer, applyHighlight, ScribePDFViewer,
};
